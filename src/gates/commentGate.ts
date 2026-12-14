import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { CommentsGateConfig } from "../config.ts";
import { type GitOptions, type StagedEntry, showBlob, stagedMode } from "../git.ts";
import type { ReceiptResultInput, ResultKind } from "../receipt.ts";
import {
  type CommentBaseline,
  DEFAULT_COMMENT_BASELINE_PATH,
  isRepoRelativePath,
  matchesAnyExclude,
  parseCommentBaseline,
} from "./commentBaselines.ts";
import { type CommentDirective, filterProseComments } from "./commentDirectives.ts";
import { type ScannedComment, scanJsonComments, scanYamlComments } from "./commentScanner.ts";
import { scanTsJsComments } from "./commentTsScanner.ts";
import { lsTreeEntries } from "./effectiveConfig.ts";

const DESTINATIONS =
  "Move meaning to a name or type, a behavior test, GLOSSARY.md, a why ADR (docs/adr/), or a workaround ADR (.archgate/adrs/WRK-*.md)";
const REGULAR_GIT_MODES = new Set(["100644", "100755"]);

type CommentFileTarget =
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

type FileReadOutcome = { kind: "ok"; content: string } | { kind: "skip" } | { kind: "missing"; reason: string };

export type PreCommitCommentResult = {
  gate: "G13";
  status: "pass" | "n/a" | "fail";
  kind?: ResultKind;
  reason?: string;
  metrics?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
};

export function isCommentGateEnabled(config: CommentsGateConfig | undefined): config is CommentsGateConfig {
  return config?.enabled === true;
}

export function resolveCommentBaselinePath(config: CommentsGateConfig | undefined): string {
  return config?.baseline ?? DEFAULT_COMMENT_BASELINE_PATH;
}

function commentTargetForFile(filePath: string): CommentFileTarget | undefined {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return { language: "yaml" };
  if (lower.endsWith(".jsonc")) return { language: "jsonc" };
  if (lower.endsWith(".json")) return { language: "json" };
  if (lower.endsWith(".tsx")) return { language: "typescript", jsx: true };
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) {
    return { language: "typescript", jsx: false };
  }
  if (lower.endsWith(".jsx")) return { language: "javascript", jsx: true };
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return { language: "javascript", jsx: false };
  }
  return undefined;
}

function isRegularTrackedFile(filePath: string, trackedModes: ReadonlyMap<string, string>): boolean {
  return REGULAR_GIT_MODES.has(trackedModes.get(filePath) ?? "");
}

function formatProseCommentFinding(file: string, lineNumber: number): string {
  return `G13: ${file}:${lineNumber}: prose comment (baseline 0). ${DESTINATIONS}`;
}

function readRegularFileInRoot(canonicalRoot: string, relPath: string): FileReadOutcome {
  const candidate = resolve(canonicalRoot, relPath);
  const stat = lstatSync(candidate, { throwIfNoEntry: false });
  if (!stat) return { kind: "missing", reason: `missing file ${relPath}` };
  if (!stat.isFile()) return { kind: "missing", reason: `non-regular file ${relPath}` };
  const resolved = realpathSync(candidate);
  if (!resolved.startsWith(`${canonicalRoot}${sep}`)) {
    return { kind: "missing", reason: `path escapes scan root: ${relPath}` };
  }
  return { kind: "ok", content: readFileSync(resolved, "utf8") };
}

function scanSingleFile(
  file: string,
  target: CommentFileTarget,
  content: string,
): {
  comments: ScannedComment[];
  error?: string;
} {
  try {
    let comments: ScannedComment[];
    if (target.language === "yaml") {
      comments = scanYamlComments(content);
    } else if (target.language === "json" || target.language === "jsonc") {
      comments = scanJsonComments(content);
    } else {
      comments = scanTsJsComments(content, { jsx: target.jsx, typescript: target.language === "typescript" });
    }
    return { comments };
  } catch (error) {
    return {
      comments: [],
      error: `G13: ${file}: cannot reconcile ${target.language.toUpperCase()} source: ${(error as Error).message}`,
    };
  }
}

