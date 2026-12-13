/**
 * §8.1 / §8.2 / M07 CI execution accounting:
 * - Existing self-hosted routing validation (cumulative labels/groups, no hosted fallback)
 * - Required-check matrix accounting (exact identities, H/B/M, no aggregators, prior attempt preservation)
 * - Broad-mutation canonical Linux-x64 delegation and native boundary verification
 * - Locked job-local tool artifact validation (exact lock pin, sha256, runner temp dir, lifecycle suppression)
 */
import { posix } from "node:path";
import { nonEmptyText } from "../json.ts";

type NativePlatformId = "macos-arm64" | "linux-x64" | "linux-arm64";

export type ReviewedSelfHostedProfile = {
  id: string;
  platform: NativePlatformId;
  runnerGroup: string;
  runsOn: readonly string[];
  trustProfile: string;
  available: boolean;
  environmentKind: "existing-image" | "existing-native";
};

type AuthorizedRouteChange = {
  approvedBy: string;
  protectedChangeRef: string;
  targetProfileId: string;
  targetRunnerGroup: string;
  targetRunsOn: readonly string[];
  reclassifiesGateFailure?: boolean;
};

export type RoutingRequest = {
  platform: NativePlatformId;
  runnerGroup: string;
  runsOn: readonly string[];
  trustProfile?: string;
  candidateTrustProfile?: string;
  continueOnError?: boolean;
  requiresNewVmDelivery?: boolean;
  fallbackSemantics?: "cumulative" | "ordered-fallback";
  routeAvailable?: boolean;
  authorizedRouteChange?: AuthorizedRouteChange;
};

export type RoutingVerdict =
  | {
      ok: true;
      status: "dispatch";
      profileId: string;
      runnerGroup: string;
      runsOn: string[];
      trustProfile: string;
      routeChanged: boolean;
    }
  | {
      ok: false;
      status: "queued" | "refused";
      blocked: true;
      reasons: string[];
    };

export type HbmBinding = {
  headSha: string;
  baseSha: string;
  testedMergeSha: string;
};

export type RequiredMatrixCheck = {
  workflow: string;
  job: string;
  app: string;
  platform: NativePlatformId;
  os: "macos" | "linux";
  arch: "arm64" | "x64";
};

type CheckConclusion =
  | "success"
  | "failure"
  | "skipped"
  | "neutral"
  | "cancelled"
  | "queued"
  | "in_progress"
  | "timed_out"
  | "action_required"
  | "stale"
  | null;

export type ObservedCheckLeg = {
  workflow: string;
  job: string;
  app: string;
  platform: NativePlatformId;
  os: "macos" | "linux";
  arch: "arm64" | "x64";
  conclusion: CheckConclusion;
  runId: number;
  attempt: number;
  hbm: HbmBinding;
  aggregator?: boolean;
  carriedOverFromAttempt?: number;
};

type PriorAttemptRecord = {
  runId: number;
  attempt: number;
  hbm: HbmBinding;
  failedLegs: readonly string[];
};

export type CiMatrixAccountingInput = {
  expectedHbm: HbmBinding;
  expectedRunId: number;
  expectedAttempt: number;
  requiredChecks: readonly RequiredMatrixCheck[];
  observedLegs: readonly ObservedCheckLeg[];
  priorAttempts?: readonly PriorAttemptRecord[];
};

export type CiMatrixAccountingResult = {
  ok: boolean;
  reasons: string[];
  satisfiedChecks: string[];
  missingChecks: string[];
  preservedPriorAttempts: PriorAttemptRecord[];
};

type CanonicalBroadMutationRun = {
  platform: string;
  approvedProfileId: string;
  canonicalRunId: number;
  canonicalAttempt: number;
  evaluatedSha: string;
  status: "pass" | "fail" | "incomplete" | "skipped";
};

type DelegatedPlatformEvidence = {
  platform: "macos-arm64" | "linux-arm64";
  delegatedToPlatform: string;
  canonicalRunId: number;
  canonicalAttempt: number;
  evaluatedSha: string;
  nativeBridgePassed: boolean;
  boundaryControlsPassed: boolean;
  boundaryControls: readonly string[];
  reason: string;
};

