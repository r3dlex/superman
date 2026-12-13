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
import { type ScannedComment, scanJsonComments, scanYamlComments } from "./commentScanner.ts";
import { lsTreeEntries } from "./effectiveConfig.ts";

const DESTINATIONS =
  "Move meaning to a name or type, a behavior test, GLOSSARY.md, a why ADR (docs/adr/), or a workaround ADR (.archgate/adrs/WRK-*.md)";
const YAML_FILE_RE = /\.ya?ml$/iu;
const JSON_FILE_RE = /\.jsonc?$/iu;
const REGULAR_GIT_MODES = new Set(["100644", "100755"]);

type CommentFileLanguage = "yaml" | "json";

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

function commentLanguageForFile(filePath: string): CommentFileLanguage | undefined {
  if (YAML_FILE_RE.test(filePath)) return "yaml";
  if (JSON_FILE_RE.test(filePath)) return "json";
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
  language: CommentFileLanguage,
  content: string,
): {
  comments: ScannedComment[];
  error?: string;
} {
  try {
    const comments = language === "yaml" ? scanYamlComments(content) : scanJsonComments(content);
    return { comments };
  } catch (error) {
    return {
      comments: [],
      error: `G13: ${file}: cannot reconcile ${language.toUpperCase()} source: ${(error as Error).message}`,
    };
  }
}

function appendFileFindings(
  file: string,
  language: CommentFileLanguage,
  content: string,
  findings: CommentFinding[],
): { proseCount: number } {
  const scanned = scanSingleFile(file, language, content);
  if (scanned.error) {
    findings.push({ file, message: scanned.error });
    return { proseCount: 0 };
  }
  for (const comment of scanned.comments) {
    findings.push({
      file,
      line: comment.line,
      column: comment.column,
      message: formatProseCommentFinding(file, comment.line),
    });
  }
  return { proseCount: scanned.comments.length };
}

function readContent(read: FileReadOutcome | undefined): string | undefined {
  return read?.kind === "ok" ? read.content : undefined;
}

function loadBaselineFromText(
  baselinePath: string,
  rawText: string | undefined,
): { ok: true; baseline: CommentBaseline } | { ok: false; result: PreCommitCommentResult } {
  if (rawText === undefined) {
    return {
      ok: false,
      result: {
        gate: "G13",
        status: "fail",
        kind: "policy-refusal",
        reason: `G13: missing or unreadable comment baseline file: ${baselinePath}`,
        evidence: { baseline: baselinePath },
      },
    };
  }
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
      reason: "no staged YAML/JSON files in scope",
      metrics: { scannedFiles: 0, excludedFiles, proseComments: 0 },
      evidence: { baseline: baselinePath },
    };
  }
  return {
    gate: "G13",
    status: "pass",
    metrics: { scannedFiles, excludedFiles, proseComments: 0 },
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
  language: CommentFileLanguage,
  outcome: { read: FileReadOutcome; sourceLabel: string },
): void {
  if (outcome.read.kind === "skip") return;
  if (outcome.read.kind === "missing") {
    acc.findings.push({ file, message: `G13: ${file}: cannot read ${outcome.sourceLabel} (${outcome.read.reason})` });
    return;
  }
  acc.scannedFiles++;
  acc.proseComments += appendFileFindings(file, language, outcome.read.content, acc.findings).proseCount;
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
  const baselineRead = isRegularTrackedFile(baselinePath, options.trackedModes)
    ? readRegularFileInRoot(canonicalRoot, baselinePath)
    : undefined;
  const loaded = loadBaselineFromText(baselinePath, readContent(baselineRead));
  if (!loaded.ok) return loaded.result;
  const acc = createScanAccumulator();
  for (const file of options.trackedModes.keys()) {
    if (!isRegularTrackedFile(file, options.trackedModes)) continue;
    const language = commentLanguageForFile(file);
    if (!language) continue;
    if (matchesAnyExclude(file, loaded.baseline.exclude)) {
      acc.excludedFiles++;
      continue;
    }
    recordFileRead(acc, file, language, {
      read: readRegularFileInRoot(canonicalRoot, file),
      sourceLabel: "tracked file",
    });
  }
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
    if (entry.status === "D") continue;
    const language = commentLanguageForFile(entry.path);
    if (!language) continue;
    if (matchesAnyExclude(entry.path, loaded.baseline.exclude)) {
      acc.excludedFiles++;
      continue;
    }
    recordFileRead(acc, entry.path, language, {
      read: await readStagedRegularBlob(root, entry.path, gitTarget),
      sourceLabel: "staged file",
    });
  }
  return buildCommentOutcome({ baselinePath, ...acc, emptyPreCommit: true });
}
