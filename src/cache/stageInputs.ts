import { readFileSync } from "node:fs";
import { cpus, version as osVersion, release } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { AffectedReceiptBlock, SafetyLedgerSummary } from "../affected/types.ts";
import { canonicalJson } from "../canonicalJson.ts";
import type { SupermanConfig } from "../config.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import { type ExecHost, hostRuntimeIdentity, hostRuntimeVersions } from "../exec.ts";
import type { GitTarget } from "../git.ts";
import { matchesAny } from "../glob.ts";
import { resolveCheckerBinaryPath, resolveExecutableOnPath } from "./checker.ts";
import {
  readHostCpu,
  readHostKernel,
  readHostLibc,
  readHostVirtualization,
  resolveRunnerImageIdentity,
} from "./hostProbe.ts";
import { hashBytes, hashFileBytes, hashRepoFiles, isSha256Digest, resolveCheckerIdentity } from "./key.ts";
import type {
  CheckerIdentity,
  ComparisonInputs,
  ExecutionIdentityInput,
  GateCacheKeyInput,
  GateCacheRuntimeOptions,
  RuntimeCacheIdentity,
} from "./types.ts";

const RUNTIME_DECLARATION_PATTERNS = ["**/deno*.d.ts", "**/lib.deno*.d.ts", ".superman/**/*.d.ts"];
const RUNTIME_CONFIG_PATTERNS = [
  "**/deno.json",
  "**/deno.jsonc",
  ".superman/deno.json",
  ".superman/deno.jsonc",
  ".superman/runtime.json",
  ".superman/launch*.json",
  ".superman/hooks/**",
  ".deno-version",
  ".superman/ci/tool-assets.json",
  "superman.lock.json",
  "**/import_map*.json",
  "**/import-map*.json",
];
const RUNTIME_CAPABILITY_PATTERNS = [".superman/permissions*.json", ".superman/capabilities*.json"];
const RUNTIME_ENV_PATTERNS = [".superman/env*.json"];
const RUNTIME_BUILD_PATTERNS = [
  ".superman/release*.json",
  "**/release-assets*.json",
  ".superman/compile*.json",
  ".superman/build*.json",
  "**/build-manifest*.json",
  ".superman/denort*.json",
  "**/denort*",
];
const RUNTIME_ASSET_PATTERNS = [...RUNTIME_BUILD_PATTERNS, "skills/**", "schema/**"];

const DEPENDENCY_PATTERNS = [
  "package.json",
  "**/package.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "deno.lock",
  "**/deno.lock",
  "Cargo.lock",
  "**/Cargo.lock",
  "mix.lock",
  "**/mix.lock",
];
const G5_IGNORE_PATTERNS = [".gitignore", "**/.gitignore", ".ignore", "**/.ignore"];
const EXECUTION_PROFILES_PATH = ".superman/ci/execution-profiles.json";
const CONFIG_PATTERNS = [
  "superman.config.json",
  ".superman/ci/bootstrap.json",
  ".superman/ci/coverage.json",
  EXECUTION_PROFILES_PATH,
  "tsconfig*.json",
  "**/tsconfig*.json",
  "vitest.config.*",
  "**/vitest.config.*",
  "biome.json",
  "biome.jsonc",
  "**/biome.json",
  "**/biome.jsonc",
  "knip.json",
  "knip.jsonc",
  "**/knip.json",
  "**/knip.jsonc",
  ".jscpd.json",
  "**/.jscpd.json",
  "deno.json",
  "deno.jsonc",
  ...RUNTIME_CONFIG_PATTERNS,
  ...RUNTIME_CAPABILITY_PATTERNS,
  ...RUNTIME_ENV_PATTERNS,
  ...RUNTIME_BUILD_PATTERNS,
];
const FIXTURE_PATTERNS = ["**/fixtures/**", "fixtures/**", "**/*.fixture.*"];
const ASSET_PATTERNS = ["skills/**", "schema/**", "**/schema/**/*.json", ...RUNTIME_DECLARATION_PATTERNS];

