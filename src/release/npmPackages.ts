import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sortedRecord } from "../core/canonicalJson.ts";
import { inspectDirectoryRoot, inspectOptionalRegularFile } from "../core/fsSafe.ts";
import { isCommitSha, sha256Bytes, sha256Hex } from "../core/hash.ts";
import { asObject } from "../core/json.ts";
import { validateClaudePluginManifest, validateCodexPluginManifest } from "../harness.ts";
import { parseStrictSemver, validateRootPluginManifest } from "../releaseVersion.ts";
import {
  NPM_LAUNCHER_BIN_NAME,
  NPM_LAUNCHER_BIN_REL_PATH,
  NPM_LAUNCHER_PACKAGE_NAME,
  NPM_MIN_NODE_MAJOR,
  NPM_PLATFORM_SPECS,
  renderNpmLauncher,
} from "../templates/npmLauncher.ts";
import { type AssembledArchive, type AssembledPlatformArchive, isAllowlistedBundlePath } from "./assemble.ts";
import { failPolicy, sameRecord } from "./common.ts";
import { type LoadedReleasePolicy, RELEASE_PLATFORMS, type ReleasePlatform } from "./manifest.ts";
import { validateReleaseProvenance } from "./provenance.ts";
import type { PlatformArtifactProvenance, ReleaseProvenanceManifest } from "./provenance-types.ts";
import { decodeTarGz, encodeTarGz, type TarEntry } from "./tar.ts";

export const NPM_PACKAGES_SCHEMA = "superman.npm-packages/1";

const DEFAULT_NPM_DESCRIPTION =
  "Human-in-the-loop guardrails for AI coding agents: deterministic merge gates, a human approval on the head SHA, and pinned Matt Pocock skills.";
const DEFAULT_NPM_KEYWORDS = [
  "ai-agents",
  "code-review",
  "guardrails",
  "claude-code-plugin",
  "codex-plugin",
  "opencode",
  "archgate",
] as const;

export type NpmPackageFileRecord = {
  path: string;
  mode: number;
  bytes: number;
  sha256: string;
};

export type AssembledNpmPackage = {
  kind: "launcher" | "platform";
  packageName: string;
  version: string;
  platform?: ReleasePlatform;
  manifest: Record<string, unknown>;
  manifestSha256: string;
  files: NpmPackageFileRecord[];
  fileDigests: Record<string, string>;
  contentManifest: string;
  contentManifestSha256: string;
  tarballFile: string;
  tarballSha256: string;
  tarballBytes: number;
  tarGz: Buffer;
  stagedDir?: string;
};

export type NpmPackageSetProvenance = {
  schema: typeof NPM_PACKAGES_SCHEMA;
  publicationAuthorityGranted: false;
  oidcTrustedPublishingRequired: true;
  version: string;
  releaseTag: string;
  repository: string;
  commitSha: string;
  sourceTreeSha256: string;
  releaseManifestSha256: string;
  toolAssetsSha256: string;
  runtimeManifestDigests: Record<string, string>;
  sourceArchive: {
    archiveFile: string;
    archiveSha256: string;
    archiveBytes: number;
  };
  canonicalAssets: {
    schemaDigests: Record<string, string>;
    overlayHashes: Record<string, string>;
    sharedAssetDigests: Record<string, string>;
  };
  launcherPackage: {
    packageName: string;
    version: string;
    tarballFile: string;
    tarballSha256: string;
    tarballBytes: number;
    manifestSha256: string;
    launcherScriptSha256: string;
    contentManifestSha256: string;
    optionalDependencies: Record<string, string>;
    fileDigests: Record<string, string>;
  };
  platformPackages: {
    platform: ReleasePlatform;
    denoTarget: string;
    packageName: string;
    version: string;
    os: string;
    cpu: string;
    libc?: string;
    sourcePlatformArchiveFile: string;
    sourcePlatformArchiveSha256: string;
    binaryPath: string;
    binarySha256: string;
    binaryBytes: number;
    compilerDenoSha256: string;
    denortBinarySha256: string;
    tarballFile: string;
    tarballSha256: string;
    tarballBytes: number;
    manifestSha256: string;
    contentManifestSha256: string;
    fileDigests: Record<string, string>;
  }[];
};

