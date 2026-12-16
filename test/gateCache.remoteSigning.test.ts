import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  loadSigningPrivateKeyFromEnv,
  parseEd25519PrivateKey,
  parseEd25519PublicKey,
  REMOTE_CACHE_ENVELOPE_SCHEMA,
  type RemoteWriteProvenance,
  signRemoteCacheEnvelope,
  validateRemoteWriteProvenance,
  verifyRemoteCacheEnvelope,
} from "../src/cache/remoteSigning.ts";
import type { GateCacheEntry } from "../src/cache/types.ts";
import { makeEd25519Keys, sha } from "./support/gateCacheFixtures.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeEd25519KeyFormats() {
  const { publicKeyPem, privateKeyPem } = makeEd25519Keys();
  const spkiDer = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  const raw32 = spkiDer.subarray(spkiDer.length - 32);
  return {
    publicKeyPem,
    privateKeyPem,
    compactRaw: `ed25519:${raw32.toString("base64")}`,
    compactRawPadded: `ed25519:  ${raw32.toString("base64")}  `,
    compactDer: `ed25519:${spkiDer.toString("base64")}`,
  };
}

function makeProvenance(overrides: Partial<RemoteWriteProvenance> = {}): RemoteWriteProvenance {
  return {
    repo: "r3dlex/superman",
    ref: "refs/heads/main",
    branch: "main",
    eventName: "push",
    runId: "run-42",
    attempt: 1,
    commitSha: "a".repeat(40),
    artifactDigest: sha("1"),
    profileId: "linux-x64-ci",
    profilePolicyHash: sha("2"),
    platform: "linux-x64",
    runtimeEngine: "deno",
    runtimeVersion: "2.9.8",
    runtimeLaunchForm: "source",
    runtimeExecutableDigest: sha("3"),
    ...overrides,
  };
}

function makeEntry(): GateCacheEntry {
  return {
    schema: "superman.gate-cache-entry/1",
    key: sha("9"),
    innerKeyDigest: sha("9"),
    gate: "G3",
    target: "repo:knip",
    tier: "remote",
    namespace: "main",
    producerRefKind: "main",
    producerBranch: "main",
    producerSha: "a".repeat(40),
    producerRunId: "run-42",
    producerAttempt: 1,
    corpusScope: "full-corpus",
    repo: "r3dlex/superman",
    recordedAt: "2026-12-16T12:00:00.000Z",
    result: { status: "pass", toolVersion: "6.43.0" },
  };
}

