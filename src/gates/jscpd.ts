/**
 * G5 full-corpus jscpd duplication ratchet evaluator (spec §5.4).
 *
 * Scans the complete approved corpus inside an owned commit snapshot, refuses
 * missing/partial/undersized reports, clipped percentages, escaped clones,
 * source-level ignore ranges, and total-percentage regressions while preserving
 * non-zero approved baselines.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { ExecHost } from "../exec.ts";
import { asObject } from "../json.ts";
import { runTool } from "../runTool.ts";

type JscpdLocation = {
  name: string;
  start: number;
  end: number;
  startLoc: { column: number; line: number; position: number };
  endLoc: { column: number; line: number; position: number };
};

type JscpdClone = {
  firstFile: JscpdLocation;
  secondFile: JscpdLocation;
  format: string;
  fragment: string;
  isNew: boolean;
  kind: string;
  lines: number;
  tokens: number;
};

type BelowFloorFile = { file: string; tokens: number; lines: number };

export type JscpdReportValidation =
  | {
      ok: true;
      clones: JscpdClone[];
      total: Record<string, number>;
      belowFloor: BelowFloorFile[];
    }
  | { ok: false; kind: "incomplete-report" | "policy-refusal"; reason: string };

export type FullCorpusDuplicationOptions = {
  snapshot: string;
  corpusFiles: readonly string[];
  expectedVersion: string;
  minTokens?: number;
  minLines?: number;
  baselinePct?: number;
  proposedPct?: number;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  timeoutMs?: number;
};

export type FullCorpusDuplicationOutcome =
  | {
      ok: true;
      percentage: number;
      clones: JscpdClone[];
      belowFloor: BelowFloorFile[];
      sources: number;
      lines: number;
      tokens: number;
      toolVersion: string;
    }
  | {
      ok: false;
      kind: "missing-tool" | "failed-command" | "incomplete-report" | "stale-report" | "policy-refusal";
      reason: string;
      toolVersion?: string;
    };

const COUNTER_KEYS = [
  "clones",
  "duplicatedLines",
  "duplicatedTokens",
  "lines",
  "newClones",
  "newDuplicatedLines",
  "sources",
  "tokens",
] as const;
const TOTAL_KEYS = [...COUNTER_KEYS, "percentage", "percentageTokens"] as const;
const PERCENT_TOLERANCE = 0.0051;
const DEFAULT_TIMEOUT_MS = 120_000;

function nonNegInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function knownKeys(value: unknown, required: readonly string[]): value is Record<string, unknown> {
  const obj = asObject(value);
  if (!obj) return false;
  return required.every((key) => Object.hasOwn(obj, key)) && Object.keys(obj).every((key) => required.includes(key));
}

/** Validates `.jscpd.json` clone floors and forbids threshold or ignore overrides. */
export function validateJscpdConfig(
  raw: unknown,
  expectedFloors: { minTokens: number; minLines: number },
): { ok: boolean; errors: string[] } {
  const doc = asObject(raw);
  if (!doc) return { ok: false, errors: ["G5: .jscpd.json must be a JSON object"] };
  const errors: string[] = [];
  if (doc.minTokens !== expectedFloors.minTokens || doc.minLines !== expectedFloors.minLines) {
    errors.push(
      `G5: .jscpd.json must declare clone floors (${expectedFloors.minTokens} tokens, ${expectedFloors.minLines} lines)`,
    );
  }
  if (doc.threshold !== undefined) errors.push("G5: .jscpd.json must not own a duplication threshold");
  if (doc.ignore !== undefined || doc.ignorePattern !== undefined) {
    errors.push("G5: .jscpd.json must not declare ignore or ignorePattern");
  }
  return { ok: errors.length === 0, errors };
}

/** Matches jscpd 5.4.2's slash-comment scan for forbidden source-level jscpd ignore directives. */
export function detectSourceIgnoreRange(source: string): boolean {
  for (const [comment] of source.matchAll(/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/gu)) {
    if (comment.includes("jscpd:ignore-start") || comment.includes("jscpd:ignore-end")) return true;
  }
  return false;
}

function canonicalRelativePath(snapshot: string, target: string): { ok: true; file: string } | { ok: false } {
  try {
    return { ok: true, file: relative(realpathSync(snapshot), realpathSync(target)) };
  } catch {
    return { ok: false };
  }
}

