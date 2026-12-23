import { createHash, createPrivateKey, createPublicKey, type KeyObject, sign, verify } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { parseStrictUtcTimestamp } from "../affected/safetyLedger.ts";
import { canonicalJson } from "../canonicalJson.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import { isHexSha, isSha256Digest } from "./key.ts";
import type { GateCacheEntry } from "./types.ts";

export const REMOTE_CACHE_ENVELOPE_SCHEMA = "superman.remote-cache-entry/1" as const;

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;
const PEM_PUBLIC_HEADER = "-----BEGIN PUBLIC KEY-----";
const PEM_PUBLIC_FOOTER = "-----END PUBLIC KEY-----";

function isSinglePublicKeyPem(trimmed: string): boolean {
  const lines = trimmed.replaceAll("\r\n", "\n").split("\n");
  if (lines[0] !== PEM_PUBLIC_HEADER || lines.at(-1) !== PEM_PUBLIC_FOOTER) return false;
  return BASE64_PATTERN.test(lines.slice(1, -1).join(""));
}

export type RemoteWriteProvenance = {
  repo: string;
  ref: string;
  branch: string;
  eventName: "push" | "schedule";
  runId: string;
  attempt: number;
  commitSha: string;
  artifactDigest: string;
  profileId: string;
  profilePolicyHash: string;
  platform: string;
  runtimeEngine: "deno" | "node";
  runtimeVersion: string;
  runtimeLaunchForm: "source" | "compiled";
  runtimeExecutableDigest: string;
};

export type RemoteCacheEnvelope = {
  schema: typeof REMOTE_CACHE_ENVELOPE_SCHEMA;
  algorithm: "Ed25519";
  keyId: string;
  signedAt: string;
  entry: GateCacheEntry;
  provenance: RemoteWriteProvenance;
  signature: string;
};

function keyFingerprint(pubKey: KeyObject): string {
  const der = pubKey.export({ type: "spki", format: "der" });
  return `sha256-${createHash("sha256").update(der).digest("hex")}`;
}

export function parseEd25519PublicKey(
  raw: string,
): { ok: true; key: KeyObject; keyId: string } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "remote cache public key is missing" };
  let keyObj: KeyObject;
  try {
    if (trimmed.startsWith("ed25519:")) {
      const encoded = trimmed.slice("ed25519:".length).trim();
      if (!encoded || !BASE64_PATTERN.test(encoded)) {
        return { ok: false, reason: "remote cache public key has invalid ed25519 encoding" };
      }
      const bytes = Buffer.from(encoded, "base64");
      const der = bytes.length === 32 ? Buffer.concat([ED25519_SPKI_PREFIX, bytes]) : bytes;
      keyObj = createPublicKey({ key: der, format: "der", type: "spki" });
    } else {
      if (!isSinglePublicKeyPem(trimmed)) {
        return { ok: false, reason: "remote cache public key must be a PEM public key or ed25519 value" };
      }
      keyObj = createPublicKey(trimmed);
    }
  } catch {
    return { ok: false, reason: "remote cache public key is not a valid Ed25519 public key" };
  }
  if (keyObj.asymmetricKeyType !== "ed25519") {
    return { ok: false, reason: "remote cache public key must use Ed25519" };
  }
  return { ok: true, key: keyObj, keyId: keyFingerprint(keyObj) };
}

export function parseEd25519PrivateKey(
  raw: string,
): { ok: true; key: KeyObject; publicKeyId: string } | { ok: false; reason: string } {
  const trimmed = nonEmptyText(raw);
  if (!trimmed) return { ok: false, reason: "remote cache signing key is missing" };
  let keyObj: KeyObject;
  try {
    keyObj = createPrivateKey(trimmed);
  } catch {
    return { ok: false, reason: "remote cache signing key is not a valid Ed25519 private key" };
  }
  if (keyObj.asymmetricKeyType !== "ed25519") {
    return { ok: false, reason: "remote cache signing key must use Ed25519" };
  }
  const derivedPub = createPublicKey(keyObj);
  return { ok: true, key: keyObj, publicKeyId: keyFingerprint(derivedPub) };
}

