import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { asObject, nonEmptyText } from "../core/json.ts";
import type { ExecHost } from "../exec.ts";
import type { ReceiptResultInput, ResultKind } from "../receipt.ts";
import { explainFailure, runTool } from "../runTool.ts";
import { validateEngineDispositions } from "./mutationEngine.ts";
import { type MutantLocation, mutantIdentity, sourceShape } from "./mutationScope.ts";
import { type ChangedLineRange, mutantWithinSelection } from "./mutationSelection.ts";

export type MutationLaneKind = "normal" | "slow" | "broad";

export const LANE_LIMITS: Record<
  MutationLaneKind,
  { targetMs?: number; aggregateDeadlineMs: number; jobCapMs: number }
> = {
  normal: { targetMs: 120_000, aggregateDeadlineMs: 300_000, jobCapMs: 900_000 },
  slow: { targetMs: 1_800_000, aggregateDeadlineMs: 3_600_000, jobCapMs: 5_400_000 },
  broad: { targetMs: 1_800_000, aggregateDeadlineMs: 3_600_000, jobCapMs: 7_200_000 },
};

const SINGLE_REPLAY_CAP_MS = 120_000;
const CRITICAL_CASE_TIMEOUT_MS = 600_000;
const TOOL_MAX_BYTES = 16 * 1024 * 1024;
const CRITICAL_CASE_DIR_PREFIX = ".superman/deno-bootstrap/critical/";
const CRITICAL_VITEST_CONFIG = ".superman/deno-bootstrap/critical/vitest.config.mjs";

type MutationPhase =
  "startup" | "dryRun" | "baseRun" | "candidateRun" | "controls" | "replays" | "reporting" | "cleanup";

type PerformanceDebt = {
  targetMs: number;
  actualMs: number;
  exceededByMs: number;
};

type BudgetStatus =
  | {
      ok: true;
      elapsedMs: number;
      remainingMs: number;
      phases: Record<MutationPhase, number>;
      targetMs?: number;
      aggregateDeadlineMs?: number;
      performanceDebt?: PerformanceDebt;
    }
  | { ok: false; kind: ResultKind; reason: string; elapsedMs: number; phases: Record<MutationPhase, number> };

export type MutationBudgetTracker = {
  lane: MutationLaneKind;
  recordPhase: (phase: MutationPhase, durationMs: number) => void;
  recordDecoupledDryRun: (durationMs: number) => void;
  elapsedMs: () => number;
  remainingMs: () => number;
  checkStatus: () => BudgetStatus;
};

export function createMutationBudgetTracker(
  lane: MutationLaneKind,
  now: () => number = () => Date.now(),
  overrides?: { aggregateDeadlineMs?: number; jobCapMs?: number; targetMs?: number },
): MutationBudgetTracker {
  const base = LANE_LIMITS[lane];
  const limits = {
    targetMs: overrides?.targetMs ?? base.targetMs,
    aggregateDeadlineMs: overrides?.aggregateDeadlineMs ?? base.aggregateDeadlineMs,
    jobCapMs: overrides?.jobCapMs ?? base.jobCapMs,
  };
  const startedAt = now();
  const phases: Record<MutationPhase, number> = {
    startup: 0,
    dryRun: 0,
    baseRun: 0,
    candidateRun: 0,
    controls: 0,
    replays: 0,
    reporting: 0,
    cleanup: 0,
  };
  let decoupledDryRunMs = 0;
  const elapsedMs = (): number => {
    const wall = Math.max(0, Math.round(now() - startedAt) - decoupledDryRunMs);
    const summed = Object.values(phases).reduce((a, b) => a + b, 0) - decoupledDryRunMs;
    return Math.max(0, wall, summed);
  };
  const remainingMs = (): number => Math.max(0, limits.aggregateDeadlineMs - elapsedMs());
  const checkStatus = (): BudgetStatus => {
    const elapsed = elapsedMs();
    if (elapsed > limits.jobCapMs) {
      return {
        ok: false,
        kind: "incomplete-report",
        reason: `G6: ${lane} lane exceeded job cap (${elapsed} ms > ${limits.jobCapMs} ms)`,
        elapsedMs: elapsed,
        phases: { ...phases },
      };
    }
    if (elapsed > limits.aggregateDeadlineMs) {
      return {
        ok: false,
        kind: "incomplete-report",
        reason: `G6: ${lane} lane exceeded aggregate mutation deadline (${elapsed} ms > ${limits.aggregateDeadlineMs} ms)`,
        elapsedMs: elapsed,
        phases: { ...phases },
      };
    }
    const targetMs = limits.targetMs ?? limits.aggregateDeadlineMs;
    const performanceDebt =
      elapsed > targetMs ? { targetMs, actualMs: elapsed, exceededByMs: elapsed - targetMs } : undefined;
    return {
      ok: true,
      elapsedMs: elapsed,
      remainingMs: Math.max(0, limits.aggregateDeadlineMs - elapsed),
      phases: { ...phases },
      ...(limits.targetMs !== undefined ? { targetMs: limits.targetMs } : {}),
      aggregateDeadlineMs: limits.aggregateDeadlineMs,
      ...(performanceDebt ? { performanceDebt } : {}),
    };
  };
  return {
    lane,
    recordPhase: (phase, durationMs) => {
      phases[phase] += Math.max(0, Math.round(durationMs));
    },
    recordDecoupledDryRun: (durationMs) => {
      const bounded = Math.max(0, Math.round(durationMs));
      phases.dryRun += bounded;
      decoupledDryRunMs += bounded;
    },
    elapsedMs,
    remainingMs,
    checkStatus,
  };
}

export type EvaluatedHbm = { headSha: string; baseSha: string; mergeSha?: string };

export type PriorFailureRecord = { attempt: number; gate: string; kind: ResultKind; reason: string };

export type SlowLaneJustification =
  | { kind: "resolved-scope-timing"; detail: string }
  | { kind: "normal-budget-exhausted"; detail: string }
  | { kind: "mutant-budget-exceeded"; mutants: number; budget: number };

