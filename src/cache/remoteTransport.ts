import { nonEmptyText } from "../core/json.ts";
import { isCacheEligibleGate } from "./eligibility.ts";
import { isSha256Digest } from "./key.ts";
import { parseEd25519PublicKey, verifyRemoteCacheEnvelope } from "./remoteSigning.ts";
import { signAwsV4Request } from "./sigv4.ts";
import { validateCacheEntry } from "./store.ts";
import type { RemoteCacheLookup } from "./types.ts";

export type RemoteCacheConfig = {
  url: string | null;
  bucketPrefix: string;
  publicKey: string | null;
};

export type RemoteS3Credentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
};

export type RemoteFetchInit = {
  method: "GET" | "PUT";
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
};

export type RemoteFetchResponse = {
  status: number;
  headers: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
};

export type RemoteFetch = (url: string, init: RemoteFetchInit) => Promise<RemoteFetchResponse>;

export type RemoteReaderOptions = {
  config: RemoteCacheConfig;
  env?: Record<string, string | undefined>;
  publicRead?: boolean;
  region?: string;
  allowInsecureLoopback?: boolean;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetchFn?: RemoteFetch;
  now?: () => Date;
};

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576;
const SAFE_REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;
const SAFE_PREFIX_SEGMENT = /^[A-Za-z0-9._-]+$/u;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export const defaultRemoteFetch: RemoteFetch = async (url, init) => {
  const response = await fetch(url, { ...init, redirect: "error" });
  return {
    status: response.status,
    headers: response.headers,
    body: response.body,
    text: () => response.text(),
  };
};

export function isPublicRemoteReadEnabled(env: Record<string, string | undefined>, explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  const raw = env.SUPERMAN_REMOTE_CACHE_PUBLIC_READ;
  return raw === "1" || raw === "true";
}

export function resolveRemoteRegion(env: Record<string, string | undefined>, explicit?: string): string {
  return nonEmptyText(explicit) ?? nonEmptyText(env.SUPERMAN_REMOTE_CACHE_REGION) ?? "auto";
}

export function resolveRemoteReadCredentials(env: Record<string, string | undefined>): RemoteS3Credentials | undefined {
  const accessKeyId = nonEmptyText(env.SUPERMAN_REMOTE_CACHE_READ_ACCESS_KEY_ID);
  const secretAccessKey = nonEmptyText(env.SUPERMAN_REMOTE_CACHE_READ_SECRET_ACCESS_KEY);
  if (!accessKeyId || !secretAccessKey) return undefined;
  const sessionToken = nonEmptyText(env.SUPERMAN_REMOTE_CACHE_READ_SESSION_TOKEN);
  return {
    accessKeyId,
    secretAccessKey,
    ...(sessionToken ? { sessionToken } : {}),
  };
}

export function resolveRemoteWriteCredentials(
  env: Record<string, string | undefined>,
): RemoteS3Credentials | undefined {
  const accessKeyId = nonEmptyText(env.SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID);
  const secretAccessKey = nonEmptyText(env.SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY);
  if (!accessKeyId || !secretAccessKey) return undefined;
  const sessionToken = nonEmptyText(env.SUPERMAN_REMOTE_CACHE_WRITE_SESSION_TOKEN);
  return {
    accessKeyId,
    secretAccessKey,
    ...(sessionToken ? { sessionToken } : {}),
  };
}

export function validateRemoteCacheUrl(
  rawUrl: string | null | undefined,
  allowInsecureLoopback = false,
): { ok: true; baseUrl: string } | { ok: false; reason: string } {
  const trimmed = nonEmptyText(rawUrl);
  if (!trimmed) return { ok: false, reason: "remote cache url is not configured" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "remote cache url is invalid" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "remote cache url cannot contain embedded credentials" };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, reason: "remote cache url cannot contain query or fragment components" };
  }
  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp =
    allowInsecureLoopback && parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLoopbackHttp) {
    return { ok: false, reason: "remote cache url must use https" };
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, "");
  return { ok: true, baseUrl: `${parsed.origin}${cleanPath}` };
}

export function validateBucketPrefix(
  bucketPrefix: string | null | undefined,
): { ok: true; segments: string[] } | { ok: false; reason: string } {
  const trimmedPrefix = nonEmptyText(bucketPrefix);
  if (!trimmedPrefix) return { ok: false, reason: "remote cache bucketPrefix is missing" };
  const segments = trimmedPrefix.replace(/^\/+|\/+$/gu, "").split("/");
  if (segments.some((seg) => !SAFE_PREFIX_SEGMENT.test(seg) || seg === "." || seg === "..")) {
    return { ok: false, reason: "remote cache bucketPrefix contains unsafe segments" };
  }
  return { ok: true, segments };
}

