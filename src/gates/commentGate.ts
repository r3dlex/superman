import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { CommentSourceCanary, CommentSourceConfig, CommentsGateConfig } from "../config.ts";
import { locateRegularFileInRoot } from "../core/fsSafe.ts";
import { type ScannedComment, scanJsonComments } from "../core/syntax/jsonc.ts";
import { scanYamlComments } from "../core/syntax/yamlScanner.ts";
import type { ExecHost } from "../exec.ts";
import { type GitOptions, type StagedEntry, showBlob, stagedMode } from "../git.ts";
import type { ReceiptResultInput, ResultKind } from "../receipt.ts";
import {
  type CommentBaseline,
  DEFAULT_COMMENT_BASELINE_PATH,
  isRepoRelativePath,
  matchesAnyExclude,
  parseCommentBaseline,
  serializeCommentBaseline,
} from "./commentBaselines.ts";
import { type CommentDirective, filterProseComments } from "./commentDirectives.ts";
import { type CommentLanguageName, commentLanguageForPath, isBuiltinCommentLanguage } from "./commentLanguages.ts";
import {
  type CommentSourceFile,
  type CommentSourceRuntime,
  markBeforeCode,
  runExternalCommentSource,
} from "./commentSources.ts";
import { scanTsJsComments } from "./commentTsScanner.ts";
import { lsTreeEntries } from "./effectiveConfig.ts";

const DESTINATIONS =
  "Move meaning to a name or type, a behavior test, GLOSSARY.md, a why ADR (docs/adr/), or a workaround ADR (.archgate/adrs/WRK-*.md)";
const SYMLINK_GIT_MODE = "120000";
const SOURCES_POINTER = "gates.comments.sources";

type ExternalLanguage = Exclude<CommentLanguageName, "typescript" | "javascript" | "yaml" | "json">;

type CommentFileTarget =
  | { language: "json" }
  | { language: "jsonc" }
  | { language: "typescript"; jsx: boolean }
  | { language: "javascript"; jsx: boolean }
  | { language: "yaml" | ExternalLanguage };

type BuiltinTarget =
  | { language: "yaml" }
  | { language: "json" }
  | { language: "jsonc" }
  | { language: "typescript"; jsx: boolean }
  | { language: "javascript"; jsx: boolean };

type CommentFinding = {
  file: string;
  line?: number;
  column?: number;
  message: string;
};

type RegularFileRead = { kind: "ok"; content: string } | { kind: "missing"; reason: string };

export type PreCommitCommentResult = {
  gate: "G13";
  status: "pass" | "n/a" | "fail";
  kind?: ResultKind;
  reason?: string;
  metrics?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
};

type ResolvedLanguageSource =
  | { kind: "builtin" }
  | { kind: "external"; command: readonly string[]; canary: CommentSourceCanary }
  | { kind: "n/a"; reason: string };

type ResolvedLanguageSources = {
  sources: Map<CommentLanguageName, ResolvedLanguageSource | undefined>;
  entries: Record<string, unknown>[];
  findings: CommentFinding[];
};

type ExternalRun = {
  language: CommentLanguageName;
  command: readonly string[];
  canary: CommentSourceCanary;
  files: CommentSourceFile[];
};

export function isCommentGateEnabled(config: CommentsGateConfig | undefined): config is CommentsGateConfig {
  return config?.enabled === true;
}

export function resolveCommentBaselinePath(config: CommentsGateConfig | undefined): string {
  return config?.baseline ?? DEFAULT_COMMENT_BASELINE_PATH;
}

function commentTargetForFile(filePath: string): CommentFileTarget | undefined {
  const lower = filePath.toLowerCase();
  const language = commentLanguageForPath(filePath);
  if (language === undefined) return undefined;
  if (language === "json") return lower.endsWith(".jsonc") ? { language: "jsonc" } : { language: "json" };
  if (language === "typescript") return { language: "typescript", jsx: lower.endsWith(".tsx") };
  if (language === "javascript") return { language: "javascript", jsx: lower.endsWith(".jsx") };
  return { language };
}

function sourceLanguageForTarget(target: CommentFileTarget): CommentLanguageName {
  return target.language === "jsonc" ? "json" : target.language;
}

function isBuiltinTarget(target: CommentFileTarget): target is BuiltinTarget {
  return isBuiltinCommentLanguage(sourceLanguageForTarget(target));
}

