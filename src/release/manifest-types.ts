// Type definitions for the adopted release-assets manifest
// (`.superman/release/manifest.json`) and loaded release policy.

export const RELEASE_PLATFORMS = ["darwin-arm64", "linux-x64", "linux-arm64"] as const;
export type ReleasePlatform = (typeof RELEASE_PLATFORMS)[number];
export const RELEASE_ASSETS_SCHEMA = "superman.release-assets/1";
export const RELEASE_PROVENANCE_SCHEMA = "superman.release-provenance/1";
export const REQUIRED_RUNTIME_KEYS = ["config", "capabilities", "env", "declaration"] as const;

export type ToolBinaryPin = {
  archiveName: string;
  url: string;
  sha256: string;
  binarySha256: string;
};

export type ReleaseTargetSpec = {
  platform: ReleasePlatform;
  denoTarget: string;
  binaryName: string;
  archiveNameTemplate: string;
  deno: ToolBinaryPin;
  denort: ToolBinaryPin;
  minimumOs: Record<string, unknown>;
  nativeRunnerLabels: string[];
  signingAndQuarantineNote?: string;
};

export type ReleaseStartupNeutralization = {
  mechanism: "env-i-allowlist";
  launcher: string;
  launcherArgs: string[];
  allowlist: string[];
  fixedEnv: Record<string, string>;
  forbiddenInheritedEnv: string[];
  neutralizedBeforeDenoEntry: true;
};

export type ReleaseCapabilitiesSpec = {
  profileRef: string;
  blanketGrantForbidden: true;
  allowRead: boolean;
  allowWrite: boolean;
  allowEnv: boolean;
  allowRun: boolean;
  allowNet: string[];
  allowFfi: false;
  allowSys: false;
  allowImport: false;
  permissionFlags: string[];
  forbiddenFlags: string[];
  broaderGrantReasons: Record<string, string>;
  claimsRepositoryLeastPrivilege: false;
  claimsFilesystemSandbox: false;
  claimsSubprocessSandbox: false;
  fixedCompileTimeCeiling: true;
};

export type ReleaseAllowlistSpec = {
  sourceArchive: {
    archiveNameTemplate: string;
    exact: string[];
    patterns: string[];
    excludePatterns: string[];
    required: string[];
  };
  platformArchive: {
    archiveNameTemplate: string;
    binaryPath: string;
    exact: string[];
    patterns: string[];
    required: string[];
    embeddedVfsReplacesOnDiskHarnessFiles: false;
  };
  overlaySkills: {
    allowedNames: string[];
    currentNames: string[];
    canonicalSkillPathTemplate: string;
    forbiddenSkills: string[];
    upstreamPocockPin: string;
    upstreamPocockVendored: false;
  };
  forbiddenExclusions: string[];
  pathSafety: {
    forbidSymlinks: true;
    forbidTraversal: true;
    forbidBackslashes: true;
    forbiddenSegments: string[];
  };
};

export type ReleaseAssetsManifest = {
  schema: typeof RELEASE_ASSETS_SCHEMA;
  version: 1;
  product: {
    name: string;
    command: string;
    repository: string;
    license: "MIT";
    licenseFile: string;
    tagPrefix: string;
  };
  distribution: {
    channels: string[];
    npmDistribution: false;
    jsrDistribution: false;
    nodeFallback: false;
    controlledHookRequiresDeno: true;
    externalGateToolsRequired: true;
    signing: { claimed: false; status: string; note: string };
    byteReproducibility: { claimed: false; note: string };
    uploadWorkflowInstalled: false;
  };
  toolchain: {
    toolAssetsPath: string;
    deno: {
      version: string;
      channel: string;
      status: "accepted";
      releaseTag: string;
      sourceCommit: string;
      reviewedRecord: string;
    };
    runtimeManifests: Record<(typeof REQUIRED_RUNTIME_KEYS)[number], string>;
  };
  targets: ReleaseTargetSpec[];
  allowlist: ReleaseAllowlistSpec;
  sourceLaunch: {
    requiresProvisionedDeno: true;
    denoVersion: string;
    entrypoint: string;
    startupNeutralization: ReleaseStartupNeutralization;
    launchFlags: string[];
    capabilityProfileRef: string;
    permissionFlags: string[];
    missingRuntimeBehavior: "tool-failure";
  };
  compileRecipe: {
    entrypoint: string;
    targetFlag: string;
    include: string[];
    isolationFlags: string[];
    denortEnvVar: string;
    requireVerifiedDenortDigest: true;
    forbidCompileTimeDownload: true;
    noDevModulesEmbedded: true;
    capabilities: ReleaseCapabilitiesSpec;
    startupNeutralization: ReleaseStartupNeutralization;
    outputNaming: {
      sourceArchive: string;
      platformArchive: string;
      binaryPathInArchive: string;
      checksumFile: string;
      provenanceManifest: string;
    };
  };
  provenanceSchema: {
    schema: typeof RELEASE_PROVENANCE_SCHEMA;
    uploadAuthorityInBuildJobs: false;
    requiredFields: string[];
    platformArtifactFields: string[];
  };
};

export type LoadedReleasePolicy = {
  manifest: ReleaseAssetsManifest;
  manifestSha256: string;
  toolAssetsSha256: string;
  runtimeManifestDigests: Record<string, string>;
  targetsByPlatform: Record<ReleasePlatform, ReleaseTargetSpec>;
};