export type StageGateCacheUnitInput = {
  gate: "G2-typecheck" | "G2-test" | "G3" | "G5" | "G10";
  target: string;
  argv: readonly string[];
  sourceFiles: readonly string[];
  testFiles?: readonly string[];
  runtimeAssets?: readonly string[];
  nonImportInputs?: readonly string[];
  extraTools?: readonly string[];
  comparisonInputs: ComparisonInputs;
  inputsIncompleteReason?: string;
  bypassCacheReason?: string;
};

export type MatchedExecutionProfileInput = {
  profileId?: string;
  profileHash?: string;
  environmentKind?: string;
  imageDigest?: string;
  imageProvenance?: string;
  nativeInventory?: unknown;
};

export type PrepareStageCacheParams = {
  root: string;
  scanRoot: string;
  stage: "pre-pr" | "ci" | "nightly";
  baseSha: string;
  evaluatedSha: string;
  branch: string;
  baseBranch: string;
  candidateFiles: readonly string[];
  policyTools: Record<string, string>;
  policyInputs: readonly string[];
  config?: SupermanConfig;
  affectedModel?: AffectedReceiptBlock;
  safetyLedger?: SafetyLedgerSummary;
  gateCache?: GateCacheRuntimeOptions;
  matchedExecutionProfile?: MatchedExecutionProfileInput;
  host?: ExecHost;
  env: Record<string, string | undefined>;
  now: () => Date;
  gitTarget: GitTarget;
  dirtyWorkingTreeReason?: string;
  realNodeHostVerified?: boolean;
  sysProbe?: {
    release: () => string;
    cpus: () => readonly { model?: string }[];
    libc?: () => string | undefined;
    version?: () => string;
    virtualization?: () => string | undefined;
  };
};

function parsePrimaryTool(argv: readonly string[]): { name: string; invokedPath?: string; viaPnpmExec: boolean } {
  const viaPnpmExec = argv[0] === "pnpm" && argv[1] === "exec" && Boolean(argv[2]);
  const raw = viaPnpmExec ? (argv[2] as string) : (argv[0] ?? "unknown");
  const hasPathSep = raw.includes("/") || raw.includes("\\");
  return {
    name: basename(raw),
    ...(hasPathSep ? { invokedPath: raw } : {}),
    viaPnpmExec,
  };
}

function computeProfilePolicyHash(params: PrepareStageCacheParams): string {
  const policyFiles: Record<string, string> = {};
  for (const rel of new Set([EXECUTION_PROFILES_PATH, ...params.policyInputs])) {
    const res = hashRepoFiles(params.scanRoot, [rel]);
    policyFiles[rel] = res.ok ? (res.hashes[rel] as string) : "missing";
  }
  return hashBytes(
    canonicalJson({
      tools: params.policyTools,
      policyFiles,
      matchedProfile: params.matchedExecutionProfile ?? null,
    }),
  );
}

function resolveProfileImageIdentity(
  override: ExecutionIdentityInput["imageIdentity"],
  matched: MatchedExecutionProfileInput | undefined,
  env: Record<string, string | undefined>,
): ExecutionIdentityInput["imageIdentity"] {
  if (override !== undefined) return override;
  if (matched?.environmentKind === "existing-image") {
    const digest = nonEmptyText(matched.imageDigest);
    if (digest) {
      const version = nonEmptyText(env.ImageVersion);
      return { digest, ...(version ? { version } : {}) };
    }
  }
  if (matched?.environmentKind === "existing-native") return undefined;
  return resolveRunnerImageIdentity(undefined, env);
}

