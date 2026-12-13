import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asObject, nonEmptyText } from "../json.ts";
import { PLATFORM_SPECS } from "./ciAccounting.ts";

/**
 * Protected execution profiles (`.superman/ci/execution-profiles.json`), read by the live
 * gate to stamp each CI receipt's `executionIdentity` with the reviewed profile identity.
 * `merge-ready` then validates the stamped receipts against the file at the base revision
 * (§8 execution identity). The file itself is operator evidence: André or an authorized
 * administrator supplies it, and it is never authored by a ticket PR.
 */

type ExecutionProfileNativeInventory = {
  recordedAt: string;
  host: string;
  runnerVersion: string;
};

type ApprovedRunner = { id: number; name: string };

/** The access boundary every reviewed profile and CI receipt declares (merge-ready refuses any other). */
type AccessDeclaration = {
  tokenPermission: "read-only";
  persistedCredentials: false;
  privilegedSecrets: false;
};

export type ExecutionProfile = {
  id: string;
  platform: string;
  runnerGroup: string;
  runsOn: string[];
  trustProfile: string;
  available: boolean;
  environmentKind: "existing-image" | "existing-native";
  imageDigest?: string;
  imageProvenance?: string;
  nativeInventory?: ExecutionProfileNativeInventory;
  jobs: string[];
  os: string;
  arch: string;
  runnerGroupId: number;
  approvedRunners: ApprovedRunner[];
  access: AccessDeclaration;
  profileHash: string;
};

