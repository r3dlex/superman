import { expect, test } from "vitest";
import { run as runCli } from "../src/cli.ts";
import { scanYamlComments } from "../src/core/syntax/yamlScanner.ts";
import type { ExecHost } from "../src/exec.ts";
import { type CiProfile, ciProfileErrors, ciTemplate, requiredChecks } from "../src/templates/ci.ts";
import { isLogin } from "../src/templates/identity.ts";
import { lockTemplate } from "../src/templates/lock.ts";
import { DENO_VERSION } from "../src/templates/runtime.ts";

const tools: Record<string, string> = {
  ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools,
  deno: DENO_VERSION,
};

type Mutable = {
  version: number;
  repository: string;
  scheduleCron: string;
  actions: { checkout: string; uploadArtifact?: string };
  profiles: Record<string, unknown>[];
  coverage?: unknown;
  broadMutation?: unknown;
  jobLocalTools?: unknown;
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
  value.profiles[1].id = "macos-arm64";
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
  ["a cron with minute 60", (value) => (value.scheduleCron = "60 3 * * *"), "five-field cron"],
  ["a cron with hour 24", (value) => (value.scheduleCron = "17 24 * * *"), "five-field cron"],
  ["a cron with out-of-range 99 99", (value) => (value.scheduleCron = "99 99 * * *"), "five-field cron"],
  ["a cron with non-star day-of-week", (value) => (value.scheduleCron = "17 3 * * 0"), "five-field cron"],
  ["an unpinned uploadArtifact SHA", (value) => (value.actions.uploadArtifact = "v7"), "actions.uploadArtifact"],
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

test("a cron with a valid two-digit hour field and pinned uploadArtifact SHA is accepted", () => {
  const value = profile();
  value.scheduleCron = "59 23 * * *";
  value.actions.uploadArtifact = "b".repeat(40);
  expect(ciProfileErrors(value, tools)).toEqual([]);
});

test("ciTemplate renders no YAML comments and the matrix platform lines", () => {
  const rendered = ciTemplate(profile() as unknown as CiProfile);
  expect(scanYamlComments(rendered)).toEqual([]);
  expect(rendered).not.toContain("# Generated by");
  expect(rendered).toContain('            platform: "macos-arm64"');
  expect(rendered).toContain('            platform: "linux-x64"');
});

test("ciTemplate's workflow holds the access a CI receipt declares: a read-only token, no persisted checkout credentials and no secret", () => {
  const rendered = ciTemplate(profile() as unknown as CiProfile);
  expect(rendered.match(/permissions:/gu)).toHaveLength(1);
  expect(rendered).toContain("\npermissions:\n  contents: read\nenv:\n");
  expect(rendered.match(/persist-credentials: false/gu)?.length).toBe(rendered.match(/actions\/checkout@/gu)?.length);
  expect(rendered).not.toContain("secrets.");
});

test("ciTemplate emits real runs-on group/labels and schedule guard on jobs.gates", () => {
  const rendered = ciTemplate(profile() as unknown as CiProfile);
  const gatesSection = rendered.slice(rendered.indexOf("  gates:"), rendered.indexOf("  nightly:"));
  const nightlySection = rendered.slice(rendered.indexOf("  nightly:"));
  expect(gatesSection).toContain(
    "    if: github.event_name != 'schedule' && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)\n",
  );
  expect(gatesSection).toContain(
    `    env:\n      HEAD_REF: ${"$"}{{ github.head_ref || github.ref_name }}\n      SUPERMAN_LEG: ${"$"}{{ matrix.platform }}\n`,
  );
  expect(gatesSection).not.toContain("SUPERMAN_NIGHTLY_UNCACHED");
  expect(gatesSection).toContain(
    `          name: superman-receipt-${"$"}{{ github.run_id }}-${"$"}{{ github.run_attempt }}-${"$"}{{ github.sha }}-${"$"}{{ matrix.platform }}\n`,
  );
  expect(gatesSection).toContain('            runnerGroup: "r3dlex-org/default"');
  expect(gatesSection).toContain(
    `    runs-on:\n      group: ${"$"}{{ matrix.runnerGroup }}\n      labels: ${"$"}{{ matrix.runsOn }}\n`,
  );
  expect(nightlySection).toContain("    if: github.event_name == 'schedule'\n");
  expect(nightlySection).toContain(
    `    env:\n      HEAD_REF: ${"$"}{{ github.head_ref || github.ref_name }}\n      SUPERMAN_LEG: ${"$"}{{ matrix.platform }}\n      SUPERMAN_NIGHTLY_UNCACHED: "true"\n`,
  );
  expect(nightlySection).toContain(
    `          name: superman-receipt-${"$"}{{ github.run_id }}-${"$"}{{ github.run_attempt }}-${"$"}{{ github.sha }}-nightly-${"$"}{{ matrix.platform }}\n`,
  );
  expect(nightlySection).toContain(
    `    runs-on:\n      group: ${"$"}{{ matrix.runnerGroup }}\n      labels: ${"$"}{{ matrix.runsOn }}\n`,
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

test("ciTemplate falls back to matrix runs-on when one platform lacks a runner group", () => {
  const value = profile();
  delete value.profiles[0].runnerGroup;
  const rendered = ciTemplate(value as unknown as CiProfile);
  expect(rendered).not.toContain("runnerGroup: undefined");
  expect(rendered).toContain(`    runs-on: ${"$"}{{ matrix.runsOn }}\n`);
  expect(rendered).toContain('            runsOn: ["self-hosted","Linux","X64","r3dlex-org"]');
});

const SHA256_VALID = "a".repeat(64);
const RUNNER_TEMP = `${"$"}{{ runner.temp }}`;

function fullProfile(): Mutable {
  return {
    ...profile(),
    coverage: {
      minimum: { lines: 90, statements: 92, branches: 90, functions: 95 },
      target: 100,
    },
    broadMutation: {
      canonicalPlatform: "linux-x64",
      weeklyCron: "15 4 * * 0",
      nativeBoundaryChecks: true,
    },
    jobLocalTools: [
      {
        name: "trivy",
        version: tools.trivy,
        sha256: SHA256_VALID,
        destDir: `${RUNNER_TEMP}/tools/trivy`,
      },
    ],
  };
}

test("ciProfileErrors accepts valid optional coverage, broadMutation, and jobLocalTools fields", () => {
  expect(ciProfileErrors(fullProfile(), tools)).toEqual([]);

  const boundaries = fullProfile();
  boundaries.coverage = {
    minimum: { lines: 100, statements: 90, branches: 100, functions: 90 },
    target: 100,
  };
  boundaries.broadMutation = {
    canonicalPlatform: "linux-x64",
    weeklyCron: "0 0 * * 6",
    nativeBoundaryChecks: true,
  };
  boundaries.jobLocalTools = [];
  expect(ciProfileErrors(boundaries, tools)).toEqual([]);

  const maxCron = fullProfile();
  maxCron.broadMutation = {
    canonicalPlatform: "linux-x64",
    weeklyCron: "59 23 * * 0",
    nativeBoundaryChecks: true,
  };
  expect(ciProfileErrors(maxCron, tools)).toEqual([]);
});

test.each<[string, (value: Mutable) => void, string]>([
  ["non-object coverage", (value) => (value.coverage = "90%"), "coverage must be an object"],
  [
    "non-100 coverage target",
    (value) => (value.coverage = { minimum: { lines: 90, statements: 90, branches: 90, functions: 90 }, target: 95 }),
    "coverage.target must be 100",
  ],
  ["missing coverage minimum", (value) => (value.coverage = { target: 100 }), "coverage.minimum must be an object"],
  [
    "lines floor below 90",
    (value) =>
      (value.coverage = { minimum: { lines: 89.9, statements: 90, branches: 90, functions: 90 }, target: 100 }),
    "coverage.minimum.lines",
  ],
  [
    "statements floor above 100",
    (value) => (value.coverage = { minimum: { lines: 90, statements: 101, branches: 90, functions: 90 }, target: 100 }),
    "coverage.minimum.statements",
  ],
  [
    "branches NaN floor",
    (value) =>
      (value.coverage = { minimum: { lines: 90, statements: 90, branches: Number.NaN, functions: 90 }, target: 100 }),
    "coverage.minimum.branches",
  ],
  [
    "functions non-number floor",
    (value) =>
      (value.coverage = { minimum: { lines: 90, statements: 90, branches: 90, functions: "90" }, target: 100 }),
    "coverage.minimum.functions",
  ],
  ["non-object broadMutation", (value) => (value.broadMutation = true), "broadMutation must be an object"],
  [
    "non-linux-x64 broadMutation platform",
    (value) =>
      (value.broadMutation = {
        canonicalPlatform: "macos-arm64",
        weeklyCron: "15 4 * * 0",
        nativeBoundaryChecks: true,
      }),
    "broadMutation.canonicalPlatform must be linux-x64",
  ],
  [
    "daily cron in broadMutation",
    (value) =>
      (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: "15 4 * * *", nativeBoundaryChecks: true }),
    "broadMutation.weeklyCron must be a valid weekly cron",
  ],
  [
    "minute 60 in broadMutation cron",
    (value) =>
      (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: "60 4 * * 0", nativeBoundaryChecks: true }),
    "broadMutation.weeklyCron must be a valid weekly cron",
  ],
  [
    "hour 24 in broadMutation cron",
    (value) =>
      (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: "15 24 * * 0", nativeBoundaryChecks: true }),
    "broadMutation.weeklyCron must be a valid weekly cron",
  ],
  [
    "dom non-star in broadMutation cron",
    (value) =>
      (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: "15 4 1 * 0", nativeBoundaryChecks: true }),
    "broadMutation.weeklyCron must be a valid weekly cron",
  ],
  [
    "month non-star in broadMutation cron",
    (value) =>
      (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: "15 4 * 1 0", nativeBoundaryChecks: true }),
    "broadMutation.weeklyCron must be a valid weekly cron",
  ],
  [
    "dow 7 in broadMutation cron",
    (value) =>
      (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: "15 4 * * 7", nativeBoundaryChecks: true }),
    "broadMutation.weeklyCron must be a valid weekly cron",
  ],
  [
    "non-string broadMutation cron",
    (value) => (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: 123, nativeBoundaryChecks: true }),
    "broadMutation.weeklyCron must be a valid weekly cron",
  ],
  [
    "four-field broadMutation cron",
    (value) =>
      (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: "15 4 * 0", nativeBoundaryChecks: true }),
    "broadMutation.weeklyCron must be a valid weekly cron",
  ],
  [
    "non-digit minute in broadMutation cron",
    (value) =>
      (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: "ab 4 * * 0", nativeBoundaryChecks: true }),
    "broadMutation.weeklyCron must be a valid weekly cron",
  ],
  [
    "minute with trailing non-digit in broadMutation cron",
    (value) =>
      (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: "1a 4 * * 0", nativeBoundaryChecks: true }),
    "broadMutation.weeklyCron must be a valid weekly cron",
  ],
  [
    "minute with leading non-digit in broadMutation cron",
    (value) =>
      (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: "a1 4 * * 0", nativeBoundaryChecks: true }),
    "broadMutation.weeklyCron must be a valid weekly cron",
  ],
  [
    "non-digit hour in broadMutation cron",
    (value) =>
      (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: "15 cd * * 0", nativeBoundaryChecks: true }),
    "broadMutation.weeklyCron must be a valid weekly cron",
  ],
  [
    "hour with trailing non-digit in broadMutation cron",
    (value) =>
      (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: "15 1a * * 0", nativeBoundaryChecks: true }),
    "broadMutation.weeklyCron must be a valid weekly cron",
  ],
  [
    "hour with leading non-digit in broadMutation cron",
    (value) =>
      (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: "15 a1 * * 0", nativeBoundaryChecks: true }),
    "broadMutation.weeklyCron must be a valid weekly cron",
  ],
  [
    "dow with leading non-digit in broadMutation cron",
    (value) =>
      (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: "15 4 * * a0", nativeBoundaryChecks: true }),
    "broadMutation.weeklyCron must be a valid weekly cron",
  ],
  [
    "dow with trailing non-digit in broadMutation cron",
    (value) =>
      (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: "15 4 * * 0a", nativeBoundaryChecks: true }),
    "broadMutation.weeklyCron must be a valid weekly cron",
  ],
  [
    "broadMutation nativeBoundaryChecks false",
    (value) =>
      (value.broadMutation = { canonicalPlatform: "linux-x64", weeklyCron: "15 4 * * 0", nativeBoundaryChecks: false }),
    "broadMutation.nativeBoundaryChecks must be true",
  ],
  ["non-array jobLocalTools", (value) => (value.jobLocalTools = "trivy"), "jobLocalTools must be an array"],
  [
    "non-object jobLocalTools entry",
    (value) => (value.jobLocalTools = [null]),
    "jobLocalTools entry must be an object",
  ],
  [
    "blank jobLocalTools name",
    (value) =>
      (value.jobLocalTools = [
        { name: " ", version: tools.trivy, sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/trivy` },
      ]),
    "jobLocalTools: tool name is required",
  ],
  [
    "duplicate jobLocalTools name",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: tools.trivy, sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/trivy` },
        { name: "trivy", version: tools.trivy, sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/trivy-2` },
      ]),
    "duplicate jobLocalTools entry trivy",
  ],
  [
    "unpinned jobLocalTools tool",
    (value) =>
      (value.jobLocalTools = [
        { name: "unknown", version: "1.0.0", sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/unknown` },
      ]),
    "jobLocalTools: unknown has no reviewed pin in lock",
  ],
  [
    "mismatched jobLocalTools version",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: "9.9.9", sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/trivy` },
      ]),
    "jobLocalTools: trivy 9.9.9 is not the reviewed",
  ],
  [
    "blank jobLocalTools version",
    (value) =>
      (value.jobLocalTools = [{ name: "trivy", version: " ", sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/trivy` }]),
    "jobLocalTools: trivy: version is required",
  ],
  [
    "invalid jobLocalTools sha256",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: tools.trivy, sha256: "short", destDir: `${RUNNER_TEMP}/trivy` },
      ]),
    "jobLocalTools: trivy: sha256 must be a 64-character lowercase hex digest",
  ],
  [
    "jobLocalTools sha256 with leading non-hex prefix",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: tools.trivy, sha256: `x${SHA256_VALID}`, destDir: `${RUNNER_TEMP}/trivy` },
      ]),
    "jobLocalTools: trivy: sha256 must be a 64-character lowercase hex digest",
  ],
  [
    "jobLocalTools sha256 with trailing non-hex suffix",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: tools.trivy, sha256: `${SHA256_VALID}x`, destDir: `${RUNNER_TEMP}/trivy` },
      ]),
    "jobLocalTools: trivy: sha256 must be a 64-character lowercase hex digest",
  ],
  [
    "global /usr/local jobLocalTools destDir",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: tools.trivy, sha256: SHA256_VALID, destDir: "/usr/local/bin/trivy" },
      ]),
    "jobLocalTools: trivy: destDir must be a safe job-local path under runner.temp",
  ],
  [
    "home ~/ jobLocalTools destDir",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: tools.trivy, sha256: SHA256_VALID, destDir: "~/.local/trivy" },
      ]),
    "jobLocalTools: trivy: destDir must be a safe job-local path under runner.temp",
  ],
  [
    "traversal in jobLocalTools destDir",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: tools.trivy, sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/../usr/local` },
      ]),
    "jobLocalTools: trivy: destDir must be a safe job-local path under runner.temp",
  ],
  [
    "empty subpath in jobLocalTools destDir",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: tools.trivy, sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/` },
      ]),
    "jobLocalTools: trivy: destDir must be a safe job-local path under runner.temp",
  ],
  [
    "nested expression in jobLocalTools destDir",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: tools.trivy, sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/${"$"}{{ env.X }}` },
      ]),
    "jobLocalTools: trivy: destDir must be a safe job-local path under runner.temp",
  ],
  [
    "shell injection in jobLocalTools name",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy;id", version: tools.trivy, sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/trivy` },
      ]),
    "jobLocalTools: invalid tool name",
  ],
  [
    "uppercase jobLocalTools name",
    (value) =>
      (value.jobLocalTools = [
        { name: "Trivy", version: tools.trivy, sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/trivy` },
      ]),
    "jobLocalTools: invalid tool name",
  ],
  [
    "shell injection in jobLocalTools version",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: "0.69.3;id", sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/trivy` },
      ]),
    "jobLocalTools: trivy: version contains disallowed characters",
  ],
  [
    "YAML comment injection in jobLocalTools version",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: "0.69.3 #evil", sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/trivy` },
      ]),
    "jobLocalTools: trivy: version contains disallowed characters",
  ],
  [
    "leading double slash in jobLocalTools destDir",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: tools.trivy, sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}//etc/trivy` },
      ]),
    "jobLocalTools: trivy: destDir must be a safe job-local path under runner.temp",
  ],
  [
    "shell metacharacters in jobLocalTools destDir",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: tools.trivy, sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/tools$(id)` },
      ]),
    "jobLocalTools: trivy: destDir must be a safe job-local path under runner.temp",
  ],
  [
    "closing expression brace in jobLocalTools destDir",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: tools.trivy, sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/tools}}` },
      ]),
    "jobLocalTools: trivy: destDir must be a safe job-local path under runner.temp",
  ],
  [
    "YAML mapping/comment injection in jobLocalTools destDir",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: tools.trivy, sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/tools: #evil` },
      ]),
    "jobLocalTools: trivy: destDir must be a safe job-local path under runner.temp",
  ],
  [
    "backslash in jobLocalTools destDir",
    (value) =>
      (value.jobLocalTools = [
        { name: "trivy", version: tools.trivy, sha256: SHA256_VALID, destDir: `${RUNNER_TEMP}/tools\\trivy` },
      ]),
    "jobLocalTools: trivy: destDir must be a safe job-local path under runner.temp",
  ],
])("ciProfileErrors refuses %s", (_name, mutate, expected) => {
  const value = fullProfile();
  mutate(value);
  expect(ciProfileErrors(value, tools).join("\n")).toContain(expected);
});

