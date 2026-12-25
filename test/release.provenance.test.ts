import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, expect, test } from "vitest";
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
  buildReleaseProvenance,
  type PlatformArtifactInput,
  validateReleaseProvenance,
} from "../src/release/provenance.ts";
import { RELEASE_VERSION } from "../src/version.ts";
import { prepareOnce } from "./support/prepareOnce.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COMMIT_SHA = "a".repeat(40);
const LIVE_RELEASE_VERSION: string = RELEASE_VERSION;
const MISMATCHED_RELEASE_VERSION = LIVE_RELEASE_VERSION === "0.2.0" ? "0.3.0" : "0.2.0";
const tempDirs: string[] = [];
const suiteTempDirs: string[] = [];

type CachedPlatformArchive = {
  binPath: string;
  archive: ReturnType<typeof assemblePlatformBundle>;
};

type SharedProvenanceFixture = {
  policy: LoadedReleasePolicy;
  sourceArchive: ReturnType<typeof assembleSourceBundle>;
  basePlatformArchives: Record<ReleasePlatform, CachedPlatformArchive>;
  reversedPlatformInputs: Record<ReleasePlatform, PlatformArtifactInput>;
  trivyPass: Record<string, { status: "pass"; digest: string }>;
  plats: Record<ReleasePlatform, PlatformArtifactInput>;
  clean: ReturnType<typeof buildReleaseProvenance>;
};

let sharedFixture: SharedProvenanceFixture | undefined;

function getSharedFixture(): SharedProvenanceFixture {
  if (!sharedFixture) throw new Error("shared provenance fixture not initialized");
  return sharedFixture;
}