export type BroadMutationDelegationInput = {
  expectedEvaluatedSha: string;
  approvedCanonicalProfiles: readonly string[];
  canonicalRun?: CanonicalBroadMutationRun;
  delegatedLegs: readonly DelegatedPlatformEvidence[];
  platformClassificationChanged?: boolean;
  delegationProofRefreshed?: boolean;
};

export type BroadMutationDelegationResult = {
  ok: boolean;
  reasons: string[];
  verifiedCanonicalRun?: {
    runId: number;
    attempt: number;
    evaluatedSha: string;
    profileId: string;
  };
  verifiedDelegatedPlatforms: ("macos-arm64" | "linux-arm64")[];
};

export type JobLocalToolArtifact = {
  name: string;
  version: string;
  archiveSha256: string;
  binarySha256?: string;
  destDir: string;
  runnerTempDir: string;
  provisionArgv: readonly string[];
  modifiesHostOrImage?: boolean;
};

export type JobLocalToolValidation = {
  ok: boolean;
  reasons: string[];
};

const HOSTED_LABEL = /^(?:ubuntu|macos|windows)-/iu;
const COMMIT_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const TRAVERSAL_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/u;
const EXPR_PREFIX = `${"$"}{{`;
const RUNNER_TEMP_EXPR = `${EXPR_PREFIX} runner.temp }}`;
const FORBIDDEN_HOST_PREFIXES = [
  "/usr/local",
  "/opt",
  "/usr/bin",
  "/bin",
  "/etc",
  "/usr",
  "/home",
  "/Users",
  "/root",
  "/var",
] as const;
const SAFE_REL_SUBPATH = /^[A-Za-z0-9._/-]+$/u;
const SAFE_BINARY = /^[a-z0-9][a-z0-9._-]*$/u;
const SHELL_BINARIES = new Set(["sh", "bash", "zsh", "dash", "fish", "cmd", "powershell", "pwsh"]);
const FORBIDDEN_PROVISION_FLAGS = new Set([
  "-f",
  "--force",
  "--ignore-scripts=false",
  "--ignore-scripts=0",
  "--no-frozen-lockfile",
  "--frozen-lockfile=false",
  "--ignore-pnpmfile=false",
  "--no-ignore-scripts",
  "--no-ignore-pnpmfile",
  "--config.ignore-scripts=false",
  "--config.ignore-pnpmfile=false",
  "--config.frozen-lockfile=false",
]);
const DELEGATED_PLATFORMS: readonly ("macos-arm64" | "linux-arm64")[] = ["macos-arm64", "linux-arm64"];
export const PLATFORM_SPECS: Record<NativePlatformId, { os: "macos" | "linux"; arch: "arm64" | "x64" }> = {
  "macos-arm64": { os: "macos", arch: "arm64" },
  "linux-x64": { os: "linux", arch: "x64" },
  "linux-arm64": { os: "linux", arch: "arm64" },
};

function singleLineText(value: unknown): value is string {
  return nonEmptyText(value) !== undefined && !/[\r\n]/u.test(value as string);
}

function isPositiveInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

function sameLabelSet(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = new Set(left.map((label) => label.trim()));
  const rightSet = new Set(right.map((label) => label.trim()));
  if (leftSet.size !== rightSet.size || left.length !== leftSet.size) return false;
  return left.every((label) => rightSet.has(label.trim()));
}

function validateRunsOnLabels(runsOn: readonly string[], prefix: string): string[] {
  if (runsOn.length === 0) return [`${prefix}: runsOn must be a non-empty list of labels`];
  const errors: string[] = [];
  const seen = new Set<string>();
  let hasSelfHosted = false;
  for (const label of runsOn) {
    if (!singleLineText(label)) {
      errors.push(`${prefix}: runsOn labels must be non-empty single-line strings`);
      continue;
    }
    const trimmed = label.trim();
    if (seen.has(trimmed)) errors.push(`${prefix}: duplicate runsOn label ${trimmed}`);
    seen.add(trimmed);
    if (trimmed === "self-hosted") hasSelfHosted = true;
    if (HOSTED_LABEL.test(trimmed)) errors.push(`${prefix}: hosted label ${trimmed} is forbidden`);
  }
  if (!hasSelfHosted) errors.push(`${prefix}: runsOn must include self-hosted`);
  return errors;
}

