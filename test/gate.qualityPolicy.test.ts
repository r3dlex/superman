import { describe, expect, test } from "vitest";
import {
  assertCompleteAccounting,
  evaluateGateStatus,
  type G11DelegationDeclaration,
  type GateStatusDeclaration,
  resolveG11Delegation,
  type StageInventoryMap,
  validateRuleUnarmed,
  validateStagePolicy,
} from "../src/gates/qualityPolicy.ts";

describe("GC01 gate and rule status declarations (no vacuous green)", () => {
  const declarations: GateStatusDeclaration[] = [
    {
      gate: "G12",
      stage: "pre-pr",
      leg: "darwin-arm64",
      status: "unarmed",
      reason: "wiki not activated until ticket 28",
    },
    { gate: "G12", stage: "ci", leg: "linux-x64", status: "unarmed", reason: "wiki not activated until ticket 28" },
    { gate: "G5", stage: "ci", leg: "linux-x64", status: "n/a", reason: "empty src corpus" },
    { gate: "G2", stage: "ci", leg: "linux-x64", status: "n/a", reason: "no product tests declared yet" },
  ];

  test("accepts pass when at least one unit was evaluated and refuses G2 pass on zero tests", () => {
    expect(
      evaluateGateStatus({ gate: "G2", status: "pass", evaluatedUnits: 5 }, declarations, {
        stage: "ci",
        leg: "linux-x64",
      }),
    ).toEqual({ ok: true, status: "pass" });

    expect(
      evaluateGateStatus({ gate: "G1", status: "pass", evaluatedUnits: 0 }, declarations, {
        stage: "ci",
        leg: "linux-x64",
      }),
    ).toEqual({ ok: true, status: "pass" });

    const zeroPass = evaluateGateStatus({ gate: "G2", status: "pass", evaluatedUnits: 0 }, declarations, {
      stage: "ci",
      leg: "linux-x64",
    });
    expect(zeroPass.ok).toBe(false);
    expect(zeroPass.status).toBe("fail");
    expect(zeroPass.reason).toContain("zero");
  });

  test("satisfies declared n/a and unarmed with non-empty reason and carries the declaration", () => {
    const unarmed = evaluateGateStatus(
      { gate: "G12", status: "unarmed", reason: "wiki not activated until ticket 28" },
      declarations,
      { stage: "pre-pr", leg: "darwin-arm64" },
    );
    expect(unarmed).toEqual({
      ok: true,
      status: "unarmed",
      reason: "wiki not activated until ticket 28",
      declaration: declarations[0],
    });

    const na = evaluateGateStatus({ gate: "G5", status: "n/a", reason: "empty src corpus" }, declarations, {
      stage: "ci",
      leg: "linux-x64",
    });
    expect(na).toEqual({
      ok: true,
      status: "n/a",
      reason: "empty src corpus",
      declaration: declarations[2],
    });
  });

  test("fails closed on undeclared n/a or unarmed, wrong stage/leg, or empty reason", () => {
    const undeclaredNa = evaluateGateStatus({ gate: "G6", status: "n/a", reason: "skipped" }, declarations, {
      stage: "ci",
      leg: "linux-x64",
    });
    expect(undeclaredNa.ok).toBe(false);
    expect(undeclaredNa.status).toBe("fail");
    expect(undeclaredNa.reason).toContain("undeclared n/a");

    const wrongStatus = evaluateGateStatus(
      { gate: "G5", status: "unarmed", reason: "empty src corpus" },
      declarations,
      {
        stage: "ci",
        leg: "linux-x64",
      },
    );
    expect(wrongStatus.ok).toBe(false);
    expect(wrongStatus.status).toBe("fail");
    expect(wrongStatus.reason).toContain("undeclared unarmed");

    const wrongLeg = evaluateGateStatus(
      { gate: "G12", status: "unarmed", reason: "wiki not activated until ticket 28" },
      declarations,
      { stage: "ci", leg: "linux-arm64" },
    );
    expect(wrongLeg.ok).toBe(false);
    expect(wrongLeg.status).toBe("fail");
    expect(wrongLeg.reason).toContain("undeclared unarmed");

    const emptyReason = evaluateGateStatus({ gate: "G5", status: "n/a", reason: "   " }, declarations, {
      stage: "ci",
      leg: "linux-x64",
    });
    expect(emptyReason.ok).toBe(false);
    expect(emptyReason.reason).toContain("non-empty reason");

    const blankDeclReason = evaluateGateStatus(
      { gate: "G5", status: "n/a", reason: "empty" },
      [{ gate: "G5", stage: "ci", leg: "linux-x64", status: "n/a", reason: "  " }],
      { stage: "ci", leg: "linux-x64" },
    );
    expect(blankDeclReason.ok).toBe(false);
    expect(blankDeclReason.reason).toContain("non-empty reason");
  });

  test("validates rule-level unarmed declarations and rejects undeclared or blank-reason rules", () => {
    const ruleDecls = [{ rule: "SUP-007", stage: "ci" as const, leg: "linux-x64", reason: "no tracked .trivyignore" }];
    expect(validateRuleUnarmed(["SUP-007"], ruleDecls, { stage: "ci", leg: "linux-x64" })).toEqual({
      ok: true,
      declared: [{ rule: "SUP-007", reason: "no tracked .trivyignore" }],
      errors: [],
    });
    const missing = validateRuleUnarmed(["SUP-004"], ruleDecls, { stage: "ci", leg: "linux-x64" });
    expect(missing.ok).toBe(false);
    expect(missing.errors[0]).toContain("SUP-004");

    const wrongRuleStage = validateRuleUnarmed(["SUP-007"], ruleDecls, { stage: "pre-pr", leg: "linux-x64" });
    expect(wrongRuleStage.ok).toBe(false);
    expect(wrongRuleStage.errors[0]).toContain("pre-pr/linux-x64");

    const wrongRuleLeg = validateRuleUnarmed(["SUP-007"], ruleDecls, { stage: "ci", leg: "darwin-arm64" });
    expect(wrongRuleLeg.ok).toBe(false);
    expect(wrongRuleLeg.errors[0]).toContain("ci/darwin-arm64");

    const blankRuleReason = validateRuleUnarmed(
      ["SUP-007"],
      [{ rule: "SUP-007", stage: "ci", leg: "linux-x64", reason: "  " }],
      { stage: "ci", leg: "linux-x64" },
    );
    expect(blankRuleReason.ok).toBe(false);
  });

  test("preserves explicit fail status directly and enforces ci-only non-empty reason for deferred", () => {
    const failed = evaluateGateStatus({ gate: "G10", status: "fail", reason: "biome error" }, declarations, {
      stage: "ci",
      leg: "linux-x64",
    });
    expect(failed).toEqual({ ok: false, status: "fail", reason: "biome error" });

    expect(
      evaluateGateStatus({ gate: "G6", status: "deferred", reason: "g6-slow carries the verdict" }, declarations, {
        stage: "ci",
        leg: "linux-x64",
      }),
    ).toEqual({ ok: true, status: "deferred", reason: "g6-slow carries the verdict" });

    const deferredOffCi = evaluateGateStatus({ gate: "G6", status: "deferred", reason: "slow lane" }, declarations, {
      stage: "pre-pr",
      leg: "darwin-arm64",
    });
    expect(deferredOffCi.ok).toBe(false);
    expect(deferredOffCi.status).toBe("fail");
    expect(deferredOffCi.reason).toContain("ci only");

    const deferredMissingReason = evaluateGateStatus({ gate: "G6", status: "deferred" }, declarations, {
      stage: "ci",
      leg: "linux-x64",
    });
    expect(deferredMissingReason.ok).toBe(false);
    expect(deferredMissingReason.status).toBe("fail");
    expect(deferredMissingReason.reason).toContain("non-empty reason");

    const deferredBlankReason = evaluateGateStatus({ gate: "G6", status: "deferred", reason: " \t " }, declarations, {
      stage: "ci",
      leg: "linux-x64",
    });
    expect(deferredBlankReason.ok).toBe(false);
    expect(deferredBlankReason.status).toBe("fail");
    expect(deferredBlankReason.reason).toContain("non-empty reason");
  });

  test("evaluates per-engine observations with engine-specific precedence, gate fallback, and strict engine-match mode", () => {
    const mixedDecls: GateStatusDeclaration[] = [
      { gate: "G6", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "gate-level arm64 na" },
      { gate: "G6", engine: "muex", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "muex-specific na" },
    ];
    const engineSpecific = evaluateGateStatus(
      { gate: "G6", engine: "muex", status: "n/a", reason: "empty" } as Parameters<typeof evaluateGateStatus>[0],
      mixedDecls,
      { stage: "ci", leg: "linux-arm64" },
    );
    expect(engineSpecific).toEqual({
      ok: true,
      status: "n/a",
      reason: "muex-specific na",
      declaration: mixedDecls[1],
    });

    const fallback = evaluateGateStatus(
      { gate: "G6", engine: "cargo-mutants", status: "n/a", reason: "empty" } as Parameters<
        typeof evaluateGateStatus
      >[0],
      mixedDecls,
      { stage: "ci", leg: "linux-arm64" },
    );
    expect(fallback).toEqual({
      ok: true,
      status: "n/a",
      reason: "gate-level arm64 na",
      declaration: mixedDecls[0],
    });

    const strictMissing = evaluateGateStatus(
      {
        gate: "G6",
        engine: "cargo-mutants",
        status: "n/a",
        reason: "delegated",
        requireEngineMatch: true,
      } as Parameters<typeof evaluateGateStatus>[0],
      mixedDecls,
      { stage: "ci", leg: "linux-arm64" },
    );
    expect(strictMissing.ok).toBe(false);
    expect(strictMissing.status).toBe("fail");
    expect(strictMissing.reason).toContain("undeclared n/a");

    const otherEngineOnly = evaluateGateStatus(
      { gate: "G6", engine: "muex", status: "n/a", reason: "empty" } as Parameters<typeof evaluateGateStatus>[0],
      [{ gate: "G6", engine: "cargo-mutants", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "rs only" }],
      { stage: "ci", leg: "linux-arm64" },
    );
    expect(otherEngineOnly.ok).toBe(false);

    const firstFallback = evaluateGateStatus(
      { gate: "G6", engine: "muex", status: "n/a", reason: "empty" } as Parameters<typeof evaluateGateStatus>[0],
      [
        { gate: "G6", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "first gate na" },
        { gate: "G6", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "second gate na" },
      ],
      { stage: "ci", leg: "linux-arm64" },
    );
    expect(firstFallback).toMatchObject({ ok: true, status: "n/a", reason: "first gate na" });
  });
});