export function evaluateSlowLaneEntry(request: {
  originatingHbm: EvaluatedHbm;
  currentHbm: EvaluatedHbm;
  justification?: SlowLaneJustification;
  priorFailures: PriorFailureRecord[];
}):
  | { ok: true; hbm: EvaluatedHbm; justification: SlowLaneJustification; priorFailures: PriorFailureRecord[] }
  | { ok: false; kind: ResultKind; reason: string } {
  if (!request.justification) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason:
        "G6: slow lane entry requires resolved-scope timing, normal-budget exhaustion, or mutant-budget justification",
    };
  }
  const j = request.justification;
  if (j.kind === "mutant-budget-exceeded" && !(j.mutants > j.budget && j.budget > 0)) {
    return { ok: false, kind: "policy-refusal", reason: "G6: slow lane mutant count does not exceed fast budget" };
  }
  if (j.kind !== "mutant-budget-exceeded" && !nonEmptyText(j.detail)) {
    return { ok: false, kind: "policy-refusal", reason: "G6: slow lane justification detail cannot be empty" };
  }
  const a = request.originatingHbm;
  const b = request.currentHbm;
  if (a.headSha !== b.headSha || a.baseSha !== b.baseSha || a.mergeSha !== b.mergeSha) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: "G6: slow lane must evaluate the exact same H/B/M identity as the originating attempt",
    };
  }
  return {
    ok: true,
    hbm: { ...b },
    justification: j,
    priorFailures: [...request.priorFailures],
  };
}

type CampaignGroup = { id: string; case: string; name: string; platform: string };

type NamedFault = { replaced: string; mutatorName: string; replacement: string; case: string };

export type CampaignSpan = {
  group: CampaignGroup;
  file: string;
  anchor: string;
  occurrence?: number;
  faults: NamedFault[];
};

function isRelativeSafe(value: unknown): value is string {
  const s = nonEmptyText(value);
  return s !== undefined && !s.startsWith("/") && !s.includes("\\") && !s.split("/").includes("..");
}

function parseFault(raw: unknown, anchor: string): NamedFault {
  const obj = asObject(raw);
  if (!obj) throw new Error("G6: invalid campaign fault entry");
  const replaced = nonEmptyText(obj.replaced);
  const mutatorName = nonEmptyText(obj.mutatorName);
  const caseName = nonEmptyText(obj.case);
  if (!replaced || !mutatorName || !caseName || typeof obj.replacement !== "string" || !anchor.includes(replaced)) {
    throw new Error("G6: invalid campaign fault fields or anchor mismatch");
  }
  return { replaced, mutatorName, replacement: obj.replacement, case: caseName };
}

function parseGroupSpans(groupRaw: Record<string, unknown>, root: string, group: CampaignGroup): CampaignSpan[] {
  if (!Array.isArray(groupRaw.spans) || groupRaw.spans.length === 0) {
    throw new Error(`G6: campaign group ${group.id} must declare non-empty spans`);
  }
  return groupRaw.spans.map((rawSpan) => {
    const s = asObject(rawSpan);
    if (!s || !isRelativeSafe(s.module) || !nonEmptyText(s.anchor)) {
      throw new Error(`G6: invalid span in campaign group ${group.id}`);
    }
    const anchor = s.anchor as string;
    const occ = s.occurrence;
    if (occ !== undefined && (!Number.isSafeInteger(occ) || (occ as number) < 0)) {
      throw new Error(`G6: invalid span occurrence in campaign group ${group.id}`);
    }
    const faultsRaw = s.faults === undefined ? [] : s.faults;
    if (!Array.isArray(faultsRaw)) throw new Error(`G6: invalid faults array in campaign group ${group.id}`);
    return {
      group,
      file: posix.join(root, s.module),
      anchor,
      ...(occ !== undefined ? { occurrence: occ as number } : {}),
      faults: faultsRaw.map((f) => parseFault(f, anchor)),
    };
  });
}

export function validateCriticalCampaign(raw: unknown): CampaignSpan[] {
  if (raw === undefined) return [];
  const obj = asObject(raw);
  if (obj?.version !== 1 || !isRelativeSafe(obj.root) || !Array.isArray(obj.groups)) {
    throw new Error("G6: invalid critical-campaign.json header");
  }
  const seen = new Set<string>();
  const spans: CampaignSpan[] = [];
  for (const rawGroup of obj.groups) {
    const g = asObject(rawGroup);
    if (!g) throw new Error("G6: invalid campaign group");
    const id = nonEmptyText(g.id);
    const name = nonEmptyText(g.name);
    const platform = nonEmptyText(g.platform);
    if (!id || !name || !platform || !isRelativeSafe(g.case) || seen.has(id)) {
      throw new Error("G6: invalid or duplicate campaign group identity");
    }
    seen.add(id);
    spans.push(...parseGroupSpans(g, obj.root, { id, case: g.case, name, platform }));
  }
  return spans;
}

export type ReviewedDisposition = {
  identity: string;
  file: string;
  kind: "equivalent" | "temporal";
  status: "Survived" | "NoCoverage" | "Timeout";
  approved: string;
  reopened?: string;
};

function checkOneAssumption(
  item: unknown,
  readCandidateBytes: (path: string) => string | undefined,
): string | undefined {
  const a = asObject(item);
  const path = a?.path;
  const digest = typeof a?.sha256 === "string" ? a.sha256 : "";
  if (!isRelativeSafe(path) || !/^[a-f0-9]{64}$/u.test(digest)) {
    throw new Error("G6: invalid disposition assumption entry");
  }
  const content = readCandidateBytes(path);
  if (content === undefined || createHash("sha256").update(content).digest("hex") !== digest) {
    return `domain assumption ${path} changed`;
  }
  return undefined;
}

function validateDispositionAssumptions(
  raw: unknown,
  readCandidateBytes: (path: string) => string | undefined,
): { count: number; reopened?: string } {
  if (!Array.isArray(raw)) throw new Error("G6: disposition assumptions must be an array");
  let reopened: string | undefined;
  for (const item of raw) {
    const mismatch = checkOneAssumption(item, readCandidateBytes);
    if (!reopened && mismatch) reopened = mismatch;
  }
  return { count: raw.length, ...(reopened ? { reopened } : {}) };
}