function requestPolicyErrors(request: RoutingRequest): string[] {
  const errors: string[] = [];
  if (request.continueOnError === true) errors.push("routing: continue-on-error failover is forbidden");
  if (request.requiresNewVmDelivery === true) {
    errors.push("routing: new VM or image delivery assumptions are forbidden");
  }
  if (request.fallbackSemantics === "ordered-fallback") {
    errors.push("routing: runsOn labels must be cumulative constraints, not ordered fallback choices");
  }
  if (!singleLineText(request.runnerGroup)) errors.push("routing: runnerGroup is required");
  errors.push(...validateRunsOnLabels(request.runsOn, "routing"));
  return errors;
}

function findMatchingProfile(
  platform: NativePlatformId,
  runnerGroup: string,
  runsOn: readonly string[],
  profiles: readonly ReviewedSelfHostedProfile[],
): ReviewedSelfHostedProfile | undefined {
  return profiles.find(
    (profile) =>
      profile.platform === platform && profile.runnerGroup === runnerGroup && sameLabelSet(profile.runsOn, runsOn),
  );
}

function isExistingEnvironment(kind: string): boolean {
  return kind === "existing-image" || kind === "existing-native";
}

function validateMatchedProfile(matched: ReviewedSelfHostedProfile, request: RoutingRequest): string[] {
  const errors: string[] = [];
  if (!isExistingEnvironment(matched.environmentKind)) {
    errors.push(`routing: profile ${matched.id} is not an existing self-hosted environment`);
  }
  if (request.candidateTrustProfile !== undefined && request.candidateTrustProfile !== matched.trustProfile) {
    errors.push("routing: candidate input cannot alter the reviewed trust profile");
  }
  if (request.trustProfile !== undefined && request.trustProfile !== matched.trustProfile) {
    errors.push(`routing: requested trust profile ${request.trustProfile} does not match ${matched.trustProfile}`);
  }
  return errors;
}

function authorizedChangeInputErrors(change: AuthorizedRouteChange): string[] {
  const errors: string[] = [];
  if (!singleLineText(change.approvedBy)) errors.push("routing: authorizedRouteChange.approvedBy is required");
  if (!singleLineText(change.protectedChangeRef)) {
    errors.push("routing: authorizedRouteChange.protectedChangeRef is required");
  }
  if (change.reclassifiesGateFailure === true) {
    errors.push("routing: authorized route change cannot reclassify a gate failure as capacity trouble");
  }
  errors.push(...validateRunsOnLabels(change.targetRunsOn, "routing: authorizedRouteChange"));
  return errors;
}

function dispatchVerdict(profile: ReviewedSelfHostedProfile, routeChanged: boolean): RoutingVerdict {
  return {
    ok: true,
    status: "dispatch",
    profileId: profile.id,
    runnerGroup: profile.runnerGroup,
    runsOn: [...profile.runsOn],
    trustProfile: profile.trustProfile,
    routeChanged,
  };
}

function refusedVerdict(reasons: string[]): RoutingVerdict {
  return { ok: false, status: "refused", blocked: true, reasons };
}

function resolveAuthorizedRouteChange(
  change: AuthorizedRouteChange,
  matched: ReviewedSelfHostedProfile,
  profiles: readonly ReviewedSelfHostedProfile[],
): RoutingVerdict {
  const inputErrors = authorizedChangeInputErrors(change);
  if (inputErrors.length > 0) return refusedVerdict(inputErrors);
  if (change.targetProfileId === matched.id) {
    return refusedVerdict(["routing: authorized route change must select a different reviewed profile"]);
  }
  const target = findMatchingProfile(matched.platform, change.targetRunnerGroup, change.targetRunsOn, profiles);
  if (!target || target.id !== change.targetProfileId) {
    return refusedVerdict(["routing: authorized route change target is unknown or unreviewed"]);
  }
  if (!isExistingEnvironment(target.environmentKind)) {
    return refusedVerdict([`routing: target profile ${target.id} is not an existing self-hosted environment`]);
  }
  if (target.trustProfile !== matched.trustProfile) {
    return refusedVerdict(["routing: authorized route change cannot alter trust profile"]);
  }
  if (!target.available) {
    return {
      ok: false,
      status: "queued",
      blocked: true,
      reasons: [`routing: authorized alternate route ${target.id} is unavailable; work remains blocked/queued`],
    };
  }
  return dispatchVerdict(target, true);
}

