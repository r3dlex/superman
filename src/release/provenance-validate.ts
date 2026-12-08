// Fail-closed validator for `superman.release-provenance/1` manifests consumed
// by ticket 11 before release promotion. Verifies every top-level identity,
// strict allowed-key sets, runtime manifest digests, source archive/conformance,
// finite bounded source coverage and mutation metrics, exact-archive Trivy
// scans, and every platform artifact's pins, compile flags, schema/overlay
// parity, and native conformance.
import { asObject, nonEmptyText } from "../json.ts";
import { SCHEMA_NAMES } from "../schema.ts";
import { isCommitSha } from "../skills-policy.ts";
import { isAllowlistedBundlePath } from "./assemble.ts";
import {
  hasControlChars,
  isSafeSingleFilename,
  OVERLAY_SHA256,
  SHA256_HEX,
  sameRecord,
  sameStringArray,
  VERSION_PATTERN,
} from "./common.ts";
import { validateCompileFlags } from "./compile.ts";
import { REQUIRED_BINARY_CONFORMANCE_CHECKS, REQUIRED_SOURCE_CONFORMANCE_CHECKS } from "./conformance.ts";
import {
  type LoadedReleasePolicy,
  RELEASE_PLATFORMS,
  RELEASE_PROVENANCE_SCHEMA,
  type ReleasePlatform,
} from "./manifest.ts";
import type { ReleaseProvenanceValidation } from "./provenance-types.ts";

const COVERAGE_FLOOR = 90;
const COVERAGE_KEYS = ["lines", "statements", "branches", "functions"] as const;
const MUTATION_KEYS = ["score", "killed", "survived", "timeout", "noCoverage"] as const;
const CONFORMANCE_CHECK_STATUSES = new Set(["pass", "fail", "tool-failure", "unverified"]);
const EXPECTED_SCHEMA_KEYS = new Set(SCHEMA_NAMES.map((name) => `schema/${name}.v1.json`));

const SOURCE_ARCHIVE_KEYS = new Set([
  "archiveFile",
  "archiveSha256",
  "archiveBytes",
  "schemaDigests",
  "overlayHashes",
  "conformance",
]);
const SOURCE_CONFORMANCE_KEYS = new Set(["status", "checks", "failures", "unknowns"]);
const NATIVE_CONFORMANCE_KEYS = new Set([
  "status",
  "nativeHostVerified",
  "runnerLabels",
  "checks",
  "failures",
  "unknowns",
]);
const CHECK_ITEM_KEYS = new Set(["id", "status", "detail"]);
const SOURCE_MEASUREMENT_KEYS = new Set([
  "status",
  "distinctFromBinaryConformance",
  "measuredCommitSha",
  "coverage",
  "mutation",
  "delegationInvalidated",
  "note",
]);
const COVERAGE_KEY_SET = new Set<string>(COVERAGE_KEYS);
const MUTATION_KEY_SET = new Set<string>(MUTATION_KEYS);
const TRIVY_KEYS = new Set(["status", "requiredBeforeReleaseByTicket11", "artifacts"]);
const TRIVY_ARTIFACT_KEYS = new Set(["status", "digest"]);
const SIGNING_KEYS = new Set(["claimed", "status", "note"]);
const BYTE_REPRO_KEYS = new Set(["claimed", "note"]);

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
  issues: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) issues.push(`${label} contains unknown key: ${key}`);
  }
}

function readStringMap(raw: unknown): Record<string, string> | undefined {
  const obj = asObject(raw);
  if (!obj) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== "string" || !v.length) return undefined;
    out[k] = v;
  }
  return out;
}

function readValidatedSchemaMap(raw: unknown, label: string, issues: string[]): Record<string, string> | undefined {
  const map = readStringMap(raw);
  if (!map || !Object.keys(map).length) {
    issues.push(`${label} must be a non-empty digest map`);
    return undefined;
  }
  for (const requiredKey of EXPECTED_SCHEMA_KEYS) {
    if (!Object.hasOwn(map, requiredKey)) {
      issues.push(`${label} is missing required schema digest: ${requiredKey}`);
    }
  }
  for (const [key, value] of Object.entries(map)) {
    if (!EXPECTED_SCHEMA_KEYS.has(key)) {
      issues.push(`${label} contains unexpected schema path: ${key}`);
    } else if (!SHA256_HEX.test(value)) {
      issues.push(`${label} has invalid sha256 digest for ${key}`);
    }
  }
  return map;
}