function parseSingleDisposition(
  entry: unknown,
  readCandidateBytes: (path: string) => string | undefined,
  seen: Set<string>,
): ReviewedDisposition {
  const r = asObject(entry);
  if (!r) throw new Error("G6: invalid disposition record");
  const texts = [r.identity, r.file, r.behaviour, r.domain, r.argument, r.evidence].map(nonEmptyText);
  if (texts.some((t) => t === undefined)) throw new Error("G6: disposition missing required text field");
  if (!isRelativeSafe(r.file)) throw new Error("G6: disposition file must be a safe relative path");
  const approved = typeof r.approved === "string" ? r.approved : "";
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(approved)) throw new Error("G6: invalid disposition approved date");
  const { count, reopened } = validateDispositionAssumptions(r.assumptions, readCandidateBytes);
  const validPair =
    (r.kind === "equivalent" && (r.status === "Survived" || r.status === "NoCoverage") && count > 0) ||
    (r.kind === "temporal" && r.status === "Timeout");
  if (!validPair) throw new Error("G6: disposition kind/status/assumptions mismatch");
  const key = `${r.file as string}\0${r.identity as string}`;
  if (seen.has(key)) throw new Error(`G6: duplicate disposition ${key}`);
  seen.add(key);
  return {
    identity: r.identity as string,
    file: r.file as string,
    kind: r.kind as "equivalent" | "temporal",
    status: r.status as ReviewedDisposition["status"],
    approved,
    ...(reopened ? { reopened } : {}),
  };
}

export function validateReviewedDispositions(
  raw: unknown,
  readCandidateBytes: (path: string) => string | undefined,
): ReviewedDisposition[] {
  if (raw === undefined) return [];
  const obj = asObject(raw);
  if (obj?.version !== 1 || !Array.isArray(obj.dispositions)) {
    throw new Error("G6: invalid mutation-dispositions.json");
  }
  const seen = new Set<string>();
  const reviewed = obj.dispositions
    .filter((entry) => asObject(entry)?.engine === undefined)
    .map((entry) => parseSingleDisposition(entry, readCandidateBytes, seen));
  const engineCheck = validateEngineDispositions(raw);
  if (!engineCheck.ok) throw new Error(engineCheck.reason);
  return reviewed;
}

type StrykerStatus =
  "Killed" | "Survived" | "NoCoverage" | "Timeout" | "CompileError" | "RuntimeError" | "Ignored" | "Pending";

export type StrykerMutantRecord = {
  id: string;
  file: string;
  identity: string;
  unit: "function" | "statement" | "file";
  mutatorName: string;
  replacement: string;
  location: MutantLocation;
  status: StrykerStatus;
  statusReason?: string;
  killedBy?: string[];
  coveredBy?: string[];
  testsCompleted?: number;
  static?: true;
  critical?: string;
  namedFault?: { replaced: string; case: string; intendedKill: boolean };
  disposition?: { kind: "equivalent" | "temporal"; approved: string; reopened?: string };
  nontermination?: "confirmed";
  replays?: { attempt: number; durationMs: number; status: string; statusReason?: string; static?: true }[];
};

export type MutationMeasurement = {
  files: string[];
  totalMutants: number;
  excluded: number;
  counts: Record<StrykerStatus, number>;
  mutationScore: number;
  mutants: StrykerMutantRecord[];
  survivors: StrykerMutantRecord[];
  restored: boolean;
};

type MutationControlChecks = {
  discoveryPassed: boolean;
  activationPassed: boolean;
  attributionPassed: boolean;
};

function findAnchorSpan(span: CampaignSpan, source: string): { start: number; end: number } | undefined {
  const escaped = span.anchor.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
  const starts = [...source.matchAll(new RegExp(`(?=${escaped})`, "gu"))].map((m) => m.index);
  const start = starts[span.occurrence ?? 0];
  if (start === undefined || (span.occurrence === undefined && starts.length > 1)) return undefined;
  return { start, end: start + span.anchor.length };
}

function addTestsFromFile(
  testFile: string,
  entry: unknown,
  tests: Map<string, { file: string; name: string }>,
): boolean {
  const fileObj = asObject(entry);
  if (!fileObj || !Array.isArray(fileObj.tests)) return false;
  for (const rawTest of fileObj.tests) {
    const t = asObject(rawTest);
    const id = t ? nonEmptyText(t.id) : undefined;
    const name = t ? nonEmptyText(t.name) : undefined;
    if (!id || !name || tests.has(id)) return false;
    tests.set(id, { file: testFile, name });
  }
  return true;
}

function extractTestMap(rawTestFiles: unknown): Map<string, { file: string; name: string }> | undefined {
  const obj = asObject(rawTestFiles);
  if (!obj) return undefined;
  const tests = new Map<string, { file: string; name: string }>();
  for (const [testFile, entry] of Object.entries(obj)) {
    if (!addTestsFromFile(testFile, entry, tests)) return undefined;
  }
  return tests.size > 0 ? tests : undefined;
}

function validateReportHeader(
  report: Record<string, unknown>,
  options: {
    projectRoot: string;
    expectedSelectors: string[];
    pins: { stryker: string; typescript: string };
    excludedMutations: string[];
  },
): string | undefined {
  const fw = asObject(report.framework);
  const deps = fw ? asObject(fw.dependencies) : undefined;
  const cfg = asObject(report.config);
  const mutator = cfg ? asObject(cfg.mutator) : undefined;
  const thresholds = asObject(report.thresholds);
  if (
    report.schemaVersion !== "1.0" ||
    fw?.name !== "StrykerJS" ||
    fw.version !== options.pins.stryker ||
    deps?.typescript !== options.pins.typescript ||
    report.projectRoot !== options.projectRoot
  ) {
    return "G6: Stryker report schema, framework pin, or projectRoot mismatch";
  }
  if (
    cfg?.inPlace !== true ||
    cfg.force !== true ||
    cfg.incremental !== false ||
    cfg.dryRunOnly !== false ||
    cfg.testRunner !== "vitest" ||
    JSON.stringify(cfg.mutate) !== JSON.stringify(options.expectedSelectors)
  ) {
    return "G6: Stryker execution flags or mutate scope mismatch";
  }
  if (JSON.stringify(mutator?.excludedMutations ?? []) !== JSON.stringify(options.excludedMutations)) {
    return "G6: Stryker ran a different excluded-mutator set";
  }
  if (!thresholds || thresholds.break !== null) {
    return "G6: Stryker thresholds.break must remain null";
  }
  return undefined;
}

