import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { executeCachedGateCheck } from "../src/cache/executor.ts";
import {
  parseEd25519PrivateKey,
  type RemoteWriteProvenance,
  signRemoteCacheEnvelope,
} from "../src/cache/remoteSigning.ts";
import {
  buildRemoteObjectLocation,
  canAttemptRemoteRead,
  createRemoteCacheReader,
  defaultRemoteFetch,
  fetchWithTimeout,
  isPublicRemoteReadEnabled,
  type RemoteFetch,
  resolveRemoteReadCredentials,
  resolveRemoteRegion,
  resolveRemoteWriteCredentials,
  validateRemoteCacheUrl,
} from "../src/cache/remoteTransport.ts";
import { isStageGateCacheActive, prepareStageGateCache } from "../src/cache/stageContext.ts";
import type { GateCacheEntry } from "../src/cache/types.ts";
import type { SupermanConfig } from "../src/config.ts";
import { cleanAffectedEnv } from "./support/affectedEnv.ts";
import { nodeHost } from "./support/execHost.ts";
import { healthyLedger, makeEd25519Keys, makeKeyInput, sha } from "./support/gateCacheFixtures.ts";

function makeSignedPayload(params: {
  key: string;
  gate?: GateCacheEntry["gate"];
  target?: string;
  repo?: string;
  privateKeyPem: string;
  trustedPublicKey: string;
  entryOverrides?: Partial<GateCacheEntry>;
  provenanceOverrides?: Partial<RemoteWriteProvenance>;
}): string {
  const priv = parseEd25519PrivateKey(params.privateKeyPem);
  if (!priv.ok) throw new Error(priv.reason);
  const entry: GateCacheEntry = {
    schema: "superman.gate-cache-entry/1",
    key: params.key,
    innerKeyDigest: params.key,
    gate: params.gate ?? "G3",
    target: params.target ?? "repo:knip",
    tier: "remote",
    namespace: "main",
    producerRefKind: "main",
    producerBranch: "main",
    producerSha: "a".repeat(40),
    producerRunId: "run-700",
    producerAttempt: 1,
    corpusScope: "full-corpus",
    repo: params.repo ?? "r3dlex/superman",
    recordedAt: "2026-12-16T12:00:00.000Z",
    result: { status: "pass", toolVersion: "6.43.0" },
    ...params.entryOverrides,
  };
  const provenance: RemoteWriteProvenance = {
    repo: entry.repo,
    ref: "refs/heads/main",
    branch: "main",
    eventName: "push",
    runId: entry.producerRunId,
    attempt: entry.producerAttempt,
    commitSha: entry.producerSha,
    artifactDigest: sha("a"),
    profileId: "linux-x64-ci",
    profilePolicyHash: sha("b"),
    platform: "linux-x64",
    runtimeEngine: "deno",
    runtimeVersion: "2.9.8",
    runtimeLaunchForm: "source",
    runtimeExecutableDigest: sha("d"),
    ...params.provenanceOverrides,
  };
  const signed = signRemoteCacheEnvelope({
    entry,
    provenance,
    privateKey: priv.key,
    privateKeyPublicId: priv.publicKeyId,
    trustedPublicKey: params.trustedPublicKey,
    signedAt: "2026-12-16T12:01:00.000Z",
  });
  if (!signed.ok) throw new Error(signed.reason);
  return signed.serialized;
}

function makeTrackableStream(chunks: string[]): {
  stream: ReadableStream<Uint8Array>;
  isCancelled: () => boolean;
  pulls: () => number;
} {
  let cancelled = false;
  let index = 0;
  let pullCount = 0;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pullCount += 1;
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index] as string));
        index += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, isCancelled: () => cancelled, pulls: () => pullCount };
}

function makeStageRemoteConfig(publicKey: string, bucketPrefix = "superman"): SupermanConfig {
  return {
    forge: { kind: "github", repo: "r3dlex/superman", baseBranch: "main", requiredChecks: [] },
    paths: { testSupport: ["test/**"] },
    affected: {
      enabled: true,
      providers: "auto",
      typecheck: { mode: "verified-projects" },
      cache: {
        local: false,
        actions: false,
        resetAt: null,
        remote: { url: "https://r2.example.test/bucket", bucketPrefix, publicKey },
      },
    },
  } as unknown as SupermanConfig;
}