function isRegularGitMode(mode: string | undefined): boolean {
  return mode === "100644" || mode === "100755";
}

function trackedSymlinkFinding(file: string): CommentFinding {
  return {
    file,
    message: `G13: ${file}: tracked symlink is not allowed inside G13 scope`,
  };
}

function isDeclaredNaLanguage(
  sources: Record<string, CommentSourceConfig> | undefined,
  language: CommentLanguageName,
): boolean {
  return resolveLanguageSource(language, sources?.[language]).source?.kind === "n/a";
}

function recordTrackedSymlink(
  acc: ScanAccumulator,
  file: string,
  language: CommentLanguageName,
  sources: Record<string, CommentSourceConfig> | undefined,
): void {
  if (!isDeclaredNaLanguage(sources, language)) {
    acc.findings.push(trackedSymlinkFinding(file));
  }
}

function formatProseCommentFinding(file: string, lineNumber: number): string {
  return `G13: ${file}:${lineNumber}: prose comment (baseline 0). ${DESTINATIONS}`;
}

const UNREADABLE_FILE = {
  missing: "missing file",
  irregular: "non-regular file",
  escaped: "path escapes scan root:",
} as const;

function readScannedFile(canonicalRoot: string, relPath: string): RegularFileRead {
  const located = locateRegularFileInRoot(canonicalRoot, relPath);
  if (located.state === "file") return { kind: "ok", content: readFileSync(located.path, "utf8") };
  return { kind: "missing", reason: `${UNREADABLE_FILE[located.state]} ${relPath}` };
}

function scanSingleFile(
  file: string,
  target: BuiltinTarget,
  content: string,
): { comments: ScannedComment[]; error?: string } {
  try {
    switch (target.language) {
      case "yaml":
        return { comments: scanYamlComments(content) };
      case "json":
      case "jsonc":
        return { comments: scanJsonComments(content) };
      case "typescript":
        return { comments: scanTsJsComments(content, { jsx: target.jsx, typescript: true }) };
      case "javascript":
        return { comments: scanTsJsComments(content, { jsx: target.jsx, typescript: false }) };
    }
  } catch (error) {
    return {
      comments: [],
      error: `G13: ${file}: cannot reconcile ${target.language.toUpperCase()} source: ${(error as Error).message}`,
    };
  }
}

type CommentContext = {
  directives: readonly CommentDirective[];
  baselineCounts: Record<string, number> | undefined;
  findings: CommentFinding[];
};

function applyComments(
  file: string,
  language: string,
  comments: readonly ScannedComment[],
  context: CommentContext,
): { proseCount: number } {
  const proseComments = filterProseComments(comments, language, context.directives);
  const measured = proseComments.length;
  if (context.baselineCounts === undefined) return { proseCount: measured };
  const baseline = context.baselineCounts[file];
  if (baseline === undefined) {
    for (const comment of proseComments) {
      context.findings.push({
        file,
        line: comment.line,
        column: comment.column,
        message: formatProseCommentFinding(file, comment.line),
      });
    }
    return { proseCount: measured };
  }
  if (measured !== baseline) {
    context.findings.push({
      file,
      message: `G13: ${file}: measured ${measured}, baseline ${baseline}. ${DESTINATIONS}`,
    });
  }
  return { proseCount: measured };
}

function readContent(read: RegularFileRead | undefined): string | undefined {
  return read?.kind === "ok" ? read.content : undefined;
}

function missingBaselineResult(baselinePath: string): PreCommitCommentResult {
  return {
    gate: "G13",
    status: "fail",
    kind: "policy-refusal",
    reason: `G13: missing or unreadable comment baseline file: ${baselinePath}`,
    evidence: { baseline: baselinePath },
  };
}

function parseBaselineOrError(
  baselinePath: string,
  rawText: string,
): { ok: true; baseline: CommentBaseline } | { ok: false; reason: string } {
  try {
    return { ok: true, baseline: parseCommentBaseline(rawText) };
  } catch (error) {
    return { ok: false, reason: `G13: malformed comment baseline file ${baselinePath}: ${(error as Error).message}` };
  }
}

