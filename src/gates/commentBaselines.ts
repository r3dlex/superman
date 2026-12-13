import { type CommentDirective, matchesDirectivePattern } from "./commentDirectives.ts";

export const DEFAULT_COMMENT_BASELINE_PATH = ".superman/comment-baselines.json";

export type CommentBaseline = {
  exclude: string[];
  directives: CommentDirective[];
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

export function parseCommentBaseline(rawText: string): CommentBaseline {
  const parsed: unknown = JSON.parse(rawText);
  if (!isPlainObject(parsed)) throw new Error("Baseline root must be a JSON object");
  const unknownKey = Object.keys(parsed).find((key) => !ALLOWED_TOP_KEYS.has(key));
  if (unknownKey !== undefined) throw new Error(`Baseline has unknown top-level field "${unknownKey}"`);
  if (parsed.version !== 1) throw new Error("Baseline `version` must be 1");
  if (parsed.decision !== undefined && (typeof parsed.decision !== "string" || parsed.decision.trim() === "")) {
    throw new Error("Baseline `decision` must be a non-empty string when present");
  }
  if (!Array.isArray(parsed.directives)) throw new Error("Baseline `directives` must be an array");
  const directives = validateDirectives(parsed.directives);
  if (!isPlainObject(parsed.counts)) throw new Error("Baseline `counts` must be an object");
  return { exclude: validateExcludeList(parsed.exclude), directives };
}
