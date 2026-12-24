import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { sortedRecord } from "./core/canonicalJson.ts";
import {
  inspectDirectoryRoot,
  inspectNestedDirectory,
  inspectOptionalRegularFile,
  walkRegularFiles,
} from "./core/fsSafe.ts";
import { sha256Bytes } from "./core/hash.ts";
import { asObject, text } from "./core/json.ts";
import type { HostRuntimeIdentity } from "./exec.ts";
import {
  renderClaudePluginManifest,
  renderCodexPluginManifest,
  resolveReleaseRoot,
  validateClaudePluginManifest,
  validateCodexPluginManifest,
} from "./harness.ts";
import { validateRootPluginManifest, validateSourceTreeReleaseVersion } from "./releaseVersion.ts";
import { FORBIDDEN_SKILL, SkillsFailure } from "./skills-policy.ts";
import { denoConfigTemplate, runtimeTemplate } from "./templates/runtime.ts";

export const RELEASE_ARCHIVE_FORMAT = "superman.release-archive/1";

const MAX_ARCHIVE_BYTES = 33_554_432;
const CONTROL_CHARS = /[\p{Cc}]/u;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_OVERLAY_NAMES = new Set(["ship", "adr-rule", "wiki-ingest", "wiki-lint", "plan-critic"]);
const EXACT_ALLOWLIST = new Set([
  "plugin.json",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  ".superman/runtime.json",
  ".superman/deno.json",
  "README.md",
  "LICENSE",
]);
const REQUIRED_RELEASE_FILES = [
  "src/main.ts",
  "schema/config.v1.json",
  "schema/lock.v1.json",
  "schema/receipt.v1.json",
  "schema/hook.v1.json",
  ".superman/runtime.json",
  ".superman/deno.json",
  "plugin.json",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  "README.md",
  "LICENSE",
] as const;

const DEFAULT_FIXTURE_MIT_LICENSE =
  'MIT License\n\nCopyright (c) 2026 r3dlex\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software and associated documentation files (the "Software"), to deal\nin the Software without restriction, including without limitation the rights\nto use, copy, modify, merge, publish, distribute, sublicense, and/or sell\ncopies of the Software, subject to the following conditions:\n\nTHE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.\n';

export type ReleaseArchive = {
  format: typeof RELEASE_ARCHIVE_FORMAT;
  version: string;
  overlaySkills: string[];
  entries: Record<string, Buffer>;
  sha256sums: Record<string, string>;
  overlayHashes: Record<string, string>;
};

export type BuildReleaseArchiveInput = {
  sourceRoot?: string;
  runtime?: HostRuntimeIdentity;
  version: string;
  repo?: string;
  owner?: string;
  overlaySkills: readonly string[];
  licenseText?: string;
};

export type VerifyReleaseTreeOptions = {
  overlaySkills: readonly string[];
  expectedSha256sums?: Record<string, string>;
  expectedOverlayHashes?: Record<string, string>;
};

export type ReleaseTreeVerification = {
  ok: boolean;
  files: Record<string, string>;
  overlayHashes: Record<string, string>;
  issues: string[];
};

function nullRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function isSafeRelativeReleasePath(relativePath: string): boolean {
  if (relativePath.includes("\\") || CONTROL_CHARS.test(relativePath)) return false;
  return relativePath
    .split("/")
    .every(
      (part) =>
        part.length > 0 &&
        part !== "." &&
        part !== ".." &&
        part.toLowerCase() !== "node_modules" &&
        part.toLowerCase() !== FORBIDDEN_SKILL &&
        !FORBIDDEN_KEYS.has(part),
    );
}

function isSchemaFilePath(relativePath: string): boolean {
  return /^schema\/[a-z0-9-]+\.v1\.json$/u.test(relativePath);
}

