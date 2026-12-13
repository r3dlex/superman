import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  applyProfileIdentity,
  canonicalProfileHash,
  type ExecutionProfile,
  loadExecutionProfiles,
  matchExecutionProfile,
  parseExecutionProfile,
  parseExecutionProfiles,
} from "../src/gates/executionProfiles.ts";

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

function fixtureProfile(): ExecutionProfile {
  return { ...FIXTURE_PROFILE, profileHash: FIXTURE_HASH };
}

const IMAGE_DIGEST = `sha256:${"f".repeat(64)}`;
const IMAGE_PROVENANCE = `https://ghcr.io/example/superman-image@${IMAGE_DIGEST}`;

const IMAGE_PROFILE_BASE: Omit<ExecutionProfile, "profileHash"> = {
  ...FIXTURE_PROFILE,
  environmentKind: "existing-image",
  imageDigest: IMAGE_DIGEST,
  imageProvenance: IMAGE_PROVENANCE,
  nativeInventory: undefined,
};

function imageFixtureProfile(): ExecutionProfile {
  return { ...IMAGE_PROFILE_BASE, profileHash: canonicalProfileHash(IMAGE_PROFILE_BASE) };
}

function writeProfilesFile(root: string, profiles: ExecutionProfile[]): void {
  mkdirSync(join(root, ".superman", "ci"), { recursive: true });
  writeFileSync(
    join(root, ".superman", "ci", "execution-profiles.json"),
    JSON.stringify({ version: 1, profiles }, null, 2),
  );
}

describe("execution profiles: canonical hash", () => {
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

  test("the canonical hash tolerates a null field without treating it as an object", () => {
    expect(
      canonicalProfileHash({ ...fixtureProfile(), nativeInventory: null } as unknown as Omit<
        ExecutionProfile,
        "profileHash"
      >),
    ).toEqual(expect.any(String));
  });
});

describe("execution profiles: single-profile parsing", () => {
  test("accepts a valid native and a valid existing-image profile", () => {
    expect(parseExecutionProfile(fixtureProfile())).toEqual(fixtureProfile());
    const image = imageFixtureProfile();
    expect(parseExecutionProfile(image)).toEqual(image);
  });

  test("refuses malformed envelopes and entries", () => {
    expect(parseExecutionProfile(42)).toBeUndefined();
    expect(parseExecutionProfile(null)).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), id: undefined })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), platform: undefined })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), platform: "windows-x64" })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), runnerGroup: undefined })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), trustProfile: undefined })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), environmentKind: "bogus" })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), jobs: "not-an-array" })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), jobs: [] })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), jobs: ["bootstrap (ubuntu-24.04)", ""] })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), os: undefined })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), arch: undefined })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), os: "macos" })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), arch: "arm64" })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), runsOn: "not-an-array" })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), runsOn: [] })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), runsOn: ["self-hosted", ""] })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), runnerGroupId: 0 })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), runnerGroupId: undefined })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), profileHash: 42 })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), profileHash: "short" })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), profileHash: "a".repeat(65) })).toBeUndefined();
    expect(
      parseExecutionProfile({
        ...fixtureProfile(),
        profileHash: { [Symbol.toPrimitive]: () => "a".repeat(64) },
      }),
    ).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), approvedRunners: 42 })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), approvedRunners: undefined })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), approvedRunners: [] })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), approvedRunners: [{ id: "x", name: "y" }] })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), approvedRunners: [{ id: 200 }] })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), access: undefined })).toBeUndefined();
    expect(
      parseExecutionProfile({
        ...fixtureProfile(),
        access: { tokenPermission: "read-only", persistedCredentials: true, privilegedSecrets: false },
      }),
    ).toBeUndefined();
    expect(
      parseExecutionProfile({
        ...fixtureProfile(),
        access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: true },
      }),
    ).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), nativeInventory: undefined })).toBeUndefined();
    expect(parseExecutionProfile({ ...fixtureProfile(), nativeInventory: { host: "h" } })).toBeUndefined();
    expect(parseExecutionProfile({ ...imageFixtureProfile(), imageDigest: undefined })).toBeUndefined();
    expect(parseExecutionProfile({ ...imageFixtureProfile(), imageDigest: "not-a-digest" })).toBeUndefined();
    expect(
      parseExecutionProfile({ ...imageFixtureProfile(), imageDigest: `sha256:${"f".repeat(65)}` }),
    ).toBeUndefined();
    expect(
      parseExecutionProfile({ ...imageFixtureProfile(), imageDigest: `sha256:${"z".repeat(64)}` }),
    ).toBeUndefined();
    expect(parseExecutionProfile({ ...imageFixtureProfile(), imageProvenance: undefined })).toBeUndefined();
  });

  test("an explicit available: false parses as unavailable", () => {
    const parsed = parseExecutionProfile({ ...fixtureProfile(), available: false });
    expect(parsed?.available).toBe(false);
  });
});