function loadBaselineFromText(
  baselinePath: string,
  rawText: string | undefined,
): { ok: true; baseline: CommentBaseline } | { ok: false; result: PreCommitCommentResult } {
  if (rawText === undefined) return { ok: false, result: missingBaselineResult(baselinePath) };
  const parsed = parseBaselineOrError(baselinePath, rawText);
  if (!parsed.ok) {
    return {
      ok: false,
      result: {
        gate: "G13",
        status: "fail",
        kind: "policy-refusal",
        reason: parsed.reason,
        evidence: { baseline: baselinePath },
      },
    };
  }
  return parsed;
}

function buildCommentOutcome(params: {
  baselinePath: string;
  scannedFiles: number;
  excludedFiles: number;
  proseComments: number;
  findings: CommentFinding[];
  emptyPreCommit: boolean;
  sources: Record<string, unknown>[];
  kind?: ResultKind;
}): PreCommitCommentResult {
  const { baselinePath, scannedFiles, excludedFiles, proseComments, findings, emptyPreCommit, sources, kind } = params;
  if (findings.length > 0) {
    return {
      gate: "G13",
      status: "fail",
      kind: kind ?? "policy-refusal",
      reason: findings.map((finding) => finding.message).join("\n"),
      metrics: { scannedFiles, excludedFiles, proseComments, failures: findings.length },
      evidence: { baseline: baselinePath, sources, findings },
    };
  }
  if (emptyPreCommit && scannedFiles === 0) {
    return {
      gate: "G13",
      status: "n/a",
      reason: "no staged comment-scanned files in scope",
      metrics: { scannedFiles: 0, excludedFiles, proseComments: 0 },
      evidence: { baseline: baselinePath, sources },
    };
  }
  return {
    gate: "G13",
    status: "pass",
    metrics: { scannedFiles, excludedFiles, proseComments },
    evidence: { baseline: baselinePath, sources },
  };
}

function invalidBaselinePathResult(baselinePath: string): PreCommitCommentResult {
  return {
    gate: "G13",
    status: "fail",
    kind: "policy-refusal",
    reason: `G13: invalid comment baseline path: ${baselinePath}`,
    evidence: { baseline: baselinePath },
  };
}

function languageFinding(language: CommentLanguageName, detail: string): CommentFinding {
  return {
    file: `superman.config.json#/${SOURCES_POINTER}/${language}`,
    message: `G13: superman.config.json (${SOURCES_POINTER}.${language}): language "${language}" ${detail}`,
  };
}

function resolveLanguageSource(
  language: CommentLanguageName,
  declaration: CommentSourceConfig | undefined,
): { source?: ResolvedLanguageSource; entry: Record<string, unknown>; findings: CommentFinding[] } {
  if (declaration === undefined) {
    return {
      entry: { language, source: "undeclared" },
      findings: [
        languageFinding(
          language,
          `is held by in-scope files but declares no comment source (set ${SOURCES_POINTER}.${language} to a source or n/a with a reason)`,
        ),
      ],
    };
  }
  if ("status" in declaration) {
    if (declaration.reason.trim() === "") {
      return {
        entry: { language, source: "n/a", reason: declaration.reason },
        findings: [languageFinding(language, "is declared n/a with an empty reason")],
      };
    }
    return {
      source: { kind: "n/a", reason: declaration.reason },
      entry: { language, source: "n/a", reason: declaration.reason },
      findings: [],
    };
  }
  if (declaration.kind === "builtin") {
    if (!isBuiltinCommentLanguage(language)) {
      return {
        entry: { language, source: "builtin" },
        findings: [
          languageFinding(language, "declares the builtin source but superman has no built-in scanner for it"),
        ],
      };
    }
    return { source: { kind: "builtin" }, entry: { language, source: "builtin" }, findings: [] };
  }
  if (isBuiltinCommentLanguage(language)) {
    return {
      entry: { language, source: "external", command: declaration.command },
      findings: [
        languageFinding(language, "is read by superman's built-in scanner and cannot declare an external source"),
      ],
    };
  }
  return {
    source: { kind: "external", command: declaration.command, canary: declaration.canary },
    entry: { language, source: "external", command: declaration.command },
    findings: [],
  };
}

function resolveLanguageSources(
  sources: Record<string, CommentSourceConfig> | undefined,
  held: readonly CommentLanguageName[],
): ResolvedLanguageSources {
  const resolved: ResolvedLanguageSources = { sources: new Map(), entries: [], findings: [] };
  for (const language of held) {
    const outcome = resolveLanguageSource(language, sources?.[language]);
    resolved.sources.set(language, outcome.source);
    resolved.entries.push(outcome.entry);
    resolved.findings.push(...outcome.findings);
  }
  return resolved;
}