describe("Remote cache URL, object key, and credential helpers", () => {
  test.each([
    {
      label: "https url with trailing slashes",
      url: "https://r2.example.test/bucket///",
      loopback: false,
      expected: "https://r2.example.test/bucket",
    },
    {
      label: "127.0.0.1 loopback when opted in",
      url: "http://127.0.0.1:8787/bucket/",
      loopback: true,
      expected: "http://127.0.0.1:8787/bucket",
    },
    {
      label: "localhost loopback when opted in",
      url: "http://localhost:8787",
      loopback: true,
      expected: "http://localhost:8787",
    },
    {
      label: "ipv6 loopback when opted in",
      url: "http://[::1]:8787/b",
      loopback: true,
      expected: "http://[::1]:8787/b",
    },
  ])("validateRemoteCacheUrl accepts $label", ({ url, loopback, expected }) => {
    expect(validateRemoteCacheUrl(url, loopback)).toEqual({ ok: true, baseUrl: expected });
  });

  test.each([
    { label: "null url", url: null, loopback: false, reason: "remote cache url is not configured" },
    { label: "malformed url", url: "not-a-url", loopback: false, reason: "remote cache url is invalid" },
    {
      label: "username-only credentials",
      url: "https://user@r2.example.test/b",
      loopback: false,
      reason: "remote cache url cannot contain embedded credentials",
    },
    {
      label: "password-only credentials",
      url: "https://:pass@r2.example.test/b",
      loopback: false,
      reason: "remote cache url cannot contain embedded credentials",
    },
    {
      label: "query string",
      url: "https://r2.example.test/b?x=1",
      loopback: false,
      reason: "remote cache url cannot contain query or fragment components",
    },
    {
      label: "fragment",
      url: "https://r2.example.test/b#frag",
      loopback: false,
      reason: "remote cache url cannot contain query or fragment components",
    },
    {
      label: "loopback http without opt-in",
      url: "http://127.0.0.1:8787/bucket",
      loopback: false,
      reason: "remote cache url must use https",
    },
    {
      label: "non-loopback http even with opt-in",
      url: "http://example.com/bucket",
      loopback: true,
      reason: "remote cache url must use https",
    },
    {
      label: "ftp on loopback even with opt-in",
      url: "ftp://127.0.0.1/bucket",
      loopback: true,
      reason: "remote cache url must use https",
    },
  ])("validateRemoteCacheUrl rejects $label", ({ url, loopback, reason }) => {
    expect(validateRemoteCacheUrl(url, loopback)).toEqual({ ok: false, reason });
  });

  test("validateRemoteCacheUrl rejects loopback http URL when allowInsecureLoopback is omitted", () => {
    expect(validateRemoteCacheUrl("http://127.0.0.1:8787/bucket")).toEqual({
      ok: false,
      reason: "remote cache url must use https",
    });
  });

  test("buildRemoteObjectLocation places keys under <prefix>/v1/<repo>/ac/<key>.json and trims boundary slashes", () => {
    expect(
      buildRemoteObjectLocation({
        baseUrl: "https://r2.example.test/bucket",
        bucketPrefix: "///superman/cache///",
        repo: "r3dlex/superman",
        key: sha("a"),
      }),
    ).toEqual({
      ok: true,
      objectKey: `superman/cache/v1/r3dlex/superman/ac/${sha("a")}.json`,
      url: `https://r2.example.test/bucket/superman/cache/v1/r3dlex/superman/ac/${sha("a")}.json`,
    });
  });

  test.each([
    {
      label: "blank prefix",
      bucketPrefix: " ",
      repo: "a/b",
      key: sha("a"),
      reason: "remote cache bucketPrefix is missing",
    },
    {
      label: "dotdot prefix segment",
      bucketPrefix: "a/../b",
      repo: "a/b",
      key: sha("a"),
      reason: "remote cache bucketPrefix contains unsafe segments",
    },
    {
      label: "single dot prefix segment",
      bucketPrefix: "a/./b",
      repo: "a/b",
      key: sha("a"),
      reason: "remote cache bucketPrefix contains unsafe segments",
    },
    {
      label: "invalid prefix punctuation prefix",
      bucketPrefix: "!bad/seg",
      repo: "a/b",
      key: sha("a"),
      reason: "remote cache bucketPrefix contains unsafe segments",
    },
    {
      label: "invalid prefix punctuation suffix",
      bucketPrefix: "seg/bad!",
      repo: "a/b",
      key: sha("a"),
      reason: "remote cache bucketPrefix contains unsafe segments",
    },
    {
      label: "single-segment repo",
      bucketPrefix: "superman",
      repo: "bad",
      key: sha("a"),
      reason: "remote cache repo identifier is invalid",
    },
    {
      label: "dotdot traversal repo",
      bucketPrefix: "superman",
      repo: "../..",
      key: sha("a"),
      reason: "remote cache repo identifier is invalid",
    },
    {
      label: "dotdot repo name segment",
      bucketPrefix: "superman",
      repo: "owner/..",
      key: sha("a"),
      reason: "remote cache repo identifier is invalid",
    },
    {
      label: "single-dot owner repo segment",
      bucketPrefix: "superman",
      repo: "./repo",
      key: sha("a"),
      reason: "remote cache repo identifier is invalid",
    },
    {
      label: "single-dot name repo segment",
      bucketPrefix: "superman",
      repo: "owner/.",
      key: sha("a"),
      reason: "remote cache repo identifier is invalid",
    },
    {
      label: "leading invalid repo char",
      bucketPrefix: "superman",
      repo: "!a/b",
      key: sha("a"),
      reason: "remote cache repo identifier is invalid",
    },
    {
      label: "trailing invalid repo char",
      bucketPrefix: "superman",
      repo: "a/b!",
      key: sha("a"),
      reason: "remote cache repo identifier is invalid",
    },
    {
      label: "non-sha256 key",
      bucketPrefix: "superman",
      repo: "a/b",
      key: "bad",
      reason: "remote cache key must be a sha256 digest",
    },
  ])("buildRemoteObjectLocation rejects $label", ({ bucketPrefix, repo, key, reason }) => {
    expect(buildRemoteObjectLocation({ baseUrl: "https://r2.example.test", bucketPrefix, repo, key })).toEqual({
      ok: false,
      reason,
    });
  });

  test.each([
    { label: "explicit true override", env: {}, explicit: true, expected: true },
    { label: "env value 1", env: { SUPERMAN_REMOTE_CACHE_PUBLIC_READ: "1" }, explicit: undefined, expected: true },
    {
      label: "env value true",
      env: { SUPERMAN_REMOTE_CACHE_PUBLIC_READ: "true" },
      explicit: undefined,
      expected: true,
    },
    { label: "env value 0", env: { SUPERMAN_REMOTE_CACHE_PUBLIC_READ: "0" }, explicit: undefined, expected: false },
  ])("isPublicRemoteReadEnabled returns $expected for $label", ({ env, explicit, expected }) => {
    expect(isPublicRemoteReadEnabled(env, explicit)).toBe(expected);
  });

  test.each([
    { label: "explicit region override", env: {}, explicit: "weur", expected: "weur" },
    {
      label: "environment region variable",
      env: { SUPERMAN_REMOTE_CACHE_REGION: "enam" },
      explicit: undefined,
      expected: "enam",
    },
    { label: "default region when omitted", env: {}, explicit: undefined, expected: "auto" },
  ])("resolveRemoteRegion returns $expected for $label", ({ env, explicit, expected }) => {
    expect(resolveRemoteRegion(env, explicit)).toBe(expected);
  });

  test.each([
    { label: "access key without secret key", env: { SUPERMAN_REMOTE_CACHE_READ_ACCESS_KEY_ID: "R" } },
    { label: "secret key without access key", env: { SUPERMAN_REMOTE_CACHE_READ_SECRET_ACCESS_KEY: "RS" } },
    {
      label: "write credentials only",
      env: {
        SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "W",
        SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "WS",
      },
    },
  ])("resolveRemoteReadCredentials returns undefined for $label", ({ env }) => {
    expect(resolveRemoteReadCredentials(env)).toBeUndefined();
  });

  test("resolveRemoteReadCredentials returns read access key, secret key, and optional session token", () => {
    expect(
      resolveRemoteReadCredentials({
        SUPERMAN_REMOTE_CACHE_READ_ACCESS_KEY_ID: "R",
        SUPERMAN_REMOTE_CACHE_READ_SECRET_ACCESS_KEY: "RS",
        SUPERMAN_REMOTE_CACHE_READ_SESSION_TOKEN: "RT",
      }),
    ).toEqual({ accessKeyId: "R", secretAccessKey: "RS", sessionToken: "RT" });
  });

  test.each([
    { label: "access key without secret key", env: { SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "W" } },
    { label: "secret key without access key", env: { SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "WS" } },
  ])("resolveRemoteWriteCredentials returns undefined for $label", ({ env }) => {
    expect(resolveRemoteWriteCredentials(env)).toBeUndefined();
  });

  test("resolveRemoteWriteCredentials returns write access key, secret key, and optional session token", () => {
    expect(
      resolveRemoteWriteCredentials({
        SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "W",
        SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "WS",
        SUPERMAN_REMOTE_CACHE_WRITE_SESSION_TOKEN: "WT",
      }),
    ).toEqual({ accessKeyId: "W", secretAccessKey: "WS", sessionToken: "WT" });
  });

  test.each([
    {
      label: "missing config",
      makeConfig: () => undefined,
      env: {},
      expected: { ready: false, reason: "remote cache is not configured" },
    },
    {
      label: "non-https URL",
      makeConfig: (pub: string) => ({ url: "http://x.test", bucketPrefix: "s", publicKey: pub }),
      env: {},
      expected: { ready: false, reason: "remote cache url must use https" },
    },
    {
      label: "unsafe bucketPrefix",
      makeConfig: (pub: string) => ({ url: "https://x.test", bucketPrefix: "../escape", publicKey: pub }),
      env: { SUPERMAN_REMOTE_CACHE_PUBLIC_READ: "1" },
      expected: { ready: false, reason: "remote cache bucketPrefix contains unsafe segments" },
    },
    {
      label: "invalid public key",
      makeConfig: () => ({ url: "https://x.test", bucketPrefix: "s", publicKey: "bad" }),
      env: {},
      expected: { ready: false, reason: "remote cache public key must be a PEM public key or ed25519 value" },
    },
    {
      label: "private cache missing read credentials",
      makeConfig: (pub: string) => ({ url: "https://x.test", bucketPrefix: "s", publicKey: pub }),
      env: {},
      expected: { ready: false, reason: "private remote cache requires read credentials; skipping remote tier" },
    },
  ])("canAttemptRemoteRead reports not ready for $label", ({ makeConfig, env, expected }) => {
    const keys = makeEd25519Keys();
    expect(canAttemptRemoteRead({ config: makeConfig(keys.publicKeyPem), env })).toEqual(expected);
  });

  test("canAttemptRemoteRead reports ready when URL, prefix, public key, and public read are valid", () => {
    const keys = makeEd25519Keys();
    expect(
      canAttemptRemoteRead({
        config: { url: "https://x.test", bucketPrefix: "s", publicKey: keys.publicKeyPem },
        env: { SUPERMAN_REMOTE_CACHE_PUBLIC_READ: "1" },
      }).ready,
    ).toBe(true);
  });

  test("defaultRemoteFetch delegates to global fetch with redirect error and exposes status, headers, body, and text", async () => {
    const originalFetch = globalThis.fetch;
    let seenRedirect: RequestRedirect | undefined;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      seenRedirect = init?.redirect;
      return new Response('{"hello":"world"}', { status: 200, headers: { "x-test": "1" } });
    }) as typeof fetch;
    try {
      const res = await defaultRemoteFetch("https://r2.example.test/item.json", { method: "GET", headers: {} });
      expect(seenRedirect).toBe("error");
      expect(res.status).toBe(200);
      expect(res.headers.get("x-test")).toBe("1");
      expect(res.body).toBeTruthy();
      expect(await res.text()).toBe('{"hello":"world"}');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Remote cache read-only PR transport and resilience", () => {
  test("pull_request run reuses signed main remote entry via SigV4 GET and never sends PUT even with planted write credentials", async () => {
    const keys = makeEd25519Keys();
    const keyInput = makeKeyInput({
      gate: "G3",
      target: "repo:knip",
      comparisonInputs: { corpusScope: "full-corpus" },
    });
    const requests: { method: string; url: string; headers: Record<string, string> }[] = [];
    const store = new Map<string, string>();
    let freshRuns = 0;

    const makeReader = () =>
      createRemoteCacheReader({
        config: {
          url: "https://r2.example.test/bucket",
          bucketPrefix: "superman",
          publicKey: keys.publicKeyPem,
        },
        env: {
          SUPERMAN_REMOTE_CACHE_READ_ACCESS_KEY_ID: "READKEY",
          SUPERMAN_REMOTE_CACHE_READ_SECRET_ACCESS_KEY: "READSECRET",
          SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "PLANTED_WRITE_KEY",
          SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "PLANTED_WRITE_SECRET",
          SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
        },
        fetchFn: async (
          url: string,
          init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
        ) => {
          requests.push({ method: init.method, url, headers: init.headers });
          const body = store.get(url);
          if (!body) return { status: 404, headers: new Headers(), text: async () => "" };
          return {
            status: 200,
            headers: new Headers({ "content-length": String(Buffer.byteLength(body)) }),
            text: async () => body,
          };
        },
      });

    const firstMiss = await executeCachedGateCheck({
      gate: "G3",
      target: "repo:knip",
      stage: "ci",
      keyInput,
      attempt: {
        runId: "pr-run-1",
        attempt: 1,
        branch: "ticket/demo-01",
        refKind: "pr",
        sha: "b".repeat(40),
        repo: "r3dlex/superman",
      },
      safetyLedger: healthyLedger(),
      config: {
        local: false,
        actions: false,
        baseBranch: "main",
        eventName: "pull_request",
        prNumber: "42",
        remoteReader: makeReader(),
      },
      executeFresh: async () => {
        freshRuns += 1;
        return { gate: "G3", status: "pass", toolVersion: "6.43.0" };
      },
    });

    expect(firstMiss.hit).toBe(false);
    expect(freshRuns).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("GET");
    expect(requests[0]?.headers.authorization).toContain("Credential=READKEY/");
    expect(requests[0]?.headers.authorization).not.toContain("PLANTED_WRITE_KEY");

    const signedBody = makeSignedPayload({
      key: firstMiss.key as string,
      privateKeyPem: keys.privateKeyPem,
      trustedPublicKey: keys.publicKeyPem,
    });
    store.set(requests[0]?.url as string, signedBody);

    const secondHit = await executeCachedGateCheck({
      gate: "G3",
      target: "repo:knip",
      stage: "ci",
      keyInput,
      attempt: {
        runId: "pr-run-2",
        attempt: 1,
        branch: "ticket/demo-01",
        refKind: "pr",
        sha: "b".repeat(40),
        repo: "r3dlex/superman",
      },
      safetyLedger: healthyLedger(),
      config: {
        local: false,
        actions: false,
        baseBranch: "main",
        eventName: "pull_request",
        prNumber: "42",
        remoteReader: makeReader(),
      },
      executeFresh: async () => {
        freshRuns += 1;
        return { gate: "G3", status: "pass", toolVersion: "6.43.0" };
      },
    });

    expect(secondHit.hit).toBe(true);
    expect(secondHit.result.cached?.tier).toBe("remote");
    expect(freshRuns).toBe(1);
    expect(requests.every((req) => req.method === "GET")).toBe(true);
  });

  test("skips private remote cache with zero HTTP calls when read credentials are absent even if write credentials exist", async () => {
    const keys = makeEd25519Keys();
    const calls: string[] = [];
    const reader = createRemoteCacheReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      env: {
        SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "WRITE_ONLY",
        SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "WRITE_SECRET",
      },
      fetchFn: async (url: string) => {
        calls.push(url);
        return { status: 200, headers: new Headers(), text: async () => "{}" };
      },
    });
    const res = await reader({
      key: sha("1"),
      gate: "G3",
      target: "repo:knip",
      repo: "r3dlex/superman",
      consumerRefKind: "pr",
      corpusScope: "full-corpus",
    });
    expect(res).toEqual({
      hit: false,
      rejectionReason: "private remote cache requires read credentials; skipping remote tier",
    });
    expect(calls).toEqual([]);
  });

  test("accepts anonymous unsigned GET in publicRead mode at exact maxResponseBytes boundary", async () => {
    const keys = makeEd25519Keys();
    const key = sha("5");
    const body = makeSignedPayload({ key, privateKeyPem: keys.privateKeyPem, trustedPublicKey: keys.publicKeyPem });
    const exactBytes = Buffer.byteLength(body, "utf8");
    const seenHeaders: Record<string, string>[] = [];

    const exactReader = createRemoteCacheReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      publicRead: true,
      maxResponseBytes: exactBytes,
      fetchFn: async (
        _url: string,
        init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
      ) => {
        seenHeaders.push(init.headers);
        return {
          status: 200,
          headers: new Headers({ "content-length": String(exactBytes) }),
          text: async () => body,
        };
      },
    });
    const exactRes = await exactReader({
      key,
      gate: "G3",
      target: "repo:knip",
      repo: "r3dlex/superman",
      consumerRefKind: "pr",
      corpusScope: "full-corpus",
    });
    expect(exactRes.hit).toBe(true);
    expect(seenHeaders).toEqual([{}]);
  });

  test("accepts unsigned GET when content-length header is non-numeric and actual bytes are within limit", async () => {
    const keys = makeEd25519Keys();
    const key = sha("5");
    const body = makeSignedPayload({ key, privateKeyPem: keys.privateKeyPem, trustedPublicKey: keys.publicKeyPem });
    const exactBytes = Buffer.byteLength(body, "utf8");

    const nanHeaderReader = createRemoteCacheReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      publicRead: true,
      maxResponseBytes: exactBytes,
      fetchFn: async () => ({
        status: 200,
        headers: new Headers({ "content-length": "not-a-number" }),
        text: async () => body,
      }),
    });
    const nanRes = await nanHeaderReader({
      key,
      gate: "G3",
      target: "repo:knip",
      repo: "r3dlex/superman",
      consumerRefKind: "pr",
      corpusScope: "full-corpus",
    });
    expect(nanRes.hit).toBe(true);
  });

  test("reads a multi-chunk ReadableStream body at exact maxResponseBytes boundary", async () => {
    const keys = makeEd25519Keys();
    const key = sha("5");
    const body = makeSignedPayload({ key, privateKeyPem: keys.privateKeyPem, trustedPublicKey: keys.publicKeyPem });
    const exactBytes = Buffer.byteLength(body, "utf8");
    const midpoint = Math.floor(body.length / 2);
    const tracked = makeTrackableStream([body.slice(0, midpoint), body.slice(midpoint)]);

    const reader = createRemoteCacheReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      publicRead: true,
      maxResponseBytes: exactBytes,
      fetchFn: async () => ({
        status: 200,
        headers: new Headers(),
        body: tracked.stream,
        text: async () => {
          throw new Error("should read body stream incrementally");
        },
      }),
    });
    const res = await reader({
      key,
      gate: "G3",
      target: "repo:knip",
      repo: "r3dlex/superman",
      consumerRefKind: "pr",
      corpusScope: "full-corpus",
    });
    expect(res.hit).toBe(true);
    expect(tracked.isCancelled()).toBe(false);
  });

  test("cancels a chunked ReadableStream early when cumulative bytes exceed maxResponseBytes", async () => {
    const keys = makeEd25519Keys();
    const tracked = makeTrackableStream([
      "a".repeat(60),
      "b".repeat(41),
      "c".repeat(1000),
      "d".repeat(1000),
      "e".repeat(1000),
    ]);

    const reader = createRemoteCacheReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      publicRead: true,
      maxResponseBytes: 100,
      fetchFn: async () => ({
        status: 200,
        headers: new Headers(),
        body: tracked.stream,
        text: async () => "",
      }),
    });
    const res = await reader({
      key: sha("5"),
      gate: "G3",
      target: "repo:knip",
      repo: "r3dlex/superman",
      consumerRefKind: "pr",
      corpusScope: "full-corpus",
    });
    expect(res).toEqual({ hit: false, rejectionReason: "remote cache entry exceeds maximum size limit" });
    expect(tracked.isCancelled()).toBe(true);
    expect(tracked.pulls()).toBeLessThan(5);
  });

  test("treats an oversized chunked ReadableStream whose reader.cancel rejects as a size-limit miss", async () => {
    const keys = makeEd25519Keys();
    const encoder = new TextEncoder();
    const chunks = ["a".repeat(60), "b".repeat(41)];
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < chunks.length) {
          controller.enqueue(encoder.encode(chunks[index] as string));
          index += 1;
        } else {
          controller.close();
        }
      },
      cancel() {
        return Promise.reject(new Error("cancel exploded"));
      },
    });
    const reader = createRemoteCacheReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      publicRead: true,
      maxResponseBytes: 100,
      fetchFn: async () => ({
        status: 200,
        headers: new Headers(),
        body: stream,
        text: async () => "",
      }),
    });
    const res = await reader({
      key: sha("5"),
      gate: "G3",
      target: "repo:knip",
      repo: "r3dlex/superman",
      consumerRefKind: "pr",
      corpusScope: "full-corpus",
    });
    expect(res).toEqual({ hit: false, rejectionReason: "remote cache entry exceeds maximum size limit" });
  });

  test("treats an HTTP 503 response whose body.cancel rejects as a lookup miss without unhandled rejection", async () => {
    const keys = makeEd25519Keys();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("unavailable"));
        controller.close();
      },
      cancel() {
        return Promise.reject(new Error("cancel rejected"));
      },
    });
    const reader = createRemoteCacheReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      publicRead: true,
      fetchFn: async () => ({
        status: 503,
        headers: new Headers(),
        body: stream,
        text: async () => "",
      }),
    });
    const res = await reader({
      key: sha("5"),
      gate: "G3",
      target: "repo:knip",
      repo: "r3dlex/superman",
      consumerRefKind: "pr",
      corpusScope: "full-corpus",
    });
    expect(res).toEqual({ hit: false, rejectionReason: "remote cache returned HTTP 503" });
  });

  test("treats a ReadableStream error mid-read as a lookup miss", async () => {
    const keys = makeEd25519Keys();
    const failingStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("socket reset"));
      },
    });
    const reader = createRemoteCacheReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      publicRead: true,
      fetchFn: async () => ({
        status: 200,
        headers: new Headers(),
        body: failingStream,
        text: async () => "",
      }),
    });
    const res = await reader({
      key: sha("5"),
      gate: "G3",
      target: "repo:knip",
      repo: "r3dlex/superman",
      consumerRefKind: "pr",
      corpusScope: "full-corpus",
    });
    expect(res).toEqual({ hit: false, rejectionReason: "failed reading remote cache response body" });
  });

  test.each([
    { label: "HTTP 404 response", status: 404, headers: new Headers(), maxResponseBytes: 100 },
    { label: "HTTP 503 response", status: 503, headers: new Headers(), maxResponseBytes: 100 },
    {
      label: "declared content-length overflow",
      status: 200,
      headers: new Headers({ "content-length": "250" }),
      maxResponseBytes: 100,
    },
  ])("cancels response body stream on early return for $label", async ({ status, headers, maxResponseBytes }) => {
    const keys = makeEd25519Keys();
    const tracked = makeTrackableStream(["ignored"]);
    const reader = createRemoteCacheReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      publicRead: true,
      maxResponseBytes,
      fetchFn: async () => ({
        status,
        headers,
        body: tracked.stream,
        text: async () => "",
      }),
    });
    const res = await reader({
      key: sha("5"),
      gate: "G3",
      target: "repo:knip",
      repo: "r3dlex/superman",
      consumerRefKind: "pr",
      corpusScope: "full-corpus",
    });
    expect(res.hit).toBe(false);
    expect(tracked.isCancelled()).toBe(true);
  });

  test("treats SigV4 request signing failure as a lookup miss without calling fetch", async () => {
    const keys = makeEd25519Keys();
    const calls: string[] = [];
    const reader = createRemoteCacheReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      env: {
        SUPERMAN_REMOTE_CACHE_READ_ACCESS_KEY_ID: "READKEY",
        SUPERMAN_REMOTE_CACHE_READ_SECRET_ACCESS_KEY: "READSECRET",
      },
      now: () => new Date(Number.NaN),
      fetchFn: async (url: string) => {
        calls.push(url);
        return { status: 200, headers: new Headers(), text: async () => "{}" };
      },
    });
    const res = await reader({
      key: sha("5"),
      gate: "G3",
      target: "repo:knip",
      repo: "r3dlex/superman",
      consumerRefKind: "pr",
      corpusScope: "full-corpus",
    });
    expect(res).toEqual({ hit: false, rejectionReason: "failed signing remote cache request" });
    expect(calls).toEqual([]);
  });

  test("rejects G6 on remote reader with zero HTTP calls even when publicRead is enabled", async () => {
    const keys = makeEd25519Keys();
    const calls: string[] = [];
    const reader = createRemoteCacheReader({
      config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      publicRead: true,
      fetchFn: async (url: string) => {
        calls.push(url);
        return { status: 200, headers: new Headers(), text: async () => "{}" };
      },
    });
    const res = await reader({
      key: sha("6"),
      gate: "G6" as unknown as "G3",
      target: "repo:mutation",
      repo: "r3dlex/superman",
      consumerRefKind: "pr",
      corpusScope: "full-corpus",
    });
    expect(res).toEqual({ hit: false, rejectionReason: "G6 is not eligible for remote cache reuse" });
    expect(calls).toEqual([]);
  });

  test.each([
    {
      label: "tampered entry result",
      makeBody: (key: string, trusted: ReturnType<typeof makeEd25519Keys>) => {
        const valid = JSON.parse(
          makeSignedPayload({ key, privateKeyPem: trusted.privateKeyPem, trustedPublicKey: trusted.publicKeyPem }),
        ) as { entry: GateCacheEntry };
        return JSON.stringify({
          ...valid,
          entry: { ...valid.entry, result: { status: "pass", toolVersion: "tampered" } },
        });
      },
      substr: "signature verification failed",
    },
    {
      label: "wrong key inside signed entry",
      makeBody: (_key: string, trusted: ReturnType<typeof makeEd25519Keys>) =>
        makeSignedPayload({
          key: sha("f"),
          privateKeyPem: trusted.privateKeyPem,
          trustedPublicKey: trusted.publicKeyPem,
        }),
      substr: "key mismatch",
    },
    {
      label: "signature from another key",
      makeBody: (
        key: string,
        _trusted: ReturnType<typeof makeEd25519Keys>,
        other: ReturnType<typeof makeEd25519Keys>,
      ) => makeSignedPayload({ key, privateKeyPem: other.privateKeyPem, trustedPublicKey: other.publicKeyPem }),
      substr: "keyId does not match",
    },
    {
      label: "provenance repo mismatch",
      makeBody: (key: string, trusted: ReturnType<typeof makeEd25519Keys>) =>
        makeSignedPayload({
          key,
          privateKeyPem: trusted.privateKeyPem,
          trustedPublicKey: trusted.publicKeyPem,
          provenanceOverrides: { repo: "other/repo" },
        }),
      substr: "provenance mismatches entry identity",
    },
    {
      label: "provenance branch mismatch",
      makeBody: (key: string, trusted: ReturnType<typeof makeEd25519Keys>) =>
        makeSignedPayload({
          key,
          privateKeyPem: trusted.privateKeyPem,
          trustedPublicKey: trusted.publicKeyPem,
          provenanceOverrides: { branch: "other", ref: "refs/heads/other" },
        }),
      substr: "provenance mismatches entry identity",
    },
    {
      label: "provenance commitSha mismatch",
      makeBody: (key: string, trusted: ReturnType<typeof makeEd25519Keys>) =>
        makeSignedPayload({
          key,
          privateKeyPem: trusted.privateKeyPem,
          trustedPublicKey: trusted.publicKeyPem,
          provenanceOverrides: { commitSha: "e".repeat(40) },
        }),
      substr: "provenance mismatches entry identity",
    },
    {
      label: "provenance runId mismatch",
      makeBody: (key: string, trusted: ReturnType<typeof makeEd25519Keys>) =>
        makeSignedPayload({
          key,
          privateKeyPem: trusted.privateKeyPem,
          trustedPublicKey: trusted.publicKeyPem,
          provenanceOverrides: { runId: "different-run" },
        }),
      substr: "provenance mismatches entry identity",
    },
    {
      label: "provenance attempt mismatch",
      makeBody: (key: string, trusted: ReturnType<typeof makeEd25519Keys>) =>
        makeSignedPayload({
          key,
          privateKeyPem: trusted.privateKeyPem,
          trustedPublicKey: trusted.publicKeyPem,
          provenanceOverrides: { attempt: 9 },
        }),
      substr: "provenance mismatches entry identity",
    },
  ])("treats $label as a lookup miss and executes gate fresh", async ({ makeBody, substr }) => {
    const trusted = makeEd25519Keys();
    const other = makeEd25519Keys();
    const keyInput = makeKeyInput({
      gate: "G3",
      target: "repo:knip",
      comparisonInputs: { corpusScope: "full-corpus" },
    });
    const probeKey = (
      await executeCachedGateCheck({
        gate: "G3",
        target: "repo:knip",
        stage: "ci",
        keyInput,
        attempt: {
          runId: "r0",
          attempt: 1,
          branch: "ticket/a",
          refKind: "pr",
          sha: "b".repeat(40),
          repo: "r3dlex/superman",
        },
        safetyLedger: healthyLedger(),
        config: { local: false, actions: false, baseBranch: "main" },
        executeFresh: async () => ({ gate: "G3", status: "pass" }),
      })
    ).key as string;

    const payload = makeBody(probeKey, trusted, other);
    let ranFresh = 0;
    const outcome = await executeCachedGateCheck({
      gate: "G3",
      target: "repo:knip",
      stage: "ci",
      keyInput,
      attempt: {
        runId: "r1",
        attempt: 1,
        branch: "ticket/a",
        refKind: "pr",
        sha: "b".repeat(40),
        repo: "r3dlex/superman",
      },
      safetyLedger: healthyLedger(),
      config: {
        local: false,
        actions: false,
        baseBranch: "main",
        remoteReader: createRemoteCacheReader({
          config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: trusted.publicKeyPem },
          publicRead: true,
          fetchFn: async () => ({ status: 200, headers: new Headers(), text: async () => payload }),
        }),
      },
      executeFresh: async () => {
        ranFresh += 1;
        return { gate: "G3", status: "pass", toolVersion: "6.43.0" };
      },
    });
    expect(outcome.hit).toBe(false);
    expect(outcome.result.status).toBe("pass");
    expect(outcome.rejectedReasons.join("; ")).toContain(substr);
    expect(ranFresh).toBe(1);
  });

  test.each<{
    name: string;
    fetchFn: RemoteFetch;
    maxResponseBytes?: number;
    timeoutMs?: number;
    substr: string;
  }>([
    {
      name: "network Error",
      fetchFn: async () => {
        throw new Error("ECONNREFUSED");
      },
      substr: "ECONNREFUSED",
    },
    {
      name: "redirect error from fetch",
      fetchFn: async () => {
        throw new TypeError("unexpected redirect");
      },
      substr: "unexpected redirect",
    },
    {
      name: "non-Error throw",
      fetchFn: async () => {
        throw "boom";
      },
      substr: "network error",
    },
    {
      name: "HTTP 302 redirect response",
      fetchFn: async () => ({
        status: 302,
        headers: new Headers({ location: "http://169.254.169.254/latest" }),
        text: async () => "",
      }),
      substr: "HTTP 302",
    },
    {
      name: "HTTP 503",
      fetchFn: async () => ({ status: 503, headers: new Headers(), text: async () => "unavailable" }),
      substr: "HTTP 503",
    },
    {
      name: "declared content-length overflow",
      fetchFn: async () => ({ status: 200, headers: new Headers({ "content-length": "101" }), text: async () => "{}" }),
      maxResponseBytes: 100,
      substr: "maximum size limit",
    },
    {
      name: "actual body overflow",
      fetchFn: async () => ({ status: 200, headers: new Headers(), text: async () => "x".repeat(101) }),
      maxResponseBytes: 100,
      substr: "maximum size limit",
    },
    {
      name: "body read error",
      fetchFn: async () => ({
        status: 200,
        headers: new Headers(),
        text: async () => {
          throw new Error("stream broken");
        },
      }),
      substr: "failed reading",
    },
    {
      name: "malformed JSON",
      fetchFn: async () => ({ status: 200, headers: new Headers(), text: async () => "{not-json" }),
      substr: "malformed JSON",
    },
    {
      name: "request timeout",
      fetchFn: async (
        _url: string,
        init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
      ) =>
        await new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("timed out")));
        }),
      timeoutMs: 15,
      substr: "remote cache network failure:",
    },
  ])(
    "treats $name as a lookup miss without failing the gate",
    async ({ fetchFn, maxResponseBytes, timeoutMs, substr }) => {
      const keys = makeEd25519Keys();
      const reader = createRemoteCacheReader({
        config: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
        publicRead: true,
        fetchFn,
        maxResponseBytes,
        timeoutMs,
      });
      const res = await reader({
        key: sha("1"),
        gate: "G3",
        target: "repo:knip",
        repo: "r3dlex/superman",
        consumerRefKind: "pr",
        corpusScope: "full-corpus",
      });
      expect(res.hit).toBe(false);
      if (!res.hit) expect(res.rejectionReason).toContain(substr);
    },
  );

  test("returns a clean lookup miss without rejectionReason on HTTP 404", async () => {
    const keys = makeEd25519Keys();
    const cfg = { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem };
    const notFound = await createRemoteCacheReader({
      config: cfg,
      publicRead: true,
      fetchFn: async () => ({ status: 404, headers: new Headers(), text: async () => "" }),
    })({
      key: sha("1"),
      gate: "G3",
      target: "repo:knip",
      repo: "r3dlex/superman",
      consumerRefKind: "pr",
      corpusScope: "full-corpus",
    });
    expect(notFound).toEqual({ hit: false });
  });

  test("rejects an invalid cache key format on remote reader before issuing HTTP requests", async () => {
    const keys = makeEd25519Keys();
    const cfg = { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem };
    const badLoc = await createRemoteCacheReader({ config: cfg, publicRead: true })({
      key: "not-a-digest",
      gate: "G3",
      target: "repo:knip",
      repo: "r3dlex/superman",
      consumerRefKind: "pr",
      corpusScope: "full-corpus",
    });
    expect(badLoc).toEqual({ hit: false, rejectionReason: "remote cache key must be a sha256 digest" });
  });

  test("fetchWithTimeout resolves HTTP response when fetch completes within timeout", async () => {
    const res = await fetchWithTimeout(
      async () => ({ status: 200, headers: new Headers(), text: async () => "ok" }),
      "https://r2.example.test/x",
      { method: "GET", headers: {} },
      5_000,
    );
    expect(res.ok).toBe(true);
  });

  test.each([
    {
      label: "ci without private read credentials",
      stage: "ci" as const,
      env: {},
      prefix: "superman",
      expected: false,
    },
    {
      label: "nightly even with public read enabled",
      stage: "nightly" as const,
      env: { SUPERMAN_REMOTE_CACHE_PUBLIC_READ: "1" },
      prefix: "superman",
      expected: false,
    },
    {
      label: "ci with unsafe bucketPrefix",
      stage: "ci" as const,
      env: { SUPERMAN_REMOTE_CACHE_PUBLIC_READ: "1" },
      prefix: "../escape",
      expected: false,
    },
    {
      label: "ci with readable public remote cache",
      stage: "ci" as const,
      env: { SUPERMAN_REMOTE_CACHE_PUBLIC_READ: "1" },
      prefix: "superman",
      expected: true,
    },
  ])("isStageGateCacheActive returns $expected for $label", ({ stage, env, prefix, expected }) => {
    const keys = makeEd25519Keys();
    const cfg = makeStageRemoteConfig(keys.publicKeyPem, prefix);
    expect(isStageGateCacheActive({ stage, config: cfg, env })).toBe(expected);
  });

  test("prepareStageGateCache auto-wires read-only remote reader on ci when remote config is readable", async () => {
    const keys = makeEd25519Keys();
    const cfg = makeStageRemoteConfig(keys.publicKeyPem);
    const originalFetch = globalThis.fetch;
    const fetchedUrls: string[] = [];
    const cacheDir = mkdtempSync(join(tmpdir(), "superman-stage-remote-auto-"));
    globalThis.fetch = (async (input: string | URL | Request) => {
      fetchedUrls.push(String(input));
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      const prepared = await prepareStageGateCache({
        root: process.cwd(),
        scanRoot: process.cwd(),
        stage: "ci",
        baseSha: "a".repeat(40),
        evaluatedSha: "b".repeat(40),
        branch: "ticket/demo-01",
        baseBranch: "main",
        config: cfg,
        safetyLedger: healthyLedger(),
        policyTools: { knip: "6.43.0" },
        policyInputs: [],
        candidateFiles: ["src/main.ts"],
        gitTarget: { host: nodeHost(), env: cleanAffectedEnv() },
        env: { SUPERMAN_REMOTE_CACHE_PUBLIC_READ: "1" },
        now: () => new Date("2026-12-16T12:00:00.000Z"),
        realNodeHostVerified: true,
        gateCache: {
          localCacheDir: cacheDir,
          checkerDigests: { knip: sha("1") },
          executionIdentity: { provider: "self-hosted", runnerSoftware: "actions-runner-2.338.2" },
        },
      });
      expect(prepared.active).toBe(true);
      if (prepared.active) {
        const out = await prepared.runUnit(
          {
            gate: "G3",
            target: "repo:knip",
            argv: ["pnpm", "exec", "knip"],
            sourceFiles: ["src/main.ts"],
            comparisonInputs: { corpusScope: "full-corpus" },
          },
          async () => ({ gate: "G3", status: "pass" }),
        );
        expect(out.incompleteReasons).toEqual([]);
        expect(out.hit).toBe(false);
        expect(fetchedUrls.some((url) => url.startsWith("https://r2.example.test/bucket/superman/v1/"))).toBe(true);
      }
    } finally {
      globalThis.fetch = originalFetch;
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  test("prepareStageGateCache prefers an explicit remoteReader override over config auto-wiring", async () => {
    const keys = makeEd25519Keys();
    const cfg = makeStageRemoteConfig(keys.publicKeyPem);
    const cacheDir = mkdtempSync(join(tmpdir(), "superman-stage-remote-override-"));
    let customReaderCalled = 0;
    try {
      const overridden = await prepareStageGateCache({
        root: process.cwd(),
        scanRoot: process.cwd(),
        stage: "ci",
        baseSha: "a".repeat(40),
        evaluatedSha: "b".repeat(40),
        branch: "ticket/demo-01",
        baseBranch: "main",
        config: cfg,
        safetyLedger: healthyLedger(),
        policyTools: { knip: "6.43.0" },
        policyInputs: [],
        candidateFiles: ["src/main.ts"],
        gitTarget: { host: nodeHost(), env: cleanAffectedEnv() },
        env: { SUPERMAN_REMOTE_CACHE_PUBLIC_READ: "1" },
        now: () => new Date("2026-12-16T12:00:00.000Z"),
        realNodeHostVerified: true,
        gateCache: {
          localCacheDir: cacheDir,
          checkerDigests: { knip: sha("1") },
          executionIdentity: { provider: "self-hosted", runnerSoftware: "actions-runner-2.338.2" },
          remoteReader: async () => {
            customReaderCalled += 1;
            return { hit: false };
          },
        },
      });
      expect(overridden.active).toBe(true);
      if (overridden.active) {
        await overridden.runUnit(
          {
            gate: "G3",
            target: "repo:knip",
            argv: ["pnpm", "exec", "knip"],
            sourceFiles: ["src/main.ts"],
            comparisonInputs: { corpusScope: "full-corpus" },
          },
          async () => ({ gate: "G3", status: "pass" }),
        );
        expect(customReaderCalled).toBe(1);
      }
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  test("prepareStageGateCache skips auto-wiring remote reader when private remote cache lacks read credentials", async () => {
    const keys = makeEd25519Keys();
    const cfg = makeStageRemoteConfig(keys.publicKeyPem);
    const cacheDir = mkdtempSync(join(tmpdir(), "superman-stage-remote-private-"));
    try {
      const skippedPrivate = await prepareStageGateCache({
        root: process.cwd(),
        scanRoot: process.cwd(),
        stage: "ci",
        baseSha: "a".repeat(40),
        evaluatedSha: "b".repeat(40),
        branch: "ticket/demo-01",
        baseBranch: "main",
        config: cfg,
        safetyLedger: healthyLedger(),
        policyTools: { knip: "6.43.0" },
        policyInputs: [],
        candidateFiles: ["src/main.ts"],
        gitTarget: { host: nodeHost(), env: cleanAffectedEnv() },
        env: {},
        now: () => new Date("2026-12-16T12:00:00.000Z"),
        realNodeHostVerified: true,
        gateCache: {
          localCacheDir: cacheDir,
          checkerDigests: { knip: sha("1") },
          executionIdentity: { provider: "self-hosted", runnerSoftware: "actions-runner-2.338.2" },
        },
      });
      expect(skippedPrivate.active).toBe(true);
      if (skippedPrivate.active) {
        const out = await skippedPrivate.runUnit(
          {
            gate: "G3",
            target: "repo:knip",
            argv: ["pnpm", "exec", "knip"],
            sourceFiles: ["src/main.ts"],
            comparisonInputs: { corpusScope: "full-corpus" },
          },
          async () => ({ gate: "G3", status: "pass" }),
        );
        expect(out.permissionReasons).toEqual(["gate cache is disabled in configuration"]);
        expect(out.rejectedReasons).toEqual([]);
      }
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
