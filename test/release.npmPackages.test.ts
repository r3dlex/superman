import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, expect, test } from "vitest";
import { sha256Bytes, sha256Hex } from "../src/core/hash.ts";
import { assemblePlatformBundle, assembleSourceBundle, embeddedSchemaDigests } from "../src/release/assemble.ts";
import type { CompiledBinaryRecord } from "../src/release/compile.ts";
import {
  type ConformanceReport,
  REQUIRED_BINARY_CONFORMANCE_CHECKS,
  REQUIRED_SOURCE_CONFORMANCE_CHECKS,
} from "../src/release/conformance.ts";
import {
  type LoadedReleasePolicy,
  loadReleasePolicy,
  RELEASE_PLATFORMS,
  type ReleasePlatform,
} from "../src/release/manifest.ts";
import {
  type AssembledNpmPackage,
  type AssembleNpmReleasePackagesInput,
  assembleNpmReleasePackages,
  NPM_PACKAGES_SCHEMA,
  type NpmPackageFileRecord,
  type NpmPackageSetProvenance,
} from "../src/release/npmPackages.ts";
import {
  buildReleaseProvenance,
  type PlatformArtifactInput,
  validateReleaseProvenance,
} from "../src/release/provenance.ts";
import type { PlatformArtifactProvenance } from "../src/release/provenance-types.ts";
import { decodeTarGz, encodeTarGz, type TarEntry } from "../src/release/tar.ts";
import { NPM_LAUNCHER_BIN_REL_PATH, NPM_PLATFORM_SPECS } from "../src/templates/npmLauncher.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COMMIT_SHA = "c".repeat(40);
const OVERLAY_SKILLS = ["ship", "adr-rule"] as const;
const DEFAULT_LAUNCHER_DESCRIPTION =
  "Human-in-the-loop guardrails for AI coding agents: deterministic merge gates, a human approval on the head SHA, and pinned Matt Pocock skills.";
const DEFAULT_LAUNCHER_KEYWORDS = [
  "ai-agents",
  "code-review",
  "guardrails",
  "claude-code-plugin",
  "codex-plugin",
  "opencode",
  "archgate",
] as const;
const CUSTOM_ROOT_PLUGIN_META = {
  description: "Superman custom root plugin description.",
  keywords: ["custom-root-keyword", "guardrails"],
} as const;
const DEFAULT_ROOT_PLUGIN_META = {
  description: DEFAULT_LAUNCHER_DESCRIPTION,
  keywords: DEFAULT_LAUNCHER_KEYWORDS,
} as const;

const tempDirs: string[] = [];
const suiteTempDirs: string[] = [];

type VerifiedReleaseFixture = {
  version: string;
  policy: LoadedReleasePolicy;
  sourceRoot: string;
  binaryPaths: Record<ReleasePlatform, string>;
  sourceArchive: ReturnType<typeof assembleSourceBundle>;
  platformArchives: Record<ReleasePlatform, ReturnType<typeof assemblePlatformBundle>>;
  provenance: ReturnType<typeof buildReleaseProvenance>;
};

let cachedReleaseFixture: VerifiedReleaseFixture | undefined;

function makeTempDir(prefix: string, bucket: string[] = tempDirs): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  bucket.push(dir);
  return dir;
}

