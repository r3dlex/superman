/**
 * Pure TypeScript parser for Python repository configuration (`pyproject.toml`,
 * `setup.cfg`, `pytest.ini`, `tox.ini`), extracting configured `pythonpath`
 * roots and `python_files` test patterns while failing closed on malformed or
 * unsupported/dynamic build or pytest options (spec §5.7, SUP-001, SUP-003).
 */
import { escapeRegex } from "../remote.ts";
import { normalizeRepoPath } from "./forceFull.ts";

export const DEFAULT_PYTHON_TEST_PATTERNS: readonly string[] = ["test_*.py", "*_test.py"];

const UNSUPPORTED_PYTEST_CONFIGS = new Set([".pytest.ini", "pytest.toml", ".pytest.toml"]);

const UNSUPPORTED_ADDOPTS = new Set([
  "--doctest-modules",
  "--doctest-glob",
  "--pyargs",
  "--config-file",
  "--testmon",
  "--confcutdir",
  "--rootdir",
  "--import-mode",
  "--override-ini",
]);

export type PythonConfigResult = { ok: true; roots: string[]; pythonFiles: string[] } | { ok: false; reason: string };

type TomlEntry = { section: string; key: string; value: string };
type TomlQuoteState = { quote: "'" | '"' | null; triple: boolean };

type PytestOptionsBucket = {
  roots: Set<string>;
  pythonFiles: string[];
};

function splitWhitespaceTokens(items: readonly string[]): string[] {
  return items.flatMap((entry) => entry.split(/\s/u)).filter(Boolean);
}

function normalizePythonFilePattern(pattern: string): string {
  const cleaned = normalizeRepoPath(pattern);
  return cleaned.startsWith("**/") ? cleaned.slice(3) : cleaned;
}

function translateFnmatchClass(pattern: string, start: number): { regex: string; nextIdx: number } {
  let idx = start + 1;
  const negate = pattern[idx] === "!";
  if (negate) idx += 1;
  // A `]` directly after `[` or `[!` is class content, so the close search always starts one past it.
  const closeIdx = pattern.indexOf("]", idx + 1);
  if (closeIdx === -1) return { regex: "\\[", nextIdx: start };
  // `normalizePythonFilePattern` already turns every backslash into `/`, so the class body has none left.
  const raw = pattern.slice(idx, closeIdx);
  // Every member becomes its own code-point escape, so class syntax (leading `^`, any `]`) cannot leak in.
  // `-` stays literal so fnmatch ranges like `[0-9]` keep their meaning.
  const safe = [...raw].map((ch) => (ch === "-" ? "-" : `\\u{${(ch.codePointAt(0) as number).toString(16)}}`)).join("");
  return { regex: `[${negate ? "^" : ""}${safe}]`, nextIdx: closeIdx };
}

function translateFnmatch(pattern: string): string {
  const chars = pattern.split("");
  let out = "";
  let skip = 0;
  for (const [index, ch] of chars.entries()) {
    if (skip > 0) {
      skip -= 1;
      continue;
    }
    if (ch === "*") out += ".*";
    else if (ch === "?") out += ".";
    else if (ch === "[") {
      const cls = translateFnmatchClass(pattern, index);
      out += cls.regex;
      skip = cls.nextIdx - index;
    } else {
      out += escapeRegex(ch);
    }
  }
  return out;
}

function compilePythonFilePattern(pattern: string): RegExp | null {
  const normalized = normalizePythonFilePattern(pattern);
  const anchored = normalized.includes("/");
  const body = translateFnmatch(normalized);
  try {
    return new RegExp(anchored ? `^(?:.*/)?${body}$` : `^${body}$`, "u");
  } catch {
    return null;
  }
}

/** Matches a repo-relative file path against a pytest `python_files` `fnmatch_ex` pattern. */
export function matchesPythonFilePattern(pattern: string, file: string): boolean {
  const normalized = normalizePythonFilePattern(pattern);
  const target = normalized.includes("/") ? file : (file.split("/").at(-1) as string);
  return (compilePythonFilePattern(pattern) as RegExp).test(target);
}

