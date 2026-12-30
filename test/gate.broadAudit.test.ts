import { describe, expect, test } from "vitest";
import {
  addWorkingDays,
  type BroadAuditAttempt,
  type BroadAuditFinding,
  createMutationCostRecord,
  evaluateBroadAuditApplicability,
  evaluateBroadAuditClock,
  MS_PER_DAY,
  type MutationCostRecordInput,
  summarizeMutationRoi,
} from "../src/gates/broadAudit.ts";

const ACTIVATED_AT = "2026-12-01T00:00:00.000Z";
const HASH_A = "hash-inputs-a";
const HASH_B = "hash-inputs-b";

function plusMs(iso: string, deltaMs: number): Date {
  return new Date(Date.parse(iso) + deltaMs);
}

function makeCostInput(overrides: Partial<MutationCostRecordInput> = {}): MutationCostRecordInput {
  return {
    cohort: "product-pilot",
    prId: "PR-1",
    lane: "normal",
    outcome: "pass",
    wallMs: 12_000,
    workerMs: 24_000,
    phases: {
      startupMs: 1_000,
      dryRunMs: 2_000,
      executionMs: 6_000,
      controlsMs: 1_000,
      replayMs: 500,
      reportingMs: 1_000,
      cleanupMs: 500,
    },
    retries: 0,
    coldOrWarm: "warm",
    queueWaitMs: 3_000,
    humanWaitMs: 60_000,
    humanReviewMinutes: 5,
    signals: {
      uniqueGaps: 1,
      assertionsRetained: 2,
      criticalRegressionsCaught: 0,
      discoveryFailures: 0,
      equivalentCount: 0,
      confirmedTemporalCount: 0,
      infraFailures: 0,
    },
    ...overrides,
  };
}

describe("evaluateBroadAuditApplicability", () => {
  test("skips ordinary daily nightly runs within 7 calendar days before and after first audit", () => {
    const beforeFirst = evaluateBroadAuditApplicability({
      now: plusMs(ACTIVATED_AT, 7 * MS_PER_DAY - 1),
      activatedAt: ACTIVATED_AT,
      currentMainSha: "sha-main-2",
      currentQualityInputsHash: HASH_A,
    });
    expect(beforeFirst).toMatchObject({
      required: false,
      mode: "daily-skip",
      initialization: false,
      targetSha: "sha-main-2",
      compareBaseSha: undefined,
      requiredQualityInputsHash: HASH_A,
    });
    expect(beforeFirst.reason).toContain("daily");

    const afterFirst = evaluateBroadAuditApplicability({
      now: plusMs("2026-12-08T00:00:00.000Z", 7 * MS_PER_DAY - 1),
      activatedAt: ACTIVATED_AT,
      lastAccepted: {
        sha: "sha-audit-1",
        completedAt: "2026-12-08T00:00:00.000Z",
        qualityInputsHash: HASH_A,
      },
      currentMainSha: "sha-main-9",
      currentQualityInputsHash: HASH_A,
    });
    expect(afterFirst).toMatchObject({
      required: false,
      mode: "daily-skip",
      initialization: false,
      targetSha: "sha-main-9",
      compareBaseSha: "sha-audit-1",
      requiredQualityInputsHash: HASH_A,
    });
  });

  test("triggers first-audit initialization at exact 7 calendar days or explicit firstAudit trigger", () => {
    const atSevenDays = evaluateBroadAuditApplicability({
      now: plusMs(ACTIVATED_AT, 7 * MS_PER_DAY),
      activatedAt: ACTIVATED_AT,
      currentMainSha: "sha-main-3",
      currentQualityInputsHash: HASH_A,
    });
    expect(atSevenDays).toMatchObject({
      required: true,
      mode: "first-audit",
      initialization: true,
      profile: "broad",
      targetSha: "sha-main-3",
      compareBaseSha: undefined,
      requiredQualityInputsHash: HASH_A,
      ageDays: 7,
    });

    const explicitFirst = evaluateBroadAuditApplicability({
      now: plusMs(ACTIVATED_AT, 2 * MS_PER_DAY),
      activatedAt: ACTIVATED_AT,
      currentMainSha: "sha-main-1",
      currentQualityInputsHash: HASH_A,
      firstAudit: true,
    });
    expect(explicitFirst).toMatchObject({
      required: true,
      mode: "first-audit",
      initialization: true,
      compareBaseSha: undefined,
    });

    const alreadyInitialized = evaluateBroadAuditApplicability({
      now: plusMs("2026-12-03T00:00:00.000Z", 2 * MS_PER_DAY),
      activatedAt: ACTIVATED_AT,
      lastAccepted: {
        sha: "sha-audit-1",
        completedAt: "2026-12-03T00:00:00.000Z",
        qualityInputsHash: HASH_A,
      },
      currentMainSha: "sha-main-5",
      currentQualityInputsHash: HASH_A,
      firstAudit: true,
    });
    expect(alreadyInitialized.required).toBe(false);
    expect(alreadyInitialized.mode).toBe("daily-skip");
  });

  test("triggers weekly audit at exact 7d and compares currentMainSha against lastAccepted.sha", () => {
    const weekly = evaluateBroadAuditApplicability({
      now: plusMs("2026-12-08T00:00:00.000Z", 7 * MS_PER_DAY),
      activatedAt: ACTIVATED_AT,
      lastAccepted: {
        sha: "sha-last-accepted",
        completedAt: "2026-12-08T00:00:00.000Z",
        qualityInputsHash: HASH_A,
      },
      currentMainSha: "sha-main-latest",
      currentQualityInputsHash: HASH_A,
    });
    expect(weekly).toMatchObject({
      required: true,
      mode: "weekly",
      initialization: false,
      profile: "broad",
      targetSha: "sha-main-latest",
      compareBaseSha: "sha-last-accepted",
      requiredQualityInputsHash: HASH_A,
      ageDays: 7,
    });
  });

  test("binds release acceptance to exact releaseRevision and currentQualityInputsHash", () => {
    const noPrior = evaluateBroadAuditApplicability({
      now: plusMs(ACTIVATED_AT, MS_PER_DAY),
      activatedAt: ACTIVATED_AT,
      currentMainSha: "sha-main-1",
      currentQualityInputsHash: HASH_A,
      releaseRevision: "sha-rel-1",
    });
    expect(noPrior).toMatchObject({
      required: true,
      mode: "release",
      initialization: true,
      targetSha: "sha-rel-1",
      compareBaseSha: undefined,
      requiredQualityInputsHash: HASH_A,
      ageDays: 1,
    });

    const unrelatedWeekly = evaluateBroadAuditApplicability({
      now: plusMs("2026-12-08T00:00:00.000Z", 3_600_000),
      activatedAt: ACTIVATED_AT,
      lastAccepted: {
        sha: "sha-weekly-other",
        completedAt: "2026-12-08T00:00:00.000Z",
        qualityInputsHash: HASH_A,
      },
      currentMainSha: "sha-rel-1",
      currentQualityInputsHash: HASH_A,
      releaseRevision: "sha-rel-1",
    });
    expect(unrelatedWeekly).toMatchObject({
      required: true,
      mode: "release",
      initialization: false,
      targetSha: "sha-rel-1",
      compareBaseSha: "sha-weekly-other",
      requiredQualityInputsHash: HASH_A,
    });
    expect(unrelatedWeekly.reason).toContain("release");

    const mismatchedInputs = evaluateBroadAuditApplicability({
      now: plusMs("2026-12-08T00:00:00.000Z", 3_600_000),
      activatedAt: ACTIVATED_AT,
      lastAccepted: {
        sha: "sha-rel-1",
        completedAt: "2026-12-08T00:00:00.000Z",
        qualityInputsHash: HASH_A,
      },
      currentMainSha: "sha-rel-1",
      currentQualityInputsHash: HASH_B,
      releaseRevision: "sha-rel-1",
    });
    expect(mismatchedInputs).toMatchObject({
      required: true,
      mode: "release",
      targetSha: "sha-rel-1",
      requiredQualityInputsHash: HASH_B,
    });

    const exactReleaseMatch = evaluateBroadAuditApplicability({
      now: plusMs("2026-12-08T00:00:00.000Z", 3_600_000),
      activatedAt: ACTIVATED_AT,
      lastAccepted: {
        sha: "sha-rel-1",
        completedAt: "2026-12-08T00:00:00.000Z",
        qualityInputsHash: HASH_A,
      },
      currentMainSha: "sha-rel-1",
      currentQualityInputsHash: HASH_A,
      releaseRevision: "sha-rel-1",
    });
    expect(exactReleaseMatch).toMatchObject({
      required: false,
      mode: "release",
      initialization: false,
      targetSha: "sha-rel-1",
      compareBaseSha: "sha-rel-1",
      requiredQualityInputsHash: HASH_A,
    });

    const releaseWithModelChange = evaluateBroadAuditApplicability({
      now: plusMs("2026-12-08T00:00:00.000Z", 3_600_000),
      activatedAt: ACTIVATED_AT,
      lastAccepted: {
        sha: "sha-rel-1",
        completedAt: "2026-12-08T00:00:00.000Z",
        qualityInputsHash: HASH_A,
      },
      currentMainSha: "sha-rel-1",
      currentQualityInputsHash: HASH_A,
      releaseRevision: "sha-rel-1",
      measurementModelChanged: true,
    });
    expect(releaseWithModelChange).toMatchObject({
      required: true,
      mode: "release",
      initialization: true,
      compareBaseSha: undefined,
    });
  });

  test("requires fresh broad proof when measurementModelChanged is true", () => {
    const res = evaluateBroadAuditApplicability({
      now: plusMs("2026-12-08T00:00:00.000Z", MS_PER_DAY),
      activatedAt: ACTIVATED_AT,
      lastAccepted: {
        sha: "sha-audit-1",
        completedAt: "2026-12-08T00:00:00.000Z",
        qualityInputsHash: HASH_A,
      },
      currentMainSha: "sha-main-2",
      currentQualityInputsHash: HASH_B,
      measurementModelChanged: true,
    });
    expect(res).toMatchObject({
      required: true,
      mode: "measurement-model-changed",
      initialization: true,
      targetSha: "sha-main-2",
      compareBaseSha: undefined,
      requiredQualityInputsHash: HASH_B,
      ageDays: 1,
    });
  });

  test("evaluateBroadAuditApplicability rejects invalid dates and blank identifiers", () => {
    expect(() =>
      evaluateBroadAuditApplicability({
        now: new Date("not-a-date"),
        activatedAt: ACTIVATED_AT,
        currentMainSha: "sha-1",
        currentQualityInputsHash: HASH_A,
      }),
    ).toThrow(RangeError);
    expect(() =>
      evaluateBroadAuditApplicability({
        now: new Date(ACTIVATED_AT),
        activatedAt: "invalid-iso",
        currentMainSha: "sha-1",
        currentQualityInputsHash: HASH_A,
      }),
    ).toThrow(RangeError);
    expect(() =>
      evaluateBroadAuditApplicability({
        now: new Date(ACTIVATED_AT),
        activatedAt: ACTIVATED_AT,
        currentMainSha: "  ",
        currentQualityInputsHash: HASH_A,
      }),
    ).toThrow(RangeError);
  });

  test("evaluateBroadAuditApplicability rejects a future-dated lastAccepted.completedAt even by 1 ms", () => {
    expect(() =>
      evaluateBroadAuditApplicability({
        now: new Date("2026-12-08T00:00:00.000Z"),
        activatedAt: ACTIVATED_AT,
        lastAccepted: {
          sha: "sha-future",
          completedAt: "2026-12-08T00:00:00.001Z",
          qualityInputsHash: HASH_A,
        },
        currentMainSha: "sha-main-1",
        currentQualityInputsHash: HASH_A,
      }),
    ).toThrow(RangeError);
    expect(() =>
      evaluateBroadAuditApplicability({
        now: new Date("2026-12-08T00:00:00.000Z"),
        activatedAt: ACTIVATED_AT,
        lastAccepted: {
          sha: "sha-rel-1",
          completedAt: "2026-12-18T00:00:00.000Z",
          qualityInputsHash: HASH_A,
        },
        currentMainSha: "sha-rel-1",
        currentQualityInputsHash: HASH_A,
        releaseRevision: "sha-rel-1",
      }),
    ).toThrow(RangeError);
  });

  test("evaluateBroadAuditApplicability accepts lastAccepted.completedAt equal to now", () => {
    const exactNow = evaluateBroadAuditApplicability({
      now: new Date("2026-12-08T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      lastAccepted: {
        sha: "sha-now",
        completedAt: "2026-12-08T00:00:00.000Z",
        qualityInputsHash: HASH_A,
      },
      currentMainSha: "sha-now",
      currentQualityInputsHash: HASH_A,
    });
    expect(exactNow.required).toBe(false);
    expect(exactNow.ageDays).toBe(0);
  });
});

