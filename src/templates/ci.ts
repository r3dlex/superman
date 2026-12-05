/**
 * The reviewed CI workflow template. `init` renders it only from a resolved
 * self-hosted profile: three native platforms, exact labels, a runner group,
 * an access boundary, an image or native-environment inventory, and the
 * lock's exact tool pins. A profile with only an owner name, a hosted label,
 * a missing platform or an unpinned action is refused before anything is
 * written. There is no hosted fallback, no new VM/image platform and no
 * `continue-on-error` failover.
 */
type CiPlatform = {
  id: "macos-arm64" | "linux-x64" | "linux-arm64";
  check: string;
  os: "macos" | "linux";
  arch: "arm64" | "x64";
  runsOn: string[];
  runnerGroup: string;
  access: string;
  image?: { digest: string; provenance: string };
  nativeInventory?: { recordedAt: string; host: string; tools: Record<string, string> };
  tools: Record<string, string>;
};

export type CiProfile = {
  version: 1;
  repository: string;
  scheduleCron: string;
  actions: { checkout: string };
  profiles: CiPlatform[];
};

export type RequiredCheck = { workflow: string; job: string; app: string };

/** The path the workflow is written to; the required checks name the same file. */
export const CI_WORKFLOW = ".github/workflows/superman.yml";

const REQUIRED_PLATFORMS: CiPlatform["id"][] = ["macos-arm64", "linux-x64", "linux-arm64"];
const PLATFORM_SPECS: Record<CiPlatform["id"], { os: CiPlatform["os"]; arch: CiPlatform["arch"] }> = {
  "macos-arm64": { os: "macos", arch: "arm64" },
  "linux-x64": { os: "linux", arch: "x64" },
  "linux-arm64": { os: "linux", arch: "arm64" },
};
const REQUIRED_TOOLS = ["archgate", "biome", "deno", "lefthook", "node", "pnpm", "trivy", "tsrs"];
const HOSTED = /^(?:ubuntu|macos|windows)-(?:latest|\d)/iu;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const SHA = /^[a-f0-9]{40}$/u;
const CRON = /^\d{1,2} \d{1,2} \* \* \*$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !/[\r\n]/u.test(value);
}

function headerErrors(value: Partial<CiProfile>): string[] {
  const errors: string[] = [];
  if (value.version !== 1) errors.push("ci profile: version must be 1");
  if (!REPO.test(String(value.repository))) errors.push("ci profile: repository is required as owner/name");
  if (!text(value.scheduleCron) || !CRON.test(value.scheduleCron)) {
    errors.push("ci profile: scheduleCron must be a five-field cron expression");
  }
  if (!text(value.actions?.checkout) || !SHA.test(value.actions.checkout)) {
    errors.push("ci profile: actions.checkout must be a full 40-character SHA");
  }
  return errors;
}

function toolErrors(
  id: string,
  tools: Record<string, string> | undefined,
  lockTools: Record<string, string>,
): string[] {
  if (!isRecord(tools)) return [`ci profile: ${id}: exact tool pins are required`];
  const errors: string[] = [];
  for (const name of REQUIRED_TOOLS) {
    if (!text(tools[name])) errors.push(`ci profile: ${id}: missing exact pin for ${name}`);
    else if (lockTools[name] !== tools[name]) {
      errors.push(`ci profile: ${id}: ${name} ${tools[name]} is not the reviewed ${lockTools[name] ?? "pin"}`);
    }
  }
  return errors;
}

function labelErrors(id: CiPlatform["id"], platform: CiPlatform): string[] {
  const errors: string[] = [];
  const expected = PLATFORM_SPECS[id];
  if (!text(platform.check)) errors.push(`ci profile: ${id}: check name is required`);
  if (platform.os !== "macos" && platform.os !== "linux") errors.push(`ci profile: ${id}: os is required`);
  else if (platform.os !== expected.os)
    errors.push(`ci profile: ${id}: os ${platform.os} does not match ${expected.os}`);
  if (platform.arch !== "arm64" && platform.arch !== "x64") errors.push(`ci profile: ${id}: arch is required`);
  else if (platform.arch !== expected.arch) {
    errors.push(`ci profile: ${id}: arch ${platform.arch} does not match ${expected.arch}`);
  }
  if (!Array.isArray(platform.runsOn) || platform.runsOn.length === 0) {
    return [...errors, `ci profile: ${id}: runsOn is required`];
  }
  let selfHosted = false;
  for (const label of platform.runsOn) {
    if (!text(label)) {
      errors.push(`ci profile: ${id}: runsOn labels must be non-empty single-line strings`);
      continue;
    }
    if (label === "self-hosted") selfHosted = true;
    const trimmed = label.trim();
    if (HOSTED.test(trimmed)) errors.push(`ci profile: ${id}: hosted label ${trimmed} is not a resolved profile`);
  }
  if (!selfHosted) errors.push(`ci profile: ${id}: runsOn must be self-hosted`);
  return errors;
}

function runnerErrors(id: CiPlatform["id"], platform: CiPlatform): string[] {
  const errors = labelErrors(id, platform);
  if (!text(platform.runnerGroup)) errors.push(`ci profile: ${id}: runnerGroup is required`);
  if (!text(platform.access)) errors.push(`ci profile: ${id}: access is required`);
  return errors;
}