function validatePythonFilePatterns(patterns: readonly string[], sourceFile: string): string | undefined {
  for (const pat of patterns) {
    if (compilePythonFilePattern(pat) === null) return `unsupported python_files pattern '${pat}' in ${sourceFile}`;
  }
  return undefined;
}

function shlexSplitOne(raw: string): { ok: true; tokens: string[] } | { ok: false; reason: string } {
  const chars = [...raw];
  const tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  let skip = 0;
  for (const [index, ch] of chars.entries()) {
    if (skip > 0) {
      skip -= 1;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        const next = chars[index + 1];
        if (next === undefined) return { ok: false, reason: "unterminated escape in addopts" };
        current += next === '"' || next === "\\" ? next : `\\${next}`;
        skip = 1;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (/\s/u.test(ch)) {
      if (hasToken || current !== "") {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\") {
      const next = chars[index + 1];
      if (next === undefined) return { ok: false, reason: "unterminated escape in addopts" };
      current += next;
      skip = 1;
      continue;
    }
    current += ch;
  }
  if (quote !== null) return { ok: false, reason: "unterminated quote in addopts" };
  if (hasToken || current !== "") tokens.push(current);
  return { ok: true, tokens };
}

function checkAddoptsStrings(items: readonly string[], sourceFile: string): string | undefined {
  const tokens: string[] = [];
  for (const item of items) {
    const split = shlexSplitOne(item);
    if (!split.ok) return `${split.reason} in ${sourceFile}`;
    if (split.tokens.includes("")) return `empty pytest addopts token in ${sourceFile}`;
    tokens.push(...split.tokens);
  }
  return checkAddoptsTokens(tokens, sourceFile);
}

function validateSafeRoot(raw: string, sourceFile: string): { ok: true; root: string } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  const normalized = normalizeRepoPath(trimmed).replace(/\/$/u, "");
  if (
    normalized.startsWith("/") ||
    normalized.startsWith("~") ||
    /^[A-Za-z]:/u.test(normalized) ||
    trimmed.includes("$") ||
    trimmed.includes("{") ||
    trimmed.includes("}") ||
    trimmed.includes("%(")
  ) {
    return { ok: false, reason: `unsupported dynamic or absolute pythonpath '${trimmed}' in ${sourceFile}` };
  }
  if (normalized === ".." || normalized.startsWith("../")) {
    return { ok: false, reason: `unsafe parent pythonpath '${trimmed}' in ${sourceFile}` };
  }
  return { ok: true, root: normalized };
}

/** Validates pytest option tokens (addopts or gates.test argv) and fails closed on unsupported flags. */
export function checkAddoptsTokens(tokens: readonly string[], sourceFile: string): string | undefined {
  for (const [index, token] of tokens.entries()) {
    const flag = token.includes("=") ? (token.split("=")[0] as string) : token;
    if (UNSUPPORTED_ADDOPTS.has(flag) || flag.startsWith("--testmon")) {
      return `unsupported pytest addopts '${token}' in ${sourceFile}`;
    }
    if (token === "-p") {
      if (!tokens[index + 1]?.startsWith("no:")) return `unsupported pytest plugin flag '${token}' in ${sourceFile}`;
      continue;
    }
    if (token.startsWith("-p")) {
      if (!token.startsWith("-pno:")) return `unsupported pytest plugin flag '${token}' in ${sourceFile}`;
      continue;
    }
    if (token.startsWith("-") && !token.startsWith("--") && /[cop]/u.test(token)) {
      return `unsupported pytest addopts '${token}' in ${sourceFile}`;
    }
  }
  return undefined;
}

/** Walks characters of a TOML snippet tracking single/double and triple-quoted strings plus escapes. */
function walkTomlText(
  text: string,
  onChar: (ch: string, inQuote: boolean, index: number) => boolean | undefined,
  initialState?: TomlQuoteState,
): TomlQuoteState {
  const chars = [...text];
  const state: TomlQuoteState = initialState
    ? { quote: initialState.quote, triple: initialState.triple }
    : { quote: null, triple: false };
  let skip = 0;
  for (const [index, ch] of chars.entries()) {
    if (skip > 0) {
      onChar(ch, true, index);
      skip -= 1;
      continue;
    }
    if (state.quote) {
      onChar(ch, true, index);
      if (state.quote === '"' && ch === "\\") {
        skip = 1;
      } else if (state.triple) {
        if (ch === state.quote && chars[index + 1] === state.quote && chars[index + 2] === state.quote) {
          state.quote = null;
          state.triple = false;
          skip = 2;
        }
      } else if (ch === state.quote) {
        state.quote = null;
      }
      continue;
    }
    if (onChar(ch, false, index) === false) break;
    if (ch === '"' || ch === "'") {
      state.quote = ch;
      if (chars[index + 1] === ch && chars[index + 2] === ch) {
        state.triple = true;
        skip = 2;
      }
    }
  }
  return state;
}

function splitTopLevelCommas(raw: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let current = "";
  walkTomlText(raw, (ch, inQuote) => {
    if (!inQuote && ch === "{") depth += 1;
    else if (!inQuote && ch === "}") depth -= 1;
    if (!inQuote && ch === "," && depth === 0) {
      items.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
    return undefined;
  });
  const tail = current.trim();
  if (tail) items.push(tail);
  return items;
}

const TOML_BASIC_ESCAPES = new Map<string, string>([
  ["\\", "\\"],
  ['"', '"'],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);

const UNSUPPORTED_HATCH_SECTIONS = new Set([
  "tool.hatch.build.targets.wheel.sources",
  "tool.hatch.build.targets.sdist.sources",
  "tool.hatch.build.targets.wheel.force-include",
  "tool.hatch.build.targets.sdist.force-include",
]);

function parseTomlBasicInterior(interior: string, triple: boolean): string | undefined {
  const chars = [...interior];
  let out = "";
  let skip = 0;
  let quoteRun = 0;
  const limit = triple ? 3 : 1;
  for (const [index, ch] of chars.entries()) {
    if (skip > 0) {
      skip -= 1;
      continue;
    }
    if (ch === "\\") {
      quoteRun = 0;
      const next = chars[index + 1] as string;
      if (next === "\n") {
        skip = 1;
        continue;
      }
      const mapped = TOML_BASIC_ESCAPES.get(next);
      if (mapped === undefined) return undefined;
      out += mapped;
      skip = 1;
      continue;
    }
    quoteRun = ch === '"' ? quoteRun + 1 : 0;
    if (quoteRun >= limit) return undefined;
    out += ch;
  }
  return out;
}

/** Parses a single TOML basic, literal, or triple-quoted string token; returns undefined when malformed. */
export function parseTomlQuotedString(raw: string): string | undefined {
  if (raw.startsWith('"""')) {
    return raw.length >= 6 && raw.endsWith('"""') ? parseTomlBasicInterior(raw.slice(3, -3), true) : undefined;
  }
  if (raw.startsWith("'''")) {
    if (raw.length < 6 || !raw.endsWith("'''")) return undefined;
    const body = raw.slice(3, -3);
    return body.includes("'''") ? undefined : body;
  }
  if (raw[0] === '"') {
    return raw.length >= 2 && raw.endsWith('"') ? parseTomlBasicInterior(raw.slice(1, -1), false) : undefined;
  }
  if (raw[0] === "'") {
    if (raw.length < 2 || !raw.endsWith("'")) return undefined;
    const body = raw.slice(1, -1);
    return body.includes("'") ? undefined : body;
  }
  return undefined;
}

function parseTomlStringOrList(raw: string): string[] | undefined {
  const single = parseTomlQuotedString(raw);
  if (single !== undefined) return [single];
  if (!raw.startsWith("[")) return undefined;
  const out: string[] = [];
  for (const item of splitTopLevelCommas(raw.slice(1, -1))) {
    const parsed = parseTomlQuotedString(item);
    if (parsed === undefined) return undefined;
    out.push(parsed);
  }
  return out;
}

function parseTomlInlineTable(raw: string): Record<string, string> | undefined {
  if (!raw.startsWith("{")) return undefined;
  const result: Record<string, string> = {};
  for (const pair of splitTopLevelCommas(raw.slice(1, -1))) {
    const eq = pair.indexOf("=");
    if (eq <= 0) return undefined;
    const rawKey = pair.slice(0, eq).trim();
    const key = parseTomlQuotedString(rawKey) ?? rawKey;
    const val = parseTomlQuotedString(pair.slice(eq + 1).trim());
    if (val === undefined) return undefined;
    result[key] = val;
  }
  return result;
}

function splitTomlKeySegments(raw: string): string[] | undefined {
  const parts: string[] = [];
  let current = "";
  walkTomlText(raw, (ch, inQuote) => {
    if (!inQuote && ch === ".") {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
    return undefined;
  });
  parts.push(current.trim());
  const out: string[] = [];
  for (const part of parts) {
    // The TOML text scan already rejects unbalanced quotes, so a quoted segment always parses.
    if (part.includes('"') || part.includes("'")) {
      out.push(parseTomlQuotedString(part) as string);
    } else {
      if (!part) return undefined;
      out.push(part);
    }
  }
  return out;
}

function findTomlAssignmentEq(line: string): number {
  let eq = -1;
  walkTomlText(line, (ch, inQuote, index) => {
    if (!inQuote && ch === "=") {
      eq = index;
      return false;
    }
    return undefined;
  });
  return eq;
}

function applyRootsList(items: readonly string[], sourceFile: string, roots: Set<string>): string | undefined {
  for (const entry of items) {
    const checked = validateSafeRoot(entry, sourceFile);
    if (!checked.ok) return checked.reason;
    roots.add(checked.root);
  }
  return undefined;
}

function applyTomlPytestEntry(key: string, value: string, bucket: PytestOptionsBucket): string | undefined {
  if (key === "ini_options") return "unsupported nested ini_options in [tool.pytest] in pyproject.toml";
  if (key !== "pythonpath" && key !== "python_files" && key !== "addopts") return undefined;
  const items = parseTomlStringOrList(value);
  if (!items) return `unsupported non-literal ${key} in pyproject.toml`;
  if (key === "addopts") return checkAddoptsStrings(items, "pyproject.toml");
  const tokens = splitWhitespaceTokens(items);
  if (key === "pythonpath") return applyRootsList(tokens, "pyproject.toml", bucket.roots);
  const patErr = validatePythonFilePatterns(tokens, "pyproject.toml");
  if (patErr) return patErr;
  bucket.pythonFiles.push(...tokens);
  return undefined;
}

function applySetuptoolsEntry(
  section: string,
  key: string,
  value: string,
  buildRoots: Set<string>,
): string | undefined {
  if (section === "tool.setuptools.packages.find" && key === "where") {
    const items = parseTomlStringOrList(value);
    return items
      ? applyRootsList(items, "pyproject.toml", buildRoots)
      : "unsupported setuptools where in pyproject.toml";
  }
  if (section === "tool.setuptools.package-dir") {
    const pkg = parseTomlQuotedString(key) ?? key;
    if (pkg !== "") return `unsupported setuptools package-dir remapping '${pkg}' in pyproject.toml`;
    const dir = parseTomlQuotedString(value);
    if (dir === undefined) return "unsupported setuptools package-dir in pyproject.toml";
    return applyRootsList([dir], "pyproject.toml", buildRoots);
  }
  if (section !== "tool.setuptools" || key !== "package-dir") return undefined;
  const table = parseTomlInlineTable(value);
  if (!table) return "unsupported setuptools package-dir in pyproject.toml";
  for (const [pkg, dir] of Object.entries(table)) {
    if (pkg !== "") return `unsupported setuptools package-dir remapping '${pkg}' in pyproject.toml`;
    const checked = validateSafeRoot(dir, "pyproject.toml");
    if (!checked.ok) return checked.reason;
    buildRoots.add(checked.root);
  }
  return undefined;
}

function applyPoetryPackageTable(table: Record<string, string>, buildRoots: Set<string>): string | undefined {
  if (table.to) return "unsupported poetry package remapping in pyproject.toml";
  if (!table.from) return undefined;
  return applyRootsList([table.from], "pyproject.toml", buildRoots);
}

function applyPoetryEntry(section: string, key: string, value: string, buildRoots: Set<string>): string | undefined {
  if (section === "tool.poetry.packages") {
    if (key === "to") return "unsupported poetry package remapping in pyproject.toml";
    if (key !== "from") return undefined;
    const fromVal = parseTomlQuotedString(value);
    if (fromVal === undefined) return "unsupported poetry package from value in pyproject.toml";
    return applyRootsList([fromVal], "pyproject.toml", buildRoots);
  }
  if (section !== "tool.poetry" || key !== "packages") return undefined;
  if (!value.startsWith("[") || !value.endsWith("]")) return "unsupported poetry packages config in pyproject.toml";
  for (const item of splitTopLevelCommas(value.slice(1, -1))) {
    const table = parseTomlInlineTable(item);
    if (!table) return "unsupported poetry packages entry in pyproject.toml";
    const err = applyPoetryPackageTable(table, buildRoots);
    if (err) return err;
  }
  return undefined;
}

function applyPdmEntry(section: string, key: string, value: string, buildRoots: Set<string>): string | undefined {
  if (section.startsWith("tool.pdm.build.")) return "unsupported pdm build config in pyproject.toml";
  if (section !== "tool.pdm.build") return undefined;
  if (key === "package-dir") {
    const dir = parseTomlQuotedString(value);
    if (dir === undefined) return "unsupported pdm build package-dir in pyproject.toml";
    return applyRootsList([dir], "pyproject.toml", buildRoots);
  }
  if (key === "includes" || key === "source-includes" || key === "custom-config") {
    return `unsupported pdm build ${key} in pyproject.toml`;
  }
  return undefined;
}

const GUARDED_INLINE_EXACT = new Set([
  "tool",
  "project",
  "project.entry-points",
  "tool.poetry",
  "tool.poetry.plugins",
  "tool.hatch",
  "tool.pdm",
]);
const GUARDED_INLINE_PREFIXES = ["tool.pytest", "tool.setuptools", "tool.hatch.build", "tool.pdm.build"];

function isGuardedInlineTable(section: string, key: string): boolean {
  const full = section ? `${section}.${key}` : key;
  if (full === "tool.setuptools.package-dir") return false;
  return (
    GUARDED_INLINE_EXACT.has(full) ||
    GUARDED_INLINE_PREFIXES.some((prefix) => full === prefix || full.startsWith(`${prefix}.`))
  );
}

function applyTomlBuildEntry(entry: TomlEntry, buildRoots: Set<string>): string | undefined {
  const { section, key, value } = entry;
  if (
    section === "project.entry-points.pytest11" ||
    section === "tool.poetry.plugins.pytest11" ||
    ((section === "project.entry-points" || section === "tool.poetry.plugins") && key === "pytest11")
  ) {
    return "unsupported pytest11 plugin entry-point in pyproject.toml";
  }
  if (UNSUPPORTED_HATCH_SECTIONS.has(section)) {
    return `unsupported hatch build ${section.split(".").at(-1)} remapping in pyproject.toml`;
  }
  if (
    (section === "tool.hatch.build.targets.wheel" || section === "tool.hatch.build.targets.sdist") &&
    (key === "sources" || key === "force-include" || key === "packages")
  ) {
    return `unsupported hatch build ${key} remapping in pyproject.toml`;
  }
  const err =
    applySetuptoolsEntry(section, key, value, buildRoots) ??
    applyPoetryEntry(section, key, value, buildRoots) ??
    applyPdmEntry(section, key, value, buildRoots);
  if (err) return err;
  if (value.startsWith("{") && isGuardedInlineTable(section, key)) {
    return `unsupported inline table '${section ? `${section}.${key}` : key}' in pyproject.toml`;
  }
  return undefined;
}

type TomlCollector = {
  section: string;
  sections: Set<string>;
  pendingKey: string;
  pendingValue: string;
  depth: number;
  tripleQuote: "'" | '"' | null;
  entries: TomlEntry[];
};

function scanTomlLine(
  rawLine: string,
  tripleQuote: "'" | '"' | null,
): { cleaned: string; delta: number; endState: TomlQuoteState } {
  let cleaned = "";
  let delta = 0;
  const endState = walkTomlText(
    rawLine,
    (ch, inQuote) => {
      if (!inQuote && ch === "#") return false;
      cleaned += ch;
      if (!inQuote) {
        if (ch === "[" || ch === "{") delta += 1;
        else if (ch === "]" || ch === "}") delta -= 1;
      }
      return true;
    },
    tripleQuote ? { quote: tripleQuote, triple: true } : undefined,
  );
  return { cleaned, delta, endState };
}

function pushTomlEntry(col: TomlCollector, rawKey: string, value: string): string | undefined {
  const segs = splitTomlKeySegments(rawKey);
  if (!segs) return "malformed assignment in pyproject.toml";
  const leafKey = segs.at(-1) as string;
  const prefix = segs.slice(0, -1).join(".");
  const section = prefix ? (col.section ? `${col.section}.${prefix}` : prefix) : col.section;
  col.sections.add(section);
  col.entries.push({ section, key: leafKey, value });
  return undefined;
}

function stepTomlContinuation(
  col: TomlCollector,
  cleaned: string,
  delta: number,
  endState: TomlQuoteState,
): string | undefined {
  const joiner = col.tripleQuote ? "\n" : " ";
  col.pendingValue += `${joiner}${cleaned}`;
  col.tripleQuote = endState.quote;
  col.depth += delta;
  if (col.depth < 0) return "malformed brackets in pyproject.toml";
  if (col.depth === 0 && col.tripleQuote === null) {
    const err = pushTomlEntry(col, col.pendingKey, col.pendingValue.trim());
    col.pendingKey = "";
    col.pendingValue = "";
    return err;
  }
  return undefined;
}

function stepTomlLine(col: TomlCollector, rawLine: string): string | undefined {
  const { cleaned, delta, endState } = scanTomlLine(rawLine, col.tripleQuote);
  if (endState.quote !== null && !endState.triple) return "unterminated string in pyproject.toml";
  if (col.tripleQuote !== null || col.depth > 0) {
    return stepTomlContinuation(col, cleaned, delta, endState);
  }
  const line = cleaned.trim();
  if (!line) return undefined;
  if (line.startsWith("[")) {
    const isArray = line.startsWith("[[") && line.endsWith("]]");
    const isTable = !line.startsWith("[[") && line.endsWith("]");
    if (!isArray && !isTable) return "malformed section header in pyproject.toml";
    const segs = splitTomlKeySegments(isArray ? line.slice(2, -2) : line.slice(1, -1));
    if (!segs) return "malformed section header in pyproject.toml";
    col.section = segs.join(".");
    col.sections.add(col.section);
    return undefined;
  }
  const eq = findTomlAssignmentEq(line);
  if (eq === -1) return "malformed assignment in pyproject.toml";
  const key = line.slice(0, eq);
  const val = line.slice(eq + 1).trim();
  if (delta < 0) return "malformed brackets in pyproject.toml";
  if (delta > 0 || endState.quote !== null) {
    col.pendingKey = key;
    col.pendingValue = val;
    col.depth = delta;
    col.tripleQuote = endState.quote;
    return undefined;
  }
  return pushTomlEntry(col, key, val);
}

type ParsedPyproject =
  | {
      ok: true;
      hasPytestSection: boolean;
      pytestEntries: TomlEntry[];
    }
  | {
      ok: false;
      reason: string;
    };

function parsePyprojectToml(raw: string, buildRoots: Set<string>): ParsedPyproject {
  const col: TomlCollector = {
    section: "",
    sections: new Set(),
    pendingKey: "",
    pendingValue: "",
    depth: 0,
    tripleQuote: null,
    entries: [],
  };
  for (const rawLine of raw.split(/\r?\n/u)) {
    const err = stepTomlLine(col, rawLine);
    if (err) return { ok: false, reason: err };
  }
  if (col.depth !== 0 || col.tripleQuote !== null) {
    return { ok: false, reason: "unterminated array or table in pyproject.toml" };
  }
  const hasNativePytest = col.sections.has("tool.pytest");
  const hasIniPytest = col.sections.has("tool.pytest.ini_options");
  if (hasNativePytest && hasIniPytest) {
    return { ok: false, reason: "ambiguous [tool.pytest] and [tool.pytest.ini_options] in pyproject.toml" };
  }
  const pytestEntries: TomlEntry[] = [];
  for (const entry of col.entries) {
    if (entry.section === "tool.pytest" || entry.section === "tool.pytest.ini_options") {
      pytestEntries.push(entry);
    } else {
      const err = applyTomlBuildEntry(entry, buildRoots);
      if (err) return { ok: false, reason: err };
    }
  }
  return { ok: true, hasPytestSection: hasNativePytest || hasIniPytest, pytestEntries };
}

type IniSections = Map<string, Map<string, string[]>>;

function findIniDelimiter(line: string): number {
  return line.search(/[:=]/u);
}

function collectIniSections(
  raw: string,
  filename: string,
): { ok: true; sections: IniSections } | { ok: false; reason: string } {
  const sections: IniSections = new Map();
  let currentSecName = "";
  let currentSec: Map<string, string[]> | undefined;
  let currentValues: string[] | undefined;
  for (const rawLine of raw.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    if ((rawLine.startsWith(" ") || rawLine.startsWith("\t")) && currentValues) {
      currentValues.push(trimmed);
      continue;
    }
    if (trimmed.startsWith("[")) {
      if (!trimmed.endsWith("]")) return { ok: false, reason: `malformed section header in ${filename}` };
      currentSecName = trimmed.slice(1, -1).trim();
      currentSec = sections.get(currentSecName) ?? new Map<string, string[]>();
      sections.set(currentSecName, currentSec);
      currentValues = undefined;
      continue;
    }
    const delim = findIniDelimiter(trimmed);
    if (currentSecName === "options.package_dir" && filename === "setup.cfg" && delim < 0) {
      return { ok: false, reason: "unsupported setup.cfg package_dir entry" };
    }
    if (!currentSec || delim < 0) continue;
    const rawKey = trimmed.slice(0, delim).trim();
    const key = filename === "setup.cfg" ? rawKey.toLowerCase() : rawKey;
    const firstVal = trimmed.slice(delim + 1);
    currentValues = firstVal ? [firstVal] : [];
    currentSec.set(key, currentValues);
  }
  return { ok: true, sections };
}

function applyIniPytestSection(
  pytest: ReadonlyMap<string, string[]>,
  filename: string,
  bucket: PytestOptionsBucket,
): string | undefined {
  if (filename === "setup.cfg" || filename === "tox.ini") {
    for (const key of ["python_files", "addopts"]) {
      if ((pytest.get(key) ?? []).some((val) => val.includes("%("))) {
        return `unsupported INI interpolation in ${filename}`;
      }
    }
  }
  const splitVals = (key: string) => splitWhitespaceTokens(pytest.get(key) ?? []);
  const rootErr = applyRootsList(splitVals("pythonpath"), filename, bucket.roots);
  if (rootErr) return rootErr;
  const pyFiles = splitVals("python_files");
  const patErr = validatePythonFilePatterns(pyFiles, filename);
  if (patErr) return patErr;
  bucket.pythonFiles.push(...pyFiles);
  return checkAddoptsStrings(pytest.get("addopts") ?? [], filename);
}

function applySetupCfgPackageDir(lines: readonly string[], buildRoots: Set<string>): string | undefined {
  for (const line of lines) {
    const delim = findIniDelimiter(line);
    if (delim < 0) return "unsupported setup.cfg package_dir entry";
    const pkg = line.slice(0, delim).trim();
    if (pkg !== "") return `unsupported setup.cfg package_dir remapping '${pkg}'`;
    const checked = validateSafeRoot(line.slice(delim + 1), "setup.cfg");
    if (!checked.ok) return checked.reason;
    buildRoots.add(checked.root);
  }
  return undefined;
}

function applySetupCfgBuildSections(sections: IniSections, buildRoots: Set<string>): string | undefined {
  const entryPoints = sections.get("options.entry_points");
  if (entryPoints?.has("pytest11")) return "unsupported pytest11 plugin entry-point in setup.cfg";

  const pkgDirOpt = sections.get("options")?.get("package_dir");
  if (pkgDirOpt) {
    const err = applySetupCfgPackageDir(pkgDirOpt, buildRoots);
    if (err) return err;
  }

  const pkgDirSec = sections.get("options.package_dir");
  if (pkgDirSec) {
    for (const [pkg, vals] of pkgDirSec.entries()) {
      if (pkg !== "") return `unsupported setup.cfg package_dir remapping '${pkg}'`;
      const err = applyRootsList(vals, "setup.cfg", buildRoots);
      if (err) return err;
    }
  }

  const findWhere = sections.get("options.packages.find")?.get("where");
  if (findWhere) return applyRootsList(splitWhitespaceTokens(findWhere), "setup.cfg", buildRoots);
  return undefined;
}

async function readIniFile(
  filename: string,
  readFile: (path: string) => Promise<string | undefined>,
): Promise<{ ok: true; sections: IniSections } | { ok: false; reason: string }> {
  const raw = await readFile(filename);
  if (raw === undefined) return { ok: false, reason: `unreadable Python config: ${filename}` };
  return collectIniSections(raw, filename);
}

/** Parses root Python configuration files and detects `src/` layout safely (fail-closed). */
export async function parsePythonRepoConfig(
  files: readonly string[],
  readFile: (path: string) => Promise<string | undefined>,
): Promise<PythonConfigResult> {
  const unsupported = files.find((file) => UNSUPPORTED_PYTEST_CONFIGS.has(file.split("/").at(-1) as string));
  if (unsupported) return { ok: false, reason: `unsupported Python pytest config: ${unsupported}` };

  const nested = files.find(
    (file) =>
      file.endsWith("/pyproject.toml") ||
      file.endsWith("/setup.cfg") ||
      file.endsWith("/pytest.ini") ||
      file.endsWith("/tox.ini"),
  );
  if (nested) return { ok: false, reason: `unsupported nested Python project config: ${nested}` };

  const fileSet = new Set(files);
  const buildRoots = new Set<string>();
  const pytestBucket: PytestOptionsBucket = { roots: new Set<string>(), pythonFiles: [] };

  let parsedPyproject: Extract<ParsedPyproject, { ok: true }> | undefined;
  if (fileSet.has("pyproject.toml")) {
    const raw = await readFile("pyproject.toml");
    if (raw === undefined) return { ok: false, reason: "unreadable Python config: pyproject.toml" };
    const parsed = parsePyprojectToml(raw, buildRoots);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    parsedPyproject = parsed;
  }

  const iniMaps = new Map<string, IniSections>();
  for (const filename of ["pytest.ini", "tox.ini", "setup.cfg"]) {
    if (!fileSet.has(filename)) continue;
    const parsed = await readIniFile(filename, readFile);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    iniMaps.set(filename, parsed.sections);
  }

  const setupCfgSections = iniMaps.get("setup.cfg");
  if (setupCfgSections) {
    const err = applySetupCfgBuildSections(setupCfgSections, buildRoots);
    if (err) return { ok: false, reason: err };
  }

  // Real pytest config precedence: pytest.ini > pyproject.toml > tox.ini > setup.cfg
  const pytestIni = iniMaps.get("pytest.ini");
  if (pytestIni) {
    const sec = pytestIni.get("pytest");
    if (sec) {
      const err = applyIniPytestSection(sec, "pytest.ini", pytestBucket);
      if (err) return { ok: false, reason: err };
    }
  } else if (parsedPyproject?.hasPytestSection) {
    for (const entry of parsedPyproject.pytestEntries) {
      const err = applyTomlPytestEntry(entry.key, entry.value, pytestBucket);
      if (err) return { ok: false, reason: err };
    }
  } else if (iniMaps.get("tox.ini")?.has("pytest")) {
    const err = applyIniPytestSection(
      iniMaps.get("tox.ini")?.get("pytest") as Map<string, string[]>,
      "tox.ini",
      pytestBucket,
    );
    if (err) return { ok: false, reason: err };
  } else if (setupCfgSections?.has("tool:pytest")) {
    const err = applyIniPytestSection(
      setupCfgSections.get("tool:pytest") as Map<string, string[]>,
      "setup.cfg",
      pytestBucket,
    );
    if (err) return { ok: false, reason: err };
  }

  const roots = new Set<string>([...pytestBucket.roots, ...buildRoots]);
  if (files.some((f) => f.startsWith("src/") && f.endsWith(".py")) && !fileSet.has("src/__init__.py")) {
    roots.add("src");
  }
  roots.add("");

  const pythonFiles =
    pytestBucket.pythonFiles.length > 0 ? [...new Set(pytestBucket.pythonFiles)] : [...DEFAULT_PYTHON_TEST_PATTERNS];
  return { ok: true, roots: [...roots], pythonFiles };
}