export function isAllowlistedReleasePath(relativePath: string, overlaySkills: readonly string[]): boolean {
  if (!isSafeRelativeReleasePath(relativePath)) return false;
  if (EXACT_ALLOWLIST.has(relativePath)) return true;
  if (relativePath.startsWith("src/") && relativePath.endsWith(".ts") && !relativePath.endsWith(".test.ts")) {
    return true;
  }
  if (isSchemaFilePath(relativePath)) return true;
  if (relativePath.startsWith("skills/")) {
    const parts = relativePath.split("/");
    const skillName = parts[1] as string;
    if (parts.length < 3 || !ALLOWED_OVERLAY_NAMES.has(skillName) || !overlaySkills.includes(skillName)) {
      return false;
    }
    const baseName = (parts.at(-1) as string).toLowerCase();
    return baseName !== "skill.md" || relativePath === `skills/${skillName}/SKILL.md`;
  }
  return false;
}

function validateOverlayList(overlaySkills: readonly string[]): string[] {
  if (!overlaySkills.length) throw new SkillsFailure("release overlaySkills must be non-empty", 2);
  const seen = new Set<string>();
  for (const name of overlaySkills) {
    if (!ALLOWED_OVERLAY_NAMES.has(name)) {
      throw new SkillsFailure(`overlay skill is not allowed in release tree: ${name}`, 1);
    }
    if (seen.has(name)) throw new SkillsFailure(`duplicate overlay skill in release tree: ${name}`, 1);
    seen.add(name);
  }
  return [...overlaySkills];
}

function collectFilesFromSubdir(
  sourceRoot: string,
  subdir: string,
  predicate: (rel: string) => boolean,
  entries: Record<string, Buffer>,
): void {
  const root = join(sourceRoot, subdir);
  const state = inspectDirectoryRoot(root, subdir);
  if (state.state !== "directory") {
    throw new SkillsFailure(`missing or invalid release source directory: ${subdir}`, 1);
  }
  const walked = walkRegularFiles(root, subdir, "release tree");
  if (walked.issues.length) throw new SkillsFailure(walked.issues.join("\n"), 1);
  for (const rel of walked.files) {
    if (predicate(rel)) entries[rel] = readFileSync(join(sourceRoot, rel));
  }
}

function collectOverlayEntries(
  sourceRoot: string,
  overlaySkills: readonly string[],
  entries: Record<string, Buffer>,
): void {
  const skillsState = inspectDirectoryRoot(join(sourceRoot, "skills"), "skills/");
  if (skillsState.state !== "directory") {
    throw new SkillsFailure("canonical skills/ directory is missing or invalid", 1);
  }
  for (const name of overlaySkills) {
    collectFilesFromSubdir(sourceRoot, `skills/${name}`, () => true, entries);
  }
}

function validateManifestBuffer(
  bytes: Buffer,
  rel: string,
  validator: (raw: unknown) => string[],
): { issues: string[]; version?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { issues: [`${rel} is invalid JSON`] };
  }
  const issues = validator(parsed);
  if (issues.length > 0) return { issues };
  return { issues, version: (parsed as { version: string }).version };
}

function assertNoPathCollisions(paths: readonly string[]): void {
  const seen = new Map<string, string>();
  for (const rel of paths) {
    const norm = rel.normalize("NFC").toLowerCase();
    const prior = seen.get(norm);
    if (prior !== undefined) throw new SkillsFailure(`release archive path collision: ${prior} and ${rel}`, 1);
    seen.set(norm, rel);
  }
  for (const rel of paths) {
    const parts = rel.normalize("NFC").toLowerCase().split("/");
    let prefix = "";
    for (const part of parts.slice(0, -1)) {
      prefix = prefix ? `${prefix}/${part}` : part;
      const prior = seen.get(prefix);
      if (prior !== undefined) {
        throw new SkillsFailure(`release archive path prefix collision: ${prior} and ${rel}`, 1);
      }
    }
  }
}