describe("execution profiles: envelope parsing and hash binding", () => {
  test("parseExecutionProfiles accepts a version-1 file and binds each stored hash to its content", () => {
    const valid = fixtureProfile();
    expect(parseExecutionProfiles({ version: 1, profiles: [valid] })).toEqual([valid]);
    expect(parseExecutionProfiles({ version: 1, profiles: [imageFixtureProfile()] })).toEqual([imageFixtureProfile()]);
    expect(parseExecutionProfiles({ version: 2, profiles: [valid] })).toBeUndefined();
    expect(parseExecutionProfiles(42)).toBeUndefined();
    expect(parseExecutionProfiles(null)).toBeUndefined();
    expect(parseExecutionProfiles(undefined)).toBeUndefined();
    expect(parseExecutionProfiles({ version: 1, profiles: "not-an-array" })).toBeUndefined();
    expect(parseExecutionProfiles({ version: 1, profiles: [42] })).toBeUndefined();
    expect(
      parseExecutionProfiles({ version: 1, profiles: [{ ...valid, profileHash: "0".repeat(64) }] }),
    ).toBeUndefined();
    expect(parseExecutionProfiles({ version: 1, profiles: [{ ...valid, id: undefined }] })).toBeUndefined();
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
    GITHUB_REPOSITORY: "r3dlex/superman",
    SUPERMAN_WORKFLOW: ".github/workflows/ci.yml",
    SUPERMAN_JOB: "g6-slow",
  };

  test("a matching CI runner stamps the reviewed profile identity", () => {
    const identity: Record<string, unknown> = {};
    applyProfileIdentity(identity, [fixtureProfile()], ciEnv);
    expect(identity.profileId).toBe("linux-x64-precision5570");
    expect(identity.profileHash).toBe(FIXTURE_HASH);
    expect(identity.trustProfile).toBe("linux-x64");
    expect(identity.environmentKind).toBe("existing-native");
    expect(identity.runnerGroup).toBe("default");
    expect(identity.runsOn).toEqual(["self-hosted", "Linux", "X64", "r3dlex-org"]);
    expect(identity.nativeInventory).toEqual(FIXTURE_PROFILE.nativeInventory);
    expect(identity.runnerId).toBe(200);
    expect(identity.runnerGroupId).toBe(1);
    expect("imageDigest" in identity).toBe(false);
    expect("imageProvenance" in identity).toBe(false);
  });

  test("padded CI env values trim before matching, and malformed run ids never stamp", () => {
    const padded: Record<string, unknown> = {};
    applyProfileIdentity(padded, [fixtureProfile()], {
      ...ciEnv,
      RUNNER_NAME: " r3dlex-linux-x64-1 ",
      SUPERMAN_JOB: " g6-slow ",
    });
    expect(padded.profileId).toBe("linux-x64-precision5570");
    const malformed: Record<string, unknown> = {};
    applyProfileIdentity(malformed, [fixtureProfile()], { ...ciEnv, GITHUB_RUN_ID: "12x" });
    expect(malformed.profileId).toBeUndefined();
    const malformedPrefix: Record<string, unknown> = {};
    applyProfileIdentity(malformedPrefix, [fixtureProfile()], { ...ciEnv, GITHUB_RUN_ID: "x12" });
    expect(malformedPrefix.profileId).toBeUndefined();
  });

  test("a runner outside the approved set leaves the profile identity unstamped", () => {
    const identity: Record<string, unknown> = {};
    applyProfileIdentity(identity, [fixtureProfile()], { ...ciEnv, RUNNER_NAME: "someone-else" });
    expect(identity.profileId).toBeUndefined();
    expect(identity.profileHash).toBeUndefined();
    expect(identity.runnerId).toBeUndefined();
    expect(identity.runnerGroupId).toBeUndefined();
  });

  test("a job outside the profile's jobs leaves the profile identity unstamped", () => {
    const identity: Record<string, unknown> = {};
    applyProfileIdentity(identity, [fixtureProfile()], { ...ciEnv, SUPERMAN_JOB: "bootstrap (macos-15)" });
    expect(identity.profileId).toBeUndefined();
  });

  test("a local run without a CI run id leaves the profile identity unstamped", () => {
    const identity: Record<string, unknown> = {};
    applyProfileIdentity(identity, [fixtureProfile()], {
      RUNNER_NAME: ciEnv.RUNNER_NAME,
      SUPERMAN_JOB: ciEnv.SUPERMAN_JOB,
    });
    expect(identity.profileId).toBeUndefined();
    expect(identity.runnerId).toBeUndefined();
  });

  test("an existing-image match stamps digest and provenance instead of a native inventory", () => {
    const identity: Record<string, unknown> = {};
    applyProfileIdentity(identity, [imageFixtureProfile()], ciEnv);
    expect(identity.environmentKind).toBe("existing-image");
    expect(identity.imageDigest).toBe(IMAGE_DIGEST);
    expect(identity.imageProvenance).toBe(IMAGE_PROVENANCE);
    expect(identity.nativeInventory).toBeUndefined();
    expect("nativeInventory" in identity).toBe(false);
  });

  test("matchExecutionProfile selects by job and runner", () => {
    const profiles = [fixtureProfile()];
    expect(matchExecutionProfile(profiles, "g6-slow", "r3dlex-linux-x64-1")?.profile.id).toBe(
      "linux-x64-precision5570",
    );
    expect(matchExecutionProfile(profiles, "g6-slow", "r3dlex-linux-x64-1")?.runner.id).toBe(200);
    expect(matchExecutionProfile(profiles, "g6-slow", "r3dlex-linux-x64-4")?.runner.id).toBe(203);
    expect(matchExecutionProfile(profiles, "bootstrap (macos-15)", "r3dlex-linux-x64-1")).toBeUndefined();
    expect(matchExecutionProfile(profiles, undefined, "r3dlex-linux-x64-1")).toBeUndefined();
    expect(matchExecutionProfile(profiles, "g6-slow", undefined)).toBeUndefined();
    expect(matchExecutionProfile([], "g6-slow", "r3dlex-linux-x64-1")).toBeUndefined();
  });

  test("a runner routed by a later profile stamps that profile's declared runner id", () => {
    const second: Omit<ExecutionProfile, "profileHash"> = {
      ...FIXTURE_PROFILE,
      id: "linux-x64-second",
      jobs: ["g6-slow"],
      approvedRunners: [{ id: 300, name: "r3dlex-linux-x64-9" }],
    };
    const secondProfile: ExecutionProfile = { ...second, profileHash: canonicalProfileHash(second) };
    const identity: Record<string, unknown> = {};
    applyProfileIdentity(identity, [fixtureProfile(), secondProfile], { ...ciEnv, RUNNER_NAME: "r3dlex-linux-x64-9" });
    expect(identity.profileId).toBe("linux-x64-second");
    expect(identity.runnerId).toBe(300);
  });

  test("a second approved runner stamps its own declared runner id", () => {
    const identity: Record<string, unknown> = {};
    applyProfileIdentity(identity, [fixtureProfile()], { ...ciEnv, RUNNER_NAME: "r3dlex-linux-x64-4" });
    expect(identity.runnerId).toBe(203);
  });
});
