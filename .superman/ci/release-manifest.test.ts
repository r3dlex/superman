import assert from "node:assert/strict";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { readRegularJson } from "./raw-fixture.ts";

const RUNTIME_ENV_MANIFEST = ".superman/deno-bootstrap/runtime-env.json";
const RUNTIME_CAPABILITIES_MANIFEST = ".superman/deno-bootstrap/runtime-capabilities.json";

const repository = realpathSync(resolve(import.meta.dirname, "../.."));
const toolAssetsPath = join(repository, ".superman/ci/tool-assets.json");
const releaseManifestPath = join(repository, ".superman/release/manifest.json");
const runtimeCapabilitiesPath = join(repository, RUNTIME_CAPABILITIES_MANIFEST);
const packageJsonPath = join(repository, "package.json");
const rootPluginPath = join(repository, "plugin.json");
const licensePath = join(repository, "LICENSE");

const DENO_LAUNCH_FLAGS = ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"];
const BLANKET_LONG = ["--allow", "all"].join("-");
const BLANKET_SHORT = ["-", "A"].join("");

const EXPECTED_DENO_COMMIT = "2dd4b99cebf52880ce1a8549fb4bdb2b5850335f";
const EXPECTED_REVIEWED_RECORD = ".scratch/tool-pins-2026-12/deno-2.9.9-artifact-candidate.md";

const EXPECTED_TARGETS = {
  "darwin-arm64": {
    denoTarget: "aarch64-apple-darwin",
    minos: "12.0",
    nativeRunnerLabels: ["self-hosted", "macOS", "ARM64", "r3dlex-org"],
  },
  "linux-x64": {
    denoTarget: "x86_64-unknown-linux-gnu",
    kernelAbiNote: "3.2.0",
    glibc: "GLIBC_2.27",
    nativeRunnerLabels: ["self-hosted", "Linux", "X64", "r3dlex-org"],
  },
  "linux-arm64": {
    denoTarget: "aarch64-unknown-linux-gnu",
    kernelAbiNote: "3.7.0",
    glibc: "GLIBC_2.27",
    nativeRunnerLabels: ["self-hosted", "Linux", "ARM64", "r3dlex-linux-arm64"],
  },
} as const;

type PlatformKey = keyof typeof EXPECTED_TARGETS;

test("root LICENSE is a regular MIT license file and package.json declares the reviewed publishable superman-ai launcher metadata", () => {
  assert.equal(existsSync(licensePath), true, "root LICENSE is missing");
  const stat = lstatSync(licensePath);
  assert.equal(stat.isSymbolicLink(), false, "LICENSE must not be a symlink");
  assert.equal(stat.isFile(), true, "LICENSE must be a regular file");
  const licenseText = readFileSync(licensePath, "utf8");
  const expectedMitLicense = [
    "MIT License",
    "",
    "Copyright (c) 2026 André Burgstahler (r3dlex)",
    "",
    "Permission is hereby granted, free of charge, to any person obtaining a copy",
    'of this software and associated documentation files (the "Software"), to deal',
    "in the Software without restriction, including without limitation the rights",
    "to use, copy, modify, merge, publish, distribute, sublicense, and/or sell",
    "copies of the Software, and to permit persons to whom the Software is",
    "furnished to do so, subject to the following conditions:",
    "",
    "The above copyright notice and this permission notice shall be included in all",
    "copies or substantial portions of the Software.",
    "",
    'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
    "IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,",
    "FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE",
    "AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER",
    "LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,",
    "OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE",
    "SOFTWARE.",
    "",
  ].join("\n");
  assert.equal(licenseText, expectedMitLicense, "root LICENSE must match the canonical 21-line SPDX MIT License");

  const rootPlugin = readRegularJson<{ version: string }>(rootPluginPath);
  const pkg = readRegularJson<Record<string, unknown>>(packageJsonPath);
  assert.equal(pkg.name, "superman-ai");
  assert.equal(pkg.version, rootPlugin.version);
  assert.equal(Object.hasOwn(pkg, "private"), false, "publishable package.json must omit private");
  assert.equal(pkg.license, "MIT");
  assert.deepEqual(pkg.author, { name: "r3dlex" });
  assert.equal(pkg.type, "module");
  assert.deepEqual(pkg.engines, { node: ">=26" });
  assert.deepEqual(pkg.bin, { superman: "bin/superman.mjs" });
  assert.deepEqual(pkg.exports, { "./package.json": "./package.json" });
  assert.deepEqual(pkg.files, ["LICENSE", "README.md", "bin/superman.mjs"]);
  assert.deepEqual(pkg.publishConfig, { access: "public", provenance: true });
  assert.equal(
    Object.hasOwn(pkg, "optionalDependencies"),
    false,
    "repository package.json must omit optionalDependencies (emitted only in assembled npm tarballs)",
  );
  assert.deepEqual(pkg.dependencies, {});
  assert.equal(Object.hasOwn(pkg, "peerDependencies"), false);
  for (const forbiddenField of ["main", "imports"]) {
    assert.equal(Object.hasOwn(pkg, forbiddenField), false, `package.json must not declare ${forbiddenField}`);
  }
  const scripts = (pkg.scripts ?? {}) as Record<string, unknown>;
  for (const forbiddenScript of [
    "preinstall",
    "install",
    "postinstall",
    "preprepare",
    "prepare",
    "postprepare",
    "prepublish",
    "prepublishOnly",
    "publish",
    "postpublish",
    "prepack",
    "postpack",
    "dependencies",
  ]) {
    assert.equal(
      Object.hasOwn(scripts, forbiddenScript),
      false,
      `package.json must not declare scripts.${forbiddenScript}`,
    );
  }
});

