import { createHash } from "node:crypto";
import { canonicalJson } from "../canonicalJson.ts";
import { readRegularFileInRoot } from "../core/fsSafe.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import type { ExecHost } from "../exec.ts";
import { branchMatches, matchesAny } from "../glob.ts";
import type { SchemaError } from "../schema.ts";
import {
  CITED_DECISION,
  CITED_DECISION_INLINE,
  evaluateGateStatus,
  type GateStatusDeclaration,
  normalizePlatformLeg,
  type PolicyStage,
} from "./qualityPolicy.ts";

export { normalizePlatformLeg };

export const MUTATION_LANGUAGES = ["ts", "elixir", "rust", "python", "csharp", "haskell"] as const;
export type MutationLanguage = (typeof MUTATION_LANGUAGES)[number];

export type MutationEngineLeg = "macos-arm64" | "linux-x64" | "linux-arm64" | "all";
type NativePlatformLeg = "macos-arm64" | "linux-x64" | "linux-arm64";

const NATIVE_PLATFORM_LEGS: readonly NativePlatformLeg[] = ["linux-arm64", "linux-x64", "macos-arm64"];
const VALID_ENGINE_LEGS = new Set<unknown>(["macos-arm64", "linux-x64", "linux-arm64", "all"]);
const NORMAL_LEG_JOB_CAP_SECONDS = 4500;
const STRYKER_LEG_OVERHEAD_SECONDS = 60;

export type MutationNormalLane = {
  budget: number;
  p95TargetSeconds: number;
  hardSeconds: number;
};

export type MutationEngineDeclaration = {
  language: MutationLanguage;
  tool: string;
  scope: string[];
  options: string[];
  leg?: MutationEngineLeg;
  normalLane?: MutationNormalLane;
};

type MutationLanguageNaDeclaration = {
  language: MutationLanguage;
  status: "n/a";
  reason: string;
};

export type MutationEngineConfigEntry = MutationEngineDeclaration | MutationLanguageNaDeclaration;

export type G6OutcomeClass = "killed" | "survived" | "timeout" | "equivalent" | "compiler-rejected" | "invalid";

export type MutationEngineFailureKind =
  | "missing-tool"
  | "failed-command"
  | "incomplete-report"
  | "stale-report"
  | "policy-refusal"
  | "critical-survivor"
  | "mutation-survivor"
  | "slow-lane-required"
  | "deadline-exceeded";

export type AllowedOptionSpec = {
  flag: string;
  kind: "boolean" | "value";
  aliases?: readonly string[];
  omission?: boolean;
};

export type MutantSpan = {
  startLine: number;
  startColumn?: number;
  endLine: number;
  endColumn?: number;
};

export type EngineMutationFields = Record<string, string>;

export type EngineMutantRecord = {
  id: string;
  file: string;
  line: number;
  span: MutantSpan;
  rawOutcome: string;
  mutation: EngineMutationFields;
  critical?: string;
  statusReason?: string;
};

export type EngineReviewedDisposition = {
  engine: string;
  version: string;
  file: string;
  fileSha256: string;
  line: number;
  span: MutantSpan;
  mutation: EngineMutationFields;
  kind: "equivalent" | "temporal";
  approved: string;
  behaviour: string;
  domain: string;
  argument: string;
  evidence: string;
  assumptions: { path: string; sha256: string }[];
};

export type MutationEngineLane = "normal" | "slow" | "corpus" | "broad" | "compare";

export type EngineSelectionPlan = {
  selectionRule: string;
  changedFiles: string[];
  changedLineFiles: string[];
  newFiles: string[];
  measuredNewFiles: string[];
  notMeasured: string[];
  wholeFiles: string[];
};

export type EngineRunSpec = {
  id: string;
  mode: "changed-lines" | "new-files" | "whole-files" | "whole-scope";
  files: string[];
  revision?: "base" | "candidate";
  app?: string;
  testPaths?: string[];
  unownedFiles?: string[];
  planError?: { kind: MutationEngineFailureKind; reason: string };
};

export type EnginePreRunCountResult =
  | {
      ok: true;
      mode: "measured";
      expectedCount: number;
      testableCount: number;
      equivalentCount: number;
      budgetCount: number;
    }
  | {
      ok: true;
      mode: "empty";
      expectedCount: 0;
      testableCount: 0;
      equivalentCount: 0;
      budgetCount: 0;
      reason: string;
    }
  | {
      ok: true;
      mode: "only-equivalents";
      expectedCount: number;
      testableCount: 0;
      equivalentCount: number;
      budgetCount: 0;
      outputPath: string;
    }
  | { ok: false; kind: MutationEngineFailureKind; reason: string };

export type EngineReportResult =
  | {
      ok: true;
      partial: boolean;
      controlPassed: boolean;
      stale?: boolean;
      evaluatedSha?: string;
      mutants: EngineMutantRecord[];
    }
  | { ok: false; kind: MutationEngineFailureKind; reason: string };

export type EngineVersionResult =
  | { ok: true; version: string }
  | { ok: false; kind: "missing-tool" | "failed-command" | "policy-refusal"; reason: string };

