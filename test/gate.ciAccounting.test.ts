import { expect, test } from "vitest";
import {
  type BroadMutationDelegationInput,
  type CiMatrixAccountingInput,
  evaluateCiMatrixAccounting,
  type HbmBinding,
  type JobLocalToolArtifact,
  type ObservedCheckLeg,
  type RequiredMatrixCheck,
  type ReviewedSelfHostedProfile,
  type RoutingRequest,
  validateJobLocalToolArtifact,
  validateSelfHostedRouting,
  verifyBroadMutationDelegation,
} from "../src/gates/ciAccounting.ts";

const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);
const MERGE_SHA = "c".repeat(40);
const OTHER_SHA = "d".repeat(40);
const SHA256_COMMIT = "e".repeat(64);
const SHA256_ARCHIVE = "1".repeat(64);
const SHA256_BINARY = "2".repeat(64);
const RUNNER_TEMP_EXPR = `${"$"}{{ runner.temp }}`;

function validHbm(): HbmBinding {
  return { headSha: HEAD_SHA, baseSha: BASE_SHA, testedMergeSha: MERGE_SHA };
}

function reviewedProfiles(): ReviewedSelfHostedProfile[] {
  return [
    {
      id: "mac-arm64-primary",
      platform: "macos-arm64",
      runnerGroup: "org/default",
      runsOn: ["self-hosted", "macOS", "ARM64", "org-primary"],
      trustProfile: "pr-read-only",
      available: true,
      environmentKind: "existing-native",
    },
    {
      id: "linux-x64-primary",
      platform: "linux-x64",
      runnerGroup: "org/default",
      runsOn: ["self-hosted", "Linux", "X64", "org-primary"],
      trustProfile: "pr-read-only",
      available: true,
      environmentKind: "existing-image",
    },
    {
      id: "linux-x64-secondary",
      platform: "linux-x64",
      runnerGroup: "org/secondary",
      runsOn: ["self-hosted", "Linux", "X64", "org-secondary"],
      trustProfile: "pr-read-only",
      available: true,
      environmentKind: "existing-native",
    },
    {
      id: "linux-x64-privileged",
      platform: "linux-x64",
      runnerGroup: "org/privileged",
      runsOn: ["self-hosted", "Linux", "X64", "org-privileged"],
      trustProfile: "main-writer",
      available: true,
      environmentKind: "existing-native",
    },
    {
      id: "linux-arm64-primary",
      platform: "linux-arm64",
      runnerGroup: "org/default",
      runsOn: ["self-hosted", "Linux", "ARM64", "org-arm64"],
      trustProfile: "pr-read-only",
      available: true,
      environmentKind: "existing-native",
    },
  ];
}

function validRoutingRequest(): RoutingRequest {
  return {
    platform: "linux-x64",
    runnerGroup: "org/default",
    runsOn: ["self-hosted", "Linux", "X64", "org-primary"],
    trustProfile: "pr-read-only",
  };
}

test("validateSelfHostedRouting dispatches when a route matches an available reviewed self-hosted profile", () => {
  const request: RoutingRequest = {
    ...validRoutingRequest(),
    runsOn: [" org-primary ", "X64", " self-hosted ", "Linux"],
    fallbackSemantics: "cumulative",
    routeAvailable: true,
    trustProfile: undefined,
  };
  expect(validateSelfHostedRouting(request, reviewedProfiles())).toEqual({
    ok: true,
    status: "dispatch",
    profileId: "linux-x64-primary",
    runnerGroup: "org/default",
    runsOn: ["self-hosted", "Linux", "X64", "org-primary"],
    trustProfile: "pr-read-only",
    routeChanged: false,
  });
});

test("validateSelfHostedRouting dispatches trimmed profile labels, self-hosted-only profiles, and non-prefix hosted words", () => {
  const extraProfiles: ReviewedSelfHostedProfile[] = [
    { ...reviewedProfiles()[1], runsOn: ["self-hosted", " Linux ", "X64", "org-primary"] },
    { ...reviewedProfiles()[1], id: "minimal-sh", runnerGroup: "org/min", runsOn: ["self-hosted"] },
    {
      ...reviewedProfiles()[1],
      id: "custom-label",
      runnerGroup: "org/custom",
      runsOn: ["self-hosted", "org-ubuntu-runner"],
    },
  ];
  expect(validateSelfHostedRouting(validRoutingRequest(), extraProfiles)).toMatchObject({
    ok: true,
    status: "dispatch",
    profileId: "linux-x64-primary",
  });
  expect(
    validateSelfHostedRouting(
      { ...validRoutingRequest(), runnerGroup: "org/min", runsOn: ["self-hosted"] },
      extraProfiles,
    ),
  ).toMatchObject({ ok: true, status: "dispatch", profileId: "minimal-sh" });
  expect(
    validateSelfHostedRouting(
      { ...validRoutingRequest(), runnerGroup: "org/custom", runsOn: ["self-hosted", "org-ubuntu-runner"] },
      extraProfiles,
    ),
  ).toMatchObject({ ok: true, status: "dispatch", profileId: "custom-label" });
});

test.each([
  "ubuntu-latest",
  "ubuntu-24.04",
  "Ubuntu-24.04",
  "macos-15",
  "MacOS-latest",
  "windows-2022",
  "WINDOWS-latest",
])("routing refuses hosted label %s", (label) => {
  const result = validateSelfHostedRouting(
    { ...validRoutingRequest(), runsOn: ["self-hosted", label] },
    reviewedProfiles(),
  );
  expect(result).toMatchObject({ ok: false, status: "refused", blocked: true });
  if (!result.ok) expect(result.reasons.join("\n")).toContain(`hosted label ${label}`);
});

test("routing refuses missing self-hosted, empty runsOn, blank/newline/duplicate labels, and blank runnerGroup", () => {
  const cases: [RoutingRequest, string][] = [
    [{ ...validRoutingRequest(), runsOn: ["Linux", "X64", "org-primary"] }, "runsOn must include self-hosted"],
    [{ ...validRoutingRequest(), runsOn: ["self-hosted", " ubuntu-24.04 "] }, "hosted label ubuntu-24.04"],
    [{ ...validRoutingRequest(), runsOn: [] }, "runsOn must be a non-empty"],
    [{ ...validRoutingRequest(), runsOn: ["self-hosted", "   "] }, "single-line"],
    [{ ...validRoutingRequest(), runsOn: ["self-hosted", "Linux\nevil"] }, "single-line"],
    [{ ...validRoutingRequest(), runsOn: ["self-hosted", "self-hosted", "Linux"] }, "duplicate"],
    [{ ...validRoutingRequest(), runnerGroup: "  " }, "runnerGroup"],
    [{ ...validRoutingRequest(), runnerGroup: "org/default\nevil" }, "runnerGroup"],
  ];
  for (const [req, expected] of cases) {
    const result = validateSelfHostedRouting(req, reviewedProfiles());
    expect(result).toMatchObject({ ok: false, status: "refused" });
    if (!result.ok) expect(result.reasons.join("\n")).toContain(expected);
  }
});