/** Canonical serialization: sorted keys, `profileHash` omitted. Shared with the file's hashes. */
function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortValue((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

export function canonicalProfileHash(profile: Omit<ExecutionProfile, "profileHash">): string {
  return createHash("sha256")
    .update(JSON.stringify(sortValue(profile)))
    .digest("hex");
}

function parseApprovedRunners(raw: unknown): ApprovedRunner[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ApprovedRunner[] = [];
  for (const item of raw) {
    const obj = asObject(item);
    if (!obj || !Number.isSafeInteger(obj.id) || !nonEmptyText(obj.name)) return undefined;
    out.push({ id: obj.id as number, name: obj.name as string });
  }
  return out;
}

/**
 * Parses one profile entry without verifying its `profileHash`. Exported so tests can observe
 * each validation independently; `parseExecutionProfiles` adds the hash binding on top.
 */
export function parseExecutionProfile(entry: unknown): ExecutionProfile | undefined {
  const obj = asObject(entry);
  if (!obj) return undefined;
  const id = nonEmptyText(obj.id);
  const platform = nonEmptyText(obj.platform);
  const spec = PLATFORM_SPECS[platform as keyof typeof PLATFORM_SPECS];
  const runnerGroup = nonEmptyText(obj.runnerGroup);
  const trustProfile = nonEmptyText(obj.trustProfile);
  const environmentKind: "existing-image" | "existing-native" | undefined =
    obj.environmentKind === "existing-image" || obj.environmentKind === "existing-native"
      ? obj.environmentKind
      : undefined;
  const jobs =
    Array.isArray(obj.jobs) && obj.jobs.every((job: unknown) => nonEmptyText(job)) ? (obj.jobs as string[]) : undefined;
  const os = nonEmptyText(obj.os);
  const arch = nonEmptyText(obj.arch);
  const runsOn =
    Array.isArray(obj.runsOn) && obj.runsOn.every((label: unknown) => nonEmptyText(label))
      ? (obj.runsOn as string[])
      : undefined;
  const profileHash =
    typeof obj.profileHash === "string" && /^[a-f0-9]{64}$/u.test(obj.profileHash) ? obj.profileHash : undefined;
  const approvedRunners = parseApprovedRunners(obj.approvedRunners);
  const access = asObject(obj.access);
  const accessOk =
    access?.tokenPermission === "read-only" &&
    access.persistedCredentials === false &&
    access.privilegedSecrets === false;
  if (
    !id ||
    !platform ||
    !spec ||
    !runnerGroup ||
    !trustProfile ||
    !environmentKind ||
    !jobs ||
    jobs.length === 0 ||
    !os ||
    !arch ||
    os !== spec.os ||
    arch !== spec.arch ||
    !runsOn ||
    runsOn.length === 0 ||
    !Number.isSafeInteger(obj.runnerGroupId) ||
    (obj.runnerGroupId as number) < 1 ||
    !profileHash ||
    !approvedRunners ||
    approvedRunners.length === 0 ||
    !accessOk
  ) {
    return undefined;
  }
  const base = {
    id,
    platform,
    runnerGroup,
    runsOn,
    trustProfile,
    available: obj.available !== false,
    environmentKind,
    jobs,
    os,
    arch,
    runnerGroupId: obj.runnerGroupId as number,
    approvedRunners,
    access: {
      tokenPermission: "read-only" as const,
      persistedCredentials: false as const,
      privilegedSecrets: false as const,
    },
  };
  if (environmentKind === "existing-image") {
    const imageDigest = nonEmptyText(obj.imageDigest);
    const imageProvenance = nonEmptyText(obj.imageProvenance);
    if (!imageDigest?.startsWith("sha256:") || !/^[a-f0-9]{64}$/u.test(imageDigest.slice(7)) || !imageProvenance) {
      return undefined;
    }
    return { ...base, imageDigest, imageProvenance, profileHash };
  }
  const inv = asObject(obj.nativeInventory);
  if (!inv || !nonEmptyText(inv.host) || !nonEmptyText(inv.runnerVersion) || !nonEmptyText(inv.recordedAt)) {
    return undefined;
  }
  return {
    ...base,
    nativeInventory: {
      recordedAt: inv.recordedAt as string,
      host: inv.host as string,
      runnerVersion: inv.runnerVersion as string,
    },
    profileHash,
  };
}

/**
 * Returns the valid profiles of a version-1 file whose stored hash binds its declared content,
 * or `undefined` when the envelope is invalid.
 */
export function parseExecutionProfiles(raw: unknown): ExecutionProfile[] | undefined {
  const doc = asObject(raw);
  if (doc?.version !== 1 || !Array.isArray(doc.profiles)) return undefined;
  const profiles: ExecutionProfile[] = [];
  for (const entry of doc.profiles) {
    const parsed = parseExecutionProfile(entry);
    if (!parsed) return undefined;
    const { profileHash, ...canonical } = parsed;
    if (canonicalProfileHash(canonical) !== profileHash) return undefined;
    profiles.push(parsed);
  }
  return profiles;
}

/** Loads the protected profiles file from the checkout; an absent or invalid file yields `[]` (fail closed at merge). */
export function loadExecutionProfiles(root: string): ExecutionProfile[] {
  try {
    const raw = JSON.parse(readFileSync(join(root, ".superman", "ci", "execution-profiles.json"), "utf8")) as unknown;
    return parseExecutionProfiles(raw) ?? [];
  } catch {
    return [];
  }
}

export type MatchedExecutionProfile = { profile: ExecutionProfile; runner: ApprovedRunner };

/** The profile whose declared jobs include `job` and whose approved runners include `runnerName`, with that runner. */
export function matchExecutionProfile(
  profiles: readonly ExecutionProfile[],
  job: string | undefined,
  runnerName: string | undefined,
): MatchedExecutionProfile | undefined {
  for (const profile of profiles) {
    if (!profile.jobs.includes(job as string)) continue;
    const runner = profile.approvedRunners.find((entry) => entry.name === runnerName);
    if (runner) return { profile, runner };
  }
  return undefined;
}

/**
 * Stamps the reviewed execution-profile identity onto a CI receipt's `executionIdentity`
 * (profile fields, the approved runner's declared `runnerId` and the profile's `runnerGroupId`)
 * when the observed `RUNNER_NAME`/`SUPERMAN_JOB` match a declared profile and the run is CI.
 * A local run, or an absent/unmatched profile, leaves the identity unstamped.
 */
export function applyProfileIdentity(
  identity: Record<string, unknown>,
  profiles: readonly ExecutionProfile[],
  env: Record<string, string | undefined>,
): void {
  const runId = env.GITHUB_RUN_ID ?? "";
  if (!/^[1-9]\d*$/u.test(runId)) return;
  const trimmed = (value: string | undefined): string | undefined => {
    const trimmedValue = value?.trim();
    return trimmedValue ? trimmedValue : undefined;
  };
  const jobName = trimmed(env.SUPERMAN_JOB) ?? trimmed(env.GITHUB_JOB);
  const runnerName = trimmed(env.RUNNER_NAME);
  const matched = matchExecutionProfile(profiles, jobName, runnerName);
  if (!matched) return;
  const { profile, runner } = matched;
  identity.profileId = profile.id;
  identity.profileHash = profile.profileHash;
  identity.trustProfile = profile.trustProfile;
  identity.environmentKind = profile.environmentKind;
  identity.runnerGroup = profile.runnerGroup;
  identity.runsOn = profile.runsOn;
  identity.runnerId = runner.id;
  identity.runnerGroupId = profile.runnerGroupId;
  // Stamp whichever environment identity the profile declares; a parsed profile carries
  // exactly one kind, so the other fields stay absent from the receipt.
  if (profile.nativeInventory) identity.nativeInventory = profile.nativeInventory;
  if (profile.imageDigest) identity.imageDigest = profile.imageDigest;
  if (profile.imageProvenance) identity.imageProvenance = profile.imageProvenance;
}
