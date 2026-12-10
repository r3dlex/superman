import { createHash } from "node:crypto";
import { asObject, nonEmptyText } from "../json.ts";

/** A significant token of a TypeScript source: a word, a literal or a punctuator. */
export type SourceToken = { text: string; kind: "word" | "literal" | "punct"; start: number; end: number };

/** A unit a mutant's identity or enclosing selection binds to. */
export type SourceUnit = { kind: "function" | "statement"; start: number; end: number };

/** What a mutant's identity is computed from: source text, units, and line-start offsets. */
export type SourceShape = { source: string; units: SourceUnit[] | undefined; lineStarts: number[] };

/** One mutant location span (1-based line and column). */
export type MutantLocation = {
  start: { line: number; column: number };
  end: { line: number; column: number };
};

/** Change risk categories recognized by M06 scope selection. */
type ChangeCategory =
  | "source"
  | "test"
  | "fixture"
  | "dependency"
  | "runtime"
  | "policy"
  | "shared-contract"
  | "non-executable"
  | "unknown";

/** Broadening reasons when risk-affected selection cannot safely stay narrow. */
type BroadenedReason =
  | "dependency-change"
  | "runtime-change"
  | "policy-change"
  | "shared-contract-change"
  | "unknown-test-impact"
  | "unknown-fixture-impact"
  | "unknown-impact";

/** One enclosing function unit selected for narrower mutation. */
type EnclosingUnit = {
  file: string;
  kind: "function";
  startLine: number;
  endLine: number;
};

/** Input for risk-affected mutation scope selection. */
export type MutationScopeInput = {
  baseFiles: string[];
  candidateFiles: string[];
  changedPaths: string[];
  lane: "normal" | "slow" | "broad";
  testToSourceMap?: Record<string, string[]>;
  reverseImportGraph?: Record<string, string[]>;
  criticalModules?: { module: string; case: string }[];
  addedLinesByFile?: Record<string, number[]>;
  sourceByFile?: Record<string, string>;
};

/** Resolved mutation scope separating equivalent base/candidate files from new files. */
export type MutationScopePlan = {
  lane: "normal" | "slow" | "broad";
  existingFiles: string[];
  newFiles: string[];
  removedFiles: string[];
  selectors: string[];
  enclosingUnits: EnclosingUnit[];
  broadened: boolean;
  broadenedReasons: BroadenedReason[];
  categories: ChangeCategory[];
};

const REGEX_AFTER = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);

const NOT_A_FUNCTION_NAME = new Set([...REGEX_AFTER, "if", "for", "while", "switch", "catch", "with", "super"]);
const CONTINUES = new Set([
  "in",
  "instanceof",
  "as",
  "satisfies",
  "of",
  "else",
  "catch",
  "finally",
  "while",
  "extends",
  "implements",
  "from",
]);
const MODIFIERS = new Set([
  "async",
  "static",
  "get",
  "set",
  "public",
  "private",
  "protected",
  "readonly",
  "override",
  "accessor",
  "abstract",
  "declare",
  "export",
  "default",
]);
const STATEMENT_WORDS = new Set([
  "const",
  "let",
  "var",
  "if",
  "for",
  "while",
  "do",
  "try",
  "switch",
  "return",
  "throw",
  "break",
  "continue",
  "case",
  "default",
  "function",
  "class",
  "export",
  "import",
  "else",
]);
const TYPE_BEFORE = new Set([":", "|", "&", "<", ",", "(", "=>", "?", "[", "extends", "keyof", "typeof"]);

const UNSUPPORTED_SELECTOR = /[,?*[\]{}!:\\\r\n\0]/u;
const RANGE_SELECTOR = /^[^,?*[\]{}!:\\\r\n\0]+:\d+:\d+-\d+:\d+$/u;
const SAFE_GIT_REF = /^[A-Za-z0-9._/^~@{}-]+$/u;