/** Validates §8.1/§8.2 existing self-hosted routing and authorized route changes. */
export function validateSelfHostedRouting(
  request: RoutingRequest,
  reviewedProfiles: readonly ReviewedSelfHostedProfile[],
): RoutingVerdict {
  const policyErrors = requestPolicyErrors(request);
  if (policyErrors.length > 0) return refusedVerdict(policyErrors);

  const matched = findMatchingProfile(request.platform, request.runnerGroup, request.runsOn, reviewedProfiles);
  if (!matched) return refusedVerdict(["routing: unknown or unreviewed self-hosted route"]);

  const profileErrors = validateMatchedProfile(matched, request);
  if (profileErrors.length > 0) return refusedVerdict(profileErrors);

  if (matched.available && request.routeAvailable !== false) {
    return dispatchVerdict(matched, false);
  }
  if (!request.authorizedRouteChange) {
    return {
      ok: false,
      status: "queued",
      blocked: true,
      reasons: [`routing: route ${matched.id} is unavailable; work remains blocked/queued`],
    };
  }
  return resolveAuthorizedRouteChange(request.authorizedRouteChange, matched, reviewedProfiles);
}

function validateHbm(hbm: HbmBinding, prefix: string): string[] {
  const errors: string[] = [];
  if (!COMMIT_SHA.test(hbm.headSha)) errors.push(`${prefix}: invalid headSha`);
  if (!COMMIT_SHA.test(hbm.baseSha)) errors.push(`${prefix}: invalid baseSha`);
  if (!COMMIT_SHA.test(hbm.testedMergeSha)) errors.push(`${prefix}: invalid testedMergeSha`);
  return errors;
}

function validateMatrixHeader(input: CiMatrixAccountingInput): string[] {
  const errors = validateHbm(input.expectedHbm, "matrix: expected");
  if (!isPositiveInt(input.expectedRunId)) errors.push("matrix: expectedRunId must be a positive integer");
  if (!isPositiveInt(input.expectedAttempt)) errors.push("matrix: expectedAttempt must be a positive integer");
  if (input.requiredChecks.length === 0) errors.push("matrix: requiredChecks must be non-empty");
  for (const req of input.requiredChecks) {
    const spec = PLATFORM_SPECS[req.platform];
    if (req.os !== spec.os || req.arch !== spec.arch) {
      errors.push(`matrix: required check ${req.job} os/arch ${req.os}/${req.arch} does not match ${req.platform}`);
    }
  }
  return errors;
}

function priorAttemptErrors(prior: PriorAttemptRecord, input: CiMatrixAccountingInput): string[] {
  const errors: string[] = [];
  if (!isPositiveInt(prior.runId)) errors.push("matrix: prior attempt runId must be a positive integer");
  if (!isPositiveInt(prior.attempt)) errors.push("matrix: prior attempt number must be a positive integer");
  errors.push(...validateHbm(prior.hbm, "matrix: prior attempt"));
  if (prior.failedLegs.length === 0) errors.push("matrix: prior attempt must record failedLegs");
  if (prior.runId === input.expectedRunId && prior.attempt >= input.expectedAttempt) {
    errors.push("matrix: prior attempt must precede expectedAttempt");
  }
  return errors;
}

