// Strict loader and validator for the adopted release-assets manifest
// (`.superman/release/manifest.json`), `.superman/ci/tool-assets.json`, and
// runtime manifests (`.superman/deno-bootstrap/runtime-*.json`). Consumes
// protected policy unchanged and fails closed rather than inventing defaults.
import { resolve } from "node:path";
import { assertToolAssetAllowed, validateToolAssets } from "../gates/toolAssets.ts";
import { nonEmptyText } from "../json.ts";
import { sortedRecord } from "../skills-policy.ts";
import {
  assertSafeRelPath,
  failPolicy,
  isSafeSingleFilename,
  readRegularJsonFile,
  requireBool,
  requireDigest,
  requireObj,
  requireStringArray,
  requireStringRecord,
  requireText,
  sameStringArray,
} from "./common.ts";
import {
  type LoadedReleasePolicy,
  RELEASE_ASSETS_SCHEMA,
  RELEASE_PLATFORMS,
  RELEASE_PROVENANCE_SCHEMA,
  REQUIRED_RUNTIME_KEYS,
  type ReleaseAllowlistSpec,
  type ReleaseAssetsManifest,
  type ReleaseCapabilitiesSpec,
  type ReleasePlatform,
  type ReleaseTargetSpec,
  type ToolBinaryPin,
} from "./manifest-types.ts";
import {
  assertNoForbiddenFlags,
  assertRuntimeEnvSafe,
  MANDATORY_Q23_FORBIDDEN_FLAGS,
  parseStartupNeutralization,
} from "./startup-env.ts";

export { ReleasePolicyError, sha256Hex } from "./common.ts";
export {
  type LoadedReleasePolicy,
  RELEASE_ASSETS_SCHEMA,
  RELEASE_PLATFORMS,
  RELEASE_PROVENANCE_SCHEMA,
  type ReleasePlatform,
  type ReleaseStartupNeutralization,
} from "./manifest-types.ts";
export { assertNoForbiddenFlags, buildEnvILaunchArgv, buildNeutralizedEnv } from "./startup-env.ts";

const REQUIRED_BROADER_REASONS = ["read", "write", "env", "run", "net"] as const;
const CANONICAL_DENO_TARGETS: Record<ReleasePlatform, string> = {
  "darwin-arm64": "aarch64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
};
const MANDATORY_PROVENANCE_FIELDS = [
  "schema",
  "version",
  "releaseTag",
  "repository",
  "commitSha",
  "workflow",
  "runId",
  "runAttempt",
  "license",
  "sourceTreeSha256",
  "releaseManifestSha256",
  "toolAssetsSha256",
  "runtimeManifestDigests",
  "sourceArchive",
  "platformArtifacts",
  "sourceMeasurement",
  "trivyScans",
  "signing",
  "byteReproducibility",
  "failures",
  "unknowns",
] as const;
const MANDATORY_PLATFORM_ARTIFACT_FIELDS = [
  "platform",
  "denoTarget",
  "archiveFile",
  "archiveSha256",
  "archiveBytes",
  "binaryPath",
  "binarySha256",
  "binaryBytes",
  "compilerDenoSha256",
  "denortZipSha256",
  "denortBinarySha256",
  "compileArgv",
  "capabilityProfile",
  "embeddedSchemaDigests",
  "onDiskOverlayHashes",
  "nativeConformance",
] as const;
const EXACT_FORGE_CLI_PERMISSION_FLAGS = [
  "--allow-read",
  "--allow-write",
  "--allow-env",
  "--allow-run",
  "--allow-net=api.github.com",
] as const;

function assertSafeArchiveName(value: string, label: string): string {
  if (!isSafeSingleFilename(value)) failPolicy(`${label}: unsafe archive name "${value}"`);
  return value;
}