export type AssembleNpmReleasePackagesInput = {
  policy: LoadedReleasePolicy;
  version: string;
  overlaySkills: readonly string[];
  sourceArchive: AssembledArchive;
  platformArchives: Record<ReleasePlatform, AssembledPlatformArchive>;
  provenance: ReleaseProvenanceManifest;
  expectedCommitSha?: string;
  outputDir?: string;
};

export type AssembledNpmPackageSet = {
  version: string;
  launcher: AssembledNpmPackage;
  platforms: Record<ReleasePlatform, AssembledNpmPackage>;
  provenance: NpmPackageSetProvenance;
  provenanceJson: string;
  provenanceSha256: string;
  writtenProvenancePath?: string;
};

type DecodedTarTree = {
  byPath: Map<string, TarEntry>;
  digests: Record<string, string>;
  schemaDigests: Record<string, string>;
  overlayHashes: Record<string, string>;
  treeSha256: string;
};

type VerifiedSourceRelease = {
  decoded: DecodedTarTree;
  description: string;
  keywords: string[];
  schemaDigests: Record<string, string>;
  overlayHashes: Record<string, string>;
};

type VerifiedPlatformRelease = {
  platform: ReleasePlatform;
  decoded: DecodedTarTree;
  sharedDigests: Record<string, string>;
  provenanceArtifact: PlatformArtifactProvenance;
};

type BuiltPackagePlan = {
  pkg: AssembledNpmPackage;
  entries: TarEntry[];
};

function allRecordsMatch(actual: Record<string, string>, expectedRecords: readonly Record<string, string>[]): boolean {
  return expectedRecords.every((expected) => sameRecord(actual, expected));
}

function requireTarEntry(byPath: ReadonlyMap<string, TarEntry>, relPath: string, archiveLabel: string): TarEntry {
  const entry = byPath.get(relPath);
  if (!entry) failPolicy(`${archiveLabel} is missing required file: ${relPath}`);
  return entry;
}

function normalizeNpmOverlaySkills(policy: LoadedReleasePolicy, skills: readonly string[]): string[] {
  if (skills.length === 0) failPolicy("npm package overlaySkills must be non-empty", 2);
  const spec = policy.manifest.allowlist.overlaySkills;
  const seen = new Set<string>();
  for (const skill of skills) {
    const forbidden = spec.forbiddenSkills.some((item) => item.toLowerCase() === skill.toLowerCase());
    if (forbidden || !spec.allowedNames.includes(skill)) {
      failPolicy(`overlay skill is not permitted for npm assembly: ${skill}`);
    }
    if (seen.has(skill)) failPolicy(`duplicate overlay skill in npm assembly: ${skill}`);
    seen.add(skill);
  }
  return [...skills];
}

function decodeVerifiedTarTree(
  tarGz: Buffer,
  kind: "source" | "platform",
  policy: LoadedReleasePolicy,
  overlaySkills: readonly string[],
): DecodedTarTree {
  const entries = decodeTarGz(tarGz);
  const byPath = new Map<string, TarEntry>();
  const rawDigests: Record<string, string> = {};
  const rawSchemas: Record<string, string> = {};
  const rawOverlays: Record<string, string> = {};
  const expectedSkillDocs = new Set(overlaySkills.map((name) => `skills/${name}/SKILL.md`));
  for (const entry of entries) {
    if (!isAllowlistedBundlePath(entry.path, kind, policy, overlaySkills)) {
      failPolicy(`unallowlisted file in ${kind} release archive: ${entry.path}`);
    }
    if ((entry.path === "SKILL.md" || entry.path.endsWith("/SKILL.md")) && !expectedSkillDocs.has(entry.path)) {
      failPolicy(`unexpected SKILL.md in ${kind} release archive: ${entry.path}`);
    }
    byPath.set(entry.path, entry);
    const hex = sha256Hex(entry.content);
    rawDigests[entry.path] = hex;
    if (/^schema\/[^/]+\.v1\.json$/u.test(entry.path)) rawSchemas[entry.path] = hex;
    if (entry.path.startsWith("skills/")) rawOverlays[entry.path] = sha256Bytes(entry.content);
  }
  const digests = sortedRecord(rawDigests);
  const lines = Object.entries(digests)
    .map(([rel, digest]) => `${rel}\t${digest}\n`)
    .join("");
  return {
    byPath,
    digests,
    schemaDigests: sortedRecord(rawSchemas),
    overlayHashes: sortedRecord(rawOverlays),
    treeSha256: sha256Hex(lines),
  };
}