export type MutationEngineAdapter = {
  readonly name: string;
  readonly languages: readonly MutationLanguage[];
  readonly canonicalLeg: MutationEngineLeg;
  readonly selectionRule: string;
  readonly builtInOmissions: readonly string[];
  readonly optionsAllowlist: readonly AllowedOptionSpec[];
  readonly outcomeTable: Readonly<Record<string, G6OutcomeClass>>;
  readonly measureNewSource?: boolean;
  readonly reportRelativePath?: string;
  readPin: (ctx: {
    root: string;
    scanRoot: string;
    lockTools: Readonly<Record<string, string>>;
    policyTools: Readonly<Record<string, string>>;
  }) => string | undefined;
  readInstalledVersion: (ctx: {
    cwd: string;
    env: Record<string, string | undefined>;
    host?: ExecHost;
  }) => Promise<EngineVersionResult>;
  runControl: (ctx: {
    cwd: string;
    env: Record<string, string | undefined>;
    declaredEnv?: readonly string[];
    host?: ExecHost;
    timeoutMs: number;
    scope?: readonly string[];
    candidateFiles?: readonly string[];
  }) => Promise<{ ok: true } | { ok: false; kind: MutationEngineFailureKind; reason: string }>;
  planRuns?: (
    selection: EngineSelectionPlan,
    lane: MutationEngineLane,
    ctx?: { scanRoot: string; candidateFiles: readonly string[]; baseFiles: readonly string[] },
  ) => EngineRunSpec[];
  prepareRun?: (ctx: {
    mode: "count" | "measure";
    run: EngineRunSpec;
    root: string;
    cwd: string;
    runDir: string;
    outputPath: string;
    selection: EngineSelectionPlan;
    lane: MutationEngineLane;
    baseSha: string;
    evaluatedSha: string;
    env: Record<string, string | undefined>;
    host?: ExecHost;
    timeoutMs: number;
  }) => Promise<{ ok: true; cwd: string } | { ok: false; kind: MutationEngineFailureKind; reason: string }>;
  buildRequiredFlags: (ctx: {
    mode: "count" | "measure";
    run: EngineRunSpec;
    outputPath: string;
    outputDir?: string;
    cwd?: string;
    selection: EngineSelectionPlan;
    lane: MutationEngineLane;
    baseSha: string;
  }) => string[];
  runPreRunCount: (ctx: EngineExecutionContext) => Promise<EnginePreRunCountResult>;
  runMeasured: (
    ctx: EngineExecutionContext,
  ) => Promise<{ ok: true } | { ok: false; kind: MutationEngineFailureKind; reason: string }>;
  parseReport: (ctx: {
    outputPath: string;
    cwd: string;
    run: EngineRunSpec;
    mode: "measured" | "only-equivalents";
  }) => EngineReportResult;
};

export type EngineExecutionContext = {
  cwd: string;
  env: Record<string, string | undefined>;
  declaredEnv?: readonly string[];
  host?: ExecHost;
  run: EngineRunSpec;
  argv: readonly string[];
  outputPath: string;
  timeoutMs: number;
};

export type MutationEngineSubResult = {
  language: MutationLanguage;
  engine: string;
  version?: string;
  leg: string;
  status: "pass" | "n/a" | "fail";
  kind?: MutationEngineFailureKind;
  reason?: string;
  delegatedTo?: string;
  selectionRule: string;
  score?: number;
  denominator?: number;
  killed?: number;
  rawCounts?: Record<string, number>;
  notMeasured?: string[];
  omissions?: string[];
  survivors?: Record<string, unknown>[];
};

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value);
}

function isMutationLanguage(value: unknown): value is MutationLanguage {
  return (MUTATION_LANGUAGES as readonly string[]).includes(value as string);
}

export function isEngineDeclaration(entry: MutationEngineConfigEntry): entry is MutationEngineDeclaration {
  return !("status" in entry);
}

function defaultEngineLeg(tool: string): MutationEngineLeg {
  return tool === "stryker" ? "all" : "linux-arm64";
}

export function resolveEngineLeg(entry: MutationEngineDeclaration, adapterLeg?: MutationEngineLeg): MutationEngineLeg {
  return entry.leg ?? adapterLeg ?? defaultEngineLeg(entry.tool);
}

export function resolveStageEngineLeg(
  entry: MutationEngineDeclaration,
  stage: PolicyStage,
  adapterLeg?: MutationEngineLeg,
): MutationEngineLeg {
  if (stage === "nightly" && entry.tool === "stryker" && (entry.leg === undefined || entry.leg === "all")) {
    return "linux-x64";
  }
  return resolveEngineLeg(entry, adapterLeg);
}

function isPositiveInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

export function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || value.trim() !== value || value.includes("\\") || value.includes("\0")) {
    return false;
  }
  return !value.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
}

export function readDiskBytes(scanRoot: string, relPath: string): Buffer | undefined {
  return isSafeRelativePath(relPath) ? readRegularFileInRoot(scanRoot, relPath) : undefined;
}

function validateNormalLaneConfig(normalLane: unknown, pointerPrefix: string): SchemaError[] {
  const obj = asObject(normalLane);
  if (!obj) {
    return [
      { pointer: pointerPrefix, message: "normalLane must be an object with budget, p95TargetSeconds and hardSeconds" },
    ];
  }
  const errors: SchemaError[] = [];
  for (const key of Object.keys(obj)) {
    if (key !== "budget" && key !== "p95TargetSeconds" && key !== "hardSeconds") {
      errors.push({ pointer: `${pointerPrefix}/${key}`, message: "unknown key" });
    }
  }
  const p95Ok = isPositiveInt(obj.p95TargetSeconds);
  const hardOk = isPositiveInt(obj.hardSeconds);
  if (!isPositiveInt(obj.budget)) {
    errors.push({ pointer: `${pointerPrefix}/budget`, message: "budget must be a positive integer" });
  }
  if (!p95Ok) {
    errors.push({
      pointer: `${pointerPrefix}/p95TargetSeconds`,
      message: "p95TargetSeconds must be a positive integer",
    });
  }
  if (!hardOk) {
    errors.push({ pointer: `${pointerPrefix}/hardSeconds`, message: "hardSeconds must be a positive integer" });
  }
  if (p95Ok && hardOk && (obj.p95TargetSeconds as number) > (obj.hardSeconds as number)) {
    errors.push({
      pointer: `${pointerPrefix}/p95TargetSeconds`,
      message: "p95TargetSeconds must be less than or equal to hardSeconds",
    });
  }
  return errors;
}