function parseToolPin(raw: unknown, label: string): ToolBinaryPin {
  const obj = requireObj(raw, label);
  return {
    archiveName: assertSafeArchiveName(requireText(obj.archiveName, `${label}.archiveName`), `${label}.archiveName`),
    url: requireText(obj.url, `${label}.url`),
    sha256: requireDigest(obj.sha256, `${label}.sha256`),
    binarySha256: requireDigest(obj.binarySha256, `${label}.binarySha256`),
  };
}

function verifyTargetAgainstToolAssets(
  spec: ReleaseTargetSpec,
  toolAssets: Record<string, unknown>,
  expectedDenoVersion: string,
): void {
  for (const tool of ["deno", "denort"] as const) {
    const admitted = assertToolAssetAllowed(toolAssets, tool, spec.platform, { legKind: "required" });
    if (!admitted.ok) failPolicy(`tool-assets admission failed for ${tool}.${spec.platform}: ${admitted.reason}`);
    if (admitted.version !== expectedDenoVersion) {
      failPolicy(`tool-assets ${tool}.version (${admitted.version}) disagrees with manifest (${expectedDenoVersion})`);
    }
    const pin = spec[tool];
    if (
      admitted.asset.url !== pin.url ||
      admitted.asset.sha256 !== pin.sha256 ||
      admitted.asset.binarySha256 !== pin.binarySha256
    ) {
      failPolicy(`manifest ${tool}.${spec.platform} digests disagree with tool-assets.json`);
    }
  }
}

function parseTargets(
  rawTargets: unknown,
  toolAssets: Record<string, unknown>,
  expectedDenoVersion: string,
): { targets: ReleaseTargetSpec[]; targetsByPlatform: Record<ReleasePlatform, ReleaseTargetSpec> } {
  if (!Array.isArray(rawTargets)) failPolicy("targets must be an array");
  const targets: ReleaseTargetSpec[] = [];
  const byPlatform: Partial<Record<ReleasePlatform, ReleaseTargetSpec>> = {};
  for (const entry of rawTargets) {
    const obj = requireObj(entry, "targets[]");
    const platform = requireText(obj.platform, "targets[].platform") as ReleasePlatform;
    if (!RELEASE_PLATFORMS.includes(platform)) failPolicy(`unsupported release target platform: ${platform}`);
    if (byPlatform[platform]) failPolicy(`duplicate release target platform: ${platform}`);
    const note = nonEmptyText(obj.signingAndQuarantineNote);
    const spec: ReleaseTargetSpec = {
      platform,
      denoTarget: requireText(obj.denoTarget, `targets.${platform}.denoTarget`),
      binaryName: assertSafeArchiveName(
        requireText(obj.binaryName, `targets.${platform}.binaryName`),
        `targets.${platform}.binaryName`,
      ),
      archiveNameTemplate: assertSafeArchiveName(
        requireText(obj.archiveNameTemplate, `targets.${platform}.archiveNameTemplate`),
        `targets.${platform}.archiveNameTemplate`,
      ),
      deno: parseToolPin(obj.deno, `targets.${platform}.deno`),
      denort: parseToolPin(obj.denort, `targets.${platform}.denort`),
      minimumOs: requireObj(obj.minimumOs, `targets.${platform}.minimumOs`),
      nativeRunnerLabels: requireStringArray(obj.nativeRunnerLabels, `targets.${platform}.nativeRunnerLabels`),
      ...(note ? { signingAndQuarantineNote: note } : {}),
    };
    if (spec.denoTarget !== CANONICAL_DENO_TARGETS[platform]) {
      failPolicy(
        `targets.${platform}.denoTarget disagrees with canonical target (${spec.denoTarget} !== ${CANONICAL_DENO_TARGETS[platform]})`,
      );
    }
    verifyTargetAgainstToolAssets(spec, toolAssets, expectedDenoVersion);
    targets.push(spec);
    byPlatform[platform] = spec;
  }
  for (const required of RELEASE_PLATFORMS) {
    if (!byPlatform[required]) failPolicy(`release manifest missing required target: ${required}`);
  }
  return { targets, targetsByPlatform: byPlatform as Record<ReleasePlatform, ReleaseTargetSpec> };
}

