import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfigOrFail, type TypecheckCommands } from "../config.ts";
import { configPairPendingMessage, pendingConfigPairTemp } from "../configPair.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import type { ExecHost, ExecResult } from "../exec.ts";
import { matchesAny } from "../glob.ts";
import type { ReceiptResultInput } from "../receipt.ts";
import { explainFailure, listOutcome, runInTurn, runTool, type ToolRunOptions } from "../runTool.ts";
import { runSkillsVerify } from "../skills.ts";
import { archgateNpmShimMessage, findArchgateNpmShim, toolEnvironment } from "../toolEnv.ts";
import { extractFrontmatter, parseYaml } from "../wiki/yaml.ts";
import type { G2TargetUnit } from "./g2Units.ts";
import {
  classifyG11DependencyEvidence,
  evaluateDenoAuditOutput,
  type G11DependencyClassification,
  preflightDenoAudit,
  resolveG11DenoPin,
} from "./g11DependencyAudit.ts";
import {
  evaluateGateStatus,
  G11_ABSENCE_ONLY_BASIS,
  G11_FALLBACK_AUDIT_COMMAND,
  type G11DelegationDeclaration,
  type GateStatusDeclaration,
  normalizePlatformLeg,
  type RuleUnarmedDeclaration,
  resolveG11Delegation,
  validateRuleUnarmed,
} from "./qualityPolicy.ts";

type G2CacheUnitSpec = {
  gate: "G2-typecheck" | "G2-test";
  target: string;
  argv: readonly string[];
  files: readonly string[];
  runtimeAssets?: readonly string[];
  nonImportInputs?: readonly string[];
  extraTools?: readonly string[];
  corpusScope: "full-corpus" | "target-scope";
};

export type DirectGateContext = {
  root: string;
  scanRoot: string;
  baseSha: string;
  evaluatedSha?: string;
  stage: "pre-pr" | "ci" | "nightly";
  leg: string;
  host?: ExecHost;
  env: Record<string, string | undefined>;
  declaredEnv?: readonly string[];
  now: () => Date;
  tools: Record<string, string>;
  g11Delegations: readonly G11DelegationDeclaration[];
  gateDeclarations: readonly GateStatusDeclaration[];
  ruleDeclarations?: readonly RuleUnarmedDeclaration[];
  sourceFiles?: readonly string[];
  testFiles?: readonly string[];
  typecheckCommands?: TypecheckCommands;
  typecheckUnits?: readonly G2TargetUnit[];
  testArgv?: readonly string[];
  testArgvs?: readonly (readonly string[])[];
  testUnits?: readonly G2TargetUnit[];
  criticalTestArgvs?: readonly (readonly string[])[];
  denoCheckSources?: readonly string[];
  denoCheckFlags?: readonly string[];
  cacheRunG2Unit?: (
    unit: G2CacheUnitSpec,
    executeFresh: () => Promise<ReceiptResultInput>,
  ) => Promise<ReceiptResultInput>;
  timeoutMs?: number;
};

type AdvisoryCohort = "product-runtime" | "bootstrap-rules" | "tests-fixtures" | "other";
type AdvisoryFinding = {
  file: string;
  line: number | null;
  rule: string;
  cohort: AdvisoryCohort;
  message: string;
};