export function loadSigningPrivateKeyFromEnv(
  env: Record<string, string | undefined>,
): { ok: true; key: KeyObject; publicKeyId: string } | { ok: false; reason: string } {
  const inline = nonEmptyText(env.SUPERMAN_REMOTE_CACHE_SIGNING_KEY);
  if (inline) return parseEd25519PrivateKey(inline);
  const keyPath = nonEmptyText(env.SUPERMAN_REMOTE_CACHE_SIGNING_KEY_PATH);
  if (!keyPath) return { ok: false, reason: "remote cache signing key is not configured" };
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(keyPath);
  } catch {
    return { ok: false, reason: "remote cache signing key file is unreadable" };
  }
  if (!stat.isFile()) return { ok: false, reason: "remote cache signing key path must be a regular file" };
  if ((stat.mode & 0o177) !== 0) return { ok: false, reason: "remote cache signing key file mode is wider than 600" };
  try {
    return parseEd25519PrivateKey(readFileSync(keyPath, "utf8"));
  } catch {
    return { ok: false, reason: "remote cache signing key file is unreadable" };
  }
}

export function validateRemoteWriteProvenance(raw: unknown): string | undefined {
  const obj = asObject(raw);
  if (!obj) return "remote cache provenance must be an object";
  if (!nonEmptyText(obj.repo)) return "remote cache provenance missing repo";
  if (!nonEmptyText(obj.branch)) return "remote cache provenance missing branch";
  if (obj.ref !== `refs/heads/${obj.branch as string}`) {
    return "remote cache provenance ref must match branch";
  }
  if (obj.eventName !== "push" && obj.eventName !== "schedule") {
    return "remote cache provenance eventName must be push or schedule";
  }
  if (!nonEmptyText(obj.runId)) return "remote cache provenance missing runId";
  if (!Number.isSafeInteger(obj.attempt) || (obj.attempt as number) < 1) {
    return "remote cache provenance invalid attempt";
  }
  if (!isHexSha(obj.commitSha)) return "remote cache provenance invalid commitSha";
  if (!isSha256Digest(obj.artifactDigest)) return "remote cache provenance invalid artifactDigest";
  if (!nonEmptyText(obj.profileId)) return "remote cache provenance missing profileId";
  if (!isSha256Digest(obj.profilePolicyHash)) return "remote cache provenance invalid profilePolicyHash";
  if (!nonEmptyText(obj.platform)) return "remote cache provenance missing platform";
  if (obj.runtimeEngine !== "deno" && obj.runtimeEngine !== "node") {
    return "remote cache provenance invalid runtimeEngine";
  }
  if (!nonEmptyText(obj.runtimeVersion)) return "remote cache provenance missing runtimeVersion";
  if (obj.runtimeLaunchForm !== "source" && obj.runtimeLaunchForm !== "compiled") {
    return "remote cache provenance invalid runtimeLaunchForm";
  }
  if (!isSha256Digest(obj.runtimeExecutableDigest)) {
    return "remote cache provenance invalid runtimeExecutableDigest";
  }
  return undefined;
}

function envelopeSigningPayload(envelope: Omit<RemoteCacheEnvelope, "signature">): string {
  return canonicalJson({
    schema: envelope.schema,
    algorithm: envelope.algorithm,
    keyId: envelope.keyId,
    signedAt: envelope.signedAt,
    entry: envelope.entry,
    provenance: envelope.provenance,
  });
}