function verifyRuntimeManifests(
  repoRoot: string,
  runtimePaths: Record<(typeof REQUIRED_RUNTIME_KEYS)[number], string>,
  toolAssets: Record<string, unknown>,
): { digests: Record<string, string>; config: Record<string, unknown>; capabilities: Record<string, unknown> } {
  const rawDigests = requireObj(toolAssets.deno, "tool-assets.deno").digests;
  if (!Array.isArray(rawDigests)) failPolicy("tool-assets.json deno.digests must be an array");
  const expectedByPath = new Map<string, string>();
  for (const item of rawDigests) {
    const obj = requireObj(item, "tool-assets.deno.digests[]");
    expectedByPath.set(requireText(obj.path, "digest.path"), requireDigest(obj.sha256, "digest.sha256"));
  }
  const digests: Record<string, string> = {};
  const loaded: Record<string, Record<string, unknown>> = {};
  for (const key of REQUIRED_RUNTIME_KEYS) {
    const file = readRegularJsonFile(repoRoot, runtimePaths[key]);
    if (expectedByPath.get(runtimePaths[key]) !== file.sha256) {
      failPolicy(`runtime manifest digest mismatch for ${runtimePaths[key]}`);
    }
    digests[key] = file.sha256;
    loaded[key] = file.obj;
  }
  assertRuntimeEnvSafe(loaded.env as Record<string, unknown>);
  return {
    digests: sortedRecord(digests),
    config: loaded.config as Record<string, unknown>,
    capabilities: loaded.capabilities as Record<string, unknown>,
  };
}

function parseCapabilities(raw: unknown, runtimeCaps: Record<string, unknown>): ReleaseCapabilitiesSpec {
  const obj = requireObj(raw, "compileRecipe.capabilities");
  const profileRef = requireText(obj.profileRef, "compileRecipe.capabilities.profileRef");
  if (profileRef !== "forgeCli") failPolicy(`unsupported capability profile: ${profileRef}`);
  requireBool(obj.blanketGrantForbidden, true, "compileRecipe.capabilities.blanketGrantForbidden");
  requireBool(runtimeCaps.blanketGrantForbidden, true, "runtime-capabilities.blanketGrantForbidden");
  const profile = requireObj(requireObj(runtimeCaps.profiles, "runtime-capabilities.profiles")[profileRef], profileRef);
  requireBool(obj.allowRead, Boolean(profile.allowRead), "capabilities.allowRead");
  requireBool(obj.allowWrite, Boolean(profile.allowWrite), "capabilities.allowWrite");
  requireBool(obj.allowEnv, Boolean(profile.allowEnv), "capabilities.allowEnv");
  requireBool(obj.allowRun, Boolean(profile.allowRun), "capabilities.allowRun");
  const allowNet = requireStringArray(obj.allowNet, "capabilities.allowNet");
  const profileNet = requireStringArray(profile.allowNet, "runtime-capabilities.forgeCli.allowNet");
  if (!sameStringArray(allowNet, ["api.github.com"]) || !sameStringArray(allowNet, profileNet)) {
    failPolicy("capabilities.allowNet must be exactly [api.github.com]");
  }
  requireBool(obj.allowFfi, false, "capabilities.allowFfi");
  requireBool(obj.allowSys, false, "capabilities.allowSys");
  requireBool(obj.allowImport, false, "capabilities.allowImport");
  requireBool(obj.claimsRepositoryLeastPrivilege, false, "capabilities.claimsRepositoryLeastPrivilege");
  requireBool(obj.claimsFilesystemSandbox, false, "capabilities.claimsFilesystemSandbox");
  requireBool(obj.claimsSubprocessSandbox, false, "capabilities.claimsSubprocessSandbox");
  requireBool(obj.fixedCompileTimeCeiling, true, "capabilities.fixedCompileTimeCeiling");
  const permissionFlags = requireStringArray(obj.permissionFlags, "capabilities.permissionFlags");
  const forbiddenFlags = requireStringArray(obj.forbiddenFlags, "capabilities.forbiddenFlags");
  for (const mandatory of MANDATORY_Q23_FORBIDDEN_FLAGS) {
    if (!forbiddenFlags.includes(mandatory)) {
      failPolicy(`capabilities.forbiddenFlags is missing mandatory Q23 forbidden flag: ${mandatory}`);
    }
  }
  assertNoForbiddenFlags(permissionFlags, forbiddenFlags);
  if (!sameStringArray([...permissionFlags].sort(), [...EXACT_FORGE_CLI_PERMISSION_FLAGS].sort())) {
    failPolicy("capabilities.permissionFlags must match the exact approved Q23 forgeCli flag set");
  }
  const broaderGrantReasons = requireStringRecord(obj.broaderGrantReasons, "capabilities.broaderGrantReasons");
  for (const key of REQUIRED_BROADER_REASONS) {
    if (!broaderGrantReasons[key]) failPolicy(`capabilities.broaderGrantReasons.${key} is required`);
  }
  return {
    profileRef,
    blanketGrantForbidden: true,
    allowRead: Boolean(obj.allowRead),
    allowWrite: Boolean(obj.allowWrite),
    allowEnv: Boolean(obj.allowEnv),
    allowRun: Boolean(obj.allowRun),
    allowNet,
    allowFfi: false,
    allowSys: false,
    allowImport: false,
    permissionFlags,
    forbiddenFlags,
    broaderGrantReasons,
    claimsRepositoryLeastPrivilege: false,
    claimsFilesystemSandbox: false,
    claimsSubprocessSandbox: false,
    fixedCompileTimeCeiling: true,
  };
}

