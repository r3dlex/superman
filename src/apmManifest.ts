import { nonEmptyText } from "./core/json.ts";

export const APM_MANIFEST_PATH = "apm.yml";
export const APM_LOCKFILE_PATH = "apm.lock.yaml";

const ALLOWED_APM_MANIFEST_KEYS = new Set(["name", "version", "description", "author", "license"]);
const FORBIDDEN_APM_DEPENDENCY_KEYS = new Set(["dependencies", "devDependencies", "dev_dependencies"]);
const ALLOWED_ROOT_LOCK_KEYS = new Set(["lockfile_version", "dependencies", "apm_version"]);
const RESERVED_YAML_WORDS = new Set([
  "true",
  "false",
  "null",
  "~",
  "yes",
  "no",
  "on",
  "off",
  ".inf",
  "+.inf",
  "-.inf",
  ".nan",
]);
const SPECIAL_YAML_CHAR_SET = new Set([
  ",",
  "\\",
  ":",
  "#",
  "[",
  "]",
  "{",
  "}",
  "&",
  "*",
  "!",
  "|",
  ">",
  "'",
  '"',
  "%",
  "@",
  "`",
]);
const FLOW_OR_QUOTE_CHARS = new Set(["[", "]", "{", "}", '"']);
const INDICATOR_PREFIX_CHARS = new Set(["&", "*", "!"]);

export type StrictSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
};

export type ApmManifestInput = {
  name?: string;
  version: string;
  description: string;
  author: string;
  license?: string;
};

export type ExpectedApmMetadata = {
  version: string;
  description?: string;
  author?: string;
};

type ValidatedApmManifest = {
  name: string;
  version: string;
  description: string;
  author: string;
  license: string;
};

export type ApmManifestValidation =
  { ok: true; version: string; manifest: ValidatedApmManifest; issues: [] } | { ok: false; issues: string[] };

export type RootApmLockfileValidation =
  { ok: true; lockfileVersion: string; apmVersion?: string; issues: [] } | { ok: false; issues: string[] };

type FlatYamlResult =
  { ok: true; value: Record<string, unknown> } | { ok: false; notMapping: boolean; message: string };

export function isPositiveIntVersionString(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d*$/u.test(value);
}

export function parseStrictSemver(value: unknown): StrictSemver | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u.exec(value);
  if (!match) return undefined;
  const prerelease = match[4];
  if (prerelease !== undefined) {
    for (const part of prerelease.split(".")) {
      if (/^\d+$/u.test(part) && part.length > 1 && part.startsWith("0")) return undefined;
    }
  }
  return prerelease === undefined
    ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
    : { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease };
}

function isAsciiControlChar(ch: string): boolean {
  const code = ch.codePointAt(0) as number;
  return code < 0x20 || code === 0x7f;
}

function hasSpecialYamlChars(value: string): boolean {
  if (value.startsWith("-") || value.startsWith("?")) return true;
  for (const ch of value) {
    if (isAsciiControlChar(ch) || SPECIAL_YAML_CHAR_SET.has(ch)) return true;
  }
  return false;
}

function isReservedYamlScalar(token: string): boolean {
  return RESERVED_YAML_WORDS.has(token.toLowerCase()) || Number.isFinite(Number(token));
}

function needsYamlQuotes(value: string): boolean {
  return value.trim() !== value || hasSpecialYamlChars(value) || isReservedYamlScalar(value);
}

function formatYamlScalar(value: string): string {
  return needsYamlQuotes(value) ? JSON.stringify(value) : value;
}

export function renderApmManifest(input: ApmManifestInput): string {
  const name = input.name ?? "superman";
  const license = input.license ?? "MIT";
  return [
    `name: ${formatYamlScalar(name)}`,
    `version: ${JSON.stringify(input.version)}`,
    `description: ${formatYamlScalar(input.description)}`,
    `author: ${formatYamlScalar(input.author)}`,
    `license: ${formatYamlScalar(license)}`,
    "",
  ].join("\n");
}