export function buildDefaultExecutionIdentity(params: PrepareStageCacheParams): ExecutionIdentityInput {
  const override = params.gateCache?.executionIdentity;
  const os = override?.os ?? process.platform;
  const arch = override?.arch ?? process.arch;
  const probe = params.sysProbe ?? { release, cpus, version: osVersion };
  const isCi = params.stage === "ci" || params.env.GITHUB_ACTIONS === "true";
  const cpuModel = readHostCpu(override?.hostCharacteristics?.cpu, params.env, probe);
  const kernel = readHostKernel(override?.hostCharacteristics?.kernel, params.env, probe);
  const libc = readHostLibc(override?.hostCharacteristics?.libc, params.env, os, probe);
  const virtualization = readHostVirtualization(override?.hostCharacteristics?.virtualization, params.env, os, probe);
  const imageIdentity = resolveProfileImageIdentity(
    override?.imageIdentity,
    params.matchedExecutionProfile,
    params.env,
  );
  const nativeToolInventoryHash =
    override?.hostCharacteristics?.nativeToolInventoryHash ??
    (params.matchedExecutionProfile?.nativeInventory !== undefined
      ? hashBytes(canonicalJson(params.matchedExecutionProfile.nativeInventory))
      : undefined);
  return {
    os,
    arch,
    platform: override?.platform ?? `${os}-${arch}`,
    provider: override?.provider ?? (isCi ? (nonEmptyText(params.env.RUNNER_ENVIRONMENT) ?? "") : "local"),
    profilePolicyHash: override?.profilePolicyHash ?? computeProfilePolicyHash(params),
    runnerSoftware:
      override?.runnerSoftware ?? nonEmptyText(params.env.SUPERMAN_RUNNER_SOFTWARE) ?? (isCi ? "" : "local-runner"),
    ...(imageIdentity !== undefined ? { imageIdentity } : {}),
    hostCharacteristics: {
      kernel,
      ...(libc !== undefined ? { libc } : {}),
      cpu: cpuModel,
      virtualization,
      ...(nativeToolInventoryHash !== undefined ? { nativeToolInventoryHash } : {}),
    },
  };
}

function hashRuntimeCategoryOnDisk(
  scanRoot: string,
  normalizedCandidates: readonly string[],
  patterns: readonly string[],
): string {
  const matched = normalizedCandidates.filter((f) => matchesAny(patterns, f, { caseInsensitive: true }));
  const res = hashRepoFiles(scanRoot, matched);
  return res.ok ? hashBytes(canonicalJson(res.hashes)) : "";
}

export function resolveBundledCheckerVersion(
  override: string | undefined,
  policyTools: Record<string, string>,
  versions: Record<string, string | undefined> = process.versions,
): string {
  if (override !== undefined) return override;
  return (
    nonEmptyText(versions.typescript) ??
    nonEmptyText(policyTools.typescript) ??
    nonEmptyText(policyTools.tsrs) ??
    nonEmptyText(versions.amaro) ??
    ""
  );
}

export function resolveRuntimeChannel(
  override: string | undefined,
  modelChannel: string | undefined,
  version: string,
  env: Record<string, string | undefined>,
): string {
  if (override !== undefined) return override;
  const fromModel = nonEmptyText(modelChannel);
  if (fromModel) return fromModel;
  const fromEnv = nonEmptyText(env.SUPERMAN_RUNTIME_CHANNEL);
  if (fromEnv) return fromEnv;
  const cleanVer = version.trim();
  if (/^\d+\.\d+\.\d+$/u.test(cleanVer)) return "stable";
  const preMatch = /^\d+\.\d+\.\d+-([a-zA-Z]+)/u.exec(cleanVer);
  if (preMatch?.[1]) return preMatch[1].toLowerCase();
  if (/^\d+\.\d+\.\d+\+[a-f0-9]+$/iu.test(cleanVer)) return "canary";
  return "";
}

export function resolveNodeToolHostDigest(
  engine: "deno" | "node",
  override: string | undefined,
  env: Record<string, string | undefined>,
): string | undefined {
  if (override !== undefined) return override;
  if (engine !== "deno") return undefined;
  const configured = nonEmptyText(env.SUPERMAN_NODE_BIN);
  const direct = configured && dirname(configured) !== "." ? hashFileBytes(configured) : undefined;
  if (direct) return direct;
  const onPath = resolveExecutableOnPath(configured ?? "node", env);
  return (onPath ? hashFileBytes(onPath) : undefined) ?? "";
}