function parseAllowlist(raw: unknown): ReleaseAllowlistSpec {
  const obj = requireObj(raw, "allowlist");
  const src = requireObj(obj.sourceArchive, "allowlist.sourceArchive");
  const plat = requireObj(obj.platformArchive, "allowlist.platformArchive");
  const skills = requireObj(obj.overlaySkills, "allowlist.overlaySkills");
  const safety = requireObj(obj.pathSafety, "allowlist.pathSafety");
  requireBool(plat.embeddedVfsReplacesOnDiskHarnessFiles, false, "embeddedVfsReplacesOnDiskHarnessFiles");
  requireBool(skills.upstreamPocockVendored, false, "allowlist.overlaySkills.upstreamPocockVendored");
  requireBool(safety.forbidSymlinks, true, "allowlist.pathSafety.forbidSymlinks");
  requireBool(safety.forbidTraversal, true, "allowlist.pathSafety.forbidTraversal");
  requireBool(safety.forbidBackslashes, true, "allowlist.pathSafety.forbidBackslashes");
  const srcTemplate = assertSafeArchiveName(
    requireText(src.archiveNameTemplate, "sourceArchive.archiveNameTemplate"),
    "sourceArchive.archiveNameTemplate",
  );
  const platTemplate = assertSafeArchiveName(
    requireText(plat.archiveNameTemplate, "platformArchive.archiveNameTemplate"),
    "platformArchive.archiveNameTemplate",
  );
  const binaryPath = requireText(plat.binaryPath, "platformArchive.binaryPath");
  assertSafeRelPath(binaryPath, "platformArchive.binaryPath");
  return {
    sourceArchive: {
      archiveNameTemplate: srcTemplate,
      exact: requireStringArray(src.exact, "sourceArchive.exact"),
      patterns: requireStringArray(src.patterns, "sourceArchive.patterns"),
      excludePatterns: requireStringArray(src.excludePatterns, "sourceArchive.excludePatterns"),
      required: requireStringArray(src.required, "sourceArchive.required"),
    },
    platformArchive: {
      archiveNameTemplate: platTemplate,
      binaryPath,
      exact: requireStringArray(plat.exact, "platformArchive.exact"),
      patterns: requireStringArray(plat.patterns, "platformArchive.patterns"),
      required: requireStringArray(plat.required, "platformArchive.required"),
      embeddedVfsReplacesOnDiskHarnessFiles: false,
    },
    overlaySkills: {
      allowedNames: requireStringArray(skills.allowedNames, "overlaySkills.allowedNames"),
      currentNames: requireStringArray(skills.currentNames, "overlaySkills.currentNames"),
      canonicalSkillPathTemplate: requireText(
        skills.canonicalSkillPathTemplate,
        "overlaySkills.canonicalSkillPathTemplate",
      ),
      forbiddenSkills: requireStringArray(skills.forbiddenSkills, "overlaySkills.forbiddenSkills"),
      upstreamPocockPin: requireText(skills.upstreamPocockPin, "overlaySkills.upstreamPocockPin"),
      upstreamPocockVendored: false,
    },
    forbiddenExclusions: requireStringArray(obj.forbiddenExclusions, "allowlist.forbiddenExclusions"),
    pathSafety: {
      forbidSymlinks: true,
      forbidTraversal: true,
      forbidBackslashes: true,
      forbiddenSegments: requireStringArray(safety.forbiddenSegments, "allowlist.pathSafety.forbiddenSegments"),
    },
  };
}

