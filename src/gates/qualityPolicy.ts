/**
 * GC01 no-vacuous-green gate/rule status policy, GC02 per-leg G11 delegation,
 * and stage inventory/result completeness accounting (spec §5.4, §5.5).
 */
import { nonEmptyText } from "../json.ts";

export type PolicyStage = "pre-commit" | "pre-pr" | "ci" | "nightly";

export function normalizePlatformLeg(leg: string): string {
  return leg === "darwin-arm64" ? "macos-arm64" : leg;
}

export type GateStatusDeclaration = {
  gate: string;
  stage: PolicyStage;
  leg: string;
  status: "n/a" | "unarmed";
  reason: string;
  engine?: string;
  delegatedTo?: string;
};

export type RuleUnarmedDeclaration = {
  rule: string;
  stage: PolicyStage;
  leg: string;
  reason: string;
};

export type G11DelegationDeclaration = {
  stage: "ci" | "nightly";
  leg: string;
  delegatedTo: string;
  reason: string;
};

type StageDeclaration = {
  feedback: "partial" | "full";
  scope: "staged" | "full";
  gates: string[];
};

export type StageInventoryMap = Partial<Record<PolicyStage, StageDeclaration>>;

export type GateObservation = {
  gate: string;
  status: "pass" | "n/a" | "unarmed" | "fail" | "deferred";
  reason?: string;
  evaluatedUnits?: number;
};

export type GateStatusVerdict = {
  ok: boolean;
  status: "pass" | "n/a" | "unarmed" | "fail" | "deferred";
  reason?: string;
  declaration?: GateStatusDeclaration;
};

export type G11DelegationResolution =
  | { ok: true; mode: "run-local" }
  | { ok: true; mode: "delegated"; delegatedTo: string; reason: string }
  | { ok: false; kind: "policy-refusal"; reason: string };

const REQUIRED_FULL_GATES = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"] as const;
const VALID_GATE = /^G(?:[1-9]|1[0-3])$/u;

function evaluateDeferredStatus(observation: GateObservation, stage: PolicyStage): GateStatusVerdict {
  if (stage !== "ci") {
    return { ok: false, status: "fail", reason: `${observation.gate}: deferred status is allowed in ci only` };
  }
  const reason = nonEmptyText(observation.reason);
  if (!reason) {
    return { ok: false, status: "fail", reason: `${observation.gate}: deferred requires a non-empty reason` };
  }
  return { ok: true, status: "deferred", reason };
}

/** Evaluates a single gate outcome against GC01 declared status policy. */
export function evaluateGateStatus(
  observation: GateObservation,
  declarations: readonly GateStatusDeclaration[],
  context: { stage: PolicyStage; leg: string },
): GateStatusVerdict {
  if (observation.status === "fail") {
    return { ok: false, status: "fail", reason: observation.reason };
  }
  if (observation.status === "deferred") {
    return evaluateDeferredStatus(observation, context.stage);
  }
  if (observation.status === "pass") {
    if (observation.gate === "G2" && observation.evaluatedUnits === 0) {
      return { ok: false, status: "fail", reason: "G2: zero tests evaluated cannot report pass" };
    }
    return { ok: true, status: "pass" };
  }
  const observedReason = nonEmptyText(observation.reason);
  if (!observedReason) {
    return {
      ok: false,
      status: "fail",
      reason: `${observation.gate}: ${observation.status} requires a non-empty reason`,
    };
  }
  const normalizedLeg = normalizePlatformLeg(context.leg);
  const match = declarations.find(
    (entry) =>
      entry.gate === observation.gate &&
      entry.engine === undefined &&
      entry.stage === context.stage &&
      normalizePlatformLeg(entry.leg) === normalizedLeg &&
      entry.status === observation.status,
  );
  if (!match) {
    return {
      ok: false,
      status: "fail",
      reason: `${observation.gate}: undeclared ${observation.status} for ${context.stage}/${context.leg}`,
    };
  }
  const declaredReason = nonEmptyText(match.reason);
  if (!declaredReason) {
    return {
      ok: false,
      status: "fail",
      reason: `${observation.gate}: declaration for ${observation.status} requires a non-empty reason`,
    };
  }
  return { ok: true, status: observation.status, reason: declaredReason, declaration: match };
}