test("validateSelfHostedRouting refuses unknown routes, label subsets, extra labels, and mismatched runnerGroup or platform", () => {
  const cases: RoutingRequest[] = [
    { ...validRoutingRequest(), runsOn: ["self-hosted", "Linux", "X64"] },
    { ...validRoutingRequest(), runsOn: ["self-hosted", "Linux", "X64", "org-primary", "extra"] },
    { ...validRoutingRequest(), runnerGroup: "org/unknown" },
    { ...validRoutingRequest(), platform: "macos-arm64" },
  ];
  for (const req of cases) {
    const result = validateSelfHostedRouting(req, reviewedProfiles());
    expect(result).toMatchObject({ ok: false, status: "refused" });
    if (!result.ok) expect(result.reasons.join("\n")).toContain("unknown or unreviewed");
  }
});

test("validateSelfHostedRouting refuses a reviewed profile containing duplicate labels", () => {
  const dupProfiles: ReviewedSelfHostedProfile[] = [
    {
      ...reviewedProfiles()[1],
      runsOn: ["self-hosted", "Linux", "Linux", "X64"],
    },
    {
      ...reviewedProfiles()[1],
      id: "linux-x64-dup-same-len",
      runsOn: ["self-hosted", "Linux", "Linux"],
    },
    {
      ...reviewedProfiles()[1],
      id: "linux-x64-dup-trimmed",
      runsOn: ["self-hosted", "Linux", " Linux "],
    },
  ];
  expect(
    validateSelfHostedRouting({ ...validRoutingRequest(), runsOn: ["self-hosted", "Linux", "X64"] }, dupProfiles),
  ).toMatchObject({ ok: false, status: "refused" });
  expect(
    validateSelfHostedRouting({ ...validRoutingRequest(), runsOn: ["self-hosted", "Linux"] }, dupProfiles),
  ).toMatchObject({ ok: false, status: "refused" });
});

test("routing refuses ordered fallback, continue-on-error, new VM delivery, and trust-profile tampering", () => {
  const cases: [RoutingRequest, string][] = [
    [{ ...validRoutingRequest(), fallbackSemantics: "ordered-fallback" }, "cumulative"],
    [{ ...validRoutingRequest(), continueOnError: true }, "continue-on-error"],
    [{ ...validRoutingRequest(), requiresNewVmDelivery: true }, "new VM or image delivery"],
    [{ ...validRoutingRequest(), candidateTrustProfile: "main-writer" }, "candidate input"],
    [{ ...validRoutingRequest(), trustProfile: "main-writer" }, "trust profile"],
  ];
  for (const [req, expected] of cases) {
    const result = validateSelfHostedRouting(req, reviewedProfiles());
    expect(result).toMatchObject({ ok: false, status: "refused" });
    if (!result.ok) expect(result.reasons.join("\n")).toContain(expected);
  }
});

test("routing accepts matching candidateTrustProfile and refuses non-existing environmentKind", () => {
  const ok = validateSelfHostedRouting(
    { ...validRoutingRequest(), candidateTrustProfile: "pr-read-only" },
    reviewedProfiles(),
  );
  expect(ok).toMatchObject({ ok: true, status: "dispatch" });

  const profiles = reviewedProfiles();
  profiles[1] = {
    ...profiles[1],
    environmentKind: "new-vm" as unknown as ReviewedSelfHostedProfile["environmentKind"],
  };
  const refused = validateSelfHostedRouting(validRoutingRequest(), profiles);
  expect(refused).toMatchObject({ ok: false, status: "refused" });
  if (!refused.ok) expect(refused.reasons.join("\n")).toContain("existing self-hosted");
});

test("routing leaves unavailable route blocked/queued when no authorized route change exists", () => {
  const byFlag = validateSelfHostedRouting({ ...validRoutingRequest(), routeAvailable: false }, reviewedProfiles());
  expect(byFlag).toMatchObject({ ok: false, status: "queued", blocked: true });
  if (!byFlag.ok) expect(byFlag.reasons.join("\n")).toContain("unavailable");

  const profiles = reviewedProfiles();
  profiles[1].available = false;
  const byProfile = validateSelfHostedRouting(validRoutingRequest(), profiles);
  expect(byProfile).toMatchObject({ ok: false, status: "queued", blocked: true });
});

test("routing dispatches to another reviewed available self-hosted profile under authorized protected change", () => {
  const result = validateSelfHostedRouting(
    {
      ...validRoutingRequest(),
      routeAvailable: false,
      authorizedRouteChange: {
        approvedBy: "octo-approver",
        protectedChangeRef: "PR#42",
        targetProfileId: "linux-x64-secondary",
        targetRunnerGroup: "org/secondary",
        targetRunsOn: ["self-hosted", "org-secondary", "Linux", "X64"],
      },
    },
    reviewedProfiles(),
  );
  expect(result).toEqual({
    ok: true,
    status: "dispatch",
    profileId: "linux-x64-secondary",
    runnerGroup: "org/secondary",
    runsOn: ["self-hosted", "Linux", "X64", "org-secondary"],
    trustProfile: "pr-read-only",
    routeChanged: true,
  });
});

