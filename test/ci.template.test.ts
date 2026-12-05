import { expect, test } from "vitest";
import { type CiProfile, ciProfileErrors, ciTemplate } from "../src/templates/ci.ts";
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
      { ...base, id: "linux-x64", check: "gates (ubuntu-24.04)", tools: { ...tools } },
      { ...base, id: "linux-arm64", check: "gates (ubuntu-24.04-arm)", arch: "arm64", tools: { ...tools } },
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

test("a non-object profile is refused before any field is read", () => {
  expect(ciProfileErrors(null, tools)).toEqual(["ci profile: expected an object"]);
  expect(ciProfileErrors("foo", tools)).toEqual(["ci profile: expected an object"]);
});

test("a blank check name, an unsupported os or arch, and empty runsOn are refused", () => {
  const blank = profile();
  blank.profiles[0].check = "   ";
  expect(ciProfileErrors(blank, tools)).toContain("ci profile: macos-arm64: check name is required");

  const os = profile();
  (os.profiles[0] as Record<string, unknown>).os = "windows";
  expect(ciProfileErrors(os, tools)).toContain("ci profile: macos-arm64: os is required");

  const arch = profile();
  (arch.profiles[0] as Record<string, unknown>).arch = "s390x";
  expect(ciProfileErrors(arch, tools)).toContain("ci profile: macos-arm64: arch is required");

  const runsOn = profile();
  runsOn.profiles[0].runsOn = [];
  expect(ciProfileErrors(runsOn, tools)).toContain("ci profile: macos-arm64: runsOn is required");
});

test("a tools value that is not an object is refused as missing exact pins", () => {
  const value = profile();
  value.profiles[0].tools = 5 as unknown as Record<string, string>;
  expect(ciProfileErrors(value, tools).join("\n")).toContain("exact tool pins are required");
});

test("a tool pin missing from the lock is reported against the generic pin", () => {
  const value = profile();
  (value.profiles[0].tools as Record<string, string>).biome = "9.9.9";
  const missing = { ...tools } as Record<string, string>;
  delete missing.biome;
  expect(ciProfileErrors(value, missing).join("\n")).toContain("biome 9.9.9 is not the reviewed pin");
});

test("an image with a missing digest but a provenance is refused", () => {
  const value = profile();
  value.profiles[0].image = { provenance: "signed" } as { digest: string; provenance: string };
  expect(ciProfileErrors(value, tools).join("\n")).toContain("image digest and provenance are required together");
});

test("an image with both digest and provenance is accepted", () => {
  const value = profile();
  value.profiles[0].image = { digest: "sha256:abc", provenance: "signed" };
  expect(ciProfileErrors(value, tools)).toEqual([]);
});

test("a platform that is missing from the set is named", () => {
  const value = profile();
  value.profiles[1].id = "macos-arm64"; // duplicate; linux-x64 goes missing
  expect(ciProfileErrors(value, tools)).toContain("ci profile: missing platform linux-x64");
});

test("a null platform entry is reported as an unknown platform", () => {
  const value = profile();
  value.profiles[1] = null as unknown as Record<string, unknown>;
  expect(ciProfileErrors(value, tools).join("\n")).toContain("unknown platform undefined");
});

test.each<[string, (value: Mutable) => void, string]>([
  ["a cron with a leading space", (value) => (value.scheduleCron = " 17 3 * * *"), "five-field cron"],
  ["a cron with trailing text", (value) => (value.scheduleCron = "17 3 * * * extra"), "five-field cron"],
  [
    "a numeric hosted label",
    (value) => (value.profiles[0].runsOn = ["self-hosted", "ubuntu-24"]),
    "hosted label ubuntu-24",
  ],
  [
    "a checkout SHA with a leading non-hex character",
    (value) => (value.actions.checkout = `g${"a".repeat(40)}`),
    "full 40-character SHA",
  ],
  [
    "a checkout SHA with trailing text",
    (value) => (value.actions.checkout = `${"a".repeat(40)}g`),
    "full 40-character SHA",
  ],
  ["a repository with a leading symbol", (value) => (value.repository = "!acme/widgets"), "owner/name"],
  ["a repository with a trailing symbol", (value) => (value.repository = "acme/widgets!"), "owner/name"],
])("a profile with %s is refused", (_name, mutate, expected) => {
  const value = profile();
  mutate(value);
  expect(ciProfileErrors(value, tools).join("\n")).toContain(expected);
});

