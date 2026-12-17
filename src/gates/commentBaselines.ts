import { canonicalJson } from "../canonicalJson.ts";
import { type CommentDirective, matchesDirectivePattern } from "./commentDirectives.ts";

export const DEFAULT_COMMENT_BASELINE_PATH = ".superman/comment-baselines.json";

export type CommentBaseline = {
  version: 1;
  decision?: string;
  exclude: string[];
  directives: CommentDirective[];
  counts: Record<string, number>;
};

const ALLOWED_TOP_KEYS = new Set(["version", "decision", "exclude", "directives", "counts"]);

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

function skipJsonWs(cursor: JsonCursor): void {
  const length = cursor.text.length;
  for (const _ of new Uint8Array(length)) {
    const c = cursor.text[cursor.index];
    if (c !== " " && c !== "\t" && c !== "\r" && c !== "\n") return;
    cursor.index++;
  }
}

const HEX_DIGITS = "0123456789abcdefABCDEF";

function isHexQuad(value: string): boolean {
  if (value.length !== 4) return false;
  for (const char of value) {
    if (!HEX_DIGITS.includes(char)) return false;
  }
  return true;
}

function readJsonEscape(cursor: JsonCursor): string {
  if (cursor.text[cursor.index] === undefined) throw new Error("Unterminated escape in JSON string");
  const esc = cursor.text[cursor.index++] ?? "";
  if (esc === "u") {
    const hex = cursor.text.slice(cursor.index, cursor.index + 4);
    if (!isHexQuad(hex)) throw new Error("Invalid unicode escape in JSON string");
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
  const length = cursor.text.length;
  for (const _ of new Uint8Array(length)) {
    const c = cursor.text[cursor.index++] ?? "";
    if (c === '"') return out;
    if (c === "\\") out += readJsonEscape(cursor);
    else if (c.charCodeAt(0) < 0x20) throw new Error("Unescaped control character in JSON string");
    else out += c;
  }
  throw new Error("Unterminated JSON string");
}

function readJsonNumber(cursor: JsonCursor): number {
  const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(cursor.text.slice(cursor.index));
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
  const length = cursor.text.length;
  for (const _ of new Uint8Array(length)) {
    items.push(readJsonValue(cursor));
    skipJsonWs(cursor);
    const sep = cursor.text[cursor.index];
    if (sep === ",") {
      cursor.index++;
      continue;
    }
    if (sep === undefined) break;
    if (sep !== "]") throw new Error(`Expected ',' or ']' in JSON array at offset ${cursor.index}`);
    cursor.index++;
    return items;
  }
  throw new Error(`Unterminated JSON array at offset ${cursor.index}`);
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
  const length = cursor.text.length;
  for (const _ of new Uint8Array(length)) {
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
    if (sep === undefined) break;
    if (sep !== "}") throw new Error(`Expected ',' or '}' in JSON object at offset ${cursor.index}`);
    cursor.index++;
    return obj;
  }
  throw new Error(`Unterminated JSON object at offset ${cursor.index}`);
}

function readJsonValue(cursor: JsonCursor): unknown {
  skipJsonWs(cursor);
  if (cursor.text[cursor.index] === undefined) throw new Error("Unexpected end of JSON input");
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
  if (value.includes("\\")) return false;
  return !value.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
}

function isValidExcludePattern(value: string): boolean {
  if (!isRepoRelativePath(value) || /[{}[\]!()|]/u.test(value)) return false;
  return value.split("/").every((segment) => segment === "**" || !segment.includes("**"));
}

function segmentSource(part: string): string {
  return part
    .replace(/[.+^$]/gu, "\\$&")
    .replaceAll("*", "[^/]*")
    .replaceAll("?", "[^/]");
}

function excludePatternSource(pattern: string): string {
  const parts = pattern.split("/");
  return parts
    .map((part, index) => {
      const last = index === parts.length - 1;
      if (part === "**") return last ? "[^/]+(?:/[^/]+)*" : "(?:[^/]+/)*";
      return last ? segmentSource(part) : `${segmentSource(part)}/`;
    })
    .join("");
}

export function matchesExcludePattern(filePath: string, pattern: string): boolean {
  return new RegExp(`^${excludePatternSource(pattern)}$`, "u").test(filePath);
}

export function matchesAnyExclude(filePath: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesExcludePattern(filePath, pattern));
}