const VALID_STATUSES = new Set<StrykerStatus>([
  "Killed",
  "Survived",
  "NoCoverage",
  "Timeout",
  "CompileError",
  "RuntimeError",
  "Ignored",
  "Pending",
]);

function validateTestIdList(raw: unknown, tests: Map<string, { file: string; name: string }>): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  for (const id of raw) {
    if (!tests.has(id as string) || seen.has(id as string)) return undefined;
    seen.add(id as string);
  }
  return raw as string[];
}

function checkEvidenceConsistency(
  status: StrykerStatus,
  ev: { killedBy?: string[]; coveredBy?: string[]; testsCompleted?: number },
): string | undefined {
  if (status === "Killed" && (!ev.killedBy?.length || !ev.testsCompleted)) {
    return "G6: Killed mutant missing killedBy or testsCompleted evidence";
  }
  if (status === "Survived" && !ev.testsCompleted) {
    return "G6: Survived mutant missing testsCompleted evidence";
  }
  if (status !== "Killed" && ev.killedBy?.length) return "G6: non-Killed mutant carries killedBy";
  if (status === "NoCoverage" && ev.coveredBy?.length) return "G6: NoCoverage mutant carries coveredBy";
  return undefined;
}

function validateMutantEvidence(
  raw: Record<string, unknown>,
  status: StrykerStatus,
  tests: Map<string, { file: string; name: string }>,
): { killedBy?: string[]; coveredBy?: string[]; testsCompleted?: number } | { error: string } {
  const killedBy = validateTestIdList(raw.killedBy, tests);
  const coveredBy = validateTestIdList(raw.coveredBy, tests);
  if ((raw.killedBy !== undefined && !killedBy) || (raw.coveredBy !== undefined && !coveredBy)) {
    return { error: "G6: inconsistent Stryker test attribution IDs" };
  }
  const tc = raw.testsCompleted;
  if (tc !== undefined && (!Number.isSafeInteger(tc) || (tc as number) < 0 || (tc as number) > tests.size)) {
    return { error: "G6: invalid Stryker testsCompleted count" };
  }
  const ev = { killedBy, coveredBy, testsCompleted: tc as number | undefined };
  const consistencyErr = checkEvidenceConsistency(status, ev);
  return consistencyErr ? { error: consistencyErr } : ev;
}

function findMatchedFault(
  containing: ResolvedSpan[],
  base: StrykerMutantRecord,
  replaced: string,
): { owner: ResolvedSpan; fault: NamedFault } | undefined {
  for (const owner of containing) {
    const fault = owner.faults.find(
      (f) => f.mutatorName === base.mutatorName && f.replacement === base.replacement && f.replaced === replaced,
    );
    if (fault) return { owner, fault };
  }
  return undefined;
}

function attachCampaignAndDisposition(
  base: StrykerMutantRecord,
  context: {
    source: string;
    start: number;
    end: number;
    spans: ResolvedSpan[];
    tests: Map<string, { file: string; name: string }>;
    dispositions: ReviewedDisposition[];
    matchedFaults: Set<NamedFault>;
  },
): StrykerMutantRecord {
  const containing = context.spans.filter((s) => s.start <= context.start && context.end <= s.end);
  const replaced = context.source.slice(context.start, context.end);
  const matched = findMatchedFault(containing, base, replaced);
  if (matched) context.matchedFaults.add(matched.fault);
  const span = matched?.owner ?? containing[0];
  const killedSet = new Set(base.killedBy);
  const namedFault = matched
    ? {
        replaced: matched.fault.replaced,
        case: matched.fault.case,
        intendedKill: [...context.tests].some(
          ([id, t]) => killedSet.has(id) && t.file === matched.owner.group.case && t.name === matched.fault.case,
        ),
      }
    : undefined;
  const rev = context.dispositions.find((d) => d.file === base.file && d.identity === base.identity);
  const reopened =
    rev?.reopened ??
    (rev && rev.status !== base.status ? `raw outcome ${base.status} differs from ${rev.status}` : undefined);
  return {
    ...base,
    ...(span ? { critical: span.group.id } : {}),
    ...(namedFault ? { namedFault } : {}),
    ...(rev ? { disposition: { kind: rev.kind, approved: rev.approved, ...(reopened ? { reopened } : {}) } } : {}),
  };
}

export type ValidateReportOptions = {
  report: unknown;
  projectRoot: string;
  expectedFiles: string[];
  originals: Map<string, string>;
  expectedSelectors: string[];
  pins: { stryker: string; typescript: string };
  excludedMutations: string[];
  campaign?: CampaignSpan[];
  dispositions?: ReviewedDisposition[];
  controls?: MutationControlChecks;
  allowOmittedZeroMutantFiles?: boolean;
  selection?: Record<string, readonly ChangedLineRange[]>;
};

type FileValidationContext = {
  file: string;
  entry: Record<string, unknown>;
  original: string;
  tests: Map<string, { file: string; name: string }>;
  excludedMutations: string[];
  campaign: CampaignSpan[];
  dispositions: ReviewedDisposition[];
  seenIds: Set<string>;
  matchedFaults: Set<NamedFault>;
  measuredWhole: boolean;
  counts: Record<StrykerStatus, number>;
  selection?: readonly ChangedLineRange[];
};

type ResolvedSpan = { group: CampaignGroup; faults: NamedFault[]; start: number; end: number };

function resolveFileSpans(
  file: string,
  original: string,
  campaign: CampaignSpan[],
): { ok: true; spans: ResolvedSpan[] } | { ok: false; kind: ResultKind; reason: string } {
  const spans: ResolvedSpan[] = [];
  for (const span of campaign.filter((s) => s.file === file)) {
    const loc = findAnchorSpan(span, original);
    if (!loc) return { ok: false, kind: "policy-refusal", reason: `G6: campaign anchor missing/ambiguous in ${file}` };
    spans.push({ group: span.group, faults: span.faults, ...loc });
  }
  return { ok: true, spans };
}

type OneMutantResult =
  | { ok: true; excluded: true }
  | { ok: true; excluded: false; record: StrykerMutantRecord }
  | { ok: false; kind: ResultKind; reason: string };