describe("Ed25519 remote cache key parsing and signing", () => {
  test("parses SPKI PEM, padded raw 32-byte ed25519:, and DER ed25519: public keys to the same keyId", () => {
    const keys = makeEd25519KeyFormats();
    const pem = parseEd25519PublicKey(keys.publicKeyPem);
    const raw = parseEd25519PublicKey(keys.compactRaw);
    const padded = parseEd25519PublicKey(keys.compactRawPadded);
    const der = parseEd25519PublicKey(keys.compactDer);

    expect(pem.ok).toBe(true);
    expect(raw.ok).toBe(true);
    expect(padded.ok).toBe(true);
    expect(der.ok).toBe(true);
    if (pem.ok && raw.ok && padded.ok && der.ok) {
      expect(raw.keyId).toBe(pem.keyId);
      expect(padded.keyId).toBe(pem.keyId);
      expect(der.keyId).toBe(pem.keyId);
      expect(pem.keyId).toMatch(/^sha256-[0-9a-f]{64}$/u);
    }
  });

  test.each([
    { label: "empty string", raw: "   ", substr: "missing" },
    { label: "invalid compact base64", raw: "ed25519:not*valid!", substr: "invalid ed25519 encoding" },
    { label: "empty compact payload", raw: "ed25519:   ", substr: "invalid ed25519 encoding" },
    { label: "non-PEM plain text", raw: "not-a-key", substr: "must be a PEM public key or ed25519 value" },
    {
      label: "corrupt PEM",
      raw: "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----",
      substr: "not a valid Ed25519",
    },
  ])("parseEd25519PublicKey rejects $label", ({ raw, substr }) => {
    const res = parseEd25519PublicKey(raw);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain(substr);
  });

  test("parseEd25519PublicKey accepts a whitespace-padded CRLF SPKI PEM", () => {
    const keys = makeEd25519Keys();
    const expected = parseEd25519PublicKey(keys.publicKeyPem);
    const padded = parseEd25519PublicKey(`  \r\n${keys.publicKeyPem.replaceAll("\n", "\r\n")}\r\n  `);
    expect(expected.ok && padded.ok).toBe(true);
    if (expected.ok && padded.ok) expect(padded.keyId).toBe(expected.keyId);
  });

  test("parseEd25519PublicKey accepts a whitespace-padded compact ed25519: key", () => {
    const keys = makeEd25519KeyFormats();
    const expected = parseEd25519PublicKey(keys.publicKeyPem);
    const padded = parseEd25519PublicKey(`  ${keys.compactRaw}  `);
    expect(expected.ok && padded.ok).toBe(true);
    if (expected.ok && padded.ok) expect(padded.keyId).toBe(expected.keyId);
  });

  test("parseEd25519PublicKey refuses a private key PEM rather than deriving a public key", () => {
    const keys = makeEd25519Keys();
    expect(parseEd25519PublicKey(keys.privateKeyPem)).toEqual({
      ok: false,
      reason: "remote cache public key must be a PEM public key or ed25519 value",
    });
  });

  test.each([
    {
      label: "empty PUBLIC KEY block",
      makePem: () => "-----BEGIN PUBLIC KEY-----\n-----END PUBLIC KEY-----",
    },
    {
      label: "missing END PUBLIC KEY footer",
      makePem: (keys: { publicKeyPem: string }) => keys.publicKeyPem.replace("-----END PUBLIC KEY-----", ""),
    },
    {
      label: "wrong PEM header with valid END PUBLIC KEY footer",
      makePem: (keys: { publicKeyPem: string }) =>
        keys.publicKeyPem.replace("-----BEGIN PUBLIC KEY-----", "-----BEGIN PRIVATE KEY-----"),
    },
    {
      label: "valid BEGIN PUBLIC KEY header with wrong PEM footer",
      makePem: (keys: { publicKeyPem: string }) =>
        keys.publicKeyPem.replace("-----END PUBLIC KEY-----", "-----END PRIVATE KEY-----"),
    },
    {
      label: "multi-block PEM appending a PRIVATE KEY",
      makePem: (keys: { publicKeyPem: string; privateKeyPem: string }) =>
        `${keys.publicKeyPem.trim()}\n${keys.privateKeyPem.trim()}`,
    },
    {
      label: "multi-block PEM smuggling PRIVATE KEY between PUBLIC KEY markers",
      makePem: (keys: { publicKeyPem: string; privateKeyPem: string }) =>
        `-----BEGIN PUBLIC KEY-----\n-----END PUBLIC KEY-----\n${keys.privateKeyPem.trim()}\n-----END PUBLIC KEY-----`,
    },
  ])("parseEd25519PublicKey rejects $label", ({ makePem }) => {
    const keys = makeEd25519Keys();
    expect(parseEd25519PublicKey(makePem(keys))).toEqual({
      ok: false,
      reason: "remote cache public key must be a PEM public key or ed25519 value",
    });
  });

  test("parseEd25519PublicKey rejects an RSA public key", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pubRes = parseEd25519PublicKey(rsa.publicKey.export({ type: "spki", format: "pem" }).toString());
    expect(pubRes).toEqual({ ok: false, reason: "remote cache public key must use Ed25519" });
  });

  test("parseEd25519PrivateKey rejects an RSA private key", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const privRes = parseEd25519PrivateKey(rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString());
    expect(privRes).toEqual({ ok: false, reason: "remote cache signing key must use Ed25519" });
  });

  test("parseEd25519PrivateKey rejects a blank signing key", () => {
    expect(parseEd25519PrivateKey("  ")).toEqual({ ok: false, reason: "remote cache signing key is missing" });
  });

  test("parseEd25519PrivateKey rejects a malformed signing key", () => {
    expect(parseEd25519PrivateKey("not-a-key")).toEqual({
      ok: false,
      reason: "remote cache signing key is not a valid Ed25519 private key",
    });
  });

  test("loadSigningPrivateKeyFromEnv loads an inline signing private key PEM from environment", () => {
    const keys = makeEd25519Keys();
    const loaded = loadSigningPrivateKeyFromEnv({ SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem });
    expect(loaded.ok).toBe(true);
  });

  test("loadSigningPrivateKeyFromEnv loads a signing private key from a mode-0600 file path", () => {
    const keys = makeEd25519Keys();
    const dir = mkdtempSync(join(tmpdir(), "superman-rkey-ok-"));
    dirs.push(dir);
    const keyFile = join(dir, "writer.pem");
    writeFileSync(keyFile, keys.privateKeyPem, "utf8");
    chmodSync(keyFile, 0o600);
    const loaded = loadSigningPrivateKeyFromEnv({ SUPERMAN_REMOTE_CACHE_SIGNING_KEY_PATH: keyFile });
    const inline = loadSigningPrivateKeyFromEnv({ SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem });
    expect(loaded.ok && inline.ok).toBe(true);
    if (loaded.ok && inline.ok) expect(loaded.publicKeyId).toBe(inline.publicKeyId);
  });

  test("loadSigningPrivateKeyFromEnv refuses missing signing key environment variables", () => {
    expect(loadSigningPrivateKeyFromEnv({})).toEqual({
      ok: false,
      reason: "remote cache signing key is not configured",
    });
  });

  test("loadSigningPrivateKeyFromEnv refuses a nonexistent signing key path", () => {
    const dir = mkdtempSync(join(tmpdir(), "superman-rkey-missing-"));
    dirs.push(dir);
    expect(loadSigningPrivateKeyFromEnv({ SUPERMAN_REMOTE_CACHE_SIGNING_KEY_PATH: join(dir, "missing.pem") })).toEqual({
      ok: false,
      reason: "remote cache signing key file is unreadable",
    });
  });

  test("loadSigningPrivateKeyFromEnv refuses a directory as a signing key path", () => {
    const dir = mkdtempSync(join(tmpdir(), "superman-rkey-dir-"));
    dirs.push(dir);
    const subDir = join(dir, "dir-as-key");
    mkdirSync(subDir);
    expect(loadSigningPrivateKeyFromEnv({ SUPERMAN_REMOTE_CACHE_SIGNING_KEY_PATH: subDir })).toEqual({
      ok: false,
      reason: "remote cache signing key path must be a regular file",
    });
  });

  test("loadSigningPrivateKeyFromEnv refuses a signing key file with permissions wider than 0600", () => {
    const keys = makeEd25519Keys();
    const dir = mkdtempSync(join(tmpdir(), "superman-rkey-mode-"));
    dirs.push(dir);
    const keyFile = join(dir, "writer.pem");
    writeFileSync(keyFile, keys.privateKeyPem, "utf8");
    chmodSync(keyFile, 0o644);
    expect(loadSigningPrivateKeyFromEnv({ SUPERMAN_REMOTE_CACHE_SIGNING_KEY_PATH: keyFile })).toEqual({
      ok: false,
      reason: "remote cache signing key file mode is wider than 600",
    });
  });

  test("loadSigningPrivateKeyFromEnv refuses an unreadable mode-0000 signing key file", () => {
    const keys = makeEd25519Keys();
    const dir = mkdtempSync(join(tmpdir(), "superman-rkey-unreadable-"));
    dirs.push(dir);
    const keyFile = join(dir, "writer.pem");
    writeFileSync(keyFile, keys.privateKeyPem, "utf8");
    chmodSync(keyFile, 0o000);
    try {
      expect(loadSigningPrivateKeyFromEnv({ SUPERMAN_REMOTE_CACHE_SIGNING_KEY_PATH: keyFile })).toEqual({
        ok: false,
        reason: "remote cache signing key file is unreadable",
      });
    } finally {
      chmodSync(keyFile, 0o600);
    }
  });

  test("signs and verifies a canonical Ed25519 remote cache envelope round-trip", () => {
    const keys = makeEd25519KeyFormats();
    const priv = parseEd25519PrivateKey(keys.privateKeyPem);
    expect(priv.ok).toBe(true);
    if (!priv.ok) return;

    const signed = signRemoteCacheEnvelope({
      entry: makeEntry(),
      provenance: makeProvenance(),
      privateKey: priv.key,
      privateKeyPublicId: priv.publicKeyId,
      trustedPublicKey: keys.publicKeyPem,
      signedAt: "2026-12-16T12:05:00.000Z",
    });
    expect(signed.ok).toBe(true);
    if (!signed.ok) return;

    const verified = verifyRemoteCacheEnvelope(JSON.parse(signed.serialized), keys.compactRaw);
    expect(verified.ok).toBe(true);
    if (verified.ok) expect(verified.envelope).toEqual(signed.envelope);
  });

  test.each([
    {
      label: "invalid signedAt",
      patch: () => ({ signedAt: "not-a-timestamp" }),
      expected: "remote cache envelope signedAt must be a valid UTC ISO timestamp",
    },
    {
      label: "invalid provenance eventName",
      patch: () => ({ provenance: makeProvenance({ eventName: "pull_request" as unknown as "push" }) }),
      expected: "remote cache provenance eventName must be push or schedule",
    },
    {
      label: "invalid trustedPublicKey",
      patch: () => ({ trustedPublicKey: "bad-key" }),
      expected: "remote cache public key must be a PEM public key or ed25519 value",
    },
    {
      label: "mismatched private/public keypair",
      patch: (otherPub: string) => ({ trustedPublicKey: otherPub }),
      expected: "remote cache signing key does not match configured publicKey",
    },
  ])("signRemoteCacheEnvelope refuses $label", ({ patch, expected }) => {
    const keysA = makeEd25519Keys();
    const keysB = makeEd25519Keys();
    const privA = parseEd25519PrivateKey(keysA.privateKeyPem);
    expect(privA.ok).toBe(true);
    if (!privA.ok) return;

    const res = signRemoteCacheEnvelope({
      entry: makeEntry(),
      provenance: makeProvenance(),
      privateKey: privA.key,
      privateKeyPublicId: privA.publicKeyId,
      trustedPublicKey: keysA.publicKeyPem,
      signedAt: "2026-12-16T12:05:00.000Z",
      ...patch(keysB.publicKeyPem),
    });
    expect(res).toEqual({ ok: false, reason: expected });
  });

  test.each([
    { label: "non-object", value: null, substr: "must be an object" },
    { label: "blank repo", value: makeProvenance({ repo: " " }), substr: "missing repo" },
    { label: "non-branch ref", value: makeProvenance({ ref: "refs/pull/1/merge" }), substr: "ref must match branch" },
    {
      label: "branch ref mismatching branch field",
      value: makeProvenance({ ref: "refs/heads/other", branch: "main" }),
      substr: "ref must match branch",
    },
    { label: "blank branch", value: makeProvenance({ branch: "" }), substr: "missing branch" },
    {
      label: "invalid eventName",
      value: makeProvenance({ eventName: "pull_request" as unknown as "push" }),
      substr: "push or schedule",
    },
    { label: "blank runId", value: makeProvenance({ runId: "" }), substr: "missing runId" },
    { label: "zero attempt", value: makeProvenance({ attempt: 0 }), substr: "invalid attempt" },
    { label: "non-integer attempt", value: makeProvenance({ attempt: 1.5 }), substr: "invalid attempt" },
    { label: "invalid commitSha", value: makeProvenance({ commitSha: "xyz" }), substr: "invalid commitSha" },
    {
      label: "invalid artifactDigest",
      value: makeProvenance({ artifactDigest: "bad" }),
      substr: "invalid artifactDigest",
    },
    { label: "blank profileId", value: makeProvenance({ profileId: "" }), substr: "missing profileId" },
    {
      label: "invalid profilePolicyHash",
      value: makeProvenance({ profilePolicyHash: "bad" }),
      substr: "invalid profilePolicyHash",
    },
    { label: "blank platform", value: makeProvenance({ platform: "" }), substr: "missing platform" },
    {
      label: "invalid runtimeEngine",
      value: makeProvenance({ runtimeEngine: "bun" as unknown as "deno" }),
      substr: "invalid runtimeEngine",
    },
    { label: "blank runtimeVersion", value: makeProvenance({ runtimeVersion: "" }), substr: "missing runtimeVersion" },
    {
      label: "invalid runtimeLaunchForm",
      value: makeProvenance({ runtimeLaunchForm: "wasm" as unknown as "source" }),
      substr: "invalid runtimeLaunchForm",
    },
    {
      label: "invalid runtimeExecutableDigest",
      value: makeProvenance({ runtimeExecutableDigest: "bad" }),
      substr: "invalid runtimeExecutableDigest",
    },
  ])("validateRemoteWriteProvenance rejects $label", ({ value, substr }) => {
    expect(validateRemoteWriteProvenance(value)).toContain(substr);
  });

  test("validateRemoteWriteProvenance accepts schedule, node, and compiled provenance values", () => {
    expect(
      validateRemoteWriteProvenance(
        makeProvenance({ eventName: "schedule", runtimeEngine: "node", runtimeLaunchForm: "compiled" }),
      ),
    ).toBeUndefined();
  });

  test.each([
    {
      label: "invalid trusted public key",
      mutate: (valid: Record<string, unknown>) => ({ raw: valid, key: "bad-key" }),
      expected: "remote cache public key must be a PEM public key or ed25519 value",
    },
    {
      label: "non-object envelope",
      mutate: (_valid: Record<string, unknown>, pub: string) => ({ raw: "not-an-object", key: pub }),
      expected: "remote cache envelope must be a JSON object",
    },
    {
      label: "unsupported envelope schema",
      mutate: (valid: Record<string, unknown>, pub: string) => ({ raw: { ...valid, schema: "other/1" }, key: pub }),
      expected: "unsupported remote cache envelope schema: other/1",
    },
    {
      label: "unsupported signature algorithm",
      mutate: (valid: Record<string, unknown>, pub: string) => ({ raw: { ...valid, algorithm: "RS256" }, key: pub }),
      expected: "unsupported remote cache signature algorithm: RS256",
    },
    {
      label: "wrong trusted key fingerprint",
      mutate: (valid: Record<string, unknown>, _pub: string, otherPub: string) => ({ raw: valid, key: otherPub }),
      expected: "remote cache envelope keyId does not match configured publicKey",
    },
    {
      label: "invalid signedAt timestamp",
      mutate: (valid: Record<string, unknown>, pub: string) => ({ raw: { ...valid, signedAt: "bad-date" }, key: pub }),
      expected: "remote cache envelope has invalid signedAt",
    },
    {
      label: "missing entry object",
      mutate: (valid: Record<string, unknown>, pub: string) => ({ raw: { ...valid, entry: "bad" }, key: pub }),
      expected: "remote cache envelope missing entry",
    },
    {
      label: "invalid provenance object",
      mutate: (valid: Record<string, unknown>, pub: string) => ({ raw: { ...valid, provenance: {} }, key: pub }),
      expected: "remote cache provenance missing repo",
    },
    {
      label: "malformed base64 signature",
      mutate: (valid: Record<string, unknown>, pub: string) => ({ raw: { ...valid, signature: "bad*sig" }, key: pub }),
      expected: "remote cache envelope has malformed signature",
    },
    {
      label: "invalid signature byte length",
      mutate: (valid: Record<string, unknown>, pub: string) => ({
        raw: { ...valid, signature: Buffer.alloc(32).toString("base64") },
        key: pub,
      }),
      expected: "remote cache envelope signature length is invalid",
    },
    {
      label: "tampered entry result",
      mutate: (valid: Record<string, unknown>, pub: string) => ({
        raw: {
          ...valid,
          entry: { ...(valid.entry as GateCacheEntry), result: { status: "pass", toolVersion: "9.9.9" } },
        },
        key: pub,
      }),
      expected: "remote cache envelope signature verification failed",
    },
    {
      label: "wrong 64-byte signature bytes",
      mutate: (valid: Record<string, unknown>, pub: string) => ({
        raw: { ...valid, schema: REMOTE_CACHE_ENVELOPE_SCHEMA, signature: Buffer.alloc(64, 1).toString("base64") },
        key: pub,
      }),
      expected: "remote cache envelope signature verification failed",
    },
    {
      label: "circular entry structure throwing during canonical payload hashing",
      mutate: (valid: Record<string, unknown>, pub: string) => {
        const circular: Record<string, unknown> = { ...(valid.entry as Record<string, unknown>) };
        circular.self = circular;
        return { raw: { ...valid, entry: circular }, key: pub };
      },
      expected: "remote cache envelope signature verification failed",
    },
  ])("verifyRemoteCacheEnvelope rejects $label", ({ mutate, expected }) => {
    const keysA = makeEd25519Keys();
    const keysB = makeEd25519Keys();
    const privA = parseEd25519PrivateKey(keysA.privateKeyPem);
    expect(privA.ok).toBe(true);
    if (!privA.ok) return;

    const signed = signRemoteCacheEnvelope({
      entry: makeEntry(),
      provenance: makeProvenance(),
      privateKey: privA.key,
      privateKeyPublicId: privA.publicKeyId,
      trustedPublicKey: keysA.publicKeyPem,
      signedAt: "2026-12-16T12:05:00.000Z",
    });
    expect(signed.ok).toBe(true);
    if (!signed.ok) return;

    const { raw, key } = mutate(
      signed.envelope as unknown as Record<string, unknown>,
      keysA.publicKeyPem,
      keysB.publicKeyPem,
    );
    expect(verifyRemoteCacheEnvelope(raw, key)).toEqual({ ok: false, reason: expected });
  });
});