/** Validates rule-level unarmed statuses against GC01 declarations. */
export function validateRuleUnarmed(
  unarmedRules: readonly string[],
  declarations: readonly RuleUnarmedDeclaration[],
  context: { stage: PolicyStage; leg: string },
): { ok: boolean; declared: { rule: string; reason: string }[]; errors: string[] } {
  const declared: { rule: string; reason: string }[] = [];
  const errors: string[] = [];
  for (const rule of unarmedRules) {
    const match = declarations.find(
      (entry) => entry.rule === rule && entry.stage === context.stage && entry.leg === context.leg,
    );
    const reason = match ? nonEmptyText(match.reason) : undefined;
    if (!match || !reason) {
      errors.push(`${rule}: undeclared unarmed rule for ${context.stage}/${context.leg}`);
    } else {
      declared.push({ rule, reason });
    }
  }
  return { ok: errors.length === 0, declared, errors };
}

/** Resolves GC02 per-leg G11 delegation for ci and nightly; local pre-pr never delegates. */
export function resolveG11Delegation(
  declarations: readonly G11DelegationDeclaration[],
  context: { stage: "pre-pr" | "ci" | "nightly"; leg: string },
): G11DelegationResolution {
  if (context.stage === "pre-pr" || context.leg === "linux-x64") {
    return { ok: true, mode: "run-local" };
  }
  const match = declarations.find((entry) => entry.stage === context.stage && entry.leg === context.leg);
  if (!match) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: `G11: undeclared G11 delegation on ${context.stage}/${context.leg}`,
    };
  }
  const target = nonEmptyText(match.delegatedTo);
  const reason = nonEmptyText(match.reason);
  if (!target || target === context.leg || !reason) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: `G11: invalid delegation declaration for ${context.stage}/${context.leg}`,
    };
  }
  if (declarations.some((entry) => entry.stage === context.stage && entry.leg === target)) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: `G11: delegation target ${target} cannot itself be delegated on ${context.stage}/${context.leg}`,
    };
  }
  return { ok: true, mode: "delegated", delegatedTo: target, reason };
}

function collectValidStageGates(stage: PolicyStage, gates: readonly string[], errors: string[]): Set<string> {
  const seen = new Set<string>();
  for (const gate of gates) {
    if (!VALID_GATE.test(gate)) errors.push(`stage ${stage}: invalid gate id ${gate}`);
    else if (seen.has(gate)) errors.push(`stage ${stage}: duplicate gate id ${gate}`);
    else seen.add(gate);
  }
  return seen;
}

function validateStageGates(stage: PolicyStage, decl: StageDeclaration, errors: string[]): void {
  if (decl.feedback === "partial" && decl.scope !== "staged") {
    errors.push(`stage ${stage}: partial feedback must use staged scope`);
  }
  if (decl.feedback === "full" && decl.scope !== "full") {
    errors.push(`stage ${stage}: full feedback must use full scope`);
  }
  const seen = collectValidStageGates(stage, decl.gates, errors);
  if (decl.feedback !== "full") return;
  for (const required of REQUIRED_FULL_GATES) {
    if (!seen.has(required)) errors.push(`stage ${stage}: full stage omits required gate ${required}`);
  }
}

/** Validates stage policy declarations and enforces identical pre-pr and ci inventories. */
export function validateStagePolicy(stages: StageInventoryMap): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  for (const stage of ["pre-commit", "pre-pr", "ci", "nightly"] as const) {
    const decl = stages[stage];
    if (!decl) {
      errors.push(`stage ${stage}: missing stage declaration`);
      continue;
    }
    validateStageGates(stage, decl, errors);
  }
  if (stages["pre-pr"] && stages.ci) {
    const local = JSON.stringify(stages["pre-pr"].gates);
    const remote = JSON.stringify(stages.ci.gates);
    if (local !== remote || stages["pre-pr"].feedback !== stages.ci.feedback) {
      errors.push("pre-pr and ci stages must declare identical gate inventories");
    }
  }
  return { ok: errors.length === 0, errors };
}

/** Enforces 1-to-1 gate accounting between expected stage gates and recorded outcomes. */
export function assertCompleteAccounting(
  expected: readonly string[],
  recorded: readonly string[],
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const expectedSet = new Set(expected);
  const seen = new Set<string>();
  for (const gate of recorded) {
    if (seen.has(gate)) errors.push(`duplicate gate result recorded: ${gate}`);
    else seen.add(gate);
    if (!expectedSet.has(gate)) errors.push(`unexpected gate result outside declared scope: ${gate}`);
  }
  for (const gate of expected) {
    if (!seen.has(gate)) errors.push(`missing required gate result: ${gate}`);
  }
  return { ok: errors.length === 0, errors };
}