function isSafeOverlayPath(relPath: string, policy: LoadedReleasePolicy): boolean {
  return (
    relPath.startsWith("skills/") &&
    isAllowlistedBundlePath(relPath, "platform", policy, policy.manifest.allowlist.overlaySkills.allowedNames)
  );
}

function readValidatedOverlayMap(
  raw: unknown,
  policy: LoadedReleasePolicy,
  label: string,
  issues: string[],
): Record<string, string> | undefined {
  const map = readStringMap(raw);
  if (!map || !Object.keys(map).length) {
    issues.push(`${label} must be a non-empty hash map`);
    return undefined;
  }
  let hasSkillDoc = false;
  for (const [key, value] of Object.entries(map)) {
    if (!isSafeOverlayPath(key, policy)) {
      issues.push(`${label} contains unsafe or unapproved overlay path: ${key}`);
      continue;
    }
    if (!OVERLAY_SHA256.test(value)) {
      issues.push(`${label} has invalid sha256 digest for ${key}`);
    }
    if (key.endsWith("/SKILL.md")) hasSkillDoc = true;
  }
  if (!hasSkillDoc) {
    issues.push(`${label} must include at least one canonical overlay SKILL.md`);
  }
  return map;
}

function isPositiveInt(raw: unknown): boolean {
  return Number.isInteger(raw) && (raw as number) > 0;
}

function validateNonEmptyStringList(raw: unknown, label: string, issues: string[]): string[] | undefined {
  if (!Array.isArray(raw)) {
    issues.push(`${label} must be an array`);
    return undefined;
  }
  if (!raw.every((item) => typeof item === "string" && item.trim().length > 0)) {
    issues.push(`${label} must contain non-empty strings`);
    return undefined;
  }
  return raw;
}

function validateConformanceChecks(
  rawChecks: unknown,
  status: unknown,
  requiredCheckIds: readonly string[],
  label: string,
  issues: string[],
): void {
  if (!Array.isArray(rawChecks)) {
    issues.push(`${label}.checks must be an array`);
    return;
  }
  const seenIds = new Set<string>();
  let allPass = rawChecks.length > 0;
  for (const item of rawChecks) {
    const check = asObject(item);
    if (!check) {
      allPass = false;
      issues.push(`${label}.checks entries must be objects`);
      continue;
    }
    rejectUnknownKeys(check, CHECK_ITEM_KEYS, `${label}.checks[]`, issues);
    const id = nonEmptyText(check.id);
    if (!id) {
      issues.push(`${label}.checks[] id must be a non-empty string`);
    } else if (seenIds.has(id)) {
      issues.push(`${label}.checks contains duplicate check id: ${id}`);
    } else {
      seenIds.add(id);
    }
    if (!CONFORMANCE_CHECK_STATUSES.has(check.status as string)) {
      issues.push(`${label}.checks[] has invalid status: ${String(check.status)}`);
    } else if (check.status !== "pass") {
      allPass = false;
    }
    if (typeof check.detail !== "string") {
      issues.push(`${label}.checks[] detail must be a string`);
    }
  }
  if (status === "pass") {
    if (!allPass) {
      issues.push(`${label}.checks must be non-empty and all pass`);
      return;
    }
    for (const requiredId of requiredCheckIds) {
      if (!seenIds.has(requiredId)) {
        issues.push(`${label}.checks is missing required check: ${requiredId}`);
      }
    }
  }
}