export function engineWorkflowSlug(tool: string): string {
  return tool.replace(/[^a-z0-9_-]/gu, "-");
}

export function validateMutationEnginesConfig(engines: unknown): SchemaError[] {
  if (engines === undefined) return [];
  if (!Array.isArray(engines)) {
    return [{ pointer: "/gates/mutation/engines", message: "engines must be an array" }];
  }
  const toolIdPattern = /^[a-z0-9][a-z0-9._-]*$/u;
  const errors: SchemaError[] = [];
  const seenLanguages = new Set<string>();
  const seenTools = new Set<string>();
  const seenSlugs = new Set<string>();
  for (const [index, rawEntry] of engines.entries()) {
    const base = `/gates/mutation/engines/${index}`;
    const entry = asObject(rawEntry);
    if (!entry) {
      errors.push({ pointer: base, message: "engine entry must be an object" });
      continue;
    }
    if (!isMutationLanguage(entry.language)) {
      errors.push({
        pointer: `${base}/language`,
        message: `unsupported mutation language "${String(entry.language)}"`,
      });
      continue;
    }
    if (seenLanguages.has(entry.language)) {
      errors.push({ pointer: `${base}/language`, message: `duplicate declaration for language "${entry.language}"` });
    }
    seenLanguages.add(entry.language);
    if ("status" in entry) {
      if (entry.status !== "n/a") {
        errors.push({ pointer: `${base}/status`, message: `unsupported status "${String(entry.status)}"` });
      }
      if (!nonEmptyText(entry.reason)) {
        errors.push({ pointer: `${base}/reason`, message: "n/a declaration requires a non-empty reason" });
      }
      continue;
    }
    const tool = nonEmptyText(entry.tool);
    if (!tool || !toolIdPattern.test(tool)) {
      errors.push({ pointer: `${base}/tool`, message: 'tool must match "^[a-z0-9][a-z0-9._-]*$"' });
      continue;
    }
    if (seenTools.has(tool)) {
      errors.push({ pointer: `${base}/tool`, message: `duplicate declaration for tool "${tool}"` });
    } else {
      seenTools.add(tool);
      const slug = engineWorkflowSlug(tool);
      if (seenSlugs.has(slug)) {
        errors.push({ pointer: `${base}/tool`, message: `tool "${tool}" collides with workflow job slug "${slug}"` });
      }
      seenSlugs.add(slug);
    }
    if (
      !Array.isArray(entry.scope) ||
      entry.scope.length === 0 ||
      entry.scope.some((pattern) => !nonEmptyText(pattern))
    ) {
      errors.push({ pointer: `${base}/scope`, message: "scope must contain non-empty patterns" });
    }
    if (!Array.isArray(entry.options) || entry.options.some((option) => !nonEmptyText(option))) {
      errors.push({ pointer: `${base}/options`, message: "options cannot contain empty or whitespace strings" });
    }
    if (entry.leg !== undefined && !VALID_ENGINE_LEGS.has(entry.leg)) {
      errors.push({
        pointer: `${base}/leg`,
        message: 'leg must be "macos-arm64", "linux-x64", "linux-arm64", or "all"',
      });
    }
    if (tool === "stryker" && entry.normalLane !== undefined) {
      errors.push({ pointer: `${base}/normalLane`, message: "normalLane is forbidden on stryker" });
    } else if (entry.normalLane !== undefined) {
      errors.push(...validateNormalLaneConfig(entry.normalLane, `${base}/normalLane`));
    }
  }
  return errors;
}

export function validateMutationConfig(
  mutation: { enabled: boolean; engines?: readonly MutationEngineConfigEntry[] } | undefined,
): SchemaError[] {
  if (mutation === undefined) return [];
  const errors = validateMutationEnginesConfig(mutation.engines);
  if (mutation.engines === undefined || errors.length > 0) return errors;
  const activeCount = mutation.engines.filter(isEngineDeclaration).length;
  if (mutation.enabled && activeCount === 0) {
    errors.push({
      pointer: "/gates/mutation/engines",
      message: "gates.mutation.enabled is true; requires at least one active engine declaration",
    });
  } else if (!mutation.enabled && activeCount > 0) {
    errors.push({
      pointer: "/gates/mutation/engines",
      message: "gates.mutation.enabled is false; active engine declarations are not allowed",
    });
  }
  return errors;
}

function parseJsonRecord(raw: string | undefined): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw as string);
  } catch {}
  return asObject(parsed);
}

function parseMutationBlock(raw: string | undefined): Record<string, unknown> | undefined {
  return asObject(asObject(parseJsonRecord(raw)?.gates)?.mutation);
}

type BootstrapGateDecl = { gate: "G5" | "G6"; rec: Record<string, unknown> };