type ScanAccumulator = {
  scannedFiles: number;
  excludedFiles: number;
  proseComments: number;
  counts: Record<string, number>;
  findings: CommentFinding[];
  hasMeasureError: boolean;
  kind?: ResultKind;
};

function createScanAccumulator(): ScanAccumulator {
  return {
    scannedFiles: 0,
    excludedFiles: 0,
    proseComments: 0,
    counts: Object.create(null),
    findings: [],
    hasMeasureError: false,
  };
}

function recordFileRead(
  acc: ScanAccumulator,
  file: string,
  target: BuiltinTarget,
  outcome: {
    read: RegularFileRead;
    sourceLabel: string;
    directives: readonly CommentDirective[];
    baselineCounts: Record<string, number> | undefined;
  },
): void {
  if (outcome.read.kind === "missing") {
    acc.hasMeasureError = true;
    acc.findings.push({ file, message: `G13: ${file}: cannot read ${outcome.sourceLabel} (${outcome.read.reason})` });
    return;
  }
  acc.scannedFiles++;
  const scanned = scanSingleFile(file, target, outcome.read.content);
  if (scanned.error) {
    acc.findings.push({ file, message: scanned.error });
    return;
  }
  const measured = applyComments(file, target.language, scanned.comments, {
    directives: outcome.directives,
    baselineCounts: outcome.baselineCounts,
    findings: acc.findings,
  }).proseCount;
  acc.proseComments += measured;
  acc.counts[file] = measured;
}

function externalRunFor(
  runs: Map<CommentLanguageName, ExternalRun>,
  language: CommentLanguageName,
  source: Extract<ResolvedLanguageSource, { kind: "external" }>,
): ExternalRun {
  const existing = runs.get(language);
  if (existing) return existing;
  const created: ExternalRun = { language, command: source.command, canary: source.canary, files: [] };
  runs.set(language, created);
  return created;
}

async function runExternalSources(
  acc: ScanAccumulator,
  runs: Iterable<ExternalRun>,
  context: CommentContext,
  runtime: CommentSourceRuntime,
): Promise<void> {
  for (const target of runs) {
    const outcome = await runExternalCommentSource(
      { language: target.language, command: target.command, canary: target.canary, files: target.files },
      runtime,
    );
    if (!outcome.ok) {
      acc.hasMeasureError = true;
      if (acc.kind === undefined) acc.kind = outcome.kind;
      acc.findings.push({ file: `${SOURCES_POINTER}.${target.language}`, message: outcome.reason });
      continue;
    }
    for (const file of outcome.files) {
      acc.scannedFiles++;
      const measured = applyComments(
        file.path,
        target.language,
        markBeforeCode(file.content, file.comments),
        context,
      ).proseCount;
      acc.proseComments += measured;
      acc.counts[file.path] = measured;
    }
  }
}

function runDeclaredSources(
  acc: ScanAccumulator,
  runs: Map<CommentLanguageName, ExternalRun>,
  baseline: CommentBaseline,
  runtime: CommentSourceRuntime,
  baselineCounts: Record<string, number> | undefined,
): Promise<void> {
  return runExternalSources(
    acc,
    runs.values(),
    { directives: baseline.directives, baselineCounts, findings: acc.findings },
    runtime,
  );
}

function appendDanglingBaselineFindings(
  counts: Record<string, number>,
  trackedSet: ReadonlySet<string>,
  findings: CommentFinding[],
): void {
  for (const [file, count] of Object.entries(counts)) {
    if (!trackedSet.has(file)) {
      findings.push({ file, message: `G13: ${file}: baseline ${count} names a file that is no longer tracked` });
    }
  }
}

function writeRecordedBaseline(recordRoot: string, baselinePath: string, text: string): string | undefined {
  const canonicalRoot = realpathSync(recordRoot);
  let cursor = canonicalRoot;
  for (const segment of baselinePath.split("/").slice(0, -1)) {
    cursor = resolve(cursor, segment);
    const parentStat = lstatSync(cursor, { throwIfNoEntry: false });
    if (parentStat && !parentStat.isDirectory()) {
      return `G13: cannot write comment baseline file ${baselinePath}: not a regular file`;
    }
  }
  const destination = resolve(canonicalRoot, baselinePath);
  const stat = lstatSync(destination, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) return `G13: cannot write comment baseline file ${baselinePath}: not a regular file`;
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, text, "utf8");
  return undefined;
}