function validateConformanceDetails(options: {
  conf: Record<string, unknown>;
  label: string;
  requiredCheckIds: readonly string[];
  allowedKeys: ReadonlySet<string>;
  issues: string[];
  blockingUnknowns: string[];
  expectedRunnerLabels?: readonly string[];
}): void {
  const { conf, label, requiredCheckIds, allowedKeys, issues, blockingUnknowns, expectedRunnerLabels } = options;
  rejectUnknownKeys(conf, allowedKeys, label, issues);
  const failureItems = validateNonEmptyStringList(conf.failures, `${label}.failures`, issues);
  if (failureItems && failureItems.length > 0) {
    issues.push(`${label} records ${failureItems.length} failure(s)`);
  }
  const unknownItems = validateNonEmptyStringList(conf.unknowns, `${label}.unknowns`, issues);
  if (unknownItems) {
    for (const u of unknownItems) blockingUnknowns.push(`${label}: ${u}`);
  }
  validateConformanceChecks(conf.checks, conf.status, requiredCheckIds, label, issues);
  if (
    expectedRunnerLabels &&
    (!Array.isArray(conf.runnerLabels) || !sameStringArray(conf.runnerLabels as string[], expectedRunnerLabels))
  ) {
    issues.push(`${label}.runnerLabels disagree with target manifest`);
  }
}

function validateSourceArchiveSection(
  raw: unknown,
  policy: LoadedReleasePolicy,
  version: string | undefined,
  issues: string[],
  blockingUnknowns: string[],
): {
  verifiedArchive?: { file: string; sha256: string };
  schemaDigests?: Record<string, string>;
  overlayHashes?: Record<string, string>;
} {
  const src = asObject(raw);
  if (!src) {
    issues.push("sourceArchive must be an object");
    return {};
  }
  rejectUnknownKeys(src, SOURCE_ARCHIVE_KEYS, "sourceArchive", issues);
  const archiveFile = nonEmptyText(src.archiveFile);
  const expectedName = version
    ? policy.manifest.allowlist.sourceArchive.archiveNameTemplate.replace("{version}", version)
    : undefined;
  if (!archiveFile || !isSafeSingleFilename(archiveFile) || (expectedName && archiveFile !== expectedName)) {
    issues.push(`sourceArchive.archiveFile is invalid: ${String(src.archiveFile)}`);
  }
  const archiveSha256 = nonEmptyText(src.archiveSha256);
  if (!archiveSha256 || !SHA256_HEX.test(archiveSha256)) {
    issues.push("sourceArchive.archiveSha256 must be a valid sha256 digest");
  }
  if (!isPositiveInt(src.archiveBytes)) issues.push("sourceArchive.archiveBytes must be a positive integer");
  const schemaDigests = readValidatedSchemaMap(src.schemaDigests, "sourceArchive.schemaDigests", issues);
  const overlayHashes = readValidatedOverlayMap(src.overlayHashes, policy, "sourceArchive.overlayHashes", issues);
  const conf = asObject(src.conformance);
  if (!conf) {
    issues.push("sourceArchive.conformance must be an object");
  } else {
    if (conf.status === "missing" || conf.status === "unverified") {
      blockingUnknowns.push(`sourceArchive.conformance status is ${conf.status}`);
    } else if (conf.status !== "pass") {
      issues.push(`sourceArchive.conformance status is ${String(conf.status)}`);
    }
    validateConformanceDetails({
      conf,
      label: "sourceArchive.conformance",
      requiredCheckIds: REQUIRED_SOURCE_CONFORMANCE_CHECKS,
      allowedKeys: SOURCE_CONFORMANCE_KEYS,
      issues,
      blockingUnknowns,
    });
  }
  const verifiedArchive =
    archiveFile && isSafeSingleFilename(archiveFile) && archiveSha256 && SHA256_HEX.test(archiveSha256)
      ? { file: archiveFile, sha256: archiveSha256 }
      : undefined;
  return { verifiedArchive, schemaDigests, overlayHashes };
}