test("a hosted label buried in a longer label is not flagged", () => {
  const value = profile();
  value.profiles[0].runsOn = ["self-hosted", "my-ubuntu-latest"];
  expect(ciProfileErrors(value, tools)).toEqual([]);
});

test("a cron with a two-digit hour field is accepted", () => {
  const value = profile();
  value.scheduleCron = "17 30 * * *";
  expect(ciProfileErrors(value, tools).join("\n")).not.toContain("scheduleCron");
});

test("ciTemplate renders the platform comments and matrix platform lines", () => {
  const rendered = ciTemplate(profile() as unknown as CiProfile);
  expect(rendered).toContain(
    "    # macos-arm64: runner group r3dlex-org/default; access public-pr-read-only; native runner recorded 2026-11-30",
  );
  expect(rendered).toContain('            platform: "macos-arm64"');
  expect(rendered).toContain('            platform: "linux-x64"');
});

test("ciTemplate renders a native inventory comment when the inventory fields are absent", () => {
  const value = profile() as unknown as CiProfile;
  delete (value.profiles[0] as Record<string, unknown>).nativeInventory;
  delete (value.profiles[0] as Record<string, unknown>).image;
  const rendered = ciTemplate(value);
  expect(rendered).toContain("native undefined recorded undefined");
});

test("ciTemplate emits real runs-on group/labels and schedule guard on jobs.gates", () => {
  const rendered = ciTemplate(profile() as unknown as CiProfile);
  const gatesSection = rendered.slice(rendered.indexOf("  gates:"), rendered.indexOf("  nightly:"));
  const nightlySection = rendered.slice(rendered.indexOf("  nightly:"));
  expect(gatesSection).toContain("    if: github.event_name != 'schedule'\n");
  expect(gatesSection).toContain('            runnerGroup: "r3dlex-org/default"');
  expect(gatesSection).toContain(
    "    runs-on:\n      group: ${{ matrix.runnerGroup }}\n      labels: ${{ matrix.runsOn }}\n",
  );
  expect(nightlySection).toContain("    if: github.event_name == 'schedule'\n");
  expect(nightlySection).toContain(
    "    runs-on:\n      group: ${{ matrix.runnerGroup }}\n      labels: ${{ matrix.runsOn }}\n",
  );
});

test.each(["Ubuntu-latest", "UBUNTU-24.04", "MacOS-15", "Windows-2022"])(
  "hosted label %s is refused case-insensitively",
  (label) => {
    const value = profile();
    value.profiles[0].runsOn = ["self-hosted", label];
    expect(ciProfileErrors(value, tools).join("\n")).toContain(`hosted label ${label}`);
  },
);

