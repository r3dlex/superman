import { expect, test } from "vitest";
import { ciProfileErrors } from "../src/templates/ci.ts";
import { isLogin } from "../src/templates/identity.ts";
import { lockTemplate } from "../src/templates/lock.ts";

const tools = { ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools, deno: "2.9.8" };

type Mutable = {
  version: number;
  repository: string;
  scheduleCron: string;
  actions: { checkout: string };
  profiles: Record<string, unknown>[];
};

function profile(): Mutable {
  const base = {
    check: "gates (linux)",
    os: "linux",
    arch: "x64",
    runsOn: ["self-hosted", "Linux", "X64", "r3dlex-org"],
    runnerGroup: "r3dlex-org/default",
    access: "public-pr-read-only",
    nativeInventory: { recordedAt: "2026-11-30", host: "runner", tools },
    tools,
  };
  return {
    version: 1,
    repository: "r3dlex/superman",
    scheduleCron: "17 3 * * *",
    actions: { checkout: "a".repeat(40) },
    profiles: [
      { ...base, id: "macos-arm64", check: "gates (macos-15)", os: "macos", arch: "arm64", tools: { ...tools } },
      { ...base, id: "linux-x64", tools: { ...tools } },
      { ...base, id: "linux-arm64", arch: "arm64", tools: { ...tools } },
    ],
  };
}

test("a fully resolved profile has no errors", () => {
  expect(ciProfileErrors(profile(), tools)).toEqual([]);
});

test.each<[string, (value: Mutable) => void, string]>([
  ["version", (value) => (value.version = 2), "version must be 1"],
  ["repository", (value) => (value.repository = ""), "repository is required"],
  ["repository without owner", (value) => (value.repository = "widgets"), "repository is required as owner/name"],
  ["cron", (value) => (value.scheduleCron = "daily"), "scheduleCron must be a five-field cron expression"],
  ["action", (value) => (value.actions.checkout = "abc"), "actions.checkout must be a full 40-character SHA"],
  [
    "hosted label",
    (value) => (value.profiles[0].runsOn = ["self-hosted", "ubuntu-latest"]),
    "hosted label ubuntu-latest is not a resolved profile",
  ],
  ["not self-hosted", (value) => (value.profiles[0].runsOn = ["Linux", "X64"]), "runsOn must be self-hosted"],
  ["runner group", (value) => delete value.profiles[0].runnerGroup, "runnerGroup is required"],
  ["access", (value) => delete value.profiles[0].access, "access is required"],
  ["inventory", (value) => delete value.profiles[0].nativeInventory, "image digest or native-environment inventory"],
  [
    "image provenance",
    (value) => (value.profiles[0].image = { digest: "sha256:abc" }),
    "image digest and provenance are required together",
  ],
  [
    "native host",
    (value) => (value.profiles[0].nativeInventory = { recordedAt: "2026-11-30", tools }),
    "native inventory needs recordedAt, host and tools",
  ],
  [
    "missing pin",
    (value) => delete (value.profiles[0].tools as Record<string, string>).deno,
    "missing exact pin for deno",
  ],
  [
    "wrong pin",
    (value) => ((value.profiles[0].tools as Record<string, string>).biome = "9.9.9"),
    "biome 9.9.9 is not the reviewed",
  ],
  ["duplicate platform", (value) => (value.profiles[1].id = "macos-arm64"), "duplicate platform macos-arm64"],
  ["unknown platform", (value) => (value.profiles[0].id = "plan9"), "unknown platform plan9"],
])("a profile with a bad %s is refused", (_name, mutate, expected) => {
  const value = profile();
  mutate(value);
  expect(ciProfileErrors(value, tools).join("\n")).toContain(expected);
});

test("a missing or extra platform profile is refused", () => {
  const missing = profile();
  missing.profiles.pop();
  expect(ciProfileErrors(missing, tools)).toContain(
    "ci profile: exactly the three native platform profiles are required",
  );
  const extra = profile();
  extra.profiles.push({ ...profile().profiles[0], id: "linux-arm64" });
  expect(ciProfileErrors(extra, tools)).toContain(
    "ci profile: exactly the three native platform profiles are required",
  );
});

test("a GitHub login is alphanumerics and single inner hyphens, at most 39 characters", () => {
  for (const login of ["a", "octo-approver", "A1", "a".repeat(39)]) expect(isLogin(login), login).toBe(true);
  for (const login of ["", "a".repeat(40), "-lead", "trail-", "a--b", "a_b", "a b", "a[bot]"]) {
    expect(isLogin(login), login).toBe(false);
  }
});
