import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CommentCanaryComment, CommentSourceCanary } from "../config.ts";
import type { ScannedComment } from "../core/syntax/jsonc.ts";
import type { ExecHost, ExecResult } from "../exec.ts";
import type { ResultKind } from "../receipt.ts";
import { explainFailure, runTool } from "../runTool.ts";
import { isRepoRelativePath } from "./commentBaselines.ts";

export type CommentSourceFile = { path: string; content: string };

type SourceComment = { path: string; line: number; column: number; text: string };

type CommentSourceFailure = { ok: false; kind: ResultKind; reason: string };

export type CommentSourceRuntime = {
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  declaredEnv?: readonly string[];
  timeoutMs?: number;
  maxBytes?: number;
};

export type ExternalCommentSourceRequest = {
  language: string;
  command: readonly string[];
  canary: CommentSourceCanary;
  files: readonly CommentSourceFile[];
};

type RawSourceComment = { line: number; column: number; text: string };

export type ExternalCommentSourceOutcome =
  { ok: true; files: { path: string; content: string; comments: RawSourceComment[] }[] } | CommentSourceFailure;

export type ParsedCommentSource =
  { ok: true; result: { files: string[]; comments: SourceComment[] } } | CommentSourceFailure;

const SOURCE_VERSION = 1;
const SOURCE_TIMEOUT_MS = 120_000;
const SOURCE_MAX_BYTES = 16777216;
const COMMENT_FIELDS = ["path", "line", "column", "text"];
const RESULT_FIELDS = ["version", "files", "comments"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(reason: string): CommentSourceFailure {
  return { ok: false, kind: "incomplete-report", reason: `G13: comment source output ${reason}` };
}

function parseCommentRecord(raw: unknown, files: ReadonlySet<string>): SourceComment | string {
  if (!isPlainObject(raw)) return "has a comment entry that is not an object";
  const keys = Object.keys(raw);
  if (keys.length !== COMMENT_FIELDS.length || !COMMENT_FIELDS.every((field) => keys.includes(field))) {
    return "has a comment entry that does not carry exactly path, line, column and text";
  }
  const { path, line, column, text } = raw;
  if (typeof path !== "string") return "has a comment with a non-string path";
  if (!files.has(path)) return "has a comment whose path is not a reported file";
  if (typeof line !== "number") return `has a comment at ${path} with a non-numeric line`;
  if (!Number.isSafeInteger(line) || line < 1) return `has a comment at ${path} with an invalid line`;
  if (typeof column !== "number") return `has a comment at ${path} with a non-numeric column`;
  if (!Number.isSafeInteger(column) || column < 1) return `has a comment at ${path} with an invalid column`;
  if (typeof text !== "string") return `has a comment at ${path} with a non-string text`;
  if (text.length === 0) return `has a comment at ${path} with no text`;
  return { path, line, column, text };
}

export function parseCommentSourceOutput(stdout: string): ParsedCommentSource {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return invalid("is not valid JSON");
  }
  if (!isPlainObject(raw)) return invalid("must be a JSON object");
  for (const key of Object.keys(raw)) {
    if (!RESULT_FIELDS.includes(key)) return invalid(`has an unknown field "${key}"`);
  }
  if (raw.version !== SOURCE_VERSION) return invalid(`version must be ${SOURCE_VERSION}`);
  if (!Array.isArray(raw.files) || !Array.isArray(raw.comments)) {
    return invalid("must carry files and comments arrays");
  }
  const files: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw.files) {
    if (typeof entry !== "string" || entry.length === 0)
      return invalid("has a file entry that is not a non-empty string");
    if (seen.has(entry)) return invalid(`reported file ${entry} twice`);
    seen.add(entry);
    files.push(entry);
  }
  const comments: SourceComment[] = [];
  for (const entry of raw.comments) {
    const parsed = parseCommentRecord(entry, seen);
    if (typeof parsed === "string") return invalid(parsed);
    comments.push(parsed);
  }
  return { ok: true, result: { files, comments } };
}

function commentKey(comment: { line: number; column: number; text: string }): string {
  return `${comment.line}:${comment.column}:${comment.text}`;
}

export function canaryMismatch(
  expected: readonly CommentCanaryComment[],
  actual: readonly { line: number; column: number; text: string }[],
): string | undefined {
  const expectedKeys = expected.map(commentKey).sort();
  const actualKeys = actual.map(commentKey).sort();
  const same =
    expectedKeys.length === actualKeys.length && expectedKeys.every((key, index) => key === actualKeys[index]);
  if (same) return undefined;
  return `reported {${actualKeys.join(", ")}} where the known set is {${expectedKeys.join(", ")}}`;
}

function validateCoverage(handed: readonly string[], reported: readonly string[]): string | undefined {
  const reportedSet = new Set(reported);
  for (const path of handed) {
    if (!reportedSet.has(path)) return `gave no result for ${path}`;
  }
  const handedSet = new Set(handed);
  for (const path of reported) {
    if (!handedSet.has(path)) return `reported an unknown file ${path}`;
  }
  return undefined;
}

