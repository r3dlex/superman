// Public contract and G4 policy process suite for `spec/superman-v0-release-assets`
// (spec §5.10, §12, §12.1, §12.2, §17; ADR 0006, ADR 0016; ticket 33 prerequisite).
//
// Verifies the adopted MIT LICENSE, GC08 package.json metadata, accepted Deno 2.9.9
// compiler/denort SHA-256 pins in tool-assets.json against Ticket 06's GC05
// `validateToolAssets` / `assertToolAssetAllowed` validator, the concrete release
// allowlist, compile recipe, Q23 capability profile, Q24 startup neutralization,
// and provenance schema in `.superman/release/manifest.json`, and G4 enforcement
// through the real Deno `.superman/deno-bootstrap/pr-policy.ts` process boundary.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../../src/config.ts";
import { assertToolAssetAllowed, validateToolAssets } from "../../../src/gates/toolAssets.ts";
import { fixtureEnvironment, runOwned } from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, DENO_PERMISSIONS } from "../exec.ts";

const repository = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const policyPath = realpathSync(join(repository, ".superman/deno-bootstrap/pr-policy.ts"));
const toolAssetsPath = join(repository, ".superman/ci/tool-assets.json");
const releaseManifestPath = join(repository, ".superman/release/manifest.json");
const runtimeCapabilitiesPath = join(repository, ".superman/deno-bootstrap/runtime-capabilities.json");
const supermanConfigPath = join(repository, "superman.config.json");
const packageJsonPath = join(repository, "package.json");
const licensePath = join(repository, "LICENSE");
const isolated = fixtureEnvironment();

const BLANKET_LONG = ["--allow", "all"].join("-");
const BLANKET_SHORT = ["-", "A"].join("");

const EXPECTED_DENO_COMMIT = "2dd4b99cebf52880ce1a8549fb4bdb2b5850335f";
const EXPECTED_REVIEWED_RECORD = ".scratch/tool-pins-2026-12/deno-2.9.9-artifact-candidate.md";

const EXPECTED_TARGETS = {
  "darwin-arm64": {
    denoTarget: "aarch64-apple-darwin",
    denoZip: "09a92f9c78ae8f6215631156dd5585f038aa81f9e20d185d6f8a7dcfe925e17f",
    denoBin: "ae2721a7c8ab143131475fe3c28f36ac8b8a0fc0570821cb441e39e2f9e7f98d",
    denortZip: "ca4d63d5638b6b6720d9248fb2d6e9fbf544fb85bc4c40857da64cf53f019ea4",
    denortBin: "eb4c77a3f37f09d48aa05f038d46b19dc8adc81086e262b0dcc68232a711f3ad",
    minos: "12.0",
    nativeRunnerLabels: ["self-hosted", "macOS", "ARM64", "r3dlex-org"],
  },
  "linux-x64": {
    denoTarget: "x86_64-unknown-linux-gnu",
    denoZip: "96d071a7efe3104f3aab665ea4cfd7be8268a9b0e1ecdb4648b0108da91dd909",
    denoBin: "db2a5857522380eb5181819a52be76d0d2dec03145873e0da95a322bf9ebd730",
    denortZip: "9cbcc94e9b9bd69f03fe3bd5dbfe337bca29b9a9b9431b2afc59bc6c66c2f53e",
    denortBin: "9c27f5ffb896967d3d821f00919dbab24baa41442fbaacec8e3c506350dc69cf",
    kernelAbiNote: "3.2.0",
    glibc: "GLIBC_2.27",
    nativeRunnerLabels: ["self-hosted", "Linux", "X64", "r3dlex-org"],
  },
  "linux-arm64": {
    denoTarget: "aarch64-unknown-linux-gnu",
    denoZip: "038787cef2029b4c8260abfea17bbfd7b7af2d62e023d4d629d0006848c36df1",
    denoBin: "f09244447cc8b457198f4979fd1533b7ad6d65816ac5260aecbe8d1d508e12a5",
    denortZip: "9af1edf47e824331954b4032a7d6496ab9d80c68216869ab5cfb90c14f0ce91f",
    denortBin: "4b76d4f47dd356eaf749e55f71d45aca7aeff214f86d35cb8357b9d8e76a4447",
    kernelAbiNote: "3.7.0",
    glibc: "GLIBC_2.27",
    nativeRunnerLabels: ["self-hosted", "Linux", "ARM64", "r3dlex-linux-arm64"],
  },
} as const;