const DEFAULT_TIMEOUT_MS = 120_000;
const ARCHGATE_TIMEOUT_MS = 300_000;
const VITEST_TIMEOUT_MS = 600_000;
const TRIVY_TIMEOUT_MS = 1_200_000;
const TOOL_MAX_BYTES = 16 * 1024 * 1024;
const TRIVY_FUTURE_SKEW_MS = 60_000;
const DENO_CHECK_FLAGS = ["--no-config", "--no-lock", "--no-npm", "--no-remote"] as const;
const HOMEBREW_DENO_BIN = "/opt/homebrew/bin/deno";
const TRIVY_FORBIDDEN = /^(?:\.trivyignore|trivy\.(?:ya?ml|json|toml))/iu;
const TSRS_FAST_FLAG = /--fast\b(?![\s"',=]*false)/u;
const ADVISORY_RULES = new Set([
  "lint/complexity/noExcessiveCognitiveComplexity",
  "lint/complexity/noExcessiveLinesPerFunction",
  "lint/complexity/useMaxParams",
]);
const KNIP_CATEGORIES = [
  "binaries",
  "catalog",
  "catalogReferences",
  "dependencies",
  "devDependencies",
  "duplicates",
  "enumMembers",
  "exports",
  "namespaceMembers",
  "optionalPeerDependencies",
  "types",
  "unlisted",
  "unresolved",
] as const;

function stripAnsi(text: string): string {
  const esc = String.fromCharCode(27);
  return text.replace(new RegExp(`${esc}\\[[0-9;]*m`, "gu"), "");
}

function parseJsonSlice(slice: string): { ok: true; value: Record<string, unknown> } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(slice) as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

function parseJsonObject(text: string): { ok: true; value: Record<string, unknown> } | { ok: false } {
  const clean = stripAnsi(text);
  const first = clean.indexOf("{");
  const last = clean.lastIndexOf("}");
  const direct = parseJsonSlice(clean.slice(first, last + 1));
  if (direct.ok) return direct;
  for (const match of clean.matchAll(/\n\{/gu)) {
    const candidate = parseJsonSlice(clean.slice(match.index, last + 1));
    if (candidate.ok) return candidate;
  }
  return { ok: false };
}

function matchesVersionPin(output: string, expected: string): boolean {
  const escaped = expected.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?:^|[\\s:/])v?${escaped}(?=$|[\\s,);])`, "mu").test(stripAnsi(output));
}

function walkTrivyForbidden(dir: string, prefix: string, found: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && (entry.name === ".git" || entry.name === "node_modules")) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (TRIVY_FORBIDDEN.test(entry.name)) found.push(rel);
    if (entry.isDirectory()) walkTrivyForbidden(join(dir, entry.name), rel, found);
  }
}

function findTrivyIgnoreFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  walkTrivyForbidden(dir, "", found);
  return found.sort();
}

function failResult(
  gate: string,
  kind: ReceiptResultInput["kind"],
  reason: string,
  toolVersion?: string,
): ReceiptResultInput {
  return { gate, status: "fail", kind, reason, ...(toolVersion ? { toolVersion } : {}) };
}

function repositoryCommand(ctx: DirectGateContext): ToolRunOptions {
  return {
    host: ctx.host,
    env: ctx.env,
    timeoutMs: ctx.timeoutMs,
    declared: ctx.declaredEnv,
    repositoryCommand: true,
  };
}

function extractUnarmedRules(raw: unknown): string[] | undefined {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return undefined;
  const rules: string[] = [];
  for (const item of raw) {
    const direct = nonEmptyText(item);
    if (direct) {
      rules.push(direct);
      continue;
    }
    const obj = asObject(item);
    const named = nonEmptyText(obj?.rule) ?? nonEmptyText(obj?.ruleId);
    if (!named) return undefined;
    rules.push(named);
  }
  return rules;
}

function nonNegNumber(value: unknown): number | undefined {
  return typeof value === "number" && value >= 0 ? value : undefined;
}

type ArchgateCounts = {
  violations: number;
  total: number;
};

function archgateCounts(report: Record<string, unknown>): ArchgateCounts | undefined {
  const direct = nonNegNumber(report.totalViolations);
  if (direct !== undefined) return { violations: direct, total: direct };
  const failed = nonNegNumber(report.failed);
  const errors = nonNegNumber(report.errors);
  const ruleErrors = nonNegNumber(report.ruleErrors);
  if (failed !== undefined && errors !== undefined && ruleErrors !== undefined) {
    const violations = failed + errors;
    return { violations, total: violations + ruleErrors };
  }
  return undefined;
}

function archgateUnfinishedRules(report: Record<string, unknown>): string[] {
  if (!Array.isArray(report.results)) return [];
  const unfinished: string[] = [];
  for (const item of report.results) {
    const entry = asObject(item);
    if (!entry) continue;
    const adrId = nonEmptyText(entry.adrId);
    const ruleId = nonEmptyText(entry.ruleId);
    const error = nonEmptyText(entry.error);
    if (adrId && ruleId && error) unfinished.push(`${adrId}/${ruleId}: ${error}`);
  }
  return unfinished;
}

function archgateFailure(
  report: Record<string, unknown>,
  counts: ArchgateCounts,
  toolVersion: string,
): ReceiptResultInput {
  const unfinished = archgateUnfinishedRules(report);
  if (unfinished.length === 0) {
    return failResult(
      "G1",
      "failed-command",
      `G1: archgate check --strict reported pass=${String(report.pass)}, totalViolations=${counts.total}`,
      toolVersion,
    );
  }
  const detail = `archgate did not finish ${unfinished.join("; ")}`;
  if (counts.violations === 0) {
    return failResult("G1", "incomplete-report", `G1: ${detail}`, toolVersion);
  }
  return failResult(
    "G1",
    "failed-command",
    `G1: archgate check --strict reported pass=${String(report.pass)}, totalViolations=${counts.violations}; ${detail}`,
    toolVersion,
  );
}

function adrsWithRules(root: string): string[] {
  const directory = join(root, ".archgate/adrs");
  if (!existsSync(directory)) return [];
  const files = readdirSync(directory).filter((name) => name.endsWith(".md"));
  return files.flatMap((name) => {
    const front = extractFrontmatter(readFileSync(join(directory, name), "utf8"));
    const parsed = "yaml" in front ? parseYaml(front.yaml) : undefined;
    const fields = parsed?.ok ? asObject(parsed.value) : undefined;
    return fields?.rules === false ? [] : [nonEmptyText(fields?.id) ?? name];
  });
}

function adrsNotRun(report: Record<string, unknown>, root: string): string[] {
  const ran = Array.isArray(report.results) ? report.results.map((result) => asObject(result)?.adrId) : undefined;
  return adrsWithRules(root)
    .filter((id) => !ran?.includes(id))
    .sort();
}

function evaluateArchgateReport(check: ExecResult, ctx: DirectGateContext, toolVersion: string): ReceiptResultInput {
  if (check.error) {
    return failResult("G1", "failed-command", `G1: archgate failed: ${check.error.message}`, toolVersion);
  }
  const parsed = parseJsonObject(check.stdout);
  if (!parsed.ok) {
    return failResult("G1", "incomplete-report", "G1: archgate produced no valid JSON report", toolVersion);
  }
  const report = parsed.value;
  const counts = archgateCounts(report);
  if (typeof report.pass !== "boolean" || counts === undefined) {
    return failResult("G1", "incomplete-report", "G1: archgate produced no valid JSON report", toolVersion);
  }
  if (report.total === 0) {
    return failResult(
      "G1",
      "incomplete-report",
      "G1: archgate evaluated zero rules; an empty rule scope is not a pass",
      toolVersion,
    );
  }
  if (report.pass !== true || counts.total > 0) {
    return archgateFailure(report, counts, toolVersion);
  }
  if (check.status !== 0) {
    return failResult(
      "G1",
      "failed-command",
      `G1: archgate check --strict exited ${String(check.status)}`,
      toolVersion,
    );
  }
  const unarmedRules = extractUnarmedRules(report.unarmed);
  if (!unarmedRules) {
    return failResult("G1", "incomplete-report", "G1: archgate report contains invalid unarmed entry", toolVersion);
  }
  const verdict = validateRuleUnarmed(unarmedRules, ctx.ruleDeclarations ?? [], { stage: ctx.stage, leg: ctx.leg });
  if (!verdict.ok) {
    return failResult("G1", "policy-refusal", `G1: ${verdict.errors.join("; ")}`, toolVersion);
  }
  const notRun = adrsNotRun(report, ctx.scanRoot);
  if (notRun.length > 0) {
    return failResult(
      "G1",
      "incomplete-report",
      `G1: archgate did not run the rules of ${notRun.join(", ")}`,
      toolVersion,
    );
  }
  const rulesRun = typeof report.total === "number" ? { rulesRun: report.total } : undefined;
  if (unarmedRules.length === 0) return { gate: "G1", status: "pass", toolVersion, evidence: rulesRun };
  return { gate: "G1", status: "pass", toolVersion, evidence: { ...rulesRun, unarmed: verdict.declared } };
}

export async function runG1Archgate(ctx: DirectGateContext): Promise<ReceiptResultInput> {
  const forbidden = findTrivyIgnoreFiles(ctx.scanRoot);
  if (forbidden.length) {
    return failResult(
      "G1",
      "policy-refusal",
      `G1 (SUP-007): Trivy ignore/config files are forbidden: ${forbidden.join(", ")}`,
    );
  }
  const explicitArchgate = ctx.env.ARCHGATE_BIN?.trim();
  if (explicitArchgate) {
    const shimPath = findArchgateNpmShim(explicitArchgate, toolEnvironment(ctx.scanRoot, ctx.env).PATH, ctx.scanRoot);
    if (shimPath) return failResult("G1", "failed-command", `G1: ${archgateNpmShimMessage(shimPath)}`);
  }
  const cmd = explicitArchgate ? [explicitArchgate] : ["pnpm", "exec", "archgate"];
  const archgate: ToolRunOptions = {
    host: ctx.host,
    env: ctx.env,
    set: { ARCHGATE_TELEMETRY: "0", GIT_CEILING_DIRECTORIES: dirname(ctx.scanRoot) },
  };
  const ver = await runTool(ctx.scanRoot, [...cmd, "--version"], archgate, DEFAULT_TIMEOUT_MS);
  if (ver.error?.code === "ENOENT") return failResult("G1", "missing-tool", "G1: archgate is missing");
  if (ver.error || ver.status !== 0) return failResult("G1", "failed-command", "G1: archgate --version failed");
  const expected = ctx.tools.archgate;
  if (expected && !matchesVersionPin(ver.stdout, expected)) {
    return failResult(
      "G1",
      "policy-refusal",
      `G1: archgate pin mismatch: expected ${expected}, actual ${ver.stdout.trim()}`,
    );
  }
  const toolVersion = expected ?? stripAnsi(ver.stdout).trim();
  const check = await runTool(
    ctx.scanRoot,
    [...cmd, "check", "--base", "HEAD", "--strict", "--verbose", "--output", "json"],
    { ...archgate, timeoutMs: ctx.timeoutMs },
    ARCHGATE_TIMEOUT_MS,
    TOOL_MAX_BYTES,
  );
  return evaluateArchgateReport(check, ctx, toolVersion);
}

function validateBiomeComplexityRules(complexity: Record<string, unknown>): string | undefined {
  const checks = [
    ["noExcessiveCognitiveComplexity", "maxAllowedComplexity", 15],
    ["noExcessiveLinesPerFunction", "maxLines", 50],
    ["useMaxParams", "max", 4],
  ] as const;
  for (const [rule, opt, max] of checks) {
    const decl = asObject(complexity[rule]);
    if (!decl) return `G10: missing advisory rule ${rule}`;
    if (decl.level !== "info") return `G10: advisory ${rule} must have level "info" (got ${String(decl.level)})`;
    const opts = asObject(decl.options);
    if (opts?.[opt] !== max) return `G10: advisory ${rule}.${opt} must stay ${max}`;
    if (rule === "noExcessiveLinesPerFunction" && (opts.skipBlankLines !== false || opts.skipIifes !== false)) {
      return `G10: advisory ${rule} must keep skipBlankLines=false and skipIifes=false`;
    }
  }
  return undefined;
}

function validateBiomePolicy(biomeRaw: unknown): string | undefined {
  const doc = asObject(biomeRaw);
  const rules = asObject(asObject(doc?.linter)?.rules);
  if (!rules) return "G10: biome.json missing linter.rules";
  const suspicious = asObject(rules.suspicious);
  if (!suspicious) return "G10: biome.json missing linter.rules.suspicious";
  for (const rule of ["noExplicitAny", "noTsIgnore", "noImportCycles"]) {
    if (suspicious[rule] !== "error") return `G10: Biome correctness rule suspicious.${rule} must be "error"`;
  }
  const complexity = asObject(rules.complexity);
  if (!complexity) return "G10: biome.json missing linter.rules.complexity";
  return validateBiomeComplexityRules(complexity);
}

function classifyAdvisoryCohort(file: string): AdvisoryCohort {
  if (file.startsWith("src/")) return "product-runtime";
  if (file.startsWith(".superman/") || file.startsWith(".archgate/")) return "bootstrap-rules";
  if (file.startsWith("test/") || /\.test\.[cm]?[jt]sx?$/u.test(file) || file.includes("/test/"))
    return "tests-fixtures";
  return "other";
}

function extractDiagnosticPath(loc: Record<string, unknown> | undefined): string {
  if (typeof loc?.path === "string") return loc.path;
  return nonEmptyText(asObject(loc?.path)?.file) ?? "";
}

function positiveInt(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : undefined;
}

function extractDiagnosticLine(loc: Record<string, unknown> | undefined): number | null {
  const direct = positiveInt(loc?.line) ?? positiveInt(asObject(loc?.start)?.line);
  if (direct !== undefined) return direct;
  if (
    Array.isArray(loc?.span) &&
    typeof loc.span[0] === "number" &&
    loc.span[0] >= 0 &&
    typeof loc.sourceCode === "string"
  ) {
    return loc.sourceCode.slice(0, loc.span[0]).split("\n").length;
  }
  return null;
}

function extractDiagnosticMessage(diag: Record<string, unknown>): string {
  if (typeof diag.message === "string") return diag.message;
  if (typeof diag.description === "string") return diag.description;
  if (Array.isArray(diag.message)) {
    return diag.message
      .map((part) => {
        const content = asObject(part)?.content;
        return typeof content === "string" ? content : "";
      })
      .join("");
  }
  return "";
}

function collectBiomeAdvisories(diagnostics: readonly Record<string, unknown>[]): Record<string, unknown> {
  const byCohort: Record<AdvisoryCohort, Record<string, number>> = {
    "product-runtime": {},
    "bootstrap-rules": {},
    "tests-fixtures": {},
    other: {},
  };
  const findings: AdvisoryFinding[] = [];
  for (const diag of diagnostics) {
    const category = String(diag.category ?? "");
    if (!ADVISORY_RULES.has(category)) continue;
    const loc = asObject(diag.location);
    const file = extractDiagnosticPath(loc);
    const cohort = classifyAdvisoryCohort(file);
    const rule = category.split("/").pop() ?? category;
    byCohort[cohort][rule] = (byCohort[cohort][rule] ?? 0) + 1;
    findings.push({
      file,
      line: extractDiagnosticLine(loc),
      rule,
      cohort,
      message: extractDiagnosticMessage(diag),
    });
  }
  return { byCohort, findings, total: findings.length, blocking: false };
}

function readBiomeConfig(dir: string): ReceiptResultInput | undefined {
  const cfgPath = join(dir, "biome.json");
  if (!existsSync(cfgPath)) return failResult("G10", "policy-refusal", "G10: missing biome.json");
  let cfgRaw: unknown;
  try {
    cfgRaw = JSON.parse(readFileSync(cfgPath, "utf8"));
  } catch {
    return failResult("G10", "policy-refusal", "G10: malformed biome.json");
  }
  const policyErr = validateBiomePolicy(cfgRaw);
  return policyErr ? failResult("G10", "policy-refusal", policyErr) : undefined;
}

async function verifyBiomePin(
  ctx: DirectGateContext,
): Promise<{ ok: true; toolVersion: string } | { ok: false; result: ReceiptResultInput }> {
  const ver = await runTool(
    ctx.scanRoot,
    ["pnpm", "exec", "biome", "--version"],
    { host: ctx.host, env: ctx.env },
    DEFAULT_TIMEOUT_MS,
  );
  if (ver.error?.code === "ENOENT") {
    return { ok: false, result: failResult("G10", "missing-tool", "G10: biome is missing") };
  }
  if (ver.error || ver.status !== 0) {
    return { ok: false, result: failResult("G10", "failed-command", "G10: biome --version failed") };
  }
  const expected = ctx.tools.biome;
  if (expected && !matchesVersionPin(ver.stdout, expected)) {
    return {
      ok: false,
      result: failResult(
        "G10",
        "policy-refusal",
        `G10: biome pin mismatch: expected ${expected}, actual ${ver.stdout.trim()}`,
      ),
    };
  }
  return { ok: true, toolVersion: expected ?? stripAnsi(ver.stdout).trim() };
}

function parseBiomeDiagnostics(rawDiagnostics: unknown[]): Record<string, unknown>[] | undefined {
  const diags: Record<string, unknown>[] = [];
  for (const item of rawDiagnostics) {
    const obj = asObject(item);
    if (!obj) return undefined;
    diags.push(obj);
  }
  return diags;
}

export async function runG10Biome(ctx: DirectGateContext): Promise<ReceiptResultInput> {
  const cfgErr = readBiomeConfig(ctx.scanRoot);
  if (cfgErr) return cfgErr;
  const pin = await verifyBiomePin(ctx);
  if (!pin.ok) return pin.result;
  const { toolVersion } = pin;
  const run = await runTool(
    ctx.scanRoot,
    ["pnpm", "exec", "biome", "ci", "--reporter=json"],
    { host: ctx.host, env: ctx.env, timeoutMs: ctx.timeoutMs },
    DEFAULT_TIMEOUT_MS,
    TOOL_MAX_BYTES,
  );
  if (run.error) return failResult("G10", "failed-command", `G10: biome ci failed: ${run.error.message}`, toolVersion);
  const parsed = parseJsonObject(run.stdout);
  if (!parsed.ok || !Array.isArray(parsed.value.diagnostics)) {
    return failResult("G10", "incomplete-report", "G10: Biome produced no readable JSON report", toolVersion);
  }
  const diags = parseBiomeDiagnostics(parsed.value.diagnostics);
  if (!diags) {
    return failResult(
      "G10",
      "incomplete-report",
      "G10: Biome report contains non-object diagnostic entry",
      toolVersion,
    );
  }
  const errors = diags.filter((item) => item.severity === "error" || item.severity === "fatal");
  const advisories = collectBiomeAdvisories(diags);
  if (errors.length) {
    const summary = errors
      .slice(0, 10)
      .map(
        (item) =>
          `${String(item.category)} ${extractDiagnosticPath(asObject(item.location))}: ${extractDiagnosticMessage(item)}`,
      )
      .join("; ");
    return {
      gate: "G10",
      status: "fail",
      kind: "failed-command",
      reason: `G10: ${errors.length} Biome error(s): ${summary}`,
      toolVersion,
      advisories,
    };
  }
  if (run.status !== 0) {
    return failResult("G10", "failed-command", `G10: biome ci exited ${String(run.status)}`, toolVersion);
  }
  return { gate: "G10", status: "pass", toolVersion, advisories };
}

function countTrivyFindings(results: readonly Record<string, unknown>[]): {
  total: number;
  bySeverity: Record<string, number>;
} {
  const bySeverity: Record<string, number> = {};
  let total = 0;
  for (const obj of results) {
    for (const key of ["Vulnerabilities", "Secrets", "Misconfigurations"]) {
      const items = obj[key];
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        const sev = nonEmptyText(asObject(item)?.Severity) ?? "UNKNOWN";
        bySeverity[sev] = (bySeverity[sev] ?? 0) + 1;
        total += 1;
      }
    }
  }
  return { total, bySeverity };
}

async function verifyTrivyPin(
  ctx: DirectGateContext,
  cmd: string,
): Promise<{ ok: true; version: string } | { ok: false; result: ReceiptResultInput }> {
  const ver = await runTool(
    ctx.scanRoot,
    [cmd, "--version"],
    { host: ctx.host, env: ctx.env, also: "trivy" },
    DEFAULT_TIMEOUT_MS,
  );
  if (ver.error?.code === "ENOENT") {
    return { ok: false, result: failResult("G11", "missing-tool", `G11: local Trivy is missing (${cmd})`) };
  }
  if (ver.error || ver.status !== 0) {
    return { ok: false, result: failResult("G11", "failed-command", "G11: trivy --version failed") };
  }
  const actual = /^Version:\s*(\S+)/mu.exec(stripAnsi(ver.stdout))?.[1];
  const expected = ctx.tools.trivy;
  if (!actual || (expected && actual !== expected)) {
    return {
      ok: false,
      result: failResult(
        "G11",
        "policy-refusal",
        `G11: Trivy pin mismatch: expected ${expected}, actual ${String(actual)}`,
      ),
    };
  }
  return { ok: true, version: actual };
}

function evaluateTrivyReport(
  stdout: string,
  exitStatus: number | null,
  startedMs: number,
  toolVersion: string,
): ReceiptResultInput {
  const parsed = parseJsonObject(stdout);
  if (!parsed.ok) {
    return failResult("G11", "incomplete-report", "G11: Trivy produced no readable JSON report", toolVersion);
  }
  const report = parsed.value;
  const createdMs = Date.parse(String(report.CreatedAt ?? ""));
  if (!Number.isFinite(createdMs)) {
    return failResult("G11", "incomplete-report", "G11: Trivy report missing CreatedAt", toolVersion);
  }
  if (createdMs < startedMs - 1000 || createdMs > startedMs + TRIVY_FUTURE_SKEW_MS) {
    return failResult(
      "G11",
      "stale-report",
      `G11: stale or future-dated Trivy report (${new Date(createdMs).toISOString()})`,
      toolVersion,
    );
  }
  if (!Array.isArray(report.Results)) {
    return failResult("G11", "incomplete-report", "G11: Trivy report missing Results array", toolVersion);
  }
  const entries = report.Results.map(asObject);
  if (entries.some((entry) => entry === undefined)) {
    return failResult("G11", "incomplete-report", "G11: Trivy report contains non-object Results entry", toolVersion);
  }
  const { total, bySeverity } = countTrivyFindings(entries as Record<string, unknown>[]);
  if (total > 0) {
    return failResult(
      "G11",
      "failed-command",
      `G11: Trivy reported ${total} HIGH/CRITICAL finding(s): ${JSON.stringify(bySeverity)}`,
      toolVersion,
    );
  }
  if (exitStatus !== 0) {
    return failResult("G11", "failed-command", `G11: trivy fs exited ${String(exitStatus)}`, toolVersion);
  }
  return { gate: "G11", status: "pass", toolVersion, metrics: { findings: 0, bySeverity } };
}

function declaredG11AbsenceOnlyNa(
  ctx: DirectGateContext,
): { ok: true; reason: string } | { ok: false; reason: string } {
  const normalizedLeg = normalizePlatformLeg(ctx.leg);
  const match = ctx.gateDeclarations.find(
    (entry) =>
      entry.gate === "G11" &&
      entry.stage === ctx.stage &&
      normalizePlatformLeg(entry.leg) === normalizedLeg &&
      entry.status === "n/a",
  );
  const reason = nonEmptyText(match?.reason);
  if (!match || !reason) {
    return {
      ok: false,
      reason: `G11: vulnerable-dependency scan n/a for ${ctx.stage}/${ctx.leg} requires a declared n/a reason when no dependency manifest or lock of any kind exists`,
    };
  }
  return { ok: true, reason };
}

async function runDenoFallbackAudit(
  ctx: DirectGateContext,
  trivyVersion: string,
  bySeverity: Record<string, number>,
  scanners: readonly string[],
): Promise<ReceiptResultInput> {
  const preflight = preflightDenoAudit(ctx.scanRoot);
  if (!preflight.ok) return failResult("G11", "policy-refusal", preflight.reason, trivyVersion);
  const denoPinRes = resolveG11DenoPin(ctx.scanRoot, ctx.tools.deno);
  if (!denoPinRes.ok) {
    return failResult("G11", "policy-refusal", denoPinRes.reason, trivyVersion);
  }
  const denoPin = denoPinRes.pin;
  const denoBin = resolveDenoBin(ctx, denoPin) as string;
  const denoEnvSet = { DENO_NO_UPDATE_CHECK: "1", NO_COLOR: "1" };
  const ver = await runTool(
    ctx.scanRoot,
    [denoBin, "--version"],
    { host: ctx.host, env: ctx.env, set: denoEnvSet },
    DEFAULT_TIMEOUT_MS,
  );
  if (ver.error?.code === "ENOENT") {
    return failResult("G11", "missing-tool", `G11: deno runtime missing at ${denoBin}`, trivyVersion);
  }
  if (ver.error || ver.status !== 0) {
    return failResult("G11", "failed-command", "G11: deno --version failed", trivyVersion);
  }
  const actual = /^deno\s+(\S+)/mu.exec(stripAnsi(ver.stdout))?.[1];
  if (!actual || actual !== denoPin) {
    return failResult(
      "G11",
      "policy-refusal",
      `G11: deno pin mismatch: expected ${denoPin}, actual ${String(actual)}`,
      trivyVersion,
    );
  }
  const auditRun = await runTool(
    ctx.scanRoot,
    [denoBin, ...G11_FALLBACK_AUDIT_COMMAND.slice(1)],
    { host: ctx.host, env: ctx.env, also: "trivy", set: denoEnvSet, timeoutMs: ctx.timeoutMs },
    TRIVY_TIMEOUT_MS,
    TOOL_MAX_BYTES,
  );
  if (auditRun.error) {
    return failResult("G11", "failed-command", `G11: deno audit failed: ${auditRun.error.message}`, trivyVersion);
  }
  const evaluated = evaluateDenoAuditOutput(
    stripAnsi(`${auditRun.stdout}\n${auditRun.stderr}`),
    auditRun.status,
    preflight.auditedPackages,
  );
  if (!evaluated.ok) return failResult("G11", "failed-command", evaluated.reason, trivyVersion);
  return {
    gate: "G11",
    status: "pass",
    toolVersion: trivyVersion,
    metrics: {
      findings: 0,
      bySeverity,
      scanners: [...scanners],
      fallbackAudit: {
        tool: "deno",
        version: actual,
        command: [...G11_FALLBACK_AUDIT_COMMAND],
        lockfile: "deno.lock",
        auditedPackages: evaluated.auditedPackages,
      },
    },
  };
}

function refuseG11DependencyEvidence(depMode: G11DependencyClassification): ReceiptResultInput | undefined {
  if (depMode.mode === "unbacked-manifest") {
    return failResult(
      "G11",
      "policy-refusal",
      `G11: dependency manifest ${depMode.file} requires a Trivy-supported lockfile; vulnerable-dependency n/a is not allowed`,
    );
  }
  if (depMode.mode === "unsupported-lockfile") {
    return failResult(
      "G11",
      "policy-refusal",
      `G11: dependency lock ${depMode.file} has no Trivy-supported audit; vulnerable-dependency n/a is not allowed`,
    );
  }
  if (depMode.mode === "unrecognized-dependency-file") {
    return failResult(
      "G11",
      "policy-refusal",
      `G11: unrecognized file ${depMode.file} prevents absence-only vulnerable-dependency n/a`,
    );
  }
  return undefined;
}

function absenceOnlyG11Result(
  trivyVersion: string,
  bySeverity: Record<string, number>,
  reason: string,
): ReceiptResultInput {
  return {
    gate: "G11",
    status: "n/a",
    reason,
    toolVersion: trivyVersion,
    metrics: {
      findings: 0,
      bySeverity,
      scanners: ["secret", "misconfig"],
      vulnerableDependency: { status: "n/a", reason, basis: G11_ABSENCE_ONLY_BASIS },
    },
  };
}

function trivyFsArgv(cmd: string, hasTrivyLock: boolean): string[] {
  return [
    cmd,
    "fs",
    "--scanners",
    hasTrivyLock ? "vuln,secret,misconfig" : "secret,misconfig",
    "--severity",
    "HIGH,CRITICAL",
    "--include-dev-deps",
    "--exit-code",
    "1",
    "--format",
    "json",
    "--timeout",
    "15m",
    ".",
  ];
}

function preflightG11ScanRoot(scanRoot: string): ReceiptResultInput | undefined {
  const pending = pendingConfigPairTemp(scanRoot);
  if (pending) return failResult("G11", "policy-refusal", `G11: ${configPairPendingMessage(pending)}`);
  const forbidden = findTrivyIgnoreFiles(scanRoot);
  if (!forbidden.length) return undefined;
  return failResult(
    "G11",
    "policy-refusal",
    `G11 (SUP-007): Trivy ignore/config files are forbidden: ${forbidden.join(", ")}`,
  );
}

export async function runG11Trivy(ctx: DirectGateContext): Promise<ReceiptResultInput> {
  const rootFailure = preflightG11ScanRoot(ctx.scanRoot);
  if (rootFailure) return rootFailure;
  const delegation = resolveG11Delegation(ctx.g11Delegations, { stage: ctx.stage, leg: ctx.leg });
  if (!delegation.ok) return failResult("G11", "policy-refusal", delegation.reason);
  if (delegation.mode === "delegated") {
    return { gate: "G11", status: "n/a", delegatedTo: delegation.delegatedTo, reason: delegation.reason };
  }
  const depMode = classifyG11DependencyEvidence(ctx.scanRoot);
  const evidenceRefusal = refuseG11DependencyEvidence(depMode);
  if (evidenceRefusal) return evidenceRefusal;
  const absenceDecl = depMode.mode === "absence-only" ? declaredG11AbsenceOnlyNa(ctx) : undefined;
  if (absenceDecl && !absenceDecl.ok) return failResult("G11", "policy-refusal", absenceDecl.reason);
  const cmd = ctx.env.TRIVY_BIN || "trivy";
  const pin = await verifyTrivyPin(ctx, cmd);
  if (!pin.ok) return pin.result;
  const startedMs = ctx.now().getTime();
  const hasTrivyLock = depMode.mode === "trivy-full" || depMode.mode === "trivy-and-deno";
  const run = await runTool(
    ctx.scanRoot,
    trivyFsArgv(cmd, hasTrivyLock),
    { host: ctx.host, env: ctx.env, also: "trivy", timeoutMs: ctx.timeoutMs },
    TRIVY_TIMEOUT_MS,
    TOOL_MAX_BYTES,
  );
  if (run.error) return failResult("G11", "failed-command", `G11: trivy fs failed: ${run.error.message}`, pin.version);
  const trivyRes = evaluateTrivyReport(run.stdout, run.status, startedMs, pin.version);
  if (trivyRes.status !== "pass" || depMode.mode === "trivy-full") return trivyRes;
  const bySeverity = (asObject(trivyRes.metrics) as { bySeverity: Record<string, number> }).bySeverity;
  if (depMode.mode === "deno-fallback") {
    return runDenoFallbackAudit(ctx, pin.version, bySeverity, ["secret", "misconfig"]);
  }
  if (depMode.mode === "trivy-and-deno") {
    return runDenoFallbackAudit(ctx, pin.version, bySeverity, ["vuln", "secret", "misconfig"]);
  }
  return absenceOnlyG11Result(pin.version, bySeverity, (absenceDecl as { ok: true; reason: string }).reason);
}

function resolveDenoPin(ctx: DirectGateContext): string | undefined {
  const direct = nonEmptyText(ctx.tools.deno);
  if (direct) return direct;
  const assetsPath = join(ctx.scanRoot, ".superman/ci/tool-assets.json");
  if (!existsSync(assetsPath)) return undefined;
  const raw = readFileSync(assetsPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {}
  const deno = asObject(asObject(parsed)?.deno);
  return nonEmptyText(deno?.version);
}

function resolveDenoBin(ctx: DirectGateContext, denoPin: string | undefined): string | undefined {
  const configured = nonEmptyText(ctx.env.SUPERMAN_DENO_BIN);
  if (configured) return configured;
  if (!denoPin) return undefined;
  return existsSync(HOMEBREW_DENO_BIN) ? HOMEBREW_DENO_BIN : "deno";
}

async function runDenoTypecheck(ctx: DirectGateContext): Promise<ReceiptResultInput | undefined> {
  const denoPin = resolveDenoPin(ctx);
  const denoBin = resolveDenoBin(ctx, denoPin);
  const sources = ctx.denoCheckSources ?? ctx.sourceFiles ?? [];
  if (!denoBin || !sources.length) return undefined;
  const ver = await runTool(ctx.scanRoot, [denoBin, "--version"], { host: ctx.host, env: ctx.env }, DEFAULT_TIMEOUT_MS);
  if (ver.error?.code === "ENOENT") return failResult("G2", "missing-tool", `G2: deno runtime missing at ${denoBin}`);
  if (ver.error || ver.status !== 0) return failResult("G2", "failed-command", "G2: deno --version failed");
  const actual = /^deno\s+(\S+)/mu.exec(stripAnsi(ver.stdout))?.[1];
  if (!actual || (denoPin && actual !== denoPin)) {
    return failResult(
      "G2",
      "policy-refusal",
      `G2: deno pin mismatch: expected ${String(denoPin)}, actual ${String(actual)}`,
    );
  }
  const denoFlags = ctx.denoCheckFlags ?? DENO_CHECK_FLAGS;
  const check = await runTool(
    ctx.scanRoot,
    [denoBin, "check", ...denoFlags, ...sources],
    { host: ctx.host, env: ctx.env, set: { NO_COLOR: "1" }, timeoutMs: ctx.timeoutMs },
    DEFAULT_TIMEOUT_MS,
    TOOL_MAX_BYTES,
  );
  if (check.error || check.status !== 0) {
    return failResult("G2", "failed-command", `G2: deno check failed\n${check.stdout}${check.stderr}`.trim(), actual);
  }
  return undefined;
}

async function runPrimaryTypecheck(
  ctx: DirectGateContext,
  targetResults: ReceiptResultInput[],
): Promise<ReceiptResultInput | undefined> {
  if (ctx.env.TSRS_FAST !== undefined) {
    return failResult("G2", "policy-refusal", "G2: TSRS_FAST must be unset; fast mode is forbidden");
  }
  if (!ctx.cacheRunG2Unit) {
    const commands = ctx.typecheckCommands;
    if (!commands?.length) return failResult("G2", "policy-refusal", "G2: no typecheck command to run");
    if (commands.some((argv) => TSRS_FAST_FLAG.test(argv.join(" ")))) {
      return failResult("G2", "policy-refusal", "G2: tsrs --fast is forbidden (SUP-006)");
    }
    const runs = await runInTurn(commands, async (argv) => ({
      argv,
      ...(await runTool(ctx.scanRoot, argv, repositoryCommand(ctx), DEFAULT_TIMEOUT_MS, TOOL_MAX_BYTES)),
    }));
    const { decisive, report } = listOutcome(runs);
    if (!report) return runDenoTypecheck(ctx);
    const kind = decisive.error?.code === "ENOENT" ? "missing-tool" : "failed-command";
    if (runs.length > 1) {
      return explainFailure(failResult("G2", kind, `G2: typecheck failed\n${report}`.trimEnd()), decisive);
    }
    const lone =
      kind === "missing-tool"
        ? `G2: missing typecheck tool ${decisive.argv[0]}`
        : `G2: typecheck failed\n${decisive.stdout}${decisive.stderr}`.trim();
    return explainFailure(failResult("G2", kind, lone), decisive);
  }
  const units = ctx.typecheckUnits?.length
    ? ctx.typecheckUnits
    : ctx.typecheckCommands?.length
      ? ctx.typecheckCommands.map((argv, index, list) => ({
          target: list.length === 1 ? "repo:typecheck" : `repo:typecheck:${index}`,
          argv,
        }))
      : undefined;
  if (!units) return failResult("G2", "policy-refusal", "G2: no typecheck command to run");
  if (units.some((u) => TSRS_FAST_FLAG.test(u.argv.join(" ")))) {
    return failResult("G2", "policy-refusal", "G2: tsrs --fast is forbidden (SUP-006)");
  }
  return runPrimaryTypecheckUnits(ctx, ctx.cacheRunG2Unit, units, targetResults);
}

async function runPrimaryTypecheckUnits(
  ctx: DirectGateContext,
  cacheRunG2Unit: NonNullable<DirectGateContext["cacheRunG2Unit"]>,
  plan: readonly G2TargetUnit[],
  targetResults: ReceiptResultInput[],
): Promise<ReceiptResultInput | undefined> {
  const denoPin = resolveDenoPin(ctx);
  const denoBin = resolveDenoBin(ctx, denoPin);
  const denoSources = ctx.denoCheckSources ?? ctx.sourceFiles ?? [];
  const hasDenoCheck = Boolean(denoBin && denoSources.length);
  const denoCheckArgv = hasDenoCheck
    ? ["deno", "check", ...(ctx.denoCheckFlags ?? DENO_CHECK_FLAGS), ...denoSources]
    : undefined;
  for (const [i, unit] of plan.entries()) {
    const isLast = i === plan.length - 1;
    const executeFresh = () => runSingleTypecheckCommand(ctx, unit.argv, isLast);
    const baseFiles = unit.files ?? ctx.sourceFiles ?? [];
    const unitResult = await cacheRunG2Unit(
      {
        gate: "G2-typecheck",
        target: unit.target,
        argv: isLast && denoCheckArgv ? [...unit.argv, "--", ...denoCheckArgv] : unit.argv,
        files: isLast && hasDenoCheck ? [...new Set([...baseFiles, ...denoSources])] : baseFiles,
        runtimeAssets: unit.runtimeAssets,
        nonImportInputs: unit.nonImportInputs,
        extraTools: isLast && hasDenoCheck ? ["deno"] : undefined,
        corpusScope:
          unit.target === "repo:typecheck" || unit.target.startsWith("repo:typecheck:")
            ? "full-corpus"
            : "target-scope",
      },
      executeFresh,
    );
    targetResults.push({ ...unitResult, gate: "G2-typecheck", target: unit.target });
    if (unitResult.status !== "pass") return { ...unitResult, gate: "G2" };
  }
  return undefined;
}

async function runSingleTypecheckCommand(
  ctx: DirectGateContext,
  typecheckArgv: readonly string[],
  includeDenoCheck: boolean,
): Promise<ReceiptResultInput> {
  const tcRun = await runTool(ctx.scanRoot, typecheckArgv, repositoryCommand(ctx), DEFAULT_TIMEOUT_MS, TOOL_MAX_BYTES);
  if (tcRun.error?.code === "ENOENT") {
    return explainFailure(failResult("G2", "missing-tool", `G2: missing typecheck tool ${typecheckArgv[0]}`), tcRun);
  }
  if (tcRun.error || tcRun.status !== 0) {
    const reason = `G2: typecheck failed\n${tcRun.stdout}${tcRun.stderr}`.trim();
    return explainFailure(failResult("G2", "failed-command", reason), tcRun);
  }
  if (includeDenoCheck) {
    const denoFail = await runDenoTypecheck(ctx);
    if (denoFail) return denoFail;
  }
  return { gate: "G2-typecheck", status: "pass", toolVersion: ctx.tools.tsrs };
}

function withVitestJsonReporter(
  argv: readonly string[],
  outputFile: string,
): { argv: readonly string[]; outputFile?: string } {
  const hasReporter = argv.some((arg) => arg === "--reporter" || arg.startsWith("--reporter="));
  if (hasReporter) return { argv };
  const hasOutputFile = argv.some((arg) => arg === "--outputFile" || arg.startsWith("--outputFile="));
  const out = [...argv, "--reporter=json"];
  if (!hasOutputFile) {
    out.push("--outputFile", outputFile);
    return { argv: out, outputFile };
  }
  return { argv: out };
}

function numericCount(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

function validateVitestJsonReport(stdout: string, requireJson: boolean): ReceiptResultInput | undefined {
  const parsed = parseJsonObject(stdout);
  if (!parsed.ok) {
    return requireJson
      ? failResult("G2", "incomplete-report", "G2: Vitest produced no readable JSON report")
      : undefined;
  }
  const report = parsed.value;
  const total = numericCount(report.numTotalTests);
  const passed = numericCount(report.numPassedTests);
  const failed = numericCount(report.numFailedTests);
  const pending = numericCount(report.numPendingTests);
  const todo = numericCount(report.numTodoTests);
  if (total <= 0 || failed > 0 || pending > 0 || todo > 0 || passed !== total || report.success !== true) {
    return failResult(
      "G2",
      "policy-refusal",
      `G2: test report failed acceptance (total=${total}, passed=${passed}, failed=${failed}, pending=${pending}, todo=${todo}, success=${String(report.success)})`,
    );
  }
  return undefined;
}

type G2TestCommand = {
  target: string;
  argv: readonly string[];
  critical: boolean;
  files?: readonly string[];
  runtimeAssets?: readonly string[];
  nonImportInputs?: readonly string[];
};

function collectG2TestCommands(ctx: DirectGateContext): G2TestCommand[] {
  const criticals = ctx.criticalTestArgvs ?? [];
  const defaultArgv = ctx.testArgv ?? ["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts", "--no-cache"];
  const ordinary: G2TestCommand[] =
    ctx.testUnits !== undefined
      ? ctx.testUnits.length > 0 || criticals.length > 0
        ? ctx.testUnits.map((u) => ({
            target: u.target,
            argv: u.argv,
            critical: false,
            files: u.files,
            runtimeAssets: u.runtimeAssets,
            nonImportInputs: u.nonImportInputs,
          }))
        : [{ target: "repo:test", argv: defaultArgv, critical: false, files: ctx.sourceFiles }]
      : (ctx.testArgvs !== undefined
          ? ctx.testArgvs.length > 0 || criticals.length > 0
            ? ctx.testArgvs
            : [defaultArgv]
          : [defaultArgv]
        ).map((argv) => ({ target: "repo:test", argv, critical: false, files: ctx.sourceFiles }));
  const byKey = new Map<string, G2TestCommand>();
  for (const unit of ordinary) byKey.set(JSON.stringify(unit.argv), unit);
  for (const argv of criticals) {
    const casePath = argv.at(-1) as string;
    byKey.set(JSON.stringify(argv), { target: casePath, argv, critical: true });
  }
  return [...byKey.values()];
}

function canonicalCacheTestArgv(baseArgv: readonly string[]): readonly string[] {
  if (!baseArgv.includes("vitest")) return baseArgv;
  const hasReporter = baseArgv.some((arg) => arg === "--reporter" || arg.startsWith("--reporter="));
  return hasReporter ? baseArgv : [...baseArgv, "--reporter=json"];
}

async function runSingleTestCommand(
  ctx: DirectGateContext,
  baseArgv: readonly string[],
  critical: boolean,
): Promise<ReceiptResultInput> {
  const reportDir = baseArgv.includes("vitest") ? mkdtempSync(join(tmpdir(), "superman-vitest-")) : undefined;
  const { argv: testArgv, outputFile } = reportDir
    ? withVitestJsonReporter(baseArgv, join(reportDir, "report.json"))
    : { argv: baseArgv, outputFile: undefined };
  const set = critical ? { SUPERMAN_CRITICAL_CASE_CHILD: "1" } : {};
  try {
    const testRun = await runTool(
      ctx.scanRoot,
      testArgv,
      { ...repositoryCommand(ctx), sanitized: true, set },
      VITEST_TIMEOUT_MS,
      TOOL_MAX_BYTES,
    );
    if (testRun.error?.code === "ENOENT") {
      return explainFailure(failResult("G2", "missing-tool", `G2: missing test runner ${testArgv[0]}`), testRun);
    }
    if (testRun.error || testRun.status !== 0) {
      const reason = `G2: tests failed\n${testRun.stdout}${testRun.stderr}`.trim();
      return explainFailure(failResult("G2", "failed-command", reason), testRun);
    }
    const reportText = outputFile && existsSync(outputFile) ? readFileSync(outputFile, "utf8") : testRun.stdout;
    const reportErr = validateVitestJsonReport(reportText, testArgv.includes("vitest"));
    if (reportErr) return reportErr;
    return { gate: "G2-test", status: "pass" };
  } finally {
    if (reportDir) rmSync(reportDir, { recursive: true });
  }
}

function withG2TargetResults(
  result: ReceiptResultInput,
  targetResults: readonly ReceiptResultInput[],
): ReceiptResultInput {
  if (targetResults.length === 0) return result;
  return { ...result, evidence: { ...asObject(result.evidence), targetResults } };
}

export async function runG2TypecheckAndTests(ctx: DirectGateContext): Promise<ReceiptResultInput> {
  const targetResults: ReceiptResultInput[] = [];
  const tcFail = await runPrimaryTypecheck(ctx, targetResults);
  if (tcFail) return withG2TargetResults(tcFail, targetResults);
  const tests = ctx.testFiles ?? [];
  const sources = ctx.sourceFiles ?? [];
  const criticals = ctx.criticalTestArgvs ?? [];
  if (!tests.length && !criticals.length) {
    if (sources.length) {
      return withG2TargetResults(
        failResult("G2", "policy-refusal", "G2: product source exists without tests"),
        targetResults,
      );
    }
    const verdict = evaluateGateStatus(
      { gate: "G2", status: "n/a", reason: "no product tests declared", evaluatedUnits: 0 },
      ctx.gateDeclarations,
      { stage: ctx.stage, leg: ctx.leg },
    );
    return withG2TargetResults(
      verdict.ok
        ? { gate: "G2", status: "n/a", reason: verdict.reason }
        : failResult("G2", "policy-refusal", verdict.reason as string),
      targetResults,
    );
  }
  const commands = collectG2TestCommands(ctx);
  for (const unit of commands) {
    const executeFresh = () => runSingleTestCommand(ctx, unit.argv, unit.critical);
    let unitResult: ReceiptResultInput;
    if (unit.critical) {
      unitResult = await executeFresh();
      if (ctx.cacheRunG2Unit) {
        targetResults.push({
          ...unitResult,
          gate: "G2-critical",
          target: unit.target,
          evidence: { freshOnly: true, cacheReuseAllowed: false },
        });
      }
    } else if (ctx.cacheRunG2Unit) {
      unitResult = await ctx.cacheRunG2Unit(
        {
          gate: "G2-test",
          target: unit.target,
          argv: canonicalCacheTestArgv(unit.argv),
          files: unit.files ?? ctx.sourceFiles ?? [],
          runtimeAssets: unit.runtimeAssets,
          nonImportInputs: unit.nonImportInputs,
          corpusScope: unit.target === "repo:test" ? "full-corpus" : "target-scope",
        },
        executeFresh,
      );
      targetResults.push({ ...unitResult, gate: "G2-test", target: unit.target });
    } else {
      unitResult = await executeFresh();
    }
    if (unitResult.status !== "pass") {
      return withG2TargetResults({ ...unitResult, gate: "G2" }, targetResults);
    }
  }
  return withG2TargetResults(
    { gate: "G2", status: "pass", toolVersion: ctx.tools.tsrs, metrics: { tests: tests.length } },
    targetResults,
  );
}

function collectTopLevelKnipFiles(files: unknown, found: string[]): string | undefined {
  if (files === undefined) return undefined;
  if (!Array.isArray(files) || !files.every((file) => nonEmptyText(file) !== undefined)) {
    return "G3: knip report contains invalid top-level files list";
  }
  if (files.length > 0) {
    const sample = (files as string[]).slice(0, 5).join(", ");
    found.push(`unused files (${files.length}): ${sample}`);
  }
  return undefined;
}

function collectKnipIssueEntry(raw: unknown, found: string[]): string | undefined {
  const issue = asObject(raw);
  if (!issue) return "G3: knip report contains non-object issue entry";
  if (Array.isArray(issue.files) && issue.files.length) found.push(`unused files (${issue.files.length})`);
  for (const cat of KNIP_CATEGORIES) {
    const items = issue[cat];
    if (Array.isArray(items) && items.length) found.push(`${cat} in ${String(issue.file ?? "project")}`);
  }
  return undefined;
}

function collectKnipReportIssues(
  report: Record<string, unknown>,
): { ok: true; issues: string[] } | { ok: false; reason: string } {
  const found: string[] = [];
  const topErr = collectTopLevelKnipFiles(report.files, found);
  if (topErr) return { ok: false, reason: topErr };
  if (!Array.isArray(report.issues)) {
    return { ok: false, reason: "G3: knip produced no readable JSON report" };
  }
  for (const raw of report.issues) {
    const entryErr = collectKnipIssueEntry(raw, found);
    if (entryErr) return { ok: false, reason: entryErr };
  }
  return { ok: true, issues: found };
}

function validateKnipConfig(ctx: DirectGateContext): ReceiptResultInput | undefined {
  const cfgPath = join(ctx.scanRoot, "knip.json");
  if (!existsSync(cfgPath)) return failResult("G3", "policy-refusal", "G3: missing knip.json");
  let model: Record<string, unknown> | undefined;
  try {
    model = asObject(JSON.parse(readFileSync(cfgPath, "utf8")));
  } catch {
    return failResult("G3", "policy-refusal", "G3: malformed knip.json");
  }
  if (!Array.isArray(model?.entry) || !model.entry.length) {
    return failResult("G3", "incomplete-report", "G3: knip.json declares no entry patterns");
  }
  if (!model.entry.every((pattern) => nonEmptyText(pattern) !== undefined)) {
    return failResult("G3", "incomplete-report", "G3: knip.json entry patterns must be non-empty strings");
  }
  const entry = model.entry as string[];
  const sources = ctx.sourceFiles ?? [];
  if (sources.length && entry.some((pattern) => !sources.some((f) => matchesAny([pattern], f)))) {
    return failResult("G3", "incomplete-report", "G3: declared Knip entry pattern matches no source file");
  }
  return undefined;
}

function evaluateKnipRun(run: ExecResult, toolVersion: string): ReceiptResultInput {
  if (run.error) return failResult("G3", "failed-command", `G3: knip failed: ${run.error.message}`, toolVersion);
  const parsed = parseJsonObject(run.stdout);
  if (!parsed.ok) {
    return failResult("G3", "incomplete-report", "G3: knip produced no readable JSON report", toolVersion);
  }
  const collected = collectKnipReportIssues(parsed.value);
  if (!collected.ok) return failResult("G3", "incomplete-report", collected.reason, toolVersion);
  if (collected.issues.length) {
    return failResult(
      "G3",
      "failed-command",
      `G3: knip reported ${collected.issues.length} issue(s): ${collected.issues.slice(0, 10).join("; ")}`,
      toolVersion,
    );
  }
  if (run.status !== 0) return failResult("G3", "failed-command", `G3: knip exited ${String(run.status)}`, toolVersion);
  return { gate: "G3", status: "pass", toolVersion };
}

export async function runG3Knip(ctx: DirectGateContext): Promise<ReceiptResultInput> {
  const cfgFailure = validateKnipConfig(ctx);
  if (cfgFailure) return cfgFailure;
  const ver = await runTool(
    ctx.scanRoot,
    ["pnpm", "exec", "knip", "--version"],
    { host: ctx.host, env: ctx.env },
    DEFAULT_TIMEOUT_MS,
  );
  if (ver.error?.code === "ENOENT") return failResult("G3", "missing-tool", "G3: knip is missing");
  if (ver.error || ver.status !== 0) return failResult("G3", "failed-command", "G3: knip --version failed");
  const expected = ctx.tools.knip;
  if (expected && !matchesVersionPin(ver.stdout, expected)) {
    return failResult(
      "G3",
      "policy-refusal",
      `G3: knip pin mismatch: expected ${expected}, actual ${ver.stdout.trim()}`,
    );
  }
  const toolVersion = expected ?? stripAnsi(ver.stdout).trim();
  const run = await runTool(
    ctx.scanRoot,
    ["pnpm", "exec", "knip", "--no-progress", "--reporter", "json"],
    repositoryCommand(ctx),
    DEFAULT_TIMEOUT_MS,
    TOOL_MAX_BYTES,
  );
  return explainFailure(evaluateKnipRun(run, toolVersion), run);
}

export async function runG7Skills(ctx: DirectGateContext): Promise<ReceiptResultInput> {
  const loaded = loadConfigOrFail(ctx.scanRoot);
  if (!loaded.ok) return failResult("G7", "policy-refusal", loaded.failure.stderr.trim());
  if (!loaded.config.skills) {
    const verdict = evaluateGateStatus(
      { gate: "G7", status: "n/a", reason: "skills config is absent" },
      ctx.gateDeclarations,
      { stage: ctx.stage, leg: ctx.leg },
    );
    return verdict.ok
      ? { gate: "G7", status: "n/a", reason: verdict.reason }
      : failResult("G7", "policy-refusal", verdict.reason ?? "G7: undeclared n/a");
  }
  const res = await runSkillsVerify({ cwd: ctx.scanRoot, host: ctx.host, env: ctx.env, ci: true });
  return res.code === 0
    ? { gate: "G7", status: "pass" }
    : failResult("G7", "policy-refusal", res.stderr.trim() || "G7: skills verify --ci failed");
}

export function runG12Wiki(ctx: DirectGateContext): ReceiptResultInput {
  const verdict = evaluateGateStatus(
    { gate: "G12", status: "unarmed", reason: "wiki not activated until ticket 28" },
    ctx.gateDeclarations,
    { stage: ctx.stage, leg: ctx.leg },
  );
  return verdict.ok
    ? { gate: "G12", status: verdict.status, reason: verdict.reason }
    : failResult("G12", "policy-refusal", verdict.reason ?? "G12: undeclared unarmed");
}