function parseValidatedPluginManifest(
  entry: TarEntry,
  label: string,
  expectedVersion: string,
  validate: (raw: unknown) => string[],
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(entry.content.toString("utf8"));
  } catch {
    failPolicy(`sourceArchive ${label} contains invalid JSON`);
  }
  const obj = asObject(parsed);
  if (!obj || obj.version !== expectedVersion) {
    failPolicy(`sourceArchive ${label} version disagrees with "${expectedVersion}"`);
  }
  const issues = validate(obj);
  if (issues.length > 0) failPolicy(`sourceArchive ${label} invalid: ${issues.join("; ")}`);
  return obj;
}

function verifySourceVersionFiles(
  byPath: ReadonlyMap<string, TarEntry>,
  version: string,
): { description: string; keywords: string[] } {
  const versionEntry = requireTarEntry(byPath, "src/version.ts", "sourceArchive");
  const versionMatches = [
    ...versionEntry.content.toString("utf8").matchAll(/^export const RELEASE_VERSION = "([^"]+)";\r?$/gmu),
  ];
  if (versionMatches.length !== 1 || (versionMatches[0] as RegExpExecArray)[1] !== version) {
    failPolicy(`sourceArchive src/version.ts disagrees with canonical version "${version}"`);
  }
  parseValidatedPluginManifest(
    requireTarEntry(byPath, ".claude-plugin/plugin.json", "sourceArchive"),
    ".claude-plugin/plugin.json",
    version,
    validateClaudePluginManifest,
  );
  parseValidatedPluginManifest(
    requireTarEntry(byPath, ".codex-plugin/plugin.json", "sourceArchive"),
    ".codex-plugin/plugin.json",
    version,
    validateCodexPluginManifest,
  );
  const rootEntry = byPath.get("plugin.json");
  if (!rootEntry) {
    return { description: DEFAULT_NPM_DESCRIPTION, keywords: [...DEFAULT_NPM_KEYWORDS] };
  }
  const rootObj = parseValidatedPluginManifest(rootEntry, "plugin.json", version, validateRootPluginManifest);
  return {
    description: rootObj.description as string,
    keywords: [...(rootObj.keywords as string[])],
  };
}

function verifySourceRelease(
  input: AssembleNpmReleasePackagesInput,
  overlaySkills: readonly string[],
): VerifiedSourceRelease {
  const { sourceArchive, provenance, policy, version } = input;
  const actualSha = sha256Hex(sourceArchive.tarGz);
  const actualBytes = sourceArchive.tarGz.length;
  if (
    sourceArchive.kind !== "source" ||
    sourceArchive.version !== version ||
    sourceArchive.archiveSha256 !== actualSha ||
    sourceArchive.archiveBytes !== actualBytes ||
    provenance.sourceArchive.archiveFile !== sourceArchive.archiveFile ||
    provenance.sourceArchive.archiveSha256 !== actualSha ||
    provenance.sourceArchive.archiveBytes !== actualBytes
  ) {
    failPolicy("sourceArchive metadata or digest disagrees with verified release provenance");
  }
  const decoded = decodeVerifiedTarTree(sourceArchive.tarGz, "source", policy, overlaySkills);
  if (
    decoded.treeSha256 !== sourceArchive.treeSha256 ||
    decoded.treeSha256 !== provenance.sourceTreeSha256 ||
    !sameRecord(decoded.digests, sourceArchive.fileDigests) ||
    !allRecordsMatch(decoded.schemaDigests, [sourceArchive.schemaDigests, provenance.sourceArchive.schemaDigests]) ||
    !allRecordsMatch(decoded.overlayHashes, [sourceArchive.overlayHashes, provenance.sourceArchive.overlayHashes])
  ) {
    failPolicy("sourceArchive treeSha256, fileDigests, schemaDigests, or overlayHashes disagree with provenance");
  }
  for (const required of [
    ...policy.manifest.allowlist.sourceArchive.required,
    ...overlaySkills.map((s) => `skills/${s}/SKILL.md`),
  ]) {
    requireTarEntry(decoded.byPath, required, "sourceArchive");
  }
  const meta = verifySourceVersionFiles(decoded.byPath, version);
  return {
    decoded,
    description: meta.description,
    keywords: meta.keywords,
    schemaDigests: decoded.schemaDigests,
    overlayHashes: decoded.overlayHashes,
  };
}