function stepQuotedYamlChar(
  chars: readonly string[],
  pos: number,
  quote: '"' | "'",
): { chunk: string; skipNext: boolean; closed: boolean } | undefined {
  const ch = chars[pos] as string;
  if (quote === '"') {
    if (ch === "\\") {
      const escaped = chars[pos + 1];
      if (escaped === undefined) return undefined;
      return { chunk: escaped === "\n" ? "" : `\\${escaped}`, skipNext: true, closed: false };
    }
    if (ch === "\n") return { chunk: "\\n", skipNext: false, closed: false };
    return { chunk: ch, skipNext: false, closed: ch === '"' };
  }
  if (ch === "'" && chars[pos + 1] === "'") {
    return { chunk: "''", skipNext: true, closed: false };
  }
  return { chunk: ch, skipNext: false, closed: ch === "'" };
}

function isHorizontalSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t";
}

function isTopKey(key: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/u.test(key);
}

function isChildKey(key: string): boolean {
  return /^[A-Za-z0-9_./-]+$/u.test(key);
}

function isScalarStartPrefix(current: string): boolean {
  if (!isHorizontalSpace(current.at(-1))) return false;
  let rest = current.trim();
  if (rest === "-") return true;
  if (rest.startsWith("-") && isHorizontalSpace(rest[1])) {
    rest = rest.slice(1).trimStart();
  }
  return rest.endsWith(":") && isChildKey(rest.slice(0, -1).trimEnd());
}

function detectQuoteStart(current: string, ch: string): '"' | "'" | undefined {
  return (ch === '"' || ch === "'") && isScalarStartPrefix(current) ? ch : undefined;
}

function splitLogicalYamlLines(raw: string): { ok: true; lines: string[] } | { ok: false; message: string } {
  const chars = Array.from(raw.replaceAll("\r\n", "\n").replaceAll("\r", "\n"));
  const lines: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let skipNext = false;
  for (const [pos, ch] of chars.entries()) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (quote !== undefined) {
      const step = stepQuotedYamlChar(chars, pos, quote);
      if (!step) return { ok: false, message: "unterminated escape in double-quoted scalar" };
      current += step.chunk;
      skipNext = step.skipNext;
      quote = step.closed ? undefined : quote;
      continue;
    }
    if (ch === "\n") {
      lines.push(current);
      current = "";
    } else {
      quote = detectQuoteStart(current, ch);
      current += ch;
    }
  }
  if (quote !== undefined) return { ok: false, message: "unclosed quoted scalar" };
  lines.push(current);
  return { ok: true, lines };
}

function splitClosedQuotedLiteral(
  rest: string,
  quote: '"' | "'",
): { ok: true; body: string; tail: string } | { ok: false; message: string } {
  const chars = Array.from(rest);
  let body = "";
  let skipNext = false;
  for (const [pos] of chars.entries()) {
    if (pos === 0) continue;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    const step = stepQuotedYamlChar(chars, pos, quote);
    if (!step) return { ok: false, message: "unterminated escape in double-quoted scalar" };
    if (step.closed) return { ok: true, body, tail: chars.slice(pos + 1).join("") };
    body += step.chunk;
    skipNext = step.skipNext;
  }
  return { ok: false, message: "unclosed quoted scalar" };
}

function isAllowedQuotedTail(tail: string): boolean {
  return tail.length === 0 || (isHorizontalSpace(tail[0]) && tail.trimStart().startsWith("#"));
}

export function parseQuotedYamlScalar(rest: string): { ok: true; value: string } | { ok: false; message: string } {
  const quote = rest[0] as '"' | "'";
  const lit = splitClosedQuotedLiteral(rest, quote);
  if (!lit.ok) return lit;
  const { body, tail } = lit;
  if (quote === '"') {
    if (!isAllowedQuotedTail(tail)) return { ok: false, message: "malformed double-quoted scalar" };
    try {
      return { ok: true, value: JSON.parse(`"${body}"`) as string };
    } catch {
      return { ok: false, message: "invalid escape sequence in double-quoted scalar" };
    }
  }
  if (!isAllowedQuotedTail(tail)) return { ok: false, message: "malformed single-quoted scalar" };
  return { ok: true, value: body.replaceAll("''", "'") };
}