function patternRegex(source: string): RegExp {
  return new RegExp(source, "gu");
}

function normalizePatternForSuppressionCheck(pattern: string): string {
  return pattern
    .replace(patternRegex("\\\\s[*+?]?"), " ")
    .replace(patternRegex("\\[[^\\]]*\\\\s[^\\]]*\\][*+?]?"), " ")
    .replace(patternRegex("\\\\([:/_.\\- ])"), "$1")
    .replace(patternRegex("\\[([^^\\\\\\]])\\]"), "$1");
}

function validateDirectiveFields(entry: Record<string, unknown>, index: number): CommentDirective {
  const allowedKeys = new Set(["language", "pattern", "position", "allowTrailingText", "reason"]);
  for (const key of Object.keys(entry)) {
    if (!allowedKeys.has(key)) throw new Error(`Baseline directive[${index}] has unknown field "${key}"`);
  }
  const { language, pattern, position, allowTrailingText, reason } = entry;
  if (typeof language !== "string" || !/^[a-z][a-z0-9-]*$/u.test(language)) {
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
  const forbiddenSuppressionKeywords = new RegExp(
    [
      "biome[-_]ignore",
      "ts-(?:expect-error|ignore|nocheck)",
      "eslint-disable",
      "deno-(?:coverage|lint|fmt)-ignore",
      "prettier-ignore",
      "stryker\\b[^,\\r\\n]*\\b(?:disable|restore)",
      "(?:c8|v8|istanbul)\\s+ignore",
      "node:coverage",
      "trivy:ignore",
      "archgate-ignore",
      "credo:disable",
      "sobelow_skip",
      "coveralls-ignore",
      "\\bnoqa\\b",
      "flake8:\\s*noqa",
      "ruff:\\s*(?:noqa|ignore|disable)",
      "type:\\s*ignore",
      "pyright:\\s*ignore",
      "pylint:\\s*disable",
      "pragma:\\s*no\\s+cover",
      "no\\s+mutate",
      "\\bnosec\\b",
      "fmt:\\s*(?:off|skip)",
      "isort:\\s*skip",
      "resharper\\s+disable",
      "csharpier-ignore",
      "\\bnosonar\\b",
      "hlint\\s+ignore",
      "ormolu_disable",
      "fourmolu_disable",
    ].join("|"),
    "iu",
  );
  if (forbiddenSuppressionKeywords.test(normalizePatternForSuppressionCheck(directive.pattern))) {
    throw new Error(`Baseline directive[${index}] references a forbidden inline suppression keyword`);
  }
  for (const probe of SUPPRESSION_PROBES) {
    if (matchesDirectivePattern(directive.regex, probe, directive.allowTrailingText)) {
      throw new Error(`Baseline directive[${index}] would admit an inline suppression (${probe})`);
    }
  }
}

function validateDirectives(rawDirectives: readonly unknown[]): CommentDirective[] {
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
  const seen = new Set<string>();
  for (const entry of rawExclude) {
    if (typeof entry !== "string" || !isValidExcludePattern(entry)) {
      throw new Error(`Baseline exclude entry "${String(entry)}" is invalid`);
    }
    if (seen.has(entry)) throw new Error(`Baseline has duplicate exclude entry "${entry}"`);
    seen.add(entry);
  }
  return [...seen];
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

function validateCounts(rawCounts: unknown, exclude: readonly string[]): Record<string, number> {
  if (!isPlainObject(rawCounts)) throw new Error("Baseline `counts` must be an object");
  const counts: Record<string, number> = Object.create(null);
  for (const [filePath, count] of Object.entries(rawCounts)) {
    if (!isRepoRelativePath(filePath)) throw new Error(`Baseline count path "${filePath}" is invalid`);
    if (matchesAnyExclude(filePath, exclude)) {
      throw new Error(`Baseline count path "${filePath}" matches an exclude pattern`);
    }
    if (!isPositiveInteger(count)) {
      throw new Error(`Baseline count for "${filePath}" must be a positive integer`);
    }
    counts[filePath] = count;
  }
  return counts;
}

type CommentBaselinePrKind = "spec" | "ticket";

export type CommentBaselineChangeOptions = {
  beforeText: string | undefined;
  afterText: string | undefined;
  prKind: CommentBaselinePrKind;
  renamedPaths: ReadonlyMap<string, string>;
};

export type CommentBaselineChangeResult = {
  ok: boolean;
  errors: string[];
};

type ParsedBaselineSide = { ok: true; baseline: CommentBaseline } | { ok: false; error: string };

function parseBaselineText(text: string, label: string): ParsedBaselineSide {
  try {
    return { ok: true, baseline: parseCommentBaseline(text) };
  } catch (error) {
    return { ok: false, error: `${label} comment baseline invalid: ${(error as Error).message}` };
  }
}

function parseOptionalBaselineText(text: string | undefined, label: string): ParsedBaselineSide | undefined {
  if (text === undefined) return undefined;
  return parseBaselineText(text, label);
}

function movedBaselines(
  renamedPaths: ReadonlyMap<string, string>,
  previousCounts: Readonly<Record<string, number>>,
  afterCounts: Readonly<Record<string, number>>,
): Map<string, { from: string; count: number }> {
  const moved = new Map<string, { from: string; count: number }>();
  for (const [from, to] of renamedPaths) {
    const count = previousCounts[from];
    if (count === undefined) continue;
    if (afterCounts[from] !== undefined) continue;
    moved.set(to, { from, count });
  }
  return moved;
}

function countIncreases(
  before: CommentBaseline | undefined,
  after: CommentBaseline,
  renamedPaths: ReadonlyMap<string, string>,
): string[] {
  const previousCounts: Readonly<Record<string, number>> = before === undefined ? {} : before.counts;
  const moved = movedBaselines(renamedPaths, previousCounts, after.counts);
  const increases: string[] = [];
  for (const [file, count] of Object.entries(after.counts)) {
    const previous = previousCounts[file];
    if (previous === undefined) {
      const move = moved.get(file);
      if (move === undefined) {
        increases.push(`baseline for "${file}" added (${count})`);
      } else if (count > move.count) {
        increases.push(`baseline for "${file}" moved from "${move.from}" and raised ${move.count} -> ${count}`);
      }
      continue;
    }
    if (count > previous) increases.push(`baseline for "${file}" raised ${previous} -> ${count}`);
  }
  return increases;
}

function ticketBaselineErrors(
  before: CommentBaseline,
  after: CommentBaseline,
  renamedPaths: ReadonlyMap<string, string>,
): string[] {
  const errors: string[] = [];
  if (canonicalJson(before.decision) !== canonicalJson(after.decision)) {
    errors.push("decision changed; a ticket PR may not change the decision field");
  }
  if (canonicalJson(before.exclude) !== canonicalJson(after.exclude)) {
    errors.push("exclude patterns changed; a ticket PR may not change the scope patterns");
  }
  if (canonicalJson(before.directives) !== canonicalJson(after.directives)) {
    errors.push("directive list changed; a ticket PR may not change the directive list");
  }
  for (const increase of countIncreases(before, after, renamedPaths)) {
    errors.push(`${increase}; a ticket PR may only lower, remove or move a baseline`);
  }
  return errors;
}

function specBaselineErrors(
  before: CommentBaseline | undefined,
  after: CommentBaseline,
  renamedPaths: ReadonlyMap<string, string>,
): string[] {
  const increases = countIncreases(before, after, renamedPaths);
  if (after.decision !== undefined) return [];
  return increases.map((increase) => `${increase} without a decision citation; a spec-kind PR must cite one`);
}

export function validateCommentBaselineChange(options: CommentBaselineChangeOptions): CommentBaselineChangeResult {
  const before = parseOptionalBaselineText(options.beforeText, "Base");
  if (before !== undefined && !before.ok) return { ok: false, errors: [before.error] };
  if (options.afterText === undefined) {
    if (options.prKind === "spec" || before === undefined) return { ok: true, errors: [] };
    return {
      ok: false,
      errors: ["comment baseline file deleted; a ticket PR may only lower, remove or move a baseline"],
    };
  }
  const after = parseBaselineText(options.afterText, "Proposed");
  if (!after.ok) return { ok: false, errors: [after.error] };
  if (options.prKind === "spec") {
    const errors = specBaselineErrors(
      before?.ok === true ? before.baseline : undefined,
      after.baseline,
      options.renamedPaths,
    );
    return { ok: errors.length === 0, errors };
  }
  if (before === undefined) {
    return { ok: false, errors: ["comment baseline file added; a ticket PR may not add a baseline"] };
  }
  const errors = ticketBaselineErrors(before.baseline, after.baseline, options.renamedPaths);
  return { ok: errors.length === 0, errors };
}

function directiveRecord(directive: CommentDirective): Record<string, unknown> {
  return {
    language: directive.language,
    pattern: directive.pattern,
    position: directive.position,
    allowTrailingText: directive.allowTrailingText,
    reason: directive.reason,
  };
}

function sortedPositiveCounts(counts: Readonly<Record<string, number>>): Record<string, number> {
  const sorted: Record<string, number> = Object.create(null);
  for (const file of Object.keys(counts)
    .filter((file) => counts[file] > 0)
    .sort()) {
    sorted[file] = counts[file];
  }
  return sorted;
}

const BASELINE_LINE_WIDTH = 120;

function formatExcludeProperty(exclude: readonly string[]): string {
  const inline = `  "exclude": [${exclude.map((pattern) => JSON.stringify(pattern)).join(", ")}],`;
  if (inline.length <= BASELINE_LINE_WIDTH) return inline;
  const items = exclude.map((pattern) => `    ${JSON.stringify(pattern)}`).join(",\n");
  return `  "exclude": [\n${items}\n  ],`;
}

function formatJsonProperty(name: string, value: unknown, trailingComma: boolean): string {
  const rendered = JSON.stringify(value, null, 2)
    .split("\n")
    .map((entry, index) => (index === 0 ? `  "${name}": ${entry}` : `  ${entry}`))
    .join("\n");
  return trailingComma ? `${rendered},` : rendered;
}

export function serializeCommentBaseline(baseline: CommentBaseline, counts: Readonly<Record<string, number>>): string {
  const properties = [`  "version": ${baseline.version},`];
  if (baseline.decision !== undefined) properties.push(`  "decision": ${JSON.stringify(baseline.decision)},`);
  properties.push(formatExcludeProperty(baseline.exclude));
  properties.push(formatJsonProperty("directives", baseline.directives.map(directiveRecord), true));
  properties.push(formatJsonProperty("counts", sortedPositiveCounts(counts), false));
  return `{\n${properties.join("\n")}\n}\n`;
}

export function parseCommentBaseline(rawText: string): CommentBaseline {
  const parsed: unknown = parseStrictJson(rawText);
  if (!isPlainObject(parsed)) throw new Error("Baseline root must be a JSON object");
  const unknownKey = Object.keys(parsed).find((key) => !ALLOWED_TOP_KEYS.has(key));
  if (unknownKey !== undefined) throw new Error(`Baseline has unknown top-level field "${unknownKey}"`);
  if (parsed.version !== 1) throw new Error("Baseline `version` must be 1");
  if (parsed.decision !== undefined && (typeof parsed.decision !== "string" || parsed.decision.trim() === "")) {
    throw new Error("Baseline `decision` must be a non-empty string when present");
  }
  if (!Array.isArray(parsed.directives)) throw new Error("Baseline `directives` must be an array");
  const directives = validateDirectives(parsed.directives);
  const exclude = validateExcludeList(parsed.exclude);
  const decision = parsed.decision as string | undefined;
  return {
    version: 1,
    ...(decision !== undefined ? { decision } : {}),
    exclude,
    directives,
    counts: validateCounts(parsed.counts, exclude),
  };
}