function validatePriorAttempts(input: CiMatrixAccountingInput): {
  errors: string[];
  preserved: PriorAttemptRecord[];
  carryoverFailedLegs: Map<number, Set<string>>;
} {
  const errors: string[] = [];
  const preserved: PriorAttemptRecord[] = [];
  const carryoverFailedLegs = new Map<number, Set<string>>();
  for (const prior of input.priorAttempts ?? []) {
    const itemErrors = priorAttemptErrors(prior, input);
    if (itemErrors.length > 0) {
      errors.push(...itemErrors);
      continue;
    }
    preserved.push({ ...prior, hbm: { ...prior.hbm }, failedLegs: [...prior.failedLegs] });
    if (prior.runId === input.expectedRunId) {
      const failed = carryoverFailedLegs.get(prior.attempt) ?? new Set<string>();
      for (const legJob of prior.failedLegs) failed.add(legJob);
      carryoverFailedLegs.set(prior.attempt, failed);
    }
  }
  if (input.expectedAttempt > 1 && carryoverFailedLegs.size === 0) {
    errors.push(`matrix: rerun attempt ${input.expectedAttempt} must preserve prior failed attempt evidence`);
  }
  return { errors, preserved, carryoverFailedLegs };
}

function evaluateLegHbmAndAttempt(
  leg: ObservedCheckLeg,
  job: string,
  input: CiMatrixAccountingInput,
  carryoverFailedLegs: ReadonlyMap<number, ReadonlySet<string>>,
): string[] {
  const errors: string[] = [];
  if (leg.hbm.headSha !== input.expectedHbm.headSha) {
    errors.push(`matrix: required check ${job} headSha does not match expected H/B/M`);
  }
  if (leg.hbm.baseSha !== input.expectedHbm.baseSha) {
    errors.push(`matrix: required check ${job} baseSha does not match expected H/B/M`);
  }
  if (leg.hbm.testedMergeSha !== input.expectedHbm.testedMergeSha) {
    errors.push(`matrix: required check ${job} testedMergeSha does not match expected H/B/M`);
  }
  if (leg.runId !== input.expectedRunId) {
    errors.push(`matrix: required check ${job} runId ${leg.runId} does not match ${input.expectedRunId}`);
  }
  if (leg.attempt !== input.expectedAttempt) {
    const failedInPrior = carryoverFailedLegs.get(leg.attempt);
    const validCarryover =
      leg.carriedOverFromAttempt === leg.attempt && failedInPrior !== undefined && !failedInPrior.has(leg.job);
    if (!validCarryover) {
      errors.push(
        `matrix: required check ${job} attempt ${leg.attempt} cannot be spliced into ${input.expectedAttempt}`,
      );
    }
  }
  return errors;
}

function evaluateLegIdentity(
  leg: ObservedCheckLeg,
  req: RequiredMatrixCheck,
  input: CiMatrixAccountingInput,
  carryoverFailedLegs: ReadonlyMap<number, ReadonlySet<string>>,
): string[] {
  const errors: string[] = [];
  if (leg.conclusion !== "success") {
    errors.push(`matrix: required check ${req.job} has conclusion ${String(leg.conclusion)}, expected success`);
  }
  if (leg.workflow !== req.workflow) {
    errors.push(`matrix: required check ${req.job} workflow ${leg.workflow} does not match ${req.workflow}`);
  }
  if (leg.app !== req.app) {
    errors.push(`matrix: required check ${req.job} app ${leg.app} does not match ${req.app}`);
  }
  if (leg.platform !== req.platform) {
    errors.push(`matrix: required check ${req.job} platform ${leg.platform} does not match ${req.platform}`);
  }
  if (leg.os !== req.os) {
    errors.push(`matrix: required check ${req.job} os ${leg.os} does not match ${req.os}`);
  }
  if (leg.arch !== req.arch) {
    errors.push(`matrix: required check ${req.job} arch ${leg.arch} does not match ${req.arch}`);
  }
  errors.push(...evaluateLegHbmAndAttempt(leg, req.job, input, carryoverFailedLegs));
  return errors;
}

type MatrixEvalState = {
  realLegs: readonly ObservedCheckLeg[];
  aggregators: readonly ObservedCheckLeg[];
  carryoverFailedLegs: ReadonlyMap<number, ReadonlySet<string>>;
  reasons: string[];
  satisfiedChecks: string[];
  missingChecks: string[];
  flaggedAggregators: Set<string>;
};

