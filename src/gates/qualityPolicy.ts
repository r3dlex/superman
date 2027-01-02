import { asObject, nonEmptyText } from "../core/json.ts";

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
  decision?: string;
};

export const CITED_DECISION = /^[\w./-]+#\d+$/u;
export const CITED_DECISION_INLINE = /[\w./-]#\d/u;

export function declarationHasDecisionCitation(
  declaration: Pick<GateStatusDeclaration, "decision" | "reason">,
): boolean {
  if (declaration.decision !== undefined) return CITED_DECISION.test(declaration.decision);
  return CITED_DECISION_INLINE.test(declaration.reason);
}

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
  engine?: string;
  requireEngineMatch?: boolean;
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

function evaluateDeferredStatus(observation: GateObservation, stage: PolicyStage): GateStatusVerdict {
  if (observation.gate === "G14" || observation.gate === "G15") {
    return { ok: false, status: "fail", reason: `${observation.gate}: deferred status is not allowed` };
  }
  if (stage !== "ci") {
    return { ok: false, status: "fail", reason: `${observation.gate}: deferred status is allowed in ci only` };
  }
  const reason = nonEmptyText(observation.reason);
  if (!reason) {
    return { ok: false, status: "fail", reason: `${observation.gate}: deferred requires a non-empty reason` };
  }
  return { ok: true, status: "deferred", reason };
}

function hasInvalidPositiveUnits(units: number | undefined): boolean {
  return units !== undefined && (!Number.isSafeInteger(units) || units <= 0);
}

