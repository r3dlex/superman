/**
 * Protected quality inventory and policy declaration validator (ticket 05,
 * carried from ticket 02). Validates `.superman/ci/bootstrap.json`,
 * `.superman/ci/critical-campaign.json`, `.superman/ci/mutation-dispositions.json`,
 * `.superman/ci/coverage.json`, and `biome.json`, failing closed on missing,
 * empty, stale, weakened, or malformed declarations.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, posix, sep } from "node:path";
import { asObject } from "../json.ts";
import { type EngineReviewedDisposition, validateEngineDispositions } from "./mutationEngine.ts";

export type InventoryValidationOptions = {
  root: string;
  readFile?: (relativePath: string) => Buffer | undefined;
  allowReopenedDispositions?: boolean;
};

export type InventoryValidationResult = {
  ok: boolean;
  errors: string[];
};

type Reader = (relativePath: string) => Buffer | undefined;

const BOOTSTRAP_PATH = ".superman/ci/bootstrap.json";
const CAMPAIGN_PATH = ".superman/ci/critical-campaign.json";
const DISPOSITIONS_PATH = ".superman/ci/mutation-dispositions.json";
const COVERAGE_PATH = ".superman/ci/coverage.json";
const BIOME_PATH = "biome.json";

const GATE_ID = /^G(?:[1-9]|1[0-3])$/u;
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;
const DISPOSITION_TEXT_FIELDS = ["behaviour", "domain", "argument", "evidence"] as const;
const REQUIRED_STAGES = ["pre-commit", "pre-pr", "ci", "nightly"] as const;
const FULL_STAGE_GATES = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"] as const;
const COVERAGE_METRICS = ["lines", "statements", "branches", "functions"] as const;
const COVERAGE_ARRAY_FIELDS = ["product", "node", "tests", "exclude"] as const;
const BIOME_ERROR_RULES = ["noExplicitAny", "noTsIgnore", "noImportCycles"] as const;
const ADVISORY_LEVELS: ReadonlySet<unknown> = new Set(["info", "warn", "hint"]);
const BIOME_ADVISORIES = [
  { rule: "noExcessiveCognitiveComplexity", option: "maxAllowedComplexity", maxAllowed: 15 },
  { rule: "noExcessiveLinesPerFunction", option: "maxLines", maxAllowed: 50 },
  { rule: "useMaxParams", option: "max", maxAllowed: 4 },
] as const;
const ADVISORY_CEILINGS = [
  ["cognitiveComplexity", 15],
  ["functionLines", 50],
  ["parameters", 4],
] as const;

function defaultReader(root: string): Reader {
  return (relativePath: string): Buffer | undefined => {
    try {
      const canonicalRoot = realpathSync(root);
      const target = join(canonicalRoot, relativePath);
      if (!lstatSync(target).isFile()) return undefined;
      const resolved = realpathSync(target);
      if (resolved.startsWith(`${canonicalRoot}${sep}`)) return readFileSync(resolved);
    } catch {
      // Missing root, missing file, or unreadable path fails closed as undefined.
    }
    return undefined;
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function safeRelativePath(value: unknown): string | undefined {
  const text = nonEmptyString(value);
  if (text === undefined || text.startsWith("/") || text.includes("\\") || text.split("/").includes("..")) {
    return undefined;
  }
  return text;
}

function readSafeFile(readFile: Reader, rawPath: unknown): Buffer | undefined {
  const path = safeRelativePath(rawPath);
  return path === undefined ? undefined : readFile(path);
}

function positiveInteger(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;
}

function nonEmptyStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  return value.every((item) => nonEmptyString(item) !== undefined) ? (value as string[]) : undefined;
}

function readJsonObject(readFile: Reader, path: string, errors: string[]): Record<string, unknown> | undefined {
  const bytes = readFile(path);
  if (bytes === undefined) {
    errors.push(`${path}: missing required policy declaration`);
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    errors.push(`${path}: malformed JSON`);
    return undefined;
  }
  const object = asObject(raw);
  if (object === undefined) errors.push(`${path}: must be a JSON object`);
  return object;
}

function validateUniqueExistingPaths(raw: unknown, label: string, readFile: Reader, errors: string[]): void {
  if (!Array.isArray(raw) || raw.length === 0) {
    errors.push(`${label} must be a non-empty path array`);
    return;
  }
  const seen = new Set<string>();
  for (const item of raw) {
    const path = safeRelativePath(item);
    if (path === undefined) {
      errors.push(`${label} contains an invalid path entry`);
    } else if (seen.has(path)) {
      errors.push(`${label} contains duplicate entry ${path}`);
    } else {
      seen.add(path);
      if (readFile(path) === undefined) {
        errors.push(`${label} references missing file ${path}`);
      }
    }
  }
}

function validateStageGates(stageName: string, rawGates: unknown, feedback: unknown, errors: string[]): void {
  if (!Array.isArray(rawGates) || rawGates.length === 0) {
    errors.push(`${BOOTSTRAP_PATH}: stage ${stageName} must declare a non-empty gates array`);
    return;
  }
  const seen = new Set<string>();
  for (const gate of rawGates) {
    if (typeof gate !== "string" || !GATE_ID.test(gate)) {
      errors.push(`${BOOTSTRAP_PATH}: stage ${stageName} declares invalid gate ID ${String(gate)}`);
    } else if (seen.has(gate)) {
      errors.push(`${BOOTSTRAP_PATH}: stage ${stageName} declares duplicate gate ID ${gate}`);
    } else {
      seen.add(gate);
    }
  }
  if (feedback === "full") {
    for (const required of FULL_STAGE_GATES) {
      if (!seen.has(required)) {
        errors.push(`${BOOTSTRAP_PATH}: full stage ${stageName} omits required gate ${required}`);
      }
    }
  }
}

function validateBootstrapTools(raw: unknown, errors: string[]): void {
  const tools = asObject(raw);
  if (tools === undefined || Object.keys(tools).length === 0) {
    errors.push(`${BOOTSTRAP_PATH}: tools must be a non-empty JSON object`);
    return;
  }
  for (const [name, version] of Object.entries(tools)) {
    if (nonEmptyString(version) === undefined) {
      errors.push(`${BOOTSTRAP_PATH}: tools.${name} must be a non-empty pinned version string`);
    }
  }
}

function validateStages(raw: unknown, errors: string[]): void {
  const stages = asObject(raw);
  if (stages === undefined) {
    errors.push(`${BOOTSTRAP_PATH}: stages must be a JSON object`);
    return;
  }
  const stageGates = new Map<string, string>();
  for (const name of REQUIRED_STAGES) {
    const stage = asObject(stages[name]);
    if (stage === undefined) {
      errors.push(`${BOOTSTRAP_PATH}: missing required stage ${name}`);
      continue;
    }
    const { feedback, scope, gates } = stage;
    if (feedback !== "partial" && feedback !== "full") {
      errors.push(`${BOOTSTRAP_PATH}: stage ${name} must declare feedback as partial or full`);
    } else if ((feedback === "partial" && scope !== "staged") || (feedback === "full" && scope !== "full")) {
      errors.push(`${BOOTSTRAP_PATH}: stage ${name} scope ${String(scope)} mismatches feedback ${feedback}`);
    }
    validateStageGates(name, gates, feedback, errors);
    if (Array.isArray(gates)) stageGates.set(name, JSON.stringify(gates));
  }
  const prePr = stageGates.get("pre-pr");
  const ci = stageGates.get("ci");
  if (prePr !== undefined && ci !== undefined && prePr !== ci) {
    errors.push(`${BOOTSTRAP_PATH}: pre-pr and ci stages must declare identical gate inventories`);
  }
}

function validateBootstrapAdvisories(raw: unknown, errors: string[]): void {
  const advisories = asObject(raw);
  if (advisories === undefined) {
    errors.push(`${BOOTSTRAP_PATH}: quality.advisories must be a JSON object`);
    return;
  }
  for (const [key, ceiling] of ADVISORY_CEILINGS) {
    const limit = positiveInteger(advisories[key]);
    if (limit === undefined || limit > ceiling) {
      errors.push(`${BOOTSTRAP_PATH}: quality.advisories.${key} must be a positive integer <= ${ceiling}`);
    }
  }
}

function validateBootstrapDuplication(raw: unknown, errors: string[]): void {
  const duplication = asObject(raw);
  if (duplication === undefined) {
    errors.push(`${BOOTSTRAP_PATH}: quality.duplication must be a JSON object`);
    return;
  }
  if (nonEmptyString(duplication.corpus) === undefined) {
    errors.push(`${BOOTSTRAP_PATH}: quality.duplication.corpus must be a non-empty string`);
  }
  if (positiveInteger(duplication.minTokens) === undefined) {
    errors.push(`${BOOTSTRAP_PATH}: quality.duplication.minTokens must be a positive integer`);
  }
  if (positiveInteger(duplication.minLines) === undefined) {
    errors.push(`${BOOTSTRAP_PATH}: quality.duplication.minLines must be a positive integer`);
  }
}

function validateBootstrapCriticalEntry(
  rawEntry: unknown,
  seenIds: Set<string>,
  readFile: Reader,
  errors: string[],
): void {
  const entry = asObject(rawEntry);
  if (entry === undefined) {
    errors.push(`${BOOTSTRAP_PATH}: quality.mutation.critical entry must be an object`);
    return;
  }
  const id = nonEmptyString(entry.id);
  if (id === undefined) {
    errors.push(`${BOOTSTRAP_PATH}: quality.mutation.critical entry must declare non-empty id`);
  } else if (seenIds.has(id)) {
    errors.push(`${BOOTSTRAP_PATH}: quality.mutation.critical contains duplicate id ${id}`);
  } else {
    seenIds.add(id);
  }
  const label = id ?? "<unknown>";
  if (readSafeFile(readFile, entry.module) === undefined) {
    errors.push(`${BOOTSTRAP_PATH}: critical mapping ${label} references missing module ${String(entry.module)}`);
  }
  if (readSafeFile(readFile, entry.case) === undefined) {
    errors.push(`${BOOTSTRAP_PATH}: critical mapping ${label} references missing case ${String(entry.case)}`);
  }
  if (entry.runner !== "vitest" && entry.runner !== "node-test") {
    errors.push(`${BOOTSTRAP_PATH}: critical mapping ${label} must declare runner as vitest or node-test`);
  }
}

function validateBootstrapMutation(raw: unknown, readFile: Reader, errors: string[]): void {
  const mutation = asObject(raw);
  if (mutation === undefined) {
    errors.push(`${BOOTSTRAP_PATH}: quality.mutation must be a JSON object`);
    return;
  }
  if (nonEmptyStringArray(mutation.scope) === undefined) {
    errors.push(`${BOOTSTRAP_PATH}: quality.mutation.scope must be a non-empty string array`);
  }
  if (mutation.pullRequestScope !== undefined && nonEmptyStringArray(mutation.pullRequestScope) === undefined) {
    errors.push(`${BOOTSTRAP_PATH}: quality.mutation.pullRequestScope must be a non-empty string array`);
  }
  if (mutation.budget !== undefined && positiveInteger(mutation.budget) === undefined) {
    errors.push(`${BOOTSTRAP_PATH}: quality.mutation.budget must be a positive integer`);
  }
  if (mutation.concurrency !== undefined && positiveInteger(mutation.concurrency) === undefined) {
    errors.push(`${BOOTSTRAP_PATH}: quality.mutation.concurrency must be a positive integer`);
  }
  if (!Array.isArray(mutation.critical) || mutation.critical.length === 0) {
    errors.push(`${BOOTSTRAP_PATH}: quality.mutation.critical must be a non-empty array`);
    return;
  }
  const seenIds = new Set<string>();
  for (const entry of mutation.critical) {
    validateBootstrapCriticalEntry(entry, seenIds, readFile, errors);
  }
}

function validateBootstrap(readFile: Reader, errors: string[]): void {
  const doc = readJsonObject(readFile, BOOTSTRAP_PATH, errors);
  if (doc === undefined) return;
  if (doc.version !== 1) errors.push(`${BOOTSTRAP_PATH}: version must be 1`);
  if (doc.tools !== undefined) validateBootstrapTools(doc.tools, errors);
  validateUniqueExistingPaths(doc.policyInputs, `${BOOTSTRAP_PATH}: policyInputs`, readFile, errors);
  validateStages(doc.stages, errors);
  const quality = asObject(doc.quality);
  if (quality === undefined) {
    errors.push(`${BOOTSTRAP_PATH}: quality must be a JSON object`);
    return;
  }
  validateBootstrapAdvisories(quality.advisories, errors);
  validateBootstrapDuplication(quality.duplication, errors);
  validateBootstrapMutation(quality.mutation, readFile, errors);
}

function validateCampaignFaults(rawFaults: unknown, anchor: string, label: string, errors: string[]): void {
  if (!Array.isArray(rawFaults) || rawFaults.length === 0) {
    errors.push(`${CAMPAIGN_PATH}: ${label} faults must be a non-empty array`);
    return;
  }
  for (const rawFault of rawFaults) {
    const fault = asObject(rawFault);
    if (fault === undefined) {
      errors.push(`${CAMPAIGN_PATH}: ${label} fault entry must be an object`);
      continue;
    }
    const replaced = nonEmptyString(fault.replaced);
    if (replaced === undefined || !anchor.includes(replaced)) {
      errors.push(`${CAMPAIGN_PATH}: ${label} fault replaced text must appear in span anchor`);
    }
    if (nonEmptyString(fault.mutatorName) === undefined || nonEmptyString(fault.case) === undefined) {
      errors.push(`${CAMPAIGN_PATH}: ${label} fault must declare non-empty mutatorName and case`);
    }
    if (typeof fault.replacement !== "string") {
      errors.push(`${CAMPAIGN_PATH}: ${label} fault replacement must be a string`);
    }
  }
}

function validateSpanAnchor(bytes: Buffer, span: Record<string, unknown>, label: string, errors: string[]): void {
  const anchor = span.anchor as string;
  const count = bytes.toString("utf8").split(anchor).length - 1;
  if (span.occurrence === undefined) {
    if (count !== 1) errors.push(`${CAMPAIGN_PATH}: ${label} anchor has ${count} match(es); expected 1`);
    return;
  }
  const occurrence = nonNegativeInteger(span.occurrence);
  if (occurrence === undefined || occurrence >= count) {
    errors.push(`${CAMPAIGN_PATH}: ${label} span occurrence ${String(span.occurrence)} is invalid`);
  }
}

function validateCampaignSpan(
  rawSpan: unknown,
  context: { root: string; groupId: string },
  readFile: Reader,
  errors: string[],
): void {
  const span = asObject(rawSpan);
  if (span === undefined) {
    errors.push(`${CAMPAIGN_PATH}: group ${context.groupId} span must be an object`);
    return;
  }
  const modulePath = safeRelativePath(span.module);
  const fullPath = modulePath === undefined ? undefined : posix.join(context.root, modulePath);
  const bytes = fullPath === undefined ? undefined : readFile(fullPath);
  if (bytes === undefined) {
    errors.push(`${CAMPAIGN_PATH}: group ${context.groupId} span references missing module ${String(span.module)}`);
  }
  const anchor = nonEmptyString(span.anchor);
  if (anchor === undefined) {
    errors.push(`${CAMPAIGN_PATH}: group ${context.groupId} span must declare non-empty anchor`);
    return;
  }
  if (bytes !== undefined) validateSpanAnchor(bytes, span, `group ${context.groupId} (${fullPath})`, errors);
  validateCampaignFaults(span.faults, anchor, `group ${context.groupId}`, errors);
}

function validateCampaignGroup(
  rawGroup: unknown,
  context: { root: string | undefined; seenIds: Set<string> },
  readFile: Reader,
  errors: string[],
): void {
  const group = asObject(rawGroup);
  if (group === undefined) {
    errors.push(`${CAMPAIGN_PATH}: group entry must be an object`);
    return;
  }
  const id = nonEmptyString(group.id);
  if (id === undefined) {
    errors.push(`${CAMPAIGN_PATH}: group must declare non-empty id`);
  } else if (context.seenIds.has(id)) {
    errors.push(`${CAMPAIGN_PATH}: duplicate group id ${id}`);
  } else {
    context.seenIds.add(id);
  }
  const label = id ?? "<unknown>";
  if (nonEmptyString(group.name) === undefined || nonEmptyString(group.platform) === undefined) {
    errors.push(`${CAMPAIGN_PATH}: group ${label} must declare non-empty name and platform`);
  }
  if (readSafeFile(readFile, group.case) === undefined) {
    errors.push(`${CAMPAIGN_PATH}: group ${label} references missing case ${String(group.case)}`);
  }
  if (!Array.isArray(group.spans) || group.spans.length === 0) {
    errors.push(`${CAMPAIGN_PATH}: group ${label} must declare a non-empty spans array`);
    return;
  }
  if (context.root !== undefined) {
    for (const span of group.spans) {
      validateCampaignSpan(span, { root: context.root, groupId: label }, readFile, errors);
    }
  }
}

function validateCriticalCampaign(readFile: Reader, errors: string[]): void {
  const doc = readJsonObject(readFile, CAMPAIGN_PATH, errors);
  if (doc === undefined) return;
  if (doc.version !== 1) errors.push(`${CAMPAIGN_PATH}: version must be 1`);
  const root = safeRelativePath(doc.root);
  if (root === undefined) errors.push(`${CAMPAIGN_PATH}: root must be a safe relative path`);
  if (!Array.isArray(doc.groups) || doc.groups.length === 0) {
    errors.push(`${CAMPAIGN_PATH}: groups must be a non-empty array`);
    return;
  }
  const seenIds = new Set<string>();
  for (const group of doc.groups) {
    validateCampaignGroup(group, { root, seenIds }, readFile, errors);
  }
}

type DispositionValidationCtx = {
  readFile: Reader;
  allowReopened: boolean;
  errors: string[];
};

function validateSingleAssumption(rawAssumption: unknown, label: string, ctx: DispositionValidationCtx): void {
  const assumption = asObject(rawAssumption);
  if (assumption === undefined) {
    ctx.errors.push(`${DISPOSITIONS_PATH}: disposition ${label} assumption must be an object`);
    return;
  }
  const expectedHash =
    typeof assumption.sha256 === "string" && SHA256_HEX.test(assumption.sha256) ? assumption.sha256 : undefined;
  if (expectedHash === undefined) {
    ctx.errors.push(`${DISPOSITIONS_PATH}: disposition ${label} assumption must declare a 64-char hex sha256`);
  }
  const path = safeRelativePath(assumption.path);
  if (path === undefined) {
    ctx.errors.push(`${DISPOSITIONS_PATH}: disposition ${label} assumption must declare a safe relative path`);
    return;
  }
  const bytes = ctx.readFile(path);
  if (bytes === undefined) {
    ctx.errors.push(`${DISPOSITIONS_PATH}: disposition ${label} references missing assumption file ${path}`);
    return;
  }
  if (expectedHash === undefined || ctx.allowReopened) return;
  const actualHash = createHash("sha256").update(bytes).digest("hex");
  if (actualHash !== expectedHash) {
    ctx.errors.push(
      `${DISPOSITIONS_PATH}: disposition ${label} has stale assumption ${path} (expected ${expectedHash}, actual ${actualHash})`,
    );
  }
}

function validateDispositionAssumptions(rawAssumptions: unknown, label: string, ctx: DispositionValidationCtx): void {
  if (!Array.isArray(rawAssumptions) || rawAssumptions.length === 0) {
    ctx.errors.push(`${DISPOSITIONS_PATH}: disposition ${label} must declare a non-empty assumptions array`);
    return;
  }
  for (const rawAssumption of rawAssumptions) {
    validateSingleAssumption(rawAssumption, label, ctx);
  }
}

function validDispositionKindStatus(kind: unknown, status: unknown): boolean {
  if (kind === "equivalent") return status === "Survived" || status === "NoCoverage";
  if (kind === "temporal") return status === "Timeout";
  return false;
}

function validateDispositionIdentity(
  entry: Record<string, unknown>,
  seen: Set<string>,
  readFile: Reader,
  errors: string[],
): string {
  const identity = nonEmptyString(entry.identity);
  const file = safeRelativePath(entry.file);
  const label = `${String(entry.file)}#${identity ?? "<unknown>"}`;
  if (identity === undefined) errors.push(`${DISPOSITIONS_PATH}: disposition ${label} must declare non-empty identity`);
  if (readSafeFile(readFile, entry.file) === undefined) {
    errors.push(`${DISPOSITIONS_PATH}: disposition ${label} references missing file ${String(entry.file)}`);
  }
  if (identity !== undefined && file !== undefined) {
    const key = `${file}\0${identity}`;
    if (seen.has(key)) errors.push(`${DISPOSITIONS_PATH}: duplicate disposition ${label}`);
    else seen.add(key);
  }
  return label;
}

function validateDisposition(rawEntry: unknown, seen: Set<string>, ctx: DispositionValidationCtx): void {
  const entry = asObject(rawEntry);
  if (entry === undefined) {
    ctx.errors.push(`${DISPOSITIONS_PATH}: disposition entry must be an object`);
    return;
  }
  const label = validateDispositionIdentity(entry, seen, ctx.readFile, ctx.errors);
  if (!validDispositionKindStatus(entry.kind, entry.status)) {
    ctx.errors.push(
      `${DISPOSITIONS_PATH}: disposition ${label} has invalid kind/status (${String(entry.kind)}/${String(entry.status)})`,
    );
  }
  for (const field of DISPOSITION_TEXT_FIELDS) {
    if (nonEmptyString(entry[field]) === undefined) {
      ctx.errors.push(`${DISPOSITIONS_PATH}: disposition ${label} must declare non-empty ${field}`);
    }
  }
  if (typeof entry.approved !== "string" || !ISO_DATE.test(entry.approved)) {
    ctx.errors.push(`${DISPOSITIONS_PATH}: disposition ${label} must declare YYYY-MM-DD approved date`);
  }
  validateDispositionAssumptions(entry.assumptions, label, ctx);
}

function validateEngineDispositionRecord(disp: EngineReviewedDisposition, ctx: DispositionValidationCtx): void {
  const label = `${disp.engine}:${disp.file}:${disp.line}`;
  const fileBytes = ctx.readFile(disp.file);
  if (fileBytes === undefined) {
    ctx.errors.push(`${DISPOSITIONS_PATH}: disposition ${label} references missing file ${disp.file}`);
  } else if (!ctx.allowReopened) {
    const actualHash = createHash("sha256").update(fileBytes).digest("hex");
    if (actualHash !== disp.fileSha256) {
      ctx.errors.push(
        `${DISPOSITIONS_PATH}: disposition ${label} has stale fileSha256 for ${disp.file} (expected ${disp.fileSha256}, actual ${actualHash})`,
      );
    }
  }
  for (const assumption of disp.assumptions) {
    validateSingleAssumption(assumption, label, ctx);
  }
}

function validateMutationDispositions(ctx: DispositionValidationCtx): void {
  const doc = readJsonObject(ctx.readFile, DISPOSITIONS_PATH, ctx.errors);
  if (doc === undefined) return;
  if (doc.version !== 1) ctx.errors.push(`${DISPOSITIONS_PATH}: version must be 1`);
  if (!Array.isArray(doc.dispositions) || doc.dispositions.length === 0) {
    ctx.errors.push(`${DISPOSITIONS_PATH}: dispositions must be a non-empty array`);
    return;
  }
  const seen = new Set<string>();
  const engineEntries: unknown[] = [];
  for (const entry of doc.dispositions) {
    const rec = asObject(entry);
    if (rec !== undefined && rec.engine !== undefined) {
      engineEntries.push(entry);
      continue;
    }
    validateDisposition(entry, seen, ctx);
  }
  const engineRes = validateEngineDispositions({ version: 1, dispositions: engineEntries });
  if (!engineRes.ok) {
    ctx.errors.push(`${DISPOSITIONS_PATH}: ${engineRes.reason}`);
    return;
  }
  for (const disp of engineRes.dispositions) {
    validateEngineDispositionRecord(disp, ctx);
  }
}

function validateDenoCoverage(raw: unknown, readFile: Reader, errors: string[]): void {
  const deno = asObject(raw);
  if (deno === undefined) {
    errors.push(`${COVERAGE_PATH}: deno inventory must be a JSON object`);
    return;
  }
  if (safeRelativePath(deno.root) === undefined) {
    errors.push(`${COVERAGE_PATH}: deno.root must be a safe relative path`);
  }
  if (nonEmptyStringArray(deno.patterns) === undefined) {
    errors.push(`${COVERAGE_PATH}: deno.patterns must be a non-empty string array`);
  }
  validateUniqueExistingPaths(deno.members, `${COVERAGE_PATH}: deno.members`, readFile, errors);
  if (readSafeFile(readFile, deno.collector) === undefined) {
    errors.push(`${COVERAGE_PATH}: deno.collector references missing file ${String(deno.collector)}`);
  }
}

function validateCoverage(readFile: Reader, errors: string[]): void {
  const doc = readJsonObject(readFile, COVERAGE_PATH, errors);
  if (doc === undefined) return;
  if (doc.version !== 1) errors.push(`${COVERAGE_PATH}: version must be 1`);
  if (doc.target !== 100) errors.push(`${COVERAGE_PATH}: target must be 100`);
  const minimum = asObject(doc.minimum);
  if (minimum === undefined) {
    errors.push(`${COVERAGE_PATH}: minimum must be a JSON object`);
  } else {
    for (const metric of COVERAGE_METRICS) {
      const floor = minimum[metric];
      if (!Number.isFinite(floor) || (floor as number) < 90 || (floor as number) > 100) {
        errors.push(`${COVERAGE_PATH}: minimum.${metric} must be a finite number in [90, 100]`);
      }
    }
  }
  for (const field of COVERAGE_ARRAY_FIELDS) {
    if (nonEmptyStringArray(doc[field]) === undefined) {
      errors.push(`${COVERAGE_PATH}: ${field} must be a non-empty string array`);
    }
  }
  validateDenoCoverage(doc.deno, readFile, errors);
}

function validateBiomeAdvisory(
  complexity: Record<string, unknown>,
  spec: (typeof BIOME_ADVISORIES)[number],
  errors: string[],
): void {
  const rule = asObject(complexity[spec.rule]);
  if (rule === undefined) {
    errors.push(`${BIOME_PATH}: missing required advisory rule ${spec.rule}`);
    return;
  }
  if (!ADVISORY_LEVELS.has(rule.level)) {
    errors.push(`${BIOME_PATH}: advisory rule ${spec.rule} must use level info, warn, or hint`);
  }
  const ruleOptions = asObject(rule.options);
  const threshold = ruleOptions === undefined ? undefined : positiveInteger(ruleOptions[spec.option]);
  if (threshold === undefined || threshold > spec.maxAllowed) {
    errors.push(`${BIOME_PATH}: advisory rule ${spec.rule}.${spec.option} must be in [1, ${spec.maxAllowed}]`);
  }
  if (
    spec.rule === "noExcessiveLinesPerFunction" &&
    ruleOptions !== undefined &&
    (ruleOptions.skipBlankLines !== false || ruleOptions.skipIifes !== false)
  ) {
    errors.push(`${BIOME_PATH}: advisory rule ${spec.rule} must pin skipBlankLines=false and skipIifes=false`);
  }
}

function validateBiomeComplexity(raw: unknown, errors: string[]): void {
  const complexity = asObject(raw);
  if (complexity === undefined) {
    errors.push(`${BIOME_PATH}: linter.rules.complexity must be a JSON object`);
    return;
  }
  for (const spec of BIOME_ADVISORIES) {
    validateBiomeAdvisory(complexity, spec, errors);
  }
}

function validateBiome(readFile: Reader, errors: string[]): void {
  const doc = readJsonObject(readFile, BIOME_PATH, errors);
  if (doc === undefined) return;
  const linter = asObject(doc.linter);
  if (linter === undefined) {
    errors.push(`${BIOME_PATH}: linter must be a JSON object`);
    return;
  }
  if (linter.enabled !== true) errors.push(`${BIOME_PATH}: linter.enabled must be true`);
  const rules = asObject(linter.rules);
  if (rules === undefined) {
    errors.push(`${BIOME_PATH}: linter.rules must be a JSON object`);
    return;
  }
  const suspicious = asObject(rules.suspicious);
  if (suspicious === undefined) {
    errors.push(`${BIOME_PATH}: linter.rules.suspicious must be a JSON object`);
  } else {
    for (const rule of BIOME_ERROR_RULES) {
      if (suspicious[rule] !== "error") {
        errors.push(`${BIOME_PATH}: correctness rule suspicious.${rule} must be "error"`);
      }
    }
  }
  validateBiomeComplexity(rules.complexity, errors);
}

export function validatePolicyInventories(options: InventoryValidationOptions): InventoryValidationResult {
  const readFile = options.readFile ?? defaultReader(options.root);
  const errors: string[] = [];
  validateBootstrap(readFile, errors);
  validateCriticalCampaign(readFile, errors);
  validateMutationDispositions({ readFile, allowReopened: options.allowReopenedDispositions === true, errors });
  validateCoverage(readFile, errors);
  validateBiome(readFile, errors);
  return { ok: errors.length === 0, errors };
}