export function buildDefaultRuntimeIdentity(
  params: PrepareStageCacheParams,
  normalizedCandidates: readonly string[],
): RuntimeCacheIdentity {
  const modelRt = params.affectedModel?.runtimeIdentity;
  const hostInfo = hostRuntimeIdentity(params.host);
  const rtVersions = hostRuntimeVersions();
  const denoVer = rtVersions.deno;
  const mergedVersions: Record<string, string | undefined> = {
    ...process.versions,
    ...(rtVersions.v8 ? { v8: rtVersions.v8 } : {}),
    ...(rtVersions.typescript ? { typescript: rtVersions.typescript } : {}),
  };
  const override = params.gateCache?.runtimeIdentity;
  const execPath = hostInfo.execPath ?? process.execPath;
  const defaultExecDigest =
    modelRt?.executableHash && isSha256Digest(modelRt.executableHash)
      ? modelRt.executableHash
      : (hashFileBytes(execPath) ?? "");
  const hashes = modelRt?.inputHashes ?? {};
  const engine = override?.engine ?? modelRt?.engine ?? (denoVer ? "deno" : "node");
  const version = override?.version ?? modelRt?.version ?? denoVer ?? process.versions.node;
  const nodeToolHostDigest = resolveNodeToolHostDigest(engine, override?.nodeToolHostDigest, params.env);
  const realNodeHostVerified = override?.realNodeHostVerified ?? params.realNodeHostVerified;
  const disk = (patterns: readonly string[]) =>
    hashRuntimeCategoryOnDisk(params.scanRoot, normalizedCandidates, patterns);
  return {
    engine,
    version,
    channel: resolveRuntimeChannel(override?.channel, modelRt?.channel, version, params.env),
    launchForm: override?.launchForm ?? modelRt?.form ?? (hostInfo.standalone === true ? "compiled" : "source"),
    hostExecutableDigest: override?.hostExecutableDigest ?? defaultExecDigest,
    ...(override?.nodeToolHostVersion !== undefined
      ? { nodeToolHostVersion: override.nodeToolHostVersion }
      : modelRt?.nodeToolHostVersion
        ? { nodeToolHostVersion: modelRt.nodeToolHostVersion }
        : {}),
    ...(nodeToolHostDigest !== undefined ? { nodeToolHostDigest } : {}),
    ...(realNodeHostVerified !== undefined ? { realNodeHostVerified } : {}),
    v8Version: override?.v8Version ?? mergedVersions.v8 ?? "",
    bundledCheckerVersion: resolveBundledCheckerVersion(
      override?.bundledCheckerVersion,
      params.policyTools,
      mergedVersions,
    ),
    declarationsDigest: override?.declarationsDigest ?? hashes.declaration ?? disk(RUNTIME_DECLARATION_PATTERNS),
    effectiveConfigDigest: override?.effectiveConfigDigest ?? hashes.config ?? disk(RUNTIME_CONFIG_PATTERNS),
    capabilityPolicyDigest:
      override?.capabilityPolicyDigest ?? hashes.capabilityPolicy ?? disk(RUNTIME_CAPABILITY_PATTERNS),
    envPolicyDigest: override?.envPolicyDigest ?? hashes.envPolicy ?? disk(RUNTIME_ENV_PATTERNS),
    assetsDigest: override?.assetsDigest ?? hashes.buildAsset ?? disk(RUNTIME_ASSET_PATTERNS),
    ...(override?.compiledIdentity !== undefined ? { compiledIdentity: override.compiledIdentity } : {}),
    ...(override?.profileApproved !== undefined ? { profileApproved: override.profileApproved } : {}),
  };
}

function readToolAssetVersion(scanRoot: string, toolName: string): string | undefined {
  const assetsPath = join(scanRoot, ".superman", "ci", "tool-assets.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(assetsPath, "utf8"));
  } catch {}
  return nonEmptyText(asObject(asObject(parsed)?.[toolName])?.version);
}