function collectArchiveManifestIssues(entries: Record<string, Buffer>, expectedVersion: string): string[] {
  const root = validateManifestBuffer(entries["plugin.json"] as Buffer, "plugin.json", validateRootPluginManifest);
  const claude = validateManifestBuffer(
    entries[".claude-plugin/plugin.json"] as Buffer,
    ".claude-plugin/plugin.json",
    validateClaudePluginManifest,
  );
  const codex = validateManifestBuffer(
    entries[".codex-plugin/plugin.json"] as Buffer,
    ".codex-plugin/plugin.json",
    validateCodexPluginManifest,
  );
  const issues = [...root.issues, ...claude.issues, ...codex.issues];
  if (!root.version) return issues;
  if (root.version !== expectedVersion) {
    issues.push(`plugin.json version "${root.version}" disagrees with archive version "${expectedVersion}"`);
  }
  for (const [rel, manifest] of [
    [".claude-plugin/plugin.json", claude],
    [".codex-plugin/plugin.json", codex],
  ] as const) {
    if (manifest.version && manifest.version !== root.version) {
      issues.push(`${rel} version "${manifest.version}" disagrees with plugin.json version "${root.version}"`);
    }
  }
  return issues;
}

function assertCompleteReleaseEntries(
  entries: Record<string, Buffer>,
  overlaySkills: readonly string[],
  expectedVersion: string,
): void {
  for (const required of REQUIRED_RELEASE_FILES) {
    if (!Object.hasOwn(entries, required)) {
      throw new SkillsFailure(`release archive is missing required file: ${required}`, 1);
    }
  }
  for (const name of overlaySkills) {
    const skillDoc = `skills/${name}/SKILL.md`;
    if (!Object.hasOwn(entries, skillDoc)) {
      throw new SkillsFailure(`release archive is missing canonical overlay skill: ${skillDoc}`, 1);
    }
  }
  const manifestIssues = collectArchiveManifestIssues(entries, expectedVersion);
  if (manifestIssues.length) throw new SkillsFailure(manifestIssues.join("\n"), 1);
}

function finalizeArchive(version: string, overlaySkills: string[], rawEntries: Record<string, Buffer>): ReleaseArchive {
  const entries = nullRecord<Buffer>();
  const sha256sums = nullRecord<string>();
  const overlayHashes = nullRecord<string>();
  for (const [rel, bytes] of Object.entries(rawEntries)) {
    if (!isAllowlistedReleasePath(rel, overlaySkills)) {
      throw new SkillsFailure(`non-allowlisted file in release archive: ${rel}`, 1);
    }
    const digest = sha256Bytes(bytes);
    entries[rel] = bytes;
    sha256sums[rel] = digest;
    if (rel.startsWith("skills/")) overlayHashes[rel] = digest;
  }
  assertNoPathCollisions(Object.keys(entries));
  assertCompleteReleaseEntries(entries, overlaySkills, version);
  return {
    format: RELEASE_ARCHIVE_FORMAT,
    version,
    overlaySkills,
    entries,
    sha256sums: sortedRecord(sha256sums),
    overlayHashes: sortedRecord(overlayHashes),
  };
}