describe("addWorkingDays (Mon–Fri UTC arithmetic)", () => {
  test("addWorkingDays advances Monday plus 2 working days to Wednesday", () => {
    expect(addWorkingDays("2026-12-07T10:30:00.000Z", 2).toISOString()).toBe("2026-12-09T10:30:00.000Z");
  });

  test("addWorkingDays advances Wednesday plus 2 working days to Friday", () => {
    expect(addWorkingDays("2026-12-09T10:30:00.000Z", 2).toISOString()).toBe("2026-12-11T10:30:00.000Z");
  });

  test("addWorkingDays advances Thursday plus 2 working days across the weekend to Monday", () => {
    expect(addWorkingDays("2026-12-10T10:30:00.000Z", 2).toISOString()).toBe("2026-12-14T10:30:00.000Z");
  });

  test("addWorkingDays advances Friday plus 2 working days across the weekend to Tuesday", () => {
    expect(addWorkingDays("2026-12-11T10:30:00.000Z", 2).toISOString()).toBe("2026-12-15T10:30:00.000Z");
  });

  test("addWorkingDays advances Saturday plus 2 working days to Tuesday", () => {
    expect(addWorkingDays("2026-12-12T10:30:00.000Z", 2).toISOString()).toBe("2026-12-15T10:30:00.000Z");
  });

  test("addWorkingDays advances Saturday plus 6 working days across the next weekend to the second Monday", () => {
    expect(addWorkingDays("2026-12-12T10:30:00.000Z", 6).toISOString()).toBe("2026-12-21T10:30:00.000Z");
  });

  test("addWorkingDays advances Sunday plus 2 working days to Tuesday", () => {
    expect(addWorkingDays("2026-12-13T10:30:00.000Z", 2).toISOString()).toBe("2026-12-15T10:30:00.000Z");
  });

  test("addWorkingDays preserves a Date input unchanged when adding 0 working days", () => {
    expect(addWorkingDays(new Date("2026-12-07T10:30:00.500Z"), 0).toISOString()).toBe("2026-12-07T10:30:00.500Z");
  });

  test("addWorkingDays leaves Saturday unchanged when adding 0 working days", () => {
    expect(addWorkingDays("2026-12-12T10:30:00.000Z", 0).toISOString()).toBe("2026-12-12T10:30:00.000Z");
  });

  test("addWorkingDays leaves Sunday unchanged when adding 0 working days", () => {
    expect(addWorkingDays("2026-12-13T10:30:00.000Z", 0).toISOString()).toBe("2026-12-13T10:30:00.000Z");
  });

  test("rejects negative or non-integer working days and invalid timestamps", () => {
    expect(() => addWorkingDays("2026-12-07T10:30:00.000Z", -1)).toThrow(RangeError);
    expect(() => addWorkingDays("2026-12-07T10:30:00.000Z", 1.5)).toThrow(RangeError);
    expect(() => addWorkingDays("bad-date", 2)).toThrow(RangeError);
  });
});