function validateTotalsSchema(report: Record<string, unknown>): Record<string, number> | undefined {
  if (!knownKeys(report, ["duplicates", "statistics"]) || !Array.isArray(report.duplicates)) return undefined;
  const stats = report.statistics;
  if (!knownKeys(stats, ["detectionDate", "formats", "total"])) return undefined;
  if (typeof stats.detectionDate !== "string" || !Number.isFinite(Date.parse(stats.detectionDate))) return undefined;
  const total = stats.total;
  if (!knownKeys(total, TOTAL_KEYS)) return undefined;
  const formats = stats.formats;
  const validFormat =
    total.sources === 0
      ? knownKeys(formats, [])
      : knownKeys(formats, ["typescript"]) && knownKeys(formats.typescript, TOTAL_KEYS);
  if (!validFormat) return undefined;
  return total as Record<string, number>;
}

function hasInvalidBasicCounters(total: Record<string, number>, duplicateCount: number): boolean {
  return (
    !COUNTER_KEYS.every((key) => nonNegInt(total[key])) ||
    (total.sources > 0 && (total.lines === 0 || total.tokens === 0)) ||
    total.duplicatedLines > total.lines ||
    total.duplicatedTokens > total.tokens ||
    total.clones !== duplicateCount ||
    total.newClones !== 0 ||
    total.newDuplicatedLines !== 0
  );
}

function validateCountersConsistency(
  total: Record<string, number>,
  report: Record<string, unknown>,
): { ok: true } | { ok: false; reason: string } {
  const duplicates = report.duplicates as unknown[];
  const stats = report.statistics as { formats: { typescript?: Record<string, number> } };
  if (hasInvalidBasicCounters(total, duplicates.length)) {
    return { ok: false, reason: "G5: invalid or ambiguous jscpd report counters" };
  }
  if (!Number.isFinite(total.percentage) || !Number.isFinite(total.percentageTokens)) {
    return { ok: false, reason: "G5: inconsistent jscpd format or percentage counters" };
  }
  const measuredLines = total.lines ? (100 * total.duplicatedLines) / total.lines : 0;
  if (total.percentage < measuredLines - PERCENT_TOLERANCE) {
    return { ok: false, reason: `G5: clipped duplication percentage ${total.percentage} < measured ${measuredLines}` };
  }
  const measuredTokens = total.tokens ? (100 * total.duplicatedTokens) / total.tokens : 0;
  const tsFormat = stats.formats.typescript as Record<string, number>;
  const formatMismatch = total.sources > 0 && !TOTAL_KEYS.every((key) => tsFormat[key] === total[key]);
  const pctBad =
    Math.abs(total.percentageTokens - measuredTokens) > PERCENT_TOLERANCE ||
    total.percentage - measuredLines > PERCENT_TOLERANCE;
  if (formatMismatch || pctBad) return { ok: false, reason: "G5: inconsistent jscpd format or percentage counters" };
  return { ok: true };
}

function validateCloneLocation(
  rawLoc: unknown,
  snapshot: string,
  corpusSet: ReadonlySet<string>,
): { ok: true; file: string } | { ok: false; kind: "incomplete-report" | "policy-refusal"; reason: string } {
  if (!knownKeys(rawLoc, ["name", "start", "end", "startLoc", "endLoc"])) {
    return { ok: false, kind: "incomplete-report", reason: "G5: invalid jscpd clone location schema" };
  }
  if (
    typeof rawLoc.name !== "string" ||
    !isAbsolute(rawLoc.name) ||
    !nonNegInt(rawLoc.start) ||
    rawLoc.start < 1 ||
    !nonNegInt(rawLoc.end) ||
    rawLoc.end < rawLoc.start
  ) {
    return { ok: false, kind: "incomplete-report", reason: "G5: invalid jscpd clone file identity" };
  }
  const resolved = canonicalRelativePath(snapshot, rawLoc.name);
  if (!resolved.ok) {
    return { ok: false, kind: "incomplete-report", reason: `G5: unreadable jscpd clone file path: ${rawLoc.name}` };
  }
  const { file } = resolved;
  if (!corpusSet.has(file)) {
    return { ok: false, kind: "policy-refusal", reason: `G5: jscpd clone escaped the full corpus: ${file}` };
  }
  const source = readFileSync(join(snapshot, file));
  const maxLine = source.toString("utf8").split("\n").length;
  for (const pt of [rawLoc.startLoc, rawLoc.endLoc]) {
    if (
      !knownKeys(pt, ["column", "line", "position"]) ||
      !nonNegInt(pt.column) ||
      !nonNegInt(pt.line) ||
      pt.line < 1 ||
      pt.line > maxLine ||
      !nonNegInt(pt.position) ||
      pt.position > source.length
    ) {
      return { ok: false, kind: "incomplete-report", reason: "G5: invalid jscpd clone location bounds" };
    }
  }
  return { ok: true, file };
}

