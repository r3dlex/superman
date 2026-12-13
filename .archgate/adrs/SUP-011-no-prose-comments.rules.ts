/// <reference path="../rules.d.ts" />

const BASELINE_PATH = ".superman/comment-baselines.json";
const WORKAROUND_SOURCE = "Source: docs/adr/0021-no-prose-comments.md";
const DESTINATIONS =
  "Move meaning to a name or type, a behavior test, GLOSSARY.md, a why ADR (docs/adr/), or a workaround ADR (.archgate/adrs/WRK-*.md)";

const SUPPRESSION_PROBES = [
  "// biome-ignore lint/suspicious/noDebugger: reason",
  "// biome_ignore lint/suspicious/noDebugger: reason",
  "// biome-ignore-all lint: reason",
  "// biome-ignore-start lint: reason",
  "// biome-ignore-end lint: reason",
  "/* biome-ignore lint: reason */",
  "/* biome-ignore-all lint: reason */",
  "/* biome-ignore-start lint: reason */",
  "/* biome-ignore-end lint: reason */",
  "/** biome-ignore lint: reason */",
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
  "/// biome-ignore lint: reason",
  "// eslint-disable-next-line no-console",
  "// eslint-disable-line no-console",
  "// eslint-disable",
  "/* eslint-disable */",
  ["//", "deno-coverage-ignore"].join(" "),
  ["//", "deno-coverage-ignore-file"].join(" "),
  ["//", "deno-coverage-ignore-start"].join(" "),
  ["//", "deno-coverage-ignore-stop"].join(" "),
  "// deno-lint-ignore no-explicit-any",
  "// deno-lint-ignore-file",
  "// deno-fmt-ignore",
  "// deno-fmt-ignore-file",
  "// prettier-ignore",
  "/* prettier-ignore */",
  "// Stryker disable all: reason",
  "// stryker disable next-line all",
  "// Stryker restore all",
  "/* Stryker disable all */",
  ["/*", "c8", "ignore", "next", "*/"].join(" "),
  ["/*", "c8", "ignore", "start", "*/"].join(" "),
  ["/*", "v8", "ignore", "next", "*/"].join(" "),
  ["/*", "v8", "ignore", "start", "*/"].join(" "),
  ["/*", "istanbul", "ignore", "next", "*/"].join(" "),
  ["/*", "node:coverage", "disable", "*/"].join(" "),
  "# trivy:ignore:AVD-KSV-0014",
  "#trivy:ignore:AVD-KSV-0014",
  "// trivy:ignore:AVD-AWS-0086",
  "// archgate-ignore SUP-001/no-runtime-deps reason",
  "// archgate-ignore-file SUP-001/no-runtime-deps reason",
  "# archgate-ignore SUP-001/no-runtime-deps reason",
  "# archgate-ignore-file SUP-001/no-runtime-deps reason",
  "# credo:disable-for-this-file",
  "# credo:disable-for-next-line",
  "# sobelow_skip",
  "# coveralls-ignore-start",
  "# coveralls-ignore-stop",
  "# noqa",
  "# noqa: F401",
  "# flake8: noqa",
  "# ruff: noqa",
  "# ruff: ignore",
  "# ruff: disable",
  "# type: ignore",
  "# pyright: ignore",
  "# pylint: disable=unused-variable",
  "# pragma: no cover",
  "# pragma: no mutate",
  "# nosec",
  "# fmt: off",
  "# fmt: skip",
  "# isort: skip",
  "// ReSharper disable All",
  "// csharpier-ignore",
  "// NOSONAR",
  "/* NOSONAR */",
  '{- HLINT ignore "Use camelCase" -}',
  '{-# HLINT ignore "Use camelCase" #-}',
  "{- ORMOLU_DISABLE -}",
  "{- FOURMOLU_DISABLE -}",
];