function hasForbiddenUnquotedConstruct(value: string): boolean {
  if (value.startsWith("|") || value.startsWith(">") || value.includes(": ")) return true;
  const chars = Array.from(value);
  for (const [idx, ch] of chars.entries()) {
    if (isAsciiControlChar(ch) || FLOW_OR_QUOTE_CHARS.has(ch)) return true;
    if (INDICATOR_PREFIX_CHARS.has(ch) && (idx === 0 || isHorizontalSpace(chars[idx - 1]))) return true;
  }
  return false;
}

function stripUnquotedInlineComment(rest: string): string {
  const chars = Array.from(rest);
  for (const [idx, ch] of chars.entries()) {
    if (ch === "#" && isHorizontalSpace(chars[idx - 1])) {
      return chars.slice(0, idx).join("").trimEnd();
    }
  }
  return rest;
}

function parseInlineYamlValue(rest: string): { ok: true; value: unknown } | { ok: false; message: string } {
  if (rest.startsWith('"') || rest.startsWith("'")) return parseQuotedYamlScalar(rest);
  const uncommented = stripUnquotedInlineComment(rest);
  if (uncommented === "[]") return { ok: true, value: [] };
  if (uncommented === "{}") return { ok: true, value: {} };
  if (hasForbiddenUnquotedConstruct(uncommented)) {
    return { ok: false, message: `unsupported YAML construct in "${uncommented}"` };
  }
  if (isReservedYamlScalar(uncommented)) return { ok: true, value: null };
  return { ok: true, value: uncommented };
}

function splitKeyColonLine(
  line: string,
  validKey: (key: string) => boolean,
): { key: string; rest: string } | undefined {
  const [rawKey, ...restParts] = line.split(":");
  if (restParts.length === 0) return undefined;
  const key = (rawKey as string).trimEnd();
  if (!validKey(key)) return undefined;
  const afterColon = restParts.join(":");
  if (afterColon.length > 0 && !isHorizontalSpace(afterColon[0])) return undefined;
  return { key, rest: afterColon.trim() };
}

function validateIndentedPayload(payload: string): { ok: true } | { ok: false; message: string } {
  if (payload.startsWith("#")) return { ok: true };
  const parsed = parseInlineYamlValue(payload);
  return parsed.ok ? { ok: true } : parsed;
}

function validateIndentedLine(trimmed: string): { ok: true } | { ok: false; message: string } {
  if (trimmed === "-" || trimmed.startsWith("- ")) {
    const item = trimmed.slice(1).trim();
    const childEntry = splitKeyColonLine(item, isChildKey);
    return validateIndentedPayload(childEntry ? childEntry.rest : item);
  }
  const mapEntry = splitKeyColonLine(trimmed, isChildKey);
  if (!mapEntry) return { ok: false, message: "invalid nested YAML block" };
  return validateIndentedPayload(mapEntry.rest);
}

function parseIndentedBlock(
  blockLines: readonly string[],
): { ok: true; value: unknown } | { ok: false; message: string } {
  const trimmed = blockLines.map((line) => line.trim());
  for (const line of trimmed) {
    const checked = validateIndentedLine(line);
    if (!checked.ok) return checked;
  }
  const isSeq = (trimmed[0] as string).startsWith("-");
  return { ok: true, value: isSeq ? trimmed : {} };
}

function hasTabIndentation(line: string): boolean {
  for (const ch of line) {
    if (ch === "\t") return true;
    if (ch !== " ") return false;
  }
  return false;
}

function filterActiveYamlLines(
  rawLines: readonly string[],
): { ok: true; lines: string[] } | { ok: false; message: string } {
  const active: string[] = [];
  for (const line of rawLines) {
    if (hasTabIndentation(line)) return { ok: false, message: "tab indentation is not valid YAML" };
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    if (trimmed === "---" || trimmed === "..." || trimmed.startsWith("%")) {
      return { ok: false, message: "YAML directives and multi-document markers are unsupported" };
    }
    active.push(line);
  }
  return { ok: true, lines: active };
}

function collectIndentedBlock(lines: readonly string[], startIndex: number): string[] {
  const block: string[] = [];
  for (const candidate of lines.slice(startIndex)) {
    if (!candidate.startsWith("  ")) break;
    block.push(candidate);
  }
  return block;
}