function validateSourceMeasurementSection(
  raw: unknown,
  commitSha: unknown,
  issues: string[],
  blockingUnknowns: string[],
): void {
  const srcMeas = asObject(raw);
  if (srcMeas?.distinctFromBinaryConformance !== true) {
    issues.push("sourceMeasurement.distinctFromBinaryConformance must be true");
    return;
  }
  rejectUnknownKeys(srcMeas, SOURCE_MEASUREMENT_KEYS, "sourceMeasurement", issues);
  if (!nonEmptyText(srcMeas.note)) issues.push("sourceMeasurement.note must be a non-empty string");
  if (srcMeas.status === "missing") {
    blockingUnknowns.push("sourceMeasurement status is missing");
    return;
  }
  if (srcMeas.status !== "pass") {
    issues.push(`sourceMeasurement status is ${String(srcMeas.status)}`);
    return;
  }
  if (
    typeof srcMeas.measuredCommitSha !== "string" ||
    !isCommitSha(srcMeas.measuredCommitSha) ||
    srcMeas.measuredCommitSha !== commitSha
  ) {
    issues.push("sourceMeasurement.measuredCommitSha disagrees with provenance commitSha");
  }
  if (srcMeas.delegationInvalidated !== false) {
    issues.push("sourceMeasurement.delegationInvalidated must be false");
  }
  const cov = asObject(srcMeas.coverage);
  if (!cov) {
    blockingUnknowns.push("sourceMeasurement.coverage is missing");
  } else {
    rejectUnknownKeys(cov, COVERAGE_KEY_SET, "sourceMeasurement.coverage", issues);
    for (const key of COVERAGE_KEYS) {
      const value = cov[key];
      if (!Number.isFinite(value) || (value as number) < COVERAGE_FLOOR || (value as number) > 100) {
        issues.push(`sourceMeasurement.coverage.${key} must be a finite number >= ${COVERAGE_FLOOR} and <= 100`);
      }
    }
  }
  const mut = asObject(srcMeas.mutation);
  if (!mut) {
    blockingUnknowns.push("sourceMeasurement.mutation is missing");
  } else {
    rejectUnknownKeys(mut, MUTATION_KEY_SET, "sourceMeasurement.mutation", issues);
    const killedOk = Number.isInteger(mut.killed) && (mut.killed as number) > 0;
    const scoreOk = typeof mut.score === "number" && mut.score > 0 && mut.score <= 100;
    if (!killedOk || !scoreOk || mut.survived !== 0 || mut.timeout !== 0 || mut.noCoverage !== 0) {
      issues.push(
        "sourceMeasurement.mutation must have finite metrics with positive killed, valid score, and 0 survived, timeout, and noCoverage",
      );
    }
  }
}

function validateTrivySection(
  raw: unknown,
  expectedArchives: readonly { file: string; sha256: string }[],
  missingPlatform: boolean,
  issues: string[],
  blockingUnknowns: string[],
): void {
  const trivy = asObject(raw);
  if (trivy?.requiredBeforeReleaseByTicket11 !== true) {
    issues.push("trivyScans.requiredBeforeReleaseByTicket11 must be true");
    return;
  }
  rejectUnknownKeys(trivy, TRIVY_KEYS, "trivyScans", issues);
  if (trivy.status === "unverified") {
    blockingUnknowns.push("trivyScans status is unverified");
  } else if (trivy.status !== "pass") {
    issues.push(`trivyScans status is ${String(trivy.status)}`);
  }
  const artifacts = asObject(trivy.artifacts);
  if (!artifacts) {
    issues.push("trivyScans.artifacts must be an object");
    return;
  }
  if (!expectedArchives.length && !Object.keys(artifacts).length) {
    issues.push("trivyScans.artifacts must cover release archives");
    return;
  }
  const expectedNames = new Set(expectedArchives.map((item) => item.file));
  for (const key of Object.keys(artifacts)) {
    if (!expectedNames.has(key)) {
      issues.push(`trivyScans.artifacts contains unexpected entry: ${key}`);
    }
  }
  let anyNotPass = missingPlatform;
  for (const item of expectedArchives) {
    const scan = asObject(Object.hasOwn(artifacts, item.file) ? artifacts[item.file] : undefined);
    if (!scan) {
      issues.push(`trivyScans.artifacts is missing scan entry for ${item.file}`);
      continue;
    }
    rejectUnknownKeys(scan, TRIVY_ARTIFACT_KEYS, `trivyScans.artifacts.${item.file}`, issues);
    if (scan.digest !== item.sha256) {
      issues.push(`trivyScans digest mismatch for ${item.file}`);
    } else if (scan.status === "unverified") {
      blockingUnknowns.push(`trivyScans entry for ${item.file} is unverified`);
      anyNotPass = true;
    } else if (scan.status !== "pass") {
      issues.push(`trivyScans entry for ${item.file} has status ${String(scan.status)}`);
    }
  }
  if (trivy.status === "pass" && anyNotPass) {
    issues.push("trivyScans status cannot be pass when artifact scans are not all pass");
  }
}

