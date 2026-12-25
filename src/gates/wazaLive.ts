import { asObject, nonEmptyText } from "../core/json.ts";
import { WAZA_LIVE_WORKFLOW } from "../policy/waza.ts";
import { parseYaml } from "../wiki/yaml.ts";

export type WazaWorkflowCheckRef = { workflow: string; job: string; app: string };

export type WazaLiveWorkflowValidation = {
  ok: boolean;
  errors: string[];
};

export type WazaRunEvidenceClassification =
  | {
      ok: true;
      executionMode: "mock" | "live";
      executor: string;
      evidenceClass: "mock-wiring-only" | "live-model-evaluation";
      countsAsAgentEvidence: boolean;
      countsAsHarnessRuntimeEvidence: false;
      mergeBlocking: false;
      evaluatedTasks: number;
    }
  | { ok: false; reason: string };

const ALLOWED_LIVE_TRIGGERS = new Set(["workflow_dispatch", "schedule"]);

function isTruthyFlag(value: unknown): boolean {
  return value === true || (typeof value === "string" && value.trim().toLowerCase() === "true");
}

function isMockToken(value: unknown): boolean {
  const text = nonEmptyText(value);
  return text !== undefined && text.trim().toLowerCase() === "mock";
}

function containsSecretExpression(value: unknown): boolean {
  if (typeof value === "string") return /\$\{\{.*?\bsecrets\b.*?\}\}/isu.test(value);
  if (Array.isArray(value)) return value.some(containsSecretExpression);
  const obj = asObject(value);
  return obj !== undefined && Object.values(obj).some(containsSecretExpression);
}

function extractJobEnvironmentName(jobObj: Record<string, unknown>): string | undefined {
  return nonEmptyText(jobObj.environment) ?? nonEmptyText(asObject(jobObj.environment)?.name);
}

function collectJobArtifactNames(jobObj: Record<string, unknown>): string[] {
  const steps = Array.isArray(jobObj.steps) ? jobObj.steps : [];
  const names: string[] = [];
  for (const raw of steps) {
    const step = asObject(raw);
    if (!step) continue;
    const uses = nonEmptyText(step.uses) ?? "";
    if (!uses.toLowerCase().startsWith("actions/upload-artifact@")) continue;
    const withObj = asObject(step.with);
    const artifactName = withObj ? nonEmptyText(withObj.name) : undefined;
    if (artifactName) names.push(artifactName);
  }
  return names;
}

function collectJobStepEnvs(jobObj: Record<string, unknown>): Record<string, unknown>[] {
  const steps = Array.isArray(jobObj.steps) ? jobObj.steps : [];
  const envs: Record<string, unknown>[] = [];
  for (const raw of steps) {
    const step = asObject(raw);
    const envObj = step ? asObject(step.env) : undefined;
    if (envObj) envs.push(envObj);
  }
  return envs;
}

function checkForbiddenJobEnvFlags(
  jobId: string,
  envScopes: readonly Record<string, unknown>[],
  errors: string[],
): void {
  if (envScopes.some((env) => isTruthyFlag(env.SUPERMAN_WAZA_MERGE_BLOCKING))) {
    errors.push(`job ${jobId}: waza run job must not claim merge-blocking authority`);
  }
  if (envScopes.some((env) => isTruthyFlag(env.SUPERMAN_WAZA_HARNESS_RUNTIME_EVIDENCE))) {
    errors.push(`job ${jobId}: waza run job must not claim live Harness runtime evidence`);
  }
}

function validateWorkflowTriggers(rawOn: unknown, errors: string[]): void {
  const onObj = asObject(rawOn);
  const triggers = onObj ? Object.keys(onObj) : [];
  if (triggers.length === 0) {
    errors.push("live waza run workflow must declare workflow_dispatch or schedule triggers");
    return;
  }
  for (const trigger of triggers) {
    if (!ALLOWED_LIVE_TRIGGERS.has(trigger)) {
      errors.push(`live waza run workflow forbids trigger ${trigger}; only workflow_dispatch and schedule are allowed`);
    }
  }
}