function validateCloneEntry(
  raw: unknown,
  totalTokens: number,
  snapshot: string,
  corpusSet: ReadonlySet<string>,
): { ok: true; clone: JscpdClone } | { ok: false; kind: "incomplete-report" | "policy-refusal"; reason: string } {
  if (
    !knownKeys(raw, ["firstFile", "secondFile", "format", "fragment", "isNew", "kind", "lines", "tokens"]) ||
    raw.format !== "typescript" ||
    raw.kind !== "exact" ||
    raw.isNew !== false ||
    typeof raw.fragment !== "string" ||
    !raw.fragment ||
    !nonNegInt(raw.lines) ||
    raw.lines < 1 ||
    !nonNegInt(raw.tokens) ||
    raw.tokens < 1 ||
    raw.tokens > totalTokens
  ) {
    return { ok: false, kind: "incomplete-report", reason: "G5: unknown jscpd clone schema" };
  }
  const first = validateCloneLocation(raw.firstFile, snapshot, corpusSet);
  if (!first.ok) return first;
  const second = validateCloneLocation(raw.secondFile, snapshot, corpusSet);
  if (!second.ok) return second;
  const clone: JscpdClone = {
    ...(raw as unknown as JscpdClone),
    firstFile: { ...(raw.firstFile as JscpdLocation), name: first.file },
    secondFile: { ...(raw.secondFile as JscpdLocation), name: second.file },
  };
  return { ok: true, clone };
}

function lineCountOf(source: string): number {
  return source === "" ? 0 : source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
}

function classifyCorpusFile(
  file: string,
  options: {
    snapshot: string;
    counted: ReadonlyMap<string, { tokens: number; lines: number }>;
    floors: { minTokens: number; minLines: number };
  },
): { ok: true; below?: BelowFloorFile; tokens: number; lines: number } | { ok: false; reason: string } {
  const source = readFileSync(join(options.snapshot, file), "utf8");
  const lines = lineCountOf(source);
  const measured = options.counted.get(file) ?? (source.trim() === "" ? { tokens: 0, lines: 0 } : undefined);
  if (!measured) return { ok: false, reason: `G5: jscpd control count omitted non-empty file ${file}` };
  if (measured.tokens < options.floors.minTokens || lines < options.floors.minLines) {
    return { ok: true, below: { file, tokens: measured.tokens, lines }, tokens: 0, lines: 0 };
  }
  return { ok: true, tokens: measured.tokens, lines: measured.lines };
}

function verifyBelowFloorFiles(options: {
  snapshot: string;
  corpusFiles: readonly string[];
  total: Record<string, number>;
  counted: ReadonlyMap<string, { tokens: number; lines: number }>;
  floors: { minTokens: number; minLines: number };
}): { ok: true; belowFloor: BelowFloorFile[] } | { ok: false; reason: string } {
  const belowFloor: BelowFloorFile[] = [];
  let scannedTokens = 0;
  let scannedLines = 0;
  for (const file of options.corpusFiles) {
    const item = classifyCorpusFile(file, options);
    if (!item.ok) return item;
    if (item.below) belowFloor.push(item.below);
    scannedTokens += item.tokens;
    scannedLines += item.lines;
  }
  const expectedSources = options.corpusFiles.length - belowFloor.length;
  if (options.total.sources !== expectedSources) {
    return {
      ok: false,
      reason: `G5: incomplete jscpd corpus counters: expected ${expectedSources} sources, actual ${options.total.sources}`,
    };
  }
  if (options.total.tokens !== scannedTokens || options.total.lines !== scannedLines) {
    return { ok: false, reason: "G5: scanned corpus token/line totals disagree with above-floor files" };
  }
  return { ok: true, belowFloor };
}

