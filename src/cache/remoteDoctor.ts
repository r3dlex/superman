import { nonEmptyText } from "../core/json.ts";
import { loadSigningPrivateKeyFromEnv, parseEd25519PublicKey } from "./remoteSigning.ts";
import {
  isPublicRemoteReadEnabled,
  type RemoteCacheConfig,
  resolveRemoteReadCredentials,
  resolveRemoteWriteCredentials,
  validateBucketPrefix,
  validateRemoteCacheUrl,
} from "./remoteTransport.ts";

type RemoteCacheDoctorMode = "off" | "read-only" | "read-write";

type RemoteCacheDoctorStatus = {
  mode: RemoteCacheDoctorMode;
  configured: boolean;
  detail: string;
};

export function inspectRemoteCacheDoctor(
  remote: RemoteCacheConfig | undefined,
  env: Record<string, string | undefined>,
  baseBranch?: string,
): RemoteCacheDoctorStatus {
  if (!remote) {
    return { mode: "off", configured: false, detail: "remote cache is not configured" };
  }
  const hasUrl = nonEmptyText(remote.url) !== undefined;
  const hasPublicKey = nonEmptyText(remote.publicKey) !== undefined;
  if (!hasUrl && !hasPublicKey) {
    return { mode: "off", configured: false, detail: "remote cache is not configured" };
  }
  const urlCheck = validateRemoteCacheUrl(remote.url);
  if (!urlCheck.ok) {
    return { mode: "off", configured: true, detail: urlCheck.reason };
  }
  const prefixCheck = validateBucketPrefix(remote.bucketPrefix);
  if (!prefixCheck.ok) {
    return { mode: "off", configured: true, detail: prefixCheck.reason };
  }
  const pubCheck = parseEd25519PublicKey(remote.publicKey ?? "");
  if (!pubCheck.ok) {
    return { mode: "off", configured: true, detail: pubCheck.reason };
  }

  const jobRole = nonEmptyText(env.SUPERMAN_JOB_ROLE);
  const eventName = nonEmptyText(env.GITHUB_EVENT_NAME);
  const sourceExec = env.SUPERMAN_SOURCE_EXECUTION === "1" || env.SUPERMAN_SOURCE_EXECUTION === "true";
  const targetBranch = nonEmptyText(baseBranch) ?? "main";
  const isVerifiedWriterRole =
    jobRole === "cache-writer" &&
    !sourceExec &&
    (eventName === "push" || eventName === "schedule") &&
    nonEmptyText(env.GITHUB_REF) === `refs/heads/${targetBranch}`;
  if (isVerifiedWriterRole) {
    const writeCreds = resolveRemoteWriteCredentials(env);
    const signingKey = loadSigningPrivateKeyFromEnv(env);
    if (writeCreds && signingKey.ok && signingKey.publicKeyId === pubCheck.keyId) {
      return { mode: "read-write", configured: true, detail: "verified main/nightly writer credentials ready" };
    }
  }

  const publicRead = isPublicRemoteReadEnabled(env);
  const readCreds = resolveRemoteReadCredentials(env);
  if (publicRead) {
    return { mode: "read-only", configured: true, detail: "public read-only remote cache enabled" };
  }
  if (readCreds) {
    return { mode: "read-only", configured: true, detail: "authenticated read-only remote cache enabled" };
  }
  return { mode: "off", configured: true, detail: "private remote cache credentials missing; skipping remote tier" };
}