function collectBootstrapNaDeclarations(declarations: unknown): BootstrapGateDecl[] {
  if (Array.isArray(declarations)) {
    const out: BootstrapGateDecl[] = [];
    for (const item of declarations) {
      const rec = asObject(item);
      if (rec && (rec.gate === "G5" || rec.gate === "G6") && rec.status === "n/a") {
        out.push({ gate: rec.gate, rec });
      }
    }
    return out;
  }
  const map = asObject(declarations);
  if (!map) return [];
  const out: BootstrapGateDecl[] = [];
  for (const gate of ["G5", "G6"] as const) {
    const stageMap = asObject(map[gate]);
    if (!stageMap) continue;
    for (const item of Object.values(stageMap)) {
      const rec = asObject(item);
      if (rec?.status === "n/a") out.push({ gate, rec });
    }
  }
  return out;
}

function hasStrictDecision(value: unknown): boolean {
  return typeof value === "string" && CITED_DECISION.test(value);
}

function recordHasDecisionCitation(rec: Record<string, unknown>): boolean {
  if (rec.decision !== undefined) return hasStrictDecision(rec.decision);
  return typeof rec.reason === "string" && CITED_DECISION_INLINE.test(rec.reason);
}

function hasValidUnmeasuredInitDeclarations(raw: string | undefined): boolean {
  const entries = collectBootstrapNaDeclarations(parseJsonRecord(raw)?.declarations);
  const hasG5 = entries.some((entry) => entry.gate === "G5");
  const hasG6 = entries.some((entry) => entry.gate === "G6");
  return hasG5 && hasG6 && entries.every((entry) => recordHasDecisionCitation(entry.rec));
}

function hasChangedBootstrapDecision(baseRaw: string | undefined, candRaw: string | undefined): boolean {
  const candDecision = parseJsonRecord(candRaw)?.decision;
  return hasStrictDecision(candDecision) && candDecision !== parseJsonRecord(baseRaw)?.decision;
}

function hasDecisionCitationInRatchet(raw: string | undefined): boolean {
  const obj = parseJsonRecord(raw);
  if (!obj) return false;
  if (hasStrictDecision(obj.decision)) return true;
  const profiles = asObject(obj.profiles);
  return profiles !== undefined && Object.values(profiles).some((item) => hasStrictDecision(asObject(item)?.decision));
}