function validateWorkflowTopLevelEnv(rawEnv: unknown, errors: string[]): Record<string, unknown> | undefined {
  const envObj = asObject(rawEnv);
  if (containsSecretExpression(rawEnv)) {
    errors.push("live waza run workflow must not expose secrets in workflow-level env");
  }
  if (isTruthyFlag(envObj?.SUPERMAN_WAZA_MERGE_BLOCKING)) {
    errors.push("live waza run workflow must not claim merge-blocking authority");
  }
  if (isTruthyFlag(envObj?.SUPERMAN_WAZA_HARNESS_RUNTIME_EVIDENCE)) {
    errors.push("live waza run workflow must not claim live Harness runtime evidence");
  }
  return envObj;
}

function recordJobArtifactOwnership(
  jobObj: Record<string, unknown>,
  mode: "mock" | "live",
  artifactOwners: Map<string, "mock" | "live">,
  errors: string[],
): void {
  for (const artifact of collectJobArtifactNames(jobObj)) {
    const prior = artifactOwners.get(artifact);
    if (prior && prior !== mode) {
      errors.push(`artifact ${artifact} cannot mix mock and live waza run results`);
    }
    artifactOwners.set(artifact, mode);
  }
}

function validateSingleWazaJob(
  jobId: string,
  rawJob: unknown,
  ctx: { topEnv: Record<string, unknown> | undefined; artifactOwners: Map<string, "mock" | "live"> },
  errors: string[],
): void {
  const jobObj = asObject(rawJob);
  if (!jobObj) {
    errors.push(`live waza run workflow job ${jobId} must be an object`);
    return;
  }
  const jobEnv = asObject(jobObj.env);
  const stepEnvs = collectJobStepEnvs(jobObj);
  checkForbiddenJobEnvFlags(jobId, jobEnv ? [jobEnv, ...stepEnvs] : stepEnvs, errors);

  const hasSecrets = jobObj.secrets !== undefined || containsSecretExpression(jobObj);
  const effectiveJobMode = jobEnv?.SUPERMAN_WAZA_EXECUTION_MODE ?? ctx.topEnv?.SUPERMAN_WAZA_EXECUTION_MODE;
  const isMock =
    jobId.toLowerCase().includes("mock") ||
    isMockToken(effectiveJobMode) ||
    stepEnvs.some((env) => isMockToken(env.SUPERMAN_WAZA_EXECUTION_MODE));
  const mode: "mock" | "live" = isMock ? "mock" : "live";

  if (isMock) {
    if (hasSecrets) {
      errors.push(`job ${jobId}: mock waza run job must not receive model or provider secrets`);
    }
    const claimsAgent =
      isTruthyFlag(jobEnv?.SUPERMAN_WAZA_AGENT_EVIDENCE ?? ctx.topEnv?.SUPERMAN_WAZA_AGENT_EVIDENCE) ||
      stepEnvs.some((env) => isTruthyFlag(env.SUPERMAN_WAZA_AGENT_EVIDENCE));
    if (claimsAgent) {
      errors.push(`job ${jobId}: mock waza run job must not claim agent execution evidence`);
    }
  } else if (!extractJobEnvironmentName(jobObj)) {
    errors.push(`job ${jobId}: live waza run job must declare a protected environment`);
  }

  recordJobArtifactOwnership(jobObj, mode, ctx.artifactOwners, errors);
}

export function validateWazaLiveWorkflow(params: {
  yamlText: string;
  requiredChecks?: readonly WazaWorkflowCheckRef[];
  workflowPath?: string;
}): WazaLiveWorkflowValidation {
  const errors: string[] = [];
  const targetWorkflow = params.workflowPath ?? WAZA_LIVE_WORKFLOW;
  for (const check of params.requiredChecks ?? []) {
    const jobLower = check.job.toLowerCase();
    if (check.workflow === targetWorkflow || jobLower === "waza-live" || jobLower === "waza-mock") {
      errors.push(`live waza run workflow (${check.workflow} / ${check.job}) must not be a required merge check`);
    }
  }

  const parsed = parseYaml(params.yamlText);
  const doc = parsed.ok ? asObject(parsed.value) : undefined;
  if (!doc) {
    return { ok: false, errors: [...errors, "live waza run workflow YAML is malformed"] };
  }

  validateWorkflowTriggers(doc.on, errors);
  const topEnv = validateWorkflowTopLevelEnv(doc.env, errors);

  const jobs = asObject(doc.jobs);
  const jobEntries = jobs ? Object.entries(jobs) : [];
  if (jobEntries.length === 0) {
    errors.push("live waza run workflow must declare at least one job");
  }
  const artifactOwners = new Map<string, "mock" | "live">();
  for (const [jobId, rawJob] of jobEntries) {
    validateSingleWazaJob(jobId, rawJob, { topEnv, artifactOwners }, errors);
  }
  return { ok: errors.length === 0, errors };
}