test("routing refuses authorized route change with hosted substitution, missing authority, or gate-failure reclassification", () => {
  const baseChange = {
    approvedBy: "octo-approver",
    protectedChangeRef: "PR#42",
    targetProfileId: "linux-x64-secondary",
    targetRunnerGroup: "org/secondary",
    targetRunsOn: ["self-hosted", "Linux", "X64", "org-secondary"],
  };
  const cases: [Partial<typeof baseChange> & { reclassifiesGateFailure?: boolean }, string][] = [
    [{ targetProfileId: "hosted", targetRunnerGroup: "gh", targetRunsOn: ["ubuntu-24.04"] }, "hosted label"],
    [{ approvedBy: " " }, "approvedBy"],
    [{ protectedChangeRef: "" }, "protectedChangeRef"],
    [{ reclassifiesGateFailure: true }, "gate failure"],
    [{ targetProfileId: "linux-x64-primary", targetRunnerGroup: "org/default" }, "different reviewed profile"],
    [{ targetProfileId: "wrong-id" }, "unknown or unreviewed"],
  ];
  for (const [patch, expected] of cases) {
    const result = validateSelfHostedRouting(
      { ...validRoutingRequest(), routeAvailable: false, authorizedRouteChange: { ...baseChange, ...patch } },
      reviewedProfiles(),
    );
    expect(result).toMatchObject({ ok: false, status: "refused" });
    if (!result.ok) expect(result.reasons.join("\n")).toContain(expected);
  }
});

test("routing refuses authorized route change altering trust profile, platform, or environmentKind, and queues if target unavailable", () => {
  const trustJump = validateSelfHostedRouting(
    {
      ...validRoutingRequest(),
      routeAvailable: false,
      authorizedRouteChange: {
        approvedBy: "octo-approver",
        protectedChangeRef: "PR#42",
        targetProfileId: "linux-x64-privileged",
        targetRunnerGroup: "org/privileged",
        targetRunsOn: ["self-hosted", "Linux", "X64", "org-privileged"],
      },
    },
    reviewedProfiles(),
  );
  expect(trustJump).toMatchObject({ ok: false, status: "refused" });
  if (!trustJump.ok) expect(trustJump.reasons.join("\n")).toContain("trust profile");

  const profiles = reviewedProfiles();
  profiles[2] = {
    ...profiles[2],
    environmentKind: "new-vm" as unknown as ReviewedSelfHostedProfile["environmentKind"],
  };
  const badEnv = validateSelfHostedRouting(
    {
      ...validRoutingRequest(),
      routeAvailable: false,
      authorizedRouteChange: {
        approvedBy: "octo-approver",
        protectedChangeRef: "PR#42",
        targetProfileId: "linux-x64-secondary",
        targetRunnerGroup: "org/secondary",
        targetRunsOn: ["self-hosted", "Linux", "X64", "org-secondary"],
      },
    },
    profiles,
  );
  expect(badEnv).toMatchObject({ ok: false, status: "refused" });
  if (!badEnv.ok) expect(badEnv.reasons.join("\n")).toContain("existing self-hosted");

  const offlineProfiles = reviewedProfiles();
  offlineProfiles[2].available = false;
  const queued = validateSelfHostedRouting(
    {
      ...validRoutingRequest(),
      routeAvailable: false,
      authorizedRouteChange: {
        approvedBy: "octo-approver",
        protectedChangeRef: "PR#42",
        targetProfileId: "linux-x64-secondary",
        targetRunnerGroup: "org/secondary",
        targetRunsOn: ["self-hosted", "Linux", "X64", "org-secondary"],
      },
    },
    offlineProfiles,
  );
  expect(queued).toMatchObject({ ok: false, status: "queued", blocked: true });
});

function requiredChecks(): RequiredMatrixCheck[] {
  return [
    {
      workflow: ".github/workflows/superman.yml",
      job: "gates (macos-15)",
      app: "github-actions",
      platform: "macos-arm64",
      os: "macos",
      arch: "arm64",
    },
    {
      workflow: ".github/workflows/superman.yml",
      job: "gates (ubuntu-24.04)",
      app: "github-actions",
      platform: "linux-x64",
      os: "linux",
      arch: "x64",
    },
    {
      workflow: ".github/workflows/superman.yml",
      job: "gates (ubuntu-24.04-arm)",
      app: "github-actions",
      platform: "linux-arm64",
      os: "linux",
      arch: "arm64",
    },
  ];
}

function observedLegs(runId = 1, attempt = 1, hbm: HbmBinding = validHbm()): ObservedCheckLeg[] {
  return requiredChecks().map((req) => ({
    ...req,
    conclusion: "success",
    runId,
    attempt,
    hbm: { ...hbm },
  }));
}

function validMatrixInput(): Omit<CiMatrixAccountingInput, "observedLegs"> & { observedLegs: ObservedCheckLeg[] } {
  return {
    expectedHbm: validHbm(),
    expectedRunId: 1,
    expectedAttempt: 1,
    requiredChecks: requiredChecks(),
    observedLegs: observedLegs(1, 1),
  };
}

test("matrix accounting passes when all required native legs succeed with exact identities and H/B/M (including 64-char SHA)", () => {
  expect(evaluateCiMatrixAccounting(validMatrixInput())).toEqual({
    ok: true,
    reasons: [],
    satisfiedChecks: ["gates (macos-15)", "gates (ubuntu-24.04)", "gates (ubuntu-24.04-arm)"],
    missingChecks: [],
    preservedPriorAttempts: [],
  });

  const sha256Hbm = { headSha: SHA256_COMMIT, baseSha: SHA256_COMMIT, testedMergeSha: SHA256_COMMIT };
  const result = evaluateCiMatrixAccounting({
    ...validMatrixInput(),
    expectedHbm: sha256Hbm,
    observedLegs: observedLegs(1, 1, sha256Hbm),
  });
  expect(result.ok).toBe(true);
});