function evaluateRequiredCheck(req: RequiredMatrixCheck, state: MatrixEvalState, input: CiMatrixAccountingInput): void {
  const matches = state.realLegs.filter((leg) => leg.job === req.job);
  if (matches.length === 0) {
    state.missingChecks.push(req.job);
    if (state.aggregators.some((agg) => agg.job === req.job)) {
      state.flaggedAggregators.add(req.job);
      state.reasons.push(`matrix: aggregator check ${req.job} cannot substitute for required check`);
    } else {
      state.reasons.push(`matrix: missing required check ${req.job} (${req.platform})`);
    }
    return;
  }
  if (matches.length > 1) {
    state.reasons.push(`matrix: duplicate legs observed for required check ${req.job}`);
    return;
  }
  const legErrors = evaluateLegIdentity(matches[0], req, input, state.carryoverFailedLegs);
  if (legErrors.length === 0) state.satisfiedChecks.push(req.job);
  else state.reasons.push(...legErrors);
}

function flagSuccessAggregators(state: MatrixEvalState): void {
  if (state.reasons.length === 0) return;
  for (const agg of state.aggregators) {
    if (agg.conclusion === "success" && !state.flaggedAggregators.has(agg.job)) {
      state.reasons.push(`matrix: aggregator check ${agg.job} cannot substitute for missing or failed required checks`);
    }
  }
}

/** Verifies §8.2 required-check matrix completeness, H/B/M bindings, and prior attempt preservation. */
export function evaluateCiMatrixAccounting(input: CiMatrixAccountingInput): CiMatrixAccountingResult {
  const prior = validatePriorAttempts(input);
  const state: MatrixEvalState = {
    realLegs: input.observedLegs.filter((leg) => leg.aggregator !== true),
    aggregators: input.observedLegs.filter((leg) => leg.aggregator === true),
    carryoverFailedLegs: prior.carryoverFailedLegs,
    reasons: [...validateMatrixHeader(input), ...prior.errors],
    satisfiedChecks: [],
    missingChecks: [],
    flaggedAggregators: new Set<string>(),
  };

  for (const req of input.requiredChecks) evaluateRequiredCheck(req, state, input);
  flagSuccessAggregators(state);

  return {
    ok: state.reasons.length === 0,
    reasons: state.reasons,
    satisfiedChecks: state.satisfiedChecks,
    missingChecks: state.missingChecks,
    preservedPriorAttempts: prior.preserved,
  };
}

function validateCanonicalRun(
  canonical: CanonicalBroadMutationRun | undefined,
  expectedSha: string,
  approvedProfiles: readonly string[],
): string[] {
  if (!canonical) return ["broad-mutation: missing canonical linux-x64 mutation run"];
  const errors: string[] = [];
  if (canonical.platform !== "linux-x64") {
    errors.push(`broad-mutation: canonical run must execute on linux-x64, got ${canonical.platform}`);
  }
  if (!singleLineText(canonical.approvedProfileId) || !approvedProfiles.includes(canonical.approvedProfileId)) {
    errors.push(`broad-mutation: profile ${canonical.approvedProfileId} is not an approved linux-x64 profile`);
  }
  if (!isPositiveInt(canonical.canonicalRunId)) {
    errors.push("broad-mutation: canonicalRunId must be a positive integer");
  }
  if (!isPositiveInt(canonical.canonicalAttempt)) {
    errors.push("broad-mutation: canonicalAttempt must be a positive integer");
  }
  if (canonical.evaluatedSha !== expectedSha) {
    errors.push("broad-mutation: canonical run evaluatedSha does not match expected SHA");
  }
  if (canonical.status !== "pass") {
    errors.push(`broad-mutation: canonical run status is ${canonical.status}, expected pass`);
  }
  return errors;
}