describe("GC02 G11 per-leg delegation for ci and nightly alike", () => {
  const delegations: G11DelegationDeclaration[] = [
    { stage: "ci", leg: "darwin-arm64", delegatedTo: "linux-x64", reason: "Trivy runs on canonical linux-x64 leg" },
    { stage: "ci", leg: "linux-arm64", delegatedTo: "linux-x64", reason: "Trivy runs on canonical linux-x64 leg" },
    {
      stage: "nightly",
      leg: "darwin-arm64",
      delegatedTo: "linux-x64",
      reason: "Trivy runs on canonical linux-x64 leg",
    },
    { stage: "nightly", leg: "linux-arm64", delegatedTo: "linux-x64", reason: "Trivy runs on canonical linux-x64 leg" },
  ];

  test("runs locally on pre-pr regardless of platform and never delegates", () => {
    expect(resolveG11Delegation(delegations, { stage: "pre-pr", leg: "darwin-arm64" })).toEqual({
      ok: true,
      mode: "run-local",
    });
    expect(resolveG11Delegation(delegations, { stage: "pre-pr", leg: "linux-x64" })).toEqual({
      ok: true,
      mode: "run-local",
    });
  });

  test("runs directly on linux-x64 for ci and nightly", () => {
    expect(resolveG11Delegation(delegations, { stage: "ci", leg: "linux-x64" })).toEqual({
      ok: true,
      mode: "run-local",
    });
    expect(resolveG11Delegation(delegations, { stage: "nightly", leg: "linux-x64" })).toEqual({
      ok: true,
      mode: "run-local",
    });
  });

  test("delegates on declared non-linux-x64 legs for both ci and nightly, naming the delegating leg", () => {
    expect(resolveG11Delegation(delegations, { stage: "ci", leg: "darwin-arm64" })).toEqual({
      ok: true,
      mode: "delegated",
      delegatedTo: "linux-x64",
      reason: "Trivy runs on canonical linux-x64 leg",
    });
    expect(resolveG11Delegation(delegations, { stage: "nightly", leg: "linux-arm64" })).toEqual({
      ok: true,
      mode: "delegated",
      delegatedTo: "linux-x64",
      reason: "Trivy runs on canonical linux-x64 leg",
    });
  });

  test("fails closed on undeclared non-linux-x64 delegation or blank delegating target/reason", () => {
    const undeclared = resolveG11Delegation(delegations.slice(0, 2), { stage: "nightly", leg: "darwin-arm64" });
    expect(undeclared.ok).toBe(false);
    if (!undeclared.ok) expect(undeclared.reason).toContain("undeclared G11 delegation");

    const emptyTarget = resolveG11Delegation(
      [{ stage: "ci", leg: "darwin-arm64", delegatedTo: "", reason: "delegated" }],
      { stage: "ci", leg: "darwin-arm64" },
    );
    expect(emptyTarget.ok).toBe(false);

    const selfTarget = resolveG11Delegation(
      [{ stage: "ci", leg: "darwin-arm64", delegatedTo: "darwin-arm64", reason: "delegated" }],
      { stage: "ci", leg: "darwin-arm64" },
    );
    expect(selfTarget.ok).toBe(false);
    if (!selfTarget.ok) {
      expect(selfTarget.kind).toBe("policy-refusal");
      expect(selfTarget.reason).toContain("invalid delegation declaration");
    }

    const circular = resolveG11Delegation(
      [
        { stage: "ci", leg: "darwin-arm64", delegatedTo: "linux-arm64", reason: "delegated" },
        { stage: "ci", leg: "linux-arm64", delegatedTo: "darwin-arm64", reason: "delegated" },
      ],
      { stage: "ci", leg: "darwin-arm64" },
    );
    expect(circular.ok).toBe(false);
    if (!circular.ok) {
      expect(circular.kind).toBe("policy-refusal");
      expect(circular.reason).toContain("delegated");
    }

    const chained = resolveG11Delegation(
      [
        { stage: "ci", leg: "darwin-arm64", delegatedTo: "linux-arm64", reason: "delegated" },
        { stage: "ci", leg: "linux-arm64", delegatedTo: "linux-x64", reason: "delegated" },
      ],
      { stage: "ci", leg: "darwin-arm64" },
    );
    expect(chained.ok).toBe(false);
    if (!chained.ok) expect(chained.kind).toBe("policy-refusal");

    const delegatedCanonical = resolveG11Delegation(
      [
        { stage: "ci", leg: "darwin-arm64", delegatedTo: "linux-x64", reason: "delegated" },
        { stage: "ci", leg: "linux-x64", delegatedTo: "linux-arm64", reason: "delegated" },
      ],
      { stage: "ci", leg: "darwin-arm64" },
    );
    expect(delegatedCanonical.ok).toBe(false);
    if (!delegatedCanonical.ok) expect(delegatedCanonical.kind).toBe("policy-refusal");

    const differentStageNoCycle = resolveG11Delegation(
      [
        { stage: "ci", leg: "darwin-arm64", delegatedTo: "linux-arm64", reason: "ci canonical" },
        { stage: "nightly", leg: "linux-arm64", delegatedTo: "linux-x64", reason: "nightly delegated" },
      ],
      { stage: "ci", leg: "darwin-arm64" },
    );
    expect(differentStageNoCycle).toEqual({
      ok: true,
      mode: "delegated",
      delegatedTo: "linux-arm64",
      reason: "ci canonical",
    });
  });
});