/** Validates a parsed `jscpd-report.json` against the full approved corpus. */
export function validateJscpdReport(options: {
  report: unknown;
  snapshot: string;
  corpusFiles: readonly string[];
  controlCounts?: ReadonlyMap<string, { tokens: number; lines: number }>;
  floors?: { minTokens: number; minLines: number };
}): JscpdReportValidation {
  const obj = asObject(options.report);
  if (!obj) return { ok: false, kind: "incomplete-report", reason: "G5: jscpd report is not a JSON object" };
  const total = validateTotalsSchema(obj);
  if (!total) return { ok: false, kind: "incomplete-report", reason: "G5: unknown jscpd reporter schema" };
  let belowFloor: BelowFloorFile[] = [];
  if (total.sources !== options.corpusFiles.length) {
    if (!options.controlCounts) {
      return {
        ok: false,
        kind: "incomplete-report",
        reason: `G5: partial/undersized jscpd corpus: expected ${options.corpusFiles.length} sources, got ${total.sources}`,
      };
    }
    const verified = verifyBelowFloorFiles({
      snapshot: options.snapshot,
      corpusFiles: options.corpusFiles,
      total,
      counted: options.controlCounts,
      floors: options.floors ?? { minTokens: 50, minLines: 5 },
    });
    if (!verified.ok) return { ok: false, kind: "incomplete-report", reason: verified.reason };
    belowFloor = verified.belowFloor;
  }
  const consistent = validateCountersConsistency(total, obj);
  if (!consistent.ok) return { ok: false, kind: "incomplete-report", reason: consistent.reason };
  const corpusSet = new Set(options.corpusFiles);
  const clones: JscpdClone[] = [];
  for (const raw of obj.duplicates as unknown[]) {
    const validated = validateCloneEntry(raw, total.tokens, options.snapshot, corpusSet);
    if (!validated.ok) return validated;
    clones.push(validated.clone);
  }
  return { ok: true, clones, total, belowFloor };
}

function parseControlCounts(
  controlPath: string,
  snapshot: string,
  corpusFiles: readonly string[],
):
  | { ok: true; counts: Map<string, { tokens: number; lines: number }> }
  | { ok: false; kind: "incomplete-report"; reason: string } {
  if (!existsSync(controlPath)) {
    return { ok: false, kind: "incomplete-report", reason: "G5: missing jscpd complexity control report" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(controlPath, "utf8"));
  } catch {
    return { ok: false, kind: "incomplete-report", reason: "G5: malformed jscpd complexity control report JSON" };
  }
  const summary = asObject(parsed)?.summary;
  if (
    !knownKeys(summary, ["by", "files", "folders", "totalFiles", "totalFolders"]) ||
    summary.by !== "complexity" ||
    !Array.isArray(summary.files) ||
    summary.files.length !== summary.totalFiles
  ) {
    return { ok: false, kind: "incomplete-report", reason: "G5: unknown jscpd control count schema" };
  }
  const corpusSet = new Set(corpusFiles);
  const counts = new Map<string, { tokens: number; lines: number }>();
  for (const entry of summary.files) {
    if (
      !knownKeys(entry, [
        "bytes",
        "complexity",
        "duplicatedLines",
        "duplicatedTokens",
        "format",
        "lines",
        "path",
        "tokens",
      ]) ||
      entry.format !== "typescript" ||
      typeof entry.path !== "string" ||
      !isAbsolute(entry.path) ||
      !nonNegInt(entry.tokens) ||
      !nonNegInt(entry.lines)
    ) {
      return { ok: false, kind: "incomplete-report", reason: "G5: invalid jscpd control entry schema" };
    }
    const resolved = canonicalRelativePath(snapshot, entry.path);
    if (!resolved.ok) {
      return { ok: false, kind: "incomplete-report", reason: `G5: unreadable jscpd control path: ${entry.path}` };
    }
    const { file } = resolved;
    if (!corpusSet.has(file) || counts.has(file)) {
      return {
        ok: false,
        kind: "incomplete-report",
        reason: `G5: jscpd control count named ${file} outside corpus or twice`,
      };
    }
    counts.set(file, { tokens: entry.tokens, lines: entry.lines });
  }
  return { ok: true, counts };
}