test("matrix accounting refuses invalid expected H/B/M, runId, attempt, empty requiredChecks, or mismatched required platform spec", () => {
  const badHeadHbm = { headSha: "bad", baseSha: BASE_SHA, testedMergeSha: MERGE_SHA };
  const badHeadPrefixHbm = { headSha: `!${HEAD_SHA}`, baseSha: BASE_SHA, testedMergeSha: MERGE_SHA };
  const badHeadSuffixHbm = { headSha: `${HEAD_SHA}!`, baseSha: BASE_SHA, testedMergeSha: MERGE_SHA };
  const badBaseHbm = { headSha: HEAD_SHA, baseSha: "bad", testedMergeSha: MERGE_SHA };
  const badMergeHbm = { headSha: HEAD_SHA, baseSha: BASE_SHA, testedMergeSha: "bad" };
  const badOsReq: RequiredMatrixCheck = { ...requiredChecks()[0], os: "linux" };
  const badArchReq: RequiredMatrixCheck = { ...requiredChecks()[0], arch: "x64" };
  const cases: [Partial<CiMatrixAccountingInput>, string][] = [
    [{ expectedHbm: badHeadHbm, observedLegs: observedLegs(1, 1, badHeadHbm) }, "matrix: expected: invalid headSha"],
    [
      { expectedHbm: badHeadPrefixHbm, observedLegs: observedLegs(1, 1, badHeadPrefixHbm) },
      "matrix: expected: invalid headSha",
    ],
    [
      { expectedHbm: badHeadSuffixHbm, observedLegs: observedLegs(1, 1, badHeadSuffixHbm) },
      "matrix: expected: invalid headSha",
    ],
    [{ expectedHbm: badBaseHbm, observedLegs: observedLegs(1, 1, badBaseHbm) }, "matrix: expected: invalid baseSha"],
    [
      { expectedHbm: badMergeHbm, observedLegs: observedLegs(1, 1, badMergeHbm) },
      "matrix: expected: invalid testedMergeSha",
    ],
    [{ expectedRunId: 0 }, "expectedRunId"],
    [{ expectedRunId: 1.5 }, "expectedRunId"],
    [{ expectedAttempt: 0 }, "expectedAttempt"],
    [{ requiredChecks: [] }, "requiredChecks"],
    [
      {
        requiredChecks: [badOsReq],
        observedLegs: [{ ...badOsReq, conclusion: "success", runId: 1, attempt: 1, hbm: validHbm() }],
      },
      "os/arch linux/arm64 does not match macos-arm64",
    ],
    [
      {
        requiredChecks: [badArchReq],
        observedLegs: [{ ...badArchReq, conclusion: "success", runId: 1, attempt: 1, hbm: validHbm() }],
      },
      "os/arch macos/x64 does not match macos-arm64",
    ],
  ];
  for (const [patch, expected] of cases) {
    const result = evaluateCiMatrixAccounting({ ...validMatrixInput(), ...patch });
    expect(result.ok, expected).toBe(false);
    expect(result.reasons.join("\n"), expected).toContain(expected);
  }
});

test("matrix accounting refuses missing required legs", () => {
  const input = validMatrixInput();
  input.observedLegs = input.observedLegs.slice(0, 2);
  const result = evaluateCiMatrixAccounting(input);
  expect(result.ok).toBe(false);
  expect(result.missingChecks).toEqual(["gates (ubuntu-24.04-arm)"]);
  expect(result.reasons.join("\n")).toContain("missing required check gates (ubuntu-24.04-arm)");
});

test.each(["skipped", "neutral", "cancelled", "queued", "in_progress", "failure", "timed_out", null] as const)(
  "matrix accounting refuses required leg with conclusion %s",
  (conclusion) => {
    const input = validMatrixInput();
    input.observedLegs[1].conclusion = conclusion;
    const result = evaluateCiMatrixAccounting(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join("\n")).toContain(`conclusion ${String(conclusion)}`);
  },
);

test("matrix accounting refuses wrong workflow, job, app, platform, os, arch, and H/B/M", () => {
  const mutations: [(input: CiMatrixAccountingInput) => void, string][] = [
    [(i) => (i.observedLegs[0].workflow = ".github/workflows/other.yml"), "workflow"],
    [(i) => (i.observedLegs[0].job = "bootstrap (macos-15)"), "missing required check"],
    [(i) => (i.observedLegs[0].app = "custom-ci-app"), "app"],
    [(i) => (i.observedLegs[0].platform = "linux-x64"), "platform"],
    [(i) => (i.observedLegs[0].os = "linux"), "os"],
    [(i) => (i.observedLegs[0].arch = "x64"), "arch"],
    [(i) => (i.observedLegs[1].hbm.headSha = OTHER_SHA), "headSha"],
    [(i) => (i.observedLegs[1].hbm.baseSha = OTHER_SHA), "baseSha"],
    [(i) => (i.observedLegs[1].hbm.testedMergeSha = OTHER_SHA), "testedMergeSha"],
  ];
  for (const [mutate, expected] of mutations) {
    const input = validMatrixInput();
    mutate(input);
    const result = evaluateCiMatrixAccounting(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join("\n")).toContain(expected);
  }
});

test("evaluateCiMatrixAccounting refuses success-only aggregator checks and duplicate non-aggregator legs", () => {
  const replacing = validMatrixInput();
  replacing.observedLegs[2] = { ...replacing.observedLegs[2], aggregator: true };
  const r1 = evaluateCiMatrixAccounting(replacing);
  expect(r1.ok).toBe(false);
  expect(r1.missingChecks).toEqual(["gates (ubuntu-24.04-arm)"]);
  expect(r1.reasons).toEqual([
    "matrix: aggregator check gates (ubuntu-24.04-arm) cannot substitute for required check",
  ]);

  const summary = validMatrixInput();
  summary.observedLegs[2].conclusion = "skipped";
  summary.observedLegs.push(
    { ...summary.observedLegs[1], job: "all-gates-green", conclusion: "success", aggregator: true },
    { ...summary.observedLegs[1], job: "failed-summary", conclusion: "failure", aggregator: true },
  );
  const r2 = evaluateCiMatrixAccounting(summary);
  expect(r2.ok).toBe(false);
  expect(r2.reasons.join("\n")).toContain("aggregator check all-gates-green");
  expect(r2.reasons.join("\n")).not.toContain("failed-summary");
  expect(r2.reasons.join("\n")).not.toContain("aggregator check gates (macos-15)");

  const dup = validMatrixInput();
  dup.observedLegs.push({ ...dup.observedLegs[0], conclusion: "failure" });
  const r3 = evaluateCiMatrixAccounting(dup);
  expect(r3.ok).toBe(false);
  expect(r3.reasons.join("\n")).toContain("duplicate");
});

test("evaluateCiMatrixAccounting reports a missing required check even alongside an unrelated aggregator", () => {
  const missingWithUnrelatedAgg = validMatrixInput();
  missingWithUnrelatedAgg.observedLegs = [
    ...missingWithUnrelatedAgg.observedLegs.slice(0, 2),
    { ...missingWithUnrelatedAgg.observedLegs[0], job: "other-summary", conclusion: "failure", aggregator: true },
  ];
  const rUnrelated = evaluateCiMatrixAccounting(missingWithUnrelatedAgg);
  expect(rUnrelated.ok).toBe(false);
  expect(rUnrelated.reasons).toEqual(["matrix: missing required check gates (ubuntu-24.04-arm) (linux-arm64)"]);
});

test("evaluateCiMatrixAccounting passes when all required legs pass alongside an informational aggregator", () => {
  const greenWithAgg = validMatrixInput();
  greenWithAgg.observedLegs.push({
    ...greenWithAgg.observedLegs[0],
    job: "all-gates-green",
    conclusion: "success",
    aggregator: true,
  });
  expect(evaluateCiMatrixAccounting(greenWithAgg)).toMatchObject({ ok: true, reasons: [] });
});

