// Data-only build, provenance, digest, and conformance manifest builder
// (`superman.release-provenance/1`) for ticket 11 to consume. Grants no
// upload/signing authority and blocks on any missing, skipped, failed, or
// non-native platform leg, cross-binding mismatch, or missing source measurement.
import { nonEmptyText } from "../json.ts";
import { isCommitSha, sortedRecord } from "../skills-policy.ts";
import type { AssembledArchive } from "./assemble.ts";
import { assertValidVersion, failPolicy, hasControlChars, SHA256_HEX, sameRecord } from "./common.ts";
import { RELEASE_PLATFORMS, RELEASE_PROVENANCE_SCHEMA, type ReleasePlatform } from "./manifest.ts";
import type {
  BuildReleaseProvenanceInput,
  NativeConformanceSummary,
  PlatformArtifactInput,
  PlatformArtifactProvenance,
  ReleaseProvenanceManifest,
  SourceMeasurementInput,
  SourceMeasurementRecord,
  TrivyArtifactScan,
  TrivyScansRecord,
} from "./provenance-types.ts";

export type { PlatformArtifactInput } from "./provenance-types.ts";
export { validateReleaseProvenance } from "./provenance-validate.ts";

const COVERAGE_FLOOR = 90;
const COVERAGE_KEYS = ["lines", "statements", "branches", "functions"] as const;
const MUTATION_KEYS = ["score", "killed", "survived", "timeout", "noCoverage"] as const;

function summarizeNativeConformance(
  platform: ReleasePlatform,
  runnerLabels: string[],
  input: PlatformArtifactInput,
  failures: string[],
  unknowns: string[],
): NativeConformanceSummary {
  if (input.skipped) {
    failures.push(`required native conformance leg was skipped for ${platform}`);
    return {
      status: "skipped",
      nativeHostVerified: false,
      runnerLabels,
      checks: [],
      failures: ["skipped"],
      unknowns: [],
    };
  }
  if (!input.conformance) {
    unknowns.push(`native conformance evidence is missing for ${platform}`);
    return {
      status: "missing",
      nativeHostVerified: false,
      runnerLabels,
      checks: [],
      failures: [],
      unknowns: ["missing"],
    };
  }
  const conf = input.conformance;
  const routeMismatch = conf.routeKind !== "binary" || conf.platform !== platform;
  if (routeMismatch) {
    failures.push(`platform ${platform} conformance route/platform mismatch (${conf.routeKind}/${conf.platform})`);
  }
  if (!conf.nativeHostVerified) {
    failures.push(`platform ${platform} lacks native host verification (cross-build is not native evidence)`);
  }
  for (const item of conf.failures) failures.push(`${platform}: ${item}`);
  if (!conf.ok && !conf.failures.length) failures.push(`${platform}: conformance failed`);
  for (const item of conf.unknowns) unknowns.push(`${platform}: ${item}`);
  const status =
    !conf.ok || !conf.nativeHostVerified || routeMismatch || conf.failures.length > 0
      ? "fail"
      : conf.unknowns.length
        ? "unverified"
        : "pass";
  return {
    status,
    nativeHostVerified: conf.nativeHostVerified,
    runnerLabels,
    checks: conf.checks,
    failures: conf.failures,
    unknowns: conf.unknowns,
  };
}