function parseValidPoint(
  raw: unknown,
  lineStarts: number[],
  sourceLength: number,
): { line: number; column: number; offset: number } | undefined {
  const pt = asObject(raw);
  const line = pt?.line;
  const column = pt?.column;
  if (
    !Number.isSafeInteger(line) ||
    !Number.isSafeInteger(column) ||
    (line as number) < 1 ||
    (line as number) > lineStarts.length ||
    (column as number) < 1
  ) {
    return undefined;
  }
  const l = line as number;
  const c = column as number;
  const lineStart = lineStarts[l - 1];
  const lineEnd = l < lineStarts.length ? lineStarts[l] - 1 : sourceLength;
  const maxCol = lineEnd - lineStart + 1;
  if (c > maxCol) return undefined;
  return { line: l, column: c, offset: lineStart + c };
}

function parseValidLocation(raw: unknown, shape: ReturnType<typeof sourceShape>): MutantLocation | undefined {
  const loc = asObject(raw);
  if (!loc) return undefined;
  const start = parseValidPoint(loc.start, shape.lineStarts, shape.source.length);
  const end = parseValidPoint(loc.end, shape.lineStarts, shape.source.length);
  if (!start || !end || start.offset > end.offset) return undefined;
  return {
    start: { line: start.line, column: start.column },
    end: { line: end.line, column: end.column },
  };
}

function validateOneMutant(
  rawMutant: unknown,
  ctx: FileValidationContext,
  shape: ReturnType<typeof sourceShape>,
  spans: ResolvedSpan[],
): OneMutantResult {
  const m = asObject(rawMutant);
  if (!m) return { ok: false, kind: "incomplete-report", reason: `G6: invalid mutant schema in ${ctx.file}` };
  const id = nonEmptyText(m.id);
  const status = m.status as StrykerStatus;
  const location = parseValidLocation(m.location, shape);
  const mutatorName = nonEmptyText(m.mutatorName);
  if (!id || ctx.seenIds.has(id) || !VALID_STATUSES.has(status) || !location || !mutatorName) {
    return { ok: false, kind: "incomplete-report", reason: `G6: invalid mutant schema in ${ctx.file}` };
  }
  if (ctx.selection && !mutantWithinSelection(location, ctx.selection)) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: `G6: Stryker reported a mutant outside the changed-line selection in ${ctx.file} (${location.start.line}:${location.start.column}-${location.end.line}:${location.end.column})`,
    };
  }
  ctx.seenIds.add(id);
  const ev = validateMutantEvidence(m, status, ctx.tests);
  if ("error" in ev) return { ok: false, kind: "incomplete-report", reason: ev.error };
  if (
    status === "Ignored" &&
    ctx.excludedMutations.includes(mutatorName) &&
    m.statusReason === `Ignored because of excluded mutation "${mutatorName}"`
  ) {
    return { ok: true, excluded: true };
  }
  ctx.counts[status] += 1;
  const replacement = String(m.replacement ?? "");
  const ident = mutantIdentity({ mutatorName, replacement, location }, shape);
  const base: StrykerMutantRecord = {
    id,
    file: ctx.file,
    identity: ident.identity,
    unit: ident.unit,
    mutatorName,
    replacement,
    location,
    status,
    ...(typeof m.statusReason === "string" ? { statusReason: m.statusReason } : {}),
    ...(ev.killedBy ? { killedBy: ev.killedBy } : {}),
    ...(ev.coveredBy ? { coveredBy: ev.coveredBy } : {}),
    ...(ev.testsCompleted !== undefined ? { testsCompleted: ev.testsCompleted } : {}),
    ...(m.static === true ? { static: true } : {}),
  };
  const record = attachCampaignAndDisposition(base, {
    source: ctx.original,
    start: ident.start,
    end: ident.end,
    spans,
    tests: ctx.tests,
    dispositions: ctx.dispositions,
    matchedFaults: ctx.matchedFaults,
  });
  return { ok: true, excluded: false, record };
}

function refuseUnmatchedFault(
  ctx: FileValidationContext,
  spans: readonly ResolvedSpan[],
): { ok: false; kind: ResultKind; reason: string } | undefined {
  for (const { group, faults } of spans) {
    const fault = faults.find((declared) => !ctx.matchedFaults.has(declared));
    if (!fault) continue;
    return {
      ok: false,
      kind: "policy-refusal",
      reason: `G6: campaign group ${group.id} declares a fault that matches no mutant in ${ctx.file}: ${fault.mutatorName} of ${JSON.stringify(fault.replaced)} to ${JSON.stringify(fault.replacement)}`,
    };
  }
  return undefined;
}

function processFileMutants(
  ctx: FileValidationContext,
): { ok: true; mutants: StrykerMutantRecord[]; excluded: number } | { ok: false; kind: ResultKind; reason: string } {
  const spanRes = resolveFileSpans(ctx.file, ctx.original, ctx.campaign);
  if (!spanRes.ok) return spanRes;
  const shape = sourceShape(ctx.original);
  let excluded = 0;
  const mutants: StrykerMutantRecord[] = [];
  for (const rawMutant of ctx.entry.mutants as unknown[]) {
    const res = validateOneMutant(rawMutant, ctx, shape, spanRes.spans);
    if (!res.ok) return res;
    if (res.excluded) excluded += 1;
    else mutants.push(res.record);
  }
  const unmatched = ctx.measuredWhole ? refuseUnmatchedFault(ctx, spanRes.spans) : undefined;
  return unmatched ?? { ok: true, mutants, excluded };
}

function emptyCounts(): Record<StrykerStatus, number> {
  return {
    Killed: 0,
    Survived: 0,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
  };
}

function finalizeMeasurement(
  options: ValidateReportOptions,
  allMutants: StrykerMutantRecord[],
  counts: Record<StrykerStatus, number>,
  excluded: number,
): { ok: true; measurement: MutationMeasurement } | { ok: false; kind: ResultKind; reason: string } {
  if (counts.CompileError || counts.RuntimeError || counts.Ignored || counts.Pending) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: `G6: incomplete or error mutation outcomes: ${JSON.stringify(counts)}`,
    };
  }
  if (
    counts.NoCoverage > 0 &&
    !(options.controls?.discoveryPassed && options.controls.activationPassed && options.controls.attributionPassed)
  ) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: "G6: discovery, activation, and attribution controls must pass before NoCoverage is accepted",
    };
  }
  const totalMutants = allMutants.length;
  return {
    ok: true,
    measurement: {
      files: [...options.expectedFiles],
      totalMutants,
      excluded,
      counts,
      mutationScore: totalMutants > 0 ? (100 * counts.Killed) / totalMutants : 100,
      mutants: allMutants,
      survivors: allMutants.filter((m) => m.status === "Survived" || m.status === "NoCoverage"),
      restored: true,
    },
  };
}