prepareOnce(() => {
  const policy = loadReleasePolicy(REPO_ROOT);
  const sourceArchive = assembleSourceBundle({
    policy,
    version: RELEASE_VERSION,
    sourceRoot: REPO_ROOT,
    overlaySkills: ["ship", "adr-rule"],
  });
  const basePlatformArchives = Object.fromEntries(
    RELEASE_PLATFORMS.map((platform: ReleasePlatform) => {
      const binPath = join(makeTempDir(`superman-prov-${platform}-`, suiteTempDirs), "superman");
      writeFileSync(binPath, Buffer.from(`bin-${platform}`), { mode: 0o755 });
      const archive = assemblePlatformBundle({
        policy,
        version: RELEASE_VERSION,
        platform,
        sourceRoot: REPO_ROOT,
        binaryPath: binPath,
        overlaySkills: ["ship", "adr-rule"],
        expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
      });
      return [platform, { binPath, archive }];
    }),
  ) as Record<ReleasePlatform, CachedPlatformArchive>;
  const reversedSchemas = Object.fromEntries(Object.entries(embeddedSchemaDigests()).reverse()) as Record<
    string,
    string
  >;
  const reversedPlatformInputs = {
    "darwin-arm64": makePlatformInput(
      policy,
      "darwin-arm64",
      { embeddedSchemaDigests: reversedSchemas },
      basePlatformArchives,
    ),
    "linux-x64": makePlatformInput(policy, "linux-x64", {}, basePlatformArchives),
    "linux-arm64": makePlatformInput(policy, "linux-arm64", {}, basePlatformArchives),
  } as Record<ReleasePlatform, PlatformArtifactInput>;
  const trivyPass: Record<string, { status: "pass"; digest: string }> = {
    [sourceArchive.archiveFile]: { status: "pass", digest: sourceArchive.archiveSha256 },
  };
  for (const p of RELEASE_PLATFORMS) {
    const a = basePlatformArchives[p].archive;
    trivyPass[a.archiveFile] = { status: "pass", digest: a.archiveSha256 };
  }
  const plats = Object.fromEntries(
    RELEASE_PLATFORMS.map((p: ReleasePlatform) => [p, makePlatformInput(policy, p, {}, basePlatformArchives)]),
  ) as Record<ReleasePlatform, PlatformArtifactInput>;
  const clean = buildReleaseProvenance({
    policy,
    version: RELEASE_VERSION,
    commitSha: COMMIT_SHA,
    workflow: "release-build",
    runId: "1",
    runAttempt: "1",
    sourceArchive,
    sourceConformance: makeSourceConformance(sourceArchive.overlayHashes),
    platformInputs: plats,
    sourceMeasurement: {
      status: "pass",
      measuredCommitSha: COMMIT_SHA,
      coverage: { lines: 95, statements: 95, branches: 95, functions: 95 },
      mutation: { score: 100, killed: 10, survived: 0, timeout: 0, noCoverage: 0 },
    },
    trivyScans: trivyPass,
  });
  sharedFixture = {
    policy,
    sourceArchive,
    basePlatformArchives,
    reversedPlatformInputs,
    trivyPass,
    plats,
    clean,
  };
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  sharedFixture = undefined;
  for (const dir of suiteTempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string, dirList: string[] = tempDirs): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirList.push(dir);
  return dir;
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

function makePlatformInput(
  policy: LoadedReleasePolicy,
  platform: ReleasePlatform,
  overrides: {
    nativeHostVerified?: boolean;
    conformanceOk?: boolean;
    conformanceFailures?: string[];
    conformanceUnknowns?: string[];
    conformanceRouteKind?: "source" | "binary";
    conformancePlatform?: ReleasePlatform;
    conformanceSchemas?: Record<string, string>;
    conformanceOverlay?: Record<string, string>;
    omitConformance?: boolean;
    skipped?: boolean;
    compilerDenoSha256?: string;
    denortZipSha256?: string | null;
    denortZipVerified?: boolean;
    denortBinarySha256?: string;
    binarySha256?: string;
    binaryBytes?: number;
    compiledPlatform?: ReleasePlatform;
    archivePlatform?: ReleasePlatform;
    archiveVersion?: string;
    embeddedSchemaDigests?: Record<string, string>;
    overlayHashes?: Record<string, string>;
  } = {},
  cachedArchives?: Record<ReleasePlatform, CachedPlatformArchive>,
): PlatformArtifactInput {
  const target = policy.targetsByPlatform[platform];
  const cached = (cachedArchives ?? sharedFixture?.basePlatformArchives)?.[platform];
  let binPath: string;
  let archive: ReturnType<typeof assemblePlatformBundle>;
  if (cached) {
    binPath = cached.binPath;
    archive = overrides.archiveVersion ? { ...cached.archive, version: overrides.archiveVersion } : cached.archive;
  } else {
    binPath = join(makeTempDir(`superman-prov-${platform}-`), "superman");
    writeFileSync(binPath, Buffer.from(`bin-${platform}`), { mode: 0o755 });
    const assembled = assemblePlatformBundle({
      policy,
      version: RELEASE_VERSION,
      platform,
      sourceRoot: REPO_ROOT,
      binaryPath: binPath,
      overlaySkills: ["ship", "adr-rule"],
      expectedEmbeddedSchemaDigests: embeddedSchemaDigests(),
    });
    archive = overrides.archiveVersion ? { ...assembled, version: overrides.archiveVersion } : assembled;
  }
  const compiled: CompiledBinaryRecord = {
    platform: overrides.compiledPlatform ?? platform,
    denoTarget: target.denoTarget,
    binaryPath: binPath,
    binarySha256: overrides.binarySha256 ?? archive.binarySha256,
    binaryBytes: overrides.binaryBytes ?? archive.binaryBytes,
    compilerDenoSha256: overrides.compilerDenoSha256 ?? target.deno.binarySha256,
    denortZipSha256: overrides.denortZipSha256 !== undefined ? overrides.denortZipSha256 : target.denort.sha256,
    denortZipVerified: overrides.denortZipVerified ?? true,
    denortBinarySha256: overrides.denortBinarySha256 ?? target.denort.binarySha256,
    compileArgv: validCompileArgv(policy, target.denoTarget),
    capabilityProfile: "forgeCli",
    embeddedSchemaDigests: overrides.embeddedSchemaDigests ?? embeddedSchemaDigests(),
    auditedModules: ["src/main.ts"],
    embeddedFilesReport: ["schema/*"],
    byteReproducibilityClaimed: false,
  };
  const conformance: ConformanceReport | undefined = overrides.omitConformance
    ? undefined
    : {
        routeKind: overrides.conformanceRouteKind ?? "binary",
        platform: overrides.conformancePlatform ?? platform,
        nativeHostVerified: overrides.nativeHostVerified ?? true,
        ok: overrides.conformanceOk ?? true,
        toolFailure: false,
        checks: REQUIRED_BINARY_CONFORMANCE_CHECKS.map((id: string) => ({ id, status: "pass" as const, detail: "ok" })),
        embeddedSchemaDigests: overrides.conformanceSchemas ?? embeddedSchemaDigests(),
        onDiskOverlayHashes: overrides.conformanceOverlay ?? archive.overlayHashes,
        failures: overrides.conformanceFailures ?? (overrides.conformanceOk === false ? ["argv failed"] : []),
        unknowns: overrides.conformanceUnknowns ?? [],
      };
  return {
    archive: {
      ...archive,
      ...(overrides.archivePlatform ? { platform: overrides.archivePlatform } : {}),
      ...(overrides.overlayHashes ? { overlayHashes: overrides.overlayHashes } : {}),
    },
    compiled,
    conformance,
    skipped: overrides.skipped,
  };
}

function makeSourceConformance(
  overlayHashes: Record<string, string>,
  overrides: Partial<ConformanceReport> = {},
): ConformanceReport {
  const ok = overrides.ok ?? true;
  return {
    routeKind: "source",
    platform: "darwin-arm64",
    nativeHostVerified: true,
    ok,
    toolFailure: false,
    checks: REQUIRED_SOURCE_CONFORMANCE_CHECKS.map((id: string) => ({
      id,
      status: ok ? ("pass" as const) : ("fail" as const),
      detail: ok ? "ok" : "bad",
    })),
    embeddedSchemaDigests: embeddedSchemaDigests(),
    onDiskOverlayHashes: overlayHashes,
    failures: ok ? [] : ["source failed"],
    unknowns: [],
    ...overrides,
  };
}

test("buildReleaseProvenance emits every required manifest field and blocks release readiness while Trivy scans are omitted", () => {
  const { policy, sourceArchive, reversedPlatformInputs: platformInputs } = getSharedFixture();

  const unverifiedTrivy = buildReleaseProvenance({
    policy,
    version: RELEASE_VERSION,
    commitSha: COMMIT_SHA,
    workflow: "release-build",
    runId: "1001",
    runAttempt: "1",
    sourceArchive,
    sourceConformance: makeSourceConformance(sourceArchive.overlayHashes),
    platformInputs,
    sourceMeasurement: {
      status: "pass",
      measuredCommitSha: COMMIT_SHA,
      coverage: { lines: 99, statements: 99, branches: 98, functions: 100 },
      mutation: { score: 100, killed: 50, survived: 0, timeout: 0, noCoverage: 0 },
    },
  });

  for (const field of policy.manifest.provenanceSchema.requiredFields) {
    expect(Object.hasOwn(unverifiedTrivy, field), `missing requiredField ${field}`).toBe(true);
  }
  for (const art of unverifiedTrivy.platformArtifacts) {
    for (const field of policy.manifest.provenanceSchema.platformArtifactFields) {
      expect(Object.hasOwn(art, field), `missing platformArtifactField ${field}`).toBe(true);
    }
  }
  expect(unverifiedTrivy.uploadAuthorityInBuildJobs).toBe(false);
  expect(unverifiedTrivy.signing.claimed).toBe(false);
  expect(unverifiedTrivy.byteReproducibility.claimed).toBe(false);
  expect(unverifiedTrivy.sourceMeasurement.distinctFromBinaryConformance).toBe(true);
  expect(unverifiedTrivy.trivyScans.status).toBe("unverified");
  expect(unverifiedTrivy.unknowns).toContain(
    "exact-artifact trivy scan unverified (required by ticket 11 before release)",
  );

  const valUnverified = validateReleaseProvenance(unverifiedTrivy, policy);
  expect(valUnverified.ok).toBe(true);
  expect(valUnverified.releaseReady).toBe(false);
  expect(valUnverified.blockingUnknowns.some((u: string) => u.includes("trivy"))).toBe(true);
});

test("buildReleaseProvenance yields releaseReady true when exact-digest Trivy scans pass at the 90 percent coverage boundary", () => {
  const { policy, sourceArchive, reversedPlatformInputs: platformInputs, trivyPass } = getSharedFixture();

  const ready = buildReleaseProvenance({
    policy,
    version: RELEASE_VERSION,
    commitSha: COMMIT_SHA,
    workflow: "release-build",
    runId: "1001",
    runAttempt: "1",
    sourceArchive,
    sourceConformance: makeSourceConformance(sourceArchive.overlayHashes),
    platformInputs,
    sourceMeasurement: {
      status: "pass",
      measuredCommitSha: COMMIT_SHA,
      coverage: { lines: 90, statements: 90, branches: 90, functions: 90 },
      mutation: { score: 100, killed: 50, survived: 0, timeout: 0, noCoverage: 0 },
      note: "canonical source measurement note",
    },
    trivyScans: trivyPass,
  });
  expect(ready.failures).toEqual([]);
  expect(ready.unknowns).toEqual([]);
  expect(ready.sourceMeasurement.note).toBe("canonical source measurement note");
  expect(validateReleaseProvenance(ready, policy)).toEqual({
    ok: true,
    releaseReady: true,
    issues: [],
    blockingUnknowns: [],
  });
});

test("buildReleaseProvenance marks source conformance unverified and blocks releaseReady when ok is true with non-empty unknowns", () => {
  const { policy, sourceArchive, reversedPlatformInputs: platformInputs, trivyPass } = getSharedFixture();

  const nonNativeSource = buildReleaseProvenance({
    policy,
    version: RELEASE_VERSION,
    commitSha: COMMIT_SHA,
    workflow: "release-build",
    runId: "1001",
    runAttempt: "1",
    sourceArchive,
    sourceConformance: makeSourceConformance(sourceArchive.overlayHashes, {
      nativeHostVerified: false,
      unknowns: ["source conformance ran on darwin-arm64, not native linux-x64"],
    }),
    platformInputs,
    sourceMeasurement: {
      status: "pass",
      measuredCommitSha: COMMIT_SHA,
      coverage: { lines: 95, statements: 95, branches: 95, functions: 95 },
      mutation: { score: 100, killed: 50, survived: 0, timeout: 0, noCoverage: 0 },
    },
    trivyScans: trivyPass,
  });
  expect(nonNativeSource.sourceArchive.conformance.status).toBe("unverified");
  expect(nonNativeSource.unknowns).toContain("source: source conformance ran on darwin-arm64, not native linux-x64");
  const nonNativeVal = validateReleaseProvenance(nonNativeSource, policy);
  expect(nonNativeVal.releaseReady).toBe(false);
  expect(nonNativeVal.blockingUnknowns).toContain("sourceArchive.conformance status is unverified");
});

test("buildReleaseProvenance blocks releaseReady on explicit unverified Trivy status and fails on Trivy digest mismatch alone", () => {
  const { policy, sourceArchive, reversedPlatformInputs: platformInputs, trivyPass } = getSharedFixture();

  const trivyExplicitUnverified = buildReleaseProvenance({
    policy,
    version: RELEASE_VERSION,
    commitSha: COMMIT_SHA,
    workflow: "release-build",
    runId: "1001",
    runAttempt: "1",
    sourceArchive,
    sourceConformance: makeSourceConformance(sourceArchive.overlayHashes),
    platformInputs,
    sourceMeasurement: {
      status: "pass",
      measuredCommitSha: COMMIT_SHA,
      coverage: { lines: 95, statements: 95, branches: 95, functions: 95 },
      mutation: { score: 100, killed: 50, survived: 0, timeout: 0, noCoverage: 0 },
    },
    trivyScans: {
      ...trivyPass,
      [sourceArchive.archiveFile]: { status: "unverified", digest: sourceArchive.archiveSha256 },
    },
  });
  expect(trivyExplicitUnverified.trivyScans.status).toBe("unverified");
  expect(validateReleaseProvenance(trivyExplicitUnverified, policy).releaseReady).toBe(false);

  const trivyDigestMismatchOnly = buildReleaseProvenance({
    policy,
    version: RELEASE_VERSION,
    commitSha: COMMIT_SHA,
    workflow: "release-build",
    runId: "1001",
    runAttempt: "1",
    sourceArchive,
    sourceConformance: makeSourceConformance(sourceArchive.overlayHashes),
    platformInputs,
    sourceMeasurement: {
      status: "pass",
      measuredCommitSha: COMMIT_SHA,
      coverage: { lines: 95, statements: 95, branches: 95, functions: 95 },
      mutation: { score: 100, killed: 50, survived: 0, timeout: 0, noCoverage: 0 },
    },
    trivyScans: {
      ...trivyPass,
      [sourceArchive.archiveFile]: { status: "pass", digest: "f".repeat(64) },
    },
  });
  expect(trivyDigestMismatchOnly.trivyScans.status).toBe("fail");
  expect(trivyDigestMismatchOnly.failures).toContain(`trivy scan digest mismatch for ${sourceArchive.archiveFile}`);
});

test("buildReleaseProvenance fails contradictory source or platform conformance ok and failures flags and deduplicates denort unknowns", () => {
  const { policy, sourceArchive, trivyPass } = getSharedFixture();

  const contradictoryFailures = buildReleaseProvenance({
    policy,
    version: RELEASE_VERSION,
    commitSha: COMMIT_SHA,
    workflow: "release-build",
    runId: "1001",
    runAttempt: "1",
    sourceArchive,
    sourceConformance: makeSourceConformance(sourceArchive.overlayHashes, { ok: true, failures: ["boom"] }),
    platformInputs: {
      "darwin-arm64": makePlatformInput(policy, "darwin-arm64", {
        conformanceOk: true,
        conformanceFailures: ["p-boom"],
      }),
      "linux-x64": makePlatformInput(policy, "linux-x64", { conformanceOk: false, conformanceFailures: [] }),
      "linux-arm64": makePlatformInput(policy, "linux-arm64", { denortZipVerified: false, denortZipSha256: null }),
    },
    sourceMeasurement: {
      status: "pass",
      measuredCommitSha: COMMIT_SHA,
      coverage: { lines: 95, statements: 95, branches: 95, functions: 95 },
      mutation: { score: 100, killed: 50, survived: 0, timeout: 0, noCoverage: 0 },
    },
    trivyScans: trivyPass,
  });
  expect(contradictoryFailures.sourceArchive.conformance.status).toBe("fail");
  expect(contradictoryFailures.failures).toContain("source: boom");
  expect(contradictoryFailures.failures).toContain("darwin-arm64: p-boom");
  expect(contradictoryFailures.failures).toContain("linux-x64: conformance failed");
  expect(
    contradictoryFailures.platformArtifacts.find((a: { platform: string }) => a.platform === "darwin-arm64")
      ?.nativeConformance.status,
  ).toBe("fail");
  const dedupVal = validateReleaseProvenance(contradictoryFailures, policy);
  expect(dedupVal.releaseReady).toBe(false);
  expect(
    dedupVal.blockingUnknowns.filter(
      (u: string) => u === "linux-arm64: denort zip digest was not verified from archive file",
    ),
  ).toHaveLength(1);
});

test("buildReleaseProvenance throws on invalid version, commitSha, workflow metadata, or sourceArchive mismatch", () => {
  const { policy, sourceArchive } = getSharedFixture();

  expect(() =>
    buildReleaseProvenance({
      policy,
      version: "bad/ver",
      commitSha: COMMIT_SHA,
      workflow: "w",
      runId: "1",
      runAttempt: "1",
      sourceArchive,
      platformInputs: {},
    }),
  ).toThrow("invalid release version");
  expect(() =>
    buildReleaseProvenance({
      policy,
      version: RELEASE_VERSION,
      commitSha: "short",
      workflow: "w",
      runId: "1",
      runAttempt: "1",
      sourceArchive,
      platformInputs: {},
    }),
  ).toThrow("invalid release commitSha");
  expect(() =>
    buildReleaseProvenance({
      policy,
      version: RELEASE_VERSION,
      commitSha: COMMIT_SHA,
      workflow: "",
      runId: "1",
      runAttempt: "1",
      sourceArchive,
      platformInputs: {},
    }),
  ).toThrow("workflow, runId, and runAttempt");
  expect(() =>
    buildReleaseProvenance({
      policy,
      version: MISMATCHED_RELEASE_VERSION,
      commitSha: COMMIT_SHA,
      workflow: "w",
      runId: "1",
      runAttempt: "1",
      sourceArchive,
      platformInputs: {},
    }),
  ).toThrow("sourceArchive kind/version mismatch");
  expect(() =>
    buildReleaseProvenance({
      policy,
      version: RELEASE_VERSION,
      commitSha: COMMIT_SHA,
      workflow: "w",
      runId: "1",
      runAttempt: "1",
      sourceArchive: { ...sourceArchive, kind: "platform" },
      platformInputs: {},
    }),
  ).toThrow("sourceArchive kind/version mismatch");
});

test("buildReleaseProvenance records failures and unknowns for missing, skipped, and cross-host legs and omitted source evidence", () => {
  const { policy, sourceArchive } = getSharedFixture();

  const partial = buildReleaseProvenance({
    policy,
    version: RELEASE_VERSION,
    commitSha: COMMIT_SHA,
    workflow: "w",
    runId: "1",
    runAttempt: "1",
    sourceArchive,
    platformInputs: {
      "darwin-arm64": makePlatformInput(policy, "darwin-arm64", { skipped: true }),
      "linux-x64": makePlatformInput(policy, "linux-x64", {
        nativeHostVerified: false,
        conformanceUnknowns: ["check unknown"],
      }),
    },
  });
  expect(partial.failures.some((f: string) => f.includes("skipped for darwin-arm64"))).toBe(true);
  expect(partial.failures.some((f: string) => f.includes("cross-build is not native evidence"))).toBe(true);
  expect(partial.failures.some((f: string) => f.includes("missing required platform artifact for linux-arm64"))).toBe(
    true,
  );
  expect(partial.unknowns).toContain("source CLI conformance evidence is missing");
  expect(partial.unknowns).toContain("canonical source coverage/mutation measurement is missing");
  expect(partial.unknowns).toContain("linux-x64: check unknown");
  expect(partial.unknowns).toContain("native platform leg linux-arm64 has not been built or verified");
  expect(partial.sourceMeasurement.distinctFromBinaryConformance).toBe(true);
  expect(
    partial.platformArtifacts.find((a: { platform: string }) => a.platform === "darwin-arm64")?.nativeConformance
      .nativeHostVerified,
  ).toBe(false);
  expect(
    partial.platformArtifacts.find((a: { platform: string }) => a.platform === "linux-x64")?.nativeConformance.status,
  ).toBe("fail");
});

test("buildReleaseProvenance records missing status and unknown when sourceMeasurement status is explicitly missing", () => {
  const { policy, sourceArchive } = getSharedFixture();

  const explicitMissingMeas = buildReleaseProvenance({
    policy,
    version: RELEASE_VERSION,
    commitSha: COMMIT_SHA,
    workflow: "w",
    runId: "1",
    runAttempt: "1",
    sourceArchive,
    platformInputs: {},
    sourceMeasurement: { status: "missing" },
  });
  expect(explicitMissingMeas.sourceMeasurement.status).toBe("missing");
  expect(explicitMissingMeas.sourceMeasurement.distinctFromBinaryConformance).toBe(true);
  expect(explicitMissingMeas.sourceMeasurement.delegationInvalidated).toBe(false);
  expect(explicitMissingMeas.unknowns).toContain("canonical source coverage/mutation measurement is missing");
});

test("buildReleaseProvenance marks source conformance failed on single-fault route, schema, or overlay mismatches even when ok is true", () => {
  const { policy, sourceArchive } = getSharedFixture();
  const baseSchemas = embeddedSchemaDigests();
  const oneBadValueSchema = { ...baseSchemas, "schema/receipt.v1.json": "2".repeat(64) };
  const subsetOverlay = {
    "skills/adr-rule/SKILL.md": sourceArchive.overlayHashes["skills/adr-rule/SKILL.md"] as string,
  };
  for (const [label, scOverrides] of [
    ["wrong routeKind", { routeKind: "binary" as const }],
    ["wrong embeddedSchemaDigests", { embeddedSchemaDigests: oneBadValueSchema }],
    ["wrong onDiskOverlayHashes", {}],
  ] as const) {
    const res = buildReleaseProvenance({
      policy,
      version: RELEASE_VERSION,
      commitSha: COMMIT_SHA,
      workflow: "w",
      runId: "1",
      runAttempt: "1",
      sourceArchive,
      sourceConformance: makeSourceConformance(
        label === "wrong onDiskOverlayHashes" ? subsetOverlay : sourceArchive.overlayHashes,
        { ok: true, ...scOverrides },
      ),
      platformInputs: {},
    });
    expect(res.sourceArchive.conformance.status, label).toBe("fail");
  }
});

test("buildReleaseProvenance records single-fault platform archive and conformance mismatches and omitted conformance unknowns", () => {
  const { policy, sourceArchive } = getSharedFixture();

  const platFaults = buildReleaseProvenance({
    policy,
    version: RELEASE_VERSION,
    commitSha: COMMIT_SHA,
    workflow: "w",
    runId: "1",
    runAttempt: "1",
    sourceArchive,
    sourceConformance: makeSourceConformance(sourceArchive.overlayHashes),
    platformInputs: {
      "darwin-arm64": makePlatformInput(policy, "darwin-arm64", {
        archivePlatform: "linux-x64",
        conformanceRouteKind: "source",
      }),
      "linux-x64": makePlatformInput(policy, "linux-x64", {
        conformancePlatform: "darwin-arm64",
      }),
      "linux-arm64": makePlatformInput(policy, "linux-arm64", {
        omitConformance: true,
      }),
    },
  });
  expect(platFaults.failures).toContain("darwin-arm64: archive or compiled platform/version binding mismatch");
  expect(
    platFaults.failures.some((f: string) => f.includes("platform darwin-arm64 conformance route/platform mismatch")),
  ).toBe(true);
  expect(
    platFaults.failures.some((f: string) => f.includes("platform linux-x64 conformance route/platform mismatch")),
  ).toBe(true);
  expect(
    platFaults.platformArtifacts.find((a: { platform: string }) => a.platform === "darwin-arm64")?.nativeConformance
      .status,
  ).toBe("fail");
  expect(
    platFaults.platformArtifacts.find((a: { platform: string }) => a.platform === "linux-x64")?.nativeConformance
      .status,
  ).toBe("fail");
  expect(
    platFaults.platformArtifacts.find((a: { platform: string }) => a.platform === "linux-arm64")?.nativeConformance
      .nativeHostVerified,
  ).toBe(false);
  expect(platFaults.unknowns).toContain("native conformance evidence is missing for linux-arm64");
});

test("buildReleaseProvenance detects cross-binding mismatches across source, platforms, denort pins, delegation, and NaN metrics", () => {
  const { policy, sourceArchive } = getSharedFixture();
  const baseSchemas = embeddedSchemaDigests();
  const oneBadValueSchema = { ...baseSchemas, "schema/receipt.v1.json": "2".repeat(64) };
  const subsetOverlay = {
    "skills/adr-rule/SKILL.md": sourceArchive.overlayHashes["skills/adr-rule/SKILL.md"] as string,
  };

  const mismatched = buildReleaseProvenance({
    policy,
    version: RELEASE_VERSION,
    commitSha: COMMIT_SHA,
    workflow: "w",
    runId: "1",
    runAttempt: "1",
    sourceArchive,
    sourceConformance: makeSourceConformance(subsetOverlay, {
      routeKind: "binary",
      ok: false,
      failures: [],
      embeddedSchemaDigests: oneBadValueSchema,
    }),
    platformInputs: {
      "darwin-arm64": makePlatformInput(policy, "darwin-arm64", {
        compilerDenoSha256: "0".repeat(64),
        denortZipSha256: "1".repeat(64),
        binarySha256: "9".repeat(64),
        archiveVersion: "0.9.9",
        embeddedSchemaDigests: oneBadValueSchema,
        overlayHashes: subsetOverlay,
        omitConformance: true,
      }),
      "linux-x64": makePlatformInput(policy, "linux-x64", {
        denortBinarySha256: "3".repeat(64),
        binaryBytes: 999999,
        compiledPlatform: "linux-arm64",
        conformanceRouteKind: "source",
        conformancePlatform: "darwin-arm64",
        conformanceSchemas: oneBadValueSchema,
        conformanceOverlay: subsetOverlay,
        conformanceOk: false,
      }),
      "linux-arm64": makePlatformInput(policy, "linux-arm64", {
        denortZipVerified: false,
        denortZipSha256: null,
        conformanceUnknowns: ["pending xattr"],
      }),
    },
    sourceMeasurement: {
      status: "fail",
      measuredCommitSha: "b".repeat(40),
      delegationInvalidated: true,
      coverage: { lines: Number.NaN, statements: 95, branches: 85, functions: 95 },
      mutation: { score: Number.NaN, killed: 19, survived: 0, timeout: 0, noCoverage: 0 },
    },
  });
  expect(mismatched.failures).toContain("source conformance routeKind must be source, got binary");
  expect(mismatched.failures).toContain("source conformance embeddedSchemaDigests disagree with source archive");
  expect(mismatched.failures).toContain("source conformance onDiskOverlayHashes disagree with source archive");
  expect(mismatched.failures).toContain("source: conformance failed");
  expect(mismatched.failures).toContain("darwin-arm64: archive or compiled platform/version binding mismatch");
  expect(mismatched.failures).toContain(
    "darwin-arm64: archived binary digest/size disagrees with compiled binary record",
  );
  expect(mismatched.failures).toContain("darwin-arm64: compilerDenoSha256 disagrees with manifest pin");
  expect(mismatched.failures).toContain("darwin-arm64: embeddedSchemaDigests disagree with source archive schemas");
  expect(mismatched.failures).toContain(
    "darwin-arm64: onDiskOverlayHashes disagree with source archive canonical skills",
  );
  expect(mismatched.failures).toContain("linux-x64: archive or compiled platform/version binding mismatch");
  expect(mismatched.failures).toContain("linux-x64: archived binary digest/size disagrees with compiled binary record");
  expect(mismatched.failures).toContain("darwin-arm64: denort zip digest disagrees with manifest pin");
  expect(mismatched.failures).toContain("linux-x64: denort binary digest disagrees with manifest pin");
  expect(mismatched.failures).toContain("linux-x64: conformance embeddedSchemaDigests disagree with source archive");
  expect(mismatched.failures).toContain("linux-x64: conformance onDiskOverlayHashes disagree with source archive");
  expect(mismatched.failures).toContain("linux-x64: argv failed");
  expect(mismatched.failures).toContain("canonical source coverage/mutation measurement failed");
  expect(mismatched.failures.some((f: string) => f.includes("disagrees with release commit"))).toBe(true);
  expect(mismatched.failures).toContain(
    "source measurement delegation was invalidated by runtime/runner/platform changes",
  );
  expect(mismatched.failures.some((f: string) => f.includes("conformance route/platform mismatch"))).toBe(true);
  expect(mismatched.unknowns).toContain("native conformance evidence is missing for darwin-arm64");
  expect(mismatched.unknowns).toContain("linux-arm64: pending xattr");
  expect(mismatched.unknowns).toContain("linux-arm64: denort zip digest was not verified from archive file");
  expect(mismatched.failures.some((f: string) => f.includes("lines, branches"))).toBe(true);
  expect(mismatched.failures.some((f: string) => f.includes("non-finite, survived, timed-out, or uncovered"))).toBe(
    true,
  );
});

test("buildReleaseProvenance fails independently on survived, timed-out, uncovered, zero-killed, zero-score, or above-100 mutation metrics", () => {
  const { policy, sourceArchive } = getSharedFixture();

  for (const mut of [
    { score: 95, killed: 19, survived: 1, timeout: 0, noCoverage: 0 },
    { score: 95, killed: 19, survived: 0, timeout: 1, noCoverage: 0 },
    { score: 95, killed: 19, survived: 0, timeout: 0, noCoverage: 1 },
    { score: 100, killed: 0, survived: 0, timeout: 0, noCoverage: 0 },
    { score: 0, killed: 10, survived: 0, timeout: 0, noCoverage: 0 },
    { score: 101, killed: 10, survived: 0, timeout: 0, noCoverage: 0 },
  ]) {
    const res = buildReleaseProvenance({
      policy,
      version: RELEASE_VERSION,
      commitSha: COMMIT_SHA,
      workflow: "w",
      runId: "1",
      runAttempt: "1",
      sourceArchive,
      platformInputs: {},
      sourceMeasurement: {
        status: "pass",
        measuredCommitSha: COMMIT_SHA,
        coverage: { lines: 95, statements: 95, branches: 95, functions: 95 },
        mutation: mut,
      },
    });
    expect(res.failures.some((f: string) => f.includes("non-finite, survived, timed-out, or uncovered"))).toBe(true);
  }
});

test("buildReleaseProvenance fails trivyScans when an unexpected artifact entry is present", () => {
  const { policy, sourceArchive } = getSharedFixture();

  const extraTrivyOnly = buildReleaseProvenance({
    policy,
    version: RELEASE_VERSION,
    commitSha: COMMIT_SHA,
    workflow: "w",
    runId: "1",
    runAttempt: "1",
    sourceArchive,
    platformInputs: {},
    trivyScans: {
      "unexpected-extra.tar.gz": { status: "pass", digest: "a".repeat(64) },
      [sourceArchive.archiveFile]: { status: "pass", digest: sourceArchive.archiveSha256 },
    },
  });
  expect(extraTrivyOnly.failures.some((f: string) => f.includes("unexpected artifact entry"))).toBe(true);
  expect(extraTrivyOnly.trivyScans.status).toBe("fail");
});

test("buildReleaseProvenance fails closed on coverage above 100 and invalid Trivy scan status", () => {
  const { policy, sourceArchive } = getSharedFixture();

  const badCovAndTrivy = buildReleaseProvenance({
    policy,
    version: RELEASE_VERSION,
    commitSha: COMMIT_SHA,
    workflow: "w",
    runId: "1",
    runAttempt: "1",
    sourceArchive,
    platformInputs: {},
    sourceMeasurement: {
      status: "pass",
      measuredCommitSha: COMMIT_SHA,
      coverage: { lines: 95, statements: 101, branches: 95, functions: 95 },
    },
    trivyScans: {
      [sourceArchive.archiveFile]: { status: "bogus" as "pass", digest: sourceArchive.archiveSha256 },
    },
  });
  expect(badCovAndTrivy.failures.some((f: string) => f.includes("out of [90, 100] range"))).toBe(true);
  expect(badCovAndTrivy.failures.some((f: string) => f.includes("trivy scan has invalid status"))).toBe(true);
  expect(badCovAndTrivy.trivyScans.status).toBe("fail");
});

test("buildReleaseProvenance records missing coverage and mutation unknowns inside a passing sourceMeasurement and failing Trivy scan", () => {
  const { policy, sourceArchive } = getSharedFixture();

  const noMetrics = buildReleaseProvenance({
    policy,
    version: RELEASE_VERSION,
    commitSha: COMMIT_SHA,
    workflow: "w",
    runId: "1",
    runAttempt: "1",
    sourceArchive,
    sourceConformance: makeSourceConformance(sourceArchive.overlayHashes, { ok: false }),
    platformInputs: {
      "darwin-arm64": makePlatformInput(policy, "darwin-arm64"),
      "linux-x64": makePlatformInput(policy, "linux-x64"),
      "linux-arm64": makePlatformInput(policy, "linux-arm64"),
    },
    sourceMeasurement: { status: "pass" },
    trivyScans: {
      [sourceArchive.archiveFile]: { status: "fail", digest: sourceArchive.archiveSha256 },
    },
  });
  expect(noMetrics.sourceMeasurement.measuredCommitSha).toBeNull();
  expect(noMetrics.sourceMeasurement.coverage).toBeNull();
  expect(noMetrics.sourceMeasurement.mutation).toBeNull();
  expect(noMetrics.failures).toContain("source: source failed");
  expect(noMetrics.failures).toContain(`trivy scan failed for ${sourceArchive.archiveFile}`);
  expect(noMetrics.unknowns).toContain("source four-metric coverage inventory is missing");
  expect(noMetrics.unknowns).toContain("source mutation measurement is missing");
  expect(noMetrics.trivyScans.status).toBe("fail");
});

test("validateReleaseProvenance rejects a non-object provenance payload", () => {
  const { policy } = getSharedFixture();
  expect(validateReleaseProvenance(null, policy)).toEqual({
    ok: false,
    releaseReady: false,
    issues: ["provenance must be a JSON object"],
    blockingUnknowns: [],
  });
});

test("validateReleaseProvenance blocks releaseReady for every tampered top-level, source, measurement, Trivy, and platform field", () => {
  const { policy, sourceArchive, plats, clean } = getSharedFixture();
  const tamperCases: Array<[string, (doc: Record<string, unknown>) => void, string, "issue" | "unknown"]> = [
    [
      "wrong schema",
      (d: Record<string, unknown>) => {
        d.schema = "other/1";
      },
      "unsupported provenance schema",
      "issue",
    ],
    [
      "uploadAuthority true",
      (d: Record<string, unknown>) => {
        d.uploadAuthorityInBuildJobs = true;
      },
      "uploadAuthorityInBuildJobs must be false",
      "issue",
    ],
    [
      "wrong license",
      (d: Record<string, unknown>) => {
        d.license = "Apache-2.0";
      },
      "provenance license must be MIT",
      "issue",
    ],
    [
      "invalid version",
      (d: Record<string, unknown>) => {
        d.version = "bad";
      },
      "invalid provenance version",
      "issue",
    ],
    [
      "wrong releaseTag",
      (d: Record<string, unknown>) => {
        d.releaseTag = "v9.9.9";
      },
      "releaseTag disagrees",
      "issue",
    ],
    [
      "wrong repository",
      (d: Record<string, unknown>) => {
        d.repository = "evil/repo";
      },
      "repository disagrees",
      "issue",
    ],
    [
      "bad commitSha",
      (d: Record<string, unknown>) => {
        d.commitSha = "short";
      },
      "commitSha is invalid",
      "issue",
    ],
    [
      "empty workflow",
      (d: Record<string, unknown>) => {
        d.workflow = "";
      },
      "workflow, runId, and runAttempt",
      "issue",
    ],
    [
      "bad sourceTreeSha256",
      (d: Record<string, unknown>) => {
        d.sourceTreeSha256 = "bad";
      },
      "sourceTreeSha256 is invalid",
      "issue",
    ],
    [
      "bad releaseManifestSha256",
      (d: Record<string, unknown>) => {
        d.releaseManifestSha256 = "0".repeat(64);
      },
      "releaseManifestSha256 disagrees",
      "issue",
    ],
    [
      "bad toolAssetsSha256",
      (d: Record<string, unknown>) => {
        d.toolAssetsSha256 = "0".repeat(64);
      },
      "toolAssetsSha256 disagrees",
      "issue",
    ],
    [
      "tampered runtimeManifestDigests",
      (d: Record<string, unknown>) => {
        d.runtimeManifestDigests = { config: "0".repeat(64) };
      },
      "runtimeManifestDigests disagree",
      "issue",
    ],
    [
      "non-string runtimeManifestDigests",
      (d: Record<string, unknown>) => {
        d.runtimeManifestDigests = { config: "" };
      },
      "runtimeManifestDigests disagree",
      "issue",
    ],
    [
      "signing claimed",
      (d: Record<string, unknown>) => {
        d.signing = { claimed: true };
      },
      "signing.claimed must be false",
      "issue",
    ],
    [
      "byteRepro claimed",
      (d: Record<string, unknown>) => {
        d.byteReproducibility = null;
      },
      "byteReproducibility.claimed must be false",
      "issue",
    ],
    [
      "missing sourceArchive",
      (d: Record<string, unknown>) => {
        d.sourceArchive = null;
      },
      "sourceArchive must be an object",
      "issue",
    ],
    [
      "bad sourceArchive file",
      (d: Record<string, unknown>) => {
        (d.sourceArchive as Record<string, unknown>).archiveFile = "other.tar.gz";
      },
      "sourceArchive.archiveFile is invalid",
      "issue",
    ],
    [
      "bad sourceArchive sha",
      (d: Record<string, unknown>) => {
        (d.sourceArchive as Record<string, unknown>).archiveSha256 = "bad";
      },
      "sourceArchive.archiveSha256",
      "issue",
    ],
    [
      "bad sourceArchive bytes",
      (d: Record<string, unknown>) => {
        (d.sourceArchive as Record<string, unknown>).archiveBytes = 0;
      },
      "sourceArchive.archiveBytes",
      "issue",
    ],
    [
      "empty sourceArchive schemas",
      (d: Record<string, unknown>) => {
        (d.sourceArchive as Record<string, unknown>).schemaDigests = {};
      },
      "sourceArchive.schemaDigests",
      "issue",
    ],
    [
      "empty sourceArchive overlay",
      (d: Record<string, unknown>) => {
        (d.sourceArchive as Record<string, unknown>).overlayHashes = {};
      },
      "sourceArchive.overlayHashes",
      "issue",
    ],
    [
      "missing sourceArchive conformance",
      (d: Record<string, unknown>) => {
        (d.sourceArchive as Record<string, unknown>).conformance = null;
      },
      "sourceArchive.conformance must be an object",
      "issue",
    ],
    [
      "failed sourceArchive conformance",
      (d: Record<string, unknown>) => {
        ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>).status = "fail";
      },
      "sourceArchive.conformance status is fail",
      "issue",
    ],
    [
      "missing sourceArchive conformance status",
      (d: Record<string, unknown>) => {
        ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>).status = "missing";
      },
      "sourceArchive.conformance status is missing",
      "unknown",
    ],
    [
      "sourceMeasurement distinct false",
      (d: Record<string, unknown>) => {
        (d.sourceMeasurement as Record<string, unknown>).distinctFromBinaryConformance = false;
      },
      "distinctFromBinaryConformance must be true",
      "issue",
    ],
    [
      "sourceMeasurement missing",
      (d: Record<string, unknown>) => {
        (d.sourceMeasurement as Record<string, unknown>).status = "missing";
      },
      "sourceMeasurement status is missing",
      "unknown",
    ],
    [
      "sourceMeasurement fail",
      (d: Record<string, unknown>) => {
        (d.sourceMeasurement as Record<string, unknown>).status = "fail";
      },
      "sourceMeasurement status is fail",
      "issue",
    ],
    [
      "sourceMeasurement commit mismatch",
      (d: Record<string, unknown>) => {
        (d.sourceMeasurement as Record<string, unknown>).measuredCommitSha = "b".repeat(40);
      },
      "measuredCommitSha disagrees",
      "issue",
    ],
    [
      "sourceMeasurement delegationInvalidated",
      (d: Record<string, unknown>) => {
        (d.sourceMeasurement as Record<string, unknown>).delegationInvalidated = true;
      },
      "delegationInvalidated must be false",
      "issue",
    ],
    [
      "sourceMeasurement missing coverage",
      (d: Record<string, unknown>) => {
        (d.sourceMeasurement as Record<string, unknown>).coverage = null;
      },
      "sourceMeasurement.coverage is missing",
      "unknown",
    ],
    [
      "sourceMeasurement 5% coverage",
      (d: Record<string, unknown>) => {
        ((d.sourceMeasurement as Record<string, unknown>).coverage as Record<string, unknown>).lines = 5;
      },
      "coverage.lines must be a finite number >= 90",
      "issue",
    ],
    [
      "sourceMeasurement NaN coverage",
      (d: Record<string, unknown>) => {
        ((d.sourceMeasurement as Record<string, unknown>).coverage as Record<string, unknown>).branches = Number.NaN;
      },
      "coverage.branches must be a finite number >= 90",
      "issue",
    ],
    [
      "sourceMeasurement missing mutation",
      (d: Record<string, unknown>) => {
        (d.sourceMeasurement as Record<string, unknown>).mutation = null;
      },
      "sourceMeasurement.mutation is missing",
      "unknown",
    ],
    [
      "sourceMeasurement 99 survived",
      (d: Record<string, unknown>) => {
        ((d.sourceMeasurement as Record<string, unknown>).mutation as Record<string, unknown>).survived = 99;
      },
      "sourceMeasurement.mutation must have finite metrics",
      "issue",
    ],
    [
      "sourceMeasurement timeout 1",
      (d: Record<string, unknown>) => {
        ((d.sourceMeasurement as Record<string, unknown>).mutation as Record<string, unknown>).timeout = 1;
      },
      "sourceMeasurement.mutation must have finite metrics",
      "issue",
    ],
    [
      "sourceMeasurement noCoverage 1",
      (d: Record<string, unknown>) => {
        ((d.sourceMeasurement as Record<string, unknown>).mutation as Record<string, unknown>).noCoverage = 1;
      },
      "sourceMeasurement.mutation must have finite metrics",
      "issue",
    ],
    [
      "trivy requiredBeforeReleaseByTicket11 false",
      (d: Record<string, unknown>) => {
        (d.trivyScans as Record<string, unknown>).requiredBeforeReleaseByTicket11 = false;
      },
      "requiredBeforeReleaseByTicket11 must be true",
      "issue",
    ],
    [
      "trivy status fail",
      (d: Record<string, unknown>) => {
        (d.trivyScans as Record<string, unknown>).status = "fail";
      },
      "trivyScans status is fail",
      "issue",
    ],
    [
      "trivy artifacts not object",
      (d: Record<string, unknown>) => {
        (d.trivyScans as Record<string, unknown>).artifacts = null;
      },
      "trivyScans.artifacts must be an object",
      "issue",
    ],
    [
      "trivy empty artifacts",
      (d: Record<string, unknown>) => {
        (d.trivyScans as Record<string, unknown>).artifacts = {};
      },
      "missing scan entry",
      "issue",
    ],
    [
      "trivy artifact digest mismatch",
      (d: Record<string, unknown>) => {
        ((d.trivyScans as Record<string, unknown>).artifacts as Record<string, Record<string, unknown>>)[
          sourceArchive.archiveFile
        ] = { status: "pass", digest: "0".repeat(64) };
      },
      "trivyScans digest mismatch",
      "issue",
    ],
    [
      "trivy artifact status fail",
      (d: Record<string, unknown>) => {
        ((d.trivyScans as Record<string, unknown>).artifacts as Record<string, Record<string, unknown>>)[
          sourceArchive.archiveFile
        ] = { status: "fail", digest: sourceArchive.archiveSha256 };
      },
      "has status fail",
      "issue",
    ],
    [
      "platformArtifacts not array",
      (d: Record<string, unknown>) => {
        d.platformArtifacts = "nope";
      },
      "platformArtifacts must be an array",
      "issue",
    ],
    [
      "platform entry not object",
      (d: Record<string, unknown>) => {
        (d.platformArtifacts as unknown[])[0] = "bad";
      },
      "platformArtifacts entry must be an object",
      "issue",
    ],
    [
      "platform unknown",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).platform = "win32-x64";
      },
      "unknown platform",
      "issue",
    ],
    [
      "platform duplicate",
      (d: Record<string, unknown>) => {
        (d.platformArtifacts as unknown[]).push(structuredClone((d.platformArtifacts as unknown[])[0]));
      },
      "duplicate platform",
      "issue",
    ],
    [
      "platform missing required field",
      (d: Record<string, unknown>) => {
        delete ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).archiveFile;
      },
      "platformArtifact missing required field: archiveFile",
      "issue",
    ],
    [
      "platform bad archiveFile",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).archiveFile = "wrong.tar.gz";
      },
      "archiveFile mismatch",
      "issue",
    ],
    [
      "platform bad denoTarget",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).denoTarget = "wrong";
      },
      "denoTarget mismatch",
      "issue",
    ],
    [
      "platform bad binaryPath",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).binaryPath = "evil/bin";
      },
      "binaryPath mismatch",
      "issue",
    ],
    [
      "platform bad archiveBytes",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).archiveBytes = 0;
      },
      "archiveBytes and binaryBytes",
      "issue",
    ],
    [
      "platform bad binaryBytes",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).binaryBytes = -1;
      },
      "archiveBytes and binaryBytes",
      "issue",
    ],
    [
      "platform bad compilerDenoSha256",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).compilerDenoSha256 =
          "0".repeat(64);
      },
      "compilerDenoSha256 pin mismatch",
      "issue",
    ],
    [
      "platform bad denortZipSha256",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).denortZipSha256 = "0".repeat(
          64,
        );
      },
      "denort pin mismatch",
      "issue",
    ],
    [
      "platform bad denortBinarySha256",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).denortBinarySha256 =
          "0".repeat(64);
      },
      "denort pin mismatch",
      "issue",
    ],
    [
      "platform denortZipVerified false",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).denortZipVerified = false;
      },
      "denort zip digest was not verified",
      "unknown",
    ],
    [
      "platform bad archiveSha256",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).archiveSha256 = "bad";
      },
      "invalid archive or binary sha256",
      "issue",
    ],
    [
      "platform bad binarySha256",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).binarySha256 = "bad";
      },
      "invalid archive or binary sha256",
      "issue",
    ],
    [
      "platform bad capabilityProfile",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).capabilityProfile = "evil";
      },
      "capabilityProfile mismatch",
      "issue",
    ],
    [
      "platform non-array compileArgv",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).compileArgv = [""];
      },
      "compileArgv must be a non-empty string array",
      "issue",
    ],
    [
      "platform forbidden compileArgv flag",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).compileArgv = [
          "deno",
          "compile",
          ["--allow", "all"].join("-"),
        ];
      },
      "invalid compileArgv",
      "issue",
    ],
    [
      "platform mismatched embeddedSchemaDigests",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).embeddedSchemaDigests = {
          a: "b",
        };
      },
      "embeddedSchemaDigests disagree",
      "issue",
    ],
    [
      "platform mismatched onDiskOverlayHashes",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).onDiskOverlayHashes = {
          a: "b",
        };
      },
      "onDiskOverlayHashes disagree",
      "issue",
    ],
    [
      "platform conformance nativeHostVerified false",
      (d: Record<string, unknown>) => {
        (
          ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>)
            .nativeConformance as Record<string, unknown>
        ).nativeHostVerified = false;
      },
      "native conformance not verified as pass",
      "unknown",
    ],
    [
      "platform conformance status fail",
      (d: Record<string, unknown>) => {
        (
          ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>)
            .nativeConformance as Record<string, unknown>
        ).status = "fail";
      },
      "native conformance not verified as pass",
      "unknown",
    ],
    [
      "non-array failures",
      (d: Record<string, unknown>) => {
        d.failures = "nope";
      },
      "provenance failures must be an array",
      "issue",
    ],
    [
      "recorded failure",
      (d: Record<string, unknown>) => {
        d.failures = ["boom"];
      },
      "provenance records 1 failure(s)",
      "issue",
    ],
    [
      "non-array unknowns",
      (d: Record<string, unknown>) => {
        d.unknowns = "nope";
      },
      "provenance unknowns must be an array",
      "issue",
    ],
    [
      "recorded unknown",
      (d: Record<string, unknown>) => {
        d.unknowns = ["mystery"];
      },
      "mystery",
      "unknown",
    ],
    [
      "missing top-level requiredField",
      (d: Record<string, unknown>) => {
        delete d.workflow;
      },
      "provenance missing required field: workflow",
      "issue",
    ],
    [
      "commitSha non-string coercible object",
      (d: Record<string, unknown>) => {
        d.commitSha = { toString: () => COMMIT_SHA };
      },
      "provenance commitSha is invalid",
      "issue",
    ],
    [
      "runtimeManifestDigests null",
      (d: Record<string, unknown>) => {
        d.runtimeManifestDigests = null;
      },
      "runtimeManifestDigests disagree with policy",
      "issue",
    ],
    [
      "signing null",
      (d: Record<string, unknown>) => {
        d.signing = null;
      },
      "signing.claimed must be false",
      "issue",
    ],
    [
      "sourceArchive schemaDigests non-string value with truthy length (also copied to platforms)",
      (d: Record<string, unknown>) => {
        const bad = { a: ["x"] };
        (d.sourceArchive as Record<string, unknown>).schemaDigests = bad;
        for (const p of d.platformArtifacts as Record<string, unknown>[]) p.embeddedSchemaDigests = bad;
      },
      "sourceArchive.schemaDigests must be a non-empty digest map",
      "issue",
    ],
    [
      "sourceArchive schemaDigests empty-string value (also copied to platforms)",
      (d: Record<string, unknown>) => {
        const bad = { a: "" };
        (d.sourceArchive as Record<string, unknown>).schemaDigests = bad;
        for (const p of d.platformArtifacts as Record<string, unknown>[]) p.embeddedSchemaDigests = bad;
      },
      "sourceArchive.schemaDigests must be a non-empty digest map",
      "issue",
    ],
    [
      "sourceArchive non-integer archiveBytes",
      (d: Record<string, unknown>) => {
        (d.sourceArchive as Record<string, unknown>).archiveBytes = 1.5;
      },
      "sourceArchive.archiveBytes must be a positive integer",
      "issue",
    ],
    [
      "sourceArchive string archiveBytes",
      (d: Record<string, unknown>) => {
        (d.sourceArchive as Record<string, unknown>).archiveBytes = "100";
      },
      "sourceArchive.archiveBytes must be a positive integer",
      "issue",
    ],
    [
      "sourceMeasurement null",
      (d: Record<string, unknown>) => {
        d.sourceMeasurement = null;
      },
      "sourceMeasurement.distinctFromBinaryConformance must be true",
      "issue",
    ],
    [
      "sourceMeasurement mutation NaN score only",
      (d: Record<string, unknown>) => {
        ((d.sourceMeasurement as Record<string, unknown>).mutation as Record<string, unknown>).score = Number.NaN;
      },
      "sourceMeasurement.mutation must have finite metrics",
      "issue",
    ],
    [
      "trivyScans null",
      (d: Record<string, unknown>) => {
        d.trivyScans = null;
      },
      "trivyScans.requiredBeforeReleaseByTicket11 must be true",
      "issue",
    ],
    [
      "trivyScans top-level unverified only",
      (d: Record<string, unknown>) => {
        (d.trivyScans as Record<string, unknown>).status = "unverified";
      },
      "trivyScans status is unverified",
      "unknown",
    ],
    [
      "trivyScans artifact entry unverified only",
      (d: Record<string, unknown>) => {
        (
          ((d.trivyScans as Record<string, unknown>).artifacts as Record<string, Record<string, unknown>>)[
            sourceArchive.archiveFile
          ] as Record<string, unknown>
        ).status = "unverified";
      },
      `trivyScans entry for ${sourceArchive.archiveFile} is unverified`,
      "unknown",
    ],
    [
      "trivyScans missing one platform archive only",
      (d: Record<string, unknown>) => {
        delete ((d.trivyScans as Record<string, unknown>).artifacts as Record<string, unknown>)[
          plats["darwin-arm64"].archive.archiveFile
        ];
      },
      `trivyScans.artifacts is missing scan entry for ${plats["darwin-arm64"].archive.archiveFile}`,
      "issue",
    ],
    [
      "platform compileArgv valid plus empty string",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).compileArgv = ["deno", ""];
      },
      "compileArgv must be a non-empty string array",
      "issue",
    ],
    [
      "platform compileArgv valid plus non-string with truthy length",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).compileArgv = [
          "deno",
          ["x"],
        ];
      },
      "compileArgv must be a non-empty string array",
      "issue",
    ],
    [
      "platform nativeConformance null",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).nativeConformance = null;
      },
      "darwin-arm64: nativeConformance must be an object",
      "issue",
    ],
    [
      "platform denortZipVerified missing",
      (d: Record<string, unknown>) => {
        delete ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).denortZipVerified;
      },
      "darwin-arm64: denortZipVerified must be a boolean",
      "issue",
    ],
    [
      "platform denortZipVerified string false",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).denortZipVerified = "false";
      },
      "darwin-arm64: denortZipVerified must be a boolean",
      "issue",
    ],
    [
      "sourceArchive conformance pass with non-empty failures",
      (d: Record<string, unknown>) => {
        ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>).failures = ["real"];
      },
      "sourceArchive.conformance records 1 failure(s)",
      "issue",
    ],
    [
      "sourceArchive conformance non-array failures",
      (d: Record<string, unknown>) => {
        ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>).failures = "bad";
      },
      "sourceArchive.conformance.failures must be an array",
      "issue",
    ],
    [
      "sourceArchive conformance pass with non-empty unknowns",
      (d: Record<string, unknown>) => {
        ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>).unknowns = ["unverified"];
      },
      "sourceArchive.conformance: unverified",
      "unknown",
    ],
    [
      "sourceArchive conformance non-array unknowns",
      (d: Record<string, unknown>) => {
        ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>).unknowns = "bad";
      },
      "sourceArchive.conformance.unknowns must be an array",
      "issue",
    ],
    [
      "sourceArchive conformance pass with empty checks",
      (d: Record<string, unknown>) => {
        ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>).checks = [];
      },
      "sourceArchive.conformance.checks must be non-empty and all pass",
      "issue",
    ],
    [
      "sourceArchive conformance non-array checks",
      (d: Record<string, unknown>) => {
        ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>).checks = "bad";
      },
      "sourceArchive.conformance.checks must be an array",
      "issue",
    ],
    [
      "sourceArchive conformance pass with failing check item",
      (d: Record<string, unknown>) => {
        ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>).checks = [
          { id: "c0", status: "pass", detail: "ok" },
          { id: "c1", status: "fail", detail: "bad" },
        ];
      },
      "sourceArchive.conformance.checks must be non-empty and all pass",
      "issue",
    ],
    [
      "sourceArchive conformance pass with null check item",
      (d: Record<string, unknown>) => {
        ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>).checks = [null];
      },
      "sourceArchive.conformance.checks must be non-empty and all pass",
      "issue",
    ],
    [
      "platform nativeConformance pass with non-empty failures",
      (d: Record<string, unknown>) => {
        (
          ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>)
            .nativeConformance as Record<string, unknown>
        ).failures = ["real"];
      },
      "darwin-arm64: nativeConformance records 1 failure(s)",
      "issue",
    ],
    [
      "platform nativeConformance pass with non-empty unknowns",
      (d: Record<string, unknown>) => {
        (
          ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>)
            .nativeConformance as Record<string, unknown>
        ).unknowns = ["unverified"];
      },
      "darwin-arm64: nativeConformance: unverified",
      "unknown",
    ],
    [
      "platform nativeConformance pass with empty checks",
      (d: Record<string, unknown>) => {
        (
          ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>)
            .nativeConformance as Record<string, unknown>
        ).checks = [];
      },
      "darwin-arm64: nativeConformance.checks must be non-empty and all pass",
      "issue",
    ],
    [
      "platform nativeConformance tampered runnerLabels",
      (d: Record<string, unknown>) => {
        (
          ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>)
            .nativeConformance as Record<string, unknown>
        ).runnerLabels = ["fake"];
      },
      "darwin-arm64: nativeConformance.runnerLabels disagree with target manifest",
      "issue",
    ],
    [
      "platform nativeConformance non-array runnerLabels",
      (d: Record<string, unknown>) => {
        (
          ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>)
            .nativeConformance as Record<string, unknown>
        ).runnerLabels = "fake";
      },
      "darwin-arm64: nativeConformance.runnerLabels disagree with target manifest",
      "issue",
    ],
    [
      "platform compileArgv wrong subcommand run",
      (d: Record<string, unknown>) => {
        const argv = [
          ...(((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>)
            .compileArgv as string[]),
        ];
        argv[1] = "run";
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).compileArgv = argv;
      },
      "invalid compileArgv",
      "issue",
    ],
    [
      "platform compileArgv wrong entrypoint",
      (d: Record<string, unknown>) => {
        const argv = [
          ...(((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>)
            .compileArgv as string[]),
        ];
        argv[argv.length - 1] = "src/evil.ts";
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).compileArgv = argv;
      },
      "invalid compileArgv",
      "issue",
    ],
    [
      "trivyScans extra unexpected artifact entry",
      (d: Record<string, unknown>) => {
        ((d.trivyScans as Record<string, unknown>).artifacts as Record<string, unknown>)["extra.tar.gz"] = {
          status: "fail",
          digest: "0".repeat(64),
        };
      },
      "trivyScans.artifacts contains unexpected entry: extra.tar.gz",
      "issue",
    ],
    [
      "missing required platform artifact in clean doc",
      (d: Record<string, unknown>) => {
        d.platformArtifacts = (d.platformArtifacts as Record<string, unknown>[]).slice(1);
      },
      "missing required native platform artifact: darwin-arm64",
      "unknown",
    ],
    [
      "unknown top-level key rejected",
      (d: Record<string, unknown>) => {
        d.waiver = true;
      },
      "provenance contains unknown key: waiver",
      "issue",
    ],
    [
      "unknown sourceArchive key rejected",
      (d: Record<string, unknown>) => {
        (d.sourceArchive as Record<string, unknown>).extra = 1;
      },
      "sourceArchive contains unknown key: extra",
      "issue",
    ],
    [
      "unknown platformArtifact key rejected",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).extra = 1;
      },
      "darwin-arm64 contains unknown key: extra",
      "issue",
    ],
    [
      "unknown sourceMeasurement key rejected",
      (d: Record<string, unknown>) => {
        (d.sourceMeasurement as Record<string, unknown>).extra = 1;
      },
      "sourceMeasurement contains unknown key: extra",
      "issue",
    ],
    [
      "unknown trivyScans key rejected",
      (d: Record<string, unknown>) => {
        (d.trivyScans as Record<string, unknown>).extra = 1;
      },
      "trivyScans contains unknown key: extra",
      "issue",
    ],
    [
      "unknown signing key rejected",
      (d: Record<string, unknown>) => {
        (d.signing as Record<string, unknown>).sig = "fake";
      },
      "signing contains unknown key: sig",
      "issue",
    ],
    [
      "unknown byteReproducibility key rejected",
      (d: Record<string, unknown>) => {
        (d.byteReproducibility as Record<string, unknown>).extra = true;
      },
      "byteReproducibility contains unknown key: extra",
      "issue",
    ],
    [
      "forged non-sha256 schemaDigests across source and platforms rejected",
      (d: Record<string, unknown>) => {
        const fakeSchemas = { "schema/config.v1.json": "not-a-sha" };
        (d.sourceArchive as Record<string, unknown>).schemaDigests = fakeSchemas;
        for (const p of d.platformArtifacts as Record<string, unknown>[]) p.embeddedSchemaDigests = fakeSchemas;
      },
      "sourceArchive.schemaDigests",
      "issue",
    ],
    [
      "forged traversal overlayHashes across source and platforms rejected",
      (d: Record<string, unknown>) => {
        const fakeOverlay = { "../evil/SKILL.md": `sha256-${"a".repeat(64)}` };
        (d.sourceArchive as Record<string, unknown>).overlayHashes = fakeOverlay;
        for (const p of d.platformArtifacts as Record<string, unknown>[]) p.onDiskOverlayHashes = fakeOverlay;
      },
      "sourceArchive.overlayHashes",
      "issue",
    ],
    [
      "forged non-sha256 overlayHash value rejected",
      (d: Record<string, unknown>) => {
        const fakeOverlay = { "skills/ship/SKILL.md": "not-a-digest" };
        (d.sourceArchive as Record<string, unknown>).overlayHashes = fakeOverlay;
        for (const p of d.platformArtifacts as Record<string, unknown>[]) p.onDiskOverlayHashes = fakeOverlay;
      },
      "sourceArchive.overlayHashes",
      "issue",
    ],
    [
      "single fake conformance check missing required IDs rejected on source",
      (d: Record<string, unknown>) => {
        ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>).checks = [
          { id: "argv-version-exit-0", status: "pass", detail: "ok" },
        ];
      },
      "sourceArchive.conformance.checks is missing required check",
      "issue",
    ],
    [
      "single fake conformance check missing required IDs rejected on binary",
      (d: Record<string, unknown>) => {
        (
          ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>)
            .nativeConformance as Record<string, unknown>
        ).checks = [{ id: "argv-version-exit-0", status: "pass", detail: "ok" }];
      },
      "darwin-arm64: nativeConformance.checks is missing required check",
      "issue",
    ],
    [
      "duplicate conformance check ID rejected",
      (d: Record<string, unknown>) => {
        const checks = ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>)
          .checks as Record<string, unknown>[];
        checks.push({ id: "argv-version-exit-0", status: "pass", detail: "dup" });
      },
      "duplicate check id: argv-version-exit-0",
      "issue",
    ],
    [
      "nativeConformance pass with nativeHostVerified false fails ok (not unknown-only)",
      (d: Record<string, unknown>) => {
        (
          ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>)
            .nativeConformance as Record<string, unknown>
        ).nativeHostVerified = false;
      },
      "darwin-arm64: nativeConformance pass requires nativeHostVerified=true",
      "issue",
    ],
    [
      "nativeConformance status fail with empty failures fails ok",
      (d: Record<string, unknown>) => {
        (
          ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>)
            .nativeConformance as Record<string, unknown>
        ).status = "fail";
      },
      "darwin-arm64: nativeConformance status is fail",
      "issue",
    ],
    [
      "nativeConformance status skipped with empty failures fails ok",
      (d: Record<string, unknown>) => {
        (
          ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>)
            .nativeConformance as Record<string, unknown>
        ).status = "skipped";
      },
      "darwin-arm64: nativeConformance status is skipped",
      "issue",
    ],
    [
      "sourceMeasurement coverage above 100 rejected",
      (d: Record<string, unknown>) => {
        ((d.sourceMeasurement as Record<string, unknown>).coverage as Record<string, unknown>).lines = 105;
      },
      "sourceMeasurement.coverage.lines",
      "issue",
    ],
    [
      "sourceMeasurement mutation killed=0 rejected",
      (d: Record<string, unknown>) => {
        ((d.sourceMeasurement as Record<string, unknown>).mutation as Record<string, unknown>).killed = 0;
      },
      "sourceMeasurement.mutation",
      "issue",
    ],
    [
      "sourceMeasurement mutation score > 100 rejected",
      (d: Record<string, unknown>) => {
        ((d.sourceMeasurement as Record<string, unknown>).mutation as Record<string, unknown>).score = 120;
      },
      "sourceMeasurement.mutation",
      "issue",
    ],
    [
      "trivyScans status pass with unverified artifact fails ok",
      (d: Record<string, unknown>) => {
        (
          ((d.trivyScans as Record<string, unknown>).artifacts as Record<string, Record<string, unknown>>)[
            sourceArchive.archiveFile
          ] as Record<string, unknown>
        ).status = "unverified";
      },
      "trivyScans status cannot be pass when artifact scans are not all pass",
      "issue",
    ],
    [
      "workflow with newline control character rejected",
      (d: Record<string, unknown>) => {
        d.workflow = "release\ninjected";
      },
      "provenance workflow, runId, and runAttempt",
      "issue",
    ],
    [
      "signing missing status rejected",
      (d: Record<string, unknown>) => {
        (d.signing as Record<string, unknown>).status = "";
      },
      "signing.status must be a non-empty string",
      "issue",
    ],
    [
      "empty string in failures array rejected",
      (d: Record<string, unknown>) => {
        d.failures = [""];
      },
      "provenance failures must contain non-empty strings",
      "issue",
    ],
    [
      "empty string in unknowns array rejected",
      (d: Record<string, unknown>) => {
        d.unknowns = [""];
      },
      "provenance unknowns must contain non-empty strings",
      "issue",
    ],
    [
      "whitespace-only string in failures array rejected",
      (d: Record<string, unknown>) => {
        d.failures = ["   "];
      },
      "provenance failures must contain non-empty strings",
      "issue",
    ],
    [
      "non-string element in failures array rejected",
      (d: Record<string, unknown>) => {
        d.failures = [123];
      },
      "provenance failures must contain non-empty strings",
      "issue",
    ],
    [
      "synchronized missing schema digest rejected on source and platforms",
      (d: Record<string, unknown>) => {
        const bad = { ...sourceArchive.schemaDigests };
        delete bad["schema/vault.v1.json"];
        (d.sourceArchive as Record<string, unknown>).schemaDigests = bad;
        for (const p of d.platformArtifacts as Record<string, unknown>[]) p.embeddedSchemaDigests = { ...bad };
      },
      "missing required schema digest: schema/vault.v1.json",
      "issue",
    ],
    [
      "synchronized unexpected schema path rejected",
      (d: Record<string, unknown>) => {
        const bad = { ...sourceArchive.schemaDigests, "schema/evil.v1.json": "a".repeat(64) };
        (d.sourceArchive as Record<string, unknown>).schemaDigests = bad;
        for (const p of d.platformArtifacts as Record<string, unknown>[]) p.embeddedSchemaDigests = { ...bad };
      },
      "unexpected schema path: schema/evil.v1.json",
      "issue",
    ],
    [
      "synchronized non-hex schema digest rejected",
      (d: Record<string, unknown>) => {
        const bad = { ...sourceArchive.schemaDigests, "schema/config.v1.json": "not-a-sha" };
        (d.sourceArchive as Record<string, unknown>).schemaDigests = bad;
        for (const p of d.platformArtifacts as Record<string, unknown>[]) p.embeddedSchemaDigests = { ...bad };
      },
      "invalid sha256 digest for schema/config.v1.json",
      "issue",
    ],
    [
      "synchronized empty overlayHashes rejected",
      (d: Record<string, unknown>) => {
        (d.sourceArchive as Record<string, unknown>).overlayHashes = {};
        for (const p of d.platformArtifacts as Record<string, unknown>[]) p.onDiskOverlayHashes = {};
      },
      "overlayHashes must be a non-empty hash map",
      "issue",
    ],
    [
      "synchronized non-skills overlay path rejected",
      (d: Record<string, unknown>) => {
        const bad = { "README.md": `sha256-${"a".repeat(64)}` };
        (d.sourceArchive as Record<string, unknown>).overlayHashes = bad;
        for (const p of d.platformArtifacts as Record<string, unknown>[]) p.onDiskOverlayHashes = { ...bad };
      },
      "unsafe or unapproved overlay path: README.md",
      "issue",
    ],
    [
      "synchronized unapproved skill overlay path rejected",
      (d: Record<string, unknown>) => {
        const bad = { "skills/evil/SKILL.md": `sha256-${"a".repeat(64)}` };
        (d.sourceArchive as Record<string, unknown>).overlayHashes = bad;
        for (const p of d.platformArtifacts as Record<string, unknown>[]) p.onDiskOverlayHashes = { ...bad };
      },
      "unsafe or unapproved overlay path: skills/evil/SKILL.md",
      "issue",
    ],
    [
      "synchronized bad overlay digest rejected",
      (d: Record<string, unknown>) => {
        const bad = { "skills/ship/SKILL.md": "bad-digest" };
        (d.sourceArchive as Record<string, unknown>).overlayHashes = bad;
        for (const p of d.platformArtifacts as Record<string, unknown>[]) p.onDiskOverlayHashes = { ...bad };
      },
      "invalid sha256 digest for skills/ship/SKILL.md",
      "issue",
    ],
    [
      "synchronized overlayHashes without SKILL.md rejected",
      (d: Record<string, unknown>) => {
        const bad = { "skills/ship/notes.md": `sha256-${"a".repeat(64)}` };
        (d.sourceArchive as Record<string, unknown>).overlayHashes = bad;
        for (const p of d.platformArtifacts as Record<string, unknown>[]) p.onDiskOverlayHashes = { ...bad };
      },
      "must include at least one canonical overlay SKILL.md",
      "issue",
    ],
    [
      "non-object check entry rejected",
      (d: Record<string, unknown>) => {
        ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>).checks = ["bad"];
      },
      "sourceArchive.conformance.checks entries must be objects",
      "issue",
    ],
    [
      "check entry with empty id rejected",
      (d: Record<string, unknown>) => {
        ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>).checks = [
          { id: "", status: "pass", detail: "ok" },
        ];
      },
      "sourceArchive.conformance.checks[] id must be a non-empty string",
      "issue",
    ],
    [
      "check entry with unknown key rejected",
      (d: Record<string, unknown>) => {
        const checks = ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>)
          .checks as Record<string, unknown>[];
        (checks[0] as Record<string, unknown>).extra = 1;
      },
      "sourceArchive.conformance.checks[] contains unknown key: extra",
      "issue",
    ],
    [
      "check entry with invalid status rejected",
      (d: Record<string, unknown>) => {
        const checks = ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>)
          .checks as Record<string, unknown>[];
        (checks[0] as Record<string, unknown>).status = "bogus";
      },
      "sourceArchive.conformance.checks[] has invalid status: bogus",
      "issue",
    ],
    [
      "check entry with non-string detail rejected",
      (d: Record<string, unknown>) => {
        const checks = ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>)
          .checks as Record<string, unknown>[];
        (checks[0] as Record<string, unknown>).detail = 42;
      },
      "sourceArchive.conformance.checks[] detail must be a string",
      "issue",
    ],
    [
      "sourceArchive.conformance unknown key rejected",
      (d: Record<string, unknown>) => {
        ((d.sourceArchive as Record<string, unknown>).conformance as Record<string, unknown>).extra = true;
      },
      "sourceArchive.conformance contains unknown key: extra",
      "issue",
    ],
    [
      "unsafe source and platform archive filenames rejected even when version is invalid",
      (d: Record<string, unknown>) => {
        d.version = "bad";
        (d.sourceArchive as Record<string, unknown>).archiveFile = "../evil.tar.gz";
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).archiveFile =
          "../evil-plat.tar.gz";
      },
      "darwin-arm64: archiveFile mismatch",
      "issue",
    ],
    [
      "sourceMeasurement empty note rejected",
      (d: Record<string, unknown>) => {
        (d.sourceMeasurement as Record<string, unknown>).note = "  ";
      },
      "sourceMeasurement.note must be a non-empty string",
      "issue",
    ],
    [
      "sourceMeasurement invalid measuredCommitSha matching invalid commitSha rejected",
      (d: Record<string, unknown>) => {
        d.commitSha = "not-a-sha";
        (d.sourceMeasurement as Record<string, unknown>).measuredCommitSha = "not-a-sha";
      },
      "sourceMeasurement.measuredCommitSha disagrees with provenance commitSha",
      "issue",
    ],
    [
      "sourceMeasurement non-string measuredCommitSha rejected",
      (d: Record<string, unknown>) => {
        const fakeSha = { toString: () => COMMIT_SHA };
        d.commitSha = fakeSha;
        (d.sourceMeasurement as Record<string, unknown>).measuredCommitSha = fakeSha;
      },
      "sourceMeasurement.measuredCommitSha disagrees with provenance commitSha",
      "issue",
    ],
    [
      "sourceMeasurement coverage unknown key rejected",
      (d: Record<string, unknown>) => {
        ((d.sourceMeasurement as Record<string, unknown>).coverage as Record<string, unknown>).extra = 100;
      },
      "sourceMeasurement.coverage contains unknown key: extra",
      "issue",
    ],
    [
      "sourceMeasurement mutation unknown key rejected",
      (d: Record<string, unknown>) => {
        ((d.sourceMeasurement as Record<string, unknown>).mutation as Record<string, unknown>).extra = 0;
      },
      "sourceMeasurement.mutation contains unknown key: extra",
      "issue",
    ],
    [
      "sourceMeasurement mutation score=0 rejected",
      (d: Record<string, unknown>) => {
        ((d.sourceMeasurement as Record<string, unknown>).mutation as Record<string, unknown>).score = 0;
      },
      "sourceMeasurement.mutation",
      "issue",
    ],
    [
      "sourceMeasurement mutation non-number score rejected",
      (d: Record<string, unknown>) => {
        ((d.sourceMeasurement as Record<string, unknown>).mutation as Record<string, unknown>).score = "100";
      },
      "sourceMeasurement.mutation",
      "issue",
    ],
    [
      "trivyScans empty artifacts with no expected archives rejected",
      (d: Record<string, unknown>) => {
        d.sourceArchive = null;
        d.platformArtifacts = [];
        (d.trivyScans as Record<string, unknown>).artifacts = {};
      },
      "trivyScans.artifacts must cover release archives",
      "issue",
    ],
    [
      "trivyScans pass with missing platform fails ok",
      (d: Record<string, unknown>) => {
        const plats = d.platformArtifacts as Record<string, unknown>[];
        const removed = plats.pop() as Record<string, unknown>;
        delete ((d.trivyScans as Record<string, unknown>).artifacts as Record<string, unknown>)[
          removed.archiveFile as string
        ];
      },
      "trivyScans status cannot be pass when artifact scans are not all pass",
      "issue",
    ],
    [
      "trivyScans artifact unknown key rejected",
      (d: Record<string, unknown>) => {
        (
          ((d.trivyScans as Record<string, unknown>).artifacts as Record<string, Record<string, unknown>>)[
            sourceArchive.archiveFile
          ] as Record<string, unknown>
        ).extra = 1;
      },
      "contains unknown key: extra",
      "issue",
    ],
    [
      "nativeConformance non-boolean nativeHostVerified rejected",
      (d: Record<string, unknown>) => {
        (
          ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>)
            .nativeConformance as Record<string, unknown>
        ).nativeHostVerified = "yes";
      },
      "darwin-arm64: nativeConformance.nativeHostVerified must be boolean",
      "issue",
    ],
    [
      "nativeConformance status missing records blocking unknown without issue",
      (d: Record<string, unknown>) => {
        (
          ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>)
            .nativeConformance as Record<string, unknown>
        ).status = "missing";
      },
      "darwin-arm64: native conformance not verified as pass",
      "unknown",
    ],
    [
      "nativeConformance status unverified records blocking unknown without issue",
      (d: Record<string, unknown>) => {
        (
          ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>)
            .nativeConformance as Record<string, unknown>
        ).status = "unverified";
      },
      "darwin-arm64: native conformance not verified as pass",
      "unknown",
    ],
    [
      "non-string sourceTreeSha256 rejected",
      (d: Record<string, unknown>) => {
        d.sourceTreeSha256 = { toString: () => "a".repeat(64) };
      },
      "provenance sourceTreeSha256 is invalid",
      "issue",
    ],
    [
      "signing empty note rejected",
      (d: Record<string, unknown>) => {
        (d.signing as Record<string, unknown>).note = "";
      },
      "signing.note must be a non-empty string",
      "issue",
    ],
    [
      "byteReproducibility empty note rejected",
      (d: Record<string, unknown>) => {
        (d.byteReproducibility as Record<string, unknown>).note = "";
      },
      "byteReproducibility.note must be a non-empty string",
      "issue",
    ],
  ];

  for (const [label, mutate, expectedMsg, kind] of tamperCases) {
    const doc = structuredClone(clean) as unknown as Record<string, unknown>;
    mutate(doc);
    const res = validateReleaseProvenance(doc, policy);
    expect(res.releaseReady, label).toBe(false);
    if (kind === "issue") {
      expect(res.ok, label).toBe(false);
      expect(
        res.issues.some((i: string) => i.includes(expectedMsg)),
        `${label}: ${res.issues.join("; ")}`,
      ).toBe(true);
    } else {
      expect(
        res.blockingUnknowns.some((u: string) => u.includes(expectedMsg)),
        `${label}: ${res.blockingUnknowns.join("; ")}`,
      ).toBe(true);
    }
  }
});

