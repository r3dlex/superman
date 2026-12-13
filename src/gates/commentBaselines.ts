export const DEFAULT_COMMENT_BASELINE_PATH = ".superman/comment-baselines.json";

type CommentDirective = {
  language: string;
  pattern: string;
  regex: RegExp;
  position: "top" | "any";
  allowTrailingText: boolean;
  reason: string;
};

export type CommentBaseline = {
  version: 1;
  decision?: string;
  exclude: string[];
  directives: CommentDirective[];
  counts: Record<string, number>;
};

const ALLOWED_TOP_KEYS = new Set(["version", "decision", "exclude", "directives", "counts"]);
const ALLOWED_DIRECTIVE_KEYS = new Set(["language", "pattern", "position", "allowTrailingText", "reason"]);
const LANGUAGE_ID_RE = /^[a-z][a-z0-9-]*$/u;
const UNSUPPORTED_GLOB_CHARS_RE = /[{}[\]!()|]/u;
const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u;
const HEX4_RE = /^[0-9a-fA-F]{4}$/u;

const FORBIDDEN_SUPPRESSION_KEYWORDS_RE =
  /(?:biome[-_]ignore|ts-(?:expect-error|ignore|nocheck)|eslint-disable|deno-(?:coverage|lint|fmt)-ignore|prettier-ignore|stryker\b[^,\r\n]*\b(?:disable|restore)|(?:c8|v8|istanbul)\s+ignore|node:coverage|trivy:ignore|archgate-ignore|credo:disable|sobelow_skip|coveralls-ignore|\bnoqa\b|flake8:\s*noqa|ruff:\s*(?:noqa|ignore|disable)|type:\s*ignore|pyright:\s*ignore|pylint:\s*disable|pragma:\s*no\s+cover|no\s+mutate|\bnosec\b|fmt:\s*(?:off|skip)|isort:\s*skip|resharper\s+disable|csharpier-ignore|\bnosonar\b|hlint\s+ignore|ormolu_disable|fourmolu_disable)/iu;

const SUPPRESSION_PROBES: readonly string[] = [
  "// biome-ignore lint/suspicious/noDebugger: reason",
  "// biome_ignore lint/suspicious/noDebugger: reason",
  "// biome-ignore-all lint: reason",
  "// biome-ignore-start lint: reason",
  "// biome-ignore-end lint: reason",
  "/* biome-ignore lint: reason */",
  "/* biome_ignore lint: reason */",
  "/* biome-ignore-all lint: reason */",
  "/* biome-ignore-start lint: reason */",
  "/* biome-ignore-end lint: reason */",
  "/** biome-ignore lint: reason */",
  "/// biome-ignore lint: reason",
  "// @ts-expect-error reason",
  "// @ts-expect-error",
  "// @ts-ignore reason",
  "// @ts-ignore",
  "// @ts-nocheck",
  "// ts-expect-error",
  "// ts-ignore",
  "// ts-nocheck",
  "/* @ts-expect-error */",
  "/* @ts-ignore */",
  "/* @ts-nocheck */",
  "/// @ts-ignore",
  "// eslint-disable-next-line no-console",
  "// eslint-disable-line no-console",
  "// eslint-disable",
  "/* eslint-disable */",
  ["//", "deno-coverage-ignore"].join(" "),
  ["//", "deno-coverage-ignore-file"].join(" "),
  ["//", "deno-coverage-ignore-start"].join(" "),
  ["//", "deno-coverage-ignore-stop"].join(" "),
  ["/*", "deno-coverage-ignore", "*/"].join(" "),
  "// deno-lint-ignore no-explicit-any",
  "// deno-lint-ignore-file",
  "/* deno-lint-ignore no-explicit-any */",
  "// deno-fmt-ignore",
  "// deno-fmt-ignore-file",
  "/* deno-fmt-ignore */",
  "// prettier-ignore",
  "/* prettier-ignore */",
  "# prettier-ignore",
  "// Stryker disable all: reason",
  "// stryker disable next-line all",
  "// Stryker restore all",
  "/* Stryker disable all: reason */",
  "/* stryker restore all */",
  ["/*", "c8", "ignore", "next", "*/"].join(" "),
  ["/*", "c8", "ignore", "start", "*/"].join(" "),
  ["/*", "c8", "ignore", "stop", "*/"].join(" "),
  ["/*", "v8", "ignore", "next", "*/"].join(" "),
  ["/*", "v8", "ignore", "start", "*/"].join(" "),
  ["/*", "v8", "ignore", "stop", "*/"].join(" "),
  ["/*", "istanbul", "ignore", "next", "*/"].join(" "),
  ["/*", "istanbul", "ignore", "stop", "*/"].join(" "),
  ["/*", "node:coverage", "disable", "*/"].join(" "),
  ["/*", "node:coverage", "ignore", "next", "*/"].join(" "),
  ["//", "node:coverage", "disable"].join(" "),
  ["//", "node:coverage", "ignore", "next"].join(" "),
  "# trivy:ignore:AVD-KSV-0014",
  "#trivy:ignore:AVD-KSV-0014",
  "# allow exception trivy:ignore:AVD-KSV-0014",
  "// trivy:ignore:AVD-AWS-0086",
  "/* trivy:ignore:AVD-AWS-0086 */",
  "// archgate-ignore SUP-001/no-runtime-deps reason",
  "// archgate-ignore-file SUP-001/no-runtime-deps reason",
  "# archgate-ignore SUP-001/no-runtime-deps reason",
  "# archgate-ignore-file SUP-001/no-runtime-deps reason",
  "# credo:disable-for-next-line",
  "# credo:disable-for-this-file",
  "# sobelow_skip",
  '# sobelow_skip ["SQL"]',
  "# coveralls-ignore-start",
  "# coveralls-ignore-stop",
  "# noqa",
  "# noqa: F401",
  "# flake8: noqa",
  "# ruff: noqa",
  "# ruff: ignore",
  "# ruff: disable",
  "# type: ignore",
  "# type: ignore[assignment]",
  "# pyright: ignore",
  "# pyright: ignore[reportGeneralTypeIssues]",
  "# pylint: disable=unused-import",
  "# pragma: no cover",
  "# pragma: no mutate",
  "# nosec",
  "# nosec B101",
  "# fmt: off",
  "# fmt: skip",
  "# isort: skip",
  "// ReSharper disable All",
  "// ReSharper disable once UnusedVariable",
  "// csharpier-ignore",
  "// NOSONAR",
  "/* NOSONAR */",
  '{- HLINT ignore "Use camelCase" -}',
  '{-# HLINT ignore "Use camelCase" #-}',
  "{- ORMOLU_DISABLE -}",
  "{- FOURMOLU_DISABLE -}",
];