test("ciTemplate renders coverage floors and target, uncached nightly, broad-mutation on canonical linux-x64 with boundary jobs on the other two platforms, and telemetry opt-out", () => {
  const rendered = ciTemplate(fullProfile() as unknown as CiProfile);
  expect(rendered).toContain('    - cron: "17 3 * * *"');
  expect(rendered).toContain('    - cron: "15 4 * * 0"');
  expect(rendered).toContain('env:\n  ARCHGATE_TELEMETRY: "0"\n');
  expect(rendered).toContain('      SUPERMAN_COVERAGE_FLOOR_LINES: "90"');
  expect(rendered).toContain('      SUPERMAN_COVERAGE_FLOOR_STATEMENTS: "92"');
  expect(rendered).toContain('      SUPERMAN_COVERAGE_FLOOR_BRANCHES: "90"');
  expect(rendered).toContain('      SUPERMAN_COVERAGE_FLOOR_FUNCTIONS: "95"');
  expect(rendered).toContain('      SUPERMAN_COVERAGE_TARGET: "100"');
  const gatesSection = rendered.slice(rendered.indexOf("  gates:"), rendered.indexOf("  nightly:"));
  const nightlySection = rendered.slice(rendered.indexOf("  nightly:"), rendered.indexOf("  broad-mutation:"));
  expect(gatesSection).toContain('      SUPERMAN_COVERAGE_FLOOR_LINES: "90"');
  expect(gatesSection).not.toContain("SUPERMAN_NIGHTLY_UNCACHED");
  expect(nightlySection).toContain('      SUPERMAN_NIGHTLY_UNCACHED: "true"');
  expect(rendered).not.toContain("--uncached");
  expect(rendered).not.toContain("--broad-mutation");
  expect(rendered).not.toContain("superman tool verify");
  expect(rendered).toContain("      - run: exec superman gate nightly --receipt .superman-ci/nightly.json");
  expect(rendered).toContain("  broad-mutation:");
  expect(rendered).toContain("    name: broad-mutation (linux-x64)");
  expect(rendered).toContain("    if: github.event_name == 'schedule' && github.event.schedule == '15 4 * * 0'");
  expect(rendered).toContain("    timeout-minutes: 120");
  const broadJob = rendered.slice(
    rendered.indexOf("  broad-mutation:"),
    rendered.indexOf("  broad-mutation-boundary:"),
  );
  expect(broadJob).toContain(`    env:\n      HEAD_REF: ${"$"}{{ github.ref_name }}\n      SUPERMAN_LEG: linux-x64\n`);
  expect(broadJob).toContain('      group: "r3dlex-org/default"');
  expect(broadJob).toContain('      labels: ["self-hosted","Linux","X64","r3dlex-org"]');
  expect(broadJob).toContain(
    "      - run: exec superman gate nightly --broad-audit --receipt .superman-ci/broad-mutation.json",
  );
  expect(broadJob).toContain('          SUPERMAN_CANONICAL_PLATFORM: "linux-x64"');
  expect(broadJob).toContain('          SUPERMAN_NATIVE_BOUNDARY_CHECKS: "true"');
  expect(broadJob).toContain(
    `          name: superman-receipt-${"$"}{{ github.run_id }}-${"$"}{{ github.run_attempt }}-${"$"}{{ github.sha }}-broad-mutation-linux-x64\n`,
  );
  const boundaryJob = rendered.slice(rendered.indexOf("  broad-mutation-boundary:"));
  expect(boundaryJob).toContain("    needs: [broad-mutation]");
  expect(boundaryJob).toContain(
    `    env:\n      HEAD_REF: ${"$"}{{ github.head_ref || github.ref_name }}\n      SUPERMAN_LEG: ${"$"}{{ matrix.platform }}\n`,
  );
  expect(boundaryJob).toContain('            platform: "macos-arm64"');
  expect(boundaryJob).toContain('            platform: "linux-arm64"');
  expect(boundaryJob).not.toContain('            platform: "linux-x64"');
  expect(boundaryJob).toContain(
    "      - run: exec superman gate nightly --receipt .superman-ci/broad-mutation-boundary.json",
  );
  expect(boundaryJob).toContain('          SUPERMAN_CANONICAL_PLATFORM: "linux-x64"');
  expect(boundaryJob).toContain(`          SUPERMAN_CANONICAL_RUN_ID: ${"$"}{{ github.run_id }}`);
  expect(boundaryJob).toContain(`          SUPERMAN_CANONICAL_ATTEMPT: ${"$"}{{ github.run_attempt }}`);
  expect(boundaryJob).toContain('          SUPERMAN_NATIVE_BOUNDARY_CHECKS: "true"');
  expect(boundaryJob).toContain(
    `          name: superman-receipt-${"$"}{{ github.run_id }}-${"$"}{{ github.run_attempt }}-${"$"}{{ github.sha }}-broad-mutation-boundary-${"$"}{{ matrix.platform }}\n`,
  );
});