const INLINE_SUPPRESSION_LINE = new RegExp(
  [
    "^(?:biome[-_]ignore(?:-all|-start|-end)?\\b",
    "@?ts-(?:expect-error|ignore|nocheck)\\b",
    "eslint-disable(?:-next-line|-line)?\\b",
    "deno-(?:coverage|lint|fmt)-ignore(?:-file|-start|-stop)?\\b",
    "prettier-ignore\\b",
    "stryker\\s+(?:disable|restore)\\b",
    "(?:c8|v8|istanbul)\\s+ignore\\b",
    "node:coverage\\b",
    "archgate-ignore(?:-file)?\\b",
    "credo:disable\\b",
    "sobelow_skip\\b",
    "coveralls-ignore\\b",
    "noqa\\b",
    "flake8:\\s*noqa\\b",
    "ruff:\\s*(?:noqa|ignore|disable)\\b",
    "type:\\s*ignore\\b",
    "pyright:\\s*ignore\\b",
    "pylint:\\s*disable\\b",
    "pragma:\\s*no\\s+(?:cover|mutate)\\b",
    "nosec\\b",
    "fmt:\\s*(?:off|skip)\\b",
    "isort:\\s*skip\\b",
    "resharper\\s+disable\\b",
    "csharpier-ignore\\b",
    "nosonar\\b",
    "hlint\\s+ignore\\b",
    "ormolu_disable\\b",
    "fourmolu_disable\\b)",
  ].join("|"),
  "iu",
);

const INLINE_SUPPRESSION_ANYWHERE = /(?:^|\s)trivy:ignore:[^\s:]+/iu;

const FORBIDDEN_PATTERN_KEYWORD = new RegExp(
  [
    "biome[-_]ignore",
    "ts-(?:expect-error|ignore|nocheck)",
    "eslint-disable",
    "deno-(?:coverage|lint|fmt)-ignore",
    "prettier-ignore",
    "stryker(?:\\s|\\\\s[+*?]?)+(?:disable|restore)",
    "(?:c8|v8|istanbul)(?:\\s|\\\\s[+*?]?)+ignore",
    "node:coverage",
    "trivy:ignore",
    "archgate-ignore",
    "credo:disable",
    "sobelow_skip",
    "coveralls-ignore",
    "\\bnoqa\\b",
    "flake8:(?:\\s|\\\\s[+*?]?)*noqa",
    "ruff:(?:\\s|\\\\s[+*?]?)*(?:noqa|ignore|disable)",
    "type:(?:\\s|\\\\s[+*?]?)*ignore",
    "pyright:(?:\\s|\\\\s[+*?]?)*ignore",
    "pylint:(?:\\s|\\\\s[+*?]?)*disable",
    "pragma:(?:\\s|\\\\s[+*?]?)*no(?:\\s|\\\\s[+*?]?)+(?:cover|mutate)",
    "\\bnosec\\b",
    "fmt:(?:\\s|\\\\s[+*?]?)*(?:off|skip)",
    "isort:(?:\\s|\\\\s[+*?]?)*skip",
    "resharper(?:\\s|\\\\s[+*?]?)+disable",
    "csharpier-ignore",
    "\\bnosonar\\b",
    "hlint(?:\\s|\\\\s[+*?]?)+ignore",
    "ormolu_disable",
    "fourmolu_disable",
  ].join("|"),
  "iu",
);

interface DirectiveEntry {
  language: string;
  regex: RegExp;
  position: "top" | "any";
  allowTrailingText: boolean;
  reason: string;
}

interface BaselinePolicy {
  exclude: string[];
  directives: DirectiveEntry[];
  counts: Record<string, number>;
}

interface ProseComment {
  line: number;
}

interface YamlBlockScalar {
  parentIndent: number;
  contentIndent: number | undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStrictJson(text: string): unknown {
  let i = 0;

  const skipWs = (): void => {
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n")) i++;
  };

  const parseString = (): string => {
    i++;
    let out = "";
    while (i < text.length) {
      const c = text[i++];
      if (c === '"') return out;
      if (c === "\\") {
        if (i >= text.length) throw new Error("Unterminated escape in JSON string");
        const esc = text[i++];
        if (esc === '"' || esc === "\\" || esc === "/") out += esc;
        else if (esc === "b") out += "\b";
        else if (esc === "f") out += "\f";
        else if (esc === "n") out += "\n";
        else if (esc === "r") out += "\r";
        else if (esc === "t") out += "\t";
        else if (esc === "u") {
          const hex = text.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/u.test(hex)) throw new Error("Invalid unicode escape in JSON string");
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 4;
        } else {
          throw new Error(`Invalid escape \\${esc} in JSON string`);
        }
      } else if (c.charCodeAt(0) < 0x20) {
        throw new Error("Unescaped control character in JSON string");
      } else {
        out += c;
      }
    }
    throw new Error("Unterminated JSON string");
  };

  const parseNumber = (): number => {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(text.slice(i));
    if (!match) throw new Error(`Invalid JSON token at offset ${i}`);
    i += match[0].length;
    return Number(match[0]);
  };