test("validateReleaseProvenance treats missing source conformance with empty checks as blockingUnknowns only while keeping ok true", () => {
  const { policy, clean } = getSharedFixture();
  const missingSourceConfDoc = structuredClone(clean) as unknown as Record<string, unknown>;
  (missingSourceConfDoc.sourceArchive as Record<string, unknown>).conformance = {
    status: "missing",
    checks: [],
    failures: [],
    unknowns: ["missing"],
  };
  const missingSourceConfVal = validateReleaseProvenance(missingSourceConfDoc, policy);
  expect(missingSourceConfVal.ok).toBe(true);
  expect(missingSourceConfVal.releaseReady).toBe(false);
  expect(missingSourceConfVal.blockingUnknowns).toContain("sourceArchive.conformance status is missing");
});

test("validateReleaseProvenance treats missing or unverified nativeConformance as blockingUnknowns only while keeping ok true", () => {
  const { policy, clean } = getSharedFixture();
  for (const status of ["missing", "unverified"] as const) {
    const doc = structuredClone(clean) as unknown as Record<string, unknown>;
    (
      ((doc.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).nativeConformance as Record<
        string,
        unknown
      >
    ).status = status;
    const res = validateReleaseProvenance(doc, policy);
    expect(res.ok, status).toBe(true);
    expect(res.releaseReady, status).toBe(false);
    expect(res.blockingUnknowns).toContain("darwin-arm64: native conformance not verified as pass");
  }
});

test("validateReleaseProvenance reports sourceArchive.archiveFile invalid even when provenance version is also invalid", () => {
  const { policy, clean } = getSharedFixture();
  const badVerSrc = structuredClone(clean) as unknown as Record<string, unknown>;
  badVerSrc.version = "bad";
  (badVerSrc.sourceArchive as Record<string, unknown>).archiveFile = "../evil.tar.gz";
  const badVerSrcVal = validateReleaseProvenance(badVerSrc, policy);
  expect(badVerSrcVal.issues.some((i: string) => i.includes("sourceArchive.archiveFile is invalid"))).toBe(true);
});

test("validateReleaseProvenance does not enqueue bogus expectedArchives Trivy entries when archiveFile or archiveSha256 is invalid", () => {
  const { policy, clean } = getSharedFixture();
  for (const [label, mutate] of [
    [
      "source empty archiveFile",
      (d: Record<string, unknown>) => {
        (d.sourceArchive as Record<string, unknown>).archiveFile = "";
      },
    ],
    [
      "source empty archiveSha256",
      (d: Record<string, unknown>) => {
        (d.sourceArchive as Record<string, unknown>).archiveSha256 = "";
      },
    ],
    [
      "source bad archiveSha256",
      (d: Record<string, unknown>) => {
        (d.sourceArchive as Record<string, unknown>).archiveSha256 = "not-hex";
      },
    ],
    [
      "platform empty archiveFile",
      (d: Record<string, unknown>) => {
        ((d.platformArtifacts as Record<string, unknown>[])[0] as Record<string, unknown>).archiveFile = "";
      },
    ],
  ] as const) {
    const doc = structuredClone(clean) as unknown as Record<string, unknown>;
    mutate(doc);
    const res = validateReleaseProvenance(doc, policy);
    expect(res.ok, label).toBe(false);
    expect(
      res.issues.some((i: string) => i.includes("missing scan entry") || i.includes("digest mismatch")),
      `${label}: ${res.issues.join("; ")}`,
    ).toBe(false);
  }
});
