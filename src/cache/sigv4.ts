import { createHash, createHmac } from "node:crypto";

export type SigV4SignParams = {
  method: "GET" | "PUT";
  url: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  now?: Date;
  includePayloadHashHeader?: boolean;
};

export type SigV4SignedRequest = {
  amzDate: string;
  dateStamp: string;
  credentialScope: string;
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
  signedHeaders: string;
  payloadHash: string;
  authorization: string;
  headers: Record<string, string>;
};

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: string | Uint8Array, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/gu, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function buildCanonicalUri(pathname: string): string {
  const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return normalized
    .split("/")
    .map((segment) => {
      try {
        return encodeRfc3986(decodeURIComponent(segment));
      } catch {
        return encodeRfc3986(segment);
      }
    })
    .join("/");
}

export function buildCanonicalQuery(rawSearch: string): string {
  const trimmed = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch;
  const pairs: [string, string][] = [];
  for (const part of trimmed.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawVal = eq === -1 ? "" : part.slice(eq + 1);
    const key = decodeSafe(rawKey);
    const val = decodeSafe(rawVal);
    pairs.push([encodeRfc3986(key), encodeRfc3986(val)]);
  }
  pairs.sort((a, b) => compareAscii(a[0], b[0]) || compareAscii(a[1], b[1]));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const ms = date.getTime();
  if (!Number.isFinite(ms)) throw new Error("invalid SigV4 timestamp");
  const iso = date.toISOString();
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const timeStamp = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return { amzDate: `${dateStamp}T${timeStamp}Z`, dateStamp };
}

export function deriveSigV4SigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service: string,
): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

export function signAwsV4Request(params: SigV4SignParams): SigV4SignedRequest {
  const parsed = new URL(params.url);
  const { amzDate, dateStamp } = formatAmzDate(params.now ?? new Date());
  const payloadHash = sha256Hex(params.body ?? "");
  const includePayloadHash = params.includePayloadHashHeader ?? params.service === "s3";

  const lowered = new Map<string, string>();
  for (const [rawKey, rawValue] of Object.entries(params.headers ?? {})) {
    const key = rawKey.toLowerCase();
    const val = rawValue.trim().replace(/[ \t]+/gu, " ");
    lowered.set(key, val);
  }
  if (!lowered.has("host")) lowered.set("host", parsed.host);
  lowered.set("x-amz-date", amzDate);
  if (includePayloadHash) lowered.set("x-amz-content-sha256", payloadHash);
  const sessionToken = params.sessionToken?.trim();
  if (sessionToken) lowered.set("x-amz-security-token", sessionToken);

  const sortedKeys = [...lowered.keys()].sort(compareAscii);
  const canonicalHeaders = sortedKeys.map((key) => `${key}:${lowered.get(key)}\n`).join("");
  const signedHeaders = sortedKeys.join(";");
  const canonicalRequest = [
    params.method,
    buildCanonicalUri(parsed.pathname),
    buildCanonicalQuery(parsed.search),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${params.region}/${params.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = deriveSigV4SigningKey(params.secretAccessKey, dateStamp, params.region, params.service);
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  const authorization = `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const headers: Record<string, string> = {};
  for (const key of sortedKeys) {
    headers[key] = lowered.get(key) as string;
  }
  headers.authorization = authorization;

  return {
    amzDate,
    dateStamp,
    credentialScope,
    canonicalRequest,
    stringToSign,
    signature,
    signedHeaders,
    payloadHash,
    authorization,
    headers,
  };
}
