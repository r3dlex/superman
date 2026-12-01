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
const REQUIRED_TOOLS = ["archgate", "biome", "deno", "lefthook", "node", "pnpm", "trivy", "tsrs"];
const HOSTED = /^(?:ubuntu|macos|windows)-(?:latest|\d)/u;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const SHA = /^[a-f0-9]{40}$/u;
const CRON = /^\d{1,2} \d{1,2} \* \* \*$/u;

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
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
  if (!tools || typeof tools !== "object") return [`ci profile: ${id}: exact tool pins are required`];
  const errors: string[] = [];
  for (const name of REQUIRED_TOOLS) {
    if (!text(tools[name])) errors.push(`ci profile: ${id}: missing exact pin for ${name}`);
    else if (lockTools[name] !== tools[name]) {
      errors.push(`ci profile: ${id}: ${name} ${tools[name]} is not the reviewed ${lockTools[name] ?? "pin"}`);
    }
  }
  return errors;
}

function labelErrors(id: string, platform: CiPlatform): string[] {
  const errors: string[] = [];
  if (!text(platform.check)) errors.push(`ci profile: ${id}: check name is required`);
  if (platform.os !== "macos" && platform.os !== "linux") errors.push(`ci profile: ${id}: os is required`);
  if (platform.arch !== "arm64" && platform.arch !== "x64") errors.push(`ci profile: ${id}: arch is required`);
  if (!Array.isArray(platform.runsOn) || platform.runsOn.length === 0) {
    return [...errors, `ci profile: ${id}: runsOn is required`];
  }
  if (!platform.runsOn.includes("self-hosted")) errors.push(`ci profile: ${id}: runsOn must be self-hosted`);
  for (const label of platform.runsOn) {
    if (HOSTED.test(label)) errors.push(`ci profile: ${id}: hosted label ${label} is not a resolved profile`);
  }
  return errors;
}

function runnerErrors(id: string, platform: CiPlatform): string[] {
  const errors = labelErrors(id, platform);
  if (!text(platform.runnerGroup)) errors.push(`ci profile: ${id}: runnerGroup is required`);
  if (!text(platform.access)) errors.push(`ci profile: ${id}: access is required`);
  return errors;
}

function inventoryErrors(id: string, platform: CiPlatform): string[] {
  const image = platform.image;
  const native = platform.nativeInventory;
  if (!image && !native) return [`ci profile: ${id}: an image digest or native-environment inventory is required`];
  if (image && (!text(image.digest) || !text(image.provenance))) {
    return [`ci profile: ${id}: image digest and provenance are required together`];
  }
  if (
    native &&
    (!text(native.recordedAt) || !text(native.host) || !native.tools || !Object.keys(native.tools).length)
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
  if (typeof profile !== "object" || profile === null) return ["ci profile: expected an object"];
  const value = profile as Partial<CiProfile>;
  const errors = headerErrors(value);
  if (!Array.isArray(value.profiles) || value.profiles.length !== REQUIRED_PLATFORMS.length) {
    return [...errors, "ci profile: exactly the three native platform profiles are required"];
  }
  const seen = new Set<string>();
  for (const platform of value.profiles) {
    const id = platform?.id;
    if (!REQUIRED_PLATFORMS.includes(id)) {
      errors.push(`ci profile: unknown platform ${String(id)}`);
      continue;
    }
    if (seen.has(id)) errors.push(`ci profile: duplicate platform ${id}`);
    seen.add(id);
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

function matrix(profile: CiProfile): string[] {
  const lines: string[] = ["        include:"];
  for (const platform of profile.profiles) {
    lines.push(`          - check: ${quote(platform.check)}`);
    lines.push(`            runsOn: ${JSON.stringify(platform.runsOn)}`);
    lines.push(`            platform: ${quote(platform.id)}`);
  }
  return lines;
}

function platformComment(platform: CiPlatform): string {
  const inventory = platform.image
    ? `image ${platform.image.digest} (${platform.image.provenance})`
    : `native ${platform.nativeInventory?.host} recorded ${platform.nativeInventory?.recordedAt}`;
  return `    # ${platform.id}: runner group ${platform.runnerGroup}; access ${platform.access}; ${inventory}`;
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
    "    timeout-minutes: 30",
    "    strategy:",
    "      fail-fast: false",
    "      matrix:",
    ...matrix(profile),
    "    runs-on: ${{ matrix.runsOn }}",
    "    steps:",
    `      - uses: actions/checkout@${profile.actions.checkout}`,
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
    ...matrix(profile),
    "    runs-on: ${{ matrix.runsOn }}",
    "    steps:",
    `      - uses: actions/checkout@${profile.actions.checkout}`,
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
