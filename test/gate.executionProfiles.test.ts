import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  canonicalProfileHash,
  type ExecutionProfile,
  loadExecutionProfiles,
  matchExecutionProfile,
  parseExecutionProfiles,
} from "../src/gates/executionProfiles.ts";
import { buildExecutionIdentity } from "../src/gates/stageQuality.ts";

const FIXTURE_PROFILE: Omit<ExecutionProfile, "profileHash"> = {
  id: "linux-x64-precision5570",
  platform: "linux-x64",
  runnerGroup: "default",
  runsOn: ["self-hosted", "Linux", "X64", "r3dlex-org"],
  trustProfile: "linux-x64",
  available: true,
  environmentKind: "existing-native",
  jobs: ["bootstrap (ubuntu-24.04)", "g6-slow"],
  os: "linux",
  arch: "x64",
  runnerGroupId: 1,
  approvedRunners: [
    { id: 200, name: "r3dlex-linux-x64-1" },
    { id: 203, name: "r3dlex-linux-x64-4" },
  ],
  nativeInventory: { recordedAt: "2026-12-12T12:00:00Z", host: "andre-precision5570", runnerVersion: "2.334.0" },
  access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
};

const FIXTURE_HASH = "d375c8d669335258f4d2a7e88fbda57b92134fd27980c8f48e861911f834d629";

function writeProfilesFile(root: string, profiles: ExecutionProfile[]): void {
  mkdirSync(join(root, ".superman", "ci"), { recursive: true });
  writeFileSync(
    join(root, ".superman", "ci", "execution-profiles.json"),
    JSON.stringify({ version: 1, profiles }, null, 2),
  );
}

function fixtureProfile(): ExecutionProfile {
  return { ...FIXTURE_PROFILE, profileHash: FIXTURE_HASH };
}

const IMAGE_DIGEST = `sha256:${"f".repeat(64)}`;
const IMAGE_PROVENANCE = `https://ghcr.io/example/superman-image@${IMAGE_DIGEST}`;

function imageFixtureProfile(): ExecutionProfile {
  const base: Omit<ExecutionProfile, "profileHash"> = {
    ...FIXTURE_PROFILE,
    environmentKind: "existing-image",
    imageDigest: IMAGE_DIGEST,
    imageProvenance: IMAGE_PROVENANCE,
    nativeInventory: undefined,
  };
  return { ...base, profileHash: canonicalProfileHash(base) };
}

