import { compareText } from "../affected/forceFull.ts";
import { parseStrictUtcTimestamp } from "../affected/safetyLedger.ts";
import { isHexSha, isSha256Digest, normalizeSha256Digest } from "../cache/key.ts";
import { nonEmptyText } from "../core/json.ts";
import { isHostedRunnerName, sameLabelSet } from "../runnerRouting.ts";
import type {
  AuditExecutionEvidence,
  AuditLegAttempt,
  AuditLegEvaluation,
  AuditRuntimeEvidence,
  ExpectedAuditExecutionProfile,
  ExpectedAuditRuntimePolicy,
  FailedSelfHostedAttempt,
  NativePlatform,
  UnavailableSelfHostedAttempt,
} from "./types.ts";

const HOSTED_LABEL_PATTERN = /^(?:ubuntu|macos|windows)-/iu;

export function validateAuditRuntimeEvidence(
  evidence: AuditRuntimeEvidence | undefined,
  expected: ExpectedAuditRuntimePolicy,
): string[] {
  if (!evidence) return ["missing actual deno runtime evidence"];
  const reasons: string[] = [];
  if (evidence.historicalNodeEvidence === true) {
    reasons.push("historical Node evidence cannot establish a deno pass or zero incidents");
  }
  if (evidence.verifiedBy !== undefined && evidence.verifiedBy !== "actual-runtime-identity") {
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

  const actualNodeDigest = normalizeSha256Digest(evidence.nodeToolHostDigest);
  if (evidence.nodeToolHostDigest !== undefined && !actualNodeDigest) {
    reasons.push("Node tool host digest is invalid");
  }
  const checkNodeHost =
    expected.requireRealNodeToolHost === true ||
    evidence.nodeToolHostVersion !== undefined ||
    evidence.nodeToolHostDigest !== undefined;
  if (evidence.realNodeHostVerified === false || (checkNodeHost && evidence.realNodeHostVerified !== true)) {
    reasons.push("Node tool host failed real-Node verification");
  }
  if (expected.requireRealNodeToolHost === true) {
    if (!nonEmptyText(evidence.nodeToolHostVersion)) {
      reasons.push("Node tool host version is required");
    }
    if (!actualNodeDigest) {
      reasons.push("Node tool host digest is required");
    }
  }
  if (expected.nodeToolHostVersion !== undefined && evidence.nodeToolHostVersion !== expected.nodeToolHostVersion) {
    reasons.push("Node tool host version mismatches expected policy");
  }
  if (expected.nodeToolHostDigest !== undefined) {
    const expectedNodeDigest = normalizeSha256Digest(expected.nodeToolHostDigest);
    if (!expectedNodeDigest || actualNodeDigest !== expectedNodeDigest) {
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
    const gotImage = normalizeSha256Digest(evidence.imageDigest);
    const wantImage = normalizeSha256Digest(profile.imageDigest);
    if (
      !gotImage ||
      gotImage !== wantImage ||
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

type TrackedLegAttempt = {
  platform: NativePlatform;
  leg: string;
  runId: string;
  attempt: number;
  occurredMs: number;
  verifiedPass: boolean;
};

function isNewerLegAttempt(candidate: TrackedLegAttempt, current: TrackedLegAttempt): boolean {
  if (candidate.runId === current.runId) {
    if (candidate.attempt > current.attempt) return true;
    if (candidate.attempt < current.attempt) return false;
  }
  if (candidate.occurredMs > current.occurredMs) return true;
  if (candidate.occurredMs < current.occurredMs) return false;
  return !candidate.verifiedPass;
}

function toRecordedAttempt<S extends string>(attempt: AuditLegAttempt, status: S) {
  return {
    runId: attempt.runId,
    attempt: attempt.attempt,
    leg: attempt.leg,
    platform: attempt.platform,
    ...(attempt.executionEvidence?.profileId ? { profileId: attempt.executionEvidence.profileId } : {}),
    status,
    occurredAt: attempt.occurredAt,
    receiptSha: attempt.receiptSha,
    reason: nonEmptyText(attempt.reason) ?? `existing self-hosted attempt ${status}`,
  };
}

export function evaluateAuditLegs(params: {
  attempts: readonly AuditLegAttempt[];
  requiredPlatforms: readonly NativePlatform[];
  expectedProfiles: readonly ExpectedAuditExecutionProfile[];
  expectedRuntime: ExpectedAuditRuntimePolicy;
  expectedTools: Record<string, string>;
  expectedRunId?: string;
}): AuditLegEvaluation {
  const unavailableAttempts: UnavailableSelfHostedAttempt[] = [];
  const failedAttempts: FailedSelfHostedAttempt[] = [];
  const untrustedReasons: string[] = [];
  const latestByLeg = new Map<string, TrackedLegAttempt>();

  if (params.requiredPlatforms.length === 0) {
    untrustedReasons.push("requiredPlatforms must include at least one native platform");
  }

  for (const attempt of params.attempts) {
    const runId = nonEmptyText(attempt.runId);
    const attemptValid = Number.isSafeInteger(attempt.attempt) && attempt.attempt >= 1;
    const receiptValid = isHexSha(attempt.receiptSha);
    const occurredMs = parseStrictUtcTimestamp(attempt.occurredAt);
    const metaValid = Boolean(runId && attemptValid && receiptValid && occurredMs !== undefined);
    if (!metaValid) {
      untrustedReasons.push(
        `leg ${attempt.leg} (attempt ${attempt.attempt}): invalid runId, attempt number, occurredAt, or receiptSha`,
      );
    }

    const legKey = `${attempt.platform}\0${attempt.leg}`;
    let verifiedPass = false;

    if (attempt.status !== "pass" && attempt.status !== "fail") {
      unavailableAttempts.push(toRecordedAttempt(attempt, attempt.status));
    } else {
      if (attempt.status === "fail") {
        failedAttempts.push(toRecordedAttempt(attempt, "fail"));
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
      } else if (attempt.status === "pass" && metaValid) {
        if (params.expectedRunId !== undefined && runId !== params.expectedRunId) {
          untrustedReasons.push(
            `leg ${attempt.leg} (attempt ${attempt.attempt}): runId ${runId} mismatches expected ${params.expectedRunId}`,
          );
        } else {
          verifiedPass = true;
        }
      }
    }

    const tracked: TrackedLegAttempt = {
      platform: attempt.platform,
      leg: attempt.leg,
      runId: runId ?? "",
      attempt: attempt.attempt,
      occurredMs: occurredMs ?? Number.POSITIVE_INFINITY,
      verifiedPass,
    };
    const prev = latestByLeg.get(legKey);
    if (!prev || isNewerLegAttempt(tracked, prev)) {
      latestByLeg.set(legKey, tracked);
    }
  }

  const latestEntries = [...latestByLeg.values()];
  const passingRunIds = new Set(latestEntries.filter((e) => e.verifiedPass).map((e) => e.runId));
  if (passingRunIds.size > 1) {
    untrustedReasons.push("passing legs span inconsistent audit runIds");
  }

  const passingSet = new Set<NativePlatform>();
  if (passingRunIds.size <= 1) {
    const byPlatform = new Map<NativePlatform, TrackedLegAttempt[]>();
    for (const entry of latestEntries) {
      const list = byPlatform.get(entry.platform) ?? [];
      list.push(entry);
      byPlatform.set(entry.platform, list);
    }
    for (const [platform, entries] of byPlatform) {
      if (entries.every((e) => e.verifiedPass)) {
        passingSet.add(platform);
      }
    }
  }

  for (const platform of params.requiredPlatforms) {
    if (!passingSet.has(platform)) {
      untrustedReasons.push(`missing verified passing leg for required native platform ${platform}`);
    }
  }

  return {
    trusted: untrustedReasons.length === 0,
    verifiedPassingPlatforms: [...passingSet].sort(compareText),
    unavailableAttempts,
    failedAttempts,
    untrustedReasons,
  };
}