  const parseArray = (): unknown[] => {
    i++;
    skipWs();
    const items: unknown[] = [];
    if (text[i] === "]") {
      i++;
      return items;
    }
    while (true) {
      items.push(parseValue());
      skipWs();
      if (text[i] === ",") {
        i++;
        skipWs();
        continue;
      }
      if (text[i] === "]") {
        i++;
        return items;
      }
      throw new Error(`Expected ',' or ']' in JSON array at offset ${i}`);
    }
  };

  const parseObject = (): Record<string, unknown> => {
    i++;
    skipWs();
    const obj: Record<string, unknown> = Object.create(null);
    const seen = new Set<string>();
    if (text[i] === "}") {
      i++;
      return obj;
    }
    while (true) {
      if (text[i] !== '"') throw new Error(`Expected JSON object key at offset ${i}`);
      const key = parseString();
      if (seen.has(key)) throw new Error(`Duplicate JSON key "${key}"`);
      seen.add(key);
      skipWs();
      if (text[i] !== ":") throw new Error(`Expected ':' after key "${key}"`);
      i++;
      obj[key] = parseValue();
      skipWs();
      if (text[i] === ",") {
        i++;
        skipWs();
        continue;
      }
      if (text[i] === "}") {
        i++;
        return obj;
      }
      throw new Error(`Expected ',' or '}' in JSON object at offset ${i}`);
    }
  };

  const parseValue = (): unknown => {
    skipWs();
    if (i >= text.length) throw new Error("Unexpected end of JSON input");
    const c = text[i];
    if (c === "{") return parseObject();
    if (c === "[") return parseArray();
    if (c === '"') return parseString();
    if (text.startsWith("true", i)) {
      i += 4;
      return true;
    }
    if (text.startsWith("false", i)) {
      i += 5;
      return false;
    }
    if (text.startsWith("null", i)) {
      i += 4;
      return null;
    }
    return parseNumber();
  };

  const result = parseValue();
  skipWs();
  if (i !== text.length) throw new Error(`Unexpected trailing JSON content at offset ${i}`);
  return result;
}

function isRepoRelativePath(value: string): boolean {
  if (value.length === 0 || value.startsWith("/") || value.endsWith("/") || value.includes("\\")) return false;
  return !value.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
}

function isValidExcludePattern(pattern: string): boolean {
  if (!isRepoRelativePath(pattern)) return false;
  if (/[{}[\]!()|]/u.test(pattern)) return false;
  return pattern.split("/").every((segment) => segment === "**" || !segment.includes("**"));
}

function matchesDirectivePattern(regex: RegExp, rawComment: string, allowTrailingText: boolean): boolean {
  const match = regex.exec(rawComment);
  if (match?.index !== 0) return false;
  if (allowTrailingText) return true;
  return rawComment.slice(match[0].length).trim() === "";
}

function stripCommentDelimiters(rawComment: string): string {
  if (rawComment.startsWith("/*")) return rawComment.slice(2, rawComment.endsWith("*/") ? -2 : undefined);
  if (rawComment.startsWith("{-#")) return rawComment.slice(3, rawComment.endsWith("#-}") ? -3 : undefined);
  if (rawComment.startsWith("{-")) return rawComment.slice(2, rawComment.endsWith("-}") ? -2 : undefined);
  if (rawComment.startsWith("<!--")) return rawComment.slice(4);
  if (rawComment.startsWith("-->")) return rawComment.slice(3);
  if (rawComment.startsWith("//")) return rawComment.slice(2);
  if (rawComment.startsWith("#")) return rawComment.slice(1);
  return rawComment;
}

function isInlineSuppression(rawComment: string): boolean {
  const inner = stripCommentDelimiters(rawComment);
  return inner.split(/\r\n?|[\n\u2028\u2029]/u).some((line) => {
    const normalized = line
      .replace(/^[\s\u0085]+/u, "")
      .replace(/^\*+[\s\u0085]*/u, "")
      .replace(/^\/+[\s\u0085]*/u, "");
    return INLINE_SUPPRESSION_LINE.test(normalized) || INLINE_SUPPRESSION_ANYWHERE.test(line);
  });
}

function validateDirectives(rawDirectives: unknown): DirectiveEntry[] {
  if (!Array.isArray(rawDirectives)) throw new Error("Baseline `directives` must be an array");
  const allowedKeys = new Set(["language", "pattern", "position", "allowTrailingText", "reason"]);
  const directives: DirectiveEntry[] = [];
  for (let index = 0; index < rawDirectives.length; index++) {
    const entry = rawDirectives[index];
    if (!isPlainObject(entry)) throw new Error(`Baseline directive[${index}] must be an object`);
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
    if (FORBIDDEN_PATTERN_KEYWORD.test(pattern)) {
      throw new Error(`Baseline directive[${index}] pattern targets a forbidden inline suppression`);
    }
    for (const probe of SUPPRESSION_PROBES) {
      if (matchesDirectivePattern(regex, probe, allowTrailingText)) {
        throw new Error(`Baseline directive[${index}] would admit an inline suppression (${probe})`);
      }
    }
    directives.push({ language, regex, position, allowTrailingText, reason });
  }
  return directives;
}