export function buildFixtureReleaseArchive(input: BuildReleaseArchiveInput): ReleaseArchive {
  if (!text(input.version)) throw new SkillsFailure("release archive version must be non-empty", 2);
  const overlaySkills = validateOverlayList(input.overlaySkills);
  const sourceRoot = resolveReleaseRoot({ releaseRoot: input.sourceRoot, runtime: input.runtime });
  const entries = nullRecord<Buffer>();

  collectFilesFromSubdir(sourceRoot, "src", (rel) => rel.endsWith(".ts") && !rel.endsWith(".test.ts"), entries);
  collectFilesFromSubdir(sourceRoot, "schema", isSchemaFilePath, entries);
  collectOverlayEntries(sourceRoot, overlaySkills, entries);

  const readmeState = inspectOptionalRegularFile(join(sourceRoot, "README.md"), "README.md");
  if (readmeState.state !== "file") throw new SkillsFailure("README.md is missing or invalid", 1);
  entries["README.md"] = readFileSync(join(sourceRoot, "README.md"));

  const licenseState = inspectOptionalRegularFile(join(sourceRoot, "LICENSE"), "LICENSE");
  if (licenseState.state === "invalid") throw new SkillsFailure(licenseState.issue, 1);
  entries.LICENSE =
    licenseState.state === "file"
      ? readFileSync(join(sourceRoot, "LICENSE"))
      : Buffer.from(input.licenseText ?? DEFAULT_FIXTURE_MIT_LICENSE, "utf8");

  const repo = input.repo ?? "r3dlex/superman";
  const owner = input.owner ?? "r3dlex";
  const versionCheck = validateSourceTreeReleaseVersion(sourceRoot, input.version, repo, owner);
  if (!versionCheck.ok) throw new SkillsFailure(versionCheck.issues.join("\n"), 1);
  entries["plugin.json"] = readFileSync(join(sourceRoot, "plugin.json"));
  const claudeManifest = renderClaudePluginManifest({
    version: input.version,
    repo,
    owner,
  });
  const codexManifest = renderCodexPluginManifest({ version: input.version });
  entries[".claude-plugin/plugin.json"] = Buffer.from(`${JSON.stringify(claudeManifest, null, 2)}\n`, "utf8");
  entries[".codex-plugin/plugin.json"] = Buffer.from(`${JSON.stringify(codexManifest, null, 2)}\n`, "utf8");
  entries[".superman/runtime.json"] = Buffer.from(runtimeTemplate(), "utf8");
  entries[".superman/deno.json"] = Buffer.from(denoConfigTemplate(), "utf8");

  return finalizeArchive(input.version, overlaySkills, entries);
}

export function encodeReleaseArchive(archive: ReleaseArchive): Buffer {
  const files = nullRecord<string>();
  for (const rel of Object.keys(archive.entries).sort()) {
    files[rel] = (archive.entries[rel] as Buffer).toString("base64");
  }
  const payload = {
    format: archive.format,
    version: archive.version,
    overlaySkills: [...archive.overlaySkills].sort(),
    files,
    sha256sums: sortedRecord(archive.sha256sums),
  };
  const compressed = gzipSync(Buffer.from(`${JSON.stringify(payload)}\n`, "utf8"));
  compressed[9] = 0xff;
  return compressed;
}

function parseArchivePayload(bytes: Buffer): Record<string, unknown> {
  try {
    const parsed = JSON.parse(gunzipSync(bytes, { maxOutputLength: MAX_ARCHIVE_BYTES }).toString("utf8"));
    const obj = asObject(parsed);
    if (!obj) throw new Error("not object");
    return obj;
  } catch {
    throw new SkillsFailure("release archive is corrupted or invalid gzip JSON", 1);
  }
}

function decodeArchiveEntries(
  filesObj: Record<string, unknown>,
  sumsObj: Record<string, unknown>,
  overlaySkills: readonly string[],
): Record<string, Buffer> {
  const entries = nullRecord<Buffer>();
  for (const rel of Object.keys(filesObj)) {
    if (!isAllowlistedReleasePath(rel, overlaySkills)) {
      throw new SkillsFailure(`non-allowlisted file in release archive: ${rel}`, 1);
    }
    const encoded = filesObj[rel];
    if (
      typeof encoded !== "string" ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)
    ) {
      throw new SkillsFailure(`invalid encoded payload for ${rel}`, 1);
    }
    const decoded = Buffer.from(encoded, "base64");
    const expected = Object.hasOwn(sumsObj, rel) ? text(sumsObj[rel]) : undefined;
    if (!expected || sha256Bytes(decoded) !== expected) {
      throw new SkillsFailure(`release archive sha256 mismatch for ${rel}`, 1);
    }
    entries[rel] = decoded;
  }
  for (const rel of Object.keys(sumsObj)) {
    if (!Object.hasOwn(entries, rel)) {
      throw new SkillsFailure(`release archive missing file listed in sha256sums: ${rel}`, 1);
    }
  }
  return entries;
}