function validatePlatformEntry(options: {
  rawEntry: unknown;
  policy: LoadedReleasePolicy;
  version: string | undefined;
  sourceSchemas: Record<string, string> | undefined;
  sourceOverlay: Record<string, string> | undefined;
  seen: Set<string>;
  expectedArchives: { file: string; sha256: string }[];
  issues: string[];
  blockingUnknowns: string[];
}): void {
  const { rawEntry, policy, version, sourceSchemas, sourceOverlay, seen, expectedArchives, issues, blockingUnknowns } =
    options;
  const entry = asObject(rawEntry);
  if (!entry) {
    issues.push("platformArtifacts entry must be an object");
    return;
  }
  for (const field of policy.manifest.provenanceSchema.platformArtifactFields) {
    if (!Object.hasOwn(entry, field)) issues.push(`platformArtifact missing required field: ${field}`);
  }
  const platform = nonEmptyText(entry.platform) as ReleasePlatform | undefined;
  if (!platform || !RELEASE_PLATFORMS.includes(platform)) {
    issues.push(`unknown platform in platformArtifacts: ${String(entry.platform)}`);
    return;
  }
  const allowedPlatformKeys = new Set([
    ...policy.manifest.provenanceSchema.platformArtifactFields,
    "denortZipVerified",
  ]);
  rejectUnknownKeys(entry, allowedPlatformKeys, platform, issues);
  if (seen.has(platform)) {
    issues.push(`duplicate platform in platformArtifacts: ${platform}`);
    return;
  }
  seen.add(platform);
  const target = policy.targetsByPlatform[platform];
  const archiveFile = nonEmptyText(entry.archiveFile);
  const expectedArchiveFile = version ? target.archiveNameTemplate.replace("{version}", version) : undefined;
  if (
    !archiveFile ||
    !isSafeSingleFilename(archiveFile) ||
    (expectedArchiveFile && archiveFile !== expectedArchiveFile)
  ) {
    issues.push(`${platform}: archiveFile mismatch`);
  }
  if (entry.denoTarget !== target.denoTarget) issues.push(`${platform}: denoTarget mismatch`);
  if (entry.binaryPath !== policy.manifest.allowlist.platformArchive.binaryPath) {
    issues.push(`${platform}: binaryPath mismatch`);
  }
  if (!isPositiveInt(entry.archiveBytes) || !isPositiveInt(entry.binaryBytes)) {
    issues.push(`${platform}: archiveBytes and binaryBytes must be positive integers`);
  }
  if (entry.compilerDenoSha256 !== target.deno.binarySha256)
    issues.push(`${platform}: compilerDenoSha256 pin mismatch`);
  if (entry.denortZipSha256 !== target.denort.sha256 || entry.denortBinarySha256 !== target.denort.binarySha256) {
    issues.push(`${platform}: denort pin mismatch`);
  }
  if (entry.denortZipVerified === false) {
    blockingUnknowns.push(`${platform}: denort zip digest was not verified from archive file`);
  } else if (entry.denortZipVerified !== true) {
    issues.push(`${platform}: denortZipVerified must be a boolean`);
  }
  const archiveSha256 = nonEmptyText(entry.archiveSha256);
  const binarySha256 = nonEmptyText(entry.binarySha256);
  if (!archiveSha256 || !SHA256_HEX.test(archiveSha256) || !binarySha256 || !SHA256_HEX.test(binarySha256)) {
    issues.push(`${platform}: invalid archive or binary sha256`);
  } else if (archiveFile && isSafeSingleFilename(archiveFile)) {
    expectedArchives.push({ file: archiveFile, sha256: archiveSha256 });
  }
  if (entry.capabilityProfile !== policy.manifest.compileRecipe.capabilities.profileRef) {
    issues.push(`${platform}: capabilityProfile mismatch`);
  }
  if (!Array.isArray(entry.compileArgv) || !entry.compileArgv.every((a) => typeof a === "string" && a.length > 0)) {
    issues.push(`${platform}: compileArgv must be a non-empty string array`);
  } else {
    try {
      validateCompileFlags(entry.compileArgv, policy, target.denoTarget);
    } catch (err) {
      issues.push(`${platform}: invalid compileArgv: ${(err as Error).message}`);
    }
  }
  const schemas = readValidatedSchemaMap(entry.embeddedSchemaDigests, `${platform}: embeddedSchemaDigests`, issues);
  if (!schemas || (sourceSchemas && !sameRecord(schemas, sourceSchemas))) {
    issues.push(`${platform}: embeddedSchemaDigests disagree with sourceArchive`);
  }
  const overlay = readValidatedOverlayMap(
    entry.onDiskOverlayHashes,
    policy,
    `${platform}: onDiskOverlayHashes`,
    issues,
  );
  if (!overlay || (sourceOverlay && !sameRecord(overlay, sourceOverlay))) {
    issues.push(`${platform}: onDiskOverlayHashes disagree with sourceArchive`);
  }
  const conf = asObject(entry.nativeConformance);
  if (!conf) {
    issues.push(`${platform}: nativeConformance must be an object`);
  } else {
    if (typeof conf.nativeHostVerified !== "boolean") {
      issues.push(`${platform}: nativeConformance.nativeHostVerified must be boolean`);
    }
    if (conf.status === "missing" || conf.status === "unverified") {
      blockingUnknowns.push(`${platform}: native conformance not verified as pass`);
    } else if (conf.status !== "pass") {
      issues.push(`${platform}: nativeConformance status is ${String(conf.status)}`);
      blockingUnknowns.push(`${platform}: native conformance not verified as pass`);
    } else if (conf.nativeHostVerified !== true) {
      issues.push(`${platform}: nativeConformance pass requires nativeHostVerified=true`);
      blockingUnknowns.push(`${platform}: native conformance not verified as pass`);
    }
    validateConformanceDetails({
      conf,
      label: `${platform}: nativeConformance`,
      requiredCheckIds: REQUIRED_BINARY_CONFORMANCE_CHECKS,
      allowedKeys: NATIVE_CONFORMANCE_KEYS,
      issues,
      blockingUnknowns,
      expectedRunnerLabels: target.nativeRunnerLabels,
    });
  }
}

