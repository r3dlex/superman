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

import { WAZA_LIVE_WORKFLOW } from "../policy/waza.ts";

export { WAZA_LIVE_WORKFLOW };

type CiRunnerSpec = {
  os: "macos" | "linux";
  arch: "arm64" | "x64";
  runsOn: string[];
  runnerGroup: string;
  access: string;
  image?: { digest: string; provenance: string };
  nativeInventory?: { recordedAt: string; host: string; tools: Record<string, string> };
  tools: Record<string, string>;
};

type CiPlatform = CiRunnerSpec & {
  id: "macos-arm64" | "linux-x64" | "linux-arm64";
  check: string;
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

type CiOperatorSeparation = {
  credentialSeparationVerified: true;
  protectedWriterStorageVerified: true;
  persistentHostLimitsRecorded: true;
};

type CiRestrictedRunner = CiRunnerSpec & {
  runtimeForm: "source" | "compiled";
  operatorSeparation: CiOperatorSeparation;
};

type CiCacheWriterProfile = CiRestrictedRunner & {
  environment: "superman-cache-write";
  downloadArtifact?: string;
};

type CiWikiLintProfile = CiRestrictedRunner & {
  environment: string;
  scheduleCron: string;
};

export type CiWazaLiveProfile = CiRestrictedRunner & {
  environment: string;
  workflowDispatch?: boolean;
  scheduleCron?: string;
  actions: { checkout: string; uploadArtifact?: string };
  evalSuites: string[];
  credentialSecrets: string[];
};

export type CiProfile = {
  version: 1;
  repository: string;
  scheduleCron: string;
  actions: { checkout: string; uploadArtifact?: string; downloadArtifact?: string };
  profiles: CiPlatform[];
  coverage?: CiCoveragePolicy;
  broadMutation?: CiBroadMutationPolicy;
  jobLocalTools?: CiJobLocalTool[];
  mutationEngines?: MutationEngineConfigEntry[];
  cacheWriter?: CiCacheWriterProfile;
  wikiLint?: CiWikiLintProfile;
  wazaLive?: CiWazaLiveProfile;
};

export type RequiredCheck = { workflow: string; job: string; app: string };

export const MUTATION_DELEGATIONS_PATH = ".superman/ci/mutation-delegations.json";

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
const CACHE_WRITER_ENV = "superman-cache-write";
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

function plainSingleLine(value: unknown): value is string {
  return text(value) && !value.includes(EXPR_PREFIX) && !value.includes("}}");
}

function isSafeEnvName(value: string): boolean {
  return /^[a-z0-9][a-z0-9._-]*$/u.test(value);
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
  if (
    value.actions?.downloadArtifact !== undefined &&
    (!text(value.actions.downloadArtifact) || !SHA.test(value.actions.downloadArtifact))
  ) {
    errors.push("ci profile: actions.downloadArtifact must be a full 40-character SHA");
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
  if (!plainSingleLine(platform.check)) errors.push(`ci profile: ${id}: check name is required`);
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

function runsOnErrors(id: string, runsOn: unknown): string[] {
  if (!Array.isArray(runsOn) || runsOn.length === 0) return [`ci profile: ${id}: runsOn is required`];
  const errors: string[] = [];
  let selfHosted = false;
  for (const label of runsOn) {
    if (!text(label)) {
      errors.push(`ci profile: ${id}: runsOn labels must be non-empty single-line strings`);
      continue;
    }
    if (!plainSingleLine(label)) {
      errors.push(`ci profile: ${id}: runsOn labels must not contain expressions`);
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
  if (!plainSingleLine(platform.runnerGroup)) errors.push(`ci profile: ${id}: runnerGroup is required`);
  if (!plainSingleLine(platform.access)) errors.push(`ci profile: ${id}: access is required`);
  return errors;
}

function inventoryErrors(id: string, platform: Pick<CiPlatform, "image" | "nativeInventory">): string[] {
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

function jobLocalToolShapeErrors(
  entry: unknown,
  seen: Set<string>,
): { name?: string; version?: string; errors: string[] } {
  if (!isRecord(entry)) return { errors: ["ci profile: jobLocalTools entry must be an object"] };
  if (!text(entry.name)) return { errors: ["ci profile: jobLocalTools: tool name is required"] };
  const name = entry.name;
  if (!SAFE_TOOL_NAME.test(name))
    return { errors: [`ci profile: jobLocalTools: invalid tool name ${singleLine(name)}`] };
  const errors: string[] = [];
  if (seen.has(name)) errors.push(`ci profile: duplicate jobLocalTools entry ${name}`);
  seen.add(name);
  let validVersion: string | undefined;
  if (!text(entry.version)) errors.push(`ci profile: jobLocalTools: ${name}: version is required`);
  else if (!SAFE_TOOL_VERSION.test(entry.version)) {
    errors.push(`ci profile: jobLocalTools: ${name}: version contains disallowed characters`);
  } else validVersion = entry.version;
  if (!text(entry.sha256) || !SHA256.test(entry.sha256)) {
    errors.push(`ci profile: jobLocalTools: ${name}: sha256 must be a 64-character lowercase hex digest`);
  }
  if (!isSafeJobLocalDest(entry.destDir)) {
    errors.push(`ci profile: jobLocalTools: ${name}: destDir must be a safe job-local path under runner.temp`);
  }
  return { name, version: validVersion, errors };
}

function jobLocalToolPinError(name: string, version: string, lockTools: Record<string, string>): string | undefined {
  if (!text(lockTools[name])) return `ci profile: jobLocalTools: ${name} has no reviewed pin in lock`;
  if (lockTools[name] !== version) {
    return `ci profile: jobLocalTools: ${name} ${version} is not the reviewed ${lockTools[name]}`;
  }
  return undefined;
}

function jobLocalToolEntryErrors(entry: unknown, seen: Set<string>, lockTools: Record<string, string>): string[] {
  const { name, version, errors } = jobLocalToolShapeErrors(entry, seen);
  if (name && version) {
    const pinErr = jobLocalToolPinError(name, version, lockTools);
    if (pinErr) errors.push(pinErr);
  }
  return errors;
}

function jobLocalToolsShapeErrors(raw: unknown): string[] {
  if (!Array.isArray(raw)) return ["ci profile: jobLocalTools must be an array"];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) errors.push(...jobLocalToolShapeErrors(entry, seen).errors);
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

function operatorSeparationErrors(label: string, raw: unknown): string[] {
  if (!isRecord(raw)) return [`ci profile: ${label}: operatorSeparation evidence is required`];
  const errors: string[] = [];
  if (raw.credentialSeparationVerified !== true) {
    errors.push(`ci profile: ${label}: operatorSeparation.credentialSeparationVerified must be true`);
  }
  if (raw.protectedWriterStorageVerified !== true) {
    errors.push(`ci profile: ${label}: operatorSeparation.protectedWriterStorageVerified must be true`);
  }
  if (raw.persistentHostLimitsRecorded !== true) {
    errors.push(`ci profile: ${label}: operatorSeparation.persistentHostLimitsRecorded must be true`);
  }
  return errors;
}

function isDefaultRunnerGroup(group: string): boolean {
  const normalized = group.trim().toLowerCase();
  return normalized === "default" || normalized.endsWith("/default");
}

function restrictedRunnerErrors(label: string, raw: unknown, lockTools: Record<string, string>): string[] {
  if (!isRecord(raw)) return [`ci profile: ${label} must be an object`];
  const errors: string[] = [];
  if (raw.os !== "macos" && raw.os !== "linux") errors.push(`ci profile: ${label}: os is required`);
  if (raw.arch !== "arm64" && raw.arch !== "x64") errors.push(`ci profile: ${label}: arch is required`);
  if (raw.os === "macos" && raw.arch === "x64") errors.push(`ci profile: ${label}: macos runner must use arm64`);
  errors.push(...runsOnErrors(label, raw.runsOn));
  if (!plainSingleLine(raw.runnerGroup)) errors.push(`ci profile: ${label}: runnerGroup is required`);
  else if (isDefaultRunnerGroup(raw.runnerGroup)) {
    errors.push(`ci profile: ${label}: default runnerGroup does not prove restricted access`);
  }
  if (!plainSingleLine(raw.access)) errors.push(`ci profile: ${label}: access is required`);
  errors.push(...inventoryErrors(label, raw as Pick<CiPlatform, "image" | "nativeInventory">));
  if (!isRecord(raw.tools) || !plainSingleLine(raw.tools.deno) || !SAFE_TOOL_VERSION.test(raw.tools.deno)) {
    errors.push(`ci profile: ${label}: exact deno pin is required`);
  } else if (lockTools.deno !== raw.tools.deno) {
    errors.push(`ci profile: ${label}: deno ${raw.tools.deno} is not the reviewed ${lockTools.deno ?? "pin"}`);
  }
  if (raw.runtimeForm !== "source" && raw.runtimeForm !== "compiled") {
    errors.push(`ci profile: ${label}: runtimeForm must be source or compiled`);
  }
  errors.push(...operatorSeparationErrors(label, raw.operatorSeparation));
  return errors;
}

function normalizedGroup(runnerGroup: unknown): string | undefined {
  return plainSingleLine(runnerGroup) ? runnerGroup.trim().toLowerCase() : undefined;
}

function normalizedLabelsKey(runsOn: unknown): string | undefined {
  if (!Array.isArray(runsOn) || !runsOn.every(plainSingleLine)) return undefined;
  return [...new Set(runsOn.map((label) => label.trim().toLowerCase()))].sort().join(",");
}

type NormalizedRoute = { group?: string; labels?: string };

function readNormalizedRoute(raw: unknown): NormalizedRoute {
  if (!isRecord(raw)) return {};
  return { group: normalizedGroup(raw.runnerGroup), labels: normalizedLabelsKey(raw.runsOn) };
}

function overlapsRouteSet(
  route: NormalizedRoute,
  groups: ReadonlySet<string | undefined>,
  labels: ReadonlySet<string | undefined>,
): boolean {
  return Boolean((route.group && groups.has(route.group)) || (route.labels && labels.has(route.labels)));
}

function routesConflict(a: NormalizedRoute, b: NormalizedRoute): boolean {
  return Boolean((a.group && a.group === b.group) || (a.labels && a.labels === b.labels));
}

function restrictedRouteSeparationErrors(value: Partial<CiProfile>): string[] {
  const errors: string[] = [];
  const projectGroups = new Set<string | undefined>();
  const projectLabels = new Set<string | undefined>();
  for (const platform of Array.isArray(value.profiles) ? value.profiles : []) {
    const route = readNormalizedRoute(platform);
    projectGroups.add(route.group);
    projectLabels.add(route.labels);
  }
  const writer = readNormalizedRoute(value.cacheWriter);
  const wiki = readNormalizedRoute(value.wikiLint);
  const waza = readNormalizedRoute(value.wazaLive);
  if (overlapsRouteSet(writer, projectGroups, projectLabels)) {
    errors.push("ci profile: cacheWriter: route must be isolated from untrusted project execution profiles");
  }
  if (overlapsRouteSet(wiki, projectGroups, projectLabels)) {
    errors.push("ci profile: wikiLint: route must be isolated from untrusted project execution profiles");
  }
  if (overlapsRouteSet(waza, projectGroups, projectLabels)) {
    errors.push("ci profile: wazaLive: route must be isolated from untrusted project execution profiles");
  }
  if (routesConflict(writer, wiki)) {
    errors.push("ci profile: wikiLint: route must be isolated from cacheWriter");
  }
  if (routesConflict(writer, waza)) {
    errors.push("ci profile: wazaLive: route must be isolated from cacheWriter");
  }
  if (routesConflict(wiki, waza)) {
    errors.push("ci profile: wazaLive: route must be isolated from wikiLint");
  }
  const wikiEnv = isRecord(value.wikiLint) && text(value.wikiLint.environment) ? value.wikiLint.environment : undefined;
  const wazaEnv = isRecord(value.wazaLive) && text(value.wazaLive.environment) ? value.wazaLive.environment : undefined;
  if (wikiEnv !== undefined && wikiEnv === wazaEnv) {
    errors.push("ci profile: wazaLive: environment must be isolated from wikiLint");
  }
  return errors;
}

function cacheWriterErrors(raw: unknown, actionsDownloadSha: unknown, lockTools: Record<string, string>): string[] {
  const errors = restrictedRunnerErrors("cacheWriter", raw, lockTools);
  if (!isRecord(raw)) return errors;
  if (raw.environment !== CACHE_WRITER_ENV) {
    errors.push(`ci profile: cacheWriter: environment must be ${CACHE_WRITER_ENV}`);
  }
  const effectiveSha = raw.downloadArtifact ?? actionsDownloadSha;
  if (!text(effectiveSha) || !SHA.test(effectiveSha)) {
    errors.push("ci profile: cacheWriter: downloadArtifact must be a full 40-character SHA");
  }
  return errors;
}

function wikiLintErrors(raw: unknown, lockTools: Record<string, string>): string[] {
  const errors = restrictedRunnerErrors("wikiLint", raw, lockTools);
  if (!isRecord(raw)) return errors;
  if (!text(raw.environment) || !isSafeEnvName(raw.environment) || raw.environment === CACHE_WRITER_ENV) {
    errors.push("ci profile: wikiLint: environment must be a dedicated non-cache-writer environment name");
  }
  if (!isValidCron(raw.scheduleCron, false) && !isValidCron(raw.scheduleCron, true)) {
    errors.push("ci profile: wikiLint: scheduleCron must be a valid daily or weekly cron expression");
  }
  return errors;
}

const FORBIDDEN_WAZA_CREDENTIAL_SECRETS = new Set(["GITHUB_TOKEN", "GH_TOKEN", "NPM_TOKEN", "NODE_AUTH_TOKEN"]);

function isSafeEvalSuitePath(value: string): boolean {
  if (value.startsWith("-") || (!value.endsWith(".yaml") && !value.endsWith(".yml"))) return false;
  return value.split("/").every((segment) => segment !== "." && segment !== ".." && /^[A-Za-z0-9._-]+$/u.test(segment));
}

function wazaLiveTriggerAndAuthorityErrors(raw: Record<string, unknown>): string[] {
  const errors: string[] = [];
  if (raw.pullRequest || raw.pull_request || raw.pullRequestTarget || raw.pull_request_target) {
    errors.push("ci profile: wazaLive: pull_request triggers are forbidden on live waza workflow");
  }
  if (raw.push) {
    errors.push("ci profile: wazaLive: push triggers are forbidden on live waza workflow");
  }
  if (raw.mergeBlocking || raw.requiredCheck) {
    errors.push("ci profile: wazaLive: merge-blocking authority is forbidden on live waza workflow");
  }
  if (raw.workflowDispatch !== undefined && typeof raw.workflowDispatch !== "boolean") {
    errors.push("ci profile: wazaLive: workflowDispatch must be a boolean");
  }
  if (raw.scheduleCron !== undefined && !isValidCron(raw.scheduleCron, false) && !isValidCron(raw.scheduleCron, true)) {
    errors.push("ci profile: wazaLive: scheduleCron must be a valid daily or weekly cron expression");
  }
  if (raw.workflowDispatch !== true && raw.scheduleCron === undefined) {
    errors.push("ci profile: wazaLive: at least one of manual workflowDispatch or scheduleCron is required");
  }
  return errors;
}

function wazaLiveSuitesErrors(rawSuites: unknown): string[] {
  if (!Array.isArray(rawSuites) || rawSuites.length === 0) {
    return ["ci profile: wazaLive: evalSuites must be a non-empty array of suite paths"];
  }
  const errors: string[] = [];
  const seenSuites = new Set<string>();
  for (const item of rawSuites) {
    if (!plainSingleLine(item) || !isSafeEvalSuitePath(item)) {
      errors.push(`ci profile: wazaLive: invalid evalSuites path ${singleLine(item)}`);
    } else if (seenSuites.has(item)) {
      errors.push(`ci profile: wazaLive: duplicate evalSuites path ${item}`);
    } else {
      seenSuites.add(item);
    }
  }
  return errors;
}

function isAllowedWazaCredentialSecret(secret: unknown): secret is string {
  return (
    plainSingleLine(secret) &&
    /^[A-Z][A-Z0-9_]*$/u.test(secret) &&
    !FORBIDDEN_WAZA_CREDENTIAL_SECRETS.has(secret) &&
    !secret.startsWith("SUPERMAN_")
  );
}

function wazaLiveSecretsErrors(rawSecrets: unknown): string[] {
  if (!Array.isArray(rawSecrets) || rawSecrets.length === 0) {
    return ["ci profile: wazaLive: credentialSecrets must be a non-empty array of secret names"];
  }
  const errors: string[] = [];
  const seenSecrets = new Set<string>();
  for (const secret of rawSecrets) {
    if (!isAllowedWazaCredentialSecret(secret)) {
      errors.push(`ci profile: wazaLive: disallowed credentialSecrets entry ${singleLine(secret)}`);
    } else if (seenSecrets.has(secret)) {
      errors.push(`ci profile: wazaLive: duplicate credentialSecrets entry ${secret}`);
    } else {
      seenSecrets.add(secret);
    }
  }
  return errors;
}

function wazaLivePinErrors(raw: Record<string, unknown>): string[] {
  const tools = isRecord(raw.tools) ? raw.tools : undefined;
  const wazaPin = tools?.waza;
  if (!plainSingleLine(wazaPin) || !SAFE_TOOL_VERSION.test(wazaPin)) {
    return ["ci profile: wazaLive: exact waza pin is required"];
  }
  const invTools =
    isRecord(raw.nativeInventory) && isRecord(raw.nativeInventory.tools) ? raw.nativeInventory.tools : undefined;
  if (invTools && text(invTools.waza) && invTools.waza !== wazaPin) {
    return [`ci profile: wazaLive: waza ${wazaPin} disagrees with nativeInventory ${invTools.waza}`];
  }
  return [];
}

function wazaLiveActionsErrors(rawActions: unknown, requireActions: boolean): string[] {
  if (!requireActions && rawActions === undefined) return [];
  const actions = isRecord(rawActions) ? rawActions : undefined;
  const errors: string[] = [];
  if (!actions || !text(actions.checkout) || !SHA.test(actions.checkout)) {
    errors.push("ci profile: wazaLive: actions.checkout must be a full 40-character SHA");
  }
  if (actions?.uploadArtifact !== undefined && (!text(actions.uploadArtifact) || !SHA.test(actions.uploadArtifact))) {
    errors.push("ci profile: wazaLive: actions.uploadArtifact must be a full 40-character SHA");
  }
  return errors;
}

function wazaLiveShapeOnlyErrors(raw: Record<string, unknown>, requireActions: boolean): string[] {
  const errors: string[] = [];
  if (!text(raw.environment) || !isSafeEnvName(raw.environment) || raw.environment === CACHE_WRITER_ENV) {
    errors.push("ci profile: wazaLive: environment must be a dedicated protected environment name");
  }
  errors.push(
    ...wazaLivePinErrors(raw),
    ...wazaLiveActionsErrors(raw.actions, requireActions),
    ...wazaLiveTriggerAndAuthorityErrors(raw),
    ...wazaLiveSuitesErrors(raw.evalSuites),
    ...wazaLiveSecretsErrors(raw.credentialSecrets),
  );
  return errors;
}

export function wazaLiveProfileErrors(
  raw: unknown,
  lockTools: Record<string, string>,
  requireActions = true,
): string[] {
  const errors = restrictedRunnerErrors("wazaLive", raw, lockTools);
  if (!isRecord(raw)) return errors;
  errors.push(...wazaLiveShapeOnlyErrors(raw, requireActions));
  const wazaPin = isRecord(raw.tools) ? raw.tools.waza : undefined;
  if (plainSingleLine(wazaPin) && SAFE_TOOL_VERSION.test(wazaPin) && lockTools.waza !== wazaPin) {
    errors.push(`ci profile: wazaLive: waza ${wazaPin} is not the reviewed ${lockTools.waza ?? "pin"}`);
  }
  return errors;
}

function optionalPolicyErrors(value: Partial<CiProfile>, lockTools: Record<string, string>): string[] {
  const errors: string[] = [];
  if (value.coverage !== undefined) errors.push(...coverageErrors(value.coverage));
  if (value.broadMutation !== undefined) errors.push(...broadMutationErrors(value.broadMutation));
  if (value.jobLocalTools !== undefined) errors.push(...jobLocalToolsErrors(value.jobLocalTools, lockTools));
  if (value.mutationEngines !== undefined) errors.push(...mutationEnginesProfileErrors(value.mutationEngines));
  if (value.cacheWriter !== undefined) {
    errors.push(...cacheWriterErrors(value.cacheWriter, value.actions?.downloadArtifact, lockTools));
  }
  if (value.wikiLint !== undefined) errors.push(...wikiLintErrors(value.wikiLint, lockTools));
  if (value.wazaLive !== undefined) errors.push(...wazaLiveProfileErrors(value.wazaLive, lockTools, false));
  errors.push(...restrictedRouteSeparationErrors(value));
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

function findCargoMutantsDeclaration(engines: readonly unknown[] | undefined): MutationEngineDeclaration | undefined {
  return (engines ?? []).find(
    (item): item is MutationEngineDeclaration =>
      isRecord(item) &&
      isEngineDeclaration(item as MutationEngineConfigEntry) &&
      item.tool === CARGO_MUTANTS_ENGINE_NAME,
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
  const cargoEntry = Array.isArray(mutationEngines) ? findCargoMutantsDeclaration(mutationEngines) : undefined;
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
    "      - run: exec superman doctor",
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
    "      - run: exec superman gate nightly --broad-audit --receipt .superman-ci/broad-mutation.json",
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
    "      - run: exec superman gate nightly --receipt .superman-ci/broad-mutation-boundary.json",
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
  if (!isValidCron(broad.weeklyCron, true)) {
    throw new Error(`invalid broadMutation weeklyCron: ${singleLine(broad.weeklyCron)}`);
  }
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
  const crons = [profile.scheduleCron];
  if (profile.broadMutation) crons.push(singleLine(profile.broadMutation.weeklyCron));
  if (profile.wikiLint) crons.push(singleLine(profile.wikiLint.scheduleCron));
  const schedule = [...new Set(crons)].map((cron) => `    - cron: ${quote(cron)}`);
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

function singlePlatformRunsOn(platform: Pick<CiPlatform, "runnerGroup" | "runsOn">): string[] {
  return text(platform.runnerGroup)
    ? [
        "    runs-on:",
        `      group: ${quote(singleLine(platform.runnerGroup))}`,
        `      labels: ${JSON.stringify(platform.runsOn)}`,
      ]
    : [`    runs-on: ${JSON.stringify(platform.runsOn)}`];
}

const SAME_REPO_PR_GUARD = "github.event.pull_request.head.repo.full_name == github.repository";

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
      `    if: github.event_name == 'pull_request' && ${SAME_REPO_PR_GUARD}`,
      "    timeout-minutes: 60",
      "    env:",
      `      HEAD_REF: ${ghaExpr("github.head_ref || github.ref_name")}`,
      `      SUPERMAN_LEG: ${platform.id}`,
      `      SUPERMAN_MUTATION_ENGINE: ${quote(singleLine(engine.tool))}`,
      ...singlePlatformRunsOn(platform),
      ...checkoutSteps(actions.checkout, profile.jobLocalTools, cargoSteps),
      `      - run: exec superman gate ci --gate G6 --mutation-lane slow --mutation-engine ${singleLine(engine.tool)} --receipt ${receiptPath}`,
      ...uploadReceiptSteps(actions.uploadArtifact, receiptArtifactName(`g6-slow-${slug}-${platform.id}`), receiptPath),
    );
  }
  return lines;
}

export function mutationDelegationsTemplate(engines: readonly MutationEngineConfigEntry[]): string {
  return `${JSON.stringify({ version: 1, declarations: buildPolyglotMutationDelegations(engines) }, null, 2)}\n`;
}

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

function assertRenderablePlatforms(profile: CiProfile): void {
  const requireRunnerGroup = Boolean(profile.cacheWriter || profile.wikiLint || profile.wazaLive);
  for (const platform of profile.profiles) {
    if (!REQUIRED_PLATFORMS.includes(platform.id)) {
      throw new Error(`unknown platform id: ${singleLine(platform.id)}`);
    }
    if (!plainSingleLine(platform.check)) {
      throw new Error(`invalid check name for ${singleLine(platform.id)}`);
    }
    const runErrs = runsOnErrors(platform.id, platform.runsOn);
    if (runErrs.length > 0) throw new Error(runErrs[0]);
    if ((requireRunnerGroup || platform.runnerGroup !== undefined) && !plainSingleLine(platform.runnerGroup)) {
      throw new Error(`invalid runnerGroup for ${singleLine(platform.id)}`);
    }
  }
}

function assertRenderableActions(actions: CiProfile["actions"]): void {
  if (!text(actions.checkout) || !SHA.test(actions.checkout)) {
    throw new Error("actions.checkout must be a full 40-character SHA");
  }
  if (actions.uploadArtifact !== undefined && (!text(actions.uploadArtifact) || !SHA.test(actions.uploadArtifact))) {
    throw new Error("actions.uploadArtifact must be a full 40-character SHA");
  }
}

function assertRenderableTemplateInputs(
  profile: CiProfile,
  effectiveEngines: readonly MutationEngineConfigEntry[] | undefined,
): void {
  if (!isValidCron(profile.scheduleCron, false)) {
    throw new Error(`invalid scheduleCron: ${singleLine(profile.scheduleCron)}`);
  }
  assertRenderableActions(profile.actions);
  assertRenderablePlatforms(profile);
  const optionalErrs = [
    ...(profile.coverage !== undefined ? coverageErrors(profile.coverage) : []),
    ...(profile.jobLocalTools !== undefined ? jobLocalToolsShapeErrors(profile.jobLocalTools) : []),
    ...restrictedRouteSeparationErrors(profile),
  ];
  if (optionalErrs.length > 0) throw new Error(optionalErrs[0]);
  for (const entry of effectiveEngines ?? []) {
    if (isEngineDeclaration(entry) && !SAFE_TOOL_NAME.test(entry.tool)) {
      throw new Error(`invalid mutation engine tool name: ${singleLine(entry.tool)}`);
    }
  }
}

function assertRenderableRestrictedRunner(label: string, runner: unknown): asserts runner is CiRestrictedRunner {
  if (!isRecord(runner)) throw new Error(`${label} must be an object`);
  if (runner.os !== "macos" && runner.os !== "linux") throw new Error(`${label} requires os macos or linux`);
  if (runner.arch !== "arm64" && runner.arch !== "x64") throw new Error(`${label} requires arch arm64 or x64`);
  if (runner.os === "macos" && runner.arch === "x64") throw new Error(`${label} macos runner must use arm64`);
  const errs = [
    ...runsOnErrors(label, runner.runsOn),
    ...inventoryErrors(label, runner as Pick<CiPlatform, "image" | "nativeInventory">),
    ...operatorSeparationErrors(label, runner.operatorSeparation),
  ];
  if (errs.length > 0) throw new Error(errs[0]);
  if (!plainSingleLine(runner.runnerGroup)) throw new Error(`${label} requires a safe single-line runnerGroup`);
  if (isDefaultRunnerGroup(runner.runnerGroup)) {
    throw new Error(`${label} default runnerGroup does not prove restricted access`);
  }
  if (!plainSingleLine(runner.access)) throw new Error(`${label} requires a safe single-line access policy`);
  if (runner.runtimeForm !== "source" && runner.runtimeForm !== "compiled") {
    throw new Error(`invalid ${label} runtimeForm: ${singleLine(runner.runtimeForm)}`);
  }
  if (!isRecord(runner.tools) || !plainSingleLine(runner.tools.deno) || !SAFE_TOOL_VERSION.test(runner.tools.deno)) {
    throw new Error(
      `invalid ${label} deno pin: ${singleLine(isRecord(runner.tools) ? runner.tools.deno : runner.tools)}`,
    );
  }
}

function writerPayloadArtifactName(leg: string): string {
  return `superman-writer-payload-${ghaExpr("github.run_id")}-${ghaExpr("github.run_attempt")}-${ghaExpr("github.sha")}-${leg}`;
}

function uploadWriterPayloadSteps(uploadArtifactSha: string, leg: string, condition: string): string[] {
  return [
    `      - uses: actions/upload-artifact@${uploadArtifactSha}`,
    `        if: ${condition}`,
    "        with:",
    `          name: ${writerPayloadArtifactName(leg)}`,
    "          path: .superman-ci/writer-payload.json",
    "          include-hidden-files: true",
    "          if-no-files-found: ignore",
  ];
}

function cacheWriterJob(profile: CiProfile, actions: { downloadArtifact?: string; uploadArtifact: string }): string[] {
  const writer = profile.cacheWriter;
  if (!writer) return [];
  assertRenderableRestrictedRunner("cacheWriter", writer);
  if (writer.environment !== CACHE_WRITER_ENV) {
    throw new Error(`invalid cacheWriter environment: ${singleLine(writer.environment)}`);
  }
  const downloadSha = writer.downloadArtifact ?? actions.downloadArtifact;
  if (!text(downloadSha) || !SHA.test(downloadSha)) {
    throw new Error("cacheWriter requires a reviewed 40-character downloadArtifact SHA");
  }
  const runScope = `${ghaExpr("github.run_id")}-${ghaExpr("github.run_attempt")}`;
  const artifactsDir = `.superman-ci/artifacts-${runScope}`;
  const writerReceipt = `.superman-ci/cache-writer-${runScope}.json`;
  return [
    "  cache-writer:",
    "    name: cache-writer",
    "    needs: [gates, nightly]",
    "    if: always() && !cancelled() && ((github.event_name == 'push' && github.ref == 'refs/heads/main' && needs.gates.result == 'success') || (github.event_name == 'schedule' && github.ref == 'refs/heads/main' && (needs.nightly.result == 'success' || needs.nightly.result == 'failure')))",
    `    environment: ${quote(CACHE_WRITER_ENV)}`,
    "    permissions: {}",
    "    timeout-minutes: 20",
    "    env:",
    '      SUPERMAN_JOB_ROLE: "cache-writer"',
    '      SUPERMAN_EXECUTION_CLASS: "data-only-writer"',
    `      SUPERMAN_WRITER_ENVIRONMENT: ${quote(CACHE_WRITER_ENV)}`,
    '      SUPERMAN_PROJECT_HOOKS_DISABLED: "1"',
    '      SUPERMAN_SOURCE_EXECUTION: "0"',
    `      SUPERMAN_RUNTIME_FORM: ${quote(writer.runtimeForm)}`,
    `      SUPERMAN_WRITER_DENO_VERSION: ${quote(writer.tools.deno)}`,
    `      SUPERMAN_PRODUCER_GATES_RESULT: ${ghaExpr("needs.gates.result")}`,
    `      SUPERMAN_PRODUCER_NIGHTLY_RESULT: ${ghaExpr("needs.nightly.result")}`,
    `      SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: ${ghaExpr("secrets.SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID")}`,
    `      SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: ${ghaExpr("secrets.SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY")}`,
    `      SUPERMAN_REMOTE_CACHE_SIGNING_KEY: ${ghaExpr("secrets.SUPERMAN_REMOTE_CACHE_SIGNING_KEY")}`,
    ...singlePlatformRunsOn(writer),
    "    steps:",
    `      - uses: actions/download-artifact@${downloadSha}`,
    "        with:",
    `          pattern: ${writerPayloadArtifactName("*")}`,
    `          path: ${artifactsDir}`,
    `      - run: exec superman cache publish --policy .superman-writer/policy.json --artifacts ${artifactsDir} --receipt ${writerReceipt}`,
    ...uploadReceiptSteps(actions.uploadArtifact, receiptArtifactName("cache-writer"), writerReceipt),
  ];
}

function wikiLintJob(profile: CiProfile, actions: { checkout: string; uploadArtifact: string }): string[] {
  const wiki = profile.wikiLint;
  if (!wiki) return [];
  assertRenderableRestrictedRunner("wikiLint", wiki);
  if (!text(wiki.environment) || !isSafeEnvName(wiki.environment) || wiki.environment === CACHE_WRITER_ENV) {
    throw new Error(`invalid wikiLint environment: ${singleLine(wiki.environment)}`);
  }
  if (!isValidCron(wiki.scheduleCron, false) && !isValidCron(wiki.scheduleCron, true)) {
    throw new Error(`invalid wikiLint scheduleCron: ${singleLine(wiki.scheduleCron)}`);
  }
  return [
    "  wiki-lint:",
    "    name: wiki-lint",
    `    if: github.event_name == 'schedule' && github.event.schedule == '${wiki.scheduleCron}'`,
    `    environment: ${quote(wiki.environment)}`,
    "    timeout-minutes: 30",
    "    env:",
    '      SUPERMAN_JOB_ROLE: "wiki-lint"',
    `      SUPERMAN_RUNTIME_FORM: ${quote(wiki.runtimeForm)}`,
    `      SUPERMAN_WIKI_LINT_DENO_VERSION: ${quote(wiki.tools.deno)}`,
    ...singlePlatformRunsOn(wiki),
    "    steps:",
    `      - uses: actions/checkout@${actions.checkout}`,
    "        with:",
    "          fetch-depth: 0",
    "          persist-credentials: false",
    "      - run: exec superman wiki check --full --receipt .superman-ci/wiki-lint.json",
    ...uploadReceiptSteps(actions.uploadArtifact, receiptArtifactName("wiki-lint"), ".superman-ci/wiki-lint.json"),
  ];
}

function gatesAndNightlyJobs(params: {
  profile: CiProfile;
  withRunnerGroup: boolean;
  runsOn: readonly string[];
  actions: { checkout: string; uploadArtifact: string };
  matrixCargoSteps: readonly string[];
  effectiveEngines: readonly MutationEngineConfigEntry[] | undefined;
  cargoMutants?: CargoMutantsWorkflowConfig;
}): string[] {
  const { profile, withRunnerGroup, runsOn, actions, matrixCargoSteps, effectiveEngines, cargoMutants } = params;
  const mainPush = "github.event_name == 'push' && github.ref == 'refs/heads/main'";
  const gatesUpload = profile.cacheWriter
    ? uploadWriterPayloadSteps(actions.uploadArtifact, ghaExpr("matrix.platform"), mainPush)
    : [];
  const nightlyUpload = profile.cacheWriter
    ? uploadWriterPayloadSteps(actions.uploadArtifact, `nightly-${ghaExpr("matrix.platform")}`, "always()")
    : [];
  return [
    "  gates:",
    `    name: ${ghaExpr("matrix.check")}`,
    `    if: github.event_name != 'schedule' && (github.event_name != 'pull_request' || ${SAME_REPO_PR_GUARD})`,
    "    timeout-minutes: 30",
    ...jobEnvLines(profile.coverage, false),
    "    strategy:",
    "      fail-fast: false",
    "      matrix:",
    ...matrixRows(profile.profiles, withRunnerGroup),
    ...runsOn,
    ...checkoutSteps(actions.checkout, profile.jobLocalTools, matrixCargoSteps),
    "      - run: exec superman gate ci --affected --receipt .superman-ci/gates.json",
    "        if: github.event_name == 'pull_request'",
    "      - run: exec superman gate ci --receipt .superman-ci/gates.json",
    "        if: github.event_name != 'pull_request'",
    ...uploadReceiptSteps(
      actions.uploadArtifact,
      receiptArtifactName(ghaExpr("matrix.platform")),
      ".superman-ci/gates.json",
    ),
    ...gatesUpload,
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
    "      - run: exec superman gate nightly --receipt .superman-ci/nightly.json",
    ...uploadReceiptSteps(
      actions.uploadArtifact,
      receiptArtifactName(`nightly-${ghaExpr("matrix.platform")}`),
      ".superman-ci/nightly.json",
    ),
    ...nightlyUpload,
  ];
}

export function ciTemplate(
  profile: CiProfile,
  mutationEngines?: readonly MutationEngineConfigEntry[],
  lockTools?: Readonly<Record<string, string>>,
): string {
  const effectiveEngines = mutationEngines ?? profile.mutationEngines;
  assertRenderableTemplateInputs(profile, effectiveEngines);
  const cargoMutants = resolveCargoMutantsWorkflow(profile, effectiveEngines, lockTools);
  const matrixCargoSteps = cargoMutants ? cargoMutantsInstallSteps(cargoMutants.pin, cargoMutants.leg) : [];
  const withRunnerGroup = profile.profiles.every((platform) => text(platform.runnerGroup));
  const runsOn = matrixRunsOnLines(withRunnerGroup);
  const actions = {
    checkout: singleLine(profile.actions.checkout),
    uploadArtifact: singleLine(profile.actions.uploadArtifact ?? DEFAULT_UPLOAD_ARTIFACT_SHA),
    downloadArtifact: profile.actions.downloadArtifact ? singleLine(profile.actions.downloadArtifact) : undefined,
  };
  const lines: string[] = [
    ...workflowHeader(profile),
    ...gatesAndNightlyJobs({
      profile,
      withRunnerGroup,
      runsOn,
      actions,
      matrixCargoSteps,
      effectiveEngines,
      cargoMutants,
    }),
    ...broadMutationJobs(profile, withRunnerGroup, actions, cargoMutants),
    ...cacheWriterJob(profile, actions),
    ...wikiLintJob(profile, actions),
  ];
  return `${lines.join("\n")}\n`;
}

function wazaArtifactName(mode: "mock" | "live"): string {
  return `superman-waza-${mode}-${ghaExpr("github.run_id")}-${ghaExpr("github.run_attempt")}-${ghaExpr("github.sha")}`;
}

function wazaRunShellLines(suites: readonly string[], outDir: string, extraFlags = ""): string[] {
  const flagPart = extraFlags ? ` ${extraFlags}` : "";
  const stripLeadingV = `${"$"}{tok#v}`;
  return [
    `          mkdir -p ${outDir}`,
    "          actual_ver=\"$(waza --version | tr -d '\\r')\"",
    "          matched=0",
    "          for tok in $actual_ver; do",
    `            clean="${stripLeadingV}"`,
    '            if [ "$clean" = "$SUPERMAN_WAZA_VERSION" ]; then matched=1; break; fi',
    "          done",
    '          if [ "$matched" -ne 1 ]; then',
    '            printf \'waza pin mismatch: expected %s, got %s\\n\' "$SUPERMAN_WAZA_VERSION" "$actual_ver" >&2',
    "            exit 1",
    "          fi",
    ...suites.map((suite, idx) => `          waza run${flagPart} ${quote(suite)} -o ${outDir}/suite-${idx}.json`),
  ];
}

function wazaCheckoutStepLines(checkoutSha: string): string[] {
  return [
    "    steps:",
    `      - uses: actions/checkout@${checkoutSha}`,
    "        with:",
    "          fetch-depth: 0",
    "          persist-credentials: false",
  ];
}

function wazaMockJobLines(profile: CiWazaLiveProfile, actions: { checkout: string; uploadArtifact: string }): string[] {
  if (profile.workflowDispatch !== true) return [];
  return [
    "  waza-mock:",
    "    name: waza-mock",
    "    if: github.event_name == 'workflow_dispatch' && inputs.executor == 'mock'",
    "    timeout-minutes: 20",
    "    env:",
    '      SUPERMAN_JOB_ROLE: "waza-mock"',
    '      SUPERMAN_WAZA_EXECUTION_MODE: "mock"',
    '      SUPERMAN_WAZA_AGENT_EVIDENCE: "false"',
    '      SUPERMAN_WAZA_MERGE_BLOCKING: "false"',
    `      SUPERMAN_WAZA_VERSION: ${quote(profile.tools.waza)}`,
    ...singlePlatformRunsOn(profile),
    ...wazaCheckoutStepLines(actions.checkout),
    '      - name: "Run Waza mock wiring check"',
    "        run: |",
    ...wazaRunShellLines(profile.evalSuites, ".superman-ci/waza-mock", "--executor mock"),
    ...uploadReceiptSteps(actions.uploadArtifact, wazaArtifactName("mock"), ".superman-ci/waza-mock"),
  ];
}

function wazaLiveOnLines(profile: CiWazaLiveProfile): string[] {
  const onLines: string[] = ["on:"];
  if (profile.workflowDispatch === true) {
    onLines.push(
      "  workflow_dispatch:",
      "    inputs:",
      "      executor:",
      '        description: "Waza evaluation executor"',
      "        required: false",
      '        default: "live"',
      "        type: choice",
      "        options:",
      '          - "live"',
      '          - "mock"',
    );
  }
  if (profile.scheduleCron !== undefined) {
    onLines.push("  schedule:", `    - cron: ${quote(singleLine(profile.scheduleCron))}`);
  }
  return onLines;
}

function wazaLiveJobLines(profile: CiWazaLiveProfile, actions: { checkout: string; uploadArtifact: string }): string[] {
  const liveIf =
    profile.workflowDispatch === true && profile.scheduleCron !== undefined
      ? "    if: github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.executor != 'mock')"
      : profile.workflowDispatch === true
        ? "    if: github.event_name == 'workflow_dispatch' && inputs.executor != 'mock'"
        : `    if: github.event_name == 'schedule' && github.event.schedule == '${singleLine(profile.scheduleCron)}'`;
  const secretEnvLines = profile.credentialSecrets.map(
    (secret) => `          ${secret}: ${ghaExpr(`secrets.${secret}`)}`,
  );
  return [
    "  waza-live:",
    "    name: waza-live",
    liveIf,
    `    environment: ${quote(profile.environment)}`,
    "    timeout-minutes: 45",
    "    env:",
    '      SUPERMAN_JOB_ROLE: "waza-live"',
    '      SUPERMAN_WAZA_EXECUTION_MODE: "live"',
    '      SUPERMAN_WAZA_AGENT_EVIDENCE: "true"',
    '      SUPERMAN_WAZA_HARNESS_RUNTIME_EVIDENCE: "false"',
    '      SUPERMAN_WAZA_MERGE_BLOCKING: "false"',
    `      SUPERMAN_WAZA_VERSION: ${quote(profile.tools.waza)}`,
    ...singlePlatformRunsOn(profile),
    ...wazaCheckoutStepLines(actions.checkout),
    '      - name: "Run protected live Waza evaluation"',
    "        env:",
    ...secretEnvLines,
    "        run: |",
    ...wazaRunShellLines(profile.evalSuites, ".superman-ci/waza-live"),
    ...uploadReceiptSteps(actions.uploadArtifact, wazaArtifactName("live"), ".superman-ci/waza-live"),
  ];
}

export function wazaLiveTemplate(profile: CiWazaLiveProfile, lockTools?: Readonly<Record<string, string>>): string {
  assertRenderableRestrictedRunner("wazaLive", profile);
  const shapeErrs = lockTools
    ? wazaLiveProfileErrors(profile, { ...lockTools })
    : wazaLiveShapeOnlyErrors(profile as unknown as Record<string, unknown>, true);
  if (shapeErrs.length > 0) throw new Error(shapeErrs[0]);

  const actions = {
    checkout: singleLine(profile.actions.checkout),
    uploadArtifact: singleLine(profile.actions.uploadArtifact ?? DEFAULT_UPLOAD_ARTIFACT_SHA),
  };
  const lines: string[] = [
    "name: waza-live",
    ...wazaLiveOnLines(profile),
    "permissions:",
    "  contents: read",
    "jobs:",
    ...wazaMockJobLines(profile, actions),
    ...wazaLiveJobLines(profile, actions),
  ];
  return `${lines.join("\n")}\n`;
}