function addsLinesInsideSpans(
  source: string,
  spans: readonly ResolvedSpan[],
  addedRanges: readonly ChangedLineRange[],
): boolean {
  const lineAt = (offset: number) => source.slice(0, offset).split("\n").length;
  return spans.some((span) =>
    addedRanges.some((added) => added.start <= lineAt(span.end - 1) && added.end >= lineAt(span.start)),
  );
}

function validateOmittedReportFile(
  file: string,
  options: ValidateReportOptions,
): { ok: false; kind: ResultKind; reason: string } | undefined {
  const campaign = options.campaign?.filter((span) => span.file === file) ?? [];
  if (campaign.length === 0) return undefined;
  const addedRanges = options.selection?.[file];
  if (addedRanges) {
    const source = options.originals.get(file) ?? "";
    const anchored = resolveFileSpans(file, source, campaign);
    if (!anchored.ok) return anchored;
    if (!addsLinesInsideSpans(source, anchored.spans, addedRanges)) return undefined;
  }
  return {
    ok: false,
    kind: "policy-refusal",
    reason: `G6: critical campaign file ${file} produced zero mutants; a spec-kind PR must redeclare it`,
  };
}

function validateReportFiles(
  filesObj: Record<string, unknown>,
  options: ValidateReportOptions,
  tests: Map<string, { file: string; name: string }>,
): { ok: true; measurement: MutationMeasurement } | { ok: false; kind: ResultKind; reason: string } {
  const expectedSet = new Set(options.expectedFiles);
  const unexpected = Object.keys(filesObj).filter((file) => !expectedSet.has(file));
  if (unexpected.length > 0) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: `G6: unexpected Stryker report file(s) outside expected scope: ${unexpected.sort().join(", ")}`,
    };
  }
  const counts = emptyCounts();
  const seenIds = new Set<string>();
  const allMutants: StrykerMutantRecord[] = [];
  let excluded = 0;
  for (const file of options.expectedFiles) {
    const rawEntry = filesObj[file];
    if (rawEntry === undefined && options.allowOmittedZeroMutantFiles) {
      const critErr = validateOmittedReportFile(file, options);
      if (critErr) return critErr;
      continue;
    }
    const entry = asObject(rawEntry);
    const original = options.originals.get(file);
    if (
      original === undefined ||
      entry?.language !== "typescript" ||
      entry.source !== original ||
      !Array.isArray(entry.mutants)
    ) {
      return { ok: false, kind: "incomplete-report", reason: `G6: invalid or mismatched Stryker file entry: ${file}` };
    }
    const processed = processFileMutants({
      file,
      entry,
      original,
      tests,
      excludedMutations: options.excludedMutations,
      campaign: options.campaign ?? [],
      dispositions: options.dispositions ?? [],
      seenIds,
      matchedFaults: new Set(),
      measuredWhole: options.expectedSelectors.includes(file),
      counts,
      ...(options.selection?.[file] ? { selection: options.selection[file] } : {}),
    });
    if (!processed.ok) return processed;
    allMutants.push(...processed.mutants);
    excluded += processed.excluded;
  }
  return finalizeMeasurement(options, allMutants, counts, excluded);
}

export function validateStrykerReport(
  options: ValidateReportOptions,
): { ok: true; measurement: MutationMeasurement } | { ok: false; kind: ResultKind; reason: string } {
  if (options.expectedFiles.length === 0) {
    return { ok: false, kind: "incomplete-report", reason: "G6: expectedFiles cannot be empty" };
  }
  const report = asObject(options.report);
  if (!report) return { ok: false, kind: "incomplete-report", reason: "G6: Stryker report must be a JSON object" };
  const headerErr = validateReportHeader(report, options);
  if (headerErr) return { ok: false, kind: "incomplete-report", reason: headerErr };
  const tests = extractTestMap(report.testFiles);
  if (!tests) return { ok: false, kind: "incomplete-report", reason: "G6: missing or invalid Stryker testFiles" };
  const filesObj = asObject(report.files);
  if (!filesObj) return { ok: false, kind: "incomplete-report", reason: "G6: missing Stryker files map" };
  return validateReportFiles(filesObj, options, tests);
}

function isHitLimitReason(reason: unknown): boolean {
  return typeof reason === "string" && /^Hit limit reached \(\d+\/\d+\)$/u.test(reason);
}

function replayRange({ file, location: { start, end } }: StrykerMutantRecord): string {
  return `${file}:${start.line}:${start.column - 1}-${end.line}:${end.column - 1}`;
}

async function replaySingleTimeoutMutant(
  mutant: StrykerMutantRecord,
  budget: MutationBudgetTracker,
  replayMutant: (range: string, timeoutMs: number, mutant: StrykerMutantRecord) => Promise<MutationMeasurement>,
  now: () => number,
): Promise<{ confirmed: boolean; attempts: number }> {
  const range = replayRange(mutant);
  const replays: NonNullable<StrykerMutantRecord["replays"]> = [];
  for (const attempt of [1, 2]) {
    const remaining = budget.remainingMs();
    if (remaining <= 0) break;
    const began = now();
    const measured = await replayMutant(range, Math.min(SINGLE_REPLAY_CAP_MS, remaining), mutant);
    const durationMs = Math.max(0, Math.round(now() - began));
    budget.recordPhase("replays", durationMs);
    const replayed = measured.mutants.find((c) => c.identity === mutant.identity);
    const healthy = measured.mutants.every((c) => c.status !== "Timeout" || isHitLimitReason(c.statusReason));
    replays.push({
      attempt,
      durationMs,
      status: replayed?.status ?? "not-regenerated",
      ...(replayed?.statusReason ? { statusReason: replayed.statusReason } : {}),
      ...(mutant.static ? { static: true } : {}),
    });
    if (healthy && replayed?.status === "Timeout" && isHitLimitReason(replayed.statusReason)) {
      mutant.nontermination = "confirmed";
      break;
    }
  }
  mutant.replays = replays;
  return { confirmed: mutant.nontermination === "confirmed", attempts: replays.length };
}