async function runComplexityControl(
  options: FullCorpusDuplicationOptions,
  controlDir: string,
  maxBytes: number,
): Promise<
  | { ok: true; counts: Map<string, { tokens: number; lines: number }> }
  | { ok: false; kind: "incomplete-report"; reason: string }
> {
  const argv = [
    "pnpm",
    "exec",
    "jscpd",
    "--config",
    ".jscpd.json",
    "--complexity",
    "--min-tokens",
    "1",
    "--min-lines",
    "1",
    "--summary-top",
    String(options.corpusFiles.length),
    "--reporters",
    "json",
    "--output",
    controlDir,
    "--absolute",
    "--no-gitignore",
    "--max-size",
    String(maxBytes),
    ...options.corpusFiles.map((file) => `./${file}`),
  ];
  const res = await runTool(options.snapshot, argv, options, DEFAULT_TIMEOUT_MS);
  if (res.error || res.status !== 0) {
    return { ok: false, kind: "incomplete-report", reason: "G5: jscpd complexity control command failed" };
  }
  return parseControlCounts(join(controlDir, "jscpd-complexity.json"), options.snapshot, options.corpusFiles);
}

function preflightJscpdInputs(
  snapshot: string,
  corpusFiles: readonly string[],
  floors: { minTokens: number; minLines: number },
): { ok: true } | { ok: false; kind: "policy-refusal"; reason: string } {
  if (corpusFiles.length === 0) {
    return { ok: false, kind: "policy-refusal", reason: "G5: empty duplication corpus is forbidden" };
  }
  const configPath = join(snapshot, ".jscpd.json");
  if (!existsSync(configPath)) return { ok: false, kind: "policy-refusal", reason: "G5: missing .jscpd.json" };
  let cfgRaw: unknown;
  try {
    cfgRaw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    return { ok: false, kind: "policy-refusal", reason: "G5: malformed .jscpd.json" };
  }
  const cfgCheck = validateJscpdConfig(cfgRaw, floors);
  if (!cfgCheck.ok) return { ok: false, kind: "policy-refusal", reason: cfgCheck.errors.join("; ") };
  for (const file of corpusFiles) {
    if (detectSourceIgnoreRange(readFileSync(join(snapshot, file), "utf8"))) {
      return { ok: false, kind: "policy-refusal", reason: `G5: source-level jscpd ignore range is forbidden: ${file}` };
    }
  }
  return { ok: true };
}

async function verifyJscpdPin(
  options: FullCorpusDuplicationOptions,
): Promise<
  | { ok: true; toolVersion: string }
  | { ok: false; kind: "missing-tool" | "failed-command" | "policy-refusal"; reason: string }
> {
  const res = await runTool(options.snapshot, ["pnpm", "exec", "jscpd", "--version"], options, DEFAULT_TIMEOUT_MS);
  if (res.error?.code === "ENOENT") return { ok: false, kind: "missing-tool", reason: "G5: jscpd is missing" };
  if (res.error || res.status !== 0) return { ok: false, kind: "failed-command", reason: "G5: jscpd --version failed" };
  const versionOut = res.stdout.trim();
  if (versionOut !== `jscpd ${options.expectedVersion}`) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: `G5: jscpd pin mismatch: expected ${options.expectedVersion}, actual ${versionOut}`,
    };
  }
  return { ok: true, toolVersion: options.expectedVersion };
}

function readScanReportJson(
  reportPath: string,
  toolVersion: string,
): { ok: true; report: unknown } | { ok: false; kind: "incomplete-report"; reason: string; toolVersion: string } {
  if (!existsSync(reportPath)) {
    return { ok: false, kind: "incomplete-report", reason: "G5: missing jscpd-report.json", toolVersion };
  }
  try {
    return { ok: true, report: JSON.parse(readFileSync(reportPath, "utf8")) };
  } catch {
    return { ok: false, kind: "incomplete-report", reason: "G5: malformed jscpd-report.json", toolVersion };
  }
}