function buildSourceMeasurement(
  input: SourceMeasurementInput | undefined,
  commitSha: string,
  failures: string[],
  unknowns: string[],
): SourceMeasurementRecord {
  if (!input || input.status === "missing") {
    unknowns.push("canonical source coverage/mutation measurement is missing");
    return {
      status: "missing",
      distinctFromBinaryConformance: true,
      measuredCommitSha: null,
      coverage: null,
      mutation: null,
      delegationInvalidated: false,
      note: "Source coverage and mutation are distinct from compiled binary conformance.",
    };
  }
  if (input.status === "fail") failures.push("canonical source coverage/mutation measurement failed");
  if (input.measuredCommitSha !== commitSha) {
    failures.push(
      `source measurement commit (${String(input.measuredCommitSha)}) disagrees with release commit ${commitSha}`,
    );
  }
  if (input.delegationInvalidated) {
    failures.push("source measurement delegation was invalidated by runtime/runner/platform changes");
  }
  if (input.coverage) {
    const cov = input.coverage;
    const invalidCov = COVERAGE_KEYS.filter((k) => !Number.isFinite(cov[k]) || cov[k] < COVERAGE_FLOOR || cov[k] > 100);
    if (invalidCov.length) {
      failures.push(`source four-metric coverage out of [${COVERAGE_FLOOR}, 100] range: ${invalidCov.join(", ")}`);
    }
  } else {
    unknowns.push("source four-metric coverage inventory is missing");
  }
  if (input.mutation) {
    const mut = input.mutation;
    const invalid =
      MUTATION_KEYS.some((k) => !Number.isFinite(mut[k])) ||
      !Number.isInteger(mut.killed) ||
      mut.killed <= 0 ||
      mut.score <= 0 ||
      mut.score > 100 ||
      mut.survived !== 0 ||
      mut.timeout !== 0 ||
      mut.noCoverage !== 0;
    if (invalid) {
      failures.push("source mutation measurement has non-finite, survived, timed-out, or uncovered mutants");
    }
  } else {
    unknowns.push("source mutation measurement is missing");
  }
  return {
    status: input.status,
    distinctFromBinaryConformance: true,
    measuredCommitSha: input.measuredCommitSha ?? null,
    coverage: input.coverage ?? null,
    mutation: input.mutation ?? null,
    delegationInvalidated: Boolean(input.delegationInvalidated),
    note: input.note ?? "Source coverage and mutation are distinct from compiled binary conformance.",
  };
}

function buildTrivyRecord(
  sourceArchive: AssembledArchive,
  platformArtifacts: readonly PlatformArtifactProvenance[],
  supplied: Record<string, TrivyArtifactScan> | undefined,
  failures: string[],
  unknowns: string[],
): TrivyScansRecord {
  const artifacts: Record<string, TrivyArtifactScan> = {};
  const expected: { file: string; digest: string }[] = [
    { file: sourceArchive.archiveFile, digest: sourceArchive.archiveSha256 },
    ...platformArtifacts.map((art) => ({ file: art.archiveFile, digest: art.archiveSha256 })),
  ];
  const expectedFiles = new Set(expected.map((item) => item.file));
  let anyFail = false;
  let anyUnverified = false;
  if (supplied) {
    for (const key of Object.keys(supplied)) {
      if (!expectedFiles.has(key)) {
        failures.push(`trivy scan contains unexpected artifact entry: ${key}`);
        anyFail = true;
      }
    }
  }
  for (const item of expected) {
    const provided = supplied && Object.hasOwn(supplied, item.file) ? supplied[item.file] : undefined;
    if (!provided) {
      artifacts[item.file] = { status: "unverified", digest: item.digest };
      anyUnverified = true;
      continue;
    }
    if (!SHA256_HEX.test(provided.digest) || provided.digest !== item.digest) {
      failures.push(`trivy scan digest mismatch for ${item.file}`);
      artifacts[item.file] = { status: "fail", digest: provided.digest };
      anyFail = true;
      continue;
    }
    if (provided.status === "fail") {
      artifacts[item.file] = provided;
      failures.push(`trivy scan failed for ${item.file}`);
      anyFail = true;
    } else if (provided.status === "unverified") {
      artifacts[item.file] = provided;
      anyUnverified = true;
    } else if (provided.status === "pass") {
      artifacts[item.file] = provided;
    } else {
      failures.push(`trivy scan has invalid status for ${item.file}: ${String(provided.status)}`);
      artifacts[item.file] = { status: "fail", digest: provided.digest };
      anyFail = true;
    }
  }
  if (anyUnverified) unknowns.push("exact-artifact trivy scan unverified (required by ticket 11 before release)");
  const status = anyFail ? "fail" : anyUnverified ? "unverified" : "pass";
  return { status, requiredBeforeReleaseByTicket11: true, artifacts };
}

