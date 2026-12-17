/**
 * The reviewed CI workflow template. `init` renders it only from a resolved
 * self-hosted profile: three native platforms, exact labels, a runner group,
 * an access boundary, an image or native-environment inventory, and the
 * lock's exact tool pins. A profile with only an owner name, a hosted label,
 * a missing platform or an unpinned action is refused before anything is
 * written. There is no hosted fallback, no new VM/image platform and no
 * `continue-on-error` failover.
 */

import {
  CARGO_MUTANTS_DEFAULT_VERSION,
  CARGO_MUTANTS_ENGINE_NAME,
  isSafeCargoMutantsPin,
} from "../gates/cargoMutantsEngine.ts";
import {
  buildPolyglotMutationDelegations,
  engineWorkflowSlug,
  isEngineDeclaration,
  type MutationEngineConfigEntry,
  type MutationEngineDeclaration,
  resolveEngineLeg,
  validateMutationEnginesConfig,
} from "../gates/mutationEngine.ts";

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

type CiCoveragePolicy = {
  minimum: {
    lines: number;
    statements: number;
    branches: number;
    functions: number;
  };
  target: 100;
};

type CiBroadMutationPolicy = {
  canonicalPlatform: "linux-x64";
  weeklyCron: string;
  nativeBoundaryChecks: boolean;
};

type CiJobLocalTool = {
  name: string;
  version: string;
  sha256: string;
  destDir: string;
};

export type CiProfile = {
  version: 1;
  repository: string;
  scheduleCron: string;
  actions: { checkout: string; uploadArtifact?: string };
  profiles: CiPlatform[];
  coverage?: CiCoveragePolicy;
  broadMutation?: CiBroadMutationPolicy;
  jobLocalTools?: CiJobLocalTool[];
  mutationEngines?: MutationEngineConfigEntry[];
};

export type RequiredCheck = { workflow: string; job: string; app: string };

export const MUTATION_DELEGATIONS_PATH = ".superman/ci/mutation-delegations.json";

/** The path the workflow is written to; the required checks name the same file. */
export const CI_WORKFLOW = ".github/workflows/superman.yml";

const REQUIRED_PLATFORMS: CiPlatform["id"][] = ["macos-arm64", "linux-x64", "linux-arm64"];
const PLATFORM_SPECS: Record<CiPlatform["id"], { os: CiPlatform["os"]; arch: CiPlatform["arch"] }> = {
  "macos-arm64": { os: "macos", arch: "arm64" },
  "linux-x64": { os: "linux", arch: "x64" },
  "linux-arm64": { os: "linux", arch: "arm64" },
};
const REQUIRED_TOOLS = ["archgate", "biome", "deno", "lefthook", "node", "pnpm", "trivy", "tsrs"];
const COVERAGE_METRICS = ["lines", "statements", "branches", "functions"] as const;
const HOSTED = /^(?:ubuntu|macos|windows)-(?:latest|\d)/iu;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const SHA = /^[a-f0-9]{40}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const DEFAULT_UPLOAD_ARTIFACT_SHA = "cf430e030ddbb5b0abf93d22962f4752f3646cd9";
const SAFE_TOOL_NAME = /^[a-z0-9][a-z0-9._-]*$/u;
const SAFE_TOOL_VERSION = /^[0-9A-Za-z._+-]+$/u;
const SAFE_DEST_SUBPATH = /^[A-Za-z0-9._/-]+$/u;
const EXPR_PREFIX = `${"$"}{{`;
const RUNNER_TEMP_PREFIX = `${EXPR_PREFIX} runner.temp }}/`;