function evaluatePassStatus(observation: GateObservation): GateStatusVerdict {
  if (observation.gate === "G2" && observation.evaluatedUnits === 0) {
    return { ok: false, status: "fail", reason: "G2: zero tests evaluated cannot report pass" };
  }
  if (observation.gate === "G14" && hasInvalidPositiveUnits(observation.evaluatedUnits)) {
    return { ok: false, status: "fail", reason: "G14: zero targets evaluated cannot report pass" };
  }
  if (observation.gate === "G15" && hasInvalidPositiveUnits(observation.evaluatedUnits)) {
    return { ok: false, status: "fail", reason: "G15: zero or invalid skills evaluated cannot report pass" };
  }
  return { ok: true, status: "pass" };
}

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
    return evaluatePassStatus(observation);
  }
  if (observation.gate === "G14") {
    return {
      ok: false,
      status: "fail",
      reason: `G14: APM compatibility gate cannot report ${observation.status}; fails closed instead of n/a or unarmed`,
    };
  }
  if (observation.gate === "G15") {
    return {
      ok: false,
      status: "fail",
      reason: `G15: non-vacuous offline Waza gate cannot report ${observation.status}`,
    };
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
  let gateFallback: GateStatusDeclaration | undefined;
  const directMatch = declarations.find((entry) => {
    if (
      entry.gate !== observation.gate ||
      entry.stage !== context.stage ||
      normalizePlatformLeg(entry.leg) !== normalizedLeg ||
      entry.status !== observation.status
    ) {
      return false;
    }
    if (entry.engine === observation.engine) return true;
    if (!observation.requireEngineMatch && entry.engine === undefined && gateFallback === undefined) {
      gateFallback = entry;
    }
    return false;
  });
  const match = directMatch ?? gateFallback;
  if (!match) {
    const scope = observation.engine ? `${observation.engine} (${observedReason}) on ` : "";
    return {
      ok: false,
      status: "fail",
      reason: `${observation.gate}: undeclared ${observation.status} for ${scope}${context.stage}/${context.leg}`,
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
    if (!/^G(?:[1-9]|1[0-5])$/u.test(gate)) errors.push(`stage ${stage}: invalid gate id ${gate}`);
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
  if (stage === "pre-commit" && seen.has("G14")) {
    errors.push("stage pre-commit: G14 must be omitted from pre-commit");
  }
  if (stage === "pre-commit" && seen.has("G15")) {
    errors.push("stage pre-commit: gate G15 must be omitted from pre-commit");
  }
  if (decl.feedback !== "full") return;
  for (const required of REQUIRED_FULL_GATES) {
    if (!seen.has(required)) errors.push(`stage ${stage}: full stage omits required gate ${required}`);
  }
}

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

export type ConfigArmedGateSwitches = { wiki?: { enabled: boolean }; comments?: { enabled: boolean } };

export function gatesArmedByConfig(switches: ConfigArmedGateSwitches): string[] {
  const armed: string[] = [];
  if (switches.wiki?.enabled === true) armed.push("G12");
  if (switches.comments?.enabled === true) armed.push("G13");
  return armed;
}

export function withArmedGates(stageGates: readonly string[], armedGates: readonly string[]): string[] {
  return [...stageGates, ...armedGates.filter((gate) => !stageGates.includes(gate))];
}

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

export const G11_FALLBACK_AUDIT_COMMAND = ["deno", "audit", "--level=high", "--lock", "deno.lock"] as const;
export const G11_ABSENCE_ONLY_BASIS = "no-dependency-manifest-or-lock" as const;

function hasSecretMisconfigScanners(metrics: Record<string, unknown> | undefined): boolean {
  const scanners = metrics?.scanners;
  return Array.isArray(scanners) && scanners.length === 2 && scanners[0] === "secret" && scanners[1] === "misconfig";
}

function hasFallbackAuditScanners(metrics: Record<string, unknown> | undefined): boolean {
  if (hasSecretMisconfigScanners(metrics)) return true;
  const scanners = metrics?.scanners;
  return (
    Array.isArray(scanners) &&
    scanners.length === 3 &&
    scanners[0] === "vuln" &&
    scanners[1] === "secret" &&
    scanners[2] === "misconfig"
  );
}

export function isG11AbsenceOnlyNa(entry: Record<string, unknown>): boolean {
  if (entry.gate !== "G11" || entry.status !== "n/a" || entry.delegatedTo !== undefined) return false;
  const reason = nonEmptyText(entry.reason);
  if (!reason || !nonEmptyText(entry.toolVersion)) return false;
  const metrics = asObject(entry.metrics);
  if (!hasSecretMisconfigScanners(metrics)) return false;
  const vulnDep = asObject((metrics as Record<string, unknown>).vulnerableDependency);
  return vulnDep?.status === "n/a" && vulnDep.reason === reason && vulnDep.basis === G11_ABSENCE_ONLY_BASIS;
}

export type G11FallbackAuditEvidence = {
  tool: "deno";
  version: string;
  auditedPackages: number;
};

export function readG11FallbackAudit(
  entry: Record<string, unknown>,
): { ok: true; evidence: G11FallbackAuditEvidence } | { ok: false; reason: string } | undefined {
  const metrics = asObject(entry.metrics);
  if (!metrics || (metrics.fallbackAudit === undefined && metrics.scanners === undefined)) return undefined;
  if (!nonEmptyText(entry.toolVersion)) return { ok: false, reason: "G11 fallback audit is missing Trivy toolVersion" };
  if (!hasFallbackAuditScanners(metrics)) {
    return { ok: false, reason: "G11 fallback audit must record mandatory secret and misconfig scanners" };
  }
  const audit = asObject(metrics.fallbackAudit);
  if (!audit) return { ok: false, reason: "G11 split-scanner pass is missing fallbackAudit evidence" };
  if (audit.tool !== "deno") return { ok: false, reason: `G11 fallback audit tool ${String(audit.tool)} is not deno` };
  const version = nonEmptyText(audit.version);
  if (!version) return { ok: false, reason: "G11 fallback audit is missing pinned deno version" };
  if (audit.lockfile !== "deno.lock") return { ok: false, reason: "G11 fallback audit must use deno.lock" };
  const cmd = audit.command;
  const cmdMatches =
    Array.isArray(cmd) &&
    cmd.length === G11_FALLBACK_AUDIT_COMMAND.length &&
    G11_FALLBACK_AUDIT_COMMAND.every((part, idx) => cmd[idx] === part);
  if (!cmdMatches)
    return { ok: false, reason: "G11 fallback audit command must be deno audit --level=high --lock deno.lock" };
  if (!Number.isInteger(audit.auditedPackages)) {
    return { ok: false, reason: "G11 fallback audit must record a positive auditedPackages count" };
  }
  const auditedPackages = audit.auditedPackages as number;
  if (auditedPackages <= 0) {
    return { ok: false, reason: "G11 fallback audit must record a positive auditedPackages count" };
  }
  return { ok: true, evidence: { tool: "deno", version, auditedPackages } };
}