function consumeMappingEntry(
  lines: readonly string[],
  index: number,
  obj: Record<string, unknown>,
): { ok: true; skip: number } | { ok: false; notMapping: boolean; message: string } {
  const line = lines[index] as string;
  if (line.startsWith(" ")) return { ok: false, notMapping: false, message: "unexpected indentation" };
  const entry = splitKeyColonLine(line, isTopKey);
  if (!entry) {
    return { ok: false, notMapping: index === 0 && !line.includes(":"), message: `invalid mapping entry "${line}"` };
  }
  const { key, rest } = entry;
  if (Object.hasOwn(obj, key)) return { ok: false, notMapping: false, message: `duplicate key "${key}"` };
  if (rest.length > 0 && !rest.startsWith("#")) {
    const parsedVal = parseInlineYamlValue(rest);
    if (!parsedVal.ok) return { ok: false, notMapping: false, message: parsedVal.message };
    obj[key] = parsedVal.value;
    return { ok: true, skip: 0 };
  }
  const block = collectIndentedBlock(lines, index + 1);
  if (block.length === 0) {
    obj[key] = null;
    return { ok: true, skip: 0 };
  }
  const parsedBlock = parseIndentedBlock(block);
  if (!parsedBlock.ok) return { ok: false, notMapping: false, message: parsedBlock.message };
  obj[key] = parsedBlock.value;
  return { ok: true, skip: block.length };
}

function parseFlatYamlMapping(rawYamlText: string): FlatYamlResult {
  const split = splitLogicalYamlLines(rawYamlText);
  if (!split.ok) return { ok: false, notMapping: false, message: split.message };
  const filtered = filterActiveYamlLines(split.lines);
  if (!filtered.ok) return { ok: false, notMapping: false, message: filtered.message };
  const { lines } = filtered;
  const first = lines[0];
  if (!first || first.startsWith("- ")) {
    return { ok: false, notMapping: true, message: "document is not a YAML mapping" };
  }
  if (first.startsWith("[")) {
    return { ok: false, notMapping: first.trimEnd().endsWith("]"), message: "flow sequence is not a YAML mapping" };
  }
  const obj = Object.create(null) as Record<string, unknown>;
  let skipRemaining = 0;
  for (const [idx] of lines.entries()) {
    if (skipRemaining > 0) {
      skipRemaining -= 1;
      continue;
    }
    const step = consumeMappingEntry(lines, idx, obj);
    if (!step.ok) return step;
    skipRemaining = step.skip;
  }
  return { ok: true, value: obj };
}

function checkApmManifestKeys(obj: Record<string, unknown>, issues: string[]): void {
  let reportedDependencies = false;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_APM_DEPENDENCY_KEYS.has(key)) {
      if (!reportedDependencies) {
        issues.push("apm.yml must remain metadata-only and cannot declare dependencies or devDependencies");
        reportedDependencies = true;
      }
    } else if (!ALLOWED_APM_MANIFEST_KEYS.has(key)) {
      issues.push(`apm.yml has unsupported non-metadata field "${key}"`);
    }
  }
}

function checkExpectedApmMetadata(
  fields: { versionValid: boolean; version: string; description?: string; author?: string },
  expected: ExpectedApmMetadata,
  issues: string[],
): void {
  if (fields.versionValid && fields.version !== expected.version) {
    issues.push(`apm.yml version "${fields.version}" disagrees with plugin.json "${expected.version}"`);
  }
  if (fields.description && expected.description !== undefined && fields.description !== expected.description) {
    issues.push("apm.yml description disagrees with plugin.json description");
  }
  if (fields.author && expected.author !== undefined && fields.author !== expected.author) {
    issues.push("apm.yml author disagrees with plugin.json author.name");
  }
}