describe("execution profiles: canonical hash and parsing", () => {
  test("the canonical profile hash is stable across key order and omits profileHash", () => {
    const a = canonicalProfileHash(FIXTURE_PROFILE);
    const reordered: Omit<ExecutionProfile, "profileHash"> = {
      nativeInventory: FIXTURE_PROFILE.nativeInventory,
      access: FIXTURE_PROFILE.access,
      approvedRunners: FIXTURE_PROFILE.approvedRunners,
      trustProfile: FIXTURE_PROFILE.trustProfile,
      runnerGroupId: FIXTURE_PROFILE.runnerGroupId,
      environmentKind: FIXTURE_PROFILE.environmentKind,
      runsOn: FIXTURE_PROFILE.runsOn,
      available: FIXTURE_PROFILE.available,
      arch: FIXTURE_PROFILE.arch,
      os: FIXTURE_PROFILE.os,
      jobs: FIXTURE_PROFILE.jobs,
      runnerGroup: FIXTURE_PROFILE.runnerGroup,
      platform: FIXTURE_PROFILE.platform,
      id: FIXTURE_PROFILE.id,
    };
    expect(a).toBe(FIXTURE_HASH);
    expect(canonicalProfileHash(reordered)).toBe(FIXTURE_HASH);
  });

  test("parse accepts a version-1 file and refuses wrong versions or malformed entries", () => {
    const valid = fixtureProfile();
    expect(parseExecutionProfiles({ version: 1, profiles: [valid] })).toEqual([valid]);
    expect(parseExecutionProfiles({ version: 2, profiles: [valid] })).toBeUndefined();
    expect(parseExecutionProfiles({ version: 1, profiles: [{ ...valid, runnerGroupId: 0 }] })).toBeUndefined();
    expect(
      parseExecutionProfiles({ version: 1, profiles: [{ ...valid, approvedRunners: [{ id: "x", name: "y" }] }] }),
    ).toBeUndefined();
    expect(parseExecutionProfiles({ version: 1, profiles: [{ ...valid, profileHash: "short" }] })).toBeUndefined();
    expect(
      parseExecutionProfiles({ version: 1, profiles: [{ ...valid, nativeInventory: undefined }] }),
    ).toBeUndefined();
    expect(parseExecutionProfiles({ version: 1, profiles: [{ ...valid, access: undefined }] })).toBeUndefined();
    expect(
      parseExecutionProfiles({ version: 1, profiles: [{ ...valid, access: { tokenPermission: "write" } }] }),
    ).toBeUndefined();
    expect(parseExecutionProfiles({ version: 1, profiles: [{ ...valid, approvedRunners: [] }] })).toBeUndefined();
    expect(parseExecutionProfiles({ version: 1, profiles: [{ ...valid, jobs: [] }] })).toBeUndefined();
    expect(parseExecutionProfiles({ version: 1, profiles: [{ ...valid, runsOn: [] }] })).toBeUndefined();
    expect(parseExecutionProfiles({ version: 1, profiles: [{ ...valid, platform: "windows-x64" }] })).toBeUndefined();
    expect(parseExecutionProfiles({ version: 1, profiles: [{ ...valid, os: "macos" }] })).toBeUndefined();
    expect(parseExecutionProfiles({ version: 1, profiles: [{ ...valid, arch: "arm64" }] })).toBeUndefined();
    expect(
      parseExecutionProfiles({ version: 1, profiles: [{ ...valid, profileHash: "0".repeat(64) }] }),
    ).toBeUndefined();
  });

  test("an existing-image profile parses with immutable digest and provenance, and rejects malformed ones", () => {
    const image = imageFixtureProfile();
    expect(parseExecutionProfiles({ version: 1, profiles: [image] })).toEqual([image]);
    expect(
      parseExecutionProfiles({ version: 1, profiles: [{ ...image, imageDigest: "not-a-digest" }] }),
    ).toBeUndefined();
    expect(
      parseExecutionProfiles({ version: 1, profiles: [{ ...image, imageDigest: `sha256:${"z".repeat(64)}` }] }),
    ).toBeUndefined();
    expect(
      parseExecutionProfiles({ version: 1, profiles: [{ ...image, imageProvenance: undefined }] }),
    ).toBeUndefined();
    expect(
      parseExecutionProfiles({ version: 1, profiles: [{ ...image, imageProvenance: "no digest suffix" }] }),
    ).toBeUndefined();
  });

  test("the canonical hash tolerates a null field without treating it as an object", () => {
    expect(
      canonicalProfileHash({ ...FIXTURE_PROFILE, nativeInventory: null } as unknown as Omit<
        ExecutionProfile,
        "profileHash"
      >),
    ).toEqual(expect.any(String));
  });

  test("loadExecutionProfiles reads the checkout file and tolerates absence", () => {
    const root = mkdtempSync(join(tmpdir(), "exec-profiles-"));
    try {
      expect(loadExecutionProfiles(root)).toEqual([]);
      writeProfilesFile(root, [fixtureProfile()]);
      expect(loadExecutionProfiles(root)).toEqual([fixtureProfile()]);
      writeFileSync(join(root, ".superman", "ci", "execution-profiles.json"), "not json");
      expect(loadExecutionProfiles(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("execution profiles: receipt stamping", () => {
  const ciEnv = {
    GITHUB_RUN_ID: "1234",
    GITHUB_RUN_ATTEMPT: "1",
    RUNNER_NAME: "r3dlex-linux-x64-1",
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    RUNNER_ENVIRONMENT: "self-hosted",
    GITHUB_REPOSITORY: "r3dlex/superman",
    SUPERMAN_WORKFLOW: ".github/workflows/ci.yml",
    SUPERMAN_JOB: "g6-slow",
  };

  test("a matching CI runner stamps the reviewed profile identity", () => {
    const identity = buildExecutionIdentity("ci", "a".repeat(40), "linux-x64", ciEnv, [fixtureProfile()]);
    expect(identity.profileId).toBe("linux-x64-precision5570");
    expect(identity.profileHash).toBe(FIXTURE_HASH);
    expect(identity.trustProfile).toBe("linux-x64");
    expect(identity.environmentKind).toBe("existing-native");
    expect(identity.runnerGroup).toBe("default");
    expect(identity.runsOn).toEqual(["self-hosted", "Linux", "X64", "r3dlex-org"]);
    expect(identity.nativeInventory).toEqual(FIXTURE_PROFILE.nativeInventory);
    expect(identity.access).toEqual({
      tokenPermission: "read-only",
      persistedCredentials: false,
      privilegedSecrets: false,
    });
    expect(identity.runnerId).toBe(200);
    expect(identity.runnerGroupId).toBe(1);
  });

  test("a runner outside the approved set leaves the profile identity unstamped", () => {
    const identity = buildExecutionIdentity(
      "ci",
      "a".repeat(40),
      "linux-x64",
      { ...ciEnv, RUNNER_NAME: "someone-else" },
      [fixtureProfile()],
    );
    expect(identity.profileId).toBeUndefined();
    expect(identity.profileHash).toBeUndefined();
    expect(identity.runnerId).toBeUndefined();
    expect(identity.runnerGroupId).toBeUndefined();
  });

  test("a job outside the profile's jobs leaves the profile identity unstamped", () => {
    const identity = buildExecutionIdentity(
      "ci",
      "a".repeat(40),
      "linux-x64",
      { ...ciEnv, SUPERMAN_JOB: "bootstrap (macos-15)" },
      [fixtureProfile()],
    );
    expect(identity.profileId).toBeUndefined();
  });

  test("no profiles (or a local run without CI env) leaves the profile identity unstamped", () => {
    const withNoProfiles = buildExecutionIdentity("ci", "a".repeat(40), "linux-x64", ciEnv, []);
    expect(withNoProfiles.profileId).toBeUndefined();
    const local = buildExecutionIdentity(
      "pre-pr",
      "a".repeat(40),
      "linux-x64",
      { RUNNER_NAME: ciEnv.RUNNER_NAME, SUPERMAN_JOB: ciEnv.SUPERMAN_JOB },
      [fixtureProfile()],
    );
    expect(local.profileId).toBeUndefined();
    expect(local.access).toBeUndefined();
    expect(local.runnerId).toBeUndefined();
    expect(local.runnerGroupId).toBeUndefined();
  });

  test("an existing-image match stamps digest and provenance instead of a native inventory", () => {
    const identity = buildExecutionIdentity("ci", "a".repeat(40), "linux-x64", ciEnv, [imageFixtureProfile()]);
    expect(identity.environmentKind).toBe("existing-image");
    expect(identity.imageDigest).toBe(IMAGE_DIGEST);
    expect(identity.imageProvenance).toBe(IMAGE_PROVENANCE);
    expect(identity.nativeInventory).toBeUndefined();
  });

  test("matchExecutionProfile selects by job and runner", () => {
    const profiles = [fixtureProfile()];
    expect(matchExecutionProfile(profiles, "g6-slow", "r3dlex-linux-x64-1")?.id).toBe("linux-x64-precision5570");
    expect(matchExecutionProfile(profiles, "g6-slow", "r3dlex-linux-x64-4")?.id).toBe("linux-x64-precision5570");
    expect(matchExecutionProfile(profiles, "bootstrap (macos-15)", "r3dlex-linux-x64-1")).toBeUndefined();
    expect(matchExecutionProfile(profiles, undefined, "r3dlex-linux-x64-1")).toBeUndefined();
    expect(matchExecutionProfile(profiles, "g6-slow", undefined)).toBeUndefined();
  });
});