function parseDistribution(raw: unknown): ReleaseAssetsManifest["distribution"] {
  const obj = requireObj(raw, "distribution");
  const channels = requireStringArray(obj.channels, "distribution.channels");
  if (!channels.includes("github-release-source") || !channels.includes("github-release-binary")) {
    failPolicy("distribution.channels must declare github-release-source and github-release-binary");
  }
  requireBool(obj.npmDistribution, false, "distribution.npmDistribution");
  requireBool(obj.jsrDistribution, false, "distribution.jsrDistribution");
  requireBool(obj.nodeFallback, false, "distribution.nodeFallback");
  requireBool(obj.controlledHookRequiresDeno, true, "distribution.controlledHookRequiresDeno");
  requireBool(obj.externalGateToolsRequired, true, "distribution.externalGateToolsRequired");
  requireBool(obj.uploadWorkflowInstalled, false, "distribution.uploadWorkflowInstalled");
  const signing = requireObj(obj.signing, "distribution.signing");
  requireBool(signing.claimed, false, "distribution.signing.claimed");
  const byteRepro = requireObj(obj.byteReproducibility, "distribution.byteReproducibility");
  requireBool(byteRepro.claimed, false, "distribution.byteReproducibility.claimed");
  return {
    channels,
    npmDistribution: false,
    jsrDistribution: false,
    nodeFallback: false,
    controlledHookRequiresDeno: true,
    externalGateToolsRequired: true,
    signing: {
      claimed: false,
      status: requireText(signing.status, "distribution.signing.status"),
      note: requireText(signing.note, "distribution.signing.note"),
    },
    byteReproducibility: { claimed: false, note: requireText(byteRepro.note, "distribution.byteReproducibility.note") },
    uploadWorkflowInstalled: false,
  };
}