function resolveStageChecker(
  toolName: string,
  params: PrepareStageCacheParams,
  invokedPath?: string,
  viaPnpmExec?: boolean,
): { ok: true; identity: CheckerIdentity } | { ok: false; reason: string } {
  const version = nonEmptyText(params.policyTools[toolName]) ?? readToolAssetVersion(params.scanRoot, toolName);
  if (!version) {
    return { ok: false, reason: `unknown pinned version for checker tool ${toolName}` };
  }
  const explicitDigest = params.gateCache?.checkerDigests?.[toolName];
  if (explicitDigest !== undefined) {
    return resolveCheckerIdentity({ name: toolName, version, explicitDigest });
  }
  const explicitPath =
    params.gateCache?.checkerPaths?.[toolName] ?? (invokedPath ? resolve(params.scanRoot, invokedPath) : undefined);
  const candidateBin = resolveCheckerBinaryPath({
    toolName,
    scanRoot: params.scanRoot,
    env: params.env,
    explicitPath,
    viaPnpmExec,
  });
  if (!candidateBin) {
    return { ok: false, reason: `unknown checker content digest for ${toolName}` };
  }
  return resolveCheckerIdentity({ name: toolName, version, binaryPath: candidateBin, env: params.env });
}

function incompleteFileInputs(incompleteReason: string): GateCacheKeyInput["inputs"] {
  return {
    sources: {},
    tests: {},
    fixtures: {},
    dependencies: {},
    configFiles: {},
    runtimeAssets: {},
    complete: false,
    incompleteReason,
  };
}

function collectUnitFileInputs(
  unit: StageGateCacheUnitInput,
  params: PrepareStageCacheParams,
  normalizedCandidates: readonly string[],
): GateCacheKeyInput["inputs"] {
  if (unit.inputsIncompleteReason) return incompleteFileInputs(unit.inputsIncompleteReason);
  const supportPatterns = params.config?.paths.testSupport ?? ["test/**"];
  const globalPatterns = params.config?.affected?.global ?? [];
  const depFiles = normalizedCandidates.filter((f) => matchesAny(DEPENDENCY_PATTERNS, f, { caseInsensitive: true }));
  const cfgFiles = [
    ...new Set([
      ...normalizedCandidates.filter((f) => matchesAny(CONFIG_PATTERNS, f, { caseInsensitive: true })),
      ...(unit.gate === "G5"
        ? normalizedCandidates.filter((f) => matchesAny(G5_IGNORE_PATTERNS, f, { caseInsensitive: true }))
        : []),
      ...(globalPatterns.length
        ? normalizedCandidates.filter((f) => matchesAny(globalPatterns, f, { caseInsensitive: true }))
        : []),
    ]),
  ];
  const fixtureFiles =
    unit.gate === "G2-test"
      ? normalizedCandidates.filter((f) => matchesAny(FIXTURE_PATTERNS, f, { caseInsensitive: true }))
      : [];
  const supportFiles =
    unit.gate === "G2-test"
      ? normalizedCandidates.filter((f) => matchesAny(supportPatterns, f, { caseInsensitive: true }))
      : [];
  const testPaths = [...new Set([...(unit.testFiles ?? []), ...supportFiles])];
  const assetPaths = [
    ...new Set([
      ...(unit.runtimeAssets ?? []),
      ...(unit.nonImportInputs ?? []),
      ...normalizedCandidates.filter((f) => matchesAny(ASSET_PATTERNS, f, { caseInsensitive: true })),
    ]),
  ];
  const hashed = {
    sources: hashRepoFiles(params.scanRoot, unit.sourceFiles),
    tests: hashRepoFiles(params.scanRoot, testPaths),
    fixtures: hashRepoFiles(params.scanRoot, fixtureFiles),
    dependencies: hashRepoFiles(params.scanRoot, depFiles),
    configFiles: hashRepoFiles(params.scanRoot, cfgFiles),
    runtimeAssets: hashRepoFiles(params.scanRoot, assetPaths),
  };
  const missing = [
    ...(!hashed.sources.ok ? hashed.sources.missing : []),
    ...(!hashed.tests.ok ? hashed.tests.missing : []),
    ...(!hashed.fixtures.ok ? hashed.fixtures.missing : []),
    ...(!hashed.dependencies.ok ? hashed.dependencies.missing : []),
    ...(!hashed.configFiles.ok ? hashed.configFiles.missing : []),
    ...(!hashed.runtimeAssets.ok ? hashed.runtimeAssets.missing : []),
  ];
  if (missing.length > 0) return incompleteFileInputs(`unreadable input file(s): ${missing.join(", ")}`);
  return {
    sources: (hashed.sources as { ok: true; hashes: Record<string, string> }).hashes,
    tests: (hashed.tests as { ok: true; hashes: Record<string, string> }).hashes,
    fixtures: (hashed.fixtures as { ok: true; hashes: Record<string, string> }).hashes,
    dependencies: (hashed.dependencies as { ok: true; hashes: Record<string, string> }).hashes,
    configFiles: (hashed.configFiles as { ok: true; hashes: Record<string, string> }).hashes,
    runtimeAssets: (hashed.runtimeAssets as { ok: true; hashes: Record<string, string> }).hashes,
    complete: true,
  };
}