describe("Stage policy parity and complete result accounting", () => {
  const fullGates = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];
  const validStages: StageInventoryMap = {
    "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G2", "G3", "G4", "G5", "G9", "G10"] },
    "pre-pr": { feedback: "full", scope: "full", gates: fullGates },
    ci: { feedback: "full", scope: "full", gates: fullGates },
    nightly: { feedback: "full", scope: "full", gates: fullGates },
  };

  test("accepts matching pre-pr and ci inventories and complete 1-to-1 result accounting", () => {
    expect(validateStagePolicy(validStages)).toEqual({ ok: true, errors: [] });
    expect(assertCompleteAccounting(fullGates, fullGates)).toEqual({ ok: true, errors: [] });
  });

  test("rejects divergent pre-pr and ci inventories, missing required full gates, and partial full-scope stages", () => {
    const diverged: StageInventoryMap = {
      ...validStages,
      ci: { feedback: "full", scope: "full", gates: fullGates.slice(0, 10) },
    };
    const res = validateStagePolicy(diverged);
    expect(res.ok).toBe(false);
    expect(res.errors.join("\n")).toContain("identical");

    const badPartial: StageInventoryMap = {
      ...validStages,
      "pre-commit": { feedback: "partial", scope: "full", gates: ["G1"] },
    };
    expect(validateStagePolicy(badPartial).ok).toBe(false);

    const badFullScope: StageInventoryMap = {
      ...validStages,
      nightly: { feedback: "full", scope: "staged", gates: [...fullGates, "G1", "G99", "XG1"] },
    };
    const badFullRes = validateStagePolicy(badFullScope);
    expect(badFullRes.ok).toBe(false);
    expect(badFullRes.errors.join("\n")).toContain("full scope");
    expect(badFullRes.errors.join("\n")).toContain("duplicate gate id G1");
    expect(badFullRes.errors.join("\n")).toContain("invalid gate id G99");
    expect(badFullRes.errors.join("\n")).toContain("invalid gate id XG1");

    const omittedRequiredFull: StageInventoryMap = {
      ...validStages,
      nightly: { feedback: "full", scope: "full", gates: fullGates.slice(0, 10) },
    };
    const omittedRes = validateStagePolicy(omittedRequiredFull);
    expect(omittedRes.ok).toBe(false);
    expect(omittedRes.errors).toEqual(["stage nightly: full stage omits required gate G11"]);

    const missingStages: StageInventoryMap = {
      "pre-commit": validStages["pre-commit"],
      "pre-pr": validStages["pre-pr"],
    };
    const missingRes = validateStagePolicy(missingStages);
    expect(missingRes.ok).toBe(false);
    expect(missingRes.errors.join("\n")).toContain("missing stage declaration");

    const feedbackMismatch: StageInventoryMap = {
      ...validStages,
      "pre-pr": { feedback: "partial", scope: "staged", gates: fullGates },
    };
    const fbRes = validateStagePolicy(feedbackMismatch);
    expect(fbRes.ok).toBe(false);
    expect(fbRes.errors.join("\n")).toContain("identical");
  });

  test("rejects missing, duplicate, or extra gates in result accounting", () => {
    expect(assertCompleteAccounting(["G1", "G2"], ["G1"]).ok).toBe(false);
    expect(assertCompleteAccounting(["G1", "G2"], ["G1", "G1"]).ok).toBe(false);
    expect(assertCompleteAccounting(["G1", "G2"], ["G1", "G2", "G1"])).toEqual({
      ok: false,
      errors: ["duplicate gate result recorded: G1"],
    });
    expect(assertCompleteAccounting(["G1", "G2"], ["G1", "G2", "G3"]).ok).toBe(false);
  });
});