function parseCompileRecipe(
  raw: unknown,
  runtimeCaps: Record<string, unknown>,
  runtimeLaunchFlags: readonly string[],
): ReleaseAssetsManifest["compileRecipe"] {
  const obj = requireObj(raw, "compileRecipe");
  const capabilities = parseCapabilities(obj.capabilities, runtimeCaps);
  const isolationFlags = requireStringArray(obj.isolationFlags, "compileRecipe.isolationFlags");
  assertNoForbiddenFlags(isolationFlags, capabilities.forbiddenFlags);
  if (!sameStringArray(isolationFlags, runtimeLaunchFlags)) {
    failPolicy("compileRecipe.isolationFlags disagree with runtime-config.json launchFlags");
  }
  requireBool(obj.requireVerifiedDenortDigest, true, "compileRecipe.requireVerifiedDenortDigest");
  requireBool(obj.forbidCompileTimeDownload, true, "compileRecipe.forbidCompileTimeDownload");
  requireBool(obj.noDevModulesEmbedded, true, "compileRecipe.noDevModulesEmbedded");
  const startupNeutralization = parseStartupNeutralization(
    obj.startupNeutralization,
    "compileEnvAllowlist",
    "compileRecipe.startupNeutralization",
  );
  if (!startupNeutralization.allowlist.includes("DENORT_BIN")) {
    failPolicy("compileRecipe.startupNeutralization must allowlist DENORT_BIN");
  }
  if (startupNeutralization.allowlist.includes("GH_TOKEN")) {
    failPolicy("compileRecipe.startupNeutralization must not allowlist GH_TOKEN");
  }
  const targetFlag = requireText(obj.targetFlag, "compileRecipe.targetFlag");
  if (targetFlag !== "--target") failPolicy("compileRecipe.targetFlag must be --target");
  const include = requireStringArray(obj.include, "compileRecipe.include");
  if (!sameStringArray(include, ["schema"])) failPolicy('compileRecipe.include must be ["schema"]');
  const denortEnvVar = requireText(obj.denortEnvVar, "compileRecipe.denortEnvVar");
  if (denortEnvVar !== "DENORT_BIN") failPolicy("compileRecipe.denortEnvVar must be DENORT_BIN");
  const naming = requireObj(obj.outputNaming, "compileRecipe.outputNaming");
  return {
    entrypoint: requireText(obj.entrypoint, "compileRecipe.entrypoint"),
    targetFlag,
    include,
    isolationFlags,
    denortEnvVar,
    requireVerifiedDenortDigest: true,
    forbidCompileTimeDownload: true,
    noDevModulesEmbedded: true,
    capabilities,
    startupNeutralization,
    outputNaming: {
      sourceArchive: requireText(naming.sourceArchive, "outputNaming.sourceArchive"),
      platformArchive: requireText(naming.platformArchive, "outputNaming.platformArchive"),
      binaryPathInArchive: requireText(naming.binaryPathInArchive, "outputNaming.binaryPathInArchive"),
      checksumFile: requireText(naming.checksumFile, "outputNaming.checksumFile"),
      provenanceManifest: requireText(naming.provenanceManifest, "outputNaming.provenanceManifest"),
    },
  };
}