test.each<[string, (value: Mutable) => void, string]>([
  [
    "macos-arm64 with linux os",
    (value) => (value.profiles[0].os = "linux"),
    "macos-arm64: os linux does not match macos",
  ],
  [
    "macos-arm64 with x64 arch",
    (value) => (value.profiles[0].arch = "x64"),
    "macos-arm64: arch x64 does not match arm64",
  ],
  ["linux-x64 with macos os", (value) => (value.profiles[1].os = "macos"), "linux-x64: os macos does not match linux"],
  [
    "linux-x64 with arm64 arch",
    (value) => (value.profiles[1].arch = "arm64"),
    "linux-x64: arch arm64 does not match x64",
  ],
  [
    "linux-arm64 with x64 arch",
    (value) => (value.profiles[2].arch = "x64"),
    "linux-arm64: arch x64 does not match arm64",
  ],
  [
    "duplicate check names",
    (value) => (value.profiles[2].check = value.profiles[1].check),
    "duplicate check name gates (ubuntu-24.04)",
  ],
  [
    "duplicate check names differing only by whitespace",
    (value) => (value.profiles[2].check = ` ${String(value.profiles[1].check)} `),
    "duplicate check name gates (ubuntu-24.04)",
  ],
  ["non-string check name", (value) => (value.profiles[0].check = null), "macos-arm64: check name is required"],
  [
    "mixed valid and invalid nativeInventory.tools values",
    (value) =>
      (value.profiles[0].nativeInventory = {
        recordedAt: "2026-11-30",
        host: "runner",
        tools: { biome: "2.6.4", bad: "" },
      }),
    "native inventory needs recordedAt, host and tools",
  ],
  [
    "newline in runnerGroup",
    (value) => (value.profiles[0].runnerGroup = "org/default\n  evil: true"),
    "runnerGroup is required",
  ],
  ["newline in access", (value) => (value.profiles[0].access = "read\r\nevil"), "access is required"],
  ["newline in check", (value) => (value.profiles[0].check = "gates\nevil"), "check name is required"],
  [
    "newline in image digest",
    (value) => (value.profiles[0].image = { digest: "sha256:abc\nevil", provenance: "signed" }),
    "image digest and provenance are required together",
  ],
  [
    "newline in image provenance",
    (value) => (value.profiles[0].image = { digest: "sha256:abc", provenance: "signed\nevil" }),
    "image digest and provenance are required together",
  ],
  [
    "newline in nativeInventory host",
    (value) => (value.profiles[0].nativeInventory = { recordedAt: "2026-11-30", host: "runner\nevil", tools }),
    "native inventory needs recordedAt, host and tools",
  ],
  [
    "newline in nativeInventory recordedAt",
    (value) => (value.profiles[0].nativeInventory = { recordedAt: "2026-11-30\nevil", host: "runner", tools }),
    "native inventory needs recordedAt, host and tools",
  ],
  [
    "string nativeInventory.tools",
    (value) => (value.profiles[0].nativeInventory = { recordedAt: "2026-11-30", host: "runner", tools: "x" }),
    "native inventory needs recordedAt, host and tools",
  ],
  [
    "array nativeInventory.tools",
    (value) => (value.profiles[0].nativeInventory = { recordedAt: "2026-11-30", host: "runner", tools: ["a"] }),
    "native inventory needs recordedAt, host and tools",
  ],
  ["array platform tools", (value) => (value.profiles[0].tools = ["archgate"]), "exact tool pins are required"],
  [
    "null runsOn entry",
    (value) => (value.profiles[0].runsOn = ["self-hosted", null]),
    "runsOn labels must be non-empty single-line strings",
  ],
  [
    "blank runsOn entry",
    (value) => (value.profiles[0].runsOn = ["self-hosted", "   "]),
    "runsOn labels must be non-empty single-line strings",
  ],
  [
    "newline runsOn entry",
    (value) => (value.profiles[0].runsOn = ["self-hosted", "Linux\nevil: true"]),
    "runsOn labels must be non-empty single-line strings",
  ],
  [
    "leading-whitespace hosted label",
    (value) => (value.profiles[0].runsOn = ["self-hosted", " ubuntu-latest"]),
    "hosted label ubuntu-latest is not a resolved profile",
  ],
])("ciProfileErrors refuses %s", (_name, mutate, expected) => {
  const value = profile();
  mutate(value);
  expect(ciProfileErrors(value, tools).join("\n")).toContain(expected);
});

test("ciTemplate neutralizes newlines in comments and omits runnerGroup when absent", () => {
  const value = profile();
  value.profiles[0].access = "read-only\n  injected:\n    runs-on: ubuntu-latest";
  value.profiles[0].nativeInventory = {
    recordedAt: "2026-11-30\r\nnext",
    host: "runner\nhost",
    tools,
  };
  // Delete runnerGroup from only one platform so .every() vs .some() is distinguished.
  delete value.profiles[0].runnerGroup;
  const rendered = ciTemplate(value as unknown as CiProfile);
  expect(rendered).not.toContain("runnerGroup: undefined");
  expect(rendered).toContain("    runs-on: ${{ matrix.runsOn }}\n");
  expect(rendered).toContain("recorded 2026-11-30 next");
  expect(rendered).not.toContain("recorded 2026-11-30  next");
  expect(rendered).not.toContain("\n  injected:");
  expect(rendered).not.toContain("\nhost");
});