test("ciTemplate renders job-local tool installation via env, frozen no-scripts pnpm install, and sha256sum verification", () => {
  const rendered = ciTemplate(fullProfile() as unknown as CiProfile);
  expect(rendered).toContain('          TOOL_NAME: "trivy"');
  expect(rendered).toContain(`          TOOL_VERSION: "${tools.trivy}"`);
  expect(rendered).toContain(`          TOOL_SHA256: "${SHA256_VALID}"`);
  expect(rendered).toContain(`          TOOL_DEST: "${RUNNER_TEMP}/tools/trivy"`);
  expect(rendered).toContain("          pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile");
  expect(rendered).toContain("sha256sum -c -");
});

test("ciTemplate pins actions/upload-artifact by 40-hex SHA with if always on receipt uploads", () => {
  const rendered = ciTemplate(fullProfile() as unknown as CiProfile);
  expect(rendered).toMatch(/uses: actions\/upload-artifact@[a-f0-9]{40}\n {8}if: always\(\)/u);
});

test("ciTemplate omits continue-on-error, pull_request_target, and GitHub-hosted runner labels from rendered YAML", () => {
  const rendered = ciTemplate(fullProfile() as unknown as CiProfile);
  expect(rendered).not.toContain("continue-on-error: true");
  expect(rendered).not.toContain("continue-on-error");
  expect(rendered).not.toContain("pull_request_target");
  expect(rendered).not.toMatch(/runs-on:\s*(?:ubuntu|macos|windows)-/iu);
});