export async function inspectUnmeasuredTransition(params: {
  gate: "G5" | "G6";
  baseSha: string;
  evaluatedSha: string;
  branch?: string;
  scanRoot: string;
  candidateFiles: readonly string[];
  gitOnly?: boolean;
  candRatchetBlob?: string;
  readGitBlob: (sha: string, path: string) => Promise<string | undefined>;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const readCand = async (relPath: string): Promise<string | undefined> => {
    const fromGit = await params.readGitBlob(params.evaluatedSha, relPath);
    if (fromGit !== undefined || params.gitOnly) return fromGit;
    return params.candidateFiles.includes(relPath)
      ? readDiskBytes(params.scanRoot, relPath)?.toString("utf8")
      : undefined;
  };
  const [baseConfigRaw, candConfigRaw] = await Promise.all([
    params.readGitBlob(params.baseSha, "superman.config.json"),
    readCand("superman.config.json"),
  ]);
  const baseMutation = parseMutationBlock(baseConfigRaw);
  const candMutation = parseMutationBlock(candConfigRaw);
  const baseUnmeasured = baseMutation?.enabled === false;
  const candUnmeasured = candMutation?.enabled === false;
  if (candUnmeasured) {
    if (!Array.isArray(candMutation.engines) || candMutation.engines.length === 0) {
      return {
        ok: false,
        reason: `${params.gate}: gates.mutation.enabled is false without declared N/A engine entries; declared unmeasured requires at least one N/A engine entry`,
      };
    }
    if (params.candRatchetBlob !== undefined) {
      return { ok: false, reason: `${params.gate}: declared unmeasured state forbids superman.ratchet.json` };
    }
  }
  const specKind = branchMatches("spec/{slug}", params.branch ?? "");
  if (!baseUnmeasured && candUnmeasured) {
    if (!specKind) {
      return { ok: false, reason: `${params.gate}: only a spec-kind PR can initialize declared unmeasured state` };
    }
    const candBootstrap = await readCand(".superman/ci/bootstrap.json");
    if (!hasValidUnmeasuredInitDeclarations(candBootstrap)) {
      return {
        ok: false,
        reason: `${params.gate}: declared unmeasured initialization requires cited G5 and G6 n/a declarations (<record>#<number>)`,
      };
    }
  } else if (baseUnmeasured && !candUnmeasured) {
    if (!specKind) {
      return {
        ok: false,
        reason: `${params.gate}: only a spec-kind PR can perform the unmeasured-to-measured activation transition`,
      };
    }
    const [baseBootstrap, candBootstrap] = await Promise.all([
      params.readGitBlob(params.baseSha, ".superman/ci/bootstrap.json"),
      readCand(".superman/ci/bootstrap.json"),
    ]);
    if (
      !hasDecisionCitationInRatchet(params.candRatchetBlob) &&
      !hasChangedBootstrapDecision(baseBootstrap, candBootstrap)
    ) {
      return {
        ok: false,
        reason: `${params.gate}: unmeasured-to-measured activation transition requires a decision citation (<record>#<number>)`,
      };
    }
  } else if (
    baseUnmeasured &&
    canonicalJson(baseMutation.engines) !== canonicalJson((candMutation as Record<string, unknown>).engines) &&
    !specKind
  ) {
    return {
      ok: false,
      reason: `${params.gate}: only a spec-kind PR can change declared unmeasured mutation engines`,
    };
  }
  return { ok: true };
}

function hasControlChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateOptionValue(flagPart: string, value: string): string | undefined {
  if (!nonEmptyText(value)) {
    return `G6: engine option "${flagPart}" requires a non-empty value`;
  }
  if (value.startsWith("-")) {
    return `G6: engine option "${flagPart}" requires a value`;
  }
  if (value.trim() !== value) {
    return `G6: engine option "${flagPart}" value cannot have leading or trailing whitespace`;
  }
  if (hasControlChar(value)) {
    return `G6: engine option "${flagPart}" value cannot contain control characters`;
  }
  return undefined;
}

export function validateEngineOptions(
  options: readonly string[],
  allowlist: readonly AllowedOptionSpec[],
): { ok: true; args: string[]; omissions: string[] } | { ok: false; reason: string } {
  const byToken = new Map<string, AllowedOptionSpec>();
  for (const spec of allowlist) {
    byToken.set(spec.flag, spec);
    for (const alias of spec.aliases ?? []) byToken.set(alias, spec);
  }
  const args: string[] = [];
  const omissions: string[] = [];
  let pending: { flagPart: string; spec: AllowedOptionSpec } | undefined;
  for (const token of options) {
    if (pending) {
      const valueErr = validateOptionValue(pending.flagPart, token);
      if (valueErr) return { ok: false, reason: valueErr };
      args.push(pending.spec.flag, token);
      if (pending.spec.omission) omissions.push(`${pending.spec.flag}=${token}`);
      pending = undefined;
      continue;
    }
    if (token === "--") {
      return { ok: false, reason: "G6: declared engine options may not contain -- separator" };
    }
    if (!token.startsWith("-") || token === "-") {
      return { ok: false, reason: `G6: declared engine options may not contain positional argument "${token}"` };
    }
    const eqIndex = token.indexOf("=");
    const flagPart = eqIndex === -1 ? token : token.slice(0, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : token.slice(eqIndex + 1);
    const spec = byToken.get(flagPart);
    if (!spec) {
      return { ok: false, reason: `G6: declared engine option "${token}" is not on the adapter allowlist` };
    }
    if (spec.kind === "boolean") {
      if (inlineValue !== undefined) {
        return { ok: false, reason: `G6: boolean engine option "${flagPart}" does not accept a value` };
      }
      args.push(spec.flag);
      if (spec.omission) omissions.push(spec.flag);
      continue;
    }
    if (inlineValue !== undefined) {
      const valueErr = validateOptionValue(flagPart, inlineValue);
      if (valueErr) return { ok: false, reason: valueErr };
      args.push(spec.flag, inlineValue);
      if (spec.omission) omissions.push(`${spec.flag}=${inlineValue}`);
      continue;
    }
    pending = { flagPart, spec };
  }
  if (pending) {
    return { ok: false, reason: `G6: engine option "${pending.flagPart}" requires a value` };
  }
  return { ok: true, args, omissions };
}

export function checkLegHardSecondsBudget(params: {
  leg: string;
  nonStrykerEngines: readonly { tool: string; hardSeconds: number }[];
  strykerRunsOnLeg: boolean;
}): { ok: true; totalHardSeconds: number } | { ok: false; totalHardSeconds: number; reason: string } {
  const nonStrykerSum = params.nonStrykerEngines.reduce((sum, entry) => sum + entry.hardSeconds, 0);
  const totalHardSeconds = nonStrykerSum + (params.strykerRunsOnLeg ? STRYKER_LEG_OVERHEAD_SECONDS : 0);
  if (totalHardSeconds > NORMAL_LEG_JOB_CAP_SECONDS) {
    return {
      ok: false,
      totalHardSeconds,
      reason: `G6: pull-request normal leg ${params.leg} hardSeconds total ${totalHardSeconds}s exceeds 75-minute job cap (${NORMAL_LEG_JOB_CAP_SECONDS}s)`,
    };
  }
  return { ok: true, totalHardSeconds };
}

function normalizedSpan(span: MutantSpan): (number | null)[] {
  return [span.startLine, span.startColumn ?? null, span.endLine, span.endColumn ?? null];
}

function sortedMutationFields(fields: EngineMutationFields): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const key of Object.keys(fields).sort()) {
    out[key] = fields[key] as string | number | boolean | null;
  }
  return out;
}

function engineLocationKey(params: {
  engine: string;
  file: string;
  line: number;
  span: MutantSpan;
  mutation: EngineMutationFields;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        engine: params.engine,
        file: params.file,
        line: params.line,
        mutation: sortedMutationFields(params.mutation),
        span: normalizedSpan(params.span),
      }),
    )
    .digest("hex");
}

export function computeEngineMutantIdentity(params: {
  engine: string;
  version: string;
  file: string;
  fileSha256: string;
  line: number;
  span: MutantSpan;
  mutation: EngineMutationFields;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        engine: params.engine,
        file: params.file,
        fileSha256: params.fileSha256,
        line: params.line,
        mutation: sortedMutationFields(params.mutation),
        span: normalizedSpan(params.span),
        version: params.version,
      }),
    )
    .digest("hex");
}