function validateBaseline(rawText: string): BaselinePolicy {
  const parsed = parseStrictJson(rawText);
  if (!isPlainObject(parsed)) throw new Error("Baseline root must be a JSON object");
  const allowedTop = new Set(["version", "decision", "exclude", "directives", "counts"]);
  for (const key of Object.keys(parsed)) {
    if (!allowedTop.has(key)) throw new Error(`Baseline has unknown top-level field "${key}"`);
  }
  if (parsed.version !== 1) throw new Error("Baseline `version` must be 1");
  if (parsed.decision !== undefined && (typeof parsed.decision !== "string" || parsed.decision.trim().length === 0)) {
    throw new Error("Baseline `decision` must be a non-empty string when present");
  }
  if (!Array.isArray(parsed.exclude)) throw new Error("Baseline `exclude` must be an array");
  const exclude: string[] = [];
  const seenExclude = new Set<string>();
  for (const entry of parsed.exclude) {
    if (typeof entry !== "string" || !isValidExcludePattern(entry)) {
      throw new Error(`Baseline exclude entry "${String(entry)}" is invalid`);
    }
    if (seenExclude.has(entry)) throw new Error(`Baseline has duplicate exclude entry "${entry}"`);
    seenExclude.add(entry);
    exclude.push(entry);
  }
  const directives = validateDirectives(parsed.directives);
  if (!isPlainObject(parsed.counts)) throw new Error("Baseline `counts` must be an object");
  const counts: Record<string, number> = Object.create(null);
  for (const [filePath, count] of Object.entries(parsed.counts)) {
    if (!isRepoRelativePath(filePath)) throw new Error(`Baseline count path "${filePath}" is invalid`);
    if (exclude.some((pattern) => matchesGlobPattern(filePath, pattern))) {
      throw new Error(`Baseline count path "${filePath}" is excluded by \`exclude\``);
    }
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) {
      throw new Error(`Baseline count for "${filePath}" must be a positive integer`);
    }
    counts[filePath] = count;
  }
  return { exclude, directives, counts };
}