function assertPlatformArchiveIdentity(
  platform: ReleasePlatform,
  input: AssembleNpmReleasePackagesInput,
  archive: AssembledPlatformArchive,
  provArt: PlatformArtifactProvenance,
): void {
  const binaryPath = input.policy.manifest.allowlist.platformArchive.binaryPath;
  const actualSha = sha256Hex(archive.tarGz);
  const actualBytes = archive.tarGz.length;
  if (
    archive.kind !== "platform" ||
    archive.platform !== platform ||
    archive.version !== input.version ||
    archive.denoTarget !== input.policy.targetsByPlatform[platform].denoTarget ||
    archive.binaryPathInArchive !== binaryPath ||
    archive.archiveSha256 !== actualSha ||
    archive.archiveBytes !== actualBytes ||
    provArt.archiveFile !== archive.archiveFile ||
    provArt.archiveSha256 !== actualSha ||
    provArt.archiveBytes !== actualBytes
  ) {
    failPolicy(`platformArchive ${platform} metadata or digest disagrees with release provenance`);
  }
}

function verifySinglePlatformRelease(
  platform: ReleasePlatform,
  input: AssembleNpmReleasePackagesInput,
  source: VerifiedSourceRelease,
  overlaySkills: readonly string[],
): VerifiedPlatformRelease {
  const archive = input.platformArchives[platform];
  const provArt = input.provenance.platformArtifacts.find(
    (item) => item.platform === platform,
  ) as PlatformArtifactProvenance;
  assertPlatformArchiveIdentity(platform, input, archive, provArt);
  const binaryPath = input.policy.manifest.allowlist.platformArchive.binaryPath;
  const decoded = decodeVerifiedTarTree(archive.tarGz, "platform", input.policy, overlaySkills);
  if (
    decoded.treeSha256 !== archive.treeSha256 ||
    !sameRecord(decoded.digests, archive.fileDigests) ||
    !allRecordsMatch(decoded.schemaDigests, [
      archive.schemaDigests,
      provArt.embeddedSchemaDigests,
      source.schemaDigests,
    ]) ||
    !allRecordsMatch(decoded.overlayHashes, [archive.overlayHashes, provArt.onDiskOverlayHashes, source.overlayHashes])
  ) {
    failPolicy(`platformArchive ${platform} treeSha256, fileDigests, schemaDigests, or overlayHashes disagree`);
  }
  for (const req of [
    ...input.policy.manifest.allowlist.platformArchive.required,
    ...overlaySkills.map((s) => `skills/${s}/SKILL.md`),
  ]) {
    requireTarEntry(decoded.byPath, req, `platformArchive ${platform}`);
  }
  const binEntry = requireTarEntry(decoded.byPath, binaryPath, `platformArchive ${platform}`);
  const binSha = sha256Hex(binEntry.content);
  if (
    (binEntry.mode & 0o111) === 0 ||
    binSha !== archive.binarySha256 ||
    binSha !== provArt.binarySha256 ||
    binEntry.content.length !== archive.binaryBytes ||
    binEntry.content.length !== provArt.binaryBytes
  ) {
    failPolicy(`platformArchive ${platform} compiled binary mode or digest disagrees with provenance`);
  }
  const sharedDigests: Record<string, string> = {};
  for (const [rel, digest] of Object.entries(decoded.digests)) {
    if (rel === binaryPath) continue;
    if (!Object.hasOwn(source.decoded.digests, rel) || source.decoded.digests[rel] !== digest) {
      failPolicy(`platformArchive ${platform} canonical asset "${rel}" diverges from sourceArchive`);
    }
    sharedDigests[rel] = digest;
  }
  return { platform, decoded, sharedDigests: sortedRecord(sharedDigests), provenanceArtifact: provArt };
}