export function decodeReleaseArchive(bytes: Buffer): ReleaseArchive {
  const obj = parseArchivePayload(bytes);
  if (obj.format !== RELEASE_ARCHIVE_FORMAT) throw new SkillsFailure("unsupported release archive format", 1);
  const version = text(obj.version);
  if (!version) throw new SkillsFailure("release archive is missing version", 1);
  if (!Array.isArray(obj.overlaySkills) || !obj.overlaySkills.every((s) => typeof s === "string")) {
    throw new SkillsFailure("release archive is missing valid overlaySkills", 1);
  }
  const overlaySkills = validateOverlayList(obj.overlaySkills);
  const filesObj = asObject(obj.files);
  const sumsObj = asObject(obj.sha256sums);
  if (!filesObj || !sumsObj) throw new SkillsFailure("release archive is missing files or sha256sums", 1);
  const entries = decodeArchiveEntries(filesObj, sumsObj, overlaySkills);
  return finalizeArchive(version, overlaySkills, entries);
}

function assertSafeExtractTargets(root: string, entryPaths: readonly string[]): void {
  for (const rel of entryPaths) {
    const parentState = inspectNestedDirectory(root, rel.split("/").slice(0, -1));
    if (parentState.state === "invalid") throw new SkillsFailure(parentState.issue, 1);
    const destState = inspectOptionalRegularFile(join(root, rel), rel);
    if (destState.state === "invalid") throw new SkillsFailure(destState.issue, 1);
  }
}

function assertArchiveDigestsMatch(
  archive: ReleaseArchive,
  overlaySkills: readonly string[],
  entryPaths: readonly string[],
): void {
  for (const rel of entryPaths) {
    if (!isAllowlistedReleasePath(rel, overlaySkills)) {
      throw new SkillsFailure(`refusing non-allowlisted release entry: ${rel}`, 1);
    }
    const bytes = archive.entries[rel] as Buffer;
    const expected = Object.hasOwn(archive.sha256sums, rel) ? archive.sha256sums[rel] : undefined;
    if (!expected || sha256Bytes(bytes) !== expected) {
      throw new SkillsFailure(`release entry digest mismatch before extract: ${rel}`, 1);
    }
  }
  for (const rel of Object.keys(archive.sha256sums)) {
    if (!Object.hasOwn(archive.entries, rel)) {
      throw new SkillsFailure(`release archive missing file listed in sha256sums: ${rel}`, 1);
    }
  }
}

function prevalidateExtractArchive(archive: ReleaseArchive, root: string): string[] {
  const overlaySkills = validateOverlayList(archive.overlaySkills);
  const entryPaths = Object.keys(archive.entries);
  assertArchiveDigestsMatch(archive, overlaySkills, entryPaths);
  assertNoPathCollisions(entryPaths);
  assertCompleteReleaseEntries(archive.entries, overlaySkills, archive.version);
  assertSafeExtractTargets(root, entryPaths);
  return entryPaths;
}

export function extractReleaseArchive(archive: ReleaseArchive, targetDir: string): string {
  const root = resolve(targetDir);
  const rootState = inspectDirectoryRoot(root, root);
  if (rootState.state === "invalid") throw new SkillsFailure(rootState.issue, 1);
  const entryPaths = prevalidateExtractArchive(archive, root);
  mkdirSync(root, { recursive: true });
  for (const rel of entryPaths) {
    const dest = join(root, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, archive.entries[rel] as Buffer);
  }
  return root;
}