test("evaluateCiMatrixAccounting refuses spliced runId or attempt, preserves prior failed attempts, and validates valid carryover", () => {
  const wrongRun = validMatrixInput();
  wrongRun.observedLegs[0].runId = 2;
  expect(evaluateCiMatrixAccounting(wrongRun).reasons.join("\n")).toContain("runId");

  const prior = [{ runId: 500, attempt: 1, hbm: validHbm(), failedLegs: ["gates (ubuntu-24.04-arm)"] }];
  const spliced = evaluateCiMatrixAccounting({
    expectedHbm: validHbm(),
    expectedRunId: 500,
    expectedAttempt: 2,
    requiredChecks: requiredChecks(),
    observedLegs: [{ ...observedLegs(500, 2)[0], attempt: 1 }, ...observedLegs(500, 2).slice(1)],
    priorAttempts: prior,
  });
  expect(spliced.ok).toBe(false);
  expect(spliced.reasons.join("\n")).toContain("cannot be spliced");

  const unrecordedCarryover = evaluateCiMatrixAccounting({
    expectedHbm: validHbm(),
    expectedRunId: 500,
    expectedAttempt: 3,
    requiredChecks: requiredChecks(),
    observedLegs: [
      { ...observedLegs(500, 3)[0], attempt: 2, carriedOverFromAttempt: 2 },
      ...observedLegs(500, 3).slice(1),
    ],
    priorAttempts: prior,
  });
  expect(unrecordedCarryover.ok).toBe(false);
  expect(unrecordedCarryover.reasons.join("\n")).toContain("cannot be spliced");

  const validCarryover = evaluateCiMatrixAccounting({
    expectedHbm: validHbm(),
    expectedRunId: 500,
    expectedAttempt: 2,
    requiredChecks: requiredChecks(),
    observedLegs: [
      { ...observedLegs(500, 2)[0], attempt: 1, carriedOverFromAttempt: 1 },
      ...observedLegs(500, 2).slice(1),
    ],
    priorAttempts: prior,
  });
  expect(validCarryover.ok).toBe(true);
  expect(validCarryover.preservedPriorAttempts).toEqual(prior);
});

test("evaluateCiMatrixAccounting refuses carrying over a leg that failed in a prior attempt even across merged prior records", () => {
  const prior = [{ runId: 500, attempt: 1, hbm: validHbm(), failedLegs: ["gates (ubuntu-24.04-arm)"] }];
  const mergedPriors = [...prior, { runId: 500, attempt: 1, hbm: validHbm(), failedLegs: ["gates (ubuntu-24.04)"] }];
  const failedLegCarryover = evaluateCiMatrixAccounting({
    expectedHbm: validHbm(),
    expectedRunId: 500,
    expectedAttempt: 2,
    requiredChecks: requiredChecks(),
    observedLegs: [
      ...observedLegs(500, 2).slice(0, 2),
      { ...observedLegs(500, 2)[2], attempt: 1, carriedOverFromAttempt: 1 },
    ],
    priorAttempts: mergedPriors,
  });
  expect(failedLegCarryover.ok).toBe(false);
  expect(failedLegCarryover.reasons.join("\n")).toContain("cannot be spliced");
});

test("evaluateCiMatrixAccounting refuses carrying over a leg from a future attempt even when a prior record names that attempt", () => {
  const prior = [{ runId: 500, attempt: 1, hbm: validHbm(), failedLegs: ["gates (ubuntu-24.04-arm)"] }];
  const futureAttemptCarryover = evaluateCiMatrixAccounting({
    expectedHbm: validHbm(),
    expectedRunId: 500,
    expectedAttempt: 2,
    requiredChecks: requiredChecks(),
    observedLegs: [
      { ...observedLegs(500, 2)[0], attempt: 3, carriedOverFromAttempt: 3 },
      ...observedLegs(500, 2).slice(1),
    ],
    priorAttempts: [...prior, { runId: 500, attempt: 3, hbm: validHbm(), failedLegs: ["gates (ubuntu-24.04-arm)"] }],
  });
  expect(futureAttemptCarryover.ok).toBe(false);
  expect(futureAttemptCarryover.reasons.join("\n")).toContain("cannot be spliced");
});

test("evaluateCiMatrixAccounting refuses reruns missing required prior attempt records", () => {
  const missingPrior = evaluateCiMatrixAccounting({
    expectedHbm: validHbm(),
    expectedRunId: 500,
    expectedAttempt: 2,
    requiredChecks: requiredChecks(),
    observedLegs: observedLegs(500, 2),
  });
  expect(missingPrior.ok).toBe(false);
  expect(missingPrior.reasons.join("\n")).toContain("prior failed attempt evidence");
});

test("evaluateCiMatrixAccounting refuses a prior attempt from a different runId", () => {
  const differentRunPrior = evaluateCiMatrixAccounting({
    expectedHbm: validHbm(),
    expectedRunId: 500,
    expectedAttempt: 2,
    requiredChecks: requiredChecks(),
    observedLegs: observedLegs(500, 2),
    priorAttempts: [{ runId: 499, attempt: 1, hbm: validHbm(), failedLegs: ["gates (macos-15)"] }],
  });
  expect(differentRunPrior.ok).toBe(false);
  expect(differentRunPrior.reasons.join("\n")).toContain("prior failed attempt evidence");
});

test("evaluateCiMatrixAccounting refuses a prior attempt whose only fault is an invalid headSha", () => {
  const badPriorHbm = evaluateCiMatrixAccounting({
    expectedHbm: validHbm(),
    expectedRunId: 500,
    expectedAttempt: 2,
    requiredChecks: requiredChecks(),
    observedLegs: observedLegs(500, 2),
    priorAttempts: [
      {
        runId: 500,
        attempt: 1,
        hbm: { headSha: "bad", baseSha: BASE_SHA, testedMergeSha: MERGE_SHA },
        failedLegs: ["gates (macos-15)"],
      },
    ],
  });
  expect(badPriorHbm.ok).toBe(false);
  expect(badPriorHbm.reasons.join("\n")).toContain("matrix: prior attempt: invalid headSha");
});