function validateDelegatedLeg(
  leg: DelegatedPlatformEvidence,
  expectedSha: string,
  canonical: CanonicalBroadMutationRun | undefined,
): string[] {
  const errors: string[] = [];
  if (leg.delegatedToPlatform !== "linux-x64") {
    errors.push(`broad-mutation: ${leg.platform} must delegate to linux-x64`);
  }
  if (!singleLineText(leg.reason)) {
    errors.push(`broad-mutation: ${leg.platform} delegation requires a non-empty reason`);
  }
  if (
    canonical &&
    (leg.canonicalRunId !== canonical.canonicalRunId || leg.canonicalAttempt !== canonical.canonicalAttempt)
  ) {
    errors.push(
      `broad-mutation: ${leg.platform} references run ${leg.canonicalRunId}/${leg.canonicalAttempt}, expected ${canonical.canonicalRunId}/${canonical.canonicalAttempt}`,
    );
  }
  if (leg.evaluatedSha !== expectedSha) {
    errors.push(`broad-mutation: ${leg.platform} evaluatedSha does not match expected SHA`);
  }
  if (!leg.nativeBridgePassed) {
    errors.push(`broad-mutation: ${leg.platform} native bridge check failed or missing`);
  }
  if (
    !leg.boundaryControlsPassed ||
    leg.boundaryControls.length === 0 ||
    !leg.boundaryControls.every((control) => singleLineText(control))
  ) {
    errors.push(`broad-mutation: ${leg.platform} platform boundary controls failed or missing`);
  }
  return errors;
}

function buildVerifiedCanonicalRun(
  canonical: CanonicalBroadMutationRun | undefined,
  expectedSha: string,
  approvedProfiles: readonly string[],
  reasons: string[],
): BroadMutationDelegationResult["verifiedCanonicalRun"] {
  const errors = validateCanonicalRun(canonical, expectedSha, approvedProfiles);
  if (!canonical) {
    reasons.push(...errors);
    return undefined;
  }
  reasons.push(...errors);
  return {
    runId: canonical.canonicalRunId,
    attempt: canonical.canonicalAttempt,
    evaluatedSha: canonical.evaluatedSha,
    profileId: canonical.approvedProfileId,
  };
}

/** Verifies broad-mutation canonical Linux-x64 execution and non-x64 delegation/boundary proof. */
export function verifyBroadMutationDelegation(input: BroadMutationDelegationInput): BroadMutationDelegationResult {
  const reasons: string[] = [];
  if (!COMMIT_SHA.test(input.expectedEvaluatedSha)) {
    reasons.push("broad-mutation: expectedEvaluatedSha must be a valid commit SHA");
  }
  if (input.platformClassificationChanged === true && input.delegationProofRefreshed !== true) {
    reasons.push("broad-mutation: platform classification invalidated without refreshed delegation proof");
  }
  const canonicalSummary = buildVerifiedCanonicalRun(
    input.canonicalRun,
    input.expectedEvaluatedSha,
    input.approvedCanonicalProfiles,
    reasons,
  );

  const seen = new Map<"macos-arm64" | "linux-arm64", DelegatedPlatformEvidence>();
  for (const leg of input.delegatedLegs) {
    if (seen.has(leg.platform)) reasons.push(`broad-mutation: duplicate delegated evidence for ${leg.platform}`);
    else seen.set(leg.platform, leg);
  }

  const verifiedDelegatedPlatforms: ("macos-arm64" | "linux-arm64")[] = [];
  for (const platform of DELEGATED_PLATFORMS) {
    const leg = seen.get(platform);
    if (!leg) {
      reasons.push(`broad-mutation: missing delegation evidence for ${platform}`);
      continue;
    }
    const legErrors = validateDelegatedLeg(leg, input.expectedEvaluatedSha, input.canonicalRun);
    if (legErrors.length === 0) verifiedDelegatedPlatforms.push(platform);
    else reasons.push(...legErrors);
  }

  const ok = reasons.length === 0;
  return {
    ok,
    reasons,
    verifiedCanonicalRun: ok ? canonicalSummary : undefined,
    verifiedDelegatedPlatforms,
  };
}

function isSafePathToken(value: string): boolean {
  return singleLineText(value) && !value.includes("\0") && !value.includes("\\") && !TRAVERSAL_SEGMENT.test(value);
}

function isForbiddenHostPath(pathValue: string): boolean {
  const normalized = posix.normalize(pathValue);
  if (normalized === "/") return true;
  return FORBIDDEN_HOST_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
}