function compareExpectedHashes(
  observed: Record<string, string>,
  expected: Record<string, string>,
  label: string,
): string[] {
  const issues: string[] = [];
  for (const [rel, digest] of Object.entries(expected)) {
    const actual = Object.hasOwn(observed, rel) ? observed[rel] : undefined;
    if (!actual) issues.push(`${label} file missing: ${rel}`);
    else if (actual !== digest) issues.push(`${label} file hash differs: ${rel}`);
  }
  for (const rel of Object.keys(observed)) {
    if (!Object.hasOwn(expected, rel)) issues.push(`${label} contains unexpected file: ${rel}`);
  }
  return issues;
}

function collectExtractedManifestIssues(root: string, files: Record<string, string>): string[] {
  const issues: string[] = [];
  let rootVersion: string | undefined;
  if (Object.hasOwn(files, "plugin.json")) {
    const rootRes = validateManifestBuffer(
      readFileSync(join(root, "plugin.json")),
      "plugin.json",
      validateRootPluginManifest,
    );
    issues.push(...rootRes.issues);
    rootVersion = rootRes.version;
  }
  for (const [rel, validator] of [
    [".claude-plugin/plugin.json", validateClaudePluginManifest],
    [".codex-plugin/plugin.json", validateCodexPluginManifest],
  ] as const) {
    if (!Object.hasOwn(files, rel)) continue;
    const relRes = validateManifestBuffer(readFileSync(join(root, rel)), rel, validator);
    issues.push(...relRes.issues);
    if (rootVersion && relRes.version && relRes.version !== rootVersion) {
      issues.push(`${rel} version "${relRes.version}" disagrees with plugin.json version "${rootVersion}"`);
    }
  }
  return issues;
}

function collectRequiredAndSkillIssues(
  root: string,
  files: Record<string, string>,
  overlaySkills: readonly string[],
): string[] {
  const issues: string[] = [];
  for (const required of REQUIRED_RELEASE_FILES) {
    if (!Object.hasOwn(files, required)) issues.push(`release tree is missing required file: ${required}`);
  }
  issues.push(...collectExtractedManifestIssues(root, files));
  const expectedSkillDocs = new Set(overlaySkills.map((name) => `skills/${name}/SKILL.md`));
  for (const doc of expectedSkillDocs) {
    if (!Object.hasOwn(files, doc)) issues.push(`release tree is missing canonical overlay skill: ${doc}`);
  }
  for (const rel of Object.keys(files)) {
    const baseName = (rel.split("/").at(-1) as string).toLowerCase();
    if (baseName === "skill.md" && !expectedSkillDocs.has(rel)) {
      issues.push(`unexpected or duplicate SKILL.md in release tree: ${rel}`);
    }
  }
  return issues;
}

export function verifyExtractedReleaseTree(
  treeRoot: string,
  options: VerifyReleaseTreeOptions,
): ReleaseTreeVerification {
  const overlaySkills = validateOverlayList(options.overlaySkills);
  const root = resolveReleaseRoot({ releaseRoot: treeRoot });
  const walked = walkRegularFiles(root, "", "release tree");
  const issues = [...walked.issues];
  const files = nullRecord<string>();
  const overlayHashes = nullRecord<string>();

  for (const rel of walked.files) {
    const digest = sha256Bytes(readFileSync(join(root, rel)));
    files[rel] = digest;
    if (rel.startsWith("skills/")) overlayHashes[rel] = digest;
    if (!isAllowlistedReleasePath(rel, overlaySkills)) {
      issues.push(`file is outside §12.1 release allowlist: ${rel}`);
    }
  }
  issues.push(...collectRequiredAndSkillIssues(root, files, overlaySkills));
  if (options.expectedSha256sums) {
    issues.push(...compareExpectedHashes(files, options.expectedSha256sums, "release tree"));
  }
  if (options.expectedOverlayHashes) {
    issues.push(...compareExpectedHashes(overlayHashes, options.expectedOverlayHashes, "canonical overlay"));
  }
  return { ok: issues.length === 0, files: sortedRecord(files), overlayHashes: sortedRecord(overlayHashes), issues };
}