function verifyAllPlatformReleases(
  input: AssembleNpmReleasePackagesInput,
  source: VerifiedSourceRelease,
  overlaySkills: readonly string[],
): Record<ReleasePlatform, VerifiedPlatformRelease> {
  const allowedKeys = new Set<string>(RELEASE_PLATFORMS);
  for (const key of Object.keys(input.platformArchives)) {
    if (!allowedKeys.has(key)) failPolicy(`unexpected platform archive key: ${key}`);
  }
  for (const required of RELEASE_PLATFORMS) {
    if (!Object.hasOwn(input.platformArchives, required)) {
      failPolicy(`missing required platform archive: ${required}`);
    }
  }
  const verified = {} as Record<ReleasePlatform, VerifiedPlatformRelease>;
  let baselineShared: Record<string, string> | undefined;
  for (const platform of RELEASE_PLATFORMS) {
    const plat = verifySinglePlatformRelease(platform, input, source, overlaySkills);
    if (baselineShared && !sameRecord(plat.sharedDigests, baselineShared)) {
      failPolicy(`platformArchive ${platform} canonical asset set differs from sibling platform archives`);
    }
    baselineShared ??= plat.sharedDigests;
    verified[platform] = plat;
  }
  return verified;
}

function buildPackagePlan(options: {
  kind: "launcher" | "platform";
  packageName: string;
  version: string;
  platform?: ReleasePlatform;
  manifest: Record<string, unknown>;
  payloadEntries: readonly TarEntry[];
}): BuiltPackagePlan {
  const manifestBytes = Buffer.from(`${JSON.stringify(options.manifest, null, 2)}\n`, "utf8");
  const byPath = new Map<string, TarEntry>();
  for (const entry of options.payloadEntries) byPath.set(entry.path, entry);
  byPath.set("package.json", { path: "package.json", content: manifestBytes, mode: 0o644 });
  const entries = [...byPath.keys()].sort().map((path) => byPath.get(path) as TarEntry);
  const files: NpmPackageFileRecord[] = [];
  const rawDigests: Record<string, string> = {};
  const manifestLines: string[] = [];
  for (const entry of entries) {
    const digest = sha256Hex(entry.content);
    const mode = entry.mode & 0o777;
    files.push({ path: entry.path, mode, bytes: entry.content.length, sha256: digest });
    rawDigests[entry.path] = digest;
    manifestLines.push(`${entry.path}\t${mode.toString(8).padStart(4, "0")}\t${entry.content.length}\t${digest}\n`);
  }
  const contentManifest = manifestLines.join("");
  const tarGz = encodeTarGz(
    entries.map((entry) => ({ path: `package/${entry.path}`, content: entry.content, mode: entry.mode })),
  );
  const tarballFile = `${options.packageName}-${options.version}.tgz`;
  return {
    entries,
    pkg: {
      kind: options.kind,
      packageName: options.packageName,
      version: options.version,
      ...(options.platform ? { platform: options.platform } : {}),
      manifest: options.manifest,
      manifestSha256: sha256Hex(manifestBytes),
      files,
      fileDigests: sortedRecord(rawDigests),
      contentManifest,
      contentManifestSha256: sha256Hex(contentManifest),
      tarballFile,
      tarballSha256: sha256Hex(tarGz),
      tarballBytes: tarGz.length,
      tarGz,
    },
  };
}

function buildPlatformPackagePlan(
  policy: LoadedReleasePolicy,
  version: string,
  verified: VerifiedPlatformRelease,
): BuiltPackagePlan {
  const spec = NPM_PLATFORM_SPECS[verified.platform];
  const repo = policy.manifest.product.repository;
  const owner = repo.split("/")[0] as string;
  const payloadEntries = [...verified.decoded.byPath.values()];
  const filesList = Object.keys(verified.decoded.digests);
  const manifest: Record<string, unknown> = {
    name: spec.packageName,
    version,
    description: `Compiled superman CLI binary and canonical assets for ${verified.platform}.`,
    license: policy.manifest.product.license,
    author: { name: owner },
    homepage: `https://github.com/${repo}#readme`,
    bugs: { url: `https://github.com/${repo}/issues` },
    repository: { type: "git", url: `git+https://github.com/${repo}.git` },
    os: [spec.os],
    cpu: [spec.cpu],
    ...("libc" in spec ? { libc: [spec.libc] } : {}),
    exports: { "./package.json": "./package.json" },
    files: filesList,
    publishConfig: { access: "public", provenance: true },
  };
  return buildPackagePlan({
    kind: "platform",
    packageName: spec.packageName,
    version,
    platform: verified.platform,
    manifest,
    payloadEntries,
  });
}