function inspectWazaRunTasks(
  rawTasks: unknown,
): { ok: true; count: number; taskUsedMock: boolean } | { ok: false; reason: string } {
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    return { ok: false, reason: "waza run report evaluated zero tasks" };
  }
  let taskUsedMock = false;
  for (const rawTask of rawTasks) {
    const task = asObject(rawTask);
    if (!task || !(nonEmptyText(task.id) ?? nonEmptyText(task.name)) || task.status !== "pass") {
      return { ok: false, reason: "waza run report contains a failing or malformed task entry" };
    }
    if (isMockToken(task.executor)) taskUsedMock = true;
  }
  return { ok: true, count: rawTasks.length, taskUsedMock };
}

function claimsDisallowedMockAgentEvidence(report: Record<string, unknown>, claimedAgentEvidence?: boolean): boolean {
  const evidenceClass = nonEmptyText(report.evidenceClass)?.trim().toLowerCase();
  return (
    claimedAgentEvidence === true ||
    isTruthyFlag(report.countsAsAgentEvidence) ||
    evidenceClass === "live-model-evaluation" ||
    evidenceClass === "agent-execution"
  );
}

function evalConfigUsesMock(evalConfig: unknown): boolean {
  const evalObj = asObject(evalConfig);
  return isMockToken(evalObj?.executor) || isMockToken(asObject(evalObj?.config)?.executor);
}

export function classifyWazaRunEvidence(input: {
  report: unknown;
  evalConfig?: unknown;
  claimedAgentEvidence?: boolean;
}): WazaRunEvidenceClassification {
  const report = asObject(input.report);
  if (!report) return { ok: false, reason: "waza run report must be a JSON object" };
  if (isTruthyFlag(report.mergeBlocking)) {
    return { ok: false, reason: "waza run evaluations cannot carry merge-blocking authority" };
  }
  if (isTruthyFlag(report.countsAsHarnessRuntimeEvidence)) {
    return { ok: false, reason: "waza run evaluations cannot claim live Harness runtime evidence" };
  }
  const executor = nonEmptyText(report.executor);
  if (!executor) return { ok: false, reason: "waza run report is missing executor identity" };
  if (report.passed !== true) return { ok: false, reason: "waza run report did not pass" };

  const tasksRes = inspectWazaRunTasks(report.tasks);
  if (!tasksRes.ok) return tasksRes;

  const isMock =
    isMockToken(executor) ||
    isMockToken(report.executionMode) ||
    evalConfigUsesMock(input.evalConfig) ||
    tasksRes.taskUsedMock;
  if (isMock) {
    if (claimsDisallowedMockAgentEvidence(report, input.claimedAgentEvidence)) {
      return { ok: false, reason: "mock waza run results cannot be reported as agent execution evidence" };
    }
    return {
      ok: true,
      executionMode: "mock",
      executor: "mock",
      evidenceClass: "mock-wiring-only",
      countsAsAgentEvidence: false,
      countsAsHarnessRuntimeEvidence: false,
      mergeBlocking: false,
      evaluatedTasks: tasksRes.count,
    };
  }

  return {
    ok: true,
    executionMode: "live",
    executor,
    evidenceClass: "live-model-evaluation",
    countsAsAgentEvidence: true,
    countsAsHarnessRuntimeEvidence: false,
    mergeBlocking: false,
    evaluatedTasks: tasksRes.count,
  };
}