export function resolveRemoteRepoPrefix(
  bucketPrefix: string,
  repo: string,
  label = "remote cache",
): { ok: true; prefix: string } | { ok: false; reason: string } {
  const prefixCheck = validateBucketPrefix(bucketPrefix);
  if (!prefixCheck.ok) return prefixCheck;
  const repoSegments = repo.split("/");
  if (!SAFE_REPO_PATTERN.test(repo) || repoSegments.some((seg) => seg === "." || seg === "..")) {
    return { ok: false, reason: `${label} repo identifier is invalid` };
  }
  return { ok: true, prefix: `${prefixCheck.segments.join("/")}/v1/${repo}` };
}

export function buildRemoteObjectLocation(params: {
  baseUrl: string;
  bucketPrefix: string;
  repo: string;
  key: string;
}): { ok: true; objectKey: string; url: string } | { ok: false; reason: string } {
  const repoPrefix = resolveRemoteRepoPrefix(params.bucketPrefix, params.repo);
  if (!repoPrefix.ok) return repoPrefix;
  if (!isSha256Digest(params.key)) {
    return { ok: false, reason: "remote cache key must be a sha256 digest" };
  }
  const objectKey = `${repoPrefix.prefix}/ac/${params.key}.json`;
  return { ok: true, objectKey, url: `${params.baseUrl}/${objectKey}` };
}

export async function fetchWithTimeout(
  fetchFn: RemoteFetch,
  url: string,
  init: Omit<RemoteFetchInit, "signal">,
  timeoutMs: number,
): Promise<{ ok: true; response: RemoteFetchResponse } | { ok: false; reason: string }> {
  try {
    const response = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return { ok: true, response };
  } catch (error) {
    const message = error instanceof Error ? error.message : "network error";
    return { ok: false, reason: `remote cache network failure: ${message}` };
  }
}

export function canAttemptRemoteRead(options: {
  config?: RemoteCacheConfig;
  env: Record<string, string | undefined>;
  publicRead?: boolean;
  allowInsecureLoopback?: boolean;
}): { ready: true; baseUrl: string; publicKey: string } | { ready: false; reason: string } {
  const cfg = options.config;
  if (!cfg?.url || !cfg.publicKey) {
    return { ready: false, reason: "remote cache is not configured" };
  }
  const urlCheck = validateRemoteCacheUrl(cfg.url, options.allowInsecureLoopback);
  if (!urlCheck.ok) return { ready: false, reason: urlCheck.reason };
  const prefixCheck = validateBucketPrefix(cfg.bucketPrefix);
  if (!prefixCheck.ok) return { ready: false, reason: prefixCheck.reason };
  const pubCheck = parseEd25519PublicKey(cfg.publicKey);
  if (!pubCheck.ok) return { ready: false, reason: pubCheck.reason };
  const publicRead = isPublicRemoteReadEnabled(options.env, options.publicRead);
  const creds = resolveRemoteReadCredentials(options.env);
  if (!publicRead && !creds) {
    return { ready: false, reason: "private remote cache requires read credentials; skipping remote tier" };
  }
  return { ready: true, baseUrl: urlCheck.baseUrl, publicKey: cfg.publicKey };
}

export async function cancelResponseBody(response: RemoteFetchResponse): Promise<void> {
  if (!response.body) return;
  const cancel = response.body.cancel.bind(response.body);
  try {
    await cancel();
  } catch {}
}

export async function readBoundedBody(
  response: RemoteFetchResponse,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (let part = await reader.read(); !part.done; part = await reader.read()) {
        total += part.value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {}
          return { ok: false, reason: "remote cache entry exceeds maximum size limit" };
        }
        chunks.push(part.value);
      }
      return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
    } catch {
      return { ok: false, reason: "failed reading remote cache response body" };
    }
  }
  let bodyText: string;
  try {
    bodyText = await response.text();
  } catch {
    return { ok: false, reason: "failed reading remote cache response body" };
  }
  if (Buffer.byteLength(bodyText, "utf8") > maxBytes) {
    return { ok: false, reason: "remote cache entry exceeds maximum size limit" };
  }
  return { ok: true, text: bodyText };
}