function checkDuplicationRatchet(
  validated: Extract<JscpdReportValidation, { ok: true }>,
  options: FullCorpusDuplicationOptions,
  toolVersion: string,
): FullCorpusDuplicationOutcome {
  const pct = validated.total.percentage;
  if (options.proposedPct !== undefined && pct !== options.proposedPct) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: `G5: forged proposed jscpdPct ${options.proposedPct} != measured ${pct}`,
      toolVersion,
    };
  }
  const maxPct = options.baselinePct ?? Number.POSITIVE_INFINITY;
  if (pct > maxPct) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: `G5: full-corpus duplication regression ${pct}% > approved ${maxPct}%`,
      toolVersion,
    };
  }
  return {
    ok: true,
    percentage: pct,
    clones: validated.clones,
    belowFloor: validated.belowFloor,
    sources: validated.total.sources + validated.belowFloor.length,
    lines: validated.total.lines,
    tokens: validated.total.tokens,
    toolVersion,
  };
}

function buildScanArgv(outDir: string, maxBytes: number, corpusFiles: readonly string[]): string[] {
  return [
    "pnpm",
    "exec",
    "jscpd",
    "--config",
    ".jscpd.json",
    "--reporters",
    "json",
    "--output",
    outDir,
    "--absolute",
    "--no-gitignore",
    "--max-size",
    String(maxBytes),
    ...corpusFiles.map((file) => `./${file}`),
  ];
}

function checkReportFreshness(
  report: unknown,
  startedMs: number,
  toolVersion: string,
): Extract<FullCorpusDuplicationOutcome, { ok: false }> | undefined {
  const rawDate = asObject(asObject(report)?.statistics)?.detectionDate;
  if (typeof rawDate !== "string") return undefined;
  const detectedMs = Date.parse(rawDate);
  if (Number.isFinite(detectedMs) && detectedMs < startedMs - 1000) {
    return {
      ok: false,
      kind: "stale-report",
      reason: `G5: stale jscpd-report.json detectionDate ${rawDate}`,
      toolVersion,
    };
  }
  return undefined;
}

/** Runs full-corpus jscpd inside `snapshot` and enforces baseline/proposed duplication limits. */
export async function evaluateFullCorpusDuplication(
  options: FullCorpusDuplicationOptions,
): Promise<FullCorpusDuplicationOutcome> {
  const floors = { minTokens: options.minTokens ?? 50, minLines: options.minLines ?? 5 };
  const preflight = preflightJscpdInputs(options.snapshot, options.corpusFiles, floors);
  if (!preflight.ok) return preflight;
  const pin = await verifyJscpdPin(options);
  if (!pin.ok) return pin;
  const { toolVersion } = pin;
  const maxBytes = Math.max(1, ...options.corpusFiles.map((file) => readFileSync(join(options.snapshot, file)).length));
  const outDir = join(options.snapshot, ".superman-ci", "duplication");
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const startedMs = options.now ? options.now().getTime() : Date.now();
  const scanRun = await runTool(
    options.snapshot,
    buildScanArgv(outDir, maxBytes, options.corpusFiles),
    options,
    DEFAULT_TIMEOUT_MS,
  );
  if (scanRun.error || scanRun.status !== 0) {
    return { ok: false, kind: "failed-command", reason: "G5: jscpd scan command failed", toolVersion };
  }
  const loaded = readScanReportJson(join(outDir, "jscpd-report.json"), toolVersion);
  if (!loaded.ok) return loaded;
  const stale = checkReportFreshness(loaded.report, startedMs, toolVersion);
  if (stale) return stale;
  const rawSources = asObject(asObject(asObject(loaded.report)?.statistics)?.total)?.sources;
  let controlCounts: Map<string, { tokens: number; lines: number }> | undefined;
  if (typeof rawSources === "number" && rawSources < options.corpusFiles.length) {
    const control = await runComplexityControl(options, join(outDir, "control"), maxBytes);
    if (!control.ok) return { ok: false, kind: control.kind, reason: control.reason, toolVersion };
    controlCounts = control.counts;
  }
  const validated = validateJscpdReport({
    report: loaded.report,
    snapshot: options.snapshot,
    corpusFiles: options.corpusFiles,
    controlCounts,
    floors,
  });
  if (!validated.ok) return { ok: false, kind: validated.kind, reason: validated.reason, toolVersion };
  return checkDuplicationRatchet(validated, options, toolVersion);
}
