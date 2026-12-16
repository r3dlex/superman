import { parseStrictUtcTimestamp } from "../affected/safetyLedger.ts";
import { isSha256Digest } from "../cache/key.ts";
import { nonEmptyText } from "../json.ts";
import type {
  AuditExecutionEvidence,
  AuditLegAttempt,
  AuditLegEvaluation,
  AuditRuntimeEvidence,
  ExpectedAuditExecutionProfile,
  ExpectedAuditRuntimePolicy,
  NativePlatform,
  UnavailableSelfHostedAttempt,
} from "./types.ts";

const HOSTED_RUNNER_PREFIXES = ["github actions", "hosted agent"] as const;
const HOSTED_LABEL_PATTERN = /^(?:ubuntu|macos|windows)-/iu;

function isHostedRunnerName(name: string): boolean {
  const lower = name.toLowerCase();
  return HOSTED_RUNNER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function sameLabelSet(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === rightSet.size && [...leftSet].every((label) => rightSet.has(label));
}

export function validateAuditRuntimeEvidence(
  evidence: AuditRuntimeEvidence | undefined,
  expected: ExpectedAuditRuntimePolicy,
): string[] {
  if (!evidence) return ["missing actual deno runtime evidence"];
  const reasons: string[] = [];
  if (evidence.historicalNodeEvidence === true) {
    reasons.push("historical Node evidence cannot establish a deno pass or zero incidents");
  }
  if (evidence.verifiedBy === "process.versions.node" || evidence.verifiedBy === "node-compat-label") {
    reasons.push("compatibility version label cannot establish actual deno runtime identity");
  }
  if (evidence.engine !== "deno") {
    reasons.push(`runtime engine ${evidence.engine} cannot establish a deno pass or zero incidents`);
  }
  if (evidence.channel !== expected.channel) {
    reasons.push(`runtime channel ${evidence.channel} mismatches expected ${expected.channel}`);
  }
  if (evidence.version !== expected.version) {
    reasons.push(`runtime version ${evidence.version} mismatches expected ${expected.version}`);
  }
  if (evidence.launchForm !== expected.launchForm) {
    reasons.push(`runtime launchForm ${evidence.launchForm} mismatches expected ${expected.launchForm}`);
  }
  if (evidence.allowAll === true) reasons.push("runtime evidence cannot hold blanket allowAll permission");
  if (evidence.promptEnabled === true) reasons.push("runtime evidence cannot allow interactive permission prompts");

  const digestChecks: readonly [string, string, string][] = [
    ["hostExecutableDigest", evidence.hostExecutableDigest, expected.hostExecutableDigest],
    ["effectiveConfigDigest", evidence.effectiveConfigDigest, expected.effectiveConfigDigest],
    ["capabilityPolicyDigest", evidence.capabilityPolicyDigest, expected.capabilityPolicyDigest],
    ["declarationsDigest", evidence.declarationsDigest, expected.declarationsDigest],
    ["toolsDigest", evidence.toolsDigest, expected.toolsDigest],
  ];
  for (const [name, actual, want] of digestChecks) {
    if (!isSha256Digest(actual) || actual !== want) {
      reasons.push(`runtime ${name} is missing or mismatches expected identity`);
    }
  }

  const checkNodeHost =
    expected.requireRealNodeToolHost === true ||
    evidence.nodeToolHostVersion !== undefined ||
    evidence.nodeToolHostDigest !== undefined;
  if (checkNodeHost) {
    if (evidence.realNodeHostVerified !== true) {
      reasons.push("Node tool host failed real-Node verification");
    }
    if (expected.nodeToolHostVersion !== undefined && evidence.nodeToolHostVersion !== expected.nodeToolHostVersion) {
      reasons.push("Node tool host version mismatches expected policy");
    }
    if (
      expected.nodeToolHostDigest !== undefined &&
      (!isSha256Digest(evidence.nodeToolHostDigest) || evidence.nodeToolHostDigest !== expected.nodeToolHostDigest)
    ) {
      reasons.push("Node tool host digest mismatches expected policy");
    }
  }

  if (expected.launchForm === "compiled") {
    const want = expected.compiledIdentity;
    const got = evidence.compiledIdentity;
    if (
      !want ||
      !got ||
      !isSha256Digest(got.denortDigest) ||
      !isSha256Digest(got.compilerDigest) ||
      !isSha256Digest(got.buildInputsDigest) ||
      !isSha256Digest(got.artifactDigest) ||
      got.denortDigest !== want.denortDigest ||
      got.compilerDigest !== want.compilerDigest ||
      got.buildInputsDigest !== want.buildInputsDigest ||
      got.artifactDigest !== want.artifactDigest
    ) {
      reasons.push("compiled runtime identity is missing or mismatches expected denort/build/artifact digests");
    }
  } else if (evidence.compiledIdentity !== undefined) {
    reasons.push("source launchForm cannot carry compiledIdentity");
  }
  return reasons;
}

function validateEnvironmentMatchesProfile(
  evidence: AuditExecutionEvidence,
  profile: ExpectedAuditExecutionProfile,
  reasons: string[],
): void {
  if (evidence.environmentKind !== profile.environmentKind) {
    reasons.push(`environmentKind ${evidence.environmentKind} mismatches profile ${profile.profileId}`);
    return;
  }
  if (profile.environmentKind === "existing-image") {
    if (
      !isSha256Digest(evidence.imageDigest) ||
      evidence.imageDigest !== profile.imageDigest ||
      !nonEmptyText(evidence.imageProvenance) ||
      evidence.imageProvenance !== profile.imageProvenance
    ) {
      reasons.push(`existing-image digest or provenance mismatches profile ${profile.profileId}`);
    }
    if (evidence.nativeInventory !== undefined) {
      reasons.push(`existing-image profile ${profile.profileId} cannot carry nativeInventory`);
    }
    return;
  }
  if (evidence.imageDigest !== undefined) {
    reasons.push(`existing-native profile ${profile.profileId} cannot invent imageDigest`);
  }
  const got = evidence.nativeInventory;
  const want = profile.nativeInventory;
  if (
    !got ||
    !want ||
    parseStrictUtcTimestamp(got.recordedAt) === undefined ||
    got.recordedAt !== want.recordedAt ||
    got.host !== want.host ||
    got.runnerVersion !== want.runnerVersion
  ) {
    reasons.push(`existing-native inventory mismatches profile ${profile.profileId}`);
  }
}

export function validateAuditExecutionEvidence(
  evidence: AuditExecutionEvidence | undefined,
  expectedProfiles: readonly ExpectedAuditExecutionProfile[],
  expectedTools: Record<string, string>,
  expectedPlatform?: NativePlatform,
): string[] {
  if (!evidence) return ["missing self-hosted execution evidence"];
  const reasons: string[] = [];
  if (evidence.hostedFallback === true) {
    reasons.push("hosted runner fallback is not permitted as audit evidence or recovery");
  }
  if (evidence.requiresNewVmInfrastructure === true) {
    reasons.push("new VM infrastructure is not a permitted execution or recovery route");
  }
  if (evidence.runnerEnvironment !== "self-hosted") {
    reasons.push(`runnerEnvironment ${evidence.runnerEnvironment} must be self-hosted`);
  }
  if (!nonEmptyText(evidence.runnerName) || isHostedRunnerName(evidence.runnerName)) {
    reasons.push(`runner ${evidence.runnerName || "<empty>"} is missing or a hosted runner`);
  }
  for (const label of evidence.runsOn) {
    if (HOSTED_LABEL_PATTERN.test(label)) {
      reasons.push(`hosted label ${label} is forbidden in self-hosted routing`);
    }
  }
  if (expectedPlatform !== undefined && evidence.platform !== expectedPlatform) {
    reasons.push(`observed platform ${evidence.platform} mismatches expected ${expectedPlatform}`);
  }
  const profile = expectedProfiles.find(
    (entry) =>
      entry.profileId === evidence.profileId &&
      entry.profilePolicyHash === evidence.profilePolicyHash &&
      entry.platform === evidence.platform &&
      entry.os === evidence.os &&
      entry.arch === evidence.arch &&
      entry.runnerGroup === evidence.runnerGroup &&
      evidence.runsOn.includes("self-hosted") &&
      sameLabelSet(evidence.runsOn, entry.runsOn),
  );
  if (!profile) {
    reasons.push(`execution profile ${evidence.profileId} is unapproved or mismatched`);
  } else {
    validateEnvironmentMatchesProfile(evidence, profile, reasons);
  }
  if (
    evidence.access.tokenPermission !== "read-only" ||
    evidence.access.persistedCredentials !== false ||
    evidence.access.privilegedSecrets !== false
  ) {
    reasons.push("execution access boundary failed read-only and secret-isolation verification");
  }
  for (const [tool, version] of Object.entries(expectedTools)) {
    if (evidence.tools[tool] !== version) {
      reasons.push(`tool ${tool} version ${String(evidence.tools[tool])} mismatches expected ${version}`);
    }
  }
  return reasons;
}

export function evaluateAuditLegs(params: {
  attempts: readonly AuditLegAttempt[];
  requiredPlatforms: readonly NativePlatform[];
  expectedProfiles: readonly ExpectedAuditExecutionProfile[];
  expectedRuntime: ExpectedAuditRuntimePolicy;
  expectedTools: Record<string, string>;
}): AuditLegEvaluation {
  const unavailableAttempts: UnavailableSelfHostedAttempt[] = [];
  const untrustedReasons: string[] = [];
  const passingSet = new Set<NativePlatform>();

  for (const attempt of params.attempts) {
    if (attempt.status !== "pass" && attempt.status !== "fail") {
      unavailableAttempts.push({
        runId: attempt.runId,
        attempt: attempt.attempt,
        leg: attempt.leg,
        platform: attempt.platform,
        ...(attempt.executionEvidence?.profileId ? { profileId: attempt.executionEvidence.profileId } : {}),
        status: attempt.status,
        occurredAt: attempt.occurredAt,
        receiptSha: attempt.receiptSha,
        reason: nonEmptyText(attempt.reason) ?? `existing self-hosted attempt ${attempt.status}`,
      });
      continue;
    }
    const execErrors = validateAuditExecutionEvidence(
      attempt.executionEvidence,
      params.expectedProfiles,
      params.expectedTools,
      attempt.platform,
    );
    const rtErrors = validateAuditRuntimeEvidence(attempt.runtimeEvidence, params.expectedRuntime);
    if (execErrors.length > 0 || rtErrors.length > 0) {
      for (const err of [...execErrors, ...rtErrors]) {
        untrustedReasons.push(`leg ${attempt.leg} (attempt ${attempt.attempt}): ${err}`);
      }
      continue;
    }
    if (attempt.status === "pass") {
      passingSet.add(attempt.platform);
    }
  }

  for (const platform of params.requiredPlatforms) {
    if (!passingSet.has(platform)) {
      untrustedReasons.push(`missing verified passing leg for required native platform ${platform}`);
    }
  }

  return {
    trusted: untrustedReasons.length === 0,
    verifiedPassingPlatforms: [...passingSet],
    unavailableAttempts,
    untrustedReasons,
  };
}