export function resolveRemoteReaderRuntime(options: RemoteReaderOptions) {
  const env = options.env ?? {};
  return {
    env,
    fetchFn: options.fetchFn ?? defaultRemoteFetch,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    region: resolveRemoteRegion(env, options.region),
    publicRead: isPublicRemoteReadEnabled(env, options.publicRead),
  };
}

export function buildSignedRemoteGetHeaders(params: {
  url: string;
  region: string;
  env: Record<string, string | undefined>;
  now?: Date;
  label: string;
}): { ok: true; headers: Record<string, string> } | { ok: false; reason: string } {
  const readCreds = resolveRemoteReadCredentials(params.env);
  if (!readCreds) return { ok: true, headers: {} };
  try {
    return {
      ok: true,
      headers: signAwsV4Request({
        method: "GET",
        url: params.url,
        region: params.region,
        service: "s3",
        accessKeyId: readCreds.accessKeyId,
        secretAccessKey: readCreds.secretAccessKey,
        sessionToken: readCreds.sessionToken,
        now: params.now,
      }).headers,
    };
  } catch {
    return { ok: false, reason: `failed signing ${params.label} request` };
  }
}

export function createRemoteCacheReader(options: RemoteReaderOptions): RemoteCacheLookup {
  const { env, fetchFn, timeoutMs, maxBytes, region, publicRead } = resolveRemoteReaderRuntime(options);

  return async (params) => {
    if (!isCacheEligibleGate(params.gate)) {
      return { hit: false, rejectionReason: `${params.gate} is not eligible for remote cache reuse` };
    }
    const readiness = canAttemptRemoteRead({
      config: options.config,
      env,
      publicRead,
      allowInsecureLoopback: options.allowInsecureLoopback,
    });
    if (!readiness.ready) {
      return { hit: false, rejectionReason: readiness.reason };
    }
    const location = buildRemoteObjectLocation({
      baseUrl: readiness.baseUrl,
      bucketPrefix: options.config.bucketPrefix,
      repo: params.repo,
      key: params.key,
    });
    if (!location.ok) return { hit: false, rejectionReason: location.reason };

    const signed = buildSignedRemoteGetHeaders({
      url: location.url,
      region,
      env,
      now: options.now?.(),
      label: "remote cache",
    });
    if (!signed.ok) return { hit: false, rejectionReason: signed.reason };
    const { headers } = signed;

    const fetched = await fetchWithTimeout(fetchFn, location.url, { method: "GET", headers }, timeoutMs);
    if (!fetched.ok) return { hit: false, rejectionReason: fetched.reason };
    const { response } = fetched;
    if (response.status === 404) {
      await cancelResponseBody(response);
      return { hit: false };
    }
    if (response.status !== 200) {
      await cancelResponseBody(response);
      return { hit: false, rejectionReason: `remote cache returned HTTP ${response.status}` };
    }
    const parsedLen = Number(response.headers.get("content-length"));
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await cancelResponseBody(response);
      return { hit: false, rejectionReason: "remote cache entry exceeds maximum size limit" };
    }
    const bodyRead = await readBoundedBody(response, maxBytes);
    if (!bodyRead.ok) return { hit: false, rejectionReason: bodyRead.reason };
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(bodyRead.text);
    } catch {
      return { hit: false, rejectionReason: "remote cache entry is malformed JSON" };
    }
    const verified = verifyRemoteCacheEnvelope(parsedJson, readiness.publicKey);
    if (!verified.ok) return { hit: false, rejectionReason: verified.reason };

    const { envelope } = verified;
    if (
      envelope.provenance.repo !== params.repo ||
      envelope.provenance.branch !== envelope.entry.producerBranch ||
      envelope.provenance.commitSha !== envelope.entry.producerSha ||
      envelope.provenance.runId !== envelope.entry.producerRunId ||
      envelope.provenance.attempt !== envelope.entry.producerAttempt
    ) {
      return { hit: false, rejectionReason: "remote cache envelope provenance mismatches entry identity" };
    }
    const checked = validateCacheEntry(envelope.entry, {
      key: params.key,
      gate: params.gate,
      target: params.target,
      repo: params.repo,
      tier: "remote",
      allowedNamespaces: ["main"],
      consumerRefKind: params.consumerRefKind,
      corpusScope: params.corpusScope,
    });
    if (!checked.ok) return { hit: false, rejectionReason: checked.reason };
    return { hit: true, entry: checked.entry };
  };
}