function createLauncherManifest(
  policy: LoadedReleasePolicy,
  version: string,
  source: VerifiedSourceRelease,
  optionalDependencies: Record<string, string>,
): Record<string, unknown> {
  const repo = policy.manifest.product.repository;
  const owner = repo.split("/")[0] as string;
  return {
    name: NPM_LAUNCHER_PACKAGE_NAME,
    version,
    description: source.description,
    license: policy.manifest.product.license,
    author: { name: owner },
    homepage: `https://github.com/${repo}#readme`,
    bugs: { url: `https://github.com/${repo}/issues` },
    repository: { type: "git", url: `git+https://github.com/${repo}.git` },
    keywords: source.keywords,
    type: "module",
    bin: { [NPM_LAUNCHER_BIN_NAME]: NPM_LAUNCHER_BIN_REL_PATH },
    exports: { "./package.json": "./package.json" },
    files: ["LICENSE", "README.md", NPM_LAUNCHER_BIN_REL_PATH],
    engines: { node: `>=${String(NPM_MIN_NODE_MAJOR)}` },
    publishConfig: { access: "public", provenance: true },
    optionalDependencies,
  };
}

function buildLauncherPackagePlan(
  policy: LoadedReleasePolicy,
  version: string,
  source: VerifiedSourceRelease,
  sharedAssetPaths: readonly string[],
): { plan: BuiltPackagePlan; launcherScriptSha256: string; optionalDependencies: Record<string, string> } {
  const binaryRelPath = policy.manifest.allowlist.platformArchive.binaryPath;
  const launcherScript = renderNpmLauncher({
    version,
    binaryRelPath,
    requiredAssetPaths: sharedAssetPaths,
    minNodeMajor: NPM_MIN_NODE_MAJOR,
  });
  const launcherBytes = Buffer.from(launcherScript, "utf8");
  const optionalDependencies = sortedRecord({
    [NPM_PLATFORM_SPECS["darwin-arm64"].packageName]: version,
    [NPM_PLATFORM_SPECS["linux-arm64"].packageName]: version,
    [NPM_PLATFORM_SPECS["linux-x64"].packageName]: version,
  });
  const readmeEntry = requireTarEntry(source.decoded.byPath, "README.md", "sourceArchive");
  const licenseEntry = requireTarEntry(source.decoded.byPath, "LICENSE", "sourceArchive");
  const payloadEntries: TarEntry[] = [
    { path: "LICENSE", content: licenseEntry.content, mode: 0o644 },
    { path: "README.md", content: readmeEntry.content, mode: 0o644 },
    { path: NPM_LAUNCHER_BIN_REL_PATH, content: launcherBytes, mode: 0o755 },
  ];
  return {
    plan: buildPackagePlan({
      kind: "launcher",
      packageName: NPM_LAUNCHER_PACKAGE_NAME,
      version,
      manifest: createLauncherManifest(policy, version, source, optionalDependencies),
      payloadEntries,
    }),
    launcherScriptSha256: sha256Hex(launcherBytes),
    optionalDependencies,
  };
}