const STATIC_TIMEOUT_ADVICE =
  "static mutant: its code runs outside a test, usually while the module loads, where Stryker counts no hits; move the call out of the module's top level and let a test run into the loop";

export async function confirmTimeouts(options: {
  mutants: StrykerMutantRecord[];
  budget: MutationBudgetTracker;
  healthyControls: boolean;
  replayMutant: (range: string, timeoutMs: number, mutant: StrykerMutantRecord) => Promise<MutationMeasurement>;
  now?: () => number;
}): Promise<{ ok: true } | { ok: false; kind: ResultKind; reason: string }> {
  const timeouts = options.mutants.filter((m) => m.status === "Timeout");
  if (timeouts.length === 0) return { ok: true };
  if (!options.healthyControls) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: "G6: cannot confirm timeouts without healthy control checks",
    };
  }
  const now = options.now ?? (() => Date.now());
  for (const mutant of timeouts) {
    const replay = await replaySingleTimeoutMutant(mutant, options.budget, options.replayMutant, now);
    const budgetStatus = options.budget.checkStatus();
    if (!budgetStatus.ok) {
      return { ok: false, kind: budgetStatus.kind, reason: budgetStatus.reason };
    }
    if (!replay.confirmed) {
      return {
        ok: false,
        kind: "incomplete-report",
        reason: `G6: unexplained mutant timeout for ${mutant.file} (${mutant.identity}) after ${replay.attempts} replay(s)${mutant.static ? `; ${STATIC_TIMEOUT_ADVICE}` : ""}`,
      };
    }
  }
  return { ok: true };
}

type JudgedFault = {
  mutant: StrykerMutantRecord;
  namedFault: NonNullable<StrykerMutantRecord["namedFault"]>;
};

export async function judgeNamedFaults(options: {
  mutants: readonly StrykerMutantRecord[];
  campaign: readonly CampaignSpan[];
  budget: MutationBudgetTracker;
  now: () => number;
  replayFault: (range: string, timeoutMs: number, criticalCase: string) => Promise<MutationMeasurement>;
}): Promise<{ ok: true; judged: JudgedFault[] } | { ok: false; kind: ResultKind; reason: string }> {
  const judged: JudgedFault[] = [];
  for (const mutant of options.mutants) {
    const fault = mutant.namedFault;
    const group = options.campaign.find((span) => span.group.id === mutant.critical)?.group;
    const detected = mutant.status === "Killed" || mutant.status === "Timeout";
    if (!fault || !group || fault.intendedKill || !detected) continue;
    if (mutant.static) {
      return {
        ok: false,
        kind: "policy-refusal",
        reason: `G6: static fault cannot be measured again in ${mutant.file}: ${mutant.mutatorName} of ${JSON.stringify(fault.replaced)} to ${JSON.stringify(mutant.replacement)}`,
      };
    }
    const began = options.now();
    const replayed = await options.replayFault(replayRange(mutant), SINGLE_REPLAY_CAP_MS, group.case);
    options.budget.recordPhase("replays", options.now() - began);
    const intendedKill = replayed.mutants.some(
      (candidate) => candidate.namedFault?.intendedKill && candidate.identity === mutant.identity,
    );
    judged.push({ mutant, namedFault: { ...fault, intendedKill } });
  }
  return { ok: true, judged };
}

export function introducedSurvivors(
  base: { identity?: string; file?: string }[],
  candidate: { identity?: string; file?: string }[],
): { identity: string; file?: string }[] {
  const known = new Set(base.map((s) => s.identity ?? ""));
  return candidate
    .filter((s) => !known.has(s.identity ?? ""))
    .map((s) => ({ identity: s.identity ?? "", ...(s.file ? { file: s.file } : {}) }));
}

function isResolvedByDisposition(mutant: StrykerMutantRecord): boolean {
  if (!mutant.disposition || mutant.disposition.reopened !== undefined) return false;
  if (mutant.disposition.kind === "temporal") {
    return mutant.status === "Timeout";
  }
  return mutant.status === "Survived" || mutant.status === "NoCoverage";
}

function findUnresolvedCritical(mutants: StrykerMutantRecord[]): StrykerMutantRecord[] {
  return mutants.filter((m) => {
    if (!m.critical) return false;
    if (m.namedFault) return !m.namedFault.intendedKill;
    return m.status !== "Killed" && !isResolvedByDisposition(m);
  });
}

function sameFilePopulation(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((file, index) => file === right[index]);
}

function findUnconfirmedTimeouts(mutants: readonly StrykerMutantRecord[]): StrykerMutantRecord[] {
  return mutants.filter((m) => m.status === "Timeout" && m.nontermination !== "confirmed");
}

export type MutationComparisonOptions = {
  base?: MutationMeasurement;
  candidate: MutationMeasurement;
  wholeRepoIllustrativeBaseline?: number;
  requireAllKilled?: boolean;
};

function findUnresolvedMutants(mutants: readonly StrykerMutantRecord[]): StrykerMutantRecord[] {
  return mutants.filter((m) => m.status !== "Killed" && !isResolvedByDisposition(m));
}

function checkMutantResolution(options: MutationComparisonOptions): ReceiptResultInput | undefined {
  const unresolved = findUnresolvedCritical(options.candidate.mutants);
  if (unresolved.length > 0) {
    return {
      gate: "G6",
      status: "fail",
      kind: "critical-survivor",
      reason: `G6: unresolved mandatory critical mutant(s): ${unresolved.map((m) => `${m.critical}:${m.identity}`).join(", ")}`,
    };
  }
  if (!options.requireAllKilled) return undefined;
  const survivors = findUnresolvedMutants(options.candidate.mutants);
  if (survivors.length === 0) return undefined;
  return {
    gate: "G6",
    status: "fail",
    kind: "mutation-survivor",
    reason: `G6: unresolved new-source mutant(s): ${survivors.map((m) => `${m.file}:${m.identity}`).join(", ")}`,
  };
}