type JsonCursor = { text: string; index: number };

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function skipJsonWs(cursor: JsonCursor): void {
  while (cursor.index < cursor.text.length) {
    const c = cursor.text[cursor.index];
    if (c !== " " && c !== "\t" && c !== "\r" && c !== "\n") return;
    cursor.index++;
  }
}

function readJsonEscape(cursor: JsonCursor): string {
  if (cursor.index >= cursor.text.length) throw new Error("Unterminated escape in JSON string");
  const esc = cursor.text[cursor.index++];
  if (esc === "u") {
    const hex = cursor.text.slice(cursor.index, cursor.index + 4);
    if (!HEX4_RE.test(hex)) throw new Error("Invalid unicode escape in JSON string");
    cursor.index += 4;
    return String.fromCharCode(Number.parseInt(hex, 16));
  }
  const decoded = SIMPLE_ESCAPES[esc];
  if (decoded === undefined) throw new Error(`Invalid escape \\${esc} in JSON string`);
  return decoded;
}

function readJsonString(cursor: JsonCursor): string {
  cursor.index++;
  let out = "";
  while (cursor.index < cursor.text.length) {
    const c = cursor.text[cursor.index++];
    if (c === '"') return out;
    if (c === "\\") out += readJsonEscape(cursor);
    else if (c.charCodeAt(0) < 0x20) throw new Error("Unescaped control character in JSON string");
    else out += c;
  }
  throw new Error("Unterminated JSON string");
}

function readJsonNumber(cursor: JsonCursor): number {
  const match = JSON_NUMBER_RE.exec(cursor.text.slice(cursor.index));
  if (!match) throw new Error(`Invalid JSON token at offset ${cursor.index}`);
  cursor.index += match[0].length;
  return Number(match[0]);
}

function readJsonArray(cursor: JsonCursor): unknown[] {
  cursor.index++;
  skipJsonWs(cursor);
  const items: unknown[] = [];
  if (cursor.text[cursor.index] === "]") {
    cursor.index++;
    return items;
  }
  while (true) {
    items.push(readJsonValue(cursor));
    skipJsonWs(cursor);
    const sep = cursor.text[cursor.index];
    if (sep === ",") {
      cursor.index++;
      skipJsonWs(cursor);
      continue;
    }
    if (sep === "]") {
      cursor.index++;
      return items;
    }
    throw new Error(`Expected ',' or ']' in JSON array at offset ${cursor.index}`);
  }
}

