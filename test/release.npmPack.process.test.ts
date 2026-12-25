import { spawnSync } from "node:child_process";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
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
  type AssembledNpmPackageSet,
  assembleNpmReleasePackages,
  type NpmPackageFileRecord,
} from "../src/release/npmPackages.ts";
import { buildReleaseProvenance, type PlatformArtifactInput } from "../src/release/provenance.ts";
import { NPM_LAUNCHER_BIN_NAME, NPM_LAUNCHER_PACKAGE_NAME, NPM_PLATFORM_SPECS } from "../src/templates/npmLauncher.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COMMIT_SHA = "c".repeat(40);
const DEAD_REGISTRY = "http://127.0.0.1:1";
const OVERLAY_SKILLS = ["ship", "adr-rule"] as const;
const HOST_PLATFORM_KEY = `${process.platform}-${process.arch}` as ReleasePlatform;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildFakeReleaseBinarySource(version: string): string {
  return [
    "#!/usr/bin/env node",
    'import { existsSync, readFileSync } from "node:fs";',
    'import { dirname, join } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    "const args = process.argv.slice(2);",
    "const binDir = dirname(fileURLToPath(import.meta.url));",
    `if (args.length === 1 && args[0] === "--version") { process.stdout.write(${JSON.stringify(`superman ${version}\n`)}); process.exit(0); }`,
    'if (args[0] === "probe-assets") {',
    '  const hasSchema = existsSync(join(binDir, "schema", "config.v1.json"));',
    '  const hasSkill = existsSync(join(binDir, "skills", "ship", "SKILL.md"));',
    '  const claudeVer = JSON.parse(readFileSync(join(binDir, ".claude-plugin", "plugin.json"), "utf8")).version;',
    '  process.stdout.write(JSON.stringify({ cwd: process.cwd(), args: args.slice(1), hasSchema, hasSkill, claudeVer }) + "\\n");',
    "  process.exit(0);",
    "}",
    'if (args[0] === "skills" && args[1] === "verify" && args[2] === "--ci") {',
    '  process.stderr.write("skills verify: superman.lock.json not found\\n");',
    "  process.exit(1);",
    "}",
    'if (args[0] === "self-sigterm") { process.kill(process.pid, "SIGTERM"); }',
    'process.stderr.write("usage: superman --version | doctor\\n");',
    "process.exit(2);",
    "",
  ].join("\n");
}

function writeSourceManifests(root: string, version: string): void {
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
        description: desc,
        author: { name: "r3dlex" },
        homepage: "https://github.com/r3dlex/superman#readme",
        repository: "https://github.com/r3dlex/superman",
        license: "MIT",
        keywords: ["ai-agents", "guardrails"],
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

function makeSourceRoot(version: string): string {
  const root = makeTempDir(`superman-pack-src-${version}-`);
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
  writeSourceManifests(root, version);
  return root;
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
  const recipe = policy.manifest.compileRecipe;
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
    compileArgv: [
      "/opt/deno",
      "compile",
      ...recipe.isolationFlags,
      "--cached-only",
      recipe.targetFlag,
      target.denoTarget,
      "--include",
      "schema",
      ...recipe.capabilities.permissionFlags,
      "--output",
      "/tmp/superman",
      recipe.entrypoint,
    ],
    capabilityProfile: recipe.capabilities.profileRef,
    auditedModules: ["src/main.ts"],
    embeddedFilesReport: [],
    embeddedSchemaDigests: archive.schemaDigests,
    byteReproducibilityClaimed: false,
  };
}