export function evaluateMutationComparison(options: MutationComparisonOptions): ReceiptResultInput {
  if (options.base && !sameFilePopulation(options.base.files, options.candidate.files)) {
    return {
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason: "G6: base and candidate mutation file populations do not match",
    };
  }
  const unconfirmed = findUnconfirmedTimeouts([...(options.base?.mutants ?? []), ...options.candidate.mutants]);
  if (unconfirmed.length > 0) {
    return {
      gate: "G6",
      status: "fail",
      kind: "incomplete-report",
      reason: `G6: unconfirmed timeout mutant(s): ${unconfirmed.map((m) => `${m.file}:${m.identity}`).join(", ")}`,
    };
  }
  const resolutionErr = checkMutantResolution(options);
  if (resolutionErr) return resolutionErr;
  if (options.base) {
    const regressed =
      options.candidate.counts.Killed * options.base.totalMutants <
      options.base.counts.Killed * options.candidate.totalMutants;
    if (regressed) {
      return {
        gate: "G6",
        status: "fail",
        kind: "policy-refusal",
        reason: `G6: same-scope mutation regression (${options.candidate.mutationScore.toFixed(2)}% < base ${options.base.mutationScore.toFixed(2)}%)`,
      };
    }
  }
  return {
    gate: "G6",
    status: "pass",
    reason: options.base
      ? `G6: same-scope mutation non-regressing (${options.candidate.mutationScore.toFixed(2)}% vs base ${options.base.mutationScore.toFixed(2)}%)`
      : `G6: new-source mutation initialized (${options.candidate.mutationScore.toFixed(2)}%)`,
  };
}

export type CriticalCaseSpec = {
  id: string;
  module: string;
  case: string;
  runner: "vitest" | "node-test";
};

function parseJsonObject(text: string): { ok: true; value: Record<string, unknown> } | { ok: false } {
  try {
    const value = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as Record<string, unknown>;
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

function numericCount(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

export function criticalCaseArgv(root: string, entry: CriticalCaseSpec, outputFile?: string): string[] {
  if (entry.runner === "node-test") {
    return ["node", "--test", "--test-concurrency=1", entry.case];
  }
  const config =
    entry.case.startsWith(CRITICAL_CASE_DIR_PREFIX) && existsSync(join(root, CRITICAL_VITEST_CONFIG))
      ? CRITICAL_VITEST_CONFIG
      : "vitest.config.ts";
  return [
    "pnpm",
    "exec",
    "vitest",
    "run",
    "--config",
    config,
    "--no-cache",
    "--reporter=json",
    ...(outputFile ? ["--outputFile", outputFile] : []),
    entry.case,
  ];
}

function validateCriticalVitestReport(
  entry: CriticalCaseSpec,
  stdout: string,
): { ok: false; kind: ResultKind; reason: string } | undefined {
  const parsed = parseJsonObject(stdout);
  if (!parsed.ok) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: `G6: fresh critical case ${entry.id} produced no readable Vitest JSON report (${entry.case})`,
    };
  }
  const report = parsed.value;
  const passed = numericCount(report.numPassedTests);
  const failed = numericCount(report.numFailedTests);
  const pending = numericCount(report.numPendingTests);
  const todo = numericCount(report.numTodoTests);
  const totalMismatch = typeof report.numTotalTests === "number" && passed !== report.numTotalTests;
  if (report.success !== true || passed <= 0 || failed > 0 || pending > 0 || todo > 0 || totalMismatch) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: `G6: fresh critical case ${entry.id} report failed acceptance (passed=${passed}, failed=${failed}, pending=${pending}, todo=${todo}, success=${String(report.success)})`,
    };
  }
  return undefined;
}

export async function executeFreshCriticalCases(options: {
  root: string;
  cases: CriticalCaseSpec[];
  host?: ExecHost;
  env: Record<string, string | undefined>;
  declaredEnv?: readonly string[];
}): Promise<
  | { ok: true; outcomes: { id: string; case: string; runner: string; status: "pass" }[] }
  | { ok: false; kind: ResultKind; reason: string }
> {
  const outcomes: { id: string; case: string; runner: string; status: "pass" }[] = [];
  for (const entry of options.cases) {
    const reportDir = entry.runner === "vitest" ? mkdtempSync(join(tmpdir(), "superman-crit-")) : undefined;
    const outputFile = reportDir ? join(reportDir, "report.json") : undefined;
    const argv = outputFile
      ? criticalCaseArgv(options.root, entry, outputFile)
      : ["node", "--test", "--test-concurrency=1", entry.case];
    try {
      const run = await runTool(
        options.root,
        argv,
        {
          host: options.host,
          env: options.env,
          declared: options.declaredEnv,
          repositoryCommand: true,
          sanitized: true,
          set: { SUPERMAN_CRITICAL_CASE_CHILD: "1" },
        },
        CRITICAL_CASE_TIMEOUT_MS,
        TOOL_MAX_BYTES,
      );
      if (run.error || run.status !== 0) {
        const why = run.error?.message ?? `exit ${run.status}`;
        const reason = `G6: fresh critical case ${entry.id} failed (${entry.case}): ${why}`;
        return explainFailure({ ok: false, kind: "failed-command", reason }, run);
      }
      if (outputFile) {
        const reportText = existsSync(outputFile) ? readFileSync(outputFile, "utf8") : run.stdout;
        const reportErr = validateCriticalVitestReport(entry, reportText);
        if (reportErr) return reportErr;
      }
      outcomes.push({ id: entry.id, case: entry.case, runner: entry.runner, status: "pass" });
    } finally {
      if (reportDir) rmSync(reportDir, { recursive: true });
    }
  }
  return { ok: true, outcomes };
}

export function shouldRerunFaultControls(
  changedPaths: string[],
  criticalCases: CriticalCaseSpec[],
  runnerInputs: string[] = ["stryker.config.json", "vitest.config.ts", "package.json", "pnpm-lock.yaml"],
): boolean {
  const criticalFiles = new Set<string>([...criticalCases.flatMap((c) => [c.module, c.case]), ...runnerInputs]);
  return changedPaths.some((p) => criticalFiles.has(p) || p.startsWith("src/") || p.startsWith("test/"));
}
