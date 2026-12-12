import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asObject, nonEmptyText } from "../json.ts";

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

/** The native platforms a profile may declare, with the os/arch each implies. */
const NATIVE_PLATFORM_SPECS: Record<string, { os: "macos" | "linux"; arch: "arm64" | "x64" }> = {
  "macos-arm64": { os: "macos", arch: "arm64" },
  "linux-x64": { os: "linux", arch: "x64" },
  "linux-arm64": { os: "linux", arch: "arm64" },
};

/** Returns the valid profiles of a version-1 file, or `undefined` when the envelope is invalid. */
export function parseExecutionProfiles(raw: unknown): ExecutionProfile[] | undefined {
  const doc = asObject(raw);
  if (!doc || doc.version !== 1 || !Array.isArray(doc.profiles)) return undefined;
  const profiles: ExecutionProfile[] = [];
  for (const entry of doc.profiles) {
    const obj = asObject(entry);
    if (!obj) return undefined;
    const id = nonEmptyText(obj.id);
    const platform = nonEmptyText(obj.platform);
    const spec = platform ? NATIVE_PLATFORM_SPECS[platform] : undefined;
    const runnerGroup = nonEmptyText(obj.runnerGroup);
    const trustProfile = nonEmptyText(obj.trustProfile);
    const environmentKind: "existing-image" | "existing-native" | undefined =
      obj.environmentKind === "existing-image" || obj.environmentKind === "existing-native"
        ? obj.environmentKind
        : undefined;
    const jobs =
      Array.isArray(obj.jobs) && obj.jobs.every((job: unknown) => nonEmptyText(job))
        ? (obj.jobs as string[])
        : undefined;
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
    let full: Omit<ExecutionProfile, "profileHash">;
    if (environmentKind === "existing-image") {
      const imageDigest = nonEmptyText(obj.imageDigest);
      const imageProvenance = nonEmptyText(obj.imageProvenance);
      if (
        !imageDigest ||
        !imageDigest.startsWith("sha256:") ||
        !/^[a-f0-9]{64}$/u.test(imageDigest.slice(7)) ||
        !imageProvenance
      ) {
        return undefined;
      }
      full = { ...base, imageDigest, imageProvenance };
    } else {
      const inv = asObject(obj.nativeInventory);
      if (!inv || !nonEmptyText(inv.host) || !nonEmptyText(inv.runnerVersion) || !nonEmptyText(inv.recordedAt)) {
        return undefined;
      }
      full = {
        ...base,
        nativeInventory: {
          recordedAt: inv.recordedAt as string,
          host: inv.host as string,
          runnerVersion: inv.runnerVersion as string,
        },
      };
    }
    // The stored hash binds the profile's declared content: recompute the canonical JSON
    // (keys sorted, profileHash omitted) and refuse any mismatch (fail closed).
    if (canonicalProfileHash(full) !== profileHash) return undefined;
    profiles.push({ ...full, profileHash });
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

/** The profile whose declared jobs include `job` and whose approved runners include `runnerName`. */
export function matchExecutionProfile(
  profiles: readonly ExecutionProfile[],
  job: string | undefined,
  runnerName: string | undefined,
): ExecutionProfile | undefined {
  if (!job || !runnerName) return undefined;
  return profiles.find(
    (profile) => profile.jobs.includes(job) && profile.approvedRunners.some((runner) => runner.name === runnerName),
  );
}