test("evaluateCiMatrixAccounting refuses prior attempts with an invalid runId, number, or failedLegs, or that do not precede the expected attempt", () => {
  const malformedPrior = evaluateCiMatrixAccounting({
    expectedHbm: validHbm(),
    expectedRunId: 500,
    expectedAttempt: 2,
    requiredChecks: requiredChecks(),
    observedLegs: observedLegs(500, 2),
    priorAttempts: [
      { runId: 0, attempt: 0, hbm: { headSha: "x", baseSha: "y", testedMergeSha: "z" }, failedLegs: [] },
      { runId: 500, attempt: 2, hbm: validHbm(), failedLegs: ["gates (macos-15)"] },
    ],
  });
  expect(malformedPrior.ok).toBe(false);
  const text = malformedPrior.reasons.join("\n");
  expect(text).toContain("prior attempt runId");
  expect(text).toContain("prior attempt number");
  expect(text).toContain("failedLegs");
  expect(text).toContain("must precede expectedAttempt");
});

test("evaluateCiMatrixAccounting passes a fresh run and preserves prior attempts of another run and H/B/M", () => {
  const freshPrior = [
    {
      runId: 499,
      attempt: 1,
      hbm: { headSha: HEAD_SHA, baseSha: OTHER_SHA, testedMergeSha: OTHER_SHA },
      failedLegs: ["gates (macos-15)"],
    },
  ];
  const freshRun = evaluateCiMatrixAccounting({
    expectedHbm: validHbm(),
    expectedRunId: 500,
    expectedAttempt: 1,
    requiredChecks: requiredChecks(),
    observedLegs: observedLegs(500, 1, validHbm()),
    priorAttempts: freshPrior,
  });
  expect(freshRun.ok).toBe(true);
  expect(freshRun.preservedPriorAttempts).toEqual(freshPrior);
});

function validDelegationInput(): BroadMutationDelegationInput {
  return {
    expectedEvaluatedSha: MERGE_SHA,
    approvedCanonicalProfiles: ["linux-x64-primary", "linux-x64-broad"],
    canonicalRun: {
      platform: "linux-x64",
      approvedProfileId: "linux-x64-broad",
      canonicalRunId: 1,
      canonicalAttempt: 1,
      evaluatedSha: MERGE_SHA,
      status: "pass",
    },
    delegatedLegs: [
      {
        platform: "macos-arm64",
        delegatedToPlatform: "linux-x64",
        canonicalRunId: 1,
        canonicalAttempt: 1,
        evaluatedSha: MERGE_SHA,
        nativeBridgePassed: true,
        boundaryControlsPassed: true,
        boundaryControls: ["path-casing-boundary", "darwin-exec-bridge"],
        reason: "broad Stryker mutation delegated to canonical linux-x64 run",
      },
      {
        platform: "linux-arm64",
        delegatedToPlatform: "linux-x64",
        canonicalRunId: 1,
        canonicalAttempt: 1,
        evaluatedSha: MERGE_SHA,
        nativeBridgePassed: true,
        boundaryControlsPassed: true,
        boundaryControls: ["arm64-tool-asset-boundary", "linux-arm64-bridge"],
        reason: "broad Stryker mutation delegated to canonical linux-x64 run",
      },
    ],
  };
}

test("broad mutation delegation passes with canonical linux-x64 run and verified non-x64 boundary proof", () => {
  expect(verifyBroadMutationDelegation(validDelegationInput())).toEqual({
    ok: true,
    reasons: [],
    verifiedCanonicalRun: {
      runId: 1,
      attempt: 1,
      evaluatedSha: MERGE_SHA,
      profileId: "linux-x64-broad",
    },
    verifiedDelegatedPlatforms: ["macos-arm64", "linux-arm64"],
  });
});

test("broad mutation delegation refuses invalid SHA, absent/failed canonical run, unapproved profile, or bad run identity", () => {
  const withCanonical = (
    patch: Partial<NonNullable<BroadMutationDelegationInput["canonicalRun"]>>,
  ): ((i: BroadMutationDelegationInput) => void) => {
    return (i) => {
      if (i.canonicalRun) Object.assign(i.canonicalRun, patch);
    };
  };
  const cases: [(input: BroadMutationDelegationInput) => void, string][] = [
    [(i) => (i.expectedEvaluatedSha = "bad"), "expectedEvaluatedSha"],
    [(i) => (i.canonicalRun = undefined), "missing canonical"],
    [withCanonical({ platform: "macos-arm64" }), "linux-x64"],
    [withCanonical({ approvedProfileId: "unreviewed" }), "approved linux-x64 profile"],
    [withCanonical({ approvedProfileId: "  " }), "approved linux-x64 profile"],
    [withCanonical({ canonicalRunId: 0 }), "canonicalRunId"],
    [withCanonical({ canonicalAttempt: 0 }), "canonicalAttempt"],
    [withCanonical({ evaluatedSha: OTHER_SHA }), "evaluatedSha"],
    [withCanonical({ status: "fail" }), "status is fail"],
    [withCanonical({ status: "incomplete" }), "status is incomplete"],
  ];
  for (const [mutate, expected] of cases) {
    const input = validDelegationInput();
    mutate(input);
    const result = verifyBroadMutationDelegation(input);
    expect(result.ok).toBe(false);
    expect(result.verifiedCanonicalRun).toBeUndefined();
    expect(result.reasons.join("\n")).toContain(expected);
  }
});

test("broad mutation delegation refuses missing, duplicate, mismatched, or incomplete non-x64 legs", () => {
  const cases: [(input: BroadMutationDelegationInput) => void, string][] = [
    [(i) => (i.delegatedLegs = i.delegatedLegs.slice(0, 1)), "missing delegation evidence for linux-arm64"],
    [(i) => (i.delegatedLegs = [i.delegatedLegs[0], { ...i.delegatedLegs[0] }]), "duplicate delegated evidence"],
    [(i) => (i.delegatedLegs[0].delegatedToPlatform = "macos-arm64"), "must delegate to linux-x64"],
    [(i) => (i.delegatedLegs[0].reason = "  "), "non-empty reason"],
    [(i) => (i.delegatedLegs[0].canonicalRunId = 2), "references run"],
    [(i) => (i.delegatedLegs[0].canonicalAttempt = 2), "references run"],
    [(i) => (i.delegatedLegs[1].evaluatedSha = OTHER_SHA), "evaluatedSha"],
    [(i) => (i.delegatedLegs[0].nativeBridgePassed = false), "native bridge"],
    [(i) => (i.delegatedLegs[1].boundaryControlsPassed = false), "boundary controls"],
    [(i) => (i.delegatedLegs[1].boundaryControls = []), "boundary controls"],
    [(i) => (i.delegatedLegs[1].boundaryControls = ["ok", " "]), "boundary controls"],
  ];
  for (const [mutate, expected] of cases) {
    const input = validDelegationInput();
    mutate(input);
    const result = verifyBroadMutationDelegation(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join("\n")).toContain(expected);
  }
});