function collectHeldLanguages(
  trackedModes: ReadonlyMap<string, string>,
  exclude: readonly string[],
  acc: ScanAccumulator,
): CommentLanguageName[] {
  const held = new Set<CommentLanguageName>();
  for (const [file, mode] of trackedModes) {
    if (!isRegularGitMode(mode)) continue;
    const target = commentTargetForFile(file);
    if (!target) continue;
    if (matchesAnyExclude(file, exclude)) {
      acc.excludedFiles++;
      continue;
    }
    held.add(sourceLanguageForTarget(target));
  }
  return [...held].sort();
}

function scanSnapshotEntry(params: {
  file: string;
  mode: string;
  commentsConfig: CommentsGateConfig;
  canonicalRoot: string;
  baseline: CommentBaseline;
  comparisonCounts: Record<string, number> | undefined;
  declared: ResolvedLanguageSources;
  acc: ScanAccumulator;
  runs: Map<CommentLanguageName, ExternalRun>;
}): void {
  const { file, mode, commentsConfig, canonicalRoot, baseline, comparisonCounts, declared, acc, runs } = params;
  const target = commentTargetForFile(file);
  if (!target || matchesAnyExclude(file, baseline.exclude)) return;
  const language = sourceLanguageForTarget(target);
  if (!isRegularGitMode(mode)) {
    if (mode === SYMLINK_GIT_MODE) recordTrackedSymlink(acc, file, language, commentsConfig.sources);
    return;
  }
  const source = declared.sources.get(language);
  if (source?.kind === "n/a") return;
  if (isBuiltinTarget(target)) {
    recordFileRead(acc, file, target, {
      read: readScannedFile(canonicalRoot, file),
      sourceLabel: "tracked file",
      directives: baseline.directives,
      baselineCounts: comparisonCounts,
    });
    return;
  }
  if (source?.kind !== "external") return;
  const read = readScannedFile(canonicalRoot, file);
  if (read.kind === "missing") {
    acc.hasMeasureError = true;
    acc.findings.push({ file, message: `G13: ${file}: cannot read tracked file (${read.reason})` });
    return;
  }
  externalRunFor(runs, language, source).files.push({ path: file, content: read.content });
}

async function scanSnapshot(options: {
  commentsConfig: CommentsGateConfig;
  canonicalRoot: string;
  trackedModes: ReadonlyMap<string, string>;
  baseline: CommentBaseline;
  comparisonCounts: Record<string, number> | undefined;
  runtime: CommentSourceRuntime;
}): Promise<{ acc: ScanAccumulator; declared: ResolvedLanguageSources }> {
  const { commentsConfig, canonicalRoot, trackedModes, baseline, comparisonCounts, runtime } = options;
  const acc = createScanAccumulator();
  const held = collectHeldLanguages(trackedModes, baseline.exclude, acc);
  const declared = resolveLanguageSources(commentsConfig.sources, held);
  if (declared.findings.length > 0) {
    acc.hasMeasureError = true;
    acc.findings.push(...declared.findings);
  }
  const runs = new Map<CommentLanguageName, ExternalRun>();
  for (const [file, mode] of trackedModes) {
    scanSnapshotEntry({
      file,
      mode,
      commentsConfig,
      canonicalRoot,
      baseline,
      comparisonCounts,
      declared,
      acc,
      runs,
    });
  }
  await runDeclaredSources(acc, runs, baseline, runtime, comparisonCounts);
  return { acc, declared };
}

export type CommentRecordOutcome = { code: 0 } | { code: 1 | 2; reason: string };