function readJsonObject(cursor: JsonCursor): Record<string, unknown> {
  cursor.index++;
  skipJsonWs(cursor);
  const obj: Record<string, unknown> = Object.create(null);
  const seen = new Set<string>();
  if (cursor.text[cursor.index] === "}") {
    cursor.index++;
    return obj;
  }
  while (true) {
    if (cursor.text[cursor.index] !== '"') throw new Error(`Expected JSON object key at offset ${cursor.index}`);
    const key = readJsonString(cursor);
    if (seen.has(key)) throw new Error(`Duplicate JSON key "${key}"`);
    seen.add(key);
    skipJsonWs(cursor);
    if (cursor.text[cursor.index] !== ":") throw new Error(`Expected ':' after key "${key}"`);
    cursor.index++;
    obj[key] = readJsonValue(cursor);
    skipJsonWs(cursor);
    const sep = cursor.text[cursor.index];
    if (sep === ",") {
      cursor.index++;
      skipJsonWs(cursor);
      continue;
    }
    if (sep === "}") {
      cursor.index++;
      return obj;
    }
    throw new Error(`Expected ',' or '}' in JSON object at offset ${cursor.index}`);
  }
}

function readJsonValue(cursor: JsonCursor): unknown {
  skipJsonWs(cursor);
  if (cursor.index >= cursor.text.length) throw new Error("Unexpected end of JSON input");
  const c = cursor.text[cursor.index];
  if (c === "{") return readJsonObject(cursor);
  if (c === "[") return readJsonArray(cursor);
  if (c === '"') return readJsonString(cursor);
  if (cursor.text.startsWith("true", cursor.index)) {
    cursor.index += 4;
    return true;
  }
  if (cursor.text.startsWith("false", cursor.index)) {
    cursor.index += 5;
    return false;
  }
  if (cursor.text.startsWith("null", cursor.index)) {
    cursor.index += 4;
    return null;
  }
  return readJsonNumber(cursor);
}

function parseStrictJson(text: string): unknown {
  const cursor: JsonCursor = { text, index: 0 };
  const result = readJsonValue(cursor);
  skipJsonWs(cursor);
  if (cursor.index !== cursor.text.length) {
    throw new Error(`Unexpected trailing JSON content at offset ${cursor.index}`);
  }
  return result;
}

export function isRepoRelativePath(value: string): boolean {
  if (value.length === 0 || value.startsWith("/") || value.endsWith("/") || value.includes("\\")) return false;
  return !value.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
}

function isValidExcludePattern(value: string): boolean {
  if (!isRepoRelativePath(value)) return false;
  if (UNSUPPORTED_GLOB_CHARS_RE.test(value)) return false;
  return value.split("/").every((segment) => !segment.includes("**") || segment === "**");
}

function matchGlobSegment(segment: string, pattern: string): boolean {
  let si = 0;
  let pi = 0;
  let starPi = -1;
  let starSi = 0;
  while (si < segment.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === segment[si])) {
      si++;
      pi++;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starPi = pi++;
      starSi = si;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      si = ++starSi;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

function stepDoubleStarDp(dp: readonly boolean[], requireOne: boolean): boolean[] {
  const next = new Array<boolean>(dp.length).fill(false);
  let seen = false;
  for (let fi = 0; fi < dp.length; fi++) {
    if (!requireOne && dp[fi]) seen = true;
    next[fi] = seen;
    if (requireOne && dp[fi]) seen = true;
  }
  return next;
}

function stepSegmentDp(dp: readonly boolean[], pathParts: readonly string[], part: string): boolean[] {
  const next = new Array<boolean>(dp.length).fill(false);
  for (let fi = 0; fi < pathParts.length; fi++) {
    if (dp[fi] && matchGlobSegment(pathParts[fi], part)) next[fi + 1] = true;
  }
  return next;
}

export function matchesExcludePattern(filePath: string, pattern: string): boolean {
  const pathParts = filePath.split("/");
  const patParts = pattern.split("/");
  let dp = new Array<boolean>(pathParts.length + 1).fill(false);
  dp[0] = true;
  for (let pi = 0; pi < patParts.length; pi++) {
    const part = patParts[pi];
    dp = part === "**" ? stepDoubleStarDp(dp, pi === patParts.length - 1) : stepSegmentDp(dp, pathParts, part);
  }
  return dp[pathParts.length];
}

export function matchesAnyExclude(filePath: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesExcludePattern(filePath, pattern));
}

function matchesDirectivePattern(regex: RegExp, rawComment: string, allowTrailingText: boolean): boolean {
  const match = regex.exec(rawComment);
  if (match?.index !== 0) return false;
  if (allowTrailingText) return true;
  return rawComment.slice(match[0].length).trim() === "";
}

function normalizePatternForSuppressionCheck(pattern: string): string {
  return pattern
    .replace(/\\s[*+?]?/gu, " ")
    .replace(/\[[^\]]*\\s[^\]]*\][*+?]?/gu, " ")
    .replace(/\\([:/_.\- ])/gu, "$1")
    .replace(/\[([^^\\\]])\]/gu, "$1");
}