const DEPENDENCY_FILES = new Set(["package.json", "pnpm-lock.yaml", ".npmrc", "deno.lock"]);
const RUNTIME_FILES = new Set([
  ".nvmrc",
  ".node-version",
  ".deno-version",
  "deno.json",
  "deno.jsonc",
  "superman.lock.json",
  ".superman/ci/tool-assets.json",
]);
const POLICY_FILES = new Set([
  "superman.config.json",
  "superman.ratchet.json",
  "stryker.config.json",
  "vitest.config.ts",
  "vitest.config.mts",
  "vitest.config.stryker.ts",
  "tsconfig.json",
  "biome.json",
  "knip.json",
  ".jscpd.json",
]);

function scanQuoted(source: string, start: number, quote: string, tokens: SourceToken[]): number | undefined {
  let end = start + 1;
  for (const _ of new Uint8Array(source.length)) {
    const ch = source[end];
    if (ch === quote) {
      const next = end + 1;
      tokens.push({ text: quote, kind: "literal", start, end: next });
      return next;
    }
    if (ch === "\n") return undefined;
    end += ch === "\\" ? 2 : 1;
  }
  return undefined;
}

const TEMPLATE_SEGMENT_RE = /(?:\\[\s\S]|[^\\`$]|\$(?!\{))*(?:`|\$\{)/uy;

function scanTemplateSegment(source: string, at: number, tokens: SourceToken[], open: string[]): number | undefined {
  TEMPLATE_SEGMENT_RE.lastIndex = at;
  const match = TEMPLATE_SEGMENT_RE.exec(source);
  if (!match) return undefined;
  const end = at + match[0].length;
  tokens.push({ text: "`", kind: "literal", start: at - 1, end });
  if (match[0].endsWith("${")) open.push("`");
  return end;
}

function scanRegexLiteral(source: string, start: number, tokens: SourceToken[], word: RegExp): number | undefined {
  let end = start + 1;
  let inClass = false;
  for (const _ of new Uint8Array(source.length)) {
    const ch = source[end];
    if (ch === "\n") return undefined;
    if (!inClass && ch === "/") {
      word.lastIndex = end + 1;
      const flags = word.exec(source);
      const close = end + 1 + (flags ? flags[0].length : 0);
      tokens.push({ text: "/", kind: "literal", start, end: close });
      return close;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    end += ch === "\\" ? 2 : 1;
  }
  return undefined;
}

function canStartRegex(previous: SourceToken | undefined): boolean {
  if (!previous) return true;
  if (previous.kind === "word") return REGEX_AFTER.has(previous.text);
  return previous.kind === "punct" && previous.text !== ")" && previous.text !== "]";
}

function scanSlash(source: string, index: number, tokens: SourceToken[], word: RegExp): number | undefined {
  if (source[index + 1] === "/") {
    const nl = source.indexOf("\n", index);
    return nl === -1 ? source.length : nl;
  }
  if (source[index + 1] === "*") {
    const close = source.indexOf("*/", index + 2);
    return close === -1 ? undefined : close + 2;
  }
  if (canStartRegex(tokens.at(-1))) return scanRegexLiteral(source, index, tokens, word);
  return -1;
}

function scanPunct(source: string, index: number, tokens: SourceToken[], open: string[]): number | undefined {
  const char = source[index];
  const punct = source.startsWith("=>", index) ? "=>" : source.startsWith("...", index) ? "..." : char;
  if ("([{".includes(punct)) {
    open.push(punct);
  } else if (")]}".includes(punct)) {
    const expected = "([{"[")]}".indexOf(punct)];
    if (open.pop() !== expected) return undefined;
  }
  const end = index + punct.length;
  tokens.push({ text: punct, kind: "punct", start: index, end });
  return end;
}

function scanWordOrNumber(
  source: string,
  index: number,
  tokens: SourceToken[],
  regexes: { word: RegExp; number: RegExp },
): number | undefined {
  regexes.word.lastIndex = index;
  const name = regexes.word.exec(source);
  if (name) {
    const end = index + name[0].length;
    tokens.push({ text: name[0], kind: "word", start: index, end });
    return end;
  }
  regexes.number.lastIndex = index;
  const digits = regexes.number.exec(source);
  if (digits) {
    const end = index + digits[0].length;
    tokens.push({ text: digits[0], kind: "literal", start: index, end });
    return end;
  }
  return undefined;
}

type TokenScanState = {
  source: string;
  tokens: SourceToken[];
  open: string[];
  regexes: { word: RegExp; number: RegExp };
};

function scanStep(state: TokenScanState, i: number): number | undefined {
  const { source, tokens, open, regexes } = state;
  const char = source[i];
  if (/\s/u.test(char)) return i + 1;
  if (char === "/") {
    const next = scanSlash(source, i, tokens, regexes.word);
    if (next !== -1) return next;
  }
  if (char === "'" || char === '"') return scanQuoted(source, i, char, tokens);
  if (char === "`" || (char === "}" && open.at(-1) === "`")) {
    if (char === "}") open.pop();
    return scanTemplateSegment(source, i + 1, tokens, open);
  }
  const wordNext = scanWordOrNumber(source, i, tokens, regexes);
  return wordNext !== undefined ? wordNext : scanPunct(source, i, tokens, open);
}

export function scanTokens(source: string): SourceToken[] | undefined {
  const state: TokenScanState = {
    source,
    tokens: [],
    open: [],
    regexes: {
      word: /[\p{L}\p{Nl}$_#][\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}$_‌‍]*/uy,
      number: /\.?\d[\w.]*/uy,
    },
  };
  const nl = source.indexOf("\n");
  let i = source.startsWith("#!") ? (nl === -1 ? source.length : nl) : 0;
  for (const _ of new Uint8Array(source.length)) {
    if (i >= source.length) break;
    const next = scanStep(state, i);
    if (next === undefined) return undefined;
    i = next;
  }
  return state.open.length === 0 ? state.tokens : undefined;
}

type BracketMap = { closing: Map<number, number>; opening: Map<number, number> };

export function mapBrackets(tokens: SourceToken[]): BracketMap {
  const closing = new Map<number, number>();
  const opening = new Map<number, number>();
  const stack: number[] = [];
  for (const [index, token] of tokens.entries()) {
    if ("([{".includes(token.text)) {
      stack.push(index);
    } else if (")]}".includes(token.text)) {
      const opener = stack.pop() as number;
      closing.set(opener, index);
      opening.set(index, opener);
    }
  }
  return { closing, opening };
}

function isBraceStatementEnd(source: string, token: SourceToken, following: SourceToken): boolean {
  return (
    token.text === "}" &&
    following.kind === "word" &&
    !CONTINUES.has(following.text) &&
    source.slice(token.end, following.start).includes("\n")
  );
}

function collectTopLevelStatements(source: string, tokens: SourceToken[], units: SourceUnit[]): void {
  let depth = 0;
  let first = 0;
  for (const [index, token] of tokens.entries()) {
    if ("([{".includes(token.text)) depth += 1;
    else if (")]}".includes(token.text)) depth -= 1;
    const following = tokens[index + 1];
    const ends = depth === 0 && (!following || token.text === ";" || isBraceStatementEnd(source, token, following));
    if (ends) {
      units.push({ kind: "statement", start: tokens[first].start, end: token.end });
      first = index + 1;
    }
  }
}

function findDeclarationStart(tokens: SourceToken[], start: number): number {
  const prev = tokens[start - 1];
  if (start > 0 && (MODIFIERS.has(prev.text) || prev.text === "*")) {
    return findDeclarationStart(tokens, start - 1);
  }
  return start;
}

function findBodyAfterReturnType(tokens: SourceToken[], at: number, closing: Map<number, number>): number | undefined {
  const candidate = tokens[at];
  if (!candidate) return undefined;
  if (candidate.text === "{" && !TYPE_BEFORE.has(tokens[at - 1].text)) return at;
  if ([";", "=", ")", "]", "}"].includes(candidate.text) || STATEMENT_WORDS.has(candidate.text)) {
    return undefined;
  }
  const skip = closing.get(at);
  return findBodyAfterReturnType(tokens, skip === undefined ? at + 1 : skip + 1, closing);
}

function matchParenFunction(
  source: string,
  tokens: SourceToken[],
  index: number,
  closing: Map<number, number>,
): SourceUnit | undefined {
  const name = tokens[index - 1];
  const rawKeyword = [1, 2, 3].map((back) => index - back).find((at) => tokens[at]?.text === "function");
  const isFunction =
    rawKeyword !== undefined && tokens.slice(rawKeyword + 1, index).every((t) => t.kind === "word" || t.text === "*");
  const isMethod = name?.kind === "word" && !NOT_A_FUNCTION_NAME.has(name.text) && tokens[index - 2]?.text !== ".";
  if (!isFunction && !isMethod) return undefined;
  const close = closing.get(index) as number;
  const body =
    tokens[close + 1]?.text === "{"
      ? close + 1
      : tokens[close + 1]?.text === ":"
        ? findBodyAfterReturnType(tokens, close + 2, closing)
        : undefined;
  if (body === undefined || source.slice(tokens[body - 1].end, tokens[body].start).includes("\n")) return undefined;
  const end = closing.get(body) as number;
  const first = findDeclarationStart(tokens, isFunction ? (rawKeyword as number) : index - 1);
  return { kind: "function", start: tokens[first].start, end: tokens[end].end };
}

function matchArrowFunction(tokens: SourceToken[], index: number, brackets: BracketMap): SourceUnit | undefined {
  if (tokens[index + 1]?.text !== "{") return undefined;
  const end = brackets.closing.get(index + 1) as number;
  const before = tokens[index - 1];
  let start: number | undefined;
  if (before?.text === ")") {
    const params = brackets.opening.get(index - 1) as number;
    if (tokens[params - 1]?.text !== ":") start = params;
  } else if (before?.kind === "word" && ["(", ",", "=", "[", "return", "=>"].includes(tokens[index - 2]?.text ?? "")) {
    start = index - 1;
  }
  if (start === undefined) return undefined;
  const first = tokens[start - 1]?.text === "async" ? start - 1 : start;
  return { kind: "function", start: tokens[first].start, end: tokens[end].end };
}

/** Delimits functions and top-level statements, or returns undefined if syntax cannot be delimited. */
export function sourceUnits(source: string): SourceUnit[] | undefined {
  const tokens = scanTokens(source);
  if (!tokens) return undefined;
  const brackets = mapBrackets(tokens);
  const units: SourceUnit[] = [];
  collectTopLevelStatements(source, tokens, units);
  for (const [index, token] of tokens.entries()) {
    if (token.text === "(") {
      const fn = matchParenFunction(source, tokens, index, brackets.closing);
      if (fn) units.push(fn);
    } else if (token.text === "=>") {
      const arrow = matchArrowFunction(tokens, index, brackets);
      if (arrow) units.push(arrow);
    }
  }
  return units;
}

/** Precomputes line-start offsets and delimited source units for a file. */
export function sourceShape(source: string): SourceShape {
  let at = 0;
  const lineStarts = source.split("\n").map((line) => {
    const start = at;
    at += line.length + 1;
    return start;
  });
  return { source, units: sourceUnits(source), lineStarts };
}

/** Computes a source-bound mutant identity tied to its outermost enclosing function, statement, or file. */
export function mutantIdentity(
  mutant: { mutatorName: string; replacement: string; location: MutantLocation },
  shape: SourceShape,
): { identity: string; unit: "function" | "statement" | "file"; start: number; end: number } {
  const { source, units, lineStarts } = shape;
  const start = lineStarts[mutant.location.start.line - 1] + mutant.location.start.column - 1;
  const end = lineStarts[mutant.location.end.line - 1] + mutant.location.end.column - 1;
  const inside = (candidate: SourceUnit) => candidate.start <= start && end <= candidate.end;
  const enclosing =
    units
      ?.filter((candidate) => candidate.kind === "function" && inside(candidate))
      .sort((a, b) => b.end - b.start - (a.end - a.start))[0] ?? units?.find(inside);
  const bound = enclosing ?? { kind: "file" as const, start: 0, end: source.length };
  const digest = createHash("sha256").update(source.slice(bound.start, bound.end)).digest("hex");
  return {
    identity: `${mutant.mutatorName}:${bound.kind}:${digest}+${start - bound.start}:${source.slice(start, end)}->${mutant.replacement}`,
    unit: bound.kind,
    start,
    end,
  };
}

/** Parses added candidate line numbers from a `git diff --unified=0` output. */
export function parseAddedLinesFromUnifiedDiff(diff: string): Set<number> {
  const added = new Set<number>();
  let line = 0;
  let inHunk = false;
  for (const row of diff.split("\n")) {
    if (row.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(row);
    if (header) {
      line = Number(header[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (row.startsWith("+")) {
      added.add(line);
      line += 1;
    } else if (row.startsWith(" ")) {
      line += 1;
    }
  }
  return added;
}

function isNonExecutableDoc(path: string): boolean {
  return (
    path.endsWith(".md") ||
    path.startsWith("docs/") ||
    path.startsWith(".scratch/") ||
    path === "LICENSE" ||
    path === ".gitignore"
  );
}

function classifyPath(path: string, candidateSet: Set<string>, baseSet: Set<string>): ChangeCategory {
  if (DEPENDENCY_FILES.has(path)) return "dependency";
  if (RUNTIME_FILES.has(path)) return "runtime";
  if (POLICY_FILES.has(path) || path.startsWith(".superman/ci/") || path.startsWith(".archgate/")) return "policy";
  if (path.startsWith("schema/")) return "shared-contract";
  if (path.includes("/fixtures/") || path.startsWith("fixtures/") || /\.fixture\./u.test(path)) return "fixture";
  if (path.startsWith("test/") || /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(path)) return "test";
  if (candidateSet.has(path) || baseSet.has(path)) return "source";
  if (isNonExecutableDoc(path)) return "non-executable";
  return "unknown";
}

function addDependents(file: string, graph: Record<string, string[]> | undefined, target: Set<string>): void {
  if (!graph) return;
  const seen = new Set<string>([file]);
  for (const node of seen) {
    for (const dep of graph[node] ?? []) {
      target.add(dep);
      seen.add(dep);
    }
  }
}

function offsetToLineCol(lineStarts: number[], offset: number): { line: number; col: number } {
  let line = 1;
  for (const [i, start] of lineStarts.entries()) {
    if (start <= offset) line = i + 1;
  }
  return { line, col: offset - lineStarts[line - 1] + 1 };
}

export function resolveEnclosingSelectors(
  file: string,
  addedLines: readonly number[] | undefined,
  source: string | undefined,
): { selectors: string[]; units: EnclosingUnit[] } {
  if (!addedLines || addedLines.length === 0 || !source) return { selectors: [file], units: [] };
  const shape = sourceShape(source);
  const fns = shape.units
    ?.filter((u) => u.kind === "function")
    .map((fn) => ({
      fn,
      startPos: offsetToLineCol(shape.lineStarts, fn.start),
      endPos: offsetToLineCol(shape.lineStarts, fn.end),
    }));
  if (!fns) return { selectors: [file], units: [] };
  const chosen = new Map<string, { selector: string; unit: EnclosingUnit }>();
  for (const line of addedLines) {
    const match = fns
      .filter(({ startPos, endPos }) => startPos.line <= line && line <= endPos.line)
      .sort((a, b) => b.fn.end - b.fn.start - (a.fn.end - a.fn.start))[0];
    if (!match) return { selectors: [file], units: [] };
    const { fn, startPos, endPos } = match;
    chosen.set(`${fn.start}:${fn.end}`, {
      selector: `${file}:${startPos.line}:${startPos.col}-${endPos.line}:${endPos.col}`,
      unit: { file, kind: "function", startLine: startPos.line, endLine: endPos.line },
    });
  }
  const entries = [...chosen.values()];
  return { selectors: entries.map((e) => e.selector), units: entries.map((e) => e.unit) };
}

type ScopeAccum = {
  selectedExisting: Set<string>;
  categories: Set<ChangeCategory>;
  broadenedReasons: Set<BroadenedReason>;
  baseSet: Set<string>;
  candidateSet: Set<string>;
};

const BROADEN_BY_CATEGORY: Partial<Record<ChangeCategory, BroadenedReason>> = {
  dependency: "dependency-change",
  runtime: "runtime-change",
  policy: "policy-change",
  "shared-contract": "shared-contract-change",
  unknown: "unknown-impact",
};

function applyTestOrFixturePath(
  path: string,
  category: "test" | "fixture",
  input: MutationScopeInput,
  acc: ScopeAccum,
): void {
  const mapped = new Set<string>(input.testToSourceMap?.[path] ?? []);
  for (const critical of input.criticalModules ?? []) {
    if (critical.case === path) mapped.add(critical.module);
  }
  const existingMapped = [...mapped].filter((m) => acc.baseSet.has(m) && acc.candidateSet.has(m));
  if (existingMapped.length === 0) {
    acc.broadenedReasons.add(category === "test" ? "unknown-test-impact" : "unknown-fixture-impact");
    return;
  }
  for (const m of existingMapped) acc.selectedExisting.add(m);
}

function applyChangedPath(path: string, input: MutationScopeInput, acc: ScopeAccum): void {
  const category = classifyPath(path, acc.candidateSet, acc.baseSet);
  acc.categories.add(category);
  const directBroaden = BROADEN_BY_CATEGORY[category];
  if (directBroaden) {
    acc.broadenedReasons.add(directBroaden);
    return;
  }
  if (category === "source" && acc.baseSet.has(path)) {
    acc.selectedExisting.add(path);
    addDependents(path, input.reverseImportGraph, acc.selectedExisting);
  } else if (category === "test" || category === "fixture") {
    applyTestOrFixturePath(path, category, input, acc);
  }
}

/** Selects the risk-affected mutation scope separating base/candidate equivalent files from new source. */
export function selectRiskAffectedMutationScope(input: MutationScopeInput): MutationScopePlan {
  const baseSet = new Set(input.baseFiles);
  const candidateSet = new Set(input.candidateFiles);
  const allExisting = input.candidateFiles.filter((f) => baseSet.has(f)).sort();
  const newFiles = input.candidateFiles.filter((f) => !baseSet.has(f)).sort();
  const removedFiles = input.baseFiles.filter((f) => !candidateSet.has(f)).sort();
  const acc: ScopeAccum = {
    selectedExisting: new Set(),
    categories: new Set(),
    broadenedReasons: new Set(),
    baseSet,
    candidateSet,
  };
  for (const path of input.changedPaths) applyChangedPath(path, input, acc);
  const broadened = acc.broadenedReasons.size > 0;
  const existingFiles =
    input.lane === "broad" || broadened
      ? allExisting
      : [...acc.selectedExisting].filter((f) => baseSet.has(f) && candidateSet.has(f)).sort();
  const selectors: string[] = [];
  const enclosingUnits: EnclosingUnit[] = [];
  for (const file of existingFiles) {
    if (input.lane === "broad" || broadened) {
      selectors.push(file);
    } else {
      const resolved = resolveEnclosingSelectors(file, input.addedLinesByFile?.[file], input.sourceByFile?.[file]);
      selectors.push(...resolved.selectors);
      enclosingUnits.push(...resolved.units);
    }
  }
  return {
    lane: input.lane,
    existingFiles,
    newFiles,
    removedFiles,
    selectors,
    enclosingUnits,
    broadened,
    broadenedReasons: [...acc.broadenedReasons].sort(),
    categories: [...acc.categories].sort(),
  };
}

/** Arguments for building an explicit Stryker CLI invocation. */
export type StrykerArgOptions = {
  selectors: string[];
  concurrency?: number;
  dryRunOnly?: boolean;
  since?: string;
  verifiedSincePin?: string;
  currentStrykerPin?: string;
  allowRangeSelectors?: boolean;
};

function isValidSelector(selector: string, allowRangeSelectors: boolean): boolean {
  if (!selector || selector.startsWith("/") || selector.startsWith("-")) return false;
  const filePart = selector.split(":")[0];
  if (!filePart || filePart.split("/").includes("..")) return false;
  if (allowRangeSelectors && RANGE_SELECTOR.test(selector)) return true;
  return !UNSUPPORTED_SELECTOR.test(selector);
}

/** Builds explicit Stryker arguments enforcing `--inPlace --force --mutate` and refusing unverified `--since`. */
export function buildStrykerArgs(options: StrykerArgOptions): string[] {
  if (options.selectors.length === 0) throw new Error("G6: Stryker mutation scope cannot be empty");
  const allowRange = options.allowRangeSelectors === true;
  for (const selector of options.selectors) {
    if (!isValidSelector(selector, allowRange)) {
      throw new Error(`G6: unsupported mutation selector: ${selector}`);
    }
  }
  const concurrency = options.concurrency ?? 3;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error(`G6: invalid Stryker concurrency: ${String(concurrency)}`);
  }
  const args = [
    "stryker",
    "run",
    "stryker.config.json",
    "--inPlace",
    "--force",
    ...(options.dryRunOnly ? ["--dryRunOnly"] : []),
    "--allowConsoleColors",
    "false",
    "--mutate",
    options.selectors.join(","),
    "--concurrency",
    String(concurrency),
  ];
  if (options.since !== undefined) {
    if (!options.verifiedSincePin || options.verifiedSincePin !== options.currentStrykerPin) {
      throw new Error("G6: --since is forbidden unless explicitly verified under the retained Stryker pin");
    }
    if (!options.since || options.since.startsWith("-") || !SAFE_GIT_REF.test(options.since)) {
      throw new Error(`G6: invalid --since git ref: ${options.since}`);
    }
    args.push("--since", options.since);
  }
  return args;
}

/** Validates tracked `stryker.config.json`, forbidding incremental reuse and global break floors. */
export function validateStrykerConfig(
  raw: unknown,
): { ok: true; excludedMutations: string[] } | { ok: false; reason: string } {
  const obj = asObject(raw);
  if (!obj) return { ok: false, reason: "G6: stryker.config.json must be a JSON object" };
  if (obj.testRunner !== "vitest") return { ok: false, reason: "G6: stryker.config.json must declare vitest runner" };
  if (obj.incremental === true) {
    return { ok: false, reason: "G6: incremental historical mutation-result reuse is forbidden" };
  }
  if (obj.thresholds !== undefined) {
    const thresholds = asObject(obj.thresholds);
    if (!thresholds || (thresholds.break !== null && thresholds.break !== undefined)) {
      return { ok: false, reason: "G6: stryker.config.json must omit thresholds.break or set it to null" };
    }
  }
  const mutator = asObject(obj.mutator);
  const excludedRaw = mutator?.excludedMutations ?? [];
  if (!Array.isArray(excludedRaw) || !excludedRaw.every((item) => nonEmptyText(item) !== undefined)) {
    return { ok: false, reason: "G6: invalid mutator.excludedMutations in stryker.config.json" };
  }
  return { ok: true, excludedMutations: excludedRaw as string[] };
}