function ghaExpr(expression: string): string {
  return `${EXPR_PREFIX} ${expression} }}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !/[\r\n]/u.test(value);
}

function isValidCron(value: unknown, weekly: boolean): boolean {
  if (!text(value)) return false;
  const parts = value.split(" ");
  if (parts.length !== 5) return false;
  const [minute, hour, dom, month, dow] = parts;
  if (!/^\d{1,2}$/u.test(minute) || !/^\d{1,2}$/u.test(hour)) return false;
  if (Number(minute) > 59 || Number(hour) > 23 || dom !== "*" || month !== "*") return false;
  return weekly ? /^[0-6]$/u.test(dow) : dow === "*";
}

function headerErrors(value: Partial<CiProfile>): string[] {
  const errors: string[] = [];
  if (value.version !== 1) errors.push("ci profile: version must be 1");
  if (!REPO.test(String(value.repository))) errors.push("ci profile: repository is required as owner/name");
  if (!isValidCron(value.scheduleCron, false)) {
    errors.push("ci profile: scheduleCron must be a five-field cron expression");
  }
  if (!text(value.actions?.checkout) || !SHA.test(value.actions.checkout)) {
    errors.push("ci profile: actions.checkout must be a full 40-character SHA");
  }
  if (
    value.actions?.uploadArtifact !== undefined &&
    (!text(value.actions.uploadArtifact) || !SHA.test(value.actions.uploadArtifact))
  ) {
    errors.push("ci profile: actions.uploadArtifact must be a full 40-character SHA");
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
  if (Object.hasOwn(tools, CARGO_MUTANTS_ENGINE_NAME)) {
    const rawPin = tools[CARGO_MUTANTS_ENGINE_NAME];
    if (!text(rawPin) || !isSafeCargoMutantsPin(rawPin)) {
      errors.push(`ci profile: ${id}: ${CARGO_MUTANTS_ENGINE_NAME} version must be a strict semver`);
    } else if (Object.hasOwn(lockTools, CARGO_MUTANTS_ENGINE_NAME) && lockTools[CARGO_MUTANTS_ENGINE_NAME] !== rawPin) {
      errors.push(
        `ci profile: ${id}: ${CARGO_MUTANTS_ENGINE_NAME} ${rawPin} is not the reviewed ${lockTools[CARGO_MUTANTS_ENGINE_NAME]}`,
      );
    }
  }
  return errors;
}

function platformSpecErrors(id: CiPlatform["id"], platform: CiPlatform): string[] {
  const errors: string[] = [];
  const expected = PLATFORM_SPECS[id];
  if (!text(platform.check)) errors.push(`ci profile: ${id}: check name is required`);
  if (platform.os !== "macos" && platform.os !== "linux") errors.push(`ci profile: ${id}: os is required`);
  else if (platform.os !== expected.os) {
    errors.push(`ci profile: ${id}: os ${platform.os} does not match ${expected.os}`);
  }
  if (platform.arch !== "arm64" && platform.arch !== "x64") errors.push(`ci profile: ${id}: arch is required`);
  else if (platform.arch !== expected.arch) {
    errors.push(`ci profile: ${id}: arch ${platform.arch} does not match ${expected.arch}`);
  }
  return errors;
}

function runsOnErrors(id: CiPlatform["id"], runsOn: unknown): string[] {
  if (!Array.isArray(runsOn) || runsOn.length === 0) return [`ci profile: ${id}: runsOn is required`];
  const errors: string[] = [];
  let selfHosted = false;
  for (const label of runsOn) {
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
  const errors = [...platformSpecErrors(id, platform), ...runsOnErrors(id, platform.runsOn)];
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

function coverageErrors(raw: unknown): string[] {
  if (!isRecord(raw)) return ["ci profile: coverage must be an object"];
  const errors: string[] = [];
  if (raw.target !== 100) errors.push("ci profile: coverage.target must be 100");
  if (!isRecord(raw.minimum)) return [...errors, "ci profile: coverage.minimum must be an object"];
  for (const metric of COVERAGE_METRICS) {
    const value = raw.minimum[metric];
    if (!Number.isFinite(value) || (value as number) < 90 || (value as number) > 100) {
      errors.push(`ci profile: coverage.minimum.${metric} must be a number between 90 and 100`);
    }
  }
  return errors;
}

function broadMutationErrors(raw: unknown): string[] {
  if (!isRecord(raw)) return ["ci profile: broadMutation must be an object"];
  const errors: string[] = [];
  if (raw.canonicalPlatform !== "linux-x64") {
    errors.push("ci profile: broadMutation.canonicalPlatform must be linux-x64");
  }
  if (!isValidCron(raw.weeklyCron, true)) {
    errors.push("ci profile: broadMutation.weeklyCron must be a valid weekly cron expression");
  }
  if (raw.nativeBoundaryChecks !== true) {
    errors.push("ci profile: broadMutation.nativeBoundaryChecks must be true");
  }
  return errors;
}

function isSafeJobLocalDest(value: unknown): boolean {
  if (!text(value) || !value.startsWith(RUNNER_TEMP_PREFIX)) return false;
  const sub = value.slice(RUNNER_TEMP_PREFIX.length);
  if (!SAFE_DEST_SUBPATH.test(sub) || sub.startsWith("/")) return false;
  return !sub.split("/").includes("..");
}

function jobLocalToolVersionError(
  name: string,
  version: unknown,
  lockTools: Record<string, string>,
): string | undefined {
  if (!text(version)) return `ci profile: jobLocalTools: ${name}: version is required`;
  if (!SAFE_TOOL_VERSION.test(version)) {
    return `ci profile: jobLocalTools: ${name}: version contains disallowed characters`;
  }
  if (!text(lockTools[name])) return `ci profile: jobLocalTools: ${name} has no reviewed pin in lock`;
  if (lockTools[name] !== version) {
    return `ci profile: jobLocalTools: ${name} ${version} is not the reviewed ${lockTools[name]}`;
  }
  return undefined;
}

function jobLocalToolEntryErrors(entry: unknown, seen: Set<string>, lockTools: Record<string, string>): string[] {
  if (!isRecord(entry)) return ["ci profile: jobLocalTools entry must be an object"];
  if (!text(entry.name)) return ["ci profile: jobLocalTools: tool name is required"];
  const name = entry.name;
  if (!SAFE_TOOL_NAME.test(name)) return [`ci profile: jobLocalTools: invalid tool name ${singleLine(name)}`];
  const errors: string[] = [];
  if (seen.has(name)) errors.push(`ci profile: duplicate jobLocalTools entry ${name}`);
  seen.add(name);
  const versionErr = jobLocalToolVersionError(name, entry.version, lockTools);
  if (versionErr) errors.push(versionErr);
  if (!text(entry.sha256) || !SHA256.test(entry.sha256)) {
    errors.push(`ci profile: jobLocalTools: ${name}: sha256 must be a 64-character lowercase hex digest`);
  }
  if (!isSafeJobLocalDest(entry.destDir)) {
    errors.push(`ci profile: jobLocalTools: ${name}: destDir must be a safe job-local path under runner.temp`);
  }
  return errors;
}

function jobLocalToolsErrors(raw: unknown, lockTools: Record<string, string>): string[] {
  if (!Array.isArray(raw)) return ["ci profile: jobLocalTools must be an array"];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) errors.push(...jobLocalToolEntryErrors(entry, seen, lockTools));
  return errors;
}

function mutationEnginesProfileErrors(raw: unknown): string[] {
  if (!Array.isArray(raw)) return ["ci profile: mutationEngines must be an array"];
  const errors: string[] = [];
  const entries: MutationEngineConfigEntry[] = [];
  for (const [index, item] of raw.entries()) {
    if (!isRecord(item) || !text(item.language)) {
      errors.push(`ci profile: mutationEngines[${index}]: language is required`);
      continue;
    }
    if (item.status !== undefined) {
      if (item.status !== "n/a") {
        errors.push(`ci profile: mutationEngines[${index}]: unsupported status ${String(item.status)}`);
        continue;
      }
      entries.push({
        language: item.language as MutationEngineConfigEntry["language"],
        status: "n/a",
        reason: String(item.reason ?? ""),
      });
      continue;
    }
    if (!text(item.tool) || !Array.isArray(item.scope) || !Array.isArray(item.options)) {
      errors.push(`ci profile: mutationEngines[${index}]: tool, scope and options are required`);
      continue;
    }
    if (!item.scope.every(text) || !item.options.every((opt) => typeof opt === "string")) {
      errors.push(`ci profile: mutationEngines[${index}]: scope and options must contain strings`);
      continue;
    }
    if (item.leg !== undefined && !["macos-arm64", "linux-x64", "linux-arm64", "all"].includes(item.leg as string)) {
      errors.push(`ci profile: mutationEngines[${index}]: invalid leg ${String(item.leg)}`);
      continue;
    }
    entries.push(item as MutationEngineDeclaration);
  }
  for (const err of validateMutationEnginesConfig(entries)) {
    errors.push(`ci profile: ${err.pointer}: ${err.message}`);
  }
  for (const entry of entries) {
    if (isEngineDeclaration(entry) && entry.tool !== "stryker" && resolveEngineLeg(entry) === "all") {
      errors.push(`ci profile: mutationEngines: ${entry.tool} must target a single platform leg`);
    }
  }
  return errors;
}

function optionalPolicyErrors(value: Partial<CiProfile>, lockTools: Record<string, string>): string[] {
  const errors: string[] = [];
  if (value.coverage !== undefined) errors.push(...coverageErrors(value.coverage));
  if (value.broadMutation !== undefined) errors.push(...broadMutationErrors(value.broadMutation));
  if (value.jobLocalTools !== undefined) errors.push(...jobLocalToolsErrors(value.jobLocalTools, lockTools));
  if (value.mutationEngines !== undefined) errors.push(...mutationEnginesProfileErrors(value.mutationEngines));
  if (Object.hasOwn(lockTools, CARGO_MUTANTS_ENGINE_NAME)) {
    const lockPin = lockTools[CARGO_MUTANTS_ENGINE_NAME];
    if (!text(lockPin) || !isSafeCargoMutantsPin(lockPin)) {
      errors.push(`ci profile: lock pin for ${CARGO_MUTANTS_ENGINE_NAME} must be a strict semver`);
    }
  }
  return errors;
}

function platformEntriesErrors(profiles: CiPlatform[], lockTools: Record<string, string>): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  const seenChecks = new Set<string>();
  for (const platform of profiles) {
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

function findCargoMutantsDeclaration(
  engines: readonly MutationEngineConfigEntry[] | undefined,
): MutationEngineDeclaration | undefined {
  return (engines ?? []).find(
    (item): item is MutationEngineDeclaration => isEngineDeclaration(item) && item.tool === CARGO_MUTANTS_ENGINE_NAME,
  );
}

function cargoMutantsConsistencyErrors(
  profiles: readonly CiPlatform[],
  mutationEngines: unknown,
  lockTools: Readonly<Record<string, string>>,
): string[] {
  if (Object.hasOwn(lockTools, CARGO_MUTANTS_ENGINE_NAME)) return [];
  const declared: { id: string; pin: string }[] = [];
  for (const platform of profiles) {
    const tools = platform?.tools;
    if (!isRecord(tools) || !Object.hasOwn(tools, CARGO_MUTANTS_ENGINE_NAME)) continue;
    const rawPin = tools[CARGO_MUTANTS_ENGINE_NAME];
    if (text(rawPin) && isSafeCargoMutantsPin(rawPin)) {
      declared.push({ id: platform.id, pin: rawPin });
    }
  }
  if (declared.length === 0) return [];
  const cargoEntry = Array.isArray(mutationEngines)
    ? findCargoMutantsDeclaration(mutationEngines as readonly MutationEngineConfigEntry[])
    : undefined;
  const expectedPin = cargoEntry
    ? (declared.find((item) => item.id === resolveEngineLeg(cargoEntry))?.pin ?? CARGO_MUTANTS_DEFAULT_VERSION)
    : (declared[0] as { id: string; pin: string }).pin;
  const errors: string[] = [];
  for (const item of declared) {
    if (item.pin !== expectedPin) {
      errors.push(`ci profile: ${item.id}: ${CARGO_MUTANTS_ENGINE_NAME} ${item.pin} conflicts with ${expectedPin}`);
    }
  }
  return errors;
}

/**
 * Every missing or unapproved fact, one line each. An empty array is the
 * only shape that may render a workflow.
 */
export function ciProfileErrors(profile: unknown, lockTools: Record<string, string>): string[] {
  if (!isRecord(profile)) return ["ci profile: expected an object"];
  const value = profile as Partial<CiProfile>;
  const errors = [...headerErrors(value), ...optionalPolicyErrors(value, lockTools)];
  if (!Array.isArray(value.profiles) || value.profiles.length !== REQUIRED_PLATFORMS.length) {
    return [...errors, "ci profile: exactly the three native platform profiles are required"];
  }
  return [
    ...errors,
    ...platformEntriesErrors(value.profiles, lockTools),
    ...cargoMutantsConsistencyErrors(value.profiles, value.mutationEngines, lockTools),
  ];
}

function quote(value: string): string {
  return JSON.stringify(value);
}

function singleLine(value: unknown): string {
  return String(value).replace(/[\r\n]+/gu, " ");
}

function matrixRows(platforms: readonly CiPlatform[], withRunnerGroup: boolean): string[] {
  const lines: string[] = ["        include:"];
  for (const platform of platforms) {
    lines.push(`          - check: ${quote(platform.check)}`);
    if (withRunnerGroup) lines.push(`            runnerGroup: ${quote(platform.runnerGroup)}`);
    lines.push(`            runsOn: ${JSON.stringify(platform.runsOn)}`);
    lines.push(`            platform: ${quote(platform.id)}`);
  }
  return lines;
}

function receiptArtifactName(leg: string): string {
  return `superman-receipt-${ghaExpr("github.run_id")}-${ghaExpr("github.run_attempt")}-${ghaExpr("github.sha")}-${leg}`;
}

function jobEnvLines(coverage: CiCoveragePolicy | undefined, nightlyUncached: boolean): string[] {
  const entries: string[] = [
    `      HEAD_REF: ${ghaExpr("github.head_ref || github.ref_name")}`,
    `      SUPERMAN_LEG: ${ghaExpr("matrix.platform")}`,
  ];
  if (coverage) {
    entries.push(
      `      SUPERMAN_COVERAGE_FLOOR_LINES: ${quote(String(coverage.minimum.lines))}`,
      `      SUPERMAN_COVERAGE_FLOOR_STATEMENTS: ${quote(String(coverage.minimum.statements))}`,
      `      SUPERMAN_COVERAGE_FLOOR_BRANCHES: ${quote(String(coverage.minimum.branches))}`,
      `      SUPERMAN_COVERAGE_FLOOR_FUNCTIONS: ${quote(String(coverage.minimum.functions))}`,
      `      SUPERMAN_COVERAGE_TARGET: ${quote(String(coverage.target))}`,
    );
  }
  if (nightlyUncached) entries.push('      SUPERMAN_NIGHTLY_UNCACHED: "true"');
  return ["    env:", ...entries];
}

function jobLocalToolSteps(tools: readonly CiJobLocalTool[] | undefined): string[] {
  if (!tools) return [];
  return tools.flatMap((tool) => [
    `      - name: ${quote(`Verify job-local tool ${singleLine(tool.name)}`)}`,
    "        env:",
    `          TOOL_NAME: ${quote(singleLine(tool.name))}`,
    `          TOOL_VERSION: ${quote(singleLine(tool.version))}`,
    `          TOOL_SHA256: ${quote(singleLine(tool.sha256))}`,
    `          TOOL_DEST: ${quote(singleLine(tool.destDir))}`,
    "        run: |",
    '          mkdir -p "$TOOL_DEST"',
    "          pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile",
    '          printf \'%s  %s/%s\\n\' "$TOOL_SHA256" "$TOOL_DEST" "$TOOL_NAME" | (command -v sha256sum >/dev/null 2>&1 && sha256sum -c - || shasum -a 256 -c -)',
  ]);
}

function uploadReceiptSteps(uploadArtifactSha: string, artifactName: string, receiptPath: string): string[] {
  return [
    `      - uses: actions/upload-artifact@${uploadArtifactSha}`,
    "        if: always()",
    "        with:",
    `          name: ${artifactName}`,
    `          path: ${receiptPath}`,
    "          include-hidden-files: true",
    "          if-no-files-found: warn",
  ];
}

type CargoMutantsWorkflowConfig = {
  leg: CiPlatform["id"];
  pin: string;
};

function resolveCargoMutantsWorkflow(
  profile: CiProfile,
  engines: readonly MutationEngineConfigEntry[] | undefined,
  lockTools?: Readonly<Record<string, string>>,
): CargoMutantsWorkflowConfig | undefined {
  const entry = findCargoMutantsDeclaration(engines);
  if (!entry) return undefined;
  const leg = resolveEngineLeg(entry);
  const platform = profile.profiles.find((item) => item.id === leg);
  if (!platform) return undefined;
  const rawPin =
    lockTools?.[CARGO_MUTANTS_ENGINE_NAME] ??
    platform.tools[CARGO_MUTANTS_ENGINE_NAME] ??
    CARGO_MUTANTS_DEFAULT_VERSION;
  if (!isSafeCargoMutantsPin(rawPin)) {
    throw new Error(`invalid ${CARGO_MUTANTS_ENGINE_NAME} pin: ${singleLine(rawPin)}`);
  }
  return { leg: platform.id, pin: rawPin };
}

function cargoMutantsInstallSteps(pin: string, matrixLeg?: CiPlatform["id"]): string[] {
  return [
    '      - name: "Install job-local cargo-mutants"',
    ...(matrixLeg ? [`        if: matrix.platform == '${matrixLeg}'`] : []),
    "        env:",
    `          CARGO_MUTANTS_ROOT: ${quote(`${RUNNER_TEMP_PREFIX}cargo-mutants`)}`,
    "        run: |",
    `          cargo install --locked --version ${pin} cargo-mutants --root "$CARGO_MUTANTS_ROOT"`,
    '          printf \'%s/bin\\n\' "$CARGO_MUTANTS_ROOT" >> "$GITHUB_PATH"',
  ];
}

function checkoutSteps(
  checkout: string,
  tools: readonly CiJobLocalTool[] | undefined,
  extraSteps: readonly string[] = [],
): string[] {
  return [
    "    steps:",
    `      - uses: actions/checkout@${checkout}`,
    "        with:",
    "          fetch-depth: 0",
    "          persist-credentials: false",
    ...jobLocalToolSteps(tools),
    ...extraSteps,
    "      - run: superman doctor",
  ];
}

function matrixRunsOnLines(withRunnerGroup: boolean): string[] {
  return withRunnerGroup
    ? ["    runs-on:", `      group: ${ghaExpr("matrix.runnerGroup")}`, `      labels: ${ghaExpr("matrix.runsOn")}`]
    : [`    runs-on: ${ghaExpr("matrix.runsOn")}`];
}

function broadMutationCanonicalJob(
  canonical: CiPlatform,
  scheduleIf: string,
  actions: { checkout: string; uploadArtifact: string },
  tools: readonly CiJobLocalTool[] | undefined,
  cargoMutants?: CargoMutantsWorkflowConfig,
): string[] {
  const canonicalRunsOn = text(canonical.runnerGroup)
    ? [
        "    runs-on:",
        `      group: ${quote(singleLine(canonical.runnerGroup))}`,
        `      labels: ${JSON.stringify(canonical.runsOn)}`,
      ]
    : [`    runs-on: ${JSON.stringify(canonical.runsOn)}`];
  const cargoSteps = cargoMutants?.leg === "linux-x64" ? cargoMutantsInstallSteps(cargoMutants.pin) : [];
  return [
    "  broad-mutation:",
    "    name: broad-mutation (linux-x64)",
    scheduleIf,
    "    timeout-minutes: 120",
    "    env:",
    `      HEAD_REF: ${ghaExpr("github.ref_name")}`,
    "      SUPERMAN_LEG: linux-x64",
    ...canonicalRunsOn,
    ...checkoutSteps(actions.checkout, tools, cargoSteps),
    "      - run: superman gate nightly --broad-audit --receipt .superman-ci/broad-mutation.json",
    "        env:",
    '          SUPERMAN_CANONICAL_PLATFORM: "linux-x64"',
    '          SUPERMAN_NATIVE_BOUNDARY_CHECKS: "true"',
    ...uploadReceiptSteps(
      actions.uploadArtifact,
      receiptArtifactName("broad-mutation-linux-x64"),
      ".superman-ci/broad-mutation.json",
    ),
  ];
}

function broadMutationBoundaryJob(
  delegated: readonly CiPlatform[],
  scheduleIf: string,
  withRunnerGroup: boolean,
  actions: {
    checkout: string;
    uploadArtifact: string;
    tools: readonly CiJobLocalTool[] | undefined;
    cargoMutants?: CargoMutantsWorkflowConfig;
  },
): string[] {
  const cargoSteps =
    actions.cargoMutants && actions.cargoMutants.leg !== "linux-x64"
      ? cargoMutantsInstallSteps(actions.cargoMutants.pin, actions.cargoMutants.leg)
      : [];
  return [
    "  broad-mutation-boundary:",
    `    name: broad-mutation-boundary (${ghaExpr("matrix.check")})`,
    "    needs: [broad-mutation]",
    scheduleIf,
    "    timeout-minutes: 60",
    "    env:",
    `      HEAD_REF: ${ghaExpr("github.head_ref || github.ref_name")}`,
    `      SUPERMAN_LEG: ${ghaExpr("matrix.platform")}`,
    "    strategy:",
    "      fail-fast: false",
    "      matrix:",
    ...matrixRows(delegated, withRunnerGroup),
    ...matrixRunsOnLines(withRunnerGroup),
    ...checkoutSteps(actions.checkout, actions.tools, cargoSteps),
    "      - run: superman gate nightly --receipt .superman-ci/broad-mutation-boundary.json",
    "        env:",
    '          SUPERMAN_CANONICAL_PLATFORM: "linux-x64"',
    `          SUPERMAN_CANONICAL_RUN_ID: ${ghaExpr("github.run_id")}`,
    `          SUPERMAN_CANONICAL_ATTEMPT: ${ghaExpr("github.run_attempt")}`,
    '          SUPERMAN_NATIVE_BOUNDARY_CHECKS: "true"',
    ...uploadReceiptSteps(
      actions.uploadArtifact,
      receiptArtifactName(`broad-mutation-boundary-${ghaExpr("matrix.platform")}`),
      ".superman-ci/broad-mutation-boundary.json",
    ),
  ];
}

function broadMutationJobs(
  profile: CiProfile,
  withRunnerGroup: boolean,
  actions: { checkout: string; uploadArtifact: string },
  cargoMutants?: CargoMutantsWorkflowConfig,
): string[] {
  const broad = profile.broadMutation;
  if (!broad) return [];
  const canonical = profile.profiles.find((platform) => platform.id === "linux-x64");
  if (!canonical) return [];
  const delegated = profile.profiles.filter((platform) => platform.id !== "linux-x64");
  const scheduleIf = `    if: github.event_name == 'schedule' && github.event.schedule == '${singleLine(broad.weeklyCron)}'`;
  return [
    ...broadMutationCanonicalJob(canonical, scheduleIf, actions, profile.jobLocalTools, cargoMutants),
    ...broadMutationBoundaryJob(delegated, scheduleIf, withRunnerGroup, {
      ...actions,
      tools: profile.jobLocalTools,
      cargoMutants,
    }),
  ];
}

function workflowHeader(profile: CiProfile): string[] {
  const schedule = [`    - cron: ${quote(profile.scheduleCron)}`];
  if (profile.broadMutation) schedule.push(`    - cron: ${quote(singleLine(profile.broadMutation.weeklyCron))}`);
  return [
    "name: superman",
    "on:",
    "  pull_request:",
    "  push:",
    "    branches: [main]",
    "  schedule:",
    ...schedule,
    "permissions:",
    "  contents: read",
    "env:",
    '  ARCHGATE_TELEMETRY: "0"',
    "jobs:",
  ];
}

function nonStrykerSlowJobEngines(
  profile: CiProfile,
  engines: readonly MutationEngineConfigEntry[] | undefined,
): { engine: MutationEngineDeclaration; platform: CiPlatform }[] {
  const byTool = new Map<string, MutationEngineDeclaration>();
  for (const entry of engines ?? []) {
    if (isEngineDeclaration(entry) && entry.tool !== "stryker") byTool.set(entry.tool, entry);
  }
  const jobs: { engine: MutationEngineDeclaration; platform: CiPlatform }[] = [];
  for (const tool of [...byTool.keys()].sort()) {
    const engine = byTool.get(tool) as MutationEngineDeclaration;
    const leg = resolveEngineLeg(engine);
    const platform = profile.profiles.find((entry) => entry.id === leg);
    if (platform) jobs.push({ engine, platform });
  }
  return jobs;
}

function singlePlatformRunsOn(platform: CiPlatform): string[] {
  return text(platform.runnerGroup)
    ? [
        "    runs-on:",
        `      group: ${quote(singleLine(platform.runnerGroup))}`,
        `      labels: ${JSON.stringify(platform.runsOn)}`,
      ]
    : [`    runs-on: ${JSON.stringify(platform.runsOn)}`];
}

function slowMutationEngineJobs(
  profile: CiProfile,
  engines: readonly MutationEngineConfigEntry[] | undefined,
  actions: { checkout: string; uploadArtifact: string },
  cargoMutants?: CargoMutantsWorkflowConfig,
): string[] {
  const lines: string[] = [];
  for (const { engine, platform } of nonStrykerSlowJobEngines(profile, engines)) {
    const slug = engineWorkflowSlug(engine.tool);
    const receiptPath = `.superman-ci/g6-slow-${slug}.json`;
    const cargoSteps =
      engine.tool === CARGO_MUTANTS_ENGINE_NAME && cargoMutants ? cargoMutantsInstallSteps(cargoMutants.pin) : [];
    lines.push(
      `  g6-slow-${slug}:`,
      `    name: g6-slow (${singleLine(engine.tool)})`,
      "    if: github.event_name == 'pull_request'",
      "    timeout-minutes: 60",
      "    env:",
      `      HEAD_REF: ${ghaExpr("github.head_ref || github.ref_name")}`,
      `      SUPERMAN_LEG: ${platform.id}`,
      `      SUPERMAN_MUTATION_ENGINE: ${quote(singleLine(engine.tool))}`,
      ...singlePlatformRunsOn(platform),
      ...checkoutSteps(actions.checkout, profile.jobLocalTools, cargoSteps),
      `      - run: superman gate ci --gate G6 --mutation-lane slow --mutation-engine ${singleLine(engine.tool)} --receipt ${receiptPath}`,
      ...uploadReceiptSteps(actions.uploadArtifact, receiptArtifactName(`g6-slow-${slug}-${platform.id}`), receiptPath),
    );
  }
  return lines;
}

export function mutationDelegationsTemplate(engines: readonly MutationEngineConfigEntry[]): string {
  return `${JSON.stringify({ version: 1, declarations: buildPolyglotMutationDelegations(engines) }, null, 2)}\n`;
}

/**
 * The checks the rendered workflow produces: the gates job is named by each
 * matrix entry's `check`, so the required checks are derived from the same
 * profile entries the matrix is, never written separately.
 */
export function requiredChecks(
  profile: CiProfile,
  mutationEngines?: readonly MutationEngineConfigEntry[],
): RequiredCheck[] {
  const effectiveEngines = mutationEngines ?? profile.mutationEngines;
  return [
    ...profile.profiles.map((platform) => ({ workflow: CI_WORKFLOW, job: platform.check, app: "github-actions" })),
    ...nonStrykerSlowJobEngines(profile, effectiveEngines).map(({ engine }) => ({
      workflow: CI_WORKFLOW,
      job: `g6-slow (${singleLine(engine.tool)})`,
      app: "github-actions",
    })),
  ];
}

/**
 * Render the reviewed workflow. The caller validates first; this function
 * only emits the accepted profile and the Superman entrypoints.
 */
export function ciTemplate(
  profile: CiProfile,
  mutationEngines?: readonly MutationEngineConfigEntry[],
  lockTools?: Readonly<Record<string, string>>,
): string {
  const effectiveEngines = mutationEngines ?? profile.mutationEngines;
  const cargoMutants = resolveCargoMutantsWorkflow(profile, effectiveEngines, lockTools);
  const matrixCargoSteps = cargoMutants ? cargoMutantsInstallSteps(cargoMutants.pin, cargoMutants.leg) : [];
  const withRunnerGroup = profile.profiles.every((platform) => text(platform.runnerGroup));
  const runsOn = matrixRunsOnLines(withRunnerGroup);
  const actions = {
    checkout: singleLine(profile.actions.checkout),
    uploadArtifact: singleLine(profile.actions.uploadArtifact ?? DEFAULT_UPLOAD_ARTIFACT_SHA),
  };
  const lines: string[] = [
    ...workflowHeader(profile),
    "  gates:",
    `    name: ${ghaExpr("matrix.check")}`,
    "    if: github.event_name != 'schedule'",
    "    timeout-minutes: 30",
    ...jobEnvLines(profile.coverage, false),
    "    strategy:",
    "      fail-fast: false",
    "      matrix:",
    ...matrixRows(profile.profiles, withRunnerGroup),
    ...runsOn,
    ...checkoutSteps(actions.checkout, profile.jobLocalTools, matrixCargoSteps),
    "      - run: superman gate ci --receipt .superman-ci/gates.json",
    ...uploadReceiptSteps(
      actions.uploadArtifact,
      receiptArtifactName(ghaExpr("matrix.platform")),
      ".superman-ci/gates.json",
    ),
    ...slowMutationEngineJobs(profile, effectiveEngines, actions, cargoMutants),
    "  nightly:",
    `    name: nightly (${ghaExpr("matrix.check")})`,
    "    if: github.event_name == 'schedule'",
    "    timeout-minutes: 120",
    ...jobEnvLines(profile.coverage, true),
    "    strategy:",
    "      fail-fast: false",
    "      matrix:",
    ...matrixRows(profile.profiles, withRunnerGroup),
    ...runsOn,
    ...checkoutSteps(actions.checkout, profile.jobLocalTools, matrixCargoSteps),
    "      - run: superman gate nightly --receipt .superman-ci/nightly.json",
    ...uploadReceiptSteps(
      actions.uploadArtifact,
      receiptArtifactName(`nightly-${ghaExpr("matrix.platform")}`),
      ".superman-ci/nightly.json",
    ),
    ...broadMutationJobs(profile, withRunnerGroup, actions, cargoMutants),
  ];
  return `${lines.join("\n")}\n`;
}