function parseMutantSpan(raw: unknown): MutantSpan | undefined {
  const obj = asObject(raw);
  if (!obj || !isPositiveInt(obj.startLine) || !isPositiveInt(obj.endLine) || obj.endLine < obj.startLine) {
    return undefined;
  }
  if (obj.startColumn !== undefined && !isPositiveInt(obj.startColumn)) return undefined;
  if (obj.endColumn !== undefined && !isPositiveInt(obj.endColumn)) return undefined;
  if (obj.startLine === obj.endLine && Number(obj.endColumn) < Number(obj.startColumn)) {
    return undefined;
  }
  return {
    startLine: obj.startLine,
    ...(obj.startColumn !== undefined ? { startColumn: obj.startColumn } : {}),
    endLine: obj.endLine,
    ...(obj.endColumn !== undefined ? { endColumn: obj.endColumn } : {}),
  };
}

function parseMutationFields(raw: unknown): EngineMutationFields | undefined {
  const obj = asObject(raw);
  if (!obj) return undefined;
  const entries = Object.entries(obj);
  if (entries.length === 0) return undefined;
  const out: EngineMutationFields = {};
  for (const [key, value] of entries) {
    if (!nonEmptyText(key) || typeof value !== "string") return undefined;
    out[key] = value;
  }
  return out;
}

export function validateEngineMutantEntry(
  mutant: EngineMutantRecord,
  readFileBytes: (relPath: string) => Buffer | undefined,
): { ok: true; fileSha256: string } | { ok: false; reason: string } {
  if (!isSafeRelativePath(mutant.file)) {
    return { ok: false, reason: `corrupt mutant file path "${String(mutant.file)}"` };
  }
  if (!isPositiveInt(mutant.line)) {
    return { ok: false, reason: `corrupt mutant line for ${mutant.file}` };
  }
  if (!parseMutantSpan(mutant.span)) {
    return { ok: false, reason: `corrupt mutant span for ${mutant.file}:${mutant.line}` };
  }
  if (!parseMutationFields(mutant.mutation)) {
    return { ok: false, reason: `corrupt mutant mutation fields for ${mutant.file}:${mutant.line}` };
  }
  const bytes = readFileBytes(mutant.file);
  if (bytes === undefined) {
    return { ok: false, reason: `missing source file "${mutant.file}"` };
  }
  return { ok: true, fileSha256: createHash("sha256").update(bytes).digest("hex") };
}

function parseEngineAssumptions(raw: unknown): { path: string; sha256: string }[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: { path: string; sha256: string }[] = [];
  for (const item of raw) {
    const obj = asObject(item);
    if (!obj || !isSafeRelativePath(obj.path) || !isSha256Hex(obj.sha256)) {
      return undefined;
    }
    out.push({ path: obj.path, sha256: obj.sha256 });
  }
  return out;
}

function parseSingleEngineDisposition(entry: unknown): EngineReviewedDisposition | string {
  const obj = asObject(entry);
  if (!obj) return "G6: invalid engine disposition record";
  const engine = nonEmptyText(obj.engine);
  const version = nonEmptyText(obj.version);
  const behaviour = nonEmptyText(obj.behaviour);
  const domain = nonEmptyText(obj.domain);
  const argument = nonEmptyText(obj.argument);
  const evidence = nonEmptyText(obj.evidence);
  if (!engine || !version || !behaviour || !domain || !argument || !evidence) {
    return "G6: engine disposition missing required text field";
  }
  if (!isSafeRelativePath(obj.file)) return "G6: engine disposition file must be a safe relative path";
  if (!isSha256Hex(obj.fileSha256)) {
    return "G6: engine disposition fileSha256 must be 64-char hex";
  }
  if (!isPositiveInt(obj.line)) return "G6: engine disposition line must be a positive integer";
  const span = parseMutantSpan(obj.span);
  if (!span) return "G6: engine disposition span is invalid";
  const mutation = parseMutationFields(obj.mutation);
  if (!mutation) return "G6: engine disposition mutation fields must be a non-empty string map";
  if (obj.kind !== "equivalent" && obj.kind !== "temporal") {
    return 'G6: engine disposition kind must be "equivalent" or "temporal"';
  }
  if (!isIsoDate(obj.approved)) {
    return "G6: engine disposition approved must be YYYY-MM-DD";
  }
  const assumptions = parseEngineAssumptions(obj.assumptions);
  if (!assumptions) return "G6: engine disposition assumptions are invalid";
  return {
    engine,
    version,
    file: obj.file,
    fileSha256: obj.fileSha256,
    line: obj.line,
    span,
    mutation,
    kind: obj.kind,
    approved: obj.approved,
    behaviour,
    domain,
    argument,
    evidence,
    assumptions,
  };
}

export function validateEngineDispositions(
  raw: unknown,
): { ok: true; dispositions: EngineReviewedDisposition[] } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, dispositions: [] };
  const obj = asObject(raw);
  if (obj?.version !== 1 || !Array.isArray(obj.dispositions)) {
    return { ok: false, reason: "G6: invalid mutation-dispositions.json" };
  }
  const dispositions: EngineReviewedDisposition[] = [];
  const seen = new Set<string>();
  for (const item of obj.dispositions) {
    const rec = asObject(item);
    if (rec && rec.engine === undefined) continue;
    const parsed = parseSingleEngineDisposition(item);
    if (typeof parsed === "string") return { ok: false, reason: parsed };
    const key = engineLocationKey(parsed);
    if (seen.has(key))
      return { ok: false, reason: `G6: duplicate engine disposition for ${parsed.file}:${parsed.line}` };
    seen.add(key);
    dispositions.push(parsed);
  }
  return { ok: true, dispositions };
}