function stageNpmPackagesToDisk(
  outputDir: string,
  version: string,
  plans: readonly BuiltPackagePlan[],
  provenanceJson: string,
): string {
  const outRoot = resolve(outputDir);
  const outState = inspectDirectoryRoot(outRoot, outRoot);
  if (outState.state === "invalid") failPolicy(outState.issue);
  const packagesRoot = join(outRoot, "packages");
  const pkgsState = inspectDirectoryRoot(packagesRoot, packagesRoot);
  if (pkgsState.state === "invalid") failPolicy(pkgsState.issue);
  const stagedTargets: { plan: BuiltPackagePlan; pkgDir: string }[] = [];
  for (const plan of plans) {
    const pkgDir = join(packagesRoot, plan.pkg.packageName);
    const pkgState = inspectDirectoryRoot(pkgDir, plan.pkg.packageName);
    if (pkgState.state === "invalid") failPolicy(pkgState.issue);
    if (pkgState.state === "directory" && readdirSync(pkgDir).length > 0) {
      failPolicy(`refusing to stage npm package into non-empty directory: ${pkgDir}`);
    }
    stagedTargets.push({ plan, pkgDir });
  }
  const provFilename = `superman-${version}-npm-packages.json`;
  const provPath = join(outRoot, provFilename);
  const provState = inspectOptionalRegularFile(provPath, provFilename);
  if (provState.state === "invalid") failPolicy(provState.issue);

  mkdirSync(packagesRoot, { recursive: true });
  for (const { plan, pkgDir } of stagedTargets) {
    mkdirSync(pkgDir, { recursive: true });
    for (const entry of plan.entries) {
      const dest = join(pkgDir, ...entry.path.split("/"));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, entry.content);
      if ((entry.mode & 0o111) !== 0) chmodSync(dest, 0o755);
    }
    plan.pkg.stagedDir = pkgDir;
  }
  writeFileSync(provPath, provenanceJson, "utf8");
  return provPath;
}

function buildPlatformProvenanceEntry(
  platform: ReleasePlatform,
  verified: VerifiedPlatformRelease,
  pkg: AssembledNpmPackage,
): NpmPackageSetProvenance["platformPackages"][number] {
  const spec = NPM_PLATFORM_SPECS[platform];
  return {
    platform,
    denoTarget: verified.provenanceArtifact.denoTarget,
    packageName: pkg.packageName,
    version: pkg.version,
    os: spec.os,
    cpu: spec.cpu,
    ...("libc" in spec ? { libc: spec.libc } : {}),
    sourcePlatformArchiveFile: verified.provenanceArtifact.archiveFile,
    sourcePlatformArchiveSha256: verified.provenanceArtifact.archiveSha256,
    binaryPath: verified.provenanceArtifact.binaryPath,
    binarySha256: verified.provenanceArtifact.binarySha256,
    binaryBytes: verified.provenanceArtifact.binaryBytes,
    compilerDenoSha256: verified.provenanceArtifact.compilerDenoSha256,
    denortBinarySha256: verified.provenanceArtifact.denortBinarySha256,
    tarballFile: pkg.tarballFile,
    tarballSha256: pkg.tarballSha256,
    tarballBytes: pkg.tarballBytes,
    manifestSha256: pkg.manifestSha256,
    contentManifestSha256: pkg.contentManifestSha256,
    fileDigests: pkg.fileDigests,
  };
}

function buildNpmProvenanceRecord(options: {
  input: AssembleNpmReleasePackagesInput;
  source: VerifiedSourceRelease;
  verifiedPlatforms: Record<ReleasePlatform, VerifiedPlatformRelease>;
  launcherPkg: AssembledNpmPackage;
  launcherScriptSha256: string;
  optionalDependencies: Record<string, string>;
  platformPkgs: Record<ReleasePlatform, AssembledNpmPackage>;
}): NpmPackageSetProvenance {
  const { input, source, verifiedPlatforms, launcherPkg, launcherScriptSha256, optionalDependencies, platformPkgs } =
    options;
  return {
    schema: NPM_PACKAGES_SCHEMA,
    publicationAuthorityGranted: false,
    oidcTrustedPublishingRequired: true,
    version: input.version,
    releaseTag: `${input.policy.manifest.product.tagPrefix}${input.version}`,
    repository: input.policy.manifest.product.repository,
    commitSha: input.provenance.commitSha,
    sourceTreeSha256: source.decoded.treeSha256,
    releaseManifestSha256: input.policy.manifestSha256,
    toolAssetsSha256: input.policy.toolAssetsSha256,
    runtimeManifestDigests: sortedRecord(input.policy.runtimeManifestDigests),
    sourceArchive: {
      archiveFile: input.sourceArchive.archiveFile,
      archiveSha256: input.sourceArchive.archiveSha256,
      archiveBytes: input.sourceArchive.archiveBytes,
    },
    canonicalAssets: {
      schemaDigests: source.schemaDigests,
      overlayHashes: source.overlayHashes,
      sharedAssetDigests: verifiedPlatforms["darwin-arm64"].sharedDigests,
    },
    launcherPackage: {
      packageName: launcherPkg.packageName,
      version: launcherPkg.version,
      tarballFile: launcherPkg.tarballFile,
      tarballSha256: launcherPkg.tarballSha256,
      tarballBytes: launcherPkg.tarballBytes,
      manifestSha256: launcherPkg.manifestSha256,
      launcherScriptSha256,
      contentManifestSha256: launcherPkg.contentManifestSha256,
      optionalDependencies,
      fileDigests: launcherPkg.fileDigests,
    },
    platformPackages: RELEASE_PLATFORMS.map((platform) =>
      buildPlatformProvenanceEntry(platform, verifiedPlatforms[platform], platformPkgs[platform]),
    ),
  };
}

