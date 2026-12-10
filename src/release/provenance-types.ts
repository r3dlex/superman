// Shared TypeScript contracts for `superman.release-provenance/1` release
// build, digest, source-measurement, Trivy scan, and native conformance records.
import type { AssembledArchive, AssembledPlatformArchive } from "./assemble.ts";
import type { CompiledBinaryRecord } from "./compile.ts";
import type { ConformanceCheckOutcome, ConformanceReport } from "./conformance.ts";
import type { LoadedReleasePolicy, RELEASE_PROVENANCE_SCHEMA, ReleasePlatform } from "./manifest.ts";

type CoverageMetrics = {
  lines: number;
  statements: number;
  branches: number;
  functions: number;
};

type MutationMetrics = {
  score: number;
  killed: number;
  survived: number;
  timeout: number;
  noCoverage: number;
};

export type SourceMeasurementInput = {
  status: "pass" | "fail" | "missing";
  measuredCommitSha?: string;
  coverage?: CoverageMetrics;
  mutation?: MutationMetrics;
  delegationInvalidated?: boolean;
  note?: string;
};

export type SourceMeasurementRecord = {
  status: "pass" | "fail" | "missing";
  distinctFromBinaryConformance: true;
  measuredCommitSha: string | null;
  coverage: CoverageMetrics | null;
  mutation: MutationMetrics | null;
  delegationInvalidated: boolean;
  note: string;
};

export type NativeConformanceSummary = {
  status: "pass" | "fail" | "missing" | "skipped" | "unverified";
  nativeHostVerified: boolean;
  runnerLabels: string[];
  checks: ConformanceCheckOutcome[];
  failures: string[];
  unknowns: string[];
};

export type PlatformArtifactInput = {
  archive: AssembledPlatformArchive;
  compiled: CompiledBinaryRecord;
  conformance?: ConformanceReport;
  skipped?: boolean;
};

export type PlatformArtifactProvenance = Pick<
  CompiledBinaryRecord,
  | "platform"
  | "denoTarget"
  | "binarySha256"
  | "binaryBytes"
  | "compilerDenoSha256"
  | "denortZipSha256"
  | "denortZipVerified"
  | "denortBinarySha256"
  | "compileArgv"
  | "capabilityProfile"
  | "embeddedSchemaDigests"
> & {
  archiveFile: string;
  archiveSha256: string;
  archiveBytes: number;
  binaryPath: string;
  onDiskOverlayHashes: Record<string, string>;
  nativeConformance: NativeConformanceSummary;
};

export type TrivyArtifactScan = {
  status: "unverified" | "pass" | "fail";
  digest: string;
};

export type TrivyScansRecord = {
  status: "unverified" | "pass" | "fail";
  requiredBeforeReleaseByTicket11: true;
  artifacts: Record<string, TrivyArtifactScan>;
};

export type ReleaseProvenanceManifest = {
  schema: typeof RELEASE_PROVENANCE_SCHEMA;
  uploadAuthorityInBuildJobs: false;
  version: string;
  releaseTag: string;
  repository: string;
  commitSha: string;
  workflow: string;
  runId: string;
  runAttempt: string;
  license: "MIT";
  sourceTreeSha256: string;
  releaseManifestSha256: string;
  toolAssetsSha256: string;
  runtimeManifestDigests: Record<string, string>;
  sourceArchive: {
    archiveFile: string;
    archiveSha256: string;
    archiveBytes: number;
    schemaDigests: Record<string, string>;
    overlayHashes: Record<string, string>;
    conformance: {
      status: "pass" | "fail" | "missing" | "unverified";
      checks: ConformanceCheckOutcome[];
      failures: string[];
      unknowns: string[];
    };
  };
  platformArtifacts: PlatformArtifactProvenance[];
  sourceMeasurement: SourceMeasurementRecord;
  trivyScans: TrivyScansRecord;
  signing: { claimed: false; status: string; note: string };
  byteReproducibility: { claimed: false; note: string };
  failures: string[];
  unknowns: string[];
};

export type BuildReleaseProvenanceInput = {
  policy: LoadedReleasePolicy;
  version: string;
  commitSha: string;
  workflow: string;
  runId: string;
  runAttempt: string;
  sourceArchive: AssembledArchive;
  sourceConformance?: ConformanceReport;
  platformInputs: Partial<Record<ReleasePlatform, PlatformArtifactInput>>;
  sourceMeasurement?: SourceMeasurementInput;
  trivyScans?: Record<string, TrivyArtifactScan>;
};

export type ReleaseProvenanceValidation = {
  ok: boolean;
  releaseReady: boolean;
  issues: string[];
  blockingUnknowns: string[];
};