export async function recordCommentSnapshot(options: {
  commentsConfig: CommentsGateConfig | undefined;
  scanRoot: string;
  recordRoot: string;
  trackedModes: ReadonlyMap<string, string>;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  declaredEnv?: readonly string[];
  timeoutMs?: number;
}): Promise<CommentRecordOutcome> {
  if (!isCommentGateEnabled(options.commentsConfig)) {
    return { code: 2, reason: "G13: prose-comment gate is not declared in superman.config.json" };
  }
  const baselinePath = resolveCommentBaselinePath(options.commentsConfig);
  if (!isRepoRelativePath(baselinePath)) {
    return {
      code: 2,
      reason: `G13: superman.config.json (gates.comments.baseline): invalid comment baseline path: ${baselinePath}`,
    };
  }
  const canonicalRoot = realpathSync(options.scanRoot);
  if (!isRegularGitMode(options.trackedModes.get(baselinePath))) {
    return { code: 1, reason: `G13: missing comment baseline file in HEAD: ${baselinePath}` };
  }
  const baselineRead = readScannedFile(canonicalRoot, baselinePath);
  if (baselineRead.kind === "missing") {
    return { code: 2, reason: `G13: ${baselinePath}: cannot read tracked file (${baselineRead.reason})` };
  }
  const loaded = parseBaselineOrError(baselinePath, baselineRead.content);
  if (!loaded.ok) return { code: 1, reason: loaded.reason };
  const { host, env, declaredEnv, timeoutMs } = options;
  const runtime: CommentSourceRuntime = { host, env, declaredEnv, timeoutMs };
  const { acc } = await scanSnapshot({
    commentsConfig: options.commentsConfig,
    canonicalRoot,
    trackedModes: options.trackedModes,
    baseline: loaded.baseline,
    comparisonCounts: undefined,
    runtime,
  });
  if (acc.findings.length > 0) {
    return {
      code: acc.hasMeasureError ? 2 : 1,
      reason: acc.findings.map((finding) => finding.message).join("\n"),
    };
  }
  const writeError = writeRecordedBaseline(
    options.recordRoot,
    baselinePath,
    serializeCommentBaseline(loaded.baseline, acc.counts),
  );
  if (writeError !== undefined) return { code: 1, reason: writeError };
  return { code: 0 };
}

export async function evaluateCommentSnapshot(options: {
  commentsConfig: CommentsGateConfig | undefined;
  scanRoot: string;
  trackedModes: ReadonlyMap<string, string>;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  declaredEnv?: readonly string[];
  timeoutMs?: number;
}): Promise<ReceiptResultInput> {
  if (!isCommentGateEnabled(options.commentsConfig)) {
    return {
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: "G13: prose-comment gate is not declared in superman.config.json",
    };
  }
  const baselinePath = resolveCommentBaselinePath(options.commentsConfig);
  if (!isRepoRelativePath(baselinePath)) return invalidBaselinePathResult(baselinePath);
  const canonicalRoot = realpathSync(options.scanRoot);
  const trackedSet = new Set(options.trackedModes.keys());
  const baselineRead = isRegularGitMode(options.trackedModes.get(baselinePath))
    ? readScannedFile(canonicalRoot, baselinePath)
    : undefined;
  const loaded = loadBaselineFromText(baselinePath, readContent(baselineRead));
  if (!loaded.ok) return loaded.result;
  const { host, env, declaredEnv, timeoutMs } = options;
  const runtime: CommentSourceRuntime = { host, env, declaredEnv, timeoutMs };
  const { acc, declared } = await scanSnapshot({
    commentsConfig: options.commentsConfig,
    canonicalRoot,
    trackedModes: options.trackedModes,
    baseline: loaded.baseline,
    comparisonCounts: loaded.baseline.counts,
    runtime,
  });
  appendDanglingBaselineFindings(loaded.baseline.counts, trackedSet, acc.findings);
  return buildCommentOutcome({ baselinePath, ...acc, emptyPreCommit: false, sources: declared.entries });
}

export async function evaluateCommentTree(options: {
  commentsConfig: CommentsGateConfig | undefined;
  root: string;
  scanRoot: string;
  sha: string;
  gitTarget: GitOptions;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  declaredEnv?: readonly string[];
  timeoutMs?: number;
}): Promise<ReceiptResultInput> {
  const entries = await lsTreeEntries(options.root, options.sha, options.gitTarget);
  if (!entries) {
    return {
      gate: "G13",
      status: "fail",
      kind: "failed-command",
      reason: `G13: cannot list the tracked files of ${options.sha}`,
    };
  }
  return evaluateCommentSnapshot({
    commentsConfig: options.commentsConfig,
    scanRoot: options.scanRoot,
    trackedModes: new Map(entries.map((entry) => [entry.path, entry.mode])),
    host: options.host,
    env: options.env,
    declaredEnv: options.declaredEnv,
    timeoutMs: options.timeoutMs,
  });
}