test("broad mutation delegation refuses invalidated platform classification unless proof is refreshed", () => {
  const invalidated = verifyBroadMutationDelegation({
    ...validDelegationInput(),
    platformClassificationChanged: true,
    delegationProofRefreshed: false,
  });
  expect(invalidated.ok).toBe(false);
  expect(invalidated.reasons.join("\n")).toContain("platform classification invalidated");

  const refreshed = verifyBroadMutationDelegation({
    ...validDelegationInput(),
    platformClassificationChanged: true,
    delegationProofRefreshed: true,
  });
  expect(refreshed.ok).toBe(true);
});

const LOCK_TOOLS: Record<string, string> = {
  archgate: "0.61.0",
  trivy: "0.69.3",
  pnpm: "10.12.1",
};

function validToolArtifact(): JobLocalToolArtifact {
  return {
    name: "trivy",
    version: "0.69.3",
    archiveSha256: SHA256_ARCHIVE,
    binarySha256: SHA256_BINARY,
    destDir: "/runner/_work/_temp/tools/trivy",
    runnerTempDir: "/runner/_work/_temp",
    provisionArgv: ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"],
  };
}

test("job-local tool artifact passes for exact lock pin, valid sha256 digests, temp dir, and lifecycle suppression", () => {
  expect(validateJobLocalToolArtifact(validToolArtifact(), LOCK_TOOLS)).toEqual({ ok: true, reasons: [] });
  expect(
    validateJobLocalToolArtifact(
      {
        ...validToolArtifact(),
        binarySha256: undefined,
        runnerTempDir: RUNNER_TEMP_EXPR,
        destDir: `${RUNNER_TEMP_EXPR}/tools/trivy`,
      },
      LOCK_TOOLS,
    ),
  ).toEqual({ ok: true, reasons: [] });
});

test("job-local tool artifact refuses missing pin, wrong version, blank metadata, and invalid sha256 digests", () => {
  const blankName = validateJobLocalToolArtifact({ ...validToolArtifact(), name: " " }, LOCK_TOOLS);
  expect(blankName).toEqual({ ok: false, reasons: ["tool-artifact: name is required"] });
  const blankVersion = validateJobLocalToolArtifact({ ...validToolArtifact(), version: " " }, LOCK_TOOLS);
  expect(blankVersion).toEqual({ ok: false, reasons: ["tool-artifact: version is required"] });
  const cases: [Partial<JobLocalToolArtifact>, string][] = [
    [{ name: "unknown" }, "no reviewed pin"],
    [{ version: "0.69.4" }, "does not match reviewed lock pin"],
    [{ archiveSha256: "abc" }, "archiveSha256"],
    [{ archiveSha256: `!${SHA256_ARCHIVE}` }, "archiveSha256"],
    [{ archiveSha256: `${SHA256_ARCHIVE}!` }, "archiveSha256"],
    [{ archiveSha256: "A".repeat(64) }, "archiveSha256"],
    [{ binarySha256: "xyz" }, "binarySha256"],
    [{ modifiesHostOrImage: true }, "global host modification or image rebuild"],
  ];
  for (const [patch, expected] of cases) {
    const result = validateJobLocalToolArtifact({ ...validToolArtifact(), ...patch }, LOCK_TOOLS);
    expect(result.ok).toBe(false);
    expect(result.reasons.join("\n")).toContain(expected);
  }
});

test.each([
  "/usr/local/bin/trivy",
  "/usr/local",
  "/opt/trivy",
  "/usr/bin/trivy",
  "/bin/trivy",
  "/etc/trivy",
  "/usr/share/trivy",
  "/home/runner/tools/trivy",
  "/home",
  "/Users/runner/tools/trivy",
  "/Users",
  "/root/tools/trivy",
  "/root",
  "/var/tmp/trivy",
  "/var",
  "/",
  "~/.local/bin/trivy",
  "~/setup-pnpm",
  "$HOME/.local/trivy",
  `${"$"}{HOME}/.local/trivy`,
  "relative/tools/trivy",
  "/tmp/other/trivy",
  "/runner/_work/_temp",
  "/runner/_work",
  "/runner/_work/_temp/../usr/local/bin",
  "/runner/_work/_temp\\trivy",
  "/runner/_work/_temp_evil/trivy",
  " ",
])("job-local tool artifact refuses unsafe or non-job-local destination %s", (destDir) => {
  const result = validateJobLocalToolArtifact({ ...validToolArtifact(), destDir }, LOCK_TOOLS);
  expect(result.ok).toBe(false);
  expect(result.reasons.join("\n")).toContain("destDir");
});

test("job-local tool artifact enforces exact destDir traversal, host-prefix, and token-safety reasons", () => {
  const exactCases: [Partial<JobLocalToolArtifact>, string][] = [
    [{ destDir: "../outside" }, "without traversal"],
    [{ destDir: "/runner/_work/_temp/a/b/.." }, "without traversal"],
    [{ destDir: "/runner/_work/_temp/a\\b" }, "without traversal"],
    [{ destDir: "/runner/_work/_temp/a\nb" }, "without traversal"],
    [{ destDir: "/runner/_work/_temp/a\0b" }, "without traversal"],
    [{ runnerTempDir: "/runner/_work/\0_temp", destDir: "/runner/_work/_temp/a" }, "safe job-local temp path"],
    [{ destDir: "/usr/local/bin/trivy" }, "global host or home directory"],
    [{ destDir: "relative/tools/trivy" }, "global host or home directory"],
    [{ runnerTempDir: "/root", destDir: "/root/trivy" }, "runnerTempDir must be an absolute job-owned temp path"],
    [{ runnerTempDir: "/opt", destDir: "/opt/trivy" }, "runnerTempDir must be an absolute job-owned temp path"],
  ];
  for (const [patch, expected] of exactCases) {
    const result = validateJobLocalToolArtifact({ ...validToolArtifact(), ...patch }, LOCK_TOOLS);
    expect(result.ok, expected).toBe(false);
    expect(result.reasons.join("\n"), expected).toContain(expected);
  }
});

