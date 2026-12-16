import { nonEmptyText } from "../json.ts";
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
  const response = await fetch(url, init);
  return {
    status: response.status,
    headers: response.headers,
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

export function buildRemoteObjectLocation(params: {
  baseUrl: string;
  bucketPrefix: string;
  repo: string;
  key: string;
}): { ok: true; objectKey: string; url: string } | { ok: false; reason: string } {
  const trimmedPrefix = nonEmptyText(params.bucketPrefix);
  if (!trimmedPrefix) return { ok: false, reason: "remote cache bucketPrefix is missing" };
  const segments = trimmedPrefix.replace(/^\/+|\/+$/gu, "").split("/");
  if (segments.some((seg) => !SAFE_PREFIX_SEGMENT.test(seg) || seg === "." || seg === "..")) {
    return { ok: false, reason: "remote cache bucketPrefix contains unsafe segments" };
  }
  if (!SAFE_REPO_PATTERN.test(params.repo)) {
    return { ok: false, reason: "remote cache repo identifier is invalid" };
  }
  if (!isSha256Digest(params.key)) {
    return { ok: false, reason: "remote cache key must be a sha256 digest" };
  }
  const objectKey = `${segments.join("/")}/v1/${params.repo}/ac/${params.key}.json`;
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
  const pubCheck = parseEd25519PublicKey(cfg.publicKey);
  if (!pubCheck.ok) return { ready: false, reason: pubCheck.reason };
  const publicRead = isPublicRemoteReadEnabled(options.env, options.publicRead);
  const creds = resolveRemoteReadCredentials(options.env);
  if (!publicRead && !creds) {
    return { ready: false, reason: "private remote cache requires read credentials; skipping remote tier" };
  }
  return { ready: true, baseUrl: urlCheck.baseUrl, publicKey: cfg.publicKey };
}

export function createRemoteCacheReader(options: RemoteReaderOptions): RemoteCacheLookup {
  const env = options.env ?? {};
  const fetchFn = options.fetchFn ?? defaultRemoteFetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const region = resolveRemoteRegion(env, options.region);
  const publicRead = isPublicRemoteReadEnabled(env, options.publicRead);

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

    const readCreds = resolveRemoteReadCredentials(env);
    const headers: Record<string, string> = readCreds
      ? signAwsV4Request({
          method: "GET",
          url: location.url,
          region,
          service: "s3",
          accessKeyId: readCreds.accessKeyId,
          secretAccessKey: readCreds.secretAccessKey,
          sessionToken: readCreds.sessionToken,
          now: options.now?.(),
        }).headers
      : {};

    const fetched = await fetchWithTimeout(fetchFn, location.url, { method: "GET", headers }, timeoutMs);
    if (!fetched.ok) return { hit: false, rejectionReason: fetched.reason };
    const { response } = fetched;
    if (response.status === 404) return { hit: false };
    if (response.status !== 200) {
      return { hit: false, rejectionReason: `remote cache returned HTTP ${response.status}` };
    }
    const parsedLen = Number(response.headers.get("content-length"));
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return { hit: false, rejectionReason: "remote cache entry exceeds maximum size limit" };
    }
    let bodyText: string;
    try {
      bodyText = await response.text();
    } catch {
      return { hit: false, rejectionReason: "failed reading remote cache response body" };
    }
    if (Buffer.byteLength(bodyText, "utf8") > maxBytes) {
      return { hit: false, rejectionReason: "remote cache entry exceeds maximum size limit" };
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(bodyText);
    } catch {
      return { hit: false, rejectionReason: "remote cache entry is malformed JSON" };
    }
    const verified = verifyRemoteCacheEnvelope(parsedJson, readiness.publicKey);
    if (!verified.ok) return { hit: false, rejectionReason: verified.reason };

    const { envelope } = verified;
    if (
      envelope.provenance.repo !== params.repo ||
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