function assembleProcessPlatforms(
  policy: LoadedReleasePolicy,
  version: string,
  sourceRoot: string,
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
    const binPath = join(makeTempDir(`superman-pack-bin-${platform}-`), "superman");
    writeFileSync(binPath, buildFakeReleaseBinarySource(version), { mode: 0o755 });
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

function buildStagedPackageSet(
  policy: LoadedReleasePolicy,
  version: string,
): {
  assembled: AssembledNpmPackageSet;
  binaryPaths: Record<ReleasePlatform, string>;
} {
  const sourceRoot = makeSourceRoot(version);
  const sourceArchive = assembleSourceBundle({ policy, version, sourceRoot, overlaySkills: OVERLAY_SKILLS });
  const builtPlats = assembleProcessPlatforms(policy, version, sourceRoot);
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
  const assembled = assembleNpmReleasePackages({
    policy,
    version,
    overlaySkills: OVERLAY_SKILLS,
    sourceArchive,
    platformArchives: builtPlats.platformArchives,
    provenance,
    expectedCommitSha: COMMIT_SHA,
    outputDir: makeTempDir(`superman-pack-out-${version}-`),
  });
  return { assembled, binaryPaths: builtPlats.binaryPaths };
}

function offlineNpmEnv(cacheDir: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: cacheDir,
    TMPDIR: tmpdir(),
    npm_config_cache: cacheDir,
    npm_config_registry: DEAD_REGISTRY,
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
  };
}

function packStagedPackage(
  stagedDir: string,
  cacheDir: string,
): { tarballPath: string; report: Record<string, unknown> } {
  const res = spawnSync("npm", ["pack", "--json"], {
    cwd: stagedDir,
    env: offlineNpmEnv(cacheDir),
    encoding: "utf8",
    shell: false,
    timeout: 30_000,
  });
  expect(res.status, res.stderr).toBe(0);
  const parsed = JSON.parse(res.stdout) as Record<string, unknown>[];
  const report = parsed[0] as Record<string, unknown>;
  return { tarballPath: join(stagedDir, String(report.filename)), report };
}

function installPackedTarballsOffline(
  consumerDir: string,
  cacheDir: string,
  launcherTgz: string,
  platformTarballs: Record<string, string>,
): void {
  mkdirSync(consumerDir, { recursive: true });
  const overrides: Record<string, string> = {};
  for (const [pkgName, tgzPath] of Object.entries(platformTarballs)) {
    overrides[pkgName] = `file:${tgzPath}`;
  }
  writeFileSync(
    join(consumerDir, "package.json"),
    `${JSON.stringify({ name: "offline-consumer", private: true, overrides }, null, 2)}\n`,
  );
  const res = spawnSync("npm", ["install", "--offline", "--no-audit", "--no-fund", launcherTgz], {
    cwd: consumerDir,
    env: offlineNpmEnv(cacheDir),
    encoding: "utf8",
    shell: false,
    timeout: 30_000,
  });
  expect(res.status, res.stderr).toBe(0);
}

function assertInstalledCliParity(installedBinPath: string, directBin: string, cacheDir: string): void {
  const unrelatedCwd = makeTempDir("superman-pack-exec-cwd-");
  for (const cliArgs of [["--version"], ["unknown-subcommand"], ["skills", "verify", "--ci"]]) {
    const directRes = spawnSync(directBin, cliArgs, {
      cwd: unrelatedCwd,
      env: offlineNpmEnv(cacheDir),
      encoding: "utf8",
      shell: false,
    });
    const npmRes = spawnSync(installedBinPath, cliArgs, {
      cwd: unrelatedCwd,
      env: offlineNpmEnv(cacheDir),
      encoding: "utf8",
      shell: false,
    });
    expect(npmRes.status, cliArgs.join(" ")).toBe(directRes.status);
    expect(npmRes.stdout, cliArgs.join(" ")).toBe(directRes.stdout);
    expect(npmRes.stderr, cliArgs.join(" ")).toBe(directRes.stderr);
  }
  const probeRes = spawnSync(installedBinPath, ["probe-assets", "--alpha", "beta"], {
    cwd: unrelatedCwd,
    env: offlineNpmEnv(cacheDir),
    encoding: "utf8",
    shell: false,
  });
  expect(probeRes.status, probeRes.stderr).toBe(0);
  expect(JSON.parse(probeRes.stdout)).toMatchObject({
    args: ["--alpha", "beta"],
    hasSchema: true,
    hasSkill: true,
    claudeVer: "0.1.0",
  });
  const sigRes = spawnSync(installedBinPath, ["self-sigterm"], {
    cwd: unrelatedCwd,
    env: offlineNpmEnv(cacheDir),
    encoding: "utf8",
    shell: false,
  });
  expect(sigRes.status).toBe(143);
}