export function signRemoteCacheEnvelope(params: {
  entry: GateCacheEntry;
  provenance: RemoteWriteProvenance;
  privateKey: KeyObject;
  privateKeyPublicId: string;
  trustedPublicKey: string;
  signedAt: string;
}): { ok: true; envelope: RemoteCacheEnvelope; serialized: string } | { ok: false; reason: string } {
  if (parseStrictUtcTimestamp(params.signedAt) === undefined) {
    return { ok: false, reason: "remote cache envelope signedAt must be a valid UTC ISO timestamp" };
  }
  const provErr = validateRemoteWriteProvenance(params.provenance);
  if (provErr) return { ok: false, reason: provErr };
  const pub = parseEd25519PublicKey(params.trustedPublicKey);
  if (!pub.ok) return pub;
  if (params.privateKeyPublicId !== pub.keyId) {
    return { ok: false, reason: "remote cache signing key does not match configured publicKey" };
  }
  const unsigned: Omit<RemoteCacheEnvelope, "signature"> = {
    schema: REMOTE_CACHE_ENVELOPE_SCHEMA,
    algorithm: "Ed25519",
    keyId: pub.keyId,
    signedAt: params.signedAt,
    entry: params.entry,
    provenance: params.provenance,
  };
  const payload = envelopeSigningPayload(unsigned);
  const signature = sign(null, Buffer.from(payload, "utf8"), params.privateKey).toString("base64");
  const envelope: RemoteCacheEnvelope = { ...unsigned, signature };
  return { ok: true, envelope, serialized: canonicalJson(envelope) };
}

export function verifyRemoteCacheEnvelope(
  raw: unknown,
  trustedPublicKey: string,
): { ok: true; envelope: RemoteCacheEnvelope } | { ok: false; reason: string } {
  const pub = parseEd25519PublicKey(trustedPublicKey);
  if (!pub.ok) return pub;
  const obj = asObject(raw);
  if (!obj) return { ok: false, reason: "remote cache envelope must be a JSON object" };
  if (obj.schema !== REMOTE_CACHE_ENVELOPE_SCHEMA) {
    return { ok: false, reason: `unsupported remote cache envelope schema: ${String(obj.schema)}` };
  }
  if (obj.algorithm !== "Ed25519") {
    return { ok: false, reason: `unsupported remote cache signature algorithm: ${String(obj.algorithm)}` };
  }
  if (obj.keyId !== pub.keyId) {
    return { ok: false, reason: "remote cache envelope keyId does not match configured publicKey" };
  }
  const signedAt = nonEmptyText(obj.signedAt);
  if (!signedAt || parseStrictUtcTimestamp(signedAt) === undefined) {
    return { ok: false, reason: "remote cache envelope has invalid signedAt" };
  }
  const entry = asObject(obj.entry);
  if (!entry) return { ok: false, reason: "remote cache envelope missing entry" };
  const provErr = validateRemoteWriteProvenance(obj.provenance);
  if (provErr) return { ok: false, reason: provErr };
  const signature = nonEmptyText(obj.signature);
  if (!signature || !BASE64_PATTERN.test(signature)) {
    return { ok: false, reason: "remote cache envelope has malformed signature" };
  }
  const sigBytes = Buffer.from(signature, "base64");
  if (sigBytes.length !== 64) {
    return { ok: false, reason: "remote cache envelope signature length is invalid" };
  }
  const unsigned: Omit<RemoteCacheEnvelope, "signature"> = {
    schema: REMOTE_CACHE_ENVELOPE_SCHEMA,
    algorithm: "Ed25519",
    keyId: pub.keyId,
    signedAt,
    entry: entry as unknown as GateCacheEntry,
    provenance: obj.provenance as RemoteWriteProvenance,
  };
  try {
    const payload = envelopeSigningPayload(unsigned);
    const valid = verify(null, Buffer.from(payload, "utf8"), pub.key, sigBytes);
    if (!valid) return { ok: false, reason: "remote cache envelope signature verification failed" };
  } catch {
    return { ok: false, reason: "remote cache envelope signature verification failed" };
  }
  return { ok: true, envelope: { ...unsigned, signature } };
}