test("release manifest binds targets, archive allowlist, compile recipe, compile capabilities, startup neutralization, and provenance schema", () => {
  type TargetSpec = {
    platform: PlatformKey;
    denoTarget: string;
    binaryName: string;
    archiveNameTemplate: string;
    deno: { archiveName: string; url: string; sha256: string; binarySha256: string };
    denort: { archiveName: string; url: string; sha256: string; binarySha256: string };
    minimumOs: Record<string, unknown>;
    nativeRunnerLabels: string[];
  };
  type ReleaseManifest = {
    schema: string;
    version: number;
    product: {
      name: string;
      command: string;
      repository: string;
      license: string;
      licenseFile: string;
      copyright: string;
      tagPrefix: string;
    };
    distribution: {
      channels: string[];
      npmDistribution: boolean;
      jsrDistribution: boolean;
      nodeFallback: boolean;
      controlledHookRequiresDeno: boolean;
      externalGateToolsRequired: boolean;
      signing: { claimed: boolean; status: string };
      byteReproducibility: { claimed: boolean };
      uploadWorkflowInstalled: boolean;
    };
    toolchain: {
      toolAssetsPath: string;
      deno: {
        version: string;
        channel: string;
        status: string;
        releaseTag: string;
        sourceCommit: string;
        reviewedRecord: string;
      };
      runtimeManifests: Record<string, string>;
    };
    targets: TargetSpec[];
    allowlist: {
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
        embeddedVfsReplacesOnDiskHarnessFiles: boolean;
      };
      overlaySkills: {
        allowedNames: string[];
        currentNames: string[];
        canonicalSkillPathTemplate: string;
        forbiddenSkills: string[];
        upstreamPocockPin: string;
        upstreamPocockVendored: boolean;
      };
      forbiddenExclusions: string[];
      pathSafety: {
        forbidSymlinks: boolean;
        forbidTraversal: boolean;
        forbidBackslashes: boolean;
        forbiddenSegments: string[];
      };
    };
    sourceLaunch: {
      requiresProvisionedDeno: boolean;
      denoVersion: string;
      entrypoint: string;
      startupNeutralization: {
        mechanism: string;
        launcher: string;
        launcherArgs: string[];
        neutralizedBeforeDenoEntry: boolean;
        runtimeEnvManifestRef: string;
        callerEnvAllowlist: string[];
        fixedEnv: Record<string, string>;
        forbiddenInheritedEnv: string[];
        distinctionFromCompileEnv: string;
      };
      launchFlags: string[];
      capabilityProfileRef: string;
      permissionFlags: string[];
      missingRuntimeBehavior: string;
    };
    compileRecipe: {
      entrypoint: string;
      targetFlag: string;
      include: string[];
      isolationFlags: string[];
      denortEnvVar: string;
      requireVerifiedDenortDigest: boolean;
      forbidCompileTimeDownload: boolean;
      noDevModulesEmbedded: boolean;
      capabilities: {
        profileRef: string;
        blanketGrantForbidden: boolean;
        allowRead: boolean;
        allowWrite: boolean;
        allowEnv: boolean;
        allowRun: boolean;
        allowNet: string[];
        allowFfi: boolean;
        allowSys: boolean;
        allowImport: boolean;
        permissionFlags: string[];
        forbiddenFlags: string[];
        broaderGrantReasons: Record<string, string>;
        claimsRepositoryLeastPrivilege: boolean;
        claimsFilesystemSandbox: boolean;
        claimsSubprocessSandbox: boolean;
        fixedCompileTimeCeiling: boolean;
      };
      startupNeutralization: {
        mechanism: string;
        launcher: string;
        launcherArgs: string[];
        compileEnvAllowlist: string[];
        fixedEnv: Record<string, string>;
        forbiddenInheritedEnv: string[];
        neutralizedBeforeDenoEntry: boolean;
      };
      outputNaming: Record<string, string>;
    };
    provenanceSchema: {
      schema: string;
      uploadAuthorityInBuildJobs: boolean;
      requiredFields: string[];
      platformArtifactFields: string[];
    };
    npmPackages: {
      schema: string;
      provenanceManifestTemplate: string;
      publicationAuthorityGranted: boolean;
      oidcTrustedPublishingRequired: boolean;
      forbidLifecycleScripts: boolean;
      forbidRuntimeDownloads: boolean;
      forbidRuntimeDependencies: boolean;
      denoBundleExcludedEntries: string[];
      launcher: Record<string, unknown>;
      platformPackages: Record<string, unknown>;
    };
  };

  assert.equal(
    existsSync(join(repository, ".github/workflows/release.yml")),
    false,
    "release.yml must not exist before the release workflow is approved",
  );

  const manifest = readRegularJson<ReleaseManifest>(releaseManifestPath);
  const assets = readRegularJson<{
    deno: Record<PlatformKey, { url: string; sha256: string; binarySha256: string }>;
    denort: Record<PlatformKey, { url: string; sha256: string; binarySha256: string }>;
  }>(toolAssetsPath);
  const capabilities = readRegularJson<{
    blanketGrantForbidden: boolean;
    profiles: {
      forgeCli: { allowRead: boolean; allowWrite: boolean; allowEnv: boolean; allowRun: boolean; allowNet: string[] };
    };
  }>(runtimeCapabilitiesPath);

  assert.equal(manifest.schema, "superman.release-assets/1");
  assert.equal(manifest.version, 1);
  assert.equal(manifest.product.name, "superman");
  assert.equal(manifest.product.command, "superman");
  assert.equal(manifest.product.repository, "r3dlex/superman");
  assert.equal(manifest.product.license, "MIT");
  assert.equal(manifest.product.licenseFile, "LICENSE");
  assert.equal(manifest.product.copyright, "Copyright (c) 2026 André Burgstahler (r3dlex)");
  assert.equal(readFileSync(licensePath, "utf8").includes(manifest.product.copyright), true);
  assert.equal(manifest.product.tagPrefix, "v");

  assert.deepEqual(manifest.distribution.channels, ["github-release-source", "github-release-binary", "npm-cli"]);
  assert.equal(manifest.distribution.npmDistribution, false);
  assert.equal(manifest.distribution.jsrDistribution, false);
  assert.equal(manifest.distribution.nodeFallback, false);
  assert.equal(manifest.distribution.controlledHookRequiresDeno, true);
  assert.equal(manifest.distribution.externalGateToolsRequired, true);
  assert.equal(manifest.distribution.signing.claimed, false);
  assert.equal(manifest.distribution.byteReproducibility.claimed, false);
  assert.equal(manifest.distribution.uploadWorkflowInstalled, false);

  assert.equal(manifest.npmPackages?.schema, "superman.npm-packages/1");
  assert.equal(manifest.npmPackages?.provenanceManifestTemplate, "superman-{version}-npm-packages.json");
  assert.equal(manifest.npmPackages?.publicationAuthorityGranted, false);
  assert.equal(manifest.npmPackages?.oidcTrustedPublishingRequired, true);
  assert.equal(manifest.npmPackages?.forbidLifecycleScripts, true);
  assert.equal(manifest.npmPackages?.forbidRuntimeDownloads, true);
  assert.equal(manifest.npmPackages?.forbidRuntimeDependencies, true);
  assert.deepEqual(manifest.npmPackages?.denoBundleExcludedEntries, ["package.json", "bin/superman.mjs"]);
  assert.deepEqual(manifest.npmPackages?.launcher, {
    packageName: "superman-ai",
    tarballNameTemplate: "superman-ai-{version}.tgz",
    bin: { superman: "bin/superman.mjs" },
    exports: { "./package.json": "./package.json" },
    files: ["LICENSE", "README.md", "bin/superman.mjs"],
    exactEntries: ["LICENSE", "README.md", "bin/superman.mjs", "package.json"],
    minNodeMajor: 26,
    publishConfig: { access: "public", provenance: true },
    optionalDependencies: ["superman-ai-darwin-arm64", "superman-ai-linux-arm64", "superman-ai-linux-x64"],
  });
  assert.deepEqual(manifest.npmPackages?.platformPackages, {
    binaryPath: "superman",
    inheritsPlatformArchiveAllowlist: true,
    exports: { "./package.json": "./package.json" },
    publishConfig: { access: "public", provenance: true },
    targets: [
      {
        platform: "darwin-arm64",
        packageName: "superman-ai-darwin-arm64",
        tarballNameTemplate: "superman-ai-darwin-arm64-{version}.tgz",
        os: ["darwin"],
        cpu: ["arm64"],
      },
      {
        platform: "linux-x64",
        packageName: "superman-ai-linux-x64",
        tarballNameTemplate: "superman-ai-linux-x64-{version}.tgz",
        os: ["linux"],
        cpu: ["x64"],
        libc: ["glibc"],
      },
      {
        platform: "linux-arm64",
        packageName: "superman-ai-linux-arm64",
        tarballNameTemplate: "superman-ai-linux-arm64-{version}.tgz",
        os: ["linux"],
        cpu: ["arm64"],
        libc: ["glibc"],
      },
    ],
  });

  assert.equal(manifest.toolchain.toolAssetsPath, ".superman/ci/tool-assets.json");
  assert.equal(manifest.toolchain.deno.version, "2.9.9");
  assert.equal(manifest.toolchain.deno.channel, "stable");
  assert.equal(manifest.toolchain.deno.status, "accepted");
  assert.equal(manifest.toolchain.deno.releaseTag, "v2.9.9");
  assert.equal(manifest.toolchain.deno.sourceCommit, EXPECTED_DENO_COMMIT);
  assert.equal(manifest.toolchain.deno.reviewedRecord, EXPECTED_REVIEWED_RECORD);
  assert.equal(existsSync(resolve(repository, manifest.toolchain.deno.reviewedRecord)), true);
  for (const manifestPath of Object.values(manifest.toolchain.runtimeManifests)) {
    assert.equal(existsSync(resolve(repository, manifestPath)), true, `missing runtime manifest: ${manifestPath}`);
  }

  assert.deepEqual(
    manifest.targets.map((target) => target.platform),
    ["darwin-arm64", "linux-x64", "linux-arm64"],
  );
  for (const target of manifest.targets) {
    const expected = EXPECTED_TARGETS[target.platform];
    assert.equal(target.denoTarget, expected.denoTarget);
    assert.equal(target.binaryName, "superman");
    assert.deepEqual(target.nativeRunnerLabels, [...expected.nativeRunnerLabels]);
    assert.equal(target.deno.url, assets.deno[target.platform].url);
    assert.equal(target.deno.sha256, assets.deno[target.platform].sha256);
    assert.equal(target.deno.binarySha256, assets.deno[target.platform].binarySha256);
    assert.equal(target.denort.url, assets.denort[target.platform].url);
    assert.equal(target.denort.sha256, assets.denort[target.platform].sha256);
    assert.equal(target.denort.binarySha256, assets.denort[target.platform].binarySha256);
    if (target.platform === "darwin-arm64") {
      assert.equal(target.minimumOs.minos, EXPECTED_TARGETS["darwin-arm64"].minos);
    } else {
      const linuxExpected = EXPECTED_TARGETS[target.platform];
      assert.equal(target.minimumOs.kernelAbiNote, linuxExpected.kernelAbiNote);
      assert.equal(target.minimumOs.highestGlibcSymbol, linuxExpected.glibc);
      assert.equal(target.minimumOs.muslSupported, false);
    }
  }

  const expectedExact = [
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    ".superman/runtime.json",
    ".superman/deno.json",
    "README.md",
    "LICENSE",
  ];
  assert.deepEqual(manifest.allowlist.sourceArchive.exact, expectedExact);
  assert.deepEqual(manifest.allowlist.platformArchive.exact, expectedExact);
  assert.equal(manifest.allowlist.platformArchive.binaryPath, "superman");
  assert.equal(manifest.allowlist.platformArchive.required[0], "superman");
  assert.equal(manifest.allowlist.platformArchive.required.includes("bin/superman"), false);
  assert.equal(manifest.compileRecipe.outputNaming.binaryPathInArchive, "superman");
  assert.equal(manifest.allowlist.platformArchive.embeddedVfsReplacesOnDiskHarnessFiles, false);
  assert.ok(manifest.allowlist.sourceArchive.patterns.includes("src/**/*.ts"));
  assert.ok(manifest.allowlist.sourceArchive.excludePatterns.includes("src/**/*.test.ts"));
  assert.ok(manifest.allowlist.sourceArchive.patterns.includes("schema/*.v1.json"));
  assert.ok(manifest.allowlist.sourceArchive.patterns.includes("skills/<overlay>/**"));
  for (const required of [
    "src/main.ts",
    "schema/config.v1.json",
    "schema/lock.v1.json",
    "schema/receipt.v1.json",
    "schema/hook.v1.json",
    ".superman/runtime.json",
    ".superman/deno.json",
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    "README.md",
    "LICENSE",
  ]) {
    assert.ok(
      manifest.allowlist.sourceArchive.required.includes(required),
      `missing required source file: ${required}`,
    );
  }
  assert.deepEqual(manifest.allowlist.overlaySkills.allowedNames, [
    "ship",
    "adr-rule",
    "wiki-ingest",
    "wiki-lint",
    "plan-critic",
  ]);
  assert.deepEqual(manifest.allowlist.overlaySkills.currentNames, ["ship", "adr-rule"]);
  assert.equal(manifest.allowlist.overlaySkills.canonicalSkillPathTemplate, "skills/<name>/SKILL.md");
  assert.ok(manifest.allowlist.overlaySkills.forbiddenSkills.includes("implement-spec"));
  assert.equal(manifest.allowlist.overlaySkills.upstreamPocockPin, "59db609eb1e18aaf59b63284d0e52255aff0c63c");
  assert.equal(manifest.allowlist.overlaySkills.upstreamPocockVendored, false);
  for (const excluded of [
    "test/**",
    "src/**/*.test.ts",
    ".scratch/**",
    ".archgate/**",
    ".github/**",
    "node_modules/**",
    ".git/**",
    ".claude-plugin/marketplace.json",
    ".agents/plugins/marketplace.json",
    ".github/plugin/marketplace.json",
    ".github/copilot/settings.json",
  ]) {
    assert.ok(
      manifest.allowlist.forbiddenExclusions.includes(excluded),
      `missing forbidden exclusion in release manifest: ${excluded}`,
    );
  }
  assert.deepEqual(manifest.allowlist.pathSafety, {
    forbidSymlinks: true,
    forbidTraversal: true,
    forbidBackslashes: true,
    forbiddenSegments: ["__proto__", "constructor", "prototype", "node_modules", "implement-spec"],
  });

  const recipe = manifest.compileRecipe;
  assert.equal(recipe.entrypoint, "src/main.ts");
  assert.equal(recipe.targetFlag, "--target");
  assert.deepEqual(recipe.include, ["schema"]);
  assert.deepEqual(recipe.isolationFlags, DENO_LAUNCH_FLAGS);
  assert.equal(recipe.denortEnvVar, "DENORT_BIN");
  assert.equal(recipe.requireVerifiedDenortDigest, true);
  assert.equal(recipe.forbidCompileTimeDownload, true);
  assert.equal(recipe.noDevModulesEmbedded, true);

  const cap = recipe.capabilities;
  assert.equal(cap.profileRef, "forgeCli");
  assert.equal(cap.blanketGrantForbidden, true);
  assert.equal(cap.allowRead, capabilities.profiles.forgeCli.allowRead);
  assert.equal(cap.allowWrite, capabilities.profiles.forgeCli.allowWrite);
  assert.equal(cap.allowEnv, capabilities.profiles.forgeCli.allowEnv);
  assert.equal(cap.allowRun, capabilities.profiles.forgeCli.allowRun);
  assert.deepEqual(cap.allowNet, capabilities.profiles.forgeCli.allowNet);
  assert.equal(cap.allowFfi, false);
  assert.equal(cap.allowSys, false);
  assert.equal(cap.allowImport, false);
  assert.deepEqual(cap.permissionFlags, [
    "--allow-read",
    "--allow-write",
    "--allow-env",
    "--allow-run",
    "--allow-net=api.github.com",
  ]);
  assert.equal(cap.permissionFlags.includes(BLANKET_LONG), false);
  assert.equal(cap.permissionFlags.includes(BLANKET_SHORT), false);
  assert.equal(cap.forbiddenFlags.includes(BLANKET_LONG), true);
  assert.equal(cap.forbiddenFlags.includes(BLANKET_SHORT), true);
  for (const key of ["read", "write", "env", "run", "net"]) {
    assert.ok(
      typeof cap.broaderGrantReasons[key] === "string" && cap.broaderGrantReasons[key].length >= 20,
      `missing broaderGrantReasons.${key}`,
    );
  }
  assert.equal(cap.claimsRepositoryLeastPrivilege, false);
  assert.equal(cap.claimsFilesystemSandbox, false);
  assert.equal(cap.claimsSubprocessSandbox, false);
  assert.equal(cap.fixedCompileTimeCeiling, true);

  assert.equal(recipe.startupNeutralization.mechanism, "env-i-allowlist");
  assert.equal(recipe.startupNeutralization.launcher, "/usr/bin/env");
  assert.deepEqual(recipe.startupNeutralization.launcherArgs, ["-i"]);
  assert.equal(recipe.startupNeutralization.neutralizedBeforeDenoEntry, true);
  assert.equal(recipe.startupNeutralization.fixedEnv.DENO_NO_UPDATE_CHECK, "1");
  assert.equal(recipe.startupNeutralization.fixedEnv.DENO_NO_PACKAGE_JSON, "1");
  assert.equal(recipe.startupNeutralization.fixedEnv.DENO_NO_PROMPT, "1");
  assert.ok(recipe.startupNeutralization.compileEnvAllowlist.includes("DENORT_BIN"));
  assert.equal(recipe.startupNeutralization.compileEnvAllowlist.includes("GH_TOKEN"), false);
  assert.ok(recipe.startupNeutralization.forbiddenInheritedEnv.includes("DENO_V8_FLAGS"));
  assert.ok(recipe.startupNeutralization.forbiddenInheritedEnv.includes("DENO_PERMISSION_BROKER_PATH"));

  assert.equal(manifest.sourceLaunch.requiresProvisionedDeno, true);
  assert.equal(manifest.sourceLaunch.denoVersion, "2.9.9");
  assert.equal(manifest.sourceLaunch.entrypoint, "src/main.ts");
  assert.equal(manifest.sourceLaunch.startupNeutralization.mechanism, "env-i-allowlist");
  assert.equal(manifest.sourceLaunch.startupNeutralization.launcher, "/usr/bin/env");
  assert.deepEqual(manifest.sourceLaunch.startupNeutralization.launcherArgs, ["-i"]);
  assert.equal(manifest.sourceLaunch.startupNeutralization.neutralizedBeforeDenoEntry, true);
  assert.equal(manifest.sourceLaunch.startupNeutralization.runtimeEnvManifestRef, RUNTIME_ENV_MANIFEST);
  for (const callerVar of [
    "SUPERMAN_DENO_BIN",
    "GH_TOKEN",
    "GITHUB_SHA",
    "ARCHGATE_BIN",
    "TRIVY_BIN",
    "HEAD_REF",
    "BASE_REF",
    "HEAD_SHA",
    "BASE_SHA",
    "GITHUB_RUN_ID",
    "GITHUB_RUN_ATTEMPT",
    "SUPERMAN_LEG",
    "SUPERMAN_COVERAGE_REPORT",
    "CLAUDE_CONFIG_DIR",
    "TRIVY_CACHE_DIR",
  ]) {
    assert.ok(
      manifest.sourceLaunch.startupNeutralization.callerEnvAllowlist.includes(callerVar),
      `sourceLaunch callerEnvAllowlist must include ${callerVar}`,
    );
  }
  assert.equal(manifest.sourceLaunch.startupNeutralization.callerEnvAllowlist.includes("DENORT_BIN"), false);
  assert.ok(manifest.sourceLaunch.startupNeutralization.forbiddenInheritedEnv.includes("DENORT_BIN"));
  assert.ok(manifest.sourceLaunch.startupNeutralization.forbiddenInheritedEnv.includes("DENO_PERMISSION_BROKER_PATH"));
  assert.ok(manifest.sourceLaunch.startupNeutralization.distinctionFromCompileEnv.length >= 20);
  assert.deepEqual(manifest.sourceLaunch.launchFlags, DENO_LAUNCH_FLAGS);
  assert.equal(manifest.sourceLaunch.capabilityProfileRef, "forgeCli");
  assert.deepEqual(manifest.sourceLaunch.permissionFlags, cap.permissionFlags);
  assert.equal(manifest.sourceLaunch.missingRuntimeBehavior, "tool-failure");

  assert.equal(manifest.provenanceSchema.schema, "superman.release-provenance/1");
  assert.equal(manifest.provenanceSchema.uploadAuthorityInBuildJobs, false);
  for (const field of [
    "schema",
    "version",
    "releaseTag",
    "repository",
    "commitSha",
    "runId",
    "runAttempt",
    "license",
    "sourceArchive",
    "platformArtifacts",
    "sourceMeasurement",
    "trivyScans",
    "signing",
    "byteReproducibility",
    "failures",
    "unknowns",
  ]) {
    assert.ok(manifest.provenanceSchema.requiredFields.includes(field), `missing provenance requiredField: ${field}`);
  }
  for (const field of [
    "platform",
    "denoTarget",
    "archiveFile",
    "archiveSha256",
    "binaryPath",
    "binarySha256",
    "compilerDenoSha256",
    "denortZipSha256",
    "denortBinarySha256",
    "compileArgv",
    "capabilityProfile",
    "embeddedSchemaDigests",
    "onDiskOverlayHashes",
    "nativeConformance",
  ]) {
    assert.ok(
      manifest.provenanceSchema.platformArtifactFields.includes(field),
      `missing provenance platformArtifactField: ${field}`,
    );
  }
});