export type EvaluatedEngineOutcomes =
  | {
      ok: true;
      emptySelection: boolean;
      score?: number;
      denominator: number;
      counts: {
        killed: number;
        survived: number;
        timeout: number;
        equivalent: number;
        compilerRejected: number;
      };
      rawCounts: Record<string, number>;
      blocking: {
        id: string;
        file: string;
        line: number;
        rawOutcome: string;
        outcomeClass: Exclude<G6OutcomeClass, "killed" | "compiler-rejected" | "invalid">;
        identity: string;
        critical?: string;
        reopened?: string;
      }[];
      resolved: { id: string; file: string; identity: string; kind: "equivalent" | "temporal" }[];
    }
  | { ok: false; kind: MutationEngineFailureKind; reason: string };

function checkEngineDispositionMatch(params: {
  disp: EngineReviewedDisposition;
  version: string;
  fileSha256: string;
  outcomeClass: "survived" | "timeout" | "equivalent";
  readFileBytes: (relPath: string) => Buffer | undefined;
}): { active: true } | { active: false; reopened: string } {
  if (params.disp.version !== params.version) {
    return {
      active: false,
      reopened: `engine version changed (${params.disp.version} -> ${params.version})`,
    };
  }
  if (params.disp.fileSha256 !== params.fileSha256) {
    return { active: false, reopened: `source bytes changed for ${params.disp.file}` };
  }
  if (params.outcomeClass === "timeout" && params.disp.kind !== "temporal") {
    return { active: false, reopened: "timeout outcome requires temporal disposition" };
  }
  if (params.outcomeClass !== "timeout" && params.disp.kind !== "equivalent") {
    return { active: false, reopened: `${params.outcomeClass} outcome requires equivalent disposition` };
  }
  for (const assumption of params.disp.assumptions) {
    const bytes = params.readFileBytes(assumption.path);
    if (bytes === undefined || createHash("sha256").update(bytes).digest("hex") !== assumption.sha256) {
      return { active: false, reopened: `domain assumption ${assumption.path} changed` };
    }
  }
  return { active: true };
}

export function evaluateEngineOutcomes(params: {
  engine: string;
  version: string;
  lane: MutationEngineLane;
  outcomeTable: Readonly<Record<string, G6OutcomeClass>>;
  mutants: readonly EngineMutantRecord[];
  dispositions: readonly EngineReviewedDisposition[];
  readFileBytes: (relPath: string) => Buffer | undefined;
}): EvaluatedEngineOutcomes {
  const counts = { killed: 0, survived: 0, timeout: 0, equivalent: 0, compilerRejected: 0 };
  const rawCounts: Record<string, number> = {};
  const blocking: Extract<EvaluatedEngineOutcomes, { ok: true }>["blocking"] = [];
  const resolved: Extract<EvaluatedEngineOutcomes, { ok: true }>["resolved"] = [];
  const dispByLoc = new Map<string, EngineReviewedDisposition>();
  for (const disp of params.dispositions) {
    dispByLoc.set(engineLocationKey(disp), disp);
  }
  const isPrLane = params.lane === "normal" || params.lane === "slow";
  for (const mutant of params.mutants) {
    const cls = Object.hasOwn(params.outcomeTable, mutant.rawOutcome)
      ? params.outcomeTable[mutant.rawOutcome]
      : undefined;
    if (cls === undefined) {
      return {
        ok: false,
        kind: "incomplete-report",
        reason: `G6: engine ${params.engine} reported unknown outcome "${mutant.rawOutcome}"`,
      };
    }
    if (cls === "invalid") {
      return {
        ok: false,
        kind: "incomplete-report",
        reason: `G6: engine ${params.engine} reported invalidating outcome "${mutant.rawOutcome}"`,
      };
    }
    const entryCheck = validateEngineMutantEntry(mutant, params.readFileBytes);
    if (!entryCheck.ok) {
      return {
        ok: false,
        kind: "incomplete-report",
        reason: `G6: engine ${params.engine} reported ${entryCheck.reason}`,
      };
    }
    rawCounts[mutant.rawOutcome] = (rawCounts[mutant.rawOutcome] ?? 0) + 1;
    if (cls === "killed") {
      counts.killed += 1;
      continue;
    }
    if (cls === "compiler-rejected") {
      counts.compilerRejected += 1;
      continue;
    }
    counts[cls] += 1;
    const fileSha256 = entryCheck.fileSha256;
    const identity = computeEngineMutantIdentity({
      engine: params.engine,
      version: params.version,
      file: mutant.file,
      fileSha256,
      line: mutant.line,
      span: mutant.span,
      mutation: mutant.mutation,
    });
    const locKey = engineLocationKey({
      engine: params.engine,
      file: mutant.file,
      line: mutant.line,
      span: mutant.span,
      mutation: mutant.mutation,
    });
    const matched = dispByLoc.get(locKey);
    let reopened: string | undefined;
    if (matched) {
      const check = checkEngineDispositionMatch({
        disp: matched,
        version: params.version,
        fileSha256,
        outcomeClass: cls,
        readFileBytes: params.readFileBytes,
      });
      if (check.active) {
        resolved.push({ id: mutant.id, file: mutant.file, identity, kind: matched.kind });
        continue;
      }
      reopened = check.reopened;
    }
    if (isPrLane || cls === "timeout" || mutant.critical !== undefined) {
      blocking.push({
        id: mutant.id,
        file: mutant.file,
        line: mutant.line,
        rawOutcome: mutant.rawOutcome,
        outcomeClass: cls,
        identity,
        ...(mutant.critical !== undefined ? { critical: mutant.critical } : {}),
        ...(reopened !== undefined ? { reopened } : {}),
      });
    }
  }
  const denominator = counts.killed + counts.survived + counts.timeout + counts.equivalent;
  if (denominator === 0) {
    return {
      ok: true,
      emptySelection: true,
      denominator: 0,
      counts,
      rawCounts,
      blocking,
      resolved,
    };
  }
  return {
    ok: true,
    emptySelection: false,
    score: (counts.killed / denominator) * 100,
    denominator,
    counts,
    rawCounts,
    blocking,
    resolved,
  };
}