describe("evaluateBroadAuditClock", () => {
  const approvers = ["r3dlex"];

  const nonResettingBroadAuditAttempts: BroadAuditAttempt[] = [
    {
      id: "a-fail",
      sha: "s1",
      completedAt: "2026-12-10T00:00:00.000Z",
      status: "failed",
      profile: "broad",
      qualityInputsHash: HASH_A,
    },
    {
      id: "a-part",
      sha: "s2",
      completedAt: "2026-12-12T00:00:00.000Z",
      status: "partial",
      profile: "broad",
      qualityInputsHash: HASH_A,
    },
    {
      id: "a-inc",
      sha: "s3",
      completedAt: "2026-12-14T00:00:00.000Z",
      status: "incomplete",
      profile: "broad",
      qualityInputsHash: HASH_A,
    },
    {
      id: "a-unrel",
      sha: "s4",
      completedAt: "2026-12-15T00:00:00.000Z",
      status: "unrelated",
      profile: "broad",
      qualityInputsHash: HASH_A,
    },
    {
      id: "a-prof",
      sha: "s5",
      completedAt: "2026-12-15T06:00:00.000Z",
      status: "accepted",
      profile: "pr-bounded",
      qualityInputsHash: HASH_A,
    },
    {
      id: "a-hash",
      sha: "s6",
      completedAt: "2026-12-15T08:00:00.000Z",
      status: "accepted",
      profile: "broad",
      qualityInputsHash: HASH_B,
    },
    {
      id: "a-future",
      sha: "s7",
      completedAt: "2026-12-20T00:00:00.000Z",
      status: "accepted",
      profile: "broad",
      qualityInputsHash: HASH_A,
    },
  ];

  const recoveredBroadAuditAttempts: BroadAuditAttempt[] = [
    {
      id: "a-new",
      sha: "s-fresh",
      completedAt: "2026-12-16T12:00:00.000Z",
      status: "accepted",
      profile: "broad",
      qualityInputsHash: HASH_A,
    },
    {
      id: "a-fail",
      sha: "s-fail",
      completedAt: "2026-12-15T12:00:00.000Z",
      status: "failed",
      profile: "broad",
      qualityInputsHash: HASH_A,
    },
    {
      id: "a-old",
      sha: "s-old",
      completedAt: "2026-12-02T00:00:00.000Z",
      status: "accepted",
      profile: "broad",
      qualityInputsHash: HASH_A,
    },
  ];

  const freshAttemptAfterOverdue: BroadAuditAttempt[] = [
    {
      id: "a-rec",
      sha: "s-rec",
      completedAt: "2026-12-14T00:00:00.000Z",
      status: "accepted",
      profile: "broad",
      qualityInputsHash: HASH_A,
    },
  ];

  test("enforces 7-day weekly/first-audit overdue and 14-day source-merge stop boundaries", () => {
    const justBefore7d = evaluateBroadAuditClock({
      now: plusMs(ACTIVATED_AT, 7 * MS_PER_DAY - 1),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: [],
      findings: [],
    });
    expect(justBefore7d).toMatchObject({
      firstAuditPending: true,
      firstAuditOverdue: false,
      weeklyOverdue: false,
      sourceMergeBlocked: false,
      blocked: false,
      recovered: false,
      reasons: [],
    });

    const at7d = evaluateBroadAuditClock({
      now: plusMs(ACTIVATED_AT, 7 * MS_PER_DAY),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: [],
      findings: [],
    });
    expect(at7d).toMatchObject({
      firstAuditPending: true,
      firstAuditOverdue: true,
      weeklyOverdue: true,
      sourceMergeBlocked: false,
      blocked: false,
      ageDays: 7,
    });
    expect(at7d.reasons).toEqual(["broad audit exceeded 7-calendar-day weekly deadline"]);

    const justBefore14d = evaluateBroadAuditClock({
      now: plusMs(ACTIVATED_AT, 14 * MS_PER_DAY - 1),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: [],
      findings: [],
    });
    expect(justBefore14d.sourceMergeBlocked).toBe(false);
    expect(justBefore14d.blocked).toBe(false);

    const at14dSource = evaluateBroadAuditClock({
      now: plusMs(ACTIVATED_AT, 14 * MS_PER_DAY),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: [],
      findings: [],
    });
    expect(at14dSource).toMatchObject({
      weeklyOverdue: true,
      sourceMergeBlocked: true,
      docsExempt: false,
      blocked: true,
      recovered: false,
    });
    expect(at14dSource.reasons.join(" ")).toContain("14");
  });

  test("keeps documentation/remediation-preparation PRs allowed during a 14-day source-merge stop", () => {
    const docsPr = evaluateBroadAuditClock({
      now: plusMs(ACTIVATED_AT, 16 * MS_PER_DAY),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: [],
      findings: [],
      targetIsDocsOnly: true,
    });
    expect(docsPr).toMatchObject({
      sourceMergeBlocked: true,
      docsExempt: true,
      blocked: false,
      ageDays: 16,
    });
    expect(docsPr.reasons.join(" ")).toContain("docs-only");
  });

  test("evaluateBroadAuditClock ignores failed, partial, incomplete, wrong-profile, wrong-hash, and future attempts", () => {
    const res = evaluateBroadAuditClock({
      now: new Date("2026-12-16T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: nonResettingBroadAuditAttempts,
      findings: [],
      expectedProfile: "broad",
      expectedQualityInputsHash: HASH_A,
    });
    expect(res.lastAcceptedAt).toBeUndefined();
    expect(res.lastAcceptedSha).toBeUndefined();
    expect(res.sourceMergeBlocked).toBe(true);
    expect(res.blocked).toBe(true);
    expect(res.recovered).toBe(false);
    expect(res.attemptHistory).toHaveLength(7);
    expect(res.nonResettingAttemptIds).toEqual([
      "a-fail",
      "a-part",
      "a-inc",
      "a-unrel",
      "a-prof",
      "a-hash",
      "a-future",
    ]);
  });

  test("evaluateBroadAuditClock accepts an attempt matching expectedQualityInputsHash with completedAt equal to now", () => {
    const exactMatch = evaluateBroadAuditClock({
      now: new Date("2026-12-16T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: [
        ...nonResettingBroadAuditAttempts,
        {
          id: "a-exact",
          sha: "s-exact",
          completedAt: "2026-12-16T00:00:00.000Z",
          status: "accepted",
          profile: "broad",
          qualityInputsHash: HASH_A,
        },
      ],
      findings: [],
      expectedProfile: "broad",
      expectedQualityInputsHash: HASH_A,
    });
    expect(exactMatch.lastAcceptedAt).toBe("2026-12-16T00:00:00.000Z");
    expect(exactMatch.lastAcceptedSha).toBe("s-exact");
    expect(exactMatch.sourceMergeBlocked).toBe(false);
    expect(exactMatch.recovered).toBe(true);
  });

  test("evaluateBroadAuditClock restores freshness after an overdue stretch unless an open critical finding remains", () => {
    const timely = evaluateBroadAuditClock({
      now: new Date("2026-12-06T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: [
        {
          id: "a-1",
          sha: "s1",
          completedAt: "2026-12-05T00:00:00.000Z",
          status: "accepted",
          profile: "broad",
          qualityInputsHash: HASH_A,
        },
      ],
      findings: [],
    });
    expect(timely).toMatchObject({
      lastAcceptedAt: "2026-12-05T00:00:00.000Z",
      lastAcceptedSha: "s1",
      firstAuditPending: false,
      sourceMergeBlocked: false,
      blocked: false,
      recovered: false,
    });

    const recovered = evaluateBroadAuditClock({
      now: new Date("2026-12-17T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: recoveredBroadAuditAttempts,
      findings: [],
    });
    expect(recovered).toMatchObject({
      lastAcceptedAt: "2026-12-16T12:00:00.000Z",
      lastAcceptedSha: "s-fresh",
      sourceMergeBlocked: false,
      blocked: false,
      recovered: true,
    });

    const recoveredFromGapOnly = evaluateBroadAuditClock({
      now: new Date("2026-12-17T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: [
        {
          id: "a-gap",
          sha: "s-gap",
          completedAt: "2026-12-16T00:00:00.000Z",
          status: "accepted",
          profile: "broad",
          qualityInputsHash: HASH_A,
        },
      ],
      findings: [],
    });
    expect(recoveredFromGapOnly.recovered).toBe(true);

    const blockedByCritical = evaluateBroadAuditClock({
      now: new Date("2026-12-17T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: recoveredBroadAuditAttempts,
      findings: [
        {
          id: "crit-1",
          kind: "critical",
          severity: "critical",
          status: "open",
          confirmed: true,
          owner: "r3dlex",
          openedAt: "2026-12-16T12:00:00.000Z",
          contracts: ["receipt-safety"],
        },
      ],
      affectedContracts: ["receipt-safety"],
    });
    expect(blockedByCritical).toMatchObject({
      sourceMergeBlocked: false,
      criticalFindingsBlocking: true,
      blocked: true,
      recovered: false,
    });
    expect(blockedByCritical.reasons.join(" ")).toContain("crit-1");
  });

  test("evaluateBroadAuditClock records recovery after a failed attempt within 7 days including same-timestamp recovery", () => {
    const recoveredFromFailWithin7d = evaluateBroadAuditClock({
      now: new Date("2026-12-05T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: [
        {
          id: "a-fail-early",
          sha: "s-f",
          completedAt: "2026-12-04T00:00:00.000Z",
          status: "failed",
          profile: "broad",
          qualityInputsHash: HASH_A,
        },
        {
          id: "a-ok-early",
          sha: "s-ok",
          completedAt: "2026-12-04T00:00:00.000Z",
          status: "accepted",
          profile: "broad",
          qualityInputsHash: HASH_A,
        },
      ],
      findings: [],
    });
    expect(recoveredFromFailWithin7d.recovered).toBe(true);
  });

  test("evaluateBroadAuditClock does not mark an accepted audit as a recovery because of a later failed attempt", () => {
    const failAfterAccepted = evaluateBroadAuditClock({
      now: new Date("2026-12-06T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: [
        {
          id: "a-ok",
          sha: "s-ok",
          completedAt: "2026-12-04T00:00:00.000Z",
          status: "accepted",
          profile: "broad",
          qualityInputsHash: HASH_A,
        },
        {
          id: "a-fail-later",
          sha: "s-fl",
          completedAt: "2026-12-05T00:00:00.000Z",
          status: "failed",
          profile: "broad",
          qualityInputsHash: HASH_A,
        },
      ],
      findings: [],
    });
    expect(failAfterAccepted.recovered).toBe(false);
  });

  test("evaluateBroadAuditClock distinguishes two timely accepted audits from an exact 7-day overdue-stretch recovery", () => {
    const twoTimelyAccepted = evaluateBroadAuditClock({
      now: new Date("2026-12-11T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: [
        {
          id: "a-1",
          sha: "s1",
          completedAt: "2026-12-05T00:00:00.000Z",
          status: "accepted",
          profile: "broad",
          qualityInputsHash: HASH_A,
        },
        {
          id: "a-2",
          sha: "s2",
          completedAt: "2026-12-10T00:00:00.000Z",
          status: "accepted",
          profile: "broad",
          qualityInputsHash: HASH_A,
        },
      ],
      findings: [],
    });
    expect(twoTimelyAccepted.recovered).toBe(false);

    const exactSevenDayRecovery = evaluateBroadAuditClock({
      now: plusMs(ACTIVATED_AT, 8 * MS_PER_DAY),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: [
        {
          id: "a-7d",
          sha: "s-7d",
          completedAt: plusMs(ACTIVATED_AT, 7 * MS_PER_DAY).toISOString(),
          status: "accepted",
          profile: "broad",
          qualityInputsHash: HASH_A,
        },
      ],
      findings: [],
    });
    expect(exactSevenDayRecovery.recovered).toBe(true);
  });

  test("evaluateBroadAuditClock blocks source merges again and reports no recovery once the recovering audit is older than 14 days", () => {
    const staleAgain = evaluateBroadAuditClock({
      now: new Date("2026-12-31T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: recoveredBroadAuditAttempts,
      findings: [],
    });
    expect(staleAgain).toMatchObject({
      sourceMergeBlocked: true,
      blocked: true,
      recovered: false,
    });
  });

  test("evaluateBroadAuditClock enforces approver ownership and 2-working-day triage deadlines across Friday and Thursday openings", () => {
    const findings: BroadAuditFinding[] = [
      {
        id: "f-within",
        kind: "noncritical-regression",
        severity: "noncritical",
        status: "open",
        owner: "r3dlex",
        openedAt: "2026-12-11T12:00:00.000Z",
      },
      {
        id: "f-overdue",
        kind: "incomplete-audit",
        severity: "noncritical",
        status: "open",
        owner: "r3dlex",
        openedAt: "2026-12-10T12:00:00.000Z",
      },
      {
        id: "f-triaged",
        kind: "missed-audit",
        severity: "noncritical",
        status: "triaged",
        owner: "r3dlex",
        openedAt: "2026-12-08T12:00:00.000Z",
        triagedAt: "2026-12-09T12:00:00.000Z",
      },
      {
        id: "f-bad-owner",
        kind: "noncritical-regression",
        severity: "noncritical",
        status: "open",
        owner: "r3dlex-superman-bot",
        openedAt: "2026-12-14T12:00:00.000Z",
      },
      {
        id: "f-no-owner",
        kind: "missed-audit",
        severity: "noncritical",
        status: "resolved",
        openedAt: "2026-12-07T12:00:00.000Z",
        resolvedAt: "2026-12-08T12:00:00.000Z",
      },
    ];

    const atTueNoon = evaluateBroadAuditClock({
      now: new Date("2026-12-15T12:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: [
        {
          id: "a-1",
          sha: "s1",
          completedAt: "2026-12-14T00:00:00.000Z",
          status: "accepted",
          profile: "broad",
          qualityInputsHash: HASH_A,
        },
      ],
      findings,
    });
    expect(atTueNoon.overdueTriageFindings).toEqual([
      {
        id: "f-overdue",
        kind: "incomplete-audit",
        owner: "r3dlex",
        openedAt: "2026-12-10T12:00:00.000Z",
        dueAt: "2026-12-14T12:00:00.000Z",
      },
    ]);
    expect(atTueNoon.invalidOwnershipFindings.map((f: { id: string }) => f.id)).toEqual(["f-bad-owner", "f-no-owner"]);
    expect(atTueNoon.blocked).toBe(true);
    expect(atTueNoon.recovered).toBe(false);
    expect(atTueNoon.reasons.join(" ")).toContain("f-overdue");
    expect(atTueNoon.reasons.join(" ")).toContain("f-bad-owner");

    const oneMsPastTueNoon = evaluateBroadAuditClock({
      now: new Date("2026-12-15T12:00:00.001Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: [
        {
          id: "a-1",
          sha: "s1",
          completedAt: "2026-12-14T00:00:00.000Z",
          status: "accepted",
          profile: "broad",
          qualityInputsHash: HASH_A,
        },
      ],
      findings,
    });
    expect(oneMsPastTueNoon.overdueTriageFindings.map((f: { id: string }) => f.id)).toEqual(["f-within", "f-overdue"]);
  });

  test("evaluateBroadAuditClock blocks source work and recovery on an ownership violation alone while allowing docs-only PRs", () => {
    const invalidOwnerOnly: BroadAuditFinding[] = [
      {
        id: "f-own",
        kind: "noncritical-regression",
        severity: "noncritical",
        status: "triaged",
        owner: "not-an-approver",
        openedAt: "2026-12-14T00:00:00.000Z",
      },
    ];
    const ownerBlocked = evaluateBroadAuditClock({
      now: new Date("2026-12-15T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: freshAttemptAfterOverdue,
      findings: invalidOwnerOnly,
    });
    expect(ownerBlocked.blocked).toBe(true);
    expect(ownerBlocked.recovered).toBe(false);
    const ownerDocs = evaluateBroadAuditClock({
      now: new Date("2026-12-15T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: freshAttemptAfterOverdue,
      findings: invalidOwnerOnly,
      targetIsDocsOnly: true,
    });
    expect(ownerDocs.blocked).toBe(false);
    expect(ownerDocs.recovered).toBe(false);
  });

  test("evaluateBroadAuditClock blocks source work and recovery on an overdue triage finding alone while allowing docs-only PRs", () => {
    const overdueTriageOnly: BroadAuditFinding[] = [
      {
        id: "f-late",
        kind: "incomplete-audit",
        severity: "noncritical",
        status: "open",
        owner: "r3dlex",
        openedAt: "2026-12-10T12:00:00.000Z",
      },
    ];
    const triageBlocked = evaluateBroadAuditClock({
      now: new Date("2026-12-15T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: freshAttemptAfterOverdue,
      findings: overdueTriageOnly,
    });
    expect(triageBlocked.blocked).toBe(true);
    expect(triageBlocked.recovered).toBe(false);
    const triageDocs = evaluateBroadAuditClock({
      now: new Date("2026-12-15T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: freshAttemptAfterOverdue,
      findings: overdueTriageOnly,
      targetIsDocsOnly: true,
    });
    expect(triageDocs.blocked).toBe(false);
    expect(triageDocs.recovered).toBe(false);
  });

  test("handles scoped, unbounded, resolved, and unconfirmed critical findings", () => {
    const freshAttempt: BroadAuditAttempt[] = [
      {
        id: "a-1",
        sha: "s1",
        completedAt: "2026-12-05T00:00:00.000Z",
        status: "accepted",
        profile: "broad",
        qualityInputsHash: HASH_A,
      },
    ];
    const scopedCritical: BroadAuditFinding = {
      id: "c-scoped",
      kind: "critical",
      severity: "critical",
      status: "triaged",
      confirmed: true,
      owner: "r3dlex",
      openedAt: "2026-12-05T00:00:00.000Z",
      contracts: ["receipt-safety"],
    };

    const unrelatedContract = evaluateBroadAuditClock({
      now: new Date("2026-12-06T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: freshAttempt,
      findings: [scopedCritical],
      affectedContracts: ["path-policy"],
    });
    expect(unrelatedContract.criticalFindingsBlocking).toBe(false);
    expect(unrelatedContract.blocked).toBe(false);
    expect(unrelatedContract.unresolvedCriticalFindings).toEqual(["c-scoped"]);

    const undeclaredContracts = evaluateBroadAuditClock({
      now: new Date("2026-12-06T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: freshAttempt,
      findings: [scopedCritical],
    });
    expect(undeclaredContracts.criticalFindingsBlocking).toBe(true);
    expect(undeclaredContracts.blocked).toBe(true);

    for (const unboundedContracts of [undefined, [], ["*"]] as const) {
      const unboundedFinding: BroadAuditFinding = {
        ...scopedCritical,
        id: "c-unbounded",
        contracts: unboundedContracts ? [...unboundedContracts] : undefined,
      };
      const sourcePr = evaluateBroadAuditClock({
        now: new Date("2026-12-06T00:00:00.000Z"),
        activatedAt: ACTIVATED_AT,
        approvers,
        attempts: freshAttempt,
        findings: [unboundedFinding],
        affectedContracts: ["path-policy"],
      });
      expect(sourcePr.criticalFindingsBlocking).toBe(true);
      expect(sourcePr.blocked).toBe(true);

      const docsPr = evaluateBroadAuditClock({
        now: new Date("2026-12-06T00:00:00.000Z"),
        activatedAt: ACTIVATED_AT,
        approvers,
        attempts: freshAttempt,
        findings: [unboundedFinding],
        targetIsDocsOnly: true,
      });
      expect(docsPr.criticalFindingsBlocking).toBe(false);
      expect(docsPr.blocked).toBe(false);
    }

    const overlappingMultiContract = evaluateBroadAuditClock({
      now: new Date("2026-12-06T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: freshAttempt,
      findings: [scopedCritical],
      affectedContracts: ["path-policy", "receipt-safety"],
    });
    expect(overlappingMultiContract.criticalFindingsBlocking).toBe(true);
    expect(overlappingMultiContract.blocked).toBe(true);

    const nonBlockingCriticals = evaluateBroadAuditClock({
      now: new Date("2026-12-06T00:00:00.000Z"),
      activatedAt: ACTIVATED_AT,
      approvers,
      attempts: freshAttempt,
      findings: [
        { ...scopedCritical, id: "c-resolved", status: "resolved", resolvedAt: "2026-12-05T12:00:00.000Z" },
        { ...scopedCritical, id: "c-unconfirmed", confirmed: false },
        {
          ...scopedCritical,
          id: "nc-confirmed",
          kind: "noncritical-regression",
          severity: "noncritical",
          confirmed: true,
        },
      ],
      affectedContracts: ["receipt-safety"],
    });
    expect(nonBlockingCriticals.criticalFindingsBlocking).toBe(false);
    expect(nonBlockingCriticals.unresolvedCriticalFindings).toEqual([]);
    expect(nonBlockingCriticals.blocked).toBe(false);
  });
});

describe("createMutationCostRecord and summarizeMutationRoi", () => {
  test("validates phase sums, non-negative numbers, and preserves failed and slow attempts", () => {
    const ok = createMutationCostRecord(makeCostInput());
    expect(ok.phaseSumMs).toBe(12_000);
    expect(ok.startupDryRunFraction).toBeCloseTo(0.25, 6);

    const zeroWall = createMutationCostRecord(
      makeCostInput({
        outcome: "n/a",
        wallMs: 0,
        workerMs: 0,
        phases: {
          startupMs: 0,
          dryRunMs: 0,
          executionMs: 0,
          controlsMs: 0,
          replayMs: 0,
          reportingMs: 0,
          cleanupMs: 0,
        },
      }),
    );
    expect(zeroWall.startupDryRunFraction).toBe(0);

    const slowFail = createMutationCostRecord(makeCostInput({ lane: "slow", outcome: "fail", retries: 2 }));
    expect(slowFail.lane).toBe("slow");
    expect(slowFail.outcome).toBe("fail");
    expect(slowFail.retries).toBe(2);

    expect(() => createMutationCostRecord(makeCostInput({ prId: "   " }))).toThrow(RangeError);
    expect(() => createMutationCostRecord(makeCostInput({ wallMs: 11_999 }))).toThrow(RangeError);
    expect(() => createMutationCostRecord(makeCostInput({ wallMs: Number.NaN }))).toThrow(RangeError);
    expect(() => createMutationCostRecord(makeCostInput({ wallMs: Number.POSITIVE_INFINITY }))).toThrow(RangeError);
    expect(() => createMutationCostRecord(makeCostInput({ workerMs: -1 }))).toThrow(RangeError);
    expect(() => createMutationCostRecord(makeCostInput({ queueWaitMs: -1 }))).toThrow(RangeError);
    expect(() => createMutationCostRecord(makeCostInput({ humanWaitMs: -1 }))).toThrow(RangeError);
    expect(() => createMutationCostRecord(makeCostInput({ humanReviewMinutes: -1 }))).toThrow(RangeError);
    expect(() => createMutationCostRecord(makeCostInput({ retries: 1.5 }))).toThrow(RangeError);
    expect(() =>
      createMutationCostRecord(
        makeCostInput({
          phases: { ...makeCostInput().phases, cleanupMs: -1 },
        }),
      ),
    ).toThrow(RangeError);
    expect(() =>
      createMutationCostRecord(
        makeCostInput({
          signals: { ...makeCostInput().signals, uniqueGaps: -1 },
        }),
      ),
    ).toThrow(RangeError);
  });

  test("strictly separates preparation records from product-pilot metrics and excludes n/a PRs", () => {
    const records = [
      createMutationCostRecord(
        makeCostInput({
          cohort: "preparation",
          prId: "PREP-1",
          lane: "slow",
          outcome: "infra-fail",
          wallMs: 999_000,
          signals: { ...makeCostInput().signals, infraFailures: 3, uniqueGaps: 99 },
        }),
      ),
      createMutationCostRecord(
        makeCostInput({
          cohort: "preparation",
          prId: "PREP-BROAD",
          lane: "broad",
          outcome: "pass",
          wallMs: 500_000,
        }),
      ),
      createMutationCostRecord(
        makeCostInput({
          cohort: "product-pilot",
          prId: "PR-NA",
          lane: "normal",
          outcome: "n/a",
          wallMs: 0,
          phases: {
            startupMs: 0,
            dryRunMs: 0,
            executionMs: 0,
            controlsMs: 0,
            replayMs: 0,
            reportingMs: 0,
            cleanupMs: 0,
          },
        }),
      ),
      createMutationCostRecord(
        makeCostInput({
          cohort: "product-pilot",
          prId: "PR-1",
          lane: "normal",
          outcome: "pass",
          wallMs: 10_000,
          phases: {
            startupMs: 1_000,
            dryRunMs: 1_000,
            executionMs: 5_000,
            controlsMs: 1_000,
            replayMs: 500,
            reportingMs: 1_000,
            cleanupMs: 500,
          },
          coldOrWarm: "cold",
        }),
      ),
      createMutationCostRecord(
        makeCostInput({
          cohort: "product-pilot",
          prId: "PR-1",
          lane: "slow",
          outcome: "n/a",
          wallMs: 0,
          phases: {
            startupMs: 0,
            dryRunMs: 0,
            executionMs: 0,
            controlsMs: 0,
            replayMs: 0,
            reportingMs: 0,
            cleanupMs: 0,
          },
        }),
      ),
    ];

    const summary = summarizeMutationRoi(records, { activationDate: ACTIVATED_AT });
    expect(summary.preparationCount).toBe(2);
    expect(summary.pilotSummary).toMatchObject({
      activationDate: ACTIVATED_AT,
      mutationBearingAttemptCount: 1,
      mutationBearingPrCount: 1,
      excludedNaPrCount: 1,
      slowLanePrCount: 0,
      slowLanePrRate: 0,
      infraFailurePrCount: 0,
      infraFailurePrRate: 0,
      coldAttempts: 1,
      warmAttempts: 0,
      normalLaneLatency: { p95Ms: 10_000, sampleSize: 1, calibrated: false },
      allPrLatency: { p95Ms: 10_000, sampleSize: 1, calibrated: false },
      broadAuditMarginalValue: "unmeasured",
    });
    expect(summary.pilotSummary.signals.uniqueGaps).toBe(1);
    expect(summary.pilotSummary.reviewTriggers.reviewTriggered).toBe(false);
  });

  test("summarizeMutationRoi deduplicates slow-lane and infra-failure rates per PR, aggregates signals and costs, and triggers review above 5 percent infra failure", () => {
    const records = [
      ...Array.from({ length: 8 }, (_, idx) =>
        createMutationCostRecord(
          makeCostInput({
            prId: `PR-${idx + 1}`,
            lane: "normal",
            outcome: idx === 7 ? "fail" : "pass",
            wallMs: 10_000 + idx * 500,
            phases: {
              startupMs: 1_000,
              dryRunMs: 1_000,
              executionMs: 5_000,
              controlsMs: 1_000,
              replayMs: 500,
              reportingMs: 1_000,
              cleanupMs: 500,
            },
            coldOrWarm: idx % 2 === 0 ? "cold" : "warm",
          }),
        ),
      ),
      createMutationCostRecord(
        makeCostInput({
          prId: "PR-9",
          lane: "normal",
          outcome: "deferred",
          wallMs: 5_000,
          phases: {
            startupMs: 1_000,
            dryRunMs: 1_000,
            executionMs: 1_000,
            controlsMs: 500,
            replayMs: 500,
            reportingMs: 500,
            cleanupMs: 500,
          },
        }),
      ),
      createMutationCostRecord(
        makeCostInput({ prId: "PR-9", lane: "slow", outcome: "fail", wallMs: 120_000, retries: 1 }),
      ),
      createMutationCostRecord(
        makeCostInput({ prId: "PR-9", lane: "slow", outcome: "pass", wallMs: 180_000, retries: 1 }),
      ),
      createMutationCostRecord(
        makeCostInput({
          prId: "PR-10",
          lane: "normal",
          outcome: "infra-fail",
          wallMs: 12_000,
          signals: { ...makeCostInput().signals, infraFailures: 1, discoveryFailures: 1 },
        }),
      ),
      createMutationCostRecord(
        makeCostInput({
          prId: "PR-10",
          lane: "normal",
          outcome: "infra-fail",
          wallMs: 13_000,
          signals: { ...makeCostInput().signals, infraFailures: 1 },
        }),
      ),
      createMutationCostRecord(
        makeCostInput({
          prId: "PR-10",
          lane: "normal",
          outcome: "pass",
          wallMs: 13_000,
          signals: {
            ...makeCostInput().signals,
            equivalentCount: 2,
            confirmedTemporalCount: 1,
            criticalRegressionsCaught: 1,
          },
        }),
      ),
    ];

    const summary = summarizeMutationRoi(records);
    const pilot = summary.pilotSummary;
    expect(pilot.mutationBearingPrCount).toBe(10);
    expect(pilot.slowLanePrCount).toBe(1);
    expect(pilot.slowLanePrRate).toBeCloseTo(0.1, 6);
    expect(pilot.infraFailurePrCount).toBe(1);
    expect(pilot.infraFailurePrRate).toBeCloseTo(0.1, 6);
    expect(pilot.normalLaneLatency).toEqual({
      p95Ms: 13_500,
      p99Ms: 13_500,
      sampleSize: 12,
      calibrated: true,
      highLoadP99Ms: undefined,
      highLoadSampleSize: 0,
      highLoadCalibrated: false,
      missingLoadCount: 12,
      timedOutCount: 0,
    });
    expect(pilot.allPrLatency).toEqual({
      p95Ms: 180_000,
      p99Ms: 180_000,
      sampleSize: 14,
      calibrated: true,
      highLoadP99Ms: undefined,
      highLoadSampleSize: 0,
      highLoadCalibrated: false,
      missingLoadCount: 14,
      timedOutCount: 0,
    });
    expect(pilot.reviewTriggers).toEqual({
      normalP95Exceeded: false,
      slowLaneIncidenceExceeded: false,
      infraFailureIncidenceExceeded: true,
      reviewTriggered: true,
      reasons: ["infra-failure-incidence-exceeded"],
    });
    expect(pilot.signals).toEqual({
      uniqueGaps: 14,
      assertionsRetained: 28,
      criticalRegressionsCaught: 1,
      discoveryFailures: 1,
      equivalentCount: 2,
      confirmedTemporalCount: 1,
      infraFailures: 2,
    });
    expect(pilot.coldAttempts).toBe(4);
    expect(pilot.warmAttempts).toBe(10);
    expect(pilot.costs.totalWallMs).toBe(437_000);
    expect(pilot.costs.totalWorkerMs).toBe(336_000);
    expect(pilot.costs.totalQueueWaitMs).toBe(42_000);
    expect(pilot.costs.totalExecutionMs).toBe(71_000);
    expect(pilot.costs.totalHumanWaitMs).toBe(840_000);
    expect(pilot.costs.totalHumanReviewMinutes).toBe(70);
    expect(pilot.costs.totalRetries).toBe(2);
    expect(pilot.costs.averageStartupDryRunFraction).toBeGreaterThan(0);
    expect(pilot.costs.averageStartupDryRunFraction).toBeLessThan(1);
  });

  test("summarizeMutationRoi enforces the 4-vs-5 PR calibration boundary and counts deferred-only slow and signal-only infra-fail PRs", () => {
    const fivePrs = [
      ...Array.from({ length: 3 }, (_, idx) =>
        createMutationCostRecord(makeCostInput({ prId: `C-${idx + 1}`, wallMs: 12_000 })),
      ),
      createMutationCostRecord(makeCostInput({ prId: "C-4", lane: "normal", outcome: "deferred", wallMs: 12_000 })),
      createMutationCostRecord(
        makeCostInput({
          prId: "C-5",
          lane: "normal",
          outcome: "fail",
          wallMs: 12_000,
          signals: { ...makeCostInput().signals, infraFailures: 1 },
        }),
      ),
    ];
    expect(summarizeMutationRoi(fivePrs.slice(0, 4)).pilotSummary.normalLaneLatency.calibrated).toBe(false);
    const fiveSummary = summarizeMutationRoi(fivePrs).pilotSummary;
    expect(fiveSummary.normalLaneLatency.calibrated).toBe(true);
    expect(fiveSummary.slowLanePrCount).toBe(1);
    expect(fiveSummary.infraFailurePrCount).toBe(1);
    expect(fiveSummary.costs.averageStartupDryRunFraction).toBeCloseTo(0.25, 6);
  });

  test("summarizeMutationRoi does not trigger review at exact 5 percent infra-fail, 10 percent slow-lane, and 15s normal p95 boundaries", () => {
    const atBoundary = Array.from({ length: 20 }, (_, i) =>
      createMutationCostRecord(
        makeCostInput({
          prId: `PR-${i + 1}`,
          lane: i < 2 ? "slow" : "normal",
          outcome: i === 2 ? "infra-fail" : "pass",
          wallMs: 15_000,
        }),
      ),
    );
    const boundaryRes = summarizeMutationRoi(atBoundary).pilotSummary.reviewTriggers;
    expect(boundaryRes).toEqual({
      normalP95Exceeded: false,
      slowLaneIncidenceExceeded: false,
      infraFailureIncidenceExceeded: false,
      reviewTriggered: false,
      reasons: [],
    });
  });

  test("summarizeMutationRoi triggers all three review flags once normal p95, slow-lane rate, and infra-failure rate exceed their thresholds", () => {
    const exceeded = Array.from({ length: 10 }, (_, i) =>
      createMutationCostRecord(
        makeCostInput({
          prId: `PR-${i + 1}`,
          lane: i < 2 ? "slow" : "normal",
          outcome: i === 2 ? "infra-fail" : "pass",
          wallMs: i === 9 ? 15_001 : 10_000,
          phases: {
            startupMs: 1_000,
            dryRunMs: 1_000,
            executionMs: 5_000,
            controlsMs: 1_000,
            replayMs: 500,
            reportingMs: 1_000,
            cleanupMs: 500,
          },
        }),
      ),
    );
    expect(summarizeMutationRoi(exceeded).pilotSummary.reviewTriggers).toEqual({
      normalP95Exceeded: true,
      slowLaneIncidenceExceeded: true,
      infraFailureIncidenceExceeded: true,
      reviewTriggered: true,
      reasons: ["normal-p95-exceeded", "slow-lane-incidence-exceeded", "infra-failure-incidence-exceeded"],
    });
  });

  test("reports broadAuditMarginalValue as unmeasured without accepted pilot broad audit, and measured once accepted", () => {
    const empty = summarizeMutationRoi([]);
    expect("activationDate" in empty.pilotSummary).toBe(false);
    expect(empty.pilotSummary.broadAuditMarginalValue).toBe("unmeasured");
    expect(empty.pilotSummary.normalLaneLatency).toEqual({
      p95Ms: undefined,
      p99Ms: undefined,
      sampleSize: 0,
      calibrated: false,
      highLoadP99Ms: undefined,
      highLoadSampleSize: 0,
      highLoadCalibrated: false,
      missingLoadCount: 0,
      timedOutCount: 0,
    });
    expect(empty.pilotSummary.slowLanePrRate).toBe(0);
    expect(empty.pilotSummary.infraFailurePrRate).toBe(0);
    expect(empty.pilotSummary.reviewTriggers.reviewTriggered).toBe(false);
    expect(empty.pilotSummary.costs.averageStartupDryRunFraction).toBe(0);

    const failedBroadOnly = summarizeMutationRoi([
      createMutationCostRecord(makeCostInput({ prId: "AUDIT-1", lane: "broad", outcome: "fail", wallMs: 300_000 })),
    ]);
    expect(failedBroadOnly.pilotSummary.broadAuditMarginalValue).toBe("unmeasured");

    const measured = summarizeMutationRoi([
      createMutationCostRecord(
        makeCostInput({
          prId: "AUDIT-1",
          lane: "broad",
          outcome: "fail",
          wallMs: 100_000,
          workerMs: 200_000,
          humanReviewMinutes: 10,
          signals: { ...makeCostInput().signals, uniqueGaps: 0, assertionsRetained: 0, criticalRegressionsCaught: 0 },
        }),
      ),
      createMutationCostRecord(
        makeCostInput({
          prId: "AUDIT-2",
          lane: "broad",
          outcome: "pass",
          wallMs: 600_000,
          workerMs: 1_200_000,
          humanReviewMinutes: 25,
          signals: { ...makeCostInput().signals, uniqueGaps: 4, assertionsRetained: 6, criticalRegressionsCaught: 2 },
        }),
      ),
    ]);
    expect(measured.pilotSummary.mutationBearingPrCount).toBe(0);
    expect(measured.pilotSummary.mutationBearingAttemptCount).toBe(0);
    expect(measured.pilotSummary.broadAuditMarginalValue).toEqual({
      acceptedAudits: 1,
      uniqueGaps: 4,
      assertionsRetained: 6,
      criticalRegressionsCaught: 2,
      totalWallMs: 700_000,
      totalWorkerMs: 1_400_000,
      totalHumanReviewMinutes: 35,
    });
  });

  test("validates finite nonnegative normalizedLoad and boolean timedOut with backward-compatible defaults", () => {
    const omitted = createMutationCostRecord(makeCostInput());
    expect(omitted.normalizedLoad).toBeUndefined();
    expect(Object.hasOwn(omitted, "normalizedLoad")).toBe(false);
    expect(omitted.timedOut).toBe(false);
    expect(omitted.wallMs).toBe(12_000);
    expect(omitted.phaseSumMs).toBe(12_000);

    const zeroLoad = createMutationCostRecord(makeCostInput({ normalizedLoad: -0, timedOut: false }));
    expect(Object.is(zeroLoad.normalizedLoad, 0)).toBe(true);
    expect(zeroLoad.timedOut).toBe(false);

    const boundaryLoad = createMutationCostRecord(
      makeCostInput({ normalizedLoad: 1, timedOut: true, outcome: "fail", wallMs: 25_000 }),
    );
    expect(boundaryLoad.normalizedLoad).toBe(1);
    expect(boundaryLoad.timedOut).toBe(true);
    expect(boundaryLoad.wallMs).toBe(25_000);

    expect(() => createMutationCostRecord(makeCostInput({ normalizedLoad: -0.001 }))).toThrow(RangeError);
    expect(() => createMutationCostRecord(makeCostInput({ normalizedLoad: Number.NaN }))).toThrow(RangeError);
    expect(() => createMutationCostRecord(makeCostInput({ normalizedLoad: Number.POSITIVE_INFINITY }))).toThrow(
      RangeError,
    );
    expect(() => createMutationCostRecord(makeCostInput({ normalizedLoad: Number.NEGATIVE_INFINITY }))).toThrow(
      RangeError,
    );
    expect(() => createMutationCostRecord(makeCostInput({ normalizedLoad: "1" as unknown as number }))).toThrow(
      RangeError,
    );
    expect(() => createMutationCostRecord(makeCostInput({ timedOut: "true" as unknown as boolean }))).toThrow(
      RangeError,
    );
    expect(() => createMutationCostRecord(makeCostInput({ timedOut: 1 as unknown as boolean }))).toThrow(RangeError);
    expect(() =>
      createMutationCostRecord(makeCostInput({ wallMs: 11_999, normalizedLoad: 1, timedOut: true })),
    ).toThrow(RangeError);
  });

  test("computes nearest-rank p99Ms and highLoadP99Ms over 100 samples, respecting load == 1, missing load, outcomes, and calibration", () => {
    const hundredNormal = Array.from({ length: 100 }, (_, idx) => {
      const rank = ((idx * 37) % 100) + 1;
      const wallMs = 12_000 + rank * 1_000;
      const normalizedLoad =
        rank === 100 ? 2.5 : rank === 99 ? 1.5 : rank === 98 ? 1 : rank === 97 ? 0.999 : rank <= 3 ? undefined : 0.4;
      const outcome = rank === 100 ? "fail" : rank === 97 ? "infra-fail" : "pass";
      const timedOut = rank === 100 || rank === 50;
      return createMutationCostRecord(
        makeCostInput({
          prId: `P99-${rank}`,
          lane: "normal",
          outcome,
          wallMs,
          normalizedLoad,
          timedOut,
        }),
      );
    });

    const excluded = [
      createMutationCostRecord(
        makeCostInput({
          prId: "PR-NA",
          lane: "normal",
          outcome: "n/a",
          wallMs: 999_000,
          normalizedLoad: 4,
          timedOut: true,
          phases: {
            startupMs: 0,
            dryRunMs: 0,
            executionMs: 0,
            controlsMs: 0,
            replayMs: 0,
            reportingMs: 0,
            cleanupMs: 0,
          },
        }),
      ),
      createMutationCostRecord(
        makeCostInput({
          cohort: "preparation",
          prId: "PREP-IGNORED",
          lane: "normal",
          outcome: "fail",
          wallMs: 888_000,
          normalizedLoad: 4,
          timedOut: true,
        }),
      ),
      createMutationCostRecord(
        makeCostInput({
          prId: "BROAD-IGNORED",
          lane: "broad",
          outcome: "fail",
          wallMs: 777_000,
          normalizedLoad: 4,
          timedOut: true,
        }),
      ),
    ];

    const slowTimedOut = createMutationCostRecord(
      makeCostInput({
        prId: "SLOW-1",
        lane: "slow",
        outcome: "fail",
        wallMs: 500_000,
        normalizedLoad: 1.25,
        timedOut: true,
      }),
    );

    const summary = summarizeMutationRoi([...hundredNormal, ...excluded, slowTimedOut]).pilotSummary;
    expect(summary.normalLaneLatency).toEqual({
      p95Ms: 12_000 + 95 * 1_000,
      p99Ms: 12_000 + 99 * 1_000,
      sampleSize: 100,
      calibrated: true,
      highLoadP99Ms: 12_000 + 100 * 1_000,
      highLoadSampleSize: 3,
      highLoadCalibrated: false,
      missingLoadCount: 3,
      timedOutCount: 2,
    });
    expect(summary.allPrLatency).toEqual({
      p95Ms: 12_000 + 96 * 1_000,
      p99Ms: 12_000 + 100 * 1_000,
      sampleSize: 101,
      calibrated: true,
      highLoadP99Ms: 500_000,
      highLoadSampleSize: 4,
      highLoadCalibrated: false,
      missingLoadCount: 3,
      timedOutCount: 3,
    });

    const hundredHighLoad = Array.from({ length: 100 }, (_, idx) => {
      const rank = 100 - idx;
      return createMutationCostRecord(
        makeCostInput({
          prId: `HL-${rank}`,
          lane: "normal",
          outcome: rank === 99 ? "fail" : "pass",
          wallMs: 12_000 + rank * 100,
          normalizedLoad: rank === 1 ? 1 : 1 + rank * 0.01,
          timedOut: rank === 99,
        }),
      );
    });
    const highLoadSummary = summarizeMutationRoi(hundredHighLoad).pilotSummary.normalLaneLatency;
    expect(highLoadSummary).toEqual({
      p95Ms: 12_000 + 95 * 100,
      p99Ms: 12_000 + 99 * 100,
      sampleSize: 100,
      calibrated: true,
      highLoadP99Ms: 12_000 + 99 * 100,
      highLoadSampleSize: 100,
      highLoadCalibrated: true,
      missingLoadCount: 0,
      timedOutCount: 1,
    });

    const fourHighLoad = Array.from({ length: 5 }, (_, idx) =>
      createMutationCostRecord(
        makeCostInput({
          prId: `CAL-${idx + 1}`,
          wallMs: 12_000 + idx * 1_000,
          normalizedLoad: idx === 0 ? 0.99 : 1,
        }),
      ),
    );
    const cal4 = summarizeMutationRoi(fourHighLoad).pilotSummary.normalLaneLatency;
    expect(cal4.calibrated).toBe(true);
    expect(cal4.highLoadSampleSize).toBe(4);
    expect(cal4.highLoadCalibrated).toBe(false);

    const fiveHighLoad = [
      ...fourHighLoad.slice(1),
      createMutationCostRecord(makeCostInput({ prId: "CAL-5", wallMs: 20_000, normalizedLoad: 1 })),
    ];
    const cal5 = summarizeMutationRoi(fiveHighLoad).pilotSummary.normalLaneLatency;
    expect(cal5.highLoadSampleSize).toBe(5);
    expect(cal5.highLoadCalibrated).toBe(true);
  });

  test("new P99 fields leave existing p95, costs, and review triggers unchanged", () => {
    const records = Array.from({ length: 20 }, (_, idx) =>
      createMutationCostRecord(
        makeCostInput({
          prId: `REV-${idx + 1}`,
          lane: "normal",
          outcome: idx === 19 ? "fail" : "pass",
          wallMs: idx === 19 ? 120_000 : 15_000,
          normalizedLoad: idx === 19 ? 3 : 0.5,
          timedOut: idx === 19,
        }),
      ),
    );
    const pilot = summarizeMutationRoi(records).pilotSummary;
    expect(pilot.normalLaneLatency.p95Ms).toBe(15_000);
    expect(pilot.normalLaneLatency.p99Ms).toBe(120_000);
    expect(pilot.normalLaneLatency.highLoadP99Ms).toBe(120_000);
    expect(pilot.normalLaneLatency.timedOutCount).toBe(1);
    expect(pilot.costs.totalWallMs).toBe(19 * 15_000 + 120_000);
    expect(pilot.reviewTriggers).toEqual({
      normalP95Exceeded: false,
      slowLaneIncidenceExceeded: false,
      infraFailureIncidenceExceeded: false,
      reviewTriggered: false,
      reasons: [],
    });
  });
});