async function readStagedBaselineText(
  root: string,
  baselinePath: string,
  gitTarget: GitOptions,
): Promise<string | undefined> {
  const mode = await stagedMode(root, baselinePath, gitTarget);
  if (!isRegularGitMode(mode)) return undefined;
  return showBlob(root, "", baselinePath, gitTarget);
}

async function readStagedRegularBlob(
  root: string,
  filePath: string,
  mode: string | undefined,
  gitTarget: GitOptions,
): Promise<RegularFileRead> {
  if (mode === undefined) return { kind: "missing", reason: `not staged in index: ${filePath}` };
  const blob = await showBlob(root, "", filePath, gitTarget);
  if (blob === undefined) return { kind: "missing", reason: `cannot read staged blob: ${filePath}` };
  return { kind: "ok", content: blob };
}

export async function evaluatePreCommitComments(options: {
  root: string;
  commentsConfig: CommentsGateConfig;
  entries: readonly StagedEntry[];
  gitTarget: GitOptions;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  declaredEnv?: readonly string[];
  timeoutMs?: number;
}): Promise<PreCommitCommentResult> {
  const { root, commentsConfig, entries, gitTarget } = options;
  const baselinePath = resolveCommentBaselinePath(commentsConfig);
  if (!isRepoRelativePath(baselinePath)) return invalidBaselinePathResult(baselinePath);
  const loaded = loadBaselineFromText(baselinePath, await readStagedBaselineText(root, baselinePath, gitTarget));
  if (!loaded.ok) return loaded.result;
  const acc = createScanAccumulator();
  const held = new Set<CommentLanguageName>();
  const stagedModes = new Map<string, string | undefined>();
  for (const entry of entries) {
    if (entry.status === "D") continue;
    const target = commentTargetForFile(entry.path);
    if (!target) continue;
    const mode = await stagedMode(root, entry.path, gitTarget);
    stagedModes.set(entry.path, mode);
    if (matchesAnyExclude(entry.path, loaded.baseline.exclude)) {
      if (isRegularGitMode(mode)) acc.excludedFiles++;
      continue;
    }
    if (mode !== undefined && !isRegularGitMode(mode)) continue;
    held.add(sourceLanguageForTarget(target));
  }
  const declared = resolveLanguageSources(commentsConfig.sources, [...held].sort());
  acc.findings.push(...declared.findings);
  const runs = new Map<CommentLanguageName, ExternalRun>();
  for (const entry of entries) {
    if (entry.status === "D") {
      const recorded = loaded.baseline.counts[entry.path];
      if (recorded !== undefined) {
        acc.findings.push({
          file: entry.path,
          message: `G13: ${entry.path}: baseline ${recorded} names a file that will no longer be tracked`,
        });
      }
      continue;
    }
    const target = commentTargetForFile(entry.path);
    if (!target || matchesAnyExclude(entry.path, loaded.baseline.exclude)) continue;
    const language = sourceLanguageForTarget(target);
    const mode = stagedModes.get(entry.path);
    if (mode !== undefined && !isRegularGitMode(mode)) {
      if (mode === SYMLINK_GIT_MODE) recordTrackedSymlink(acc, entry.path, language, commentsConfig.sources);
      continue;
    }
    const source = declared.sources.get(language);
    if (source?.kind === "n/a") continue;
    const read = await readStagedRegularBlob(root, entry.path, mode, gitTarget);
    if (isBuiltinTarget(target)) {
      recordFileRead(acc, entry.path, target, {
        read,
        sourceLabel: "staged file",
        directives: loaded.baseline.directives,
        baselineCounts: loaded.baseline.counts,
      });
    } else if (source?.kind === "external") {
      if (read.kind === "missing") {
        acc.findings.push({
          file: entry.path,
          message: `G13: ${entry.path}: cannot read staged file (${read.reason})`,
        });
        continue;
      }
      externalRunFor(runs, language, source).files.push({ path: entry.path, content: read.content });
    }
  }
  const { host, env, declaredEnv, timeoutMs } = options;
  const runtime: CommentSourceRuntime = { host, env, declaredEnv, timeoutMs };
  await runDeclaredSources(acc, runs, loaded.baseline, runtime, loaded.baseline.counts);
  return buildCommentOutcome({ baselinePath, ...acc, emptyPreCommit: true, sources: declared.entries });
}