const GATES_RUNNING_REPOSITORY_COMMANDS: ReadonlySet<string> = new Set(["G2-typecheck", "G2-test", "G3"]);

function declaredEnvOf(gate: string, config: SupermanConfig | undefined): readonly string[] {
  return GATES_RUNNING_REPOSITORY_COMMANDS.has(gate) ? (config?.gates?.env ?? []) : [];
}

export function buildUnitKeyInput(
  unit: StageGateCacheUnitInput,
  params: PrepareStageCacheParams,
  normalizedCandidates: readonly string[],
  identities: { executionIdentity: ExecutionIdentityInput; runtimeIdentity: RuntimeCacheIdentity },
): GateCacheKeyInput {
  const parsedPrimary = parsePrimaryTool(unit.argv);
  const primaryTool = parsedPrimary.name;
  const primaryResolved = resolveStageChecker(
    primaryTool,
    params,
    parsedPrimary.invokedPath,
    parsedPrimary.viaPnpmExec,
  );
  const tools: Record<string, CheckerIdentity> = {};
  let incompleteReason = unit.inputsIncompleteReason;
  if (primaryResolved.ok) {
    tools[primaryTool] = primaryResolved.identity;
  } else {
    incompleteReason = incompleteReason ?? primaryResolved.reason;
  }
  for (const extra of unit.extraTools ?? []) {
    const resolved = resolveStageChecker(extra, params);
    if (resolved.ok) tools[extra] = resolved.identity;
    else incompleteReason = incompleteReason ?? resolved.reason;
  }
  const fileInputs = collectUnitFileInputs(
    { ...unit, inputsIncompleteReason: incompleteReason },
    params,
    normalizedCandidates,
  );
  const effectiveConfigSection = {
    gate: unit.gate,
    gates: params.config?.gates ?? {},
    affected: params.config?.affected
      ? { typecheck: params.config.affected.typecheck, global: params.config.affected.global }
      : {},
    configFiles: fileInputs.configFiles,
  };
  const comparisonInputs: ComparisonInputs =
    unit.gate === "G5" && fileInputs.complete
      ? {
          ...unit.comparisonInputs,
          corpusFilesDigest: hashBytes(canonicalJson(fileInputs.sources)),
        }
      : unit.comparisonInputs;
  return {
    gate: unit.gate,
    target: unit.target,
    argv: unit.argv,
    checkerIdentity: primaryResolved.ok
      ? primaryResolved.identity
      : { name: primaryTool, version: "", contentDigest: "" },
    tools,
    policyHash: hashBytes(canonicalJson(effectiveConfigSection)),
    executionIdentity: identities.executionIdentity,
    runtimeIdentity: identities.runtimeIdentity,
    os: identities.executionIdentity.os,
    arch: identities.executionIdentity.arch,
    env: params.env,
    envAllowlist: [...(params.gateCache?.allowlistedEnv ?? []), ...declaredEnvOf(unit.gate, params.config)],
    inputs: fileInputs,
    comparisonInputs,
  };
}