async function invokeSource(
  command: readonly string[],
  paths: readonly string[],
  cwd: string,
  runtime: CommentSourceRuntime,
): Promise<{ ok: true; stdout: string } | CommentSourceFailure> {
  const { host, env, declaredEnv, timeoutMs, maxBytes } = runtime;
  const run = await runTool(
    cwd,
    [...command, "--", ...paths],
    { host, env, declared: declaredEnv, repositoryCommand: true, timeoutMs, maxBytes },
    SOURCE_TIMEOUT_MS,
    SOURCE_MAX_BYTES,
  );
  return explainFailure(judgeSourceRun(command, run), run);
}

function judgeSourceRun(
  command: readonly string[],
  run: ExecResult,
): { ok: true; stdout: string } | CommentSourceFailure {
  if (run.error?.code === "ENOENT") {
    return { ok: false, kind: "missing-tool", reason: `G13: comment source ${command[0]} is missing from PATH` };
  }
  if (run.error) {
    return {
      ok: false,
      kind: "failed-command",
      reason: `G13: comment source ${command[0]} failed: ${run.error.message}`,
    };
  }
  if (run.status === 127) {
    return {
      ok: false,
      kind: "missing-tool",
      reason: `G13: comment source ${run.stderr.trim() || command[0]} is missing from PATH`,
    };
  }
  if (run.status !== 0) {
    return {
      ok: false,
      kind: "failed-command",
      reason: `G13: comment source ${command[0]} exited ${String(run.status)}: ${run.stderr.trim()}`,
    };
  }
  return { ok: true, stdout: run.stdout };
}

function writeSourceFile(root: string, path: string, content: string): void {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function fileResults(
  comments: readonly SourceComment[],
  handed: readonly CommentSourceFile[],
): { path: string; content: string; comments: RawSourceComment[] }[] {
  const grouped = new Map<string, RawSourceComment[]>();
  for (const comment of comments) {
    const bucket = grouped.get(comment.path);
    const record = { line: comment.line, column: comment.column, text: comment.text };
    if (bucket) bucket.push(record);
    else grouped.set(comment.path, [record]);
  }
  return handed.map((file) => ({ path: file.path, content: file.content, comments: grouped.get(file.path) ?? [] }));
}

function lineStarts(content: string): number[] {
  const starts = [0];
  for (const index of content.split("").keys()) {
    if (content[index] === "\n") starts.push(index + 1);
  }
  return starts;
}

export function markBeforeCode(
  content: string,
  comments: readonly { line: number; column: number; text: string }[],
): ScannedComment[] {
  const starts = lineStarts(content);
  const positioned = comments
    .map((comment) => {
      const lineStart = starts[comment.line - 1] ?? content.length;
      return { comment, offset: Math.min(lineStart + comment.column - 1, content.length) };
    })
    .sort((left, right) => left.offset - right.offset);
  const marked: ScannedComment[] = [];
  let cursor = 0;
  for (const entry of positioned) {
    const gap = content.slice(cursor, entry.offset);
    marked.push({ ...entry.comment, beforeCode: !/\S/u.test(gap) });
    cursor = entry.offset + entry.comment.text.length;
  }
  return marked;
}

export async function runExternalCommentSource(
  request: ExternalCommentSourceRequest,
  runtime: CommentSourceRuntime,
): Promise<ExternalCommentSourceOutcome> {
  if (!isRepoRelativePath(request.canary.path)) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: `G13: ${request.language} canary path is not repository-relative: ${request.canary.path}`,
    };
  }
  const tempRoot = mkdtempSync(join(tmpdir(), "superman-g13-source-"));
  try {
    writeSourceFile(tempRoot, request.canary.path, request.canary.content);
    const canaryRun = await invokeSource(request.command, [request.canary.path], tempRoot, runtime);
    if (!canaryRun.ok) return canaryRun;
    const canaryParsed = parseCommentSourceOutput(canaryRun.stdout);
    if (!canaryParsed.ok) return canaryParsed;
    const canaryCoverage = validateCoverage([request.canary.path], canaryParsed.result.files);
    if (canaryCoverage) {
      return { ok: false, kind: "incomplete-report", reason: `G13: ${request.language} canary ${canaryCoverage}` };
    }
    const mismatch = canaryMismatch(request.canary.comments, canaryParsed.result.comments);
    if (mismatch) {
      return { ok: false, kind: "incomplete-report", reason: `G13: ${request.language} canary ${mismatch}` };
    }

    for (const file of request.files) writeSourceFile(tempRoot, file.path, file.content);
    const handed = request.files.map((file) => file.path);
    const sourceRun = await invokeSource(request.command, handed, tempRoot, runtime);
    if (!sourceRun.ok) return sourceRun;
    const parsed = parseCommentSourceOutput(sourceRun.stdout);
    if (!parsed.ok) return parsed;
    const coverage = validateCoverage(handed, parsed.result.files);
    if (coverage) {
      return { ok: false, kind: "incomplete-report", reason: `G13: ${request.language} source ${coverage}` };
    }
    return { ok: true, files: fileResults(parsed.result.comments, request.files) };
  } finally {
    rmSync(tempRoot, { recursive: true });
  }
}