function appendFileFindings(
  file: string,
  target: CommentFileTarget,
  content: string,
  context: {
    directives: readonly CommentDirective[];
    baselineCounts: Record<string, number>;
    findings: CommentFinding[];
  },
): { proseCount: number } {
  const scanned = scanSingleFile(file, target, content);
  if (scanned.error) {
    context.findings.push({ file, message: scanned.error });
    return { proseCount: 0 };
  }
  const proseComments = filterProseComments(scanned.comments, target.language, context.directives);
  const measured = proseComments.length;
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

function readContent(read: FileReadOutcome | undefined): string | undefined {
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

function loadBaselineFromText(
  baselinePath: string,
  rawText: string | undefined,
): { ok: true; baseline: CommentBaseline } | { ok: false; result: PreCommitCommentResult } {
  if (rawText === undefined) return { ok: false, result: missingBaselineResult(baselinePath) };
  try {
    return { ok: true, baseline: parseCommentBaseline(rawText) };
  } catch (error) {
    return {
      ok: false,
      result: {
        gate: "G13",
        status: "fail",
        kind: "policy-refusal",
        reason: `G13: malformed comment baseline file ${baselinePath}: ${(error as Error).message}`,
        evidence: { baseline: baselinePath },
      },
    };
  }
}

function buildCommentOutcome(params: {
  baselinePath: string;
  scannedFiles: number;
  excludedFiles: number;
  proseComments: number;
  findings: CommentFinding[];
  emptyPreCommit: boolean;
}): PreCommitCommentResult {
  const { baselinePath, scannedFiles, excludedFiles, proseComments, findings, emptyPreCommit } = params;
  if (findings.length > 0) {
    return {
      gate: "G13",
      status: "fail",
      kind: "policy-refusal",
      reason: findings.map((finding) => finding.message).join("\n"),
      metrics: { scannedFiles, excludedFiles, proseComments, failures: findings.length },
      evidence: { baseline: baselinePath, findings },
    };
  }
  if (emptyPreCommit && scannedFiles === 0) {
    return {
      gate: "G13",
      status: "n/a",
      reason: "no staged comment-scanned files in scope",
      metrics: { scannedFiles: 0, excludedFiles, proseComments: 0 },
      evidence: { baseline: baselinePath },
    };
  }
  return {
    gate: "G13",
    status: "pass",
    metrics: { scannedFiles, excludedFiles, proseComments },
    evidence: { baseline: baselinePath },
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

type ScanAccumulator = {
  scannedFiles: number;
  excludedFiles: number;
  proseComments: number;
  findings: CommentFinding[];
};

function createScanAccumulator(): ScanAccumulator {
  return { scannedFiles: 0, excludedFiles: 0, proseComments: 0, findings: [] };
}

function recordFileRead(
  acc: ScanAccumulator,
  file: string,
  target: CommentFileTarget,
  outcome: {
    read: FileReadOutcome;
    sourceLabel: string;
    directives: readonly CommentDirective[];
    baselineCounts: Record<string, number>;
  },
): void {
  if (outcome.read.kind === "skip") return;
  if (outcome.read.kind === "missing") {
    acc.findings.push({ file, message: `G13: ${file}: cannot read ${outcome.sourceLabel} (${outcome.read.reason})` });
    return;
  }
  acc.scannedFiles++;
  acc.proseComments += appendFileFindings(file, target, outcome.read.content, {
    directives: outcome.directives,
    baselineCounts: outcome.baselineCounts,
    findings: acc.findings,
  }).proseCount;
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

export function evaluateCommentSnapshot(options: {
  commentsConfig: CommentsGateConfig | undefined;
  scanRoot: string;
  trackedModes: ReadonlyMap<string, string>;
}): ReceiptResultInput {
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
  const baselineRead = isRegularTrackedFile(baselinePath, options.trackedModes)
    ? readRegularFileInRoot(canonicalRoot, baselinePath)
    : undefined;
  const loaded = loadBaselineFromText(baselinePath, readContent(baselineRead));
  if (!loaded.ok) return loaded.result;
  const acc = createScanAccumulator();
  for (const file of options.trackedModes.keys()) {
    if (!isRegularTrackedFile(file, options.trackedModes)) continue;
    const target = commentTargetForFile(file);
    if (!target) continue;
    if (matchesAnyExclude(file, loaded.baseline.exclude)) {
      acc.excludedFiles++;
      continue;
    }
    recordFileRead(acc, file, target, {
      read: readRegularFileInRoot(canonicalRoot, file),
      sourceLabel: "tracked file",
      directives: loaded.baseline.directives,
      baselineCounts: loaded.baseline.counts,
    });
  }
  appendDanglingBaselineFindings(loaded.baseline.counts, trackedSet, acc.findings);
  return buildCommentOutcome({ baselinePath, ...acc, emptyPreCommit: false });
}

export async function evaluateCommentTree(options: {
  commentsConfig: CommentsGateConfig | undefined;
  root: string;
  scanRoot: string;
  sha: string;
  gitTarget: GitOptions;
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
  });
}

async function readStagedRegularBlob(root: string, filePath: string, gitTarget: GitOptions): Promise<FileReadOutcome> {
  const mode = await stagedMode(root, filePath, gitTarget);
  if (mode === undefined) return { kind: "missing", reason: `not staged in index: ${filePath}` };
  if (!REGULAR_GIT_MODES.has(mode)) return { kind: "skip" };
  const blob = await showBlob(root, "", filePath, gitTarget);
  if (blob === undefined) return { kind: "missing", reason: `cannot read staged blob: ${filePath}` };
  return { kind: "ok", content: blob };
}

export async function evaluatePreCommitComments(options: {
  root: string;
  commentsConfig: CommentsGateConfig;
  entries: readonly StagedEntry[];
  gitTarget: GitOptions;
}): Promise<PreCommitCommentResult> {
  const { root, commentsConfig, entries, gitTarget } = options;
  const baselinePath = resolveCommentBaselinePath(commentsConfig);
  if (!isRepoRelativePath(baselinePath)) return invalidBaselinePathResult(baselinePath);
  const baselineRead = await readStagedRegularBlob(root, baselinePath, gitTarget);
  const loaded = loadBaselineFromText(baselinePath, readContent(baselineRead));
  if (!loaded.ok) return loaded.result;
  const acc = createScanAccumulator();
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
    if (!target) continue;
    if (matchesAnyExclude(entry.path, loaded.baseline.exclude)) {
      acc.excludedFiles++;
      continue;
    }
    recordFileRead(acc, entry.path, target, {
      read: await readStagedRegularBlob(root, entry.path, gitTarget),
      sourceLabel: "staged file",
      directives: loaded.baseline.directives,
      baselineCounts: loaded.baseline.counts,
    });
  }
  return buildCommentOutcome({ baselinePath, ...acc, emptyPreCommit: true });
}