export function buildReleaseProvenance(input: BuildReleaseProvenanceInput): ReleaseProvenanceManifest {
  assertValidVersion(input.version);
  if (!isCommitSha(input.commitSha)) failPolicy(`invalid release commitSha: "${input.commitSha}"`, 2);
  if (
    !nonEmptyText(input.workflow) ||
    !nonEmptyText(input.runId) ||
    !nonEmptyText(input.runAttempt) ||
    hasControlChars(input.workflow) ||
    hasControlChars(input.runId) ||
    hasControlChars(input.runAttempt)
  ) {
    failPolicy("workflow, runId, and runAttempt must be non-empty strings", 2);
  }
  const { policy, sourceArchive } = input;
  if (sourceArchive.kind !== "source" || sourceArchive.version !== input.version) {
    failPolicy(`sourceArchive kind/version mismatch (${sourceArchive.kind}/${sourceArchive.version})`);
  }
  const failures: string[] = [];
  const unknowns: string[] = [];

  let sourceConf: ReleaseProvenanceManifest["sourceArchive"]["conformance"];
  if (!input.sourceConformance) {
    unknowns.push("source CLI conformance evidence is missing");
    sourceConf = { status: "missing", checks: [], failures: [], unknowns: ["source conformance missing"] };
  } else {
    const sc = input.sourceConformance;
    let routeBad = false;
    if (sc.routeKind !== "source") {
      failures.push(`source conformance routeKind must be source, got ${sc.routeKind}`);
      routeBad = true;
    }
    if (!sameRecord(sc.embeddedSchemaDigests, sourceArchive.schemaDigests)) {
      failures.push("source conformance embeddedSchemaDigests disagree with source archive");
      routeBad = true;
    }
    if (!sameRecord(sc.onDiskOverlayHashes, sourceArchive.overlayHashes)) {
      failures.push("source conformance onDiskOverlayHashes disagree with source archive");
      routeBad = true;
    }
    for (const u of sc.unknowns) unknowns.push(`source: ${u}`);
    for (const f of sc.failures) failures.push(`source: ${f}`);
    if (!sc.ok && !sc.failures.length) failures.push("source: conformance failed");
    const status = !sc.ok || routeBad || sc.failures.length > 0 ? "fail" : sc.unknowns.length ? "unverified" : "pass";
    sourceConf = { status, checks: sc.checks, failures: sc.failures, unknowns: sc.unknowns };
  }

  const platformArtifacts: PlatformArtifactProvenance[] = [];
  for (const platform of RELEASE_PLATFORMS) {
    const target = policy.targetsByPlatform[platform];
    const platInput = input.platformInputs[platform];
    if (!platInput) {
      failures.push(`missing required platform artifact for ${platform}`);
      unknowns.push(`native platform leg ${platform} has not been built or verified`);
      continue;
    }
    const { archive, compiled } = platInput;
    if (archive.platform !== platform || archive.version !== input.version || compiled.platform !== platform) {
      failures.push(`${platform}: archive or compiled platform/version binding mismatch`);
    }
    if (archive.binarySha256 !== compiled.binarySha256 || archive.binaryBytes !== compiled.binaryBytes) {
      failures.push(`${platform}: archived binary digest/size disagrees with compiled binary record`);
    }
    if (compiled.compilerDenoSha256 !== target.deno.binarySha256) {
      failures.push(`${platform}: compilerDenoSha256 disagrees with manifest pin`);
    }
    if (!compiled.denortZipVerified) {
      unknowns.push(`${platform}: denort zip digest was not verified from archive file`);
    } else if (compiled.denortZipSha256 !== target.denort.sha256) {
      failures.push(`${platform}: denort zip digest disagrees with manifest pin`);
    }
    if (compiled.denortBinarySha256 !== target.denort.binarySha256) {
      failures.push(`${platform}: denort binary digest disagrees with manifest pin`);
    }
    if (!sameRecord(compiled.embeddedSchemaDigests, sourceArchive.schemaDigests)) {
      failures.push(`${platform}: embeddedSchemaDigests disagree with source archive schemas`);
    }
    if (!sameRecord(archive.overlayHashes, sourceArchive.overlayHashes)) {
      failures.push(`${platform}: onDiskOverlayHashes disagree with source archive canonical skills`);
    }
    if (platInput.conformance) {
      if (!sameRecord(platInput.conformance.embeddedSchemaDigests, sourceArchive.schemaDigests)) {
        failures.push(`${platform}: conformance embeddedSchemaDigests disagree with source archive`);
      }
      if (!sameRecord(platInput.conformance.onDiskOverlayHashes, sourceArchive.overlayHashes)) {
        failures.push(`${platform}: conformance onDiskOverlayHashes disagree with source archive`);
      }
    }
    const nativeConformance = summarizeNativeConformance(
      platform,
      target.nativeRunnerLabels,
      platInput,
      failures,
      unknowns,
    );
    platformArtifacts.push({
      platform,
      denoTarget: target.denoTarget,
      archiveFile: archive.archiveFile,
      archiveSha256: archive.archiveSha256,
      archiveBytes: archive.archiveBytes,
      binaryPath: archive.binaryPathInArchive,
      binarySha256: archive.binarySha256,
      binaryBytes: archive.binaryBytes,
      compilerDenoSha256: compiled.compilerDenoSha256,
      denortZipSha256: compiled.denortZipSha256,
      denortZipVerified: compiled.denortZipVerified,
      denortBinarySha256: compiled.denortBinarySha256,
      compileArgv: [...compiled.compileArgv],
      capabilityProfile: compiled.capabilityProfile,
      embeddedSchemaDigests: sortedRecord(compiled.embeddedSchemaDigests),
      onDiskOverlayHashes: sortedRecord(archive.overlayHashes),
      nativeConformance,
    });
  }

  const sourceMeasurement = buildSourceMeasurement(input.sourceMeasurement, input.commitSha, failures, unknowns);
  const trivyScans = buildTrivyRecord(sourceArchive, platformArtifacts, input.trivyScans, failures, unknowns);

  return {
    schema: RELEASE_PROVENANCE_SCHEMA,
    uploadAuthorityInBuildJobs: false,
    version: input.version,
    releaseTag: `${policy.manifest.product.tagPrefix}${input.version}`,
    repository: policy.manifest.product.repository,
    commitSha: input.commitSha,
    workflow: input.workflow,
    runId: input.runId,
    runAttempt: input.runAttempt,
    license: policy.manifest.product.license,
    sourceTreeSha256: sourceArchive.treeSha256,
    releaseManifestSha256: policy.manifestSha256,
    toolAssetsSha256: policy.toolAssetsSha256,
    runtimeManifestDigests: sortedRecord(policy.runtimeManifestDigests),
    sourceArchive: {
      archiveFile: sourceArchive.archiveFile,
      archiveSha256: sourceArchive.archiveSha256,
      archiveBytes: sourceArchive.archiveBytes,
      schemaDigests: sortedRecord(sourceArchive.schemaDigests),
      overlayHashes: sortedRecord(sourceArchive.overlayHashes),
      conformance: sourceConf,
    },
    platformArtifacts,
    sourceMeasurement,
    trivyScans,
    signing: { ...policy.manifest.distribution.signing },
    byteReproducibility: { ...policy.manifest.distribution.byteReproducibility },
    failures,
    unknowns,
  };
}