function parseSourceLaunch(
  raw: unknown,
  expectedDenoVersion: string,
  expectedEntrypoint: string,
  runtimeLaunchFlags: readonly string[],
  capabilities: ReleaseCapabilitiesSpec,
): ReleaseAssetsManifest["sourceLaunch"] {
  const obj = requireObj(raw, "sourceLaunch");
  requireBool(obj.requiresProvisionedDeno, true, "sourceLaunch.requiresProvisionedDeno");
  const denoVersion = requireText(obj.denoVersion, "sourceLaunch.denoVersion");
  if (denoVersion !== expectedDenoVersion) failPolicy("sourceLaunch.denoVersion disagrees with toolchain.deno.version");
  const entrypoint = requireText(obj.entrypoint, "sourceLaunch.entrypoint");
  if (entrypoint !== expectedEntrypoint) failPolicy("sourceLaunch.entrypoint disagrees with runtime-config.json");
  const startupNeutralization = parseStartupNeutralization(
    obj.startupNeutralization,
    "callerEnvAllowlist",
    "sourceLaunch.startupNeutralization",
  );
  if (startupNeutralization.allowlist.includes("DENORT_BIN")) {
    failPolicy("sourceLaunch.startupNeutralization must not allowlist DENORT_BIN");
  }
  const launchFlags = requireStringArray(obj.launchFlags, "sourceLaunch.launchFlags");
  assertNoForbiddenFlags(launchFlags, capabilities.forbiddenFlags);
  if (!sameStringArray(launchFlags, runtimeLaunchFlags)) {
    failPolicy("sourceLaunch.launchFlags disagree with runtime-config.json launchFlags");
  }
  const permissionFlags = requireStringArray(obj.permissionFlags, "sourceLaunch.permissionFlags");
  assertNoForbiddenFlags(permissionFlags, capabilities.forbiddenFlags);
  if (!sameStringArray(permissionFlags, capabilities.permissionFlags)) {
    failPolicy("sourceLaunch.permissionFlags must match compileRecipe.capabilities.permissionFlags");
  }
  if (obj.missingRuntimeBehavior !== "tool-failure")
    failPolicy("sourceLaunch.missingRuntimeBehavior must be tool-failure");
  return {
    requiresProvisionedDeno: true,
    denoVersion,
    entrypoint,
    startupNeutralization,
    launchFlags,
    capabilityProfileRef: requireText(obj.capabilityProfileRef, "sourceLaunch.capabilityProfileRef"),
    permissionFlags,
    missingRuntimeBehavior: "tool-failure",
  };
}