function validateAssembleInput(input: AssembleNpmReleasePackagesInput): string[] {
  if (!parseStrictSemver(input.version)) {
    failPolicy(`invalid canonical release version: "${input.version}"`, 2);
  }
  if (input.expectedCommitSha !== undefined && !isCommitSha(input.expectedCommitSha)) {
    failPolicy(`invalid expectedCommitSha: "${input.expectedCommitSha}"`, 2);
  }
  const overlaySkills = normalizeNpmOverlaySkills(input.policy, input.overlaySkills);
  const provValidation = validateReleaseProvenance(input.provenance, input.policy);
  if (!provValidation.ok || !provValidation.releaseReady) {
    const reasons = [...provValidation.issues, ...provValidation.blockingUnknowns].join("; ");
    failPolicy(`release provenance is not verified and release-ready: ${reasons}`);
  }
  if (input.provenance.version !== input.version) {
    failPolicy(
      `release provenance version "${input.provenance.version}" disagrees with target version "${input.version}"`,
    );
  }
  if (input.expectedCommitSha !== undefined && input.provenance.commitSha !== input.expectedCommitSha) {
    failPolicy(
      `stale release provenance commit "${input.provenance.commitSha}" disagrees with expected "${input.expectedCommitSha}"`,
    );
  }
  return overlaySkills;
}

export function assembleNpmReleasePackages(input: AssembleNpmReleasePackagesInput): AssembledNpmPackageSet {
  const overlaySkills = validateAssembleInput(input);
  const source = verifySourceRelease(input, overlaySkills);
  const verifiedPlatforms = verifyAllPlatformReleases(input, source, overlaySkills);
  const sharedAssetPaths = Object.keys(verifiedPlatforms["darwin-arm64"].sharedDigests);
  const builtLauncher = buildLauncherPackagePlan(input.policy, input.version, source, sharedAssetPaths);
  const platformPlans = {} as Record<ReleasePlatform, BuiltPackagePlan>;
  const platformPkgs = {} as Record<ReleasePlatform, AssembledNpmPackage>;
  for (const platform of RELEASE_PLATFORMS) {
    const plan = buildPlatformPackagePlan(input.policy, input.version, verifiedPlatforms[platform]);
    platformPlans[platform] = plan;
    platformPkgs[platform] = plan.pkg;
  }

  const provenance = buildNpmProvenanceRecord({
    input,
    source,
    verifiedPlatforms,
    launcherPkg: builtLauncher.plan.pkg,
    launcherScriptSha256: builtLauncher.launcherScriptSha256,
    optionalDependencies: builtLauncher.optionalDependencies,
    platformPkgs,
  });
  const provenanceJson = `${JSON.stringify(provenance, null, 2)}\n`;
  const allPlans = [builtLauncher.plan, ...RELEASE_PLATFORMS.map((platform) => platformPlans[platform])];
  const writtenProvenancePath = input.outputDir
    ? stageNpmPackagesToDisk(input.outputDir, input.version, allPlans, provenanceJson)
    : undefined;

  return {
    version: input.version,
    launcher: builtLauncher.plan.pkg,
    platforms: platformPkgs,
    provenance,
    provenanceJson,
    provenanceSha256: sha256Hex(provenanceJson),
    ...(writtenProvenancePath ? { writtenProvenancePath } : {}),
  };
}