export function planEngineSelection(params: {
  selectionRule: string;
  scope: readonly string[];
  baseFiles: readonly string[];
  candidateFiles: readonly string[];
  changedFiles: readonly string[];
  lane: MutationEngineLane;
  measureNewSource: boolean;
}): EngineSelectionPlan {
  const inScope = params.candidateFiles.filter((file) => matchesAny(params.scope, file)).sort();
  if (params.lane === "corpus" || params.lane === "broad") {
    return {
      selectionRule: params.selectionRule,
      changedFiles: [],
      changedLineFiles: [],
      newFiles: [],
      measuredNewFiles: [],
      notMeasured: [],
      wholeFiles: inScope,
    };
  }
  const baseSet = new Set(params.baseFiles);
  const changedSet = new Set(params.changedFiles);
  const changedInScope = inScope.filter((file) => changedSet.has(file));
  const existingChanged = changedInScope.filter((file) => baseSet.has(file));
  const newFiles = changedInScope.filter((file) => !baseSet.has(file));
  const isCompare = params.lane === "compare";
  return {
    selectionRule: params.selectionRule,
    changedFiles: changedInScope,
    changedLineFiles: isCompare ? [] : existingChanged,
    newFiles,
    measuredNewFiles: params.measureNewSource ? newFiles : [],
    notMeasured: params.measureNewSource ? [] : newFiles,
    wholeFiles: isCompare ? existingChanged : [],
  };
}

export function resolveEngineLegDelegation(params: {
  engine: string;
  targetLeg: MutationEngineLeg;
  stage: "pre-pr" | "ci" | "nightly";
  leg: string;
  declarations: readonly GateStatusDeclaration[];
}):
  | { ok: true; mode: "run-local" }
  | { ok: true; mode: "delegated"; delegatedTo: string; reason: string }
  | { ok: false; kind: "policy-refusal"; reason: string } {
  if (params.stage === "pre-pr") return { ok: true, mode: "run-local" };
  const currentLeg = normalizePlatformLeg(params.leg);
  if (params.targetLeg === "all" || normalizePlatformLeg(params.targetLeg) === currentLeg) {
    return { ok: true, mode: "run-local" };
  }
  const verdict = evaluateGateStatus(
    {
      gate: "G6",
      engine: params.engine,
      status: "n/a",
      reason: `${params.engine} delegated to ${params.targetLeg}`,
      requireEngineMatch: true,
    },
    params.declarations,
    { stage: params.stage, leg: currentLeg },
  );
  if (!verdict.ok) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: verdict.reason as string,
    };
  }
  const expectedTarget = normalizePlatformLeg(params.targetLeg);
  const declaredTarget = nonEmptyText((verdict.declaration as GateStatusDeclaration).delegatedTo);
  if (declaredTarget !== undefined && normalizePlatformLeg(declaredTarget) !== expectedTarget) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: `G6: delegation declaration for engine ${params.engine} on ${params.stage}/${currentLeg} delegates to ${declaredTarget}, expected ${expectedTarget}`,
    };
  }
  return { ok: true, mode: "delegated", delegatedTo: expectedTarget, reason: verdict.reason as string };
}

export function buildPolyglotMutationDelegations(
  engines: readonly MutationEngineConfigEntry[],
): GateStatusDeclaration[] {
  const byTool = new Map<string, MutationEngineDeclaration>();
  for (const entry of engines) {
    if (isEngineDeclaration(entry)) byTool.set(entry.tool, entry);
  }
  const active = [...byTool.keys()].sort().map((tool) => byTool.get(tool) as MutationEngineDeclaration);
  const declarations: GateStatusDeclaration[] = [];
  for (const stage of ["ci", "nightly"] as const) {
    for (const engine of active) {
      const targetLeg = resolveStageEngineLeg(engine, stage);
      if (targetLeg === "all") continue;
      for (const leg of NATIVE_PLATFORM_LEGS) {
        if (leg === targetLeg) continue;
        declarations.push({
          gate: "G6",
          engine: engine.tool,
          stage,
          leg,
          status: "n/a",
          delegatedTo: targetLeg,
          reason: `${engine.tool} runs on ${targetLeg}; delegated from ${leg}`,
        });
      }
    }
    if (active.length === 0) continue;
    for (const leg of NATIVE_PLATFORM_LEGS) {
      const anyRunsHere = active.some((engine) => {
        const targetLeg = resolveStageEngineLeg(engine, stage);
        return targetLeg === "all" || targetLeg === leg;
      });
      if (!anyRunsHere) {
        declarations.push({
          gate: "G6",
          stage,
          leg,
          status: "n/a",
          reason: `all declared mutation engines run on delegated legs outside ${leg}`,
        });
      }
    }
  }
  return declarations;
}