function validateDirectiveFields(
  entry: Record<string, unknown>,
  index: number,
): {
  language: string;
  pattern: string;
  regex: RegExp;
  position: "top" | "any";
  allowTrailingText: boolean;
  reason: string;
} {
  for (const key of Object.keys(entry)) {
    if (!ALLOWED_DIRECTIVE_KEYS.has(key)) throw new Error(`Baseline directive[${index}] has unknown field "${key}"`);
  }
  const { language, pattern, position, allowTrailingText, reason } = entry;
  if (typeof language !== "string" || !LANGUAGE_ID_RE.test(language)) {
    throw new Error(`Baseline directive[${index}] has invalid language`);
  }
  if (typeof pattern !== "string" || pattern.length === 0) {
    throw new Error(`Baseline directive[${index}] has invalid pattern`);
  }
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, "u");
  } catch {
    throw new Error(`Baseline directive[${index}] has malformed regex pattern`);
  }
  if (position !== "top" && position !== "any") {
    throw new Error(`Baseline directive[${index}] position must be "top" or "any"`);
  }
  if (typeof allowTrailingText !== "boolean") {
    throw new Error(`Baseline directive[${index}] allowTrailingText must be boolean`);
  }
  if (typeof reason !== "string" || reason.trim().length === 0) {
    throw new Error(`Baseline directive[${index}] must provide a non-empty reason`);
  }
  return { language, pattern, regex, position, allowTrailingText, reason };
}

function assertDirectiveRefusesSuppressions(directive: CommentDirective, index: number): void {
  if (FORBIDDEN_SUPPRESSION_KEYWORDS_RE.test(normalizePatternForSuppressionCheck(directive.pattern))) {
    throw new Error(`Baseline directive[${index}] references a forbidden inline suppression keyword`);
  }
  for (const probe of SUPPRESSION_PROBES) {
    if (matchesDirectivePattern(directive.regex, probe, directive.allowTrailingText)) {
      throw new Error(`Baseline directive[${index}] would admit an inline suppression (${probe})`);
    }
  }
}

function validateDirectives(rawDirectives: unknown): CommentDirective[] {
  if (!Array.isArray(rawDirectives)) throw new Error("Baseline `directives` must be an array");
  const directives: CommentDirective[] = [];
  for (let index = 0; index < rawDirectives.length; index++) {
    const entry = rawDirectives[index];
    if (!isPlainObject(entry)) throw new Error(`Baseline directive[${index}] must be an object`);
    const validated = validateDirectiveFields(entry, index);
    assertDirectiveRefusesSuppressions(validated, index);
    directives.push(validated);
  }
  return directives;
}

function validateExcludeList(rawExclude: unknown): string[] {
  if (!Array.isArray(rawExclude)) throw new Error("Baseline `exclude` must be an array");
  const exclude: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawExclude) {
    if (typeof entry !== "string" || !isValidExcludePattern(entry)) {
      throw new Error(`Baseline exclude entry "${String(entry)}" is invalid`);
    }
    if (seen.has(entry)) throw new Error(`Baseline has duplicate exclude entry "${entry}"`);
    seen.add(entry);
    exclude.push(entry);
  }
  return exclude;
}

function validateCounts(rawCounts: unknown, exclude: readonly string[]): Record<string, number> {
  if (!isPlainObject(rawCounts)) throw new Error("Baseline `counts` must be an object");
  const counts: Record<string, number> = Object.create(null);
  for (const [filePath, count] of Object.entries(rawCounts)) {
    if (!isRepoRelativePath(filePath)) throw new Error(`Baseline count path "${filePath}" is invalid`);
    if (matchesAnyExclude(filePath, exclude)) {
      throw new Error(`Baseline count path "${filePath}" matches an exclude pattern`);
    }
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) {
      throw new Error(`Baseline count for "${filePath}" must be a positive integer`);
    }
    counts[filePath] = count;
  }
  return counts;
}

export function parseCommentBaseline(rawText: string): CommentBaseline {
  const parsed = parseStrictJson(rawText);
  if (!isPlainObject(parsed)) throw new Error("Baseline root must be a JSON object");
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_TOP_KEYS.has(key)) throw new Error(`Baseline has unknown top-level field "${key}"`);
  }
  if (parsed.version !== 1) throw new Error("Baseline `version` must be 1");
  let decision: string | undefined;
  if (parsed.decision !== undefined) {
    if (typeof parsed.decision !== "string" || parsed.decision.trim().length === 0) {
      throw new Error("Baseline `decision` must be a non-empty string when present");
    }
    decision = parsed.decision;
  }
  const exclude = validateExcludeList(parsed.exclude);
  const directives = validateDirectives(parsed.directives);
  const counts = validateCounts(parsed.counts, exclude);
  return { version: 1, ...(decision !== undefined ? { decision } : {}), exclude, directives, counts };
}