function writeReleasePluginManifests(
  root: string,
  version: string,
  rootMeta: { readonly description: string; readonly keywords: readonly string[] } = DEFAULT_ROOT_PLUGIN_META,
): void {
  mkdirSync(join(root, ".claude-plugin"), { recursive: true });
  mkdirSync(join(root, ".codex-plugin"), { recursive: true });
  const desc = "Superman overlay skills for human-in-the-loop agent guardrails.";
  writeFileSync(
    join(root, "plugin.json"),
    `${JSON.stringify(
      {
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name: "superman",
        version,
        description: rootMeta.description,
        author: { name: "r3dlex" },
        homepage: "https://github.com/r3dlex/superman#readme",
        repository: "https://github.com/r3dlex/superman",
        license: "MIT",
        keywords: [...rootMeta.keywords],
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(root, ".claude-plugin", "plugin.json"),
    `${JSON.stringify(
      {
        name: "superman",
        version,
        description: desc,
        author: { name: "r3dlex" },
        repository: "https://github.com/r3dlex/superman",
        license: "MIT",
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(root, ".codex-plugin", "plugin.json"),
    `${JSON.stringify({ name: "superman", version, description: desc, skills: "./skills/" }, null, 2)}\n`,
  );
}

function makeReleaseSourceTree(version: string, bucket: string[] = tempDirs): string {
  const root = makeTempDir(`superman-npm-src-${version}-`, bucket);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "schema"), { recursive: true });
  mkdirSync(join(root, ".superman"), { recursive: true });
  writeFileSync(join(root, "src", "main.ts"), "export const entry = true;\n");
  writeFileSync(join(root, "src", "version.ts"), `export const RELEASE_VERSION = "${version}";\n`);
  for (const name of ["config", "hook", "lock", "receipt", "vault"]) {
    cpSync(join(REPO_ROOT, "schema", `${name}.v1.json`), join(root, "schema", `${name}.v1.json`));
  }
  for (const skill of OVERLAY_SKILLS) {
    mkdirSync(join(root, "skills", skill), { recursive: true });
    cpSync(join(REPO_ROOT, "skills", skill, "SKILL.md"), join(root, "skills", skill, "SKILL.md"));
  }
  cpSync(join(REPO_ROOT, "README.md"), join(root, "README.md"));
  cpSync(join(REPO_ROOT, "LICENSE"), join(root, "LICENSE"));
  cpSync(join(REPO_ROOT, ".superman", "runtime.json"), join(root, ".superman", "runtime.json"));
  cpSync(join(REPO_ROOT, ".superman", "deno.json"), join(root, ".superman", "deno.json"));
  writeReleasePluginManifests(root, version);
  return root;
}

function validCompileArgv(policy: LoadedReleasePolicy, denoTarget: string): string[] {
  const recipe = policy.manifest.compileRecipe;
  return [
    "/opt/deno",
    "compile",
    ...recipe.isolationFlags,
    "--cached-only",
    recipe.targetFlag,
    denoTarget,
    "--include",
    "schema",
    ...recipe.capabilities.permissionFlags,
    "--output",
    "/tmp/superman",
    recipe.entrypoint,
  ];
}

function makePassingConformance(
  routeKind: "source" | "binary",
  platform: ReleasePlatform,
  schemas: Record<string, string>,
  overlays: Record<string, string>,
): ConformanceReport {
  const ids = routeKind === "source" ? REQUIRED_SOURCE_CONFORMANCE_CHECKS : REQUIRED_BINARY_CONFORMANCE_CHECKS;
  return {
    routeKind,
    platform,
    nativeHostVerified: true,
    ok: true,
    toolFailure: false,
    checks: ids.map((id: string) => ({ id, status: "pass" as const, detail: "ok" })),
    embeddedSchemaDigests: schemas,
    onDiskOverlayHashes: overlays,
    failures: [],
    unknowns: [],
  };
}

function makeCompiledRecord(
  policy: LoadedReleasePolicy,
  platform: ReleasePlatform,
  archive: ReturnType<typeof assemblePlatformBundle>,
  binPath: string,
): CompiledBinaryRecord {
  const target = policy.targetsByPlatform[platform];
  return {
    platform,
    denoTarget: target.denoTarget,
    binaryPath: binPath,
    binarySha256: archive.binarySha256,
    binaryBytes: archive.binaryBytes,
    compilerDenoSha256: target.deno.binarySha256,
    denortZipSha256: target.denort.sha256,
    denortZipVerified: true,
    denortBinarySha256: target.denort.binarySha256,
    compileArgv: validCompileArgv(policy, target.denoTarget),
    capabilityProfile: policy.manifest.compileRecipe.capabilities.profileRef,
    auditedModules: ["src/main.ts"],
    embeddedFilesReport: [],
    embeddedSchemaDigests: archive.schemaDigests,
    byteReproducibilityClaimed: false,
  };
}

function assembleFixturePlatforms(
  policy: LoadedReleasePolicy,
  version: string,
  sourceRoot: string,
  bucket: string[],
): {
  binaryPaths: Record<ReleasePlatform, string>;
  platformArchives: Record<ReleasePlatform, ReturnType<typeof assemblePlatformBundle>>;
  platformInputs: Record<ReleasePlatform, PlatformArtifactInput>;
  trivyScans: Record<string, { status: "pass"; digest: string }>;
} {
  const schemas = embeddedSchemaDigests();
  const binaryPaths = {} as Record<ReleasePlatform, string>;
  const platformArchives = {} as Record<ReleasePlatform, ReturnType<typeof assemblePlatformBundle>>;
  const platformInputs = {} as Record<ReleasePlatform, PlatformArtifactInput>;
  const trivyScans: Record<string, { status: "pass"; digest: string }> = {};
  for (const platform of RELEASE_PLATFORMS) {
    const binPath = join(makeTempDir(`superman-npm-bin-${platform}-`, bucket), "superman");
    writeFileSync(binPath, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(`superman ${version}\n`)});\n`, {
      mode: 0o755,
    });
    binaryPaths[platform] = binPath;
    const archive = assemblePlatformBundle({
      policy,
      version,
      platform,
      sourceRoot,
      binaryPath: binPath,
      overlaySkills: OVERLAY_SKILLS,
      expectedEmbeddedSchemaDigests: schemas,
    });
    platformArchives[platform] = archive;
    trivyScans[archive.archiveFile] = { status: "pass", digest: archive.archiveSha256 };
    platformInputs[platform] = {
      archive,
      compiled: makeCompiledRecord(policy, platform, archive, binPath),
      conformance: makePassingConformance("binary", platform, archive.schemaDigests, archive.overlayHashes),
    };
  }
  return { binaryPaths, platformArchives, platformInputs, trivyScans };
}

function buildVerifiedReleaseFixture(
  policy: LoadedReleasePolicy,
  version = "0.1.0",
  bucket: string[] = tempDirs,
  mutateSourceRoot?: (sourceRoot: string) => void,
): VerifiedReleaseFixture {
  const sourceRoot = makeReleaseSourceTree(version, bucket);
  mutateSourceRoot?.(sourceRoot);
  const sourceArchive = assembleSourceBundle({ policy, version, sourceRoot, overlaySkills: OVERLAY_SKILLS });
  const builtPlats = assembleFixturePlatforms(policy, version, sourceRoot, bucket);
  const trivyScans = {
    [sourceArchive.archiveFile]: { status: "pass" as const, digest: sourceArchive.archiveSha256 },
    ...builtPlats.trivyScans,
  };
  const provenance = buildReleaseProvenance({
    policy,
    version,
    commitSha: COMMIT_SHA,
    workflow: "release-build",
    runId: "42",
    runAttempt: "1",
    sourceArchive,
    sourceConformance: makePassingConformance(
      "source",
      "linux-x64",
      sourceArchive.schemaDigests,
      sourceArchive.overlayHashes,
    ),
    platformInputs: builtPlats.platformInputs,
    sourceMeasurement: {
      status: "pass",
      measuredCommitSha: COMMIT_SHA,
      coverage: { lines: 96, statements: 96, branches: 95, functions: 97 },
      mutation: { score: 100, killed: 25, survived: 0, timeout: 0, noCoverage: 0 },
    },
    trivyScans,
  });
  return {
    version,
    policy,
    sourceRoot,
    binaryPaths: builtPlats.binaryPaths,
    sourceArchive,
    platformArchives: builtPlats.platformArchives,
    provenance,
  };
}

function getReleaseFixture(): VerifiedReleaseFixture {
  if (!cachedReleaseFixture) {
    const policy = loadReleasePolicy(REPO_ROOT);
    cachedReleaseFixture = buildVerifiedReleaseFixture(policy, "0.1.0", suiteTempDirs);
    expect(validateReleaseProvenance(cachedReleaseFixture.provenance, policy)).toMatchObject({
      ok: true,
      releaseReady: true,
    });
  }
  return cachedReleaseFixture;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  cachedReleaseFixture = undefined;
  for (const dir of suiteTempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function expectedContentManifest(pkg: AssembledNpmPackage): string {
  return pkg.files
    .map((f: NpmPackageFileRecord) => `${f.path}\t${f.mode.toString(8).padStart(4, "0")}\t${f.bytes}\t${f.sha256}\n`)
    .join("");
}

test("assembleNpmReleasePackages emits lockstep launcher and platform manifests with zero scripts or runtime deps", () => {
  const release = getReleaseFixture();
  const outDir = join(makeTempDir("superman-npm-stage-"), "nested", "out");
  const assembled = assembleNpmReleasePackages({
    policy: release.policy,
    version: "0.1.0",
    overlaySkills: OVERLAY_SKILLS,
    sourceArchive: release.sourceArchive,
    platformArchives: release.platformArchives,
    provenance: release.provenance,
    expectedCommitSha: COMMIT_SHA,
    outputDir: outDir,
  });
  expect(existsSync(assembled.writtenProvenancePath as string)).toBe(true);
  expect(sha256Hex(readFileSync(assembled.writtenProvenancePath as string))).toBe(assembled.provenanceSha256);
  expect((lstatSync(join(assembled.launcher.stagedDir as string, NPM_LAUNCHER_BIN_REL_PATH)).mode & 0o111) !== 0).toBe(
    true,
  );
  expect((lstatSync(join(assembled.launcher.stagedDir as string, "README.md")).mode & 0o111) === 0).toBe(true);
  expect(assembled.launcher.kind).toBe("launcher");
  expect(Object.hasOwn(assembled.launcher, "platform")).toBe(false);
  expect(assembled.launcher.tarballFile).toBe("superman-ai-0.1.0.tgz");
  expect(assembled.launcher.fileDigests["package.json"]).toBe(assembled.launcher.manifestSha256);
  expect(assembled.launcher.manifest).toEqual({
    name: "superman-ai",
    version: "0.1.0",
    description:
      "Human-in-the-loop guardrails for AI coding agents: deterministic merge gates, a human approval on the head SHA, and pinned Matt Pocock skills.",
    license: "MIT",
    author: { name: "r3dlex" },
    homepage: "https://github.com/r3dlex/superman#readme",
    bugs: { url: "https://github.com/r3dlex/superman/issues" },
    repository: { type: "git", url: "git+https://github.com/r3dlex/superman.git" },
    keywords: ["ai-agents", "code-review", "guardrails", "claude-code-plugin", "codex-plugin", "opencode", "archgate"],
    type: "module",
    bin: { superman: NPM_LAUNCHER_BIN_REL_PATH },
    exports: { "./package.json": "./package.json" },
    files: ["LICENSE", "README.md", NPM_LAUNCHER_BIN_REL_PATH],
    engines: { node: ">=26" },
    publishConfig: { access: "public", provenance: true },
    optionalDependencies: {
      "superman-ai-darwin-arm64": "0.1.0",
      "superman-ai-linux-arm64": "0.1.0",
      "superman-ai-linux-x64": "0.1.0",
    },
  });
  for (const pkg of [assembled.launcher, ...RELEASE_PLATFORMS.map((p: ReleasePlatform) => assembled.platforms[p])]) {
    const typedPkg: AssembledNpmPackage = pkg;
    for (const key of ["private", "scripts", "dependencies", "devDependencies", "peerDependencies"]) {
      expect(Object.hasOwn(typedPkg.manifest, key), `${typedPkg.packageName}:${key}`).toBe(false);
    }
    expect(
      typedPkg.files.every((f: NpmPackageFileRecord) => !f.path.includes("test") && !f.path.endsWith(".ts")),
      typedPkg.packageName,
    ).toBe(true);
  }
});

function expectedPlatformProvenance(
  release: VerifiedReleaseFixture,
  assembled: ReturnType<typeof assembleNpmReleasePackages>,
): NpmPackageSetProvenance["platformPackages"] {
  return RELEASE_PLATFORMS.map((platform: ReleasePlatform) => {
    const spec = NPM_PLATFORM_SPECS[platform];
    const pkg = assembled.platforms[platform];
    const art = release.provenance.platformArtifacts.find(
      (item: PlatformArtifactProvenance) => item.platform === platform,
    ) as PlatformArtifactProvenance;
    return {
      platform,
      denoTarget: art.denoTarget,
      packageName: spec.packageName,
      version: "0.1.0",
      os: spec.os,
      cpu: spec.cpu,
      ...("libc" in spec ? { libc: spec.libc } : {}),
      sourcePlatformArchiveFile: art.archiveFile,
      sourcePlatformArchiveSha256: art.archiveSha256,
      binaryPath: art.binaryPath,
      binarySha256: art.binarySha256,
      binaryBytes: art.binaryBytes,
      compilerDenoSha256: art.compilerDenoSha256,
      denortBinarySha256: art.denortBinarySha256,
      tarballFile: pkg.tarballFile,
      tarballSha256: pkg.tarballSha256,
      tarballBytes: pkg.tarballBytes,
      manifestSha256: pkg.manifestSha256,
      contentManifestSha256: pkg.contentManifestSha256,
      fileDigests: pkg.fileDigests,
    };
  });
}

test("assembleNpmReleasePackages records full provenance for source, canonical assets, launcher, and all 3 platforms", () => {
  const release = getReleaseFixture();
  const assembled = assembleNpmReleasePackages({
    policy: release.policy,
    version: "0.1.0",
    overlaySkills: OVERLAY_SKILLS,
    sourceArchive: release.sourceArchive,
    platformArchives: release.platformArchives,
    provenance: release.provenance,
  });
  expect(Object.hasOwn(assembled, "writtenProvenancePath")).toBe(false);
  const expectedShared = Object.fromEntries(
    Object.entries(release.platformArchives["darwin-arm64"].fileDigests).filter(([k]) => k !== "superman"),
  );
  const prov: NpmPackageSetProvenance = assembled.provenance;
  expect(prov).toEqual({
    schema: NPM_PACKAGES_SCHEMA,
    publicationAuthorityGranted: false,
    oidcTrustedPublishingRequired: true,
    version: "0.1.0",
    releaseTag: "v0.1.0",
    repository: "r3dlex/superman",
    commitSha: COMMIT_SHA,
    sourceTreeSha256: release.sourceArchive.treeSha256,
    releaseManifestSha256: release.policy.manifestSha256,
    toolAssetsSha256: release.policy.toolAssetsSha256,
    runtimeManifestDigests: release.policy.runtimeManifestDigests,
    sourceArchive: {
      archiveFile: release.sourceArchive.archiveFile,
      archiveSha256: release.sourceArchive.archiveSha256,
      archiveBytes: release.sourceArchive.archiveBytes,
    },
    canonicalAssets: {
      schemaDigests: release.sourceArchive.schemaDigests,
      overlayHashes: release.sourceArchive.overlayHashes,
      sharedAssetDigests: expectedShared,
    },
    launcherPackage: {
      packageName: "superman-ai",
      version: "0.1.0",
      tarballFile: "superman-ai-0.1.0.tgz",
      tarballSha256: assembled.launcher.tarballSha256,
      tarballBytes: assembled.launcher.tarballBytes,
      manifestSha256: assembled.launcher.manifestSha256,
      launcherScriptSha256: assembled.launcher.fileDigests[NPM_LAUNCHER_BIN_REL_PATH],
      contentManifestSha256: assembled.launcher.contentManifestSha256,
      optionalDependencies: {
        "superman-ai-darwin-arm64": "0.1.0",
        "superman-ai-linux-arm64": "0.1.0",
        "superman-ai-linux-x64": "0.1.0",
      },
      fileDigests: assembled.launcher.fileDigests,
    },
    platformPackages: expectedPlatformProvenance(release, assembled),
  });
});

function assertPlatformPackageRecord(
  release: VerifiedReleaseFixture,
  platform: ReleasePlatform,
  platPkg: AssembledNpmPackage,
): void {
  const spec = NPM_PLATFORM_SPECS[platform];
  expect(platPkg.kind).toBe("platform");
  expect(platPkg.platform).toBe(platform);
  expect(platPkg.packageName).toBe(spec.packageName);
  const paths = platPkg.files.map((f: NpmPackageFileRecord) => f.path);
  expect(paths).toEqual([...paths].sort());
  expect(platPkg.contentManifest).toBe(expectedContentManifest(platPkg));
  const decodedTar = decodeTarGz(platPkg.tarGz);
  expect(decodedTar.map((e: TarEntry) => e.path)).toEqual(paths.map((p: string) => `package/${p}`));
  expect(platPkg.manifest).toEqual({
    name: spec.packageName,
    version: "0.1.0",
    description: `Compiled superman CLI binary and canonical assets for ${platform}.`,
    license: "MIT",
    author: { name: "r3dlex" },
    homepage: "https://github.com/r3dlex/superman#readme",
    bugs: { url: "https://github.com/r3dlex/superman/issues" },
    repository: { type: "git", url: "git+https://github.com/r3dlex/superman.git" },
    os: [spec.os],
    cpu: [spec.cpu],
    ...("libc" in spec ? { libc: [spec.libc] } : {}),
    exports: { "./package.json": "./package.json" },
    files: Object.keys(release.platformArchives[platform].fileDigests),
    publishConfig: { access: "public", provenance: true },
  });
  expect(platPkg.fileDigests["package.json"]).toBe(platPkg.manifestSha256);
  expect(platPkg.fileDigests.superman).toBe(release.platformArchives[platform].binarySha256);
  expect(platPkg.fileDigests["skills/ship/SKILL.md"]).toBe(release.sourceArchive.fileDigests["skills/ship/SKILL.md"]);
}

test("assembleNpmReleasePackages emits deterministic tarballs, sorted content manifests, and platform asset bindings", () => {
  const release = getReleaseFixture();
  const assembled = assembleNpmReleasePackages({
    policy: release.policy,
    version: "0.1.0",
    overlaySkills: OVERLAY_SKILLS,
    sourceArchive: release.sourceArchive,
    platformArchives: release.platformArchives,
    provenance: release.provenance,
  });
  expect(assembled.launcher.contentManifest.length).toBeGreaterThan(0);
  expect(assembled.launcher.contentManifest).toBe(expectedContentManifest(assembled.launcher));
  for (const platform of RELEASE_PLATFORMS) {
    assertPlatformPackageRecord(release, platform, assembled.platforms[platform]);
  }

  const preExistingEmptyOut = makeTempDir("superman-npm-empty-pkg-dir-");
  mkdirSync(join(preExistingEmptyOut, "packages", "superman-ai"), { recursive: true });
  const second = assembleNpmReleasePackages({
    policy: release.policy,
    version: "0.1.0",
    overlaySkills: OVERLAY_SKILLS,
    sourceArchive: release.sourceArchive,
    platformArchives: release.platformArchives,
    provenance: release.provenance,
    outputDir: preExistingEmptyOut,
  });
  expect(second.provenanceJson).toBe(assembled.provenanceJson);
  expect(second.launcher.tarGz.equals(assembled.launcher.tarGz)).toBe(true);
  for (const platform of RELEASE_PLATFORMS) {
    expect(second.platforms[platform].tarGz.equals(assembled.platforms[platform].tarGz)).toBe(true);
    expect(
      sha256Hex(readFileSync(join(second.platforms[platform].stagedDir as string, "skills", "ship", "SKILL.md"))),
    ).toBe(second.platforms[platform].fileDigests["skills/ship/SKILL.md"]);
  }
});

function policyWithoutRootPlugin(basePolicy: LoadedReleasePolicy): LoadedReleasePolicy {
  const cloned = structuredClone(basePolicy);
  const stripRootPlugin = (paths: readonly string[]): string[] =>
    paths.filter((relPath: string) => relPath !== "plugin.json");
  cloned.manifest.allowlist.sourceArchive.exact = stripRootPlugin(cloned.manifest.allowlist.sourceArchive.exact);
  cloned.manifest.allowlist.sourceArchive.required = stripRootPlugin(cloned.manifest.allowlist.sourceArchive.required);
  cloned.manifest.allowlist.platformArchive.exact = stripRootPlugin(cloned.manifest.allowlist.platformArchive.exact);
  cloned.manifest.allowlist.platformArchive.required = stripRootPlugin(
    cloned.manifest.allowlist.platformArchive.required,
  );
  return cloned;
}

function writeCustomRootPluginManifest(sourceRoot: string): void {
  writeReleasePluginManifests(sourceRoot, "0.1.0", CUSTOM_ROOT_PLUGIN_META);
}

test("assembleNpmReleasePackages falls back to default launcher metadata when root plugin.json is not allowlisted", () => {
  const withoutRootPolicy = policyWithoutRootPlugin(getReleaseFixture().policy);
  const withoutRootFix = buildVerifiedReleaseFixture(
    withoutRootPolicy,
    "0.1.0",
    tempDirs,
    writeCustomRootPluginManifest,
  );
  expect(Object.hasOwn(withoutRootFix.sourceArchive.fileDigests, "plugin.json")).toBe(false);
  const built = assembleNpmReleasePackages({
    policy: withoutRootPolicy,
    version: "0.1.0",
    overlaySkills: OVERLAY_SKILLS,
    sourceArchive: withoutRootFix.sourceArchive,
    platformArchives: withoutRootFix.platformArchives,
    provenance: withoutRootFix.provenance,
  });
  expect(built.launcher.manifest.description).toBe(DEFAULT_LAUNCHER_DESCRIPTION);
  expect(built.launcher.manifest.keywords).toEqual([...DEFAULT_LAUNCHER_KEYWORDS]);
});

test("assembleNpmReleasePackages reads root plugin.json metadata when allowlisted and validates root manifest schema", () => {
  const rootPolicy = policyWithoutRootPlugin(getReleaseFixture().policy);
  rootPolicy.manifest.allowlist.sourceArchive.exact.push("plugin.json");
  rootPolicy.manifest.allowlist.platformArchive.exact.push("plugin.json");
  const rootFix = buildVerifiedReleaseFixture(rootPolicy, "0.1.0", tempDirs, writeCustomRootPluginManifest);
  const built = assembleNpmReleasePackages({
    policy: rootPolicy,
    version: "0.1.0",
    overlaySkills: OVERLAY_SKILLS,
    sourceArchive: rootFix.sourceArchive,
    platformArchives: rootFix.platformArchives,
    provenance: rootFix.provenance,
  });
  expect(built.launcher.manifest.description).toBe(CUSTOM_ROOT_PLUGIN_META.description);
  expect(built.launcher.manifest.keywords).toEqual([...CUSTOM_ROOT_PLUGIN_META.keywords]);

  const decodedRootEntries = decodeTarGz(rootFix.sourceArchive.tarGz).map((entry: TarEntry) =>
    entry.path === "plugin.json"
      ? { ...entry, content: Buffer.from(JSON.stringify({ version: "0.1.0", name: "wrong-name" }), "utf8") }
      : entry,
  );
  const mutatedSrc = rebuildArchiveWithUpdatedMetadata(rootFix.sourceArchive, decodedRootEntries);
  const mutatedProv = structuredClone(rootFix.provenance);
  mutatedProv.sourceTreeSha256 = mutatedSrc.treeSha256;
  mutatedProv.sourceArchive.archiveSha256 = mutatedSrc.archiveSha256;
  mutatedProv.sourceArchive.archiveBytes = mutatedSrc.archiveBytes;
  mutatedProv.trivyScans.artifacts[mutatedSrc.archiveFile] = { status: "pass", digest: mutatedSrc.archiveSha256 };
  expect(() =>
    assembleNpmReleasePackages({
      policy: rootPolicy,
      version: "0.1.0",
      overlaySkills: OVERLAY_SKILLS,
      sourceArchive: mutatedSrc,
      platformArchives: rootFix.platformArchives,
      provenance: mutatedProv,
    }),
  ).toThrow("sourceArchive plugin.json invalid");
});

test("assembleNpmReleasePackages builds strictly from verified release archives and ignores mutated or secret-polluted dev sources", () => {
  const baseline = getReleaseFixture();
  const polluted = buildVerifiedReleaseFixture(baseline.policy, "0.1.0");
  writeFileSync(join(polluted.sourceRoot, "README.md"), "MUTATED DEV SOURCE README\n");
  writeFileSync(join(polluted.sourceRoot, ".env"), "NPM_TOKEN=secret_token\n");
  writeFileSync(join(polluted.sourceRoot, "private.pem"), "-----BEGIN PRIVATE KEY-----\n");
  mkdirSync(join(polluted.sourceRoot, "test"), { recursive: true });
  writeFileSync(join(polluted.sourceRoot, "test", "leak.test.ts"), "leak\n");
  for (const platform of RELEASE_PLATFORMS) {
    writeFileSync(polluted.binaryPaths[platform], "CORRUPTED ON-DISK DEV BINARY\n");
  }

  const built = assembleNpmReleasePackages({
    policy: polluted.policy,
    version: "0.1.0",
    overlaySkills: OVERLAY_SKILLS,
    sourceArchive: polluted.sourceArchive,
    platformArchives: polluted.platformArchives,
    provenance: polluted.provenance,
  });
  expect(built.launcher.fileDigests["README.md"]).toBe(polluted.sourceArchive.fileDigests["README.md"]);
  for (const platform of RELEASE_PLATFORMS) {
    expect(built.platforms[platform].fileDigests.superman).toBe(polluted.platformArchives[platform].binarySha256);
    expect(Object.keys(built.platforms[platform].fileDigests)).not.toContain(".env");
    expect(Object.keys(built.platforms[platform].fileDigests)).not.toContain("private.pem");
  }
});

function baseAssembleInput(): AssembleNpmReleasePackagesInput {
  const release = getReleaseFixture();
  return {
    policy: release.policy,
    version: "0.1.0",
    overlaySkills: OVERLAY_SKILLS,
    sourceArchive: release.sourceArchive,
    platformArchives: release.platformArchives,
    provenance: release.provenance,
    expectedCommitSha: COMMIT_SHA,
  };
}

function rebuildArchiveWithUpdatedMetadata<T extends { tarGz: Buffer; archiveSha256: string; archiveBytes: number }>(
  original: T,
  entries: readonly TarEntry[],
): T & {
  treeSha256: string;
  fileDigests: Record<string, string>;
  schemaDigests: Record<string, string>;
  overlayHashes: Record<string, string>;
} {
  const tarGz = encodeTarGz(entries);
  const byPath = new Map(entries.map((entry: TarEntry) => [entry.path, entry]));
  const sortedEntries = [...byPath.keys()].sort().map((path: string) => byPath.get(path) as TarEntry);
  const fileDigests: Record<string, string> = {};
  const schemaDigests: Record<string, string> = {};
  const overlayHashes: Record<string, string> = {};
  const lines: string[] = [];
  for (const entry of sortedEntries) {
    const digest = sha256Hex(entry.content);
    fileDigests[entry.path] = digest;
    if (/^schema\/[^/]+\.v1\.json$/u.test(entry.path)) schemaDigests[entry.path] = digest;
    if (entry.path.startsWith("skills/")) overlayHashes[entry.path] = sha256Bytes(entry.content);
    lines.push(`${entry.path}\t${digest}\n`);
  }
  return {
    ...original,
    tarGz,
    archiveSha256: sha256Hex(tarGz),
    archiveBytes: tarGz.length,
    treeSha256: sha256Hex(lines.join("")),
    fileDigests,
    schemaDigests,
    overlayHashes,
  };
}

test("assembleNpmReleasePackages refuses invalid versions, overlay skills, commit SHAs, and invalid or unready provenance", () => {
  const release = getReleaseFixture();
  expect(() => assembleNpmReleasePackages({ ...baseAssembleInput(), version: "v0.1.0" })).toThrow(
    "invalid canonical release version",
  );
  expect(() => assembleNpmReleasePackages({ ...baseAssembleInput(), expectedCommitSha: "not-a-sha" })).toThrow(
    "invalid expectedCommitSha",
  );
  expect(() => assembleNpmReleasePackages({ ...baseAssembleInput(), expectedCommitSha: "d".repeat(40) })).toThrow(
    "stale release provenance commit",
  );
  expect(() => assembleNpmReleasePackages({ ...baseAssembleInput(), overlaySkills: [] })).toThrow(
    "overlaySkills must be non-empty",
  );
  expect(() => assembleNpmReleasePackages({ ...baseAssembleInput(), overlaySkills: ["Implement-Spec"] })).toThrow(
    "not permitted",
  );
  const conflictingPolicy = structuredClone(release.policy);
  conflictingPolicy.manifest.allowlist.overlaySkills.forbiddenSkills.push("another-forbidden-skill");
  conflictingPolicy.manifest.allowlist.overlaySkills.allowedNames.push("Implement-Spec");
  expect(() =>
    assembleNpmReleasePackages({
      ...baseAssembleInput(),
      policy: conflictingPolicy,
      overlaySkills: ["Implement-Spec"],
    }),
  ).toThrow("not permitted");
  expect(() => assembleNpmReleasePackages({ ...baseAssembleInput(), overlaySkills: ["unknown-skill"] })).toThrow(
    "not permitted",
  );
  expect(() => assembleNpmReleasePackages({ ...baseAssembleInput(), overlaySkills: ["ship", "ship"] })).toThrow(
    "duplicate overlay skill",
  );

  const unreadyProv = structuredClone(release.provenance);
  unreadyProv.unknowns.push("pending trivy scan");
  expect(() => assembleNpmReleasePackages({ ...baseAssembleInput(), provenance: unreadyProv })).toThrow(
    "not verified and release-ready",
  );
  const invalidProv = structuredClone(release.provenance);
  (invalidProv as unknown as { license: string }).license = "GPL";
  expect(() => assembleNpmReleasePackages({ ...baseAssembleInput(), provenance: invalidProv })).toThrow(
    "not verified and release-ready",
  );

  const wrongVerFix = buildVerifiedReleaseFixture(release.policy, "0.1.1");
  expect(() => assembleNpmReleasePackages({ ...baseAssembleInput(), provenance: wrongVerFix.provenance })).toThrow(
    "disagrees with target version",
  );
});

const SOURCE_ENTRY_MUTATORS: readonly { expectedError: string; mutate: (entries: TarEntry[]) => TarEntry[] }[] = [
  {
    expectedError: "unallowlisted file in source release archive: .env",
    mutate: (entries: TarEntry[]) => [...entries, { path: ".env", content: Buffer.from("SECRET=1\n"), mode: 0o644 }],
  },
  {
    expectedError: "unexpected SKILL.md in source release archive: skills/ship/nested/SKILL.md",
    mutate: (entries: TarEntry[]) => [
      ...entries,
      { path: "skills/ship/nested/SKILL.md", content: Buffer.from("# bad\n"), mode: 0o644 },
    ],
  },
  {
    expectedError: "sourceArchive is missing required file: README.md",
    mutate: (entries: TarEntry[]) => entries.filter((e: TarEntry) => e.path !== "README.md"),
  },
  {
    expectedError: "sourceArchive is missing required file: src/version.ts",
    mutate: (entries: TarEntry[]) => entries.filter((e: TarEntry) => e.path !== "src/version.ts"),
  },
  {
    expectedError: 'sourceArchive src/version.ts disagrees with canonical version "0.1.0"',
    mutate: (entries: TarEntry[]) =>
      entries.map((e: TarEntry) =>
        e.path === "src/version.ts" ? { ...e, content: Buffer.from('export const RELEASE_VERSION = "9.9.9";\n') } : e,
      ),
  },
  {
    expectedError: 'sourceArchive src/version.ts disagrees with canonical version "0.1.0"',
    mutate: (entries: TarEntry[]) =>
      entries.map((e: TarEntry) =>
        e.path === "src/version.ts"
          ? { ...e, content: Buffer.from('// export const RELEASE_VERSION = "0.1.0";\n') }
          : e,
      ),
  },
  {
    expectedError: 'sourceArchive src/version.ts disagrees with canonical version "0.1.0"',
    mutate: (entries: TarEntry[]) =>
      entries.map((e: TarEntry) =>
        e.path === "src/version.ts"
          ? { ...e, content: Buffer.from('export const RELEASE_VERSION = "0.1.0"; extra\n') }
          : e,
      ),
  },
  {
    expectedError: 'sourceArchive src/version.ts disagrees with canonical version "0.1.0"',
    mutate: (entries: TarEntry[]) =>
      entries.map((e: TarEntry) =>
        e.path === "src/version.ts"
          ? {
              ...e,
              content: Buffer.from(
                'export const RELEASE_VERSION = "0.1.0";\nexport const RELEASE_VERSION = "0.1.0";\n',
              ),
            }
          : e,
      ),
  },
  {
    expectedError: "sourceArchive .claude-plugin/plugin.json contains invalid JSON",
    mutate: (entries: TarEntry[]) =>
      entries.map((e: TarEntry) =>
        e.path === ".claude-plugin/plugin.json" ? { ...e, content: Buffer.from("{bad-json") } : e,
      ),
  },
  {
    expectedError: 'sourceArchive .claude-plugin/plugin.json version disagrees with "0.1.0"',
    mutate: (entries: TarEntry[]) =>
      entries.map((e: TarEntry) =>
        e.path === ".claude-plugin/plugin.json" ? { ...e, content: Buffer.from("[]") } : e,
      ),
  },
  {
    expectedError: 'sourceArchive .claude-plugin/plugin.json version disagrees with "0.1.0"',
    mutate: (entries: TarEntry[]) =>
      entries.map((e: TarEntry) =>
        e.path === ".claude-plugin/plugin.json"
          ? { ...e, content: Buffer.from(JSON.stringify({ version: "9.9.9" })) }
          : e,
      ),
  },
  {
    expectedError: "sourceArchive .claude-plugin/plugin.json invalid",
    mutate: (entries: TarEntry[]) =>
      entries.map((e: TarEntry) =>
        e.path === ".claude-plugin/plugin.json"
          ? {
              ...e,
              content: Buffer.from(
                JSON.stringify({ name: "wrong", version: "0.1.0", description: "d", license: "MIT" }),
              ),
            }
          : e,
      ),
  },
  {
    expectedError: 'sourceArchive .codex-plugin/plugin.json version disagrees with "0.1.0"',
    mutate: (entries: TarEntry[]) =>
      entries.map((e: TarEntry) =>
        e.path === ".codex-plugin/plugin.json"
          ? { ...e, content: Buffer.from(JSON.stringify({ version: "9.9.9" })) }
          : e,
      ),
  },
  {
    expectedError: "sourceArchive .codex-plugin/plugin.json invalid",
    mutate: (entries: TarEntry[]) =>
      entries.map((e: TarEntry) =>
        e.path === ".codex-plugin/plugin.json"
          ? {
              ...e,
              content: Buffer.from(
                JSON.stringify({ name: "superman", version: "0.1.0", description: "d", skills: "../bad" }),
              ),
            }
          : e,
      ),
  },
];

test("assembleNpmReleasePackages refuses sourceArchive metadata, digest, schemaDigests, overlayHashes, and manifest drift", () => {
  const base = baseAssembleInput();
  const reencodedSrc = rebuildArchiveWithUpdatedMetadata(
    base.sourceArchive,
    decodeTarGz(base.sourceArchive.tarGz).map((e: TarEntry) =>
      e.path === "src/main.ts" ? { ...e, content: Buffer.from("export const changed = 2;\n") } : e,
    ),
  );
  const shaOnlySrcProv = structuredClone(base.provenance);
  shaOnlySrcProv.sourceArchive.archiveBytes = reencodedSrc.archiveBytes;
  const bytesMismatchProv = structuredClone(base.provenance);
  bytesMismatchProv.sourceArchive.archiveBytes += 1;
  for (const badMetaInput of [
    { ...base, sourceArchive: { ...base.sourceArchive, kind: "platform" as "source" } },
    { ...base, sourceArchive: { ...base.sourceArchive, version: "9.9.9" } },
    { ...base, sourceArchive: { ...base.sourceArchive, archiveSha256: "0".repeat(64) } },
    { ...base, sourceArchive: { ...base.sourceArchive, archiveBytes: base.sourceArchive.archiveBytes + 1 } },
    { ...base, sourceArchive: { ...base.sourceArchive, archiveFile: "other-source.tar.gz" } },
    { ...base, sourceArchive: reencodedSrc, provenance: shaOnlySrcProv },
    { ...base, provenance: bytesMismatchProv },
  ]) {
    expect(() => assembleNpmReleasePackages(badMetaInput)).toThrow(
      "sourceArchive metadata or digest disagrees with verified release provenance",
    );
  }

  for (const { expectedError, mutate } of SOURCE_ENTRY_MUTATORS) {
    const customSrc = rebuildArchiveWithUpdatedMetadata(
      base.sourceArchive,
      mutate(decodeTarGz(base.sourceArchive.tarGz)),
    );
    const customProv = structuredClone(base.provenance);
    customProv.sourceTreeSha256 = customSrc.treeSha256;
    customProv.sourceArchive.archiveSha256 = customSrc.archiveSha256;
    customProv.sourceArchive.archiveBytes = customSrc.archiveBytes;
    customProv.sourceArchive.schemaDigests = customSrc.schemaDigests;
    customProv.sourceArchive.overlayHashes = customSrc.overlayHashes;
    for (const art of customProv.platformArtifacts) {
      art.embeddedSchemaDigests = customSrc.schemaDigests;
      art.onDiskOverlayHashes = customSrc.overlayHashes;
    }
    customProv.trivyScans.artifacts[customSrc.archiveFile] = { status: "pass", digest: customSrc.archiveSha256 };
    expect(() => assembleNpmReleasePackages({ ...base, sourceArchive: customSrc, provenance: customProv })).toThrow(
      expectedError,
    );
  }
});

test("assembleNpmReleasePackages refuses sourceArchive tree, fileDigests, schemaDigests, and overlayHashes provenance divergence", () => {
  const base = baseAssembleInput();
  const treeMismatchProv = structuredClone(base.provenance);
  treeMismatchProv.sourceTreeSha256 = "0".repeat(64);
  const driftedSchemaProv = structuredClone(base.provenance);
  driftedSchemaProv.sourceArchive.schemaDigests["schema/config.v1.json"] = "a".repeat(64);
  for (const art of driftedSchemaProv.platformArtifacts) {
    art.embeddedSchemaDigests["schema/config.v1.json"] = "a".repeat(64);
  }
  const driftedOverlayHash = sha256Bytes(Buffer.from("drifted overlay content\n"));
  const driftedOverlayProv = structuredClone(base.provenance);
  driftedOverlayProv.sourceArchive.overlayHashes["skills/ship/SKILL.md"] = driftedOverlayHash;
  for (const art of driftedOverlayProv.platformArtifacts) {
    art.onDiskOverlayHashes["skills/ship/SKILL.md"] = driftedOverlayHash;
  }

  for (const badTreeInput of [
    { ...base, sourceArchive: { ...base.sourceArchive, treeSha256: "0".repeat(64) } },
    { ...base, provenance: treeMismatchProv },
    { ...base, sourceArchive: { ...base.sourceArchive, fileDigests: {} } },
    { ...base, sourceArchive: { ...base.sourceArchive, schemaDigests: {} } },
    { ...base, provenance: driftedSchemaProv },
    { ...base, sourceArchive: { ...base.sourceArchive, overlayHashes: {} } },
    { ...base, provenance: driftedOverlayProv },
  ]) {
    expect(() => assembleNpmReleasePackages(badTreeInput)).toThrow(
      "sourceArchive treeSha256, fileDigests, schemaDigests, or overlayHashes disagree with provenance",
    );
  }

  const missingSkillSrc = rebuildArchiveWithUpdatedMetadata(
    base.sourceArchive,
    decodeTarGz(base.sourceArchive.tarGz).filter((e: TarEntry) => e.path !== "skills/adr-rule/SKILL.md"),
  );
  const missingSkillProv = structuredClone(base.provenance);
  missingSkillProv.sourceTreeSha256 = missingSkillSrc.treeSha256;
  missingSkillProv.sourceArchive.archiveSha256 = missingSkillSrc.archiveSha256;
  missingSkillProv.sourceArchive.archiveBytes = missingSkillSrc.archiveBytes;
  missingSkillProv.sourceArchive.overlayHashes = missingSkillSrc.overlayHashes;
  for (const art of missingSkillProv.platformArtifacts) art.onDiskOverlayHashes = missingSkillSrc.overlayHashes;
  missingSkillProv.trivyScans.artifacts[missingSkillSrc.archiveFile] = {
    status: "pass",
    digest: missingSkillSrc.archiveSha256,
  };
  expect(() =>
    assembleNpmReleasePackages({ ...base, sourceArchive: missingSkillSrc, provenance: missingSkillProv }),
  ).toThrow("sourceArchive is missing required file: skills/adr-rule/SKILL.md");
});

function withMutatedLinuxPlatform(
  mutateEntries: (entries: TarEntry[]) => TarEntry[],
  modeOverride?: number,
  base: AssembleNpmReleasePackagesInput = baseAssembleInput(),
): AssembleNpmReleasePackagesInput {
  const orig = base.platformArchives["linux-x64"];
  const nextEntries = mutateEntries(decodeTarGz(orig.tarGz)).map((e: TarEntry) =>
    e.path === "superman" && modeOverride !== undefined ? { ...e, mode: modeOverride } : e,
  );
  const rebuilt = rebuildArchiveWithUpdatedMetadata(orig, nextEntries);
  const nextProv = structuredClone(base.provenance);
  const provArt = nextProv.platformArtifacts.find(
    (p: { platform: string }) => p.platform === "linux-x64",
  ) as unknown as Record<string, unknown>;
  provArt.archiveSha256 = rebuilt.archiveSha256;
  provArt.archiveBytes = rebuilt.archiveBytes;
  nextProv.trivyScans.artifacts[rebuilt.archiveFile] = { status: "pass", digest: rebuilt.archiveSha256 };
  return {
    ...base,
    platformArchives: { ...base.platformArchives, "linux-x64": rebuilt },
    provenance: nextProv,
  };
}

function linuxArtifactInProv(prov: ReturnType<typeof buildReleaseProvenance>): {
  archiveBytes: number;
  binarySha256: string;
  binaryBytes: number;
} {
  return prov.platformArtifacts.find((p: { platform: string }) => p.platform === "linux-x64") as {
    archiveBytes: number;
    binarySha256: string;
    binaryBytes: number;
  };
}

test("assembleNpmReleasePackages refuses every platformArchive metadata and digest mismatch", () => {
  const base = baseAssembleInput();
  const orig = base.platformArchives["linux-x64"];
  const reencoded = rebuildArchiveWithUpdatedMetadata(
    orig,
    decodeTarGz(orig.tarGz).map((e: TarEntry) =>
      e.path === "superman" ? { ...e, content: Buffer.from("#!/usr/bin/env node\nprocess.exit(9);\n") } : e,
    ),
  );
  const shaOnlyPlatProv = structuredClone(base.provenance);
  linuxArtifactInProv(shaOnlyPlatProv).archiveBytes = reencoded.archiveBytes;
  const provBytes = structuredClone(base.provenance);
  linuxArtifactInProv(provBytes).archiveBytes += 1;

  for (const linuxMetaPatch of [
    { ...orig, kind: "source" as "platform" },
    { ...orig, platform: "darwin-arm64" as ReleasePlatform },
    { ...orig, version: "9.9.9" },
    { ...orig, denoTarget: "wrong-target" },
    { ...orig, binaryPathInArchive: "other" },
    { ...orig, archiveSha256: "0".repeat(64) },
    { ...orig, archiveBytes: orig.archiveBytes + 1 },
    { ...orig, archiveFile: "other.tar.gz" },
  ]) {
    expect(() =>
      assembleNpmReleasePackages({
        ...base,
        platformArchives: { ...base.platformArchives, "linux-x64": linuxMetaPatch },
      }),
    ).toThrow("platformArchive linux-x64 metadata or digest disagrees with release provenance");
  }
  expect(() =>
    assembleNpmReleasePackages({
      ...base,
      platformArchives: { ...base.platformArchives, "linux-x64": reencoded },
      provenance: shaOnlyPlatProv,
    }),
  ).toThrow("platformArchive linux-x64 metadata or digest disagrees with release provenance");
  expect(() => assembleNpmReleasePackages({ ...base, provenance: provBytes })).toThrow(
    "platformArchive linux-x64 metadata or digest disagrees with release provenance",
  );
});

test("assembleNpmReleasePackages refuses platformArchive tree, schemaDigests, overlayHashes, and omitted schema/overlay", () => {
  const base = baseAssembleInput();
  const orig = base.platformArchives["linux-x64"];
  for (const linuxTreePatch of [
    { ...orig, treeSha256: "0".repeat(64) },
    { ...orig, fileDigests: {} },
    { ...orig, schemaDigests: {} },
    { ...orig, overlayHashes: {} },
  ]) {
    expect(() =>
      assembleNpmReleasePackages({
        ...base,
        platformArchives: { ...base.platformArchives, "linux-x64": linuxTreePatch },
      }),
    ).toThrow("platformArchive linux-x64 treeSha256, fileDigests, schemaDigests, or overlayHashes disagree");
  }
  expect(() =>
    assembleNpmReleasePackages(
      withMutatedLinuxPlatform((entries: TarEntry[]) =>
        entries.filter((e: TarEntry) => e.path !== "schema/vault.v1.json"),
      ),
    ),
  ).toThrow("platformArchive linux-x64 treeSha256, fileDigests, schemaDigests, or overlayHashes disagree");

  const extraSkillFix = buildVerifiedReleaseFixture(base.policy, "0.1.0", tempDirs, (srcRoot: string) => {
    writeFileSync(join(srcRoot, "skills", "ship", "reference.md"), "# extra reference\n");
  });
  const extraSkillBase: AssembleNpmReleasePackagesInput = {
    policy: extraSkillFix.policy,
    version: "0.1.0",
    overlaySkills: OVERLAY_SKILLS,
    sourceArchive: extraSkillFix.sourceArchive,
    platformArchives: extraSkillFix.platformArchives,
    provenance: extraSkillFix.provenance,
  };
  expect(() =>
    assembleNpmReleasePackages(
      withMutatedLinuxPlatform(
        (entries: TarEntry[]) => entries.filter((e: TarEntry) => e.path !== "skills/ship/reference.md"),
        undefined,
        extraSkillBase,
      ),
    ),
  ).toThrow("platformArchive linux-x64 treeSha256, fileDigests, schemaDigests, or overlayHashes disagree");
});

test("assembleNpmReleasePackages refuses platform binary drift, unallowlisted files, nested SKILL.md, and asset divergence", () => {
  const base = baseAssembleInput();
  const orig = base.platformArchives["linux-x64"];
  const provBinSha = structuredClone(base.provenance);
  linuxArtifactInProv(provBinSha).binarySha256 = "0".repeat(64);
  const provBinBytes = structuredClone(base.provenance);
  linuxArtifactInProv(provBinBytes).binaryBytes += 1;
  for (const linuxBinPatch of [
    { ...orig, binarySha256: "0".repeat(64) },
    { ...orig, binaryBytes: orig.binaryBytes + 1 },
  ]) {
    expect(() =>
      assembleNpmReleasePackages({
        ...base,
        platformArchives: { ...base.platformArchives, "linux-x64": linuxBinPatch },
      }),
    ).toThrow("platformArchive linux-x64 compiled binary mode or digest disagrees with provenance");
  }
  for (const prov of [provBinSha, provBinBytes]) {
    expect(() => assembleNpmReleasePackages({ ...base, provenance: prov })).toThrow(
      "platformArchive linux-x64 compiled binary mode or digest disagrees with provenance",
    );
  }
  expect(() =>
    assembleNpmReleasePackages(
      withMutatedLinuxPlatform((entries: TarEntry[]) => [
        ...entries,
        { path: "src/main.ts", content: Buffer.from("export const bad = 1;\n"), mode: 0o644 },
      ]),
    ),
  ).toThrow("unallowlisted file in platform release archive");
  expect(() =>
    assembleNpmReleasePackages(
      withMutatedLinuxPlatform((entries: TarEntry[]) => [
        ...entries,
        { path: "skills/ship/nested/SKILL.md", content: Buffer.from("# nested\n"), mode: 0o644 },
      ]),
    ),
  ).toThrow("unexpected SKILL.md in platform release archive: skills/ship/nested/SKILL.md");
  expect(() =>
    assembleNpmReleasePackages(
      withMutatedLinuxPlatform((entries: TarEntry[]) => entries.filter((e: TarEntry) => e.path !== "README.md")),
    ),
  ).toThrow("missing required file: README.md");
  expect(() => assembleNpmReleasePackages(withMutatedLinuxPlatform((entries: TarEntry[]) => entries, 0o644))).toThrow(
    "compiled binary mode or digest",
  );
  expect(() =>
    assembleNpmReleasePackages(
      withMutatedLinuxPlatform((entries: TarEntry[]) =>
        entries.map((e: TarEntry) => (e.path === "README.md" ? { ...e, content: Buffer.from("drifted\n") } : e)),
      ),
    ),
  ).toThrow('canonical asset "README.md" diverges from sourceArchive');
});

test("assembleNpmReleasePackages guards missing entries even when custom policy omits required allowlist entries", () => {
  const base = baseAssembleInput();
  const emptyReqPolicy = structuredClone(base.policy);
  emptyReqPolicy.manifest.allowlist.sourceArchive.required = [];
  emptyReqPolicy.manifest.allowlist.platformArchive.required = [];

  for (const missingPath of [
    "src/version.ts",
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    "README.md",
    "LICENSE",
  ]) {
    const nextSrc = rebuildArchiveWithUpdatedMetadata(
      base.sourceArchive,
      decodeTarGz(base.sourceArchive.tarGz).filter((e: TarEntry) => e.path !== missingPath),
    );
    const nextPlats = {} as Record<ReleasePlatform, ReturnType<typeof assemblePlatformBundle>>;
    const nextProv = structuredClone(base.provenance);
    nextProv.sourceTreeSha256 = nextSrc.treeSha256;
    nextProv.sourceArchive.archiveSha256 = nextSrc.archiveSha256;
    nextProv.sourceArchive.archiveBytes = nextSrc.archiveBytes;
    nextProv.trivyScans.artifacts[nextSrc.archiveFile] = { status: "pass", digest: nextSrc.archiveSha256 };
    for (const platform of RELEASE_PLATFORMS) {
      const rebuiltPlat = rebuildArchiveWithUpdatedMetadata(
        base.platformArchives[platform],
        decodeTarGz(base.platformArchives[platform].tarGz).filter((e: TarEntry) => e.path !== missingPath),
      );
      nextPlats[platform] = rebuiltPlat;
      const art = nextProv.platformArtifacts.find(
        (p: { platform: string }) => p.platform === platform,
      ) as PlatformArtifactProvenance;
      art.archiveSha256 = rebuiltPlat.archiveSha256;
      art.archiveBytes = rebuiltPlat.archiveBytes;
      nextProv.trivyScans.artifacts[rebuiltPlat.archiveFile] = { status: "pass", digest: rebuiltPlat.archiveSha256 };
    }
    expect(() =>
      assembleNpmReleasePackages({
        ...base,
        policy: emptyReqPolicy,
        sourceArchive: nextSrc,
        platformArchives: nextPlats,
        provenance: nextProv,
      }),
    ).toThrow(`sourceArchive is missing required file: ${missingPath}`);
  }

  const missingBinInput = withMutatedLinuxPlatform(
    (entries: TarEntry[]) => entries.filter((e: TarEntry) => e.path !== "superman"),
    undefined,
    { ...base, policy: emptyReqPolicy },
  );
  expect(() => assembleNpmReleasePackages(missingBinInput)).toThrow(
    "platformArchive linux-x64 is missing required file: superman",
  );
});

test("assembleNpmReleasePackages classifies top-level schema/*.v1.json only and rejects root SKILL.md", () => {
  const base = baseAssembleInput();
  const boundaryPaths = ["sub/schema/note.v1.json", "schema/config.v1.json.txt", "schema/nested/doc.v1.json"] as const;
  const boundaryPolicy = structuredClone(base.policy);
  boundaryPolicy.manifest.allowlist.sourceArchive.exact.push(...boundaryPaths);
  boundaryPolicy.manifest.allowlist.platformArchive.exact.push(...boundaryPaths);
  const boundaryFix = buildVerifiedReleaseFixture(boundaryPolicy, "0.1.0", tempDirs, (srcRoot: string) => {
    mkdirSync(join(srcRoot, "sub", "schema"), { recursive: true });
    mkdirSync(join(srcRoot, "schema", "nested"), { recursive: true });
    for (const rel of boundaryPaths) writeFileSync(join(srcRoot, rel), "{}\n");
  });
  const built = assembleNpmReleasePackages({
    policy: boundaryPolicy,
    version: "0.1.0",
    overlaySkills: OVERLAY_SKILLS,
    sourceArchive: boundaryFix.sourceArchive,
    platformArchives: boundaryFix.platformArchives,
    provenance: boundaryFix.provenance,
  });
  expect(built.provenance.canonicalAssets.schemaDigests).toEqual(boundaryFix.sourceArchive.schemaDigests);

  const rootSkillPolicy = structuredClone(base.policy);
  rootSkillPolicy.manifest.allowlist.sourceArchive.exact.push("SKILL.md");
  const rootSkillSrc = rebuildArchiveWithUpdatedMetadata(base.sourceArchive, [
    ...decodeTarGz(base.sourceArchive.tarGz),
    { path: "SKILL.md", content: Buffer.from("# root skill\n"), mode: 0o644 },
  ]);
  const rootSkillProv = structuredClone(base.provenance);
  rootSkillProv.sourceTreeSha256 = rootSkillSrc.treeSha256;
  rootSkillProv.sourceArchive.archiveSha256 = rootSkillSrc.archiveSha256;
  rootSkillProv.sourceArchive.archiveBytes = rootSkillSrc.archiveBytes;
  rootSkillProv.trivyScans.artifacts[rootSkillSrc.archiveFile] = { status: "pass", digest: rootSkillSrc.archiveSha256 };
  expect(() =>
    assembleNpmReleasePackages({
      ...base,
      policy: rootSkillPolicy,
      sourceArchive: rootSkillSrc,
      provenance: rootSkillProv,
    }),
  ).toThrow("unexpected SKILL.md in source release archive: SKILL.md");
});

test("assembleNpmReleasePackages refuses sibling platform asset-set mismatches and missing or extra platform keys", () => {
  const base = baseAssembleInput();
  const exactPolicy = structuredClone(base.policy);
  exactPolicy.manifest.allowlist.sourceArchive.exact.push("NOTICE");
  exactPolicy.manifest.allowlist.platformArchive.exact.push("NOTICE");
  const extraFile: TarEntry = { path: "NOTICE", content: Buffer.from("notice\n"), mode: 0o644 };
  const srcWithExtra = rebuildArchiveWithUpdatedMetadata(base.sourceArchive, [
    ...decodeTarGz(base.sourceArchive.tarGz),
    extraFile,
  ]);
  const darwinWithExtra = rebuildArchiveWithUpdatedMetadata(base.platformArchives["darwin-arm64"], [
    ...decodeTarGz(base.platformArchives["darwin-arm64"].tarGz),
    extraFile,
  ]);
  const siblingProv = structuredClone(base.provenance);
  siblingProv.sourceTreeSha256 = srcWithExtra.treeSha256;
  siblingProv.sourceArchive.archiveSha256 = srcWithExtra.archiveSha256;
  siblingProv.sourceArchive.archiveBytes = srcWithExtra.archiveBytes;
  const darwinProv = siblingProv.platformArtifacts.find(
    (p: { platform: string }) => p.platform === "darwin-arm64",
  ) as unknown as Record<string, unknown>;
  darwinProv.archiveSha256 = darwinWithExtra.archiveSha256;
  darwinProv.archiveBytes = darwinWithExtra.archiveBytes;
  siblingProv.trivyScans.artifacts[srcWithExtra.archiveFile] = { status: "pass", digest: srcWithExtra.archiveSha256 };
  siblingProv.trivyScans.artifacts[darwinWithExtra.archiveFile] = {
    status: "pass",
    digest: darwinWithExtra.archiveSha256,
  };
  expect(() =>
    assembleNpmReleasePackages({
      ...base,
      policy: exactPolicy,
      sourceArchive: srcWithExtra,
      platformArchives: { ...base.platformArchives, "darwin-arm64": darwinWithExtra },
      provenance: siblingProv,
    }),
  ).toThrow("canonical asset set differs from sibling platform archives");

  const missingPlatforms = { "darwin-arm64": base.platformArchives["darwin-arm64"] } as unknown as Record<
    ReleasePlatform,
    ReturnType<typeof assemblePlatformBundle>
  >;
  expect(() => assembleNpmReleasePackages({ ...base, platformArchives: missingPlatforms })).toThrow(
    "missing required platform archive",
  );
  const extraPlatforms = {
    ...base.platformArchives,
    "win32-x64": base.platformArchives["linux-x64"],
  } as unknown as Record<ReleasePlatform, ReturnType<typeof assemblePlatformBundle>>;
  expect(() => assembleNpmReleasePackages({ ...base, platformArchives: extraPlatforms })).toThrow(
    "unexpected platform archive key",
  );
});

test("assembleNpmReleasePackages validates staging targets up front and leaves zero partial artifacts on failure", () => {
  const base = baseAssembleInput();
  const nonEmptyLateOut = makeTempDir("superman-npm-nonempty-");
  mkdirSync(join(nonEmptyLateOut, "packages", "superman-ai-linux-arm64"), { recursive: true });
  writeFileSync(join(nonEmptyLateOut, "packages", "superman-ai-linux-arm64", "stale.txt"), "stale");
  expect(() => assembleNpmReleasePackages({ ...base, outputDir: nonEmptyLateOut })).toThrow("non-empty");
  expect(existsSync(join(nonEmptyLateOut, "packages", "superman-ai"))).toBe(false);
  expect(existsSync(join(nonEmptyLateOut, "superman-0.1.0-npm-packages.json"))).toBe(false);

  const symTarget = makeTempDir("superman-npm-symtarget-");
  const symOut = join(makeTempDir("superman-npm-symparent-"), "sym-out");
  symlinkSync(symTarget, symOut);
  expect(() => assembleNpmReleasePackages({ ...base, outputDir: symOut })).toThrow("symlink");

  const symPkgsOut = makeTempDir("superman-npm-sympkgs-");
  symlinkSync(symTarget, join(symPkgsOut, "packages"));
  expect(() => assembleNpmReleasePackages({ ...base, outputDir: symPkgsOut })).toThrow("symlink");

  const symPkgSubOut = makeTempDir("superman-npm-sympkgsub-");
  mkdirSync(join(symPkgSubOut, "packages"), { recursive: true });
  symlinkSync(symTarget, join(symPkgSubOut, "packages", "superman-ai-linux-x64"));
  expect(() => assembleNpmReleasePackages({ ...base, outputDir: symPkgSubOut })).toThrow("symlink");
  expect(existsSync(join(symPkgSubOut, "packages", "superman-ai"))).toBe(false);

  const symProvOut = makeTempDir("superman-npm-symprov-");
  const extFile = join(symTarget, "prov.json");
  writeFileSync(extFile, "{}\n");
  symlinkSync(extFile, join(symProvOut, "superman-0.1.0-npm-packages.json"));
  expect(() => assembleNpmReleasePackages({ ...base, outputDir: symProvOut })).toThrow("symlink");
  expect(existsSync(join(symProvOut, "packages"))).toBe(false);
});