test("job-local tool artifact refuses unsafe runnerTempDir and runner.temp expression escapes", () => {
  const cases: Partial<JobLocalToolArtifact>[] = [
    { runnerTempDir: "/usr/local", destDir: "/usr/local/tools/trivy" },
    { runnerTempDir: "/home/runner", destDir: "/home/runner/trivy" },
    { runnerTempDir: "/Users/runner", destDir: "/Users/runner/trivy" },
    { runnerTempDir: "/root", destDir: "/root/trivy" },
    { runnerTempDir: "/var/tmp", destDir: "/var/tmp/trivy" },
    { runnerTempDir: "/", destDir: "/tools/trivy" },
    { runnerTempDir: "relative/temp", destDir: "relative/temp/trivy" },
    { runnerTempDir: "/runner/../tmp", destDir: "/tmp/trivy" },
    { runnerTempDir: "/runner\\_temp", destDir: "/runner/_temp/trivy" },
    { runnerTempDir: " ", destDir: "/runner/_temp/trivy" },
    { runnerTempDir: RUNNER_TEMP_EXPR, destDir: "/tmp/trivy" },
    { runnerTempDir: RUNNER_TEMP_EXPR, destDir: `${RUNNER_TEMP_EXPR}/` },
    { runnerTempDir: RUNNER_TEMP_EXPR, destDir: `${RUNNER_TEMP_EXPR}//etc/passwd` },
    { runnerTempDir: RUNNER_TEMP_EXPR, destDir: `${RUNNER_TEMP_EXPR}/../outside` },
    { runnerTempDir: RUNNER_TEMP_EXPR, destDir: `${RUNNER_TEMP_EXPR}/${"$"}{{ env.EVIL }}` },
    { runnerTempDir: RUNNER_TEMP_EXPR, destDir: `${RUNNER_TEMP_EXPR}/tools$(whoami)` },
    { runnerTempDir: RUNNER_TEMP_EXPR, destDir: `${RUNNER_TEMP_EXPR}/tools\`id\`` },
    { runnerTempDir: RUNNER_TEMP_EXPR, destDir: `${RUNNER_TEMP_EXPR}/tools"bad"` },
    { runnerTempDir: RUNNER_TEMP_EXPR, destDir: `${RUNNER_TEMP_EXPR}/tools'bad'` },
    { runnerTempDir: RUNNER_TEMP_EXPR, destDir: `${RUNNER_TEMP_EXPR}/tools dir` },
    { runnerTempDir: RUNNER_TEMP_EXPR, destDir: `${RUNNER_TEMP_EXPR}/tools;rm` },
    { runnerTempDir: RUNNER_TEMP_EXPR, destDir: `${RUNNER_TEMP_EXPR}/tools|cat` },
    { runnerTempDir: RUNNER_TEMP_EXPR, destDir: `${RUNNER_TEMP_EXPR}/tools&bg` },
    { runnerTempDir: RUNNER_TEMP_EXPR, destDir: `${RUNNER_TEMP_EXPR}/tools}}` },
  ];
  for (const patch of cases) {
    const result = validateJobLocalToolArtifact({ ...validToolArtifact(), ...patch }, LOCK_TOOLS);
    expect(result.ok).toBe(false);
  }
});

test("job-local tool artifact refuses missing lifecycle suppression flags, negating flags, --force, and unsafe or shell binaries", () => {
  const cases: [string[], string][] = [
    [["pnpm", "install", "--frozen-lockfile", "--ignore-pnpmfile"], "--ignore-scripts"],
    [["pnpm", "install", "--frozen-lockfile", "--ignore-scripts"], "--ignore-pnpmfile"],
    [["pnpm", "install", "--ignore-scripts", "--ignore-pnpmfile"], "--frozen-lockfile"],
    [["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile", "--force"], "--force"],
    [["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile", "-f"], "-f"],
    [["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile", "-F"], "-F"],
    [
      ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile", "--ignore-scripts=false"],
      "--ignore-scripts=false",
    ],
    [
      ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile", "--ignore-scripts=0"],
      "--ignore-scripts=0",
    ],
    [
      [
        "pnpm",
        "install",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--ignore-pnpmfile",
        "--config.ignore-scripts=false",
      ],
      "--config.ignore-scripts=false",
    ],
    [
      [
        "pnpm",
        "install",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--ignore-pnpmfile",
        "--CONFIG.IGNORE-SCRIPTS=FALSE",
      ],
      "--CONFIG.IGNORE-SCRIPTS=FALSE",
    ],
    [
      [
        "pnpm",
        "install",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--ignore-pnpmfile",
        "--config.ignore-pnpmfile=false",
      ],
      "--config.ignore-pnpmfile=false",
    ],
    [
      [
        "pnpm",
        "install",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--ignore-pnpmfile",
        "--config.frozen-lockfile=false",
      ],
      "--config.frozen-lockfile=false",
    ],
    [
      ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile", "--no-frozen-lockfile"],
      "--no-frozen-lockfile",
    ],
    [
      ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile", "--ignore-pnpmfile=false"],
      "--ignore-pnpmfile=false",
    ],
    [
      ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile", "--frozen-lockfile=false"],
      "--frozen-lockfile=false",
    ],
    [
      ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile", "--no-ignore-scripts"],
      "--no-ignore-scripts",
    ],
    [
      ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile", "--no-ignore-pnpmfile"],
      "--no-ignore-pnpmfile",
    ],
    [[], "safe non-shell binary"],
    [["/bin/sh", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"], "safe non-shell binary"],
    [["./pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"], "safe non-shell binary"],
    [["PNPM", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"], "safe non-shell binary"],
    [["pnpm;id", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"], "safe non-shell binary"],
  ];
  for (const [provisionArgv, expected] of cases) {
    const result = validateJobLocalToolArtifact({ ...validToolArtifact(), provisionArgv }, LOCK_TOOLS);
    expect(result.ok, JSON.stringify(provisionArgv)).toBe(false);
    expect(result.reasons.join("\n")).toContain(expected);
  }
  for (const shell of ["sh", "bash", "zsh", "dash", "fish", "cmd", "cmd.exe", "powershell", "pwsh", "pwsh.exe"]) {
    const result = validateJobLocalToolArtifact(
      {
        ...validToolArtifact(),
        provisionArgv: [shell, "-c", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"],
      },
      LOCK_TOOLS,
    );
    expect(result.ok, shell).toBe(false);
    expect(result.reasons.join("\n")).toContain("safe non-shell binary");
  }
});