function validateExprDestDir(destDir: string): string[] {
  const prefix = `${RUNNER_TEMP_EXPR}/`;
  const subpath = destDir.startsWith(prefix) ? destDir.slice(prefix.length) : "";
  if (!SAFE_REL_SUBPATH.test(subpath) || subpath.startsWith("/")) {
    return ["tool-artifact: destDir must stay directly under runner.temp with safe path characters"];
  }
  return [];
}

function validateDestDir(destDir: string, runnerTempDir: string): string[] {
  if (!isSafePathToken(runnerTempDir)) {
    return ["tool-artifact: runnerTempDir must be a safe job-local temp path"];
  }
  if (!isSafePathToken(destDir)) {
    return ["tool-artifact: destDir must be a safe job-local path without traversal"];
  }
  if (runnerTempDir === RUNNER_TEMP_EXPR) return validateExprDestDir(destDir);
  if (!runnerTempDir.startsWith("/") || isForbiddenHostPath(runnerTempDir)) {
    return ["tool-artifact: runnerTempDir must be an absolute job-owned temp path, not a global host directory"];
  }
  if (!destDir.startsWith("/") || isForbiddenHostPath(destDir)) {
    return ["tool-artifact: destDir must not target a global host or home directory"];
  }
  const rel = posix.relative(posix.normalize(runnerTempDir), posix.normalize(destDir));
  if (rel === "" || rel === ".." || rel.startsWith("../")) {
    return ["tool-artifact: destDir must be a subdirectory inside runnerTempDir"];
  }
  return [];
}

function isSafeNonShellBinary(binary: string | undefined): boolean {
  if (binary === undefined || !SAFE_BINARY.test(binary)) return false;
  const base = binary.endsWith(".exe") ? binary.slice(0, -4) : binary;
  return !SHELL_BINARIES.has(base);
}

function validateProvisionArgv(argv: readonly string[]): string[] {
  const errors: string[] = [];
  if (!isSafeNonShellBinary(argv[0])) {
    errors.push("tool-artifact: provisionArgv[0] must be a safe non-shell binary");
  }
  if (!argv.includes("--frozen-lockfile")) errors.push("tool-artifact: --frozen-lockfile is required");
  if (!argv.includes("--ignore-scripts")) errors.push("tool-artifact: --ignore-scripts is required");
  if (!argv.includes("--ignore-pnpmfile")) errors.push("tool-artifact: --ignore-pnpmfile is required");
  for (const arg of argv) {
    if (FORBIDDEN_PROVISION_FLAGS.has(arg.toLowerCase())) {
      errors.push(`tool-artifact: ${arg} is forbidden`);
    }
  }
  return errors;
}

/** Validates a locked job-local tool artifact against pin, sha256, job temp path, and lifecycle suppression. */
export function validateJobLocalToolArtifact(
  artifact: JobLocalToolArtifact,
  lockTools: Record<string, string>,
): JobLocalToolValidation {
  const reasons: string[] = [];
  if (!singleLineText(artifact.name)) reasons.push("tool-artifact: name is required");
  if (!singleLineText(artifact.version)) reasons.push("tool-artifact: version is required");
  if (singleLineText(artifact.name) && singleLineText(artifact.version)) {
    const pinned = lockTools[artifact.name];
    if (!singleLineText(pinned)) reasons.push(`tool-artifact: ${artifact.name} has no reviewed pin in lock`);
    else if (pinned !== artifact.version) {
      reasons.push(`tool-artifact: ${artifact.name} ${artifact.version} does not match reviewed lock pin ${pinned}`);
    }
  }
  if (!SHA256_HEX.test(artifact.archiveSha256)) {
    reasons.push("tool-artifact: archiveSha256 must be a 64-character lowercase hex digest");
  }
  if (artifact.binarySha256 !== undefined && !SHA256_HEX.test(artifact.binarySha256)) {
    reasons.push("tool-artifact: binarySha256 must be a 64-character lowercase hex digest");
  }
  if (artifact.modifiesHostOrImage === true) {
    reasons.push("tool-artifact: global host modification or image rebuild is forbidden");
  }
  reasons.push(...validateDestDir(artifact.destDir, artifact.runnerTempDir));
  reasons.push(...validateProvisionArgv(artifact.provisionArgv));
  return { ok: reasons.length === 0, reasons };
}