test("every superman gate command emitted by ciTemplate parses cleanly in src/cli.ts", async () => {
  const notARepoHost: ExecHost = {
    Command: class {
      spawn() {
        return {
          pid: 1,
          stdout: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          }),
          stderr: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("fatal: not a git repository\n"));
              controller.close();
            },
          }),
          status: Promise.resolve({ code: 128, signal: null }),
          kill() {},
        };
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/nonexistent",
  };
  for (const candidate of [profile(), fullProfile()]) {
    const rendered = ciTemplate(candidate as unknown as CiProfile);
    const gateCommands = [...rendered.matchAll(/^\s*- run:\s*exec (superman gate [^\r\n]+)$/gmu)].map(
      (m) => m[1] as string,
    );
    expect(gateCommands.length).toBeGreaterThanOrEqual(2);
    for (const cmd of gateCommands) {
      const argv = cmd.trim().split(/\s+/u).slice(1);
      const res = await runCli(argv, { cwd: "/nonexistent", host: notARepoHost });
      expect(res.stderr, cmd).not.toMatch(/^usage: superman/u);
      expect(res.stderr, cmd).toBe(`gate ${argv[1]}: not a Git repository\n`);
    }
  }
});

test("ciTemplate omits runnerGroup on broad-mutation jobs when a platform lacks runnerGroup and skips broad jobs when linux-x64 is absent", () => {
  const value = fullProfile();
  delete value.profiles[1].runnerGroup;
  const rendered = ciTemplate(value as unknown as CiProfile);
  const broadSection = rendered.slice(rendered.indexOf("  broad-mutation:"));
  expect(broadSection).toContain('    runs-on: ["self-hosted","Linux","X64","r3dlex-org"]');
  expect(broadSection).not.toContain("runnerGroup: undefined");

  const withoutX64 = fullProfile();
  withoutX64.profiles = withoutX64.profiles.filter((entry) => entry.id !== "linux-x64");
  const renderedWithoutX64 = ciTemplate(withoutX64 as unknown as CiProfile);
  expect(renderedWithoutX64).not.toContain("  broad-mutation:");
});