function inventoryErrors(id: string, platform: CiPlatform): string[] {
  const image = platform.image;
  const native = platform.nativeInventory;
  if (!image && !native) return [`ci profile: ${id}: an image digest or native-environment inventory is required`];
  if (image && (!isRecord(image) || !text(image.digest) || !text(image.provenance))) {
    return [`ci profile: ${id}: image digest and provenance are required together`];
  }
  if (
    native &&
    (!isRecord(native) ||
      !text(native.recordedAt) ||
      !text(native.host) ||
      !isRecord(native.tools) ||
      !Object.keys(native.tools).length ||
      !Object.values(native.tools).every((entry) => text(entry)))
  ) {
    return [`ci profile: ${id}: native inventory needs recordedAt, host and tools`];
  }
  return [];
}

/**
 * Every missing or unapproved fact, one line each. An empty array is the
 * only shape that may render a workflow.
 */
export function ciProfileErrors(profile: unknown, lockTools: Record<string, string>): string[] {
  if (!isRecord(profile)) return ["ci profile: expected an object"];
  const value = profile as Partial<CiProfile>;
  const errors = headerErrors(value);
  if (!Array.isArray(value.profiles) || value.profiles.length !== REQUIRED_PLATFORMS.length) {
    return [...errors, "ci profile: exactly the three native platform profiles are required"];
  }
  const seen = new Set<string>();
  const seenChecks = new Set<string>();
  for (const platform of value.profiles) {
    const id = platform?.id;
    if (!REQUIRED_PLATFORMS.includes(id)) {
      errors.push(`ci profile: unknown platform ${String(id)}`);
      continue;
    }
    if (seen.has(id)) errors.push(`ci profile: duplicate platform ${id}`);
    seen.add(id);
    if (text(platform.check)) {
      const check = platform.check.trim();
      if (seenChecks.has(check)) errors.push(`ci profile: duplicate check name ${check}`);
      seenChecks.add(check);
    }
    errors.push(
      ...runnerErrors(id, platform),
      ...inventoryErrors(id, platform),
      ...toolErrors(id, platform.tools, lockTools),
    );
  }
  for (const id of REQUIRED_PLATFORMS) if (!seen.has(id)) errors.push(`ci profile: missing platform ${id}`);
  return errors;
}

function quote(value: string): string {
  return JSON.stringify(value);
}

function singleLine(value: unknown): string {
  return String(value).replace(/[\r\n]+/gu, " ");
}

function matrix(profile: CiProfile, withRunnerGroup: boolean): string[] {
  const lines: string[] = ["        include:"];
  for (const platform of profile.profiles) {
    lines.push(`          - check: ${quote(platform.check)}`);
    if (withRunnerGroup) lines.push(`            runnerGroup: ${quote(platform.runnerGroup)}`);
    lines.push(`            runsOn: ${JSON.stringify(platform.runsOn)}`);
    lines.push(`            platform: ${quote(platform.id)}`);
  }
  return lines;
}

function platformComment(platform: CiPlatform): string {
  const inventory = platform.image
    ? `image ${singleLine(platform.image.digest)} (${singleLine(platform.image.provenance)})`
    : `native ${singleLine(platform.nativeInventory?.host)} recorded ${singleLine(platform.nativeInventory?.recordedAt)}`;
  return `    # ${singleLine(platform.id)}: runner group ${singleLine(platform.runnerGroup)}; access ${singleLine(platform.access)}; ${inventory}`;
}

/**
 * The checks the rendered workflow produces: the gates job is named by each
 * matrix entry's `check`, so the required checks are derived from the same
 * profile entries the matrix is, never written separately.
 */
export function requiredChecks(profile: CiProfile): RequiredCheck[] {
  return profile.profiles.map((platform) => ({ workflow: CI_WORKFLOW, job: platform.check, app: "github-actions" }));
}

/**
 * Render the reviewed workflow. The caller validates first; this function
 * only emits the accepted profile and the two Superman entrypoints.
 */
export function ciTemplate(profile: CiProfile): string {
  const withRunnerGroup = profile.profiles.every((platform) => text(platform.runnerGroup));
  const runsOn = withRunnerGroup
    ? ["    runs-on:", "      group: ${{ matrix.runnerGroup }}", "      labels: ${{ matrix.runsOn }}"]
    : ["    runs-on: ${{ matrix.runsOn }}"];
  const checkout = singleLine(profile.actions.checkout);
  const lines: string[] = [
    "# Generated by `superman init` from a resolved self-hosted profile.",
    "# No hosted fallback, no failover and no project secrets.",
    "name: superman",
    "on:",
    "  pull_request:",
    "  push:",
    "    branches: [main]",
    "  schedule:",
    `    - cron: ${quote(profile.scheduleCron)}`,
    "permissions:",
    "  contents: read",
    "jobs:",
    "  gates:",
    "    name: ${{ matrix.check }}",
    "    if: github.event_name != 'schedule'",
    "    timeout-minutes: 30",
    "    strategy:",
    "      fail-fast: false",
    "      matrix:",
    ...matrix(profile, withRunnerGroup),
    ...runsOn,
    "    steps:",
    `      - uses: actions/checkout@${checkout}`,
    "        with:",
    "          fetch-depth: 0",
    "          persist-credentials: false",
    "      - run: superman doctor",
    "      - run: superman gate ci",
    "  nightly:",
    "    name: nightly (${{ matrix.check }})",
    "    if: github.event_name == 'schedule'",
    "    timeout-minutes: 120",
    "    strategy:",
    "      fail-fast: false",
    "      matrix:",
    ...matrix(profile, withRunnerGroup),
    ...runsOn,
    "    steps:",
    `      - uses: actions/checkout@${checkout}`,
    "        with:",
    "          fetch-depth: 0",
    "          persist-credentials: false",
    "      - run: superman doctor",
    "      - run: superman gate nightly",
    "",
  ];
  for (const platform of profile.profiles) lines.push(platformComment(platform));
  return `${lines.join("\n")}\n`;
}