test("local npm pack and offline npm install verify content manifests, CLI parity, and version lockstep rejection", () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  const cacheDir = makeTempDir("superman-pack-cache-");
  const { assembled, binaryPaths } = buildStagedPackageSet(policy, "0.1.0");
  const packedTarballs: Record<string, string> = {};
  for (const pkg of [assembled.launcher, ...RELEASE_PLATFORMS.map((p: ReleasePlatform) => assembled.platforms[p])]) {
    const packed = packStagedPackage(pkg.stagedDir as string, cacheDir);
    packedTarballs[pkg.packageName] = packed.tarballPath;
    const report = packed.report as { files: { path: string }[] };
    expect(report.files.map((f: { path: string }) => f.path).sort(), pkg.packageName).toEqual(
      pkg.files.map((f: NpmPackageFileRecord) => f.path),
    );
  }

  const consumerDir = makeTempDir("superman-pack-consumer-");
  installPackedTarballsOffline(consumerDir, cacheDir, packedTarballs[NPM_LAUNCHER_PACKAGE_NAME] as string, {
    "superman-ai-darwin-arm64": packedTarballs["superman-ai-darwin-arm64"] as string,
    "superman-ai-linux-x64": packedTarballs["superman-ai-linux-x64"] as string,
    "superman-ai-linux-arm64": packedTarballs["superman-ai-linux-arm64"] as string,
  });
  const installedPkgs = readdirSync(join(consumerDir, "node_modules")).filter(
    (entry: string) => !entry.startsWith("."),
  );
  const hostPkgName = NPM_PLATFORM_SPECS[HOST_PLATFORM_KEY].packageName;
  expect(installedPkgs.sort()).toEqual([NPM_LAUNCHER_PACKAGE_NAME, hostPkgName].sort());
  const installedBinPath = join(consumerDir, "node_modules", ".bin", NPM_LAUNCHER_BIN_NAME);
  expect(lstatSync(installedBinPath).isSymbolicLink()).toBe(true);
  assertInstalledCliParity(installedBinPath, binaryPaths[HOST_PLATFORM_KEY], cacheDir);

  const v011 = buildStagedPackageSet(policy, "0.1.1");
  const packedHost011 = packStagedPackage(v011.assembled.platforms[HOST_PLATFORM_KEY].stagedDir as string, cacheDir);
  const driftDir = makeTempDir("superman-pack-drift-");
  installPackedTarballsOffline(driftDir, cacheDir, packedTarballs[NPM_LAUNCHER_PACKAGE_NAME] as string, {
    "superman-ai-darwin-arm64": packedTarballs["superman-ai-darwin-arm64"] as string,
    "superman-ai-linux-x64": packedTarballs["superman-ai-linux-x64"] as string,
    "superman-ai-linux-arm64": packedTarballs["superman-ai-linux-arm64"] as string,
    [hostPkgName]: packedHost011.tarballPath,
  });
  const driftRes = spawnSync(join(driftDir, "node_modules", ".bin", NPM_LAUNCHER_BIN_NAME), ["--version"], {
    cwd: driftDir,
    env: offlineNpmEnv(cacheDir),
    encoding: "utf8",
    shell: false,
  });
  expect(driftRes.status).toBe(2);
  expect(driftRes.stdout).toBe("");
  expect(driftRes.stderr).toContain("lockstep mismatch");
  expect(driftRes.stderr).toContain(`${hostPkgName}@0.1.0`);
  expect(driftRes.stderr).toContain(`${hostPkgName}@0.1.1`);
});