test("requiredChecks derives the three native checks from the reviewed profile", () => {
  expect(requiredChecks(profile() as unknown as CiProfile)).toEqual([
    { workflow: ".github/workflows/superman.yml", job: "gates (macos-15)", app: "github-actions" },
    { workflow: ".github/workflows/superman.yml", job: "gates (ubuntu-24.04)", app: "github-actions" },
    { workflow: ".github/workflows/superman.yml", job: "gates (ubuntu-24.04-arm)", app: "github-actions" },
  ]);
});

test("ciTemplate guards both gates and g6-slow-<slug> against fork pull requests on self-hosted runners", () => {
  const rendered = ciTemplate(profile() as unknown as CiProfile, [
    {
      language: "elixir",
      tool: "muex",
      scope: ["lib/**/*.ex"],
      options: [],
      leg: "linux-arm64",
      normalLane: { budget: 25, p95TargetSeconds: 30, hardSeconds: 90 },
    },
    {
      language: "rust",
      tool: "cargo-mutants",
      scope: ["src/**/*.rs"],
      options: [],
      leg: "linux-x64",
      normalLane: { budget: 25, p95TargetSeconds: 30, hardSeconds: 90 },
    },
  ]);
  const gatesSection = rendered.slice(rendered.indexOf("  gates:"), rendered.indexOf("  g6-slow-cargo-mutants:"));
  const cargoSlowSection = rendered.slice(
    rendered.indexOf("  g6-slow-cargo-mutants:"),
    rendered.indexOf("  g6-slow-muex:"),
  );
  const muexSlowSection = rendered.slice(rendered.indexOf("  g6-slow-muex:"), rendered.indexOf("  nightly:"));
  expect(gatesSection).toContain(
    "    if: github.event_name != 'schedule' && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)\n",
  );
  expect(cargoSlowSection).toContain(
    "    if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository\n",
  );
  expect(muexSlowSection).toContain(
    "    if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository\n",
  );
});