export function loadReleasePolicy(repoRoot: string): LoadedReleasePolicy {
  const root = resolve(repoRoot);
  const manifestFile = readRegularJsonFile(root, ".superman/release/manifest.json");
  const raw = manifestFile.obj;
  if (raw.schema !== RELEASE_ASSETS_SCHEMA) failPolicy(`unsupported release manifest schema: ${String(raw.schema)}`);
  if (raw.version !== 1) failPolicy(`unsupported release manifest version: ${String(raw.version)}`);
  const productObj = requireObj(raw.product, "product");
  if (productObj.license !== "MIT") failPolicy("product.license must be MIT");
  const licenseFile = requireText(productObj.licenseFile, "product.licenseFile");
  assertSafeRelPath(licenseFile, "product.licenseFile");
  if (licenseFile !== "LICENSE") failPolicy("product.licenseFile must be LICENSE");
  const distribution = parseDistribution(raw.distribution);
  const toolchainObj = requireObj(raw.toolchain, "toolchain");
  const toolAssetsPath = requireText(toolchainObj.toolAssetsPath, "toolchain.toolAssetsPath");
  const toolAssetsFile = readRegularJsonFile(root, toolAssetsPath);
  const denoToolchainAssets = { deno: toolAssetsFile.obj.deno, denort: toolAssetsFile.obj.denort };
  const toolAssetsCheck = validateToolAssets(denoToolchainAssets);
  if (!toolAssetsCheck.ok) failPolicy(`tool-assets.json validation failed: ${toolAssetsCheck.errors.join("; ")}`);
  const denoObj = requireObj(toolchainObj.deno, "toolchain.deno");
  if (denoObj.status !== "accepted") failPolicy("toolchain.deno.status must be accepted");
  const denoChannel = requireText(denoObj.channel, "toolchain.deno.channel");
  if (denoChannel !== "stable") failPolicy("toolchain.deno.channel must be stable");
  const denoVersion = requireText(denoObj.version, "toolchain.deno.version");
  const rtPaths = requireObj(toolchainObj.runtimeManifests, "toolchain.runtimeManifests");
  const runtimeManifests = {
    config: requireText(rtPaths.config, "toolchain.runtimeManifests.config"),
    capabilities: requireText(rtPaths.capabilities, "toolchain.runtimeManifests.capabilities"),
    env: requireText(rtPaths.env, "toolchain.runtimeManifests.env"),
    declaration: requireText(rtPaths.declaration, "toolchain.runtimeManifests.declaration"),
  };
  const verifiedRuntime = verifyRuntimeManifests(root, runtimeManifests, toolAssetsFile.obj);
  const runtimeDenoVersion = requireText(verifiedRuntime.config.denoVersion, "runtime-config.denoVersion");
  const runtimeEntrypoint = requireText(verifiedRuntime.config.entrypoint, "runtime-config.entrypoint");
  const runtimeLaunchFlags = requireStringArray(verifiedRuntime.config.launchFlags, "runtime-config.launchFlags");
  if (runtimeDenoVersion !== denoVersion) failPolicy("runtime-config.json denoVersion disagrees with manifest");
  const { targets, targetsByPlatform } = parseTargets(raw.targets, denoToolchainAssets, denoVersion);
  const allowlist = parseAllowlist(raw.allowlist);
  const compileRecipe = parseCompileRecipe(raw.compileRecipe, verifiedRuntime.capabilities, runtimeLaunchFlags);
  if (compileRecipe.entrypoint !== runtimeEntrypoint)
    failPolicy("compileRecipe.entrypoint disagrees with runtime-config.json");
  const sourceLaunch = parseSourceLaunch(
    raw.sourceLaunch,
    denoVersion,
    runtimeEntrypoint,
    runtimeLaunchFlags,
    compileRecipe.capabilities,
  );
  const provObj = requireObj(raw.provenanceSchema, "provenanceSchema");
  if (provObj.schema !== RELEASE_PROVENANCE_SCHEMA)
    failPolicy(`unsupported provenanceSchema.schema: ${String(provObj.schema)}`);
  requireBool(provObj.uploadAuthorityInBuildJobs, false, "provenanceSchema.uploadAuthorityInBuildJobs");
  const requiredFields = requireStringArray(provObj.requiredFields, "provenanceSchema.requiredFields");
  for (const field of MANDATORY_PROVENANCE_FIELDS) {
    if (!requiredFields.includes(field)) {
      failPolicy(`provenanceSchema.requiredFields is missing mandatory field: ${field}`);
    }
  }
  const platformArtifactFields = requireStringArray(
    provObj.platformArtifactFields,
    "provenanceSchema.platformArtifactFields",
  );
  for (const field of MANDATORY_PLATFORM_ARTIFACT_FIELDS) {
    if (!platformArtifactFields.includes(field)) {
      failPolicy(`provenanceSchema.platformArtifactFields is missing mandatory field: ${field}`);
    }
  }

  const manifest: ReleaseAssetsManifest = {
    schema: RELEASE_ASSETS_SCHEMA,
    version: 1,
    product: {
      name: requireText(productObj.name, "product.name"),
      command: requireText(productObj.command, "product.command"),
      repository: requireText(productObj.repository, "product.repository"),
      license: "MIT",
      licenseFile,
      tagPrefix: requireText(productObj.tagPrefix, "product.tagPrefix"),
    },
    distribution,
    toolchain: {
      toolAssetsPath,
      deno: {
        version: denoVersion,
        channel: denoChannel,
        status: "accepted",
        releaseTag: requireText(denoObj.releaseTag, "toolchain.deno.releaseTag"),
        sourceCommit: requireText(denoObj.sourceCommit, "toolchain.deno.sourceCommit"),
        reviewedRecord: requireText(denoObj.reviewedRecord, "toolchain.deno.reviewedRecord"),
      },
      runtimeManifests,
    },
    targets,
    allowlist,
    sourceLaunch,
    compileRecipe,
    provenanceSchema: {
      schema: RELEASE_PROVENANCE_SCHEMA,
      uploadAuthorityInBuildJobs: false,
      requiredFields,
      platformArtifactFields,
    },
  };
  return {
    manifest,
    manifestSha256: manifestFile.sha256,
    toolAssetsSha256: toolAssetsFile.sha256,
    runtimeManifestDigests: verifiedRuntime.digests,
    targetsByPlatform,
  };
}