function matchSegment(segment: string, pattern: string): boolean {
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

function matchesGlobPattern(filePath: string, pattern: string): boolean {
  const pathParts = filePath.split("/");
  const patParts = pattern.split("/");
  const memo = new Map<number, boolean>();
  const stride = patParts.length + 1;
  const match = (pi: number, fi: number): boolean => {
    const key = fi * stride + pi;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let ok = false;
    if (pi === patParts.length) {
      ok = fi === pathParts.length;
    } else if (patParts[pi] === "**") {
      ok =
        pi === patParts.length - 1
          ? fi < pathParts.length
          : match(pi + 1, fi) || (fi < pathParts.length && match(pi, fi + 1));
    } else if (fi < pathParts.length && matchSegment(pathParts[fi], patParts[pi])) {
      ok = match(pi + 1, fi + 1);
    }
    memo.set(key, ok);
    return ok;
  };
  return match(0, 0);
}

function isAllowedDirective(
  rawComment: string,
  language: string,
  atTop: boolean,
  directives: DirectiveEntry[],
): boolean {
  if (isInlineSuppression(rawComment)) return false;
  for (const directive of directives) {
    if (directive.language !== language) continue;
    if (directive.position === "top" && !atTop) continue;
    if (matchesDirectivePattern(directive.regex, rawComment, directive.allowTrailingText)) return true;
  }
  return false;
}

function parseYamlBlockHeader(code: string): YamlBlockScalar | undefined {
  const seqMatch = /^([ ]*(?:-[ ]+)*)/u.exec(code);
  const lead = seqMatch ? seqMatch[1] : "";
  const rest = code.slice(lead.length);
  const bareMatch = /^([|>])(?:([1-9])([+-]?)|([+-])([1-9]?))?[ \t]*$/u.exec(rest);
  if (bareMatch) {
    const parentIndent = lead.includes("-") ? lead.lastIndexOf("-") : lead.length - 1;
    const digit = bareMatch[2] || bareMatch[5];
    return {
      parentIndent,
      contentIndent: digit ? Math.max(0, parentIndent) + Number(digit) : undefined,
    };
  }
  const colonMatch = /:[ \t]+/u.exec(rest);
  if (!colonMatch) return undefined;
  const afterColon = rest.slice(colonMatch.index + colonMatch[0].length);
  const valueMatch = /^([|>])(?:([1-9])([+-]?)|([+-])([1-9]?))?[ \t]*$/u.exec(afterColon);
  if (!valueMatch) return undefined;
  const parentIndent = lead.length;
  const digit = valueMatch[2] || valueMatch[5];
  return {
    parentIndent,
    contentIndent: digit ? parentIndent + Number(digit) : undefined,
  };
}

function scanYamlComments(text: string, directives: DirectiveEntry[]): ProseComment[] {
  const lines = text.split(/\r?\n/u);
  const prose: ProseComment[] = [];
  let blockScalar: YamlBlockScalar | undefined;
  let quote = "";
  let atTop = true;
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    const indent = line.length - line.trimStart().length;
    if (blockScalar !== undefined) {
      if (line.trim() === "") continue;
      if (blockScalar.contentIndent === undefined) {
        if (indent > blockScalar.parentIndent) {
          blockScalar.contentIndent = indent;
          continue;
        }
        blockScalar = undefined;
      } else if (indent >= blockScalar.contentIndent) {
        continue;
      } else {
        blockScalar = undefined;
      }
    }
    let scalarStart = true;
    let atLinePrefix = true;
    let code = "";
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quote !== "") {
        if (quote === '"' && c === "\\") i++;
        else if (c === quote) {
          if (quote === "'" && line[i + 1] === "'") i++;
          else quote = "";
        }
        code += " ";
        atLinePrefix = false;
      } else if (c === "&" && scalarStart) {
        const anchor = /^&[^\s,[\]{}]+/u.exec(line.slice(i));
        if (!anchor) throw new Error("Cannot inspect YAML anchor; inspection is incomplete");
        code += " ".repeat(anchor[0].length);
        i += anchor[0].length - 1;
        atTop = false;
        atLinePrefix = false;
      } else if (c === "!" && scalarStart) {
        const tag = /^!(?:<[^>\s]+>|[^\s,[\]{}]*)/u.exec(line.slice(i));
        const length = tag ? tag[0].length : 1;
        code += " ".repeat(length);
        i += length - 1;
        atTop = false;
        atLinePrefix = false;
      } else if ((c === '"' || c === "'") && scalarStart) {
        quote = c;
        scalarStart = false;
        atLinePrefix = false;
        code += " ";
        atTop = false;
      } else if (c === "#" && (i === 0 || /\s/u.test(line[i - 1]))) {
        const raw = line.slice(i);
        if (!isAllowedDirective(raw, "yaml", atTop, directives)) {
          prose.push({ line: n + 1 });
          atTop = false;
        }
        break;
      } else {
        code += c;
        if (!/\s/u.test(c)) atTop = false;
        if (/[[\]{},]/u.test(c) || (c === ":" && /\s|$/u.test(line.slice(i + 1, i + 2)))) {
          scalarStart = true;
          atLinePrefix = false;
        } else if (c === "-" && atLinePrefix && /\s/u.test(line[i + 1] ?? "")) {
          scalarStart = true;
        } else if (!/\s/u.test(c)) {
          scalarStart = false;
          atLinePrefix = false;
        }
      }
    }
    if (quote === "") blockScalar = parseYamlBlockHeader(code);
  }
  if (quote !== "") throw new Error("Unterminated YAML quoted scalar; inspection is incomplete");
  return prose;
}

interface SlashScanOptions {
  language: "typescript" | "javascript" | "json" | "jsonc";
  regexes: string[];
  jsx: boolean;
  directives: DirectiveEntry[];
}