type PlatformKey = keyof typeof EXPECTED_TARGETS;

function explicitDeno(): string {
  const binary = process.env.SUPERMAN_DENO_BIN;
  if (!binary) throw new Error("explicit Deno path is required");
  if (binary === process.execPath) throw new Error("Node is not a Deno launch fallback");
  return binary;
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function readJson<T>(path: string): T {
  assert.equal(existsSync(path), true, `expected file to exist: ${path}`);
  assert.equal(lstatSync(path).isFile(), true, `expected regular file: ${path}`);
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function policyFixture(t: TestContext, branch: string, options: { omitPackageLicense?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "superman-release-assets-g4-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const res = runOwned("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      env: isolated,
      encoding: "utf8",
      shell: false,
      timeout: 30_000,
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const basePkg = readJson<Record<string, unknown>>(packageJsonPath);
  if (options.omitPackageLicense) delete basePkg.license;

  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Release Assets Fixture");
  git("config", "user.email", "fixture@example.invalid");
  write(".scratch/demo/spec.md", "# Approved spec\n");
  write(".scratch/demo/issues/01-task.md", "# Ticket\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n");
  write("CODEOWNERS", "* @br4vesirrobin\n");
  write("LICENSE", "MIT License\n");
  write(".superman/release/manifest.json", '{"version":1}\n');
  write("superman.config.json", readFileSync(supermanConfigPath, "utf8"));
  write("package.json", `${JSON.stringify(basePkg, null, 2)}\n`);
  git("add", "--all");
  git("commit", "--quiet", "-m", "approved base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("switch", "--quiet", "-c", branch);
  return {
    root,
    write,
    git,
    check(commit = true) {
      if (commit) {
        git("add", "--all");
        git("commit", "--quiet", "--allow-empty", "-m", "candidate");
      }
      const res = runOwned(explicitDeno(), ["run", ...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS, policyPath], {
        cwd: root,
        env: {
          ...isolated,
          HEAD_REF: branch,
          BASE_REF: "main",
          ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
          ...(process.env.DENO_DIR ? { DENO_DIR: process.env.DENO_DIR } : {}),
        },
        encoding: "utf8",
        shell: false,
        timeout: 30_000,
      });
      assert.ifError(res.error);
      return { status: res.status, output: `${res.stdout}${res.stderr}` };
    },
  };
}

test("root LICENSE is a regular MIT license file and package.json keeps GC08 private non-npm metadata", () => {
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

  const pkg = readJson<Record<string, unknown>>(packageJsonPath);
  assert.equal(pkg.private, true);
  assert.equal(pkg.license, "MIT");
  assert.deepEqual(pkg.dependencies, {});
  for (const forbiddenField of ["publishConfig", "bin", "files", "main", "exports", "imports"]) {
    assert.equal(Object.hasOwn(pkg, forbiddenField), false, `package.json must not declare ${forbiddenField} (GC08)`);
  }
  const scripts = (pkg.scripts ?? {}) as Record<string, unknown>;
  for (const forbiddenScript of ["prepublish", "prepublishOnly", "publish", "postpublish"]) {
    assert.equal(
      Object.hasOwn(scripts, forbiddenScript),
      false,
      `package.json must not declare scripts.${forbiddenScript}`,
    );
  }
});

test("tool-assets.json pins accepted Deno 2.9.9 compiler and denort digests conforming to GC05 validateToolAssets", () => {
  type PlatformPin = { target?: string; url: string; sha256: string; binarySha256: string };
  type ToolEntry = {
    version: string;
    status?: string;
    approval?: string;
    sourceCommit?: string;
    digests?: Array<{ name: string; path: string; sha256: string }>;
  } & Partial<Record<PlatformKey, PlatformPin>>;

  const assets = readJson<{ deno?: ToolEntry; denort?: ToolEntry }>(toolAssetsPath);
  assert.ok(assets.deno, "tool-assets.json missing deno entry");
  assert.ok(assets.denort, "tool-assets.json missing denort entry");

  // GC05 validation via Ticket 06's authoritative src/gates/toolAssets.ts validator.
  const validated = validateToolAssets({ deno: assets.deno, denort: assets.denort });
  assert.deepEqual(validated, { ok: true, errors: [] });

  for (const [label, entry] of [
    ["deno", assets.deno],
    ["denort", assets.denort],
  ] as const) {
    assert.equal(entry.version, "2.9.9", `${label}.version must be 2.9.9`);
    assert.equal(entry.status, "accepted", `${label}.status must be accepted (GC05)`);
    assert.equal(
      typeof entry.approval === "string" && entry.approval.includes(EXPECTED_REVIEWED_RECORD),
      true,
      `${label}.approval must name the reviewed candidate record`,
    );
    assert.equal(entry.sourceCommit, EXPECTED_DENO_COMMIT, `${label}.sourceCommit mismatch`);
    for (const disallowedKey of ["channel", "releaseTag", "reviewedRecord"]) {
      assert.equal(
        Object.hasOwn(entry, disallowedKey),
        false,
        `${label}.${disallowedKey} is outside GC05 METADATA_KEYS`,
      );
    }
  }

  for (const [platform, expected] of Object.entries(EXPECTED_TARGETS) as Array<
    [PlatformKey, (typeof EXPECTED_TARGETS)[PlatformKey]]
  >) {
    const denoPin: PlatformPin | undefined = assets.deno[platform];
    assert.ok(denoPin, `tool-assets.json missing deno.${platform}`);
    assert.equal(
      denoPin.url,
      `https://github.com/denoland/deno/releases/download/v2.9.9/deno-${expected.denoTarget}.zip`,
    );
    assert.equal(denoPin.sha256, expected.denoZip);
    assert.equal(denoPin.binarySha256, expected.denoBin);

    const denortPin: PlatformPin | undefined = assets.denort[platform];
    assert.ok(denortPin, `tool-assets.json missing denort.${platform}`);
    assert.equal(denortPin.target, expected.denoTarget);
    assert.equal(
      denortPin.url,
      `https://github.com/denoland/deno/releases/download/v2.9.9/denort-${expected.denoTarget}.zip`,
    );
    assert.equal(denortPin.sha256, expected.denortZip);
    assert.equal(denortPin.binarySha256, expected.denortBin);

    for (const tool of ["deno", "denort"] as const) {
      const admitted = assertToolAssetAllowed({ deno: assets.deno, denort: assets.denort }, tool, platform, {
        legKind: "required",
      });
      assert.equal(admitted.ok, true, `required leg must admit accepted ${tool}.${platform}`);
      if (admitted.ok) {
        assert.equal(admitted.status, "accepted");
        assert.equal(admitted.version, "2.9.9");
      }
    }
  }

  const digests = assets.deno.digests ?? [];
  assert.equal(digests.length, 4);
  for (const digest of digests) {
    const target = resolve(repository, digest.path);
    assert.equal(sha256(readFileSync(target)), digest.sha256, `runtime manifest digest mismatch for ${digest.name}`);
  }
});

test("release manifest binds targets, Ticket 10 allowlist, compile recipe, Q23 capabilities, Q24 startup neutralization, and provenance schema", () => {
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
  };

  assert.equal(
    existsSync(join(repository, ".github/workflows/release.yml")),
    false,
    "release.yml belongs to ticket 11 spec/superman-v0-release, not spec/superman-v0-release-assets",
  );

  const manifest = readJson<ReleaseManifest>(releaseManifestPath);
  const assets = readJson<{
    deno: Record<PlatformKey, { url: string; sha256: string; binarySha256: string }>;
    denort: Record<PlatformKey, { url: string; sha256: string; binarySha256: string }>;
  }>(toolAssetsPath);
  const capabilities = readJson<{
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

  assert.deepEqual(manifest.distribution.channels, ["github-release-source", "github-release-binary"]);
  assert.equal(manifest.distribution.npmDistribution, false);
  assert.equal(manifest.distribution.jsrDistribution, false);
  assert.equal(manifest.distribution.nodeFallback, false);
  assert.equal(manifest.distribution.controlledHookRequiresDeno, true);
  assert.equal(manifest.distribution.externalGateToolsRequired, true);
  assert.equal(manifest.distribution.signing.claimed, false);
  assert.equal(manifest.distribution.byteReproducibility.claimed, false);
  assert.equal(manifest.distribution.uploadWorkflowInstalled, false);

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

  // Allowlist alignment with §12 / §12.1 and Ticket 10's src/release-tree.ts.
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

  // Compile recipe + Ticket 02 carried --include schema + Q23 capabilities + Q24 startup neutralization.
  const recipe = manifest.compileRecipe;
  assert.equal(recipe.entrypoint, "src/main.ts");
  assert.equal(recipe.targetFlag, "--target");
  assert.deepEqual(recipe.include, ["schema"]);
  assert.deepEqual(recipe.isolationFlags, [...DENO_LAUNCH_FLAGS]);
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
      `missing Q23 broaderGrantReasons.${key}`,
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

  // Runtime sourceLaunch env policy is distinct from compile-only env policy.
  assert.equal(manifest.sourceLaunch.requiresProvisionedDeno, true);
  assert.equal(manifest.sourceLaunch.denoVersion, "2.9.9");
  assert.equal(manifest.sourceLaunch.entrypoint, "src/main.ts");
  assert.equal(manifest.sourceLaunch.startupNeutralization.mechanism, "env-i-allowlist");
  assert.equal(manifest.sourceLaunch.startupNeutralization.launcher, "/usr/bin/env");
  assert.deepEqual(manifest.sourceLaunch.startupNeutralization.launcherArgs, ["-i"]);
  assert.equal(manifest.sourceLaunch.startupNeutralization.neutralizedBeforeDenoEntry, true);
  assert.equal(
    manifest.sourceLaunch.startupNeutralization.runtimeEnvManifestRef,
    ".superman/deno-bootstrap/runtime-env.json",
  );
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
  assert.deepEqual(manifest.sourceLaunch.launchFlags, [...DENO_LAUNCH_FLAGS]);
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

test("G4 pr-policy and superman.config.json allow release assets on spec PRs and protect them against ticket PRs", (t) => {
  const loaded = loadConfig(repository);
  assert.deepEqual(loaded.errors, [], "superman.config.json must validate against schema/config.v1.json");
  assert.ok(loaded.config, "loadConfig must return the validated config");

  const cfg = loaded.config;
  assert.equal(cfg.paths.protected.includes("LICENSE"), true, "superman.config.json must protect LICENSE");
  assert.equal(
    cfg.paths.protected.includes(".superman/release/**"),
    true,
    "superman.config.json must protect .superman/release/**",
  );
  const pkgProtected = cfg.paths.protectedFields.find((entry) => entry.file === "package.json");
  assert.ok(pkgProtected, "superman.config.json must declare package.json protectedFields");
  for (const pointer of ["/private", "/license", "/publishConfig"]) {
    assert.equal(
      pkgProtected.pointers.includes(pointer),
      true,
      `superman.config.json must protect package.json ${pointer}`,
    );
  }

  // Spec PR may update LICENSE, .superman/release/manifest.json, and package.json license.
  const specRepo = policyFixture(t, "spec/demo-release-assets", { omitPackageLicense: true });
  specRepo.write("LICENSE", "MIT License\n\nCopyright (c) 2026 André Burgstahler (r3dlex)\n");
  specRepo.write(".superman/release/manifest.json", '{"version":1,"updated":true}\n');
  const specPkg = readJson<Record<string, unknown>>(packageJsonPath);
  specPkg.license = "MIT";
  specRepo.write("package.json", `${JSON.stringify(specPkg, null, 2)}\n`);
  const specRes = specRepo.check();
  assert.equal(specRes.status, 0, specRes.output);
  assert.match(specRes.output, /^changed files: 3$/mu);

  // Ticket PR modifying LICENSE is refused by G4.
  const ticketLicense = policyFixture(t, "ticket/demo-01");
  ticketLicense.write("LICENSE", "Apache-2.0\n");
  const licenseRes = ticketLicense.check();
  assert.equal(licenseRes.status, 1, licenseRes.output);
  assert.match(licenseRes.output, /::error file=LICENSE::G4: ticket PRs may not touch protected paths/u);

  // Ticket PR adding case alias `license` into the Git tree is refused by G4 on every OS.
  const ticketAlias = policyFixture(t, "ticket/demo-01");
  const blob = ticketAlias.git("rev-parse", "HEAD:LICENSE").trim();
  ticketAlias.git("rm", "--cached", "--quiet", "LICENSE");
  ticketAlias.git("update-index", "--add", "--cacheinfo", `100644,${blob},license`);
  ticketAlias.git("commit", "--quiet", "-m", "lowercase license alias");
  const aliasRes = ticketAlias.check(false);
  assert.equal(aliasRes.status, 1, aliasRes.output);
  assert.match(aliasRes.output, /::error file=license::G4: Case\/Unicode alias of a protected policy path/u);

  // Ticket PR adding case alias `codeowners` into the Git tree is refused by G4 on every OS.
  const ticketCodeownersAlias = policyFixture(t, "ticket/demo-01");
  const codeownersBlob = ticketCodeownersAlias.git("rev-parse", "HEAD:CODEOWNERS").trim();
  ticketCodeownersAlias.git("rm", "--cached", "--quiet", "CODEOWNERS");
  ticketCodeownersAlias.git("update-index", "--add", "--cacheinfo", `100644,${codeownersBlob},codeowners`);
  ticketCodeownersAlias.git("commit", "--quiet", "-m", "lowercase codeowners alias");
  const codeownersAliasRes = ticketCodeownersAlias.check(false);
  assert.equal(codeownersAliasRes.status, 1, codeownersAliasRes.output);
  assert.match(
    codeownersAliasRes.output,
    /::error file=codeowners::G4: Case\/Unicode alias of a protected policy path/u,
  );

  // Ticket PR modifying .superman/release/manifest.json is refused by G4.
  const ticketManifest = policyFixture(t, "ticket/demo-01");
  ticketManifest.write(".superman/release/manifest.json", '{"version":2}\n');
  const manifestRes = ticketManifest.check();
  assert.equal(manifestRes.status, 1, manifestRes.output);
  assert.match(
    manifestRes.output,
    /::error file=\.superman\/release\/manifest\.json::G4: ticket PRs may not touch protected paths/u,
  );

  // Ticket PR tampering with package.json /private, /license, or /publishConfig is refused by G4.
  const ticketPkg = policyFixture(t, "ticket/demo-01");
  const mutatedPkg = readJson<Record<string, unknown>>(packageJsonPath);
  mutatedPkg.private = false;
  mutatedPkg.license = "UNLICENSED";
  mutatedPkg.publishConfig = { access: "public" };
  ticketPkg.write("package.json", `${JSON.stringify(mutatedPkg, null, 2)}\n`);
  const pkgRes = ticketPkg.check();
  assert.equal(pkgRes.status, 1, pkgRes.output);
  assert.match(pkgRes.output, /Protected field \/private/u);
  assert.match(pkgRes.output, /Protected field \/license/u);
  assert.match(pkgRes.output, /Protected field \/publishConfig/u);
});