export function validateReleaseProvenance(raw: unknown, policy: LoadedReleasePolicy): ReleaseProvenanceValidation {
  const obj = asObject(raw);
  if (!obj) {
    return { ok: false, releaseReady: false, issues: ["provenance must be a JSON object"], blockingUnknowns: [] };
  }
  const issues: string[] = [];
  const blockingUnknowns: string[] = [];

  for (const field of policy.manifest.provenanceSchema.requiredFields) {
    if (!Object.hasOwn(obj, field)) issues.push(`provenance missing required field: ${field}`);
  }
  const allowedTopKeys = new Set([...policy.manifest.provenanceSchema.requiredFields, "uploadAuthorityInBuildJobs"]);
  rejectUnknownKeys(obj, allowedTopKeys, "provenance", issues);
  if (obj.schema !== RELEASE_PROVENANCE_SCHEMA) issues.push(`unsupported provenance schema: ${String(obj.schema)}`);
  if (obj.uploadAuthorityInBuildJobs !== false) issues.push("uploadAuthorityInBuildJobs must be false");
  if (obj.license !== "MIT") issues.push("provenance license must be MIT");
  const version = nonEmptyText(obj.version);
  const validVersion = version && VERSION_PATTERN.test(version) ? version : undefined;
  if (!validVersion) issues.push(`invalid provenance version: ${String(obj.version)}`);
  else if (obj.releaseTag !== `${policy.manifest.product.tagPrefix}${validVersion}`) {
    issues.push(`provenance releaseTag disagrees with version ${validVersion}`);
  }
  if (obj.repository !== policy.manifest.product.repository) issues.push("provenance repository disagrees with policy");
  if (typeof obj.commitSha !== "string" || !isCommitSha(obj.commitSha)) issues.push("provenance commitSha is invalid");
  const workflow = nonEmptyText(obj.workflow);
  const runId = nonEmptyText(obj.runId);
  const runAttempt = nonEmptyText(obj.runAttempt);
  if (
    !workflow ||
    !runId ||
    !runAttempt ||
    hasControlChars(workflow) ||
    hasControlChars(runId) ||
    hasControlChars(runAttempt)
  ) {
    issues.push("provenance workflow, runId, and runAttempt must be non-empty strings without control characters");
  }
  if (typeof obj.sourceTreeSha256 !== "string" || !SHA256_HEX.test(obj.sourceTreeSha256)) {
    issues.push("provenance sourceTreeSha256 is invalid");
  }
  if (obj.releaseManifestSha256 !== policy.manifestSha256) issues.push("releaseManifestSha256 disagrees with policy");
  if (obj.toolAssetsSha256 !== policy.toolAssetsSha256) issues.push("toolAssetsSha256 disagrees with policy");
  const rtDigests = readStringMap(obj.runtimeManifestDigests);
  if (!rtDigests || !sameRecord(rtDigests, policy.runtimeManifestDigests)) {
    issues.push("runtimeManifestDigests disagree with policy");
  }
  const signing = asObject(obj.signing);
  if (signing?.claimed !== false) {
    issues.push("signing.claimed must be false");
  } else {
    rejectUnknownKeys(signing, SIGNING_KEYS, "signing", issues);
    if (!nonEmptyText(signing.status)) issues.push("signing.status must be a non-empty string");
    if (!nonEmptyText(signing.note)) issues.push("signing.note must be a non-empty string");
  }
  const byteRepro = asObject(obj.byteReproducibility);
  if (byteRepro?.claimed !== false) {
    issues.push("byteReproducibility.claimed must be false");
  } else {
    rejectUnknownKeys(byteRepro, BYTE_REPRO_KEYS, "byteReproducibility", issues);
    if (!nonEmptyText(byteRepro.note)) issues.push("byteReproducibility.note must be a non-empty string");
  }

  const srcInfo = validateSourceArchiveSection(obj.sourceArchive, policy, validVersion, issues, blockingUnknowns);
  validateSourceMeasurementSection(obj.sourceMeasurement, obj.commitSha, issues, blockingUnknowns);

  const expectedArchives: { file: string; sha256: string }[] = [];
  if (srcInfo.verifiedArchive) expectedArchives.push(srcInfo.verifiedArchive);
  const seenPlatforms = new Set<string>();
  if (!Array.isArray(obj.platformArtifacts)) {
    issues.push("platformArtifacts must be an array");
  } else {
    for (const item of obj.platformArtifacts) {
      validatePlatformEntry({
        rawEntry: item,
        policy,
        version: validVersion,
        sourceSchemas: srcInfo.schemaDigests,
        sourceOverlay: srcInfo.overlayHashes,
        seen: seenPlatforms,
        expectedArchives,
        issues,
        blockingUnknowns,
      });
    }
  }
  let missingPlatform = false;
  for (const req of RELEASE_PLATFORMS) {
    if (!seenPlatforms.has(req)) {
      blockingUnknowns.push(`missing required native platform artifact: ${req}`);
      missingPlatform = true;
    }
  }
  validateTrivySection(obj.trivyScans, expectedArchives, missingPlatform, issues, blockingUnknowns);

  const failureItems = validateNonEmptyStringList(obj.failures, "provenance failures", issues);
  if (failureItems && failureItems.length > 0) {
    issues.push(`provenance records ${failureItems.length} failure(s)`);
  }
  const unknownItems = validateNonEmptyStringList(obj.unknowns, "provenance unknowns", issues);
  if (unknownItems) {
    for (const u of unknownItems) blockingUnknowns.push(u);
  }
  const dedupedUnknowns = [...new Set(blockingUnknowns)];
  return {
    ok: issues.length === 0,
    releaseReady: issues.length === 0 && dedupedUnknowns.length === 0,
    issues,
    blockingUnknowns: dedupedUnknowns,
  };
}