function scanSlashComments(text: string, options: SlashScanOptions): ProseComment[] {
  const { language, regexes, jsx, directives } = options;
  const javascript = language === "typescript" || language === "javascript";
  const prose: ProseComment[] = [];
  const candidates = new Map<string, { offset: number; line: number }[]>();
  const expected = new Map<string, number>();
  for (const regex of regexes) expected.set(regex, (expected.get(regex) ?? 0) + 1);
  let i = text.startsWith("\uFEFF") ? 1 : 0;
  let line = 1;
  let atTop = true;
  let atLineStart = true;

  const advance = (): void => {
    const c = text[i++];
    if (c === "\r" || c === "\u2028" || c === "\u2029") {
      line++;
      atLineStart = true;
    } else if (c === "\n") {
      if (text[i - 2] !== "\r") line++;
      atLineStart = true;
    }
  };

  if (javascript && text[i] === "#" && text[i + 1] === "!") {
    while (i < text.length && !/[\r\n\u2028\u2029]/u.test(text[i])) advance();
  }

  const jsxName = (): string => {
    const from = i;
    while (i < text.length && /[\p{ID_Continue}.$:-]/u.test(text[i])) advance();
    if (i === from) throw new Error("Cannot inspect JSX name; inspection is incomplete");
    return text.slice(from, i);
  };

  const whitespace = (): void => {
    while (i < text.length && /\s/u.test(text[i])) advance();
  };

  const skipDelimited = (delimiter: string, kind: "string" | "template"): void => {
    atTop = false;
    atLineStart = false;
    advance();
    let closed = false;
    while (i < text.length) {
      if (text[i] === "\\") {
        advance();
        if (i >= text.length) throw new Error(`Unterminated ${kind} escape; inspection is incomplete`);
        advance();
      } else if (kind === "template" && text[i] === "$" && text[i + 1] === "{") {
        advance();
        advance();
        scan(true);
      } else if (text[i] === delimiter) {
        advance();
        closed = true;
        break;
      } else {
        advance();
      }
    }
    if (!closed) throw new Error(`Unterminated ${kind} literal; inspection is incomplete`);
  };

  const recordLineComment = (prefixLength: number): void => {
    const startLine = line;
    const offset = i;
    for (let k = 0; k < prefixLength; k++) advance();
    while (i < text.length && !/[\r\n\u2028\u2029]/u.test(text[i])) advance();
    const raw = text.slice(offset, i);
    if (!isAllowedDirective(raw, language, atTop, directives)) {
      prose.push({ line: startLine });
      atTop = false;
    }
    atLineStart = false;
  };

  const jsxElement = (): void => {
    atTop = false;
    atLineStart = false;
    advance();
    const name = text[i] === ">" ? "" : jsxName();
    if (/^(?:const|in|out)$/u.test(name)) {
      throw new Error("Ambiguous JSX/type-parameter syntax; inspection is incomplete");
    }
    while (i < text.length) {
      whitespace();
      if (text[i] === ">") {
        advance();
        break;
      }
      if (text[i] === "/" && text[i + 1] === ">") {
        advance();
        advance();
        return;
      }
      if (text[i] === "{") {
        advance();
        scan(true);
        continue;
      }
      const attribute = jsxName();
      if (attribute === "extends") {
        throw new Error("Ambiguous JSX/type-parameter syntax; inspection is incomplete");
      }
      whitespace();
      if (text[i] !== "=") continue;
      advance();
      whitespace();
      const quote = text[i];
      if (quote === '"' || quote === "'") {
        advance();
        while (i < text.length && text[i] !== quote) advance();
        if (i === text.length) throw new Error("Unclosed JSX attribute; inspection is incomplete");
        advance();
      } else if (quote === "{") {
        advance();
        scan(true);
      } else if (quote === "<") {
        jsxElement();
      } else {
        throw new Error("Cannot inspect JSX attribute value; inspection is incomplete");
      }
    }
    if (name && /^\s*\(/u.test(text.slice(i))) {
      throw new Error("Ambiguous JSX/type-parameter syntax; inspection is incomplete");
    }
    while (i < text.length) {
      if (text.startsWith("</", i)) {
        advance();
        advance();
        const closing = text[i] === ">" ? "" : jsxName();
        whitespace();
        if (closing !== name || text[i] !== ">") {
          throw new Error("Cannot reconcile JSX closing tag; inspection is incomplete");
        }
        advance();
        return;
      }
      if (text[i] === "<") jsxElement();
      else if (text[i] === "{") {
        advance();
        scan(true);
      } else {
        advance();
      }
    }
    throw new Error("Unclosed or ambiguous JSX element; inspection is incomplete");
  };

  const scan = (expression = false): void => {
    let braces = 0;
    while (i < text.length) {
      const c = text[i];
      const regex = javascript && c === "/" ? regexes.find((raw) => text.startsWith(raw, i)) : undefined;
      if (javascript && c === "<" && text.startsWith("<!--", i)) {
        recordLineComment(4);
      } else if (javascript && atLineStart && c === "-" && text.startsWith("-->", i)) {
        recordLineComment(3);
      } else if (jsx && c === "<" && /[\p{ID_Start}_$>]/u.test(text[i + 1] ?? "")) {
        const prefix = text.slice(0, i).trimEnd();
        if (
          prefix !== "" &&
          !/[=([{,:;?!|&+*%~^>-]$/u.test(prefix) &&
          !/\b(?:return|yield|await|case|throw|else|do)$/u.test(prefix)
        ) {
          throw new Error("Ambiguous JSX/angle expression; inspection is incomplete");
        }
        jsxElement();
      } else if (c === '"' || (javascript && c === "'")) {
        skipDelimited(c, "string");
      } else if (javascript && c === "`") {
        skipDelimited("`", "template");
      } else if (c === "/" && text[i + 1] === "/") {
        recordLineComment(2);
      } else if (c === "/" && text[i + 1] === "*") {
        const startLine = line;
        const offset = i;
        advance();
        advance();
        while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) advance();
        if (i >= text.length) throw new Error("Unterminated block comment; inspection is incomplete");
        advance();
        advance();
        const raw = text.slice(offset, i);
        if (!isAllowedDirective(raw, language, atTop, directives)) {
          prose.push({ line: startLine });
          atTop = false;
        }
      } else if (regex !== undefined) {
        atTop = false;
        atLineStart = false;
        const places = candidates.get(regex) ?? [];
        places.push({ offset: i, line });
        candidates.set(regex, places);
        for (let n = 0; n < regex.length; n++) advance();
      } else {
        if (!/\s/u.test(c)) {
          atTop = false;
          atLineStart = false;
        }
        advance();
        if (c === "{") braces++;
        else if (c === "}") {
          if (expression && braces === 0) return;
          if (braces > 0) braces--;
        }
      }
    }
    if (expression) throw new Error("Unterminated template or JSX expression; inspection is incomplete");
  };

  scan();

  for (const [raw, count] of expected) {
    const places = candidates.get(raw) ?? [];
    if (places.length < count) {
      throw new Error("Cannot reconcile AST regex literals with source; inspection is incomplete");
    }
    if (places.length === count) continue;
    if (/\/\/|\/\*|["'`]/u.test(raw) || (jsx && raw.includes("<"))) {
      throw new Error("Cannot reconcile ambiguous regex/division spelling with source; inspection is incomplete");
    }
  }
  return prose;
}

function firstBodyLine(text: string): string | undefined {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n/u.exec(text);
  const body = match ? text.slice(match[0].length) : text;
  return body
    .split(/\r?\n/u)
    .find((line) => line.trim() !== "")
    ?.trim();
}

function isSingleFileOrFolderScope(pattern: string): boolean {
  if (!isRepoRelativePath(pattern)) return false;
  const segments = pattern.split("/");
  const last = segments[segments.length - 1];
  const isFolderWildcard = last === "**" || last === "*";
  if (isFolderWildcard && segments.length < 2) return false;
  const literalSegments = isFolderWildcard ? segments.slice(0, -1) : segments;
  return literalSegments.every((segment) => !/[*?{}[\]!()|]/u.test(segment));
}

export default {
  rules: {
    "no-prose-comments": {
      description: "Code, tests and configuration carry no prose comments beyond per-file baselines",
      async check(ctx) {
        let rawBaseline: string;
        try {
          rawBaseline = await ctx.readFile(BASELINE_PATH);
        } catch {
          throw new Error(`Missing or unreadable comment baseline file: ${BASELINE_PATH}`);
        }
        let baseline: BaselinePolicy;
        try {
          baseline = validateBaseline(rawBaseline);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`Malformed comment baseline file ${BASELINE_PATH}: ${detail}`);
        }

        const scopedSet = new Set(ctx.scopedFiles);
        for (const file of ctx.scopedFiles) {
          if (file.endsWith(".md")) continue;
          if (baseline.exclude.some((pattern) => matchesGlobPattern(file, pattern))) continue;
          let proseComments: ProseComment[];
          if (/\.ya?ml$/u.test(file)) {
            proseComments = scanYamlComments(await ctx.readFile(file), baseline.directives);
          } else if (/\.jsonc?$/u.test(file)) {
            const language = file.endsWith(".jsonc") ? "jsonc" : "json";
            proseComments = scanSlashComments(await ctx.readFile(file), {
              language,
              regexes: [],
              jsx: false,
              directives: baseline.directives,
            });
          } else if (/\.[cm]?[jt]sx?$/u.test(file)) {
            const text = await ctx.readFile(file);
            const language = /\.[cm]?tsx?$/u.test(file) ? "typescript" : "javascript";
            let regexes: string[] = [];
            try {
              const tree = await ctx.ast(file, language);
              regexes = ctx
                .findAstNodes(tree, "Literal")
                .flatMap((node) => {
                  const regex = node.regex as { pattern?: unknown; flags?: unknown } | undefined;
                  return typeof regex?.pattern === "string" && typeof regex.flags === "string"
                    ? [`/${regex.pattern}/${regex.flags}`]
                    : [];
                })
                .sort((a, b) => b.length - a.length);
            } catch (error) {
              if (!text.includes("<!--")) throw error;
            }
            proseComments = scanSlashComments(text, {
              language,
              regexes,
              jsx: /\.[jt]sx$/u.test(file),
              directives: baseline.directives,
            });
          } else {
            continue;
          }

          const measured = proseComments.length;
          if (Object.hasOwn(baseline.counts, file)) {
            const recorded = baseline.counts[file];
            if (measured > recorded) {
              ctx.report.violation({
                message: `Prose comment count in ${file} is ${measured}, exceeding baseline ${recorded}. ${DESTINATIONS}`,
                file,
                fix: DESTINATIONS,
              });
            } else if (measured < recorded) {
              ctx.report.info({
                message: `Prose comment count in ${file} fell to ${measured} (baseline ${recorded}); lower its entry in ${BASELINE_PATH}`,
                file,
              });
            }
          } else if (measured > 0) {
            for (const comment of proseComments) {
              ctx.report.violation({
                message: `Prose comment in ${file} at line ${comment.line} (baseline 0). ${DESTINATIONS}`,
                file,
                line: comment.line,
                fix: DESTINATIONS,
              });
            }
          }
        }

        for (const [listedPath, recorded] of Object.entries(baseline.counts)) {
          if (scopedSet.has(listedPath)) continue;
          let exists = true;
          try {
            await ctx.readFile(listedPath);
          } catch {
            exists = false;
          }
          if (!exists) {
            ctx.report.info({
              message: `Baseline entry ${listedPath} (baseline ${recorded}) no longer exists; remove it from ${BASELINE_PATH}`,
              file: BASELINE_PATH,
            });
          }
        }
      },
    },
    "workaround-adr-valid": {
      description: "Workaround ADRs carry no rules, cite ADR 0021, and scope one existing file or folder",
      async check(ctx) {
        const adrFiles = (await ctx.glob(".archgate/adrs/*.md")).sort();
        for (const adrFile of adrFiles) {
          const parsed = await ctx.readYAML(adrFile);
          const frontmatter = parsed.frontmatter;
          if (frontmatter?.domain !== "workaround") continue;

          if (frontmatter.rules !== false) {
            ctx.report.violation({
              message: "Workaround ADR must set `rules: false` (it carries no rule of its own)",
              file: adrFile,
              fix: "Set `rules: false` in frontmatter and remove any companion .rules.ts file",
            });
          }

          const companion = adrFile.replace(/\.md$/u, ".rules.ts");
          let hasCompanion = true;
          try {
            await ctx.readFile(companion);
          } catch {
            hasCompanion = false;
          }
          if (hasCompanion) {
            ctx.report.violation({
              message: `Workaround ADR must not have a companion rule file (${companion})`,
              file: adrFile,
              fix: `Delete ${companion} and keep \`rules: false\``,
            });
          }

          const rawText = await ctx.readFile(adrFile);
          if (firstBodyLine(rawText) !== WORKAROUND_SOURCE) {
            ctx.report.violation({
              message: `Workaround ADR first body line must be \`${WORKAROUND_SOURCE}\``,
              file: adrFile,
              fix: `Set the first body line directly under frontmatter to \`${WORKAROUND_SOURCE}\``,
            });
          }

          const files = frontmatter.files;
          if (
            !Array.isArray(files) ||
            files.length !== 1 ||
            typeof files[0] !== "string" ||
            !isSingleFileOrFolderScope(files[0])
          ) {
            ctx.report.violation({
              message: "Workaround ADR `files` scope must name exactly one file or one folder",
              file: adrFile,
              fix: 'Set `files` to one repo-relative file path (e.g. `["src/file.ts"]`) or one folder glob (e.g. `["src/dir/**"]`)',
            });
            continue;
          }

          const matched = await ctx.glob(files[0]);
          if (matched.length === 0) {
            ctx.report.violation({
              message: `Workaround ADR scope "${files[0]}" matches no existing file in the repository`,
              file: adrFile,
              fix: "Point `files` at an existing file or folder (`dir/**`), or retire this workaround ADR",
            });
          }
        }
      },
    },
  },
} satisfies RuleSet;