export function validateApmManifest(rawYamlText: string, expected?: ExpectedApmMetadata): ApmManifestValidation {
  const parsed = parseFlatYamlMapping(rawYamlText);
  if (!parsed.ok) {
    return {
      ok: false,
      issues: [parsed.notMapping ? "apm.yml must be a YAML mapping" : `apm.yml is invalid YAML: ${parsed.message}`],
    };
  }
  const obj = parsed.value;
  const issues: string[] = [];
  checkApmManifestKeys(obj, issues);
  if (obj.name !== "superman") issues.push('apm.yml name must be "superman"');
  const versionValid = parseStrictSemver(obj.version) !== undefined;
  if (!versionValid) issues.push("apm.yml version must be a valid SemVer string");
  const description = nonEmptyText(obj.description);
  if (!description) issues.push("apm.yml description must be a non-empty string");
  const author = nonEmptyText(obj.author);
  if (!author) issues.push("apm.yml author must be a non-empty string");
  if (obj.license !== "MIT") issues.push('apm.yml license must be "MIT"');

  if (expected) {
    checkExpectedApmMetadata({ versionValid, version: String(obj.version), description, author }, expected, issues);
  }
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    version: obj.version as string,
    manifest: {
      name: "superman",
      version: obj.version as string,
      description: description as string,
      author: author as string,
      license: "MIT",
    },
    issues: [],
  };
}

function extractVersionLineSuffix(afterColon: string): string | undefined {
  const trimmed = afterColon.trimStart();
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const lit = splitClosedQuotedLiteral(trimmed, trimmed[0] as '"' | "'");
    return lit.ok ? lit.tail : undefined;
  }
  const bareValue = stripUnquotedInlineComment(trimmed).trimEnd();
  return trimmed.slice(bareValue.length);
}

function replaceSingleVersionLine(raw: string, nextVersion: string): string {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.replaceAll("\r\n", "\n").split("\n");
  const versionLineIndices: number[] = [];
  for (const [idx, line] of lines.entries()) {
    if (line.startsWith("version:")) versionLineIndices.push(idx);
  }
  if (versionLineIndices.length !== 1) return raw;
  const targetIdx = versionLineIndices[0] as number;
  const origLine = lines[targetIdx] as string;
  const suffix = extractVersionLineSuffix(origLine.slice("version:".length));
  if (suffix === undefined) return raw;
  lines[targetIdx] = `version: ${JSON.stringify(nextVersion)}${suffix}`;
  return lines.join(eol);
}

export function replaceApmManifestVersion(raw: string, nextVersion: string): string {
  const before = validateApmManifest(raw);
  const candidate = replaceSingleVersionLine(raw, nextVersion);
  if (!before.ok) return candidate;
  const after = validateApmManifest(candidate, {
    version: nextVersion,
    description: before.manifest.description,
    author: before.manifest.author,
  });
  return after.ok ? candidate : renderApmManifest({ ...before.manifest, version: nextVersion });
}

export function validateRootApmLockfile(rawYamlText: string): RootApmLockfileValidation {
  const parsed = parseFlatYamlMapping(rawYamlText);
  if (!parsed.ok) {
    return {
      ok: false,
      issues: [
        parsed.notMapping ? "apm.lock.yaml must be a YAML mapping" : `apm.lock.yaml is invalid YAML: ${parsed.message}`,
      ],
    };
  }
  const obj = parsed.value;
  const issues: string[] = [];
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_ROOT_LOCK_KEYS.has(key)) issues.push(`apm.lock.yaml has unsupported top-level field "${key}"`);
  }
  const lockVer = obj.lockfile_version;
  if (!isPositiveIntVersionString(lockVer)) {
    issues.push("apm.lock.yaml lockfile_version must be a quoted positive integer version string");
  }
  const apmVer = obj.apm_version;
  if (apmVer !== undefined && !parseStrictSemver(apmVer)) {
    issues.push("apm.lock.yaml apm_version must be a valid SemVer string");
  }
  if (!Array.isArray(obj.dependencies)) {
    issues.push("apm.lock.yaml dependencies must be an array");
  } else if (obj.dependencies.length > 0) {
    issues.push("apm.lock.yaml must record zero dependencies for metadata-only apm.yml");
  }

  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    lockfileVersion: lockVer as string,
    ...(apmVer !== undefined ? { apmVersion: apmVer as string } : {}),
    issues: [],
  };
}
