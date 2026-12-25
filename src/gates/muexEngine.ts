import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isSafeElixirPathSegment } from "../affected/elixirMix.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import { type ExecErrorCode, type ExecHost, runOwned, sanitizeChildToolEnv } from "../exec.ts";
import {
  type AllowedOptionSpec,
  type EngineMutantRecord,
  type EnginePreRunCountResult,
  type EngineRunSpec,
  type EngineSelectionPlan,
  type EngineVersionResult,
  type G6OutcomeClass,
  isSafeRelativePath,
  type MutationEngineAdapter,
  type MutationEngineFailureKind,
  type MutationEngineLane,
} from "./mutationEngine.ts";

export const MUEX_ENGINE_NAME = "muex";
export const MUEX_SELECTION_RULE = "muex-single-reported-line";

export const MUEX_BUILT_IN_OMISSIONS: readonly string[] = [
  "muex 0.13.1 built-in AST pruning (aliases, use/import/alias/require directives, doc/typespec attributes, keyword keys, capture arities)",
  "muex 0.13.1 skips test files (*_test.exs) and files that fail Elixir AST parsing",
];

export const MUEX_OPTIONS_ALLOWLIST: readonly AllowedOptionSpec[] = [
  { flag: "--mutators", kind: "value", omission: true },
  { flag: "--preset", kind: "value", omission: true },
  { flag: "--concurrency", kind: "value" },
  { flag: "--timeout", kind: "value" },
];

export const MUEX_OUTCOME_TABLE: Readonly<Record<string, G6OutcomeClass>> = {
  killed: "killed",
  survived: "survived",
  timeout: "timeout",
  equivalent: "equivalent",
  "invalid:compile_error": "compiler-rejected",
  invalid: "invalid",
  no_coverage: "invalid",
};

const EMPTY_SELECTION_LINE = "No mutations to test; nothing to score.";

export function isMuexTestingTrigger(line: string): boolean {
  return /^Testing [1-9]\d* mutation\(s\)[ \t]*$/u.test(line);
}

type MuexAppInfo = {
  name: string;
  dir: string;
  testPaths: string[];
};

type MuexWorkspaceResult =
  | { ok: true; kind: "umbrella"; apps: MuexAppInfo[]; testPaths: [] }
  | { ok: true; kind: "plain"; apps: []; testPaths: string[] }
  | { ok: false; kind: MutationEngineFailureKind; reason: string };

type MuexReportParseResult =
  | { ok: true; partial: boolean; controlPassed: true; mutants: EngineMutantRecord[] }
  | { ok: false; kind: "incomplete-report"; reason: string };

type LexedElixir = {
  ok: true;
  masked: string;
  interpMasked: readonly string[];
  strings: Map<number, string>;
};

type LexFrame =
  | { kind: "interp"; braceDepth: number; out: string[] }
  | { kind: "str"; nonLiteral?: boolean; escaped?: boolean; buf: string[] }
  | { kind: "delim"; closeDelim: string; allowInterp: boolean; heredoc: boolean; isSigil?: boolean; escaped?: boolean };

type LexState = {
  skip: number;
  inComment?: boolean;
  lineHasNonSpace?: boolean;
  prevIdent?: boolean;
  frames: LexFrame[];
  out: string[];
  interpOut: string[];
  strings: Map<number, string>;
};

const SIGIL_NAME_RE = /[a-z]|[A-Z][A-Z0-9]*/uy;
const SIGIL_MOD_RE = /[A-Za-z0-9]+/uy;
const ATOM_OP_RE =
  /:(?:<<>>|%\{\}|\{\}|\.\.\/\/|\.\.\.|===|!==|<<<|>>>|<<~|~>>|<~>|<\|>|~~~|&&&|\|\|\||\^\^\^|\+\+\+|---|::|:|==|!=|=~|<=|>=|<~|~>|\|>|<>|<-|->|\+\+|--|&&|\|\||\*\*|\.\.|\\\\|[+\-*/=!<>&|^@.%])/uy;
const TILDE_OP_RE = /===|==|=~|=>|<=|>=|<<<|<<~|<<|>>>|>>|<~>|<\|>|<~|<>|<-|~~~|~>>|~>|\|\|\||\|\||\|>|---|--|->/uy;
const BANG_OP_RE = /!==|!=/uy;
const NUMBER_RE = /\d[\dA-Za-z_]*/uy;
const IDENT_RE = /(?:\p{ID_Start}|_)(?:\p{ID_Continue}|@)*/uy;

function muexChildEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return { ...sanitizeChildToolEnv(env), MIX_ENV: "test" };
}

function readOptionalUtf8(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function sigilCloseFor(open: string): string | undefined {
  const pairs: Record<string, string> = {
    "(": ")",
    "[": "]",
    "{": "}",
    "<": ">",
    "/": "/",
    "|": "|",
    '"': '"',
    "'": "'",
  };
  return pairs[open];
}

function emitCode(st: LexState, text: string): void {
  const top = st.frames[st.frames.length - 1];
  if (top?.kind === "interp") top.out.push(text);
  else st.out.push(text);
}

function enterInterp(st: LexState): void {
  st.frames.push({ kind: "interp", braceDepth: 0, out: [] });
  st.skip = 1;
}

function matchSticky(re: RegExp, source: string, index: number): string | undefined {
  re.lastIndex = index;
  return re.exec(source)?.[0];
}

function matchTildeOp(source: string, index: number, ch: string, wasIdent: boolean | undefined): string | undefined {
  if (ch === ":") return matchSticky(ATOM_OP_RE, source, index);
  if (ch === "!") return wasIdent ? undefined : matchSticky(BANG_OP_RE, source, index);
  return matchSticky(TILDE_OP_RE, source, index);
}

function stepTilde(st: LexState, source: string, index: number): void {
  const name = matchSticky(SIGIL_NAME_RE, source, index + 1);
  if (!name) {
    emitCode(st, "~");
    return;
  }
  const bodyStart = index + 1 + name.length;
  const triple = source.slice(bodyStart, bodyStart + 3);
  const heredoc = triple === '"""' || triple === "'''";
  const closeDelim = heredoc ? triple : sigilCloseFor(source[bodyStart] ?? "");
  if (!closeDelim) {
    emitCode(st, "~");
    return;
  }
  st.frames.push({ kind: "delim", closeDelim, allowInterp: name >= "a", heredoc, isSigil: true });
  st.skip = name.length + closeDelim.length;
}

function stepCode(
  st: LexState,
  source: string,
  index: number,
  ch: string,
  interp: Extract<LexFrame, { kind: "interp" }> | undefined,
): void {
  const wasIdent = st.prevIdent;
  st.prevIdent = false;
  if (interp) {
    if (ch === "{") {
      interp.braceDepth += 1;
      emitCode(st, ch);
      return;
    }
    if (ch === "}") {
      if (interp.braceDepth > 0) {
        interp.braceDepth -= 1;
        emitCode(st, ch);
      } else {
        st.frames.pop();
        st.interpOut.push(interp.out.join(""));
      }
      return;
    }
  }
  if (ch === "#") {
    st.inComment = true;
    return;
  }
  if (ch === "\\" && source[index + 1] === "\\") {
    emitCode(st, "\\\\");
    st.skip = 1;
    return;
  }
  if (ch === "\\" && (source[index + 1] === "\n" || (source[index + 1] === "\r" && source[index + 2] === "\n"))) {
    emitCode(st, " ");
    st.skip = source[index + 1] === "\r" ? 2 : 1;
    return;
  }
  const op = matchTildeOp(source, index, ch, wasIdent);
  if (op) {
    emitCode(st, op);
    st.skip = op.length - 1;
    return;
  }
  if (ch === "~") {
    stepTilde(st, source, index);
    return;
  }
  if (source.startsWith('"""', index) || source.startsWith("'''", index)) {
    st.frames.push({
      kind: "delim",
      closeDelim: source.slice(index, index + 3),
      allowInterp: true,
      heredoc: true,
    });
    st.skip = 2;
    return;
  }
  if (ch === "'") {
    st.frames.push({ kind: "delim", closeDelim: "'", allowInterp: true, heredoc: false });
    return;
  }
  if (ch === '"') {
    st.frames.push({ kind: "str", buf: [] });
    return;
  }
  if (ch === "?" && !wasIdent) {
    const esc = source[index + 1] === "\\";
    const cp = source.codePointAt(index + (esc ? 2 : 1)) ?? 0;
    st.skip = (esc ? 1 : 0) + (cp > 0xffff ? 2 : 1);
    emitCode(st, "0");
    return;
  }
  const num = matchSticky(NUMBER_RE, source, index);
  if (num) {
    emitCode(st, num);
    st.skip = num.length - 1;
    return;
  }
  const ident = matchSticky(IDENT_RE, source, index);
  if (ident) {
    emitCode(st, ident);
    st.skip = ident.length - 1;
    st.prevIdent = true;
    return;
  }
  emitCode(st, ch);
}

function stepString(
  st: LexState,
  source: string,
  index: number,
  ch: string,
  frame: Extract<LexFrame, { kind: "str" }>,
): void {
  if (frame.escaped) {
    frame.escaped = false;
    if (ch === "\\" || ch === '"') frame.buf.push(ch);
    else frame.nonLiteral = true;
    return;
  }
  if (ch === "\\") {
    frame.escaped = true;
    return;
  }
  if (ch === '"') {
    st.frames.pop();
    if (frame.nonLiteral) {
      emitCode(st, '"__I__"');
    } else {
      const id = st.strings.size;
      st.strings.set(id, frame.buf.join(""));
      emitCode(st, `"__S${id}__"`);
    }
    return;
  }
  if (ch === "#" && source[index + 1] === "{") {
    frame.nonLiteral = true;
    enterInterp(st);
    return;
  }
  frame.buf.push(ch);
}

function stepDelim(
  st: LexState,
  source: string,
  index: number,
  ch: string,
  frame: Extract<LexFrame, { kind: "delim" }>,
): void {
  if (frame.escaped) {
    frame.escaped = false;
    return;
  }
  if (ch === "\\") {
    frame.escaped = true;
    return;
  }
  if (frame.allowInterp && ch === "#" && source[index + 1] === "{") {
    enterInterp(st);
    return;
  }
  if (source.startsWith(frame.closeDelim, index) && (!frame.heredoc || !st.lineHasNonSpace)) {
    let skip = frame.closeDelim.length - 1;
    if (frame.isSigil) {
      const mod = matchSticky(SIGIL_MOD_RE, source, index + frame.closeDelim.length);
      if (mod) skip += mod.length;
    }
    st.skip = skip;
    st.frames.pop();
    emitCode(st, '"__M__"');
  }
}

export function lexElixirSource(source: string): LexedElixir | { ok: false } {
  const st: LexState = {
    skip: 0,
    frames: [],
    out: [],
    interpOut: [],
    strings: new Map(),
  };
  for (const [index, ch] of source.split("").entries()) {
    if (st.skip > 0) {
      st.skip -= 1;
    } else if (st.inComment) {
      if (ch === "\n") {
        st.inComment = false;
        emitCode(st, "\n");
      }
    } else {
      const top = st.frames[st.frames.length - 1];
      if (!top || top.kind === "interp") stepCode(st, source, index, ch, top);
      else if (top.kind === "str") stepString(st, source, index, ch, top);
      else stepDelim(st, source, index, ch, top);
    }
    if (ch === "\n") st.lineHasNonSpace = false;
    else if (ch !== " " && ch !== "\t") st.lineHasNonSpace = true;
  }
  if (st.frames.length > 0) return { ok: false };
  return { ok: true, masked: st.out.join(""), interpMasked: st.interpOut, strings: st.strings };
}

function findEnvelopeEnd(text: string, open: string): number | undefined {
  if (!text.startsWith(open)) return undefined;
  const stack: string[] = [];
  for (const [index, ch] of text.split("").entries()) {
    if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "(") stack.push(")");
    else if (ch === "}" || ch === "]" || ch === ")") {
      if (stack.pop() !== ch) return undefined;
      if (!stack.length) return index;
    }
  }
  return undefined;
}

function hasSingleEnvelope(text: string, open: string): boolean {
  return findEnvelopeEnd(text, open) === text.length - 1;
}

function splitDepthZeroCommas(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of body) {
    if (ch === "," && !depth) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    if (ch === "{" || ch === "[" || ch === "(") depth += 1;
    else if (ch === "}" || ch === "]" || ch === ")") depth -= 1;
    current += ch;
  }
  const tail = current.trim();
  if (tail) parts.push(tail);
  return parts;
}

export function parseMuexLockVersion(content: string): EngineVersionResult {
  const lexed = lexElixirSource(content);
  if (!lexed.ok) {
    return { ok: false, kind: "policy-refusal", reason: "mix.lock is malformed" };
  }
  const masked = lexed.masked.trim();
  if (!masked.startsWith("%{") || !hasSingleEnvelope(masked.slice(1), "{")) {
    return { ok: false, kind: "policy-refusal", reason: "mix.lock is malformed" };
  }
  const entryRe = /^"__S(\d+)__"\s*(?::|=>)([\s\S]+)/u;
  const muexValues: string[] = [];
  for (const entry of splitDepthZeroCommas(masked.slice(2, -1))) {
    const match = entryRe.exec(entry);
    if (!match) {
      return { ok: false, kind: "policy-refusal", reason: "mix.lock is malformed" };
    }
    const key = lexed.strings.get(Number(match[1]));
    if (key === "muex") muexValues.push((match[2] as string).trim());
  }
  if (muexValues.length === 0) {
    return { ok: false, kind: "missing-tool", reason: "muex is not listed in mix.lock" };
  }
  if (muexValues.length > 1) {
    return { ok: false, kind: "policy-refusal", reason: "mix.lock contains duplicate muex entries" };
  }
  const rawValue = muexValues[0] as string;
  const tupleRe = /^\{\s*:hex\s*,\s*:muex\s*,\s*"__S(\d+)__"\s*,/u;
  const tupleMatch = hasSingleEnvelope(rawValue, "{") ? tupleRe.exec(rawValue) : null;
  if (!tupleMatch) {
    return { ok: false, kind: "policy-refusal", reason: "muex in mix.lock must be a pinned hex dependency" };
  }
  const version = lexed.strings.get(Number(tupleMatch[1])) as string;
  const semverRe = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
  if (!semverRe.test(version)) {
    return { ok: false, kind: "policy-refusal", reason: `invalid muex version "${version}" in mix.lock` };
  }
  return { ok: true, version };
}

export function readMuexInstalledVersion(cwd: string): EngineVersionResult {
  const lockPath = join(cwd, "mix.lock");
  const stat = lstatSync(lockPath, { throwIfNoEntry: false });
  if (!stat) {
    return { ok: false, kind: "missing-tool", reason: "mix.lock is missing; muex is not installed" };
  }
  if (!stat.isFile()) {
    return { ok: false, kind: "policy-refusal", reason: "mix.lock must be a regular file" };
  }
  const content = readOptionalUtf8(lockPath);
  if (content === null) {
    return { ok: false, kind: "failed-command", reason: "cannot read mix.lock" };
  }
  return parseMuexLockVersion(content);
}

function scanMuexCountLines(stdout: string): {
  foundCounts: number[];
  testingCounts: number[];
  hasEmptyMessage: boolean;
} {
  const foundRe = /^Found (\d+) equivalent mutant\(s\)(?:, reported without running)?$/u;
  const testingRe = /^Testing (\d+) mutation\(s\)$/u;
  const foundCounts: number[] = [];
  const testingCounts: number[] = [];
  let hasEmptyMessage = false;
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const foundMatch = foundRe.exec(line);
    if (foundMatch) foundCounts.push(Number(foundMatch[1]));
    const testingMatch = testingRe.exec(line);
    if (testingMatch) testingCounts.push(Number(testingMatch[1]));
    if (line === EMPTY_SELECTION_LINE) hasEmptyMessage = true;
  }
  return { foundCounts, testingCounts, hasEmptyMessage };
}

function classifyMeasuredCount(params: {
  foundM: number | undefined;
  testingN: number;
  hasEmptyMessage: boolean;
  stoppedEarly?: boolean;
  status: number | null;
  signal: string | null;
}): EnginePreRunCountResult {
  if (params.foundM === undefined) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: "G6: muex pre-run count reported Testing without Found equivalent count",
    };
  }
  if (params.testingN < 1) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: "G6: muex pre-run count reported non-positive Testing count",
    };
  }
  if (params.hasEmptyMessage) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: "G6: muex pre-run count mixed Testing count with empty-selection message",
    };
  }
  if (!params.stoppedEarly && params.status !== 0) {
    return {
      ok: false,
      kind: "failed-command",
      reason: `G6: muex pre-run count failed (exit ${String(params.status ?? params.signal)})`,
    };
  }
  return {
    ok: true,
    mode: "measured",
    expectedCount: params.testingN + params.foundM,
    testableCount: params.testingN,
    equivalentCount: params.foundM,
    budgetCount: params.testingN + params.foundM,
  };
}

function classifyZeroTestableCount(params: {
  foundM: number | undefined;
  hasEmptyMessage: boolean;
  status: number | null;
  signal: string | null;
  outputPath: string;
  outputExists: boolean;
}): EnginePreRunCountResult {
  if (params.status !== 0) {
    return {
      ok: false,
      kind: "failed-command",
      reason: `G6: muex pre-run count failed (exit ${String(params.status ?? params.signal)})`,
    };
  }
  const foundM = params.foundM ?? 0;
  if (foundM > 0) {
    return {
      ok: true,
      mode: "only-equivalents",
      expectedCount: foundM,
      testableCount: 0,
      equivalentCount: foundM,
      budgetCount: 0,
      outputPath: params.outputPath,
    };
  }
  if (!params.hasEmptyMessage) {
    return { ok: false, kind: "incomplete-report", reason: "G6: muex pre-run count produced unrecognized output" };
  }
  if (params.outputExists) {
    return { ok: false, kind: "stale-report", reason: "G6: muex wrote an unexpected report for an empty selection" };
  }
  return {
    ok: true,
    mode: "empty",
    expectedCount: 0,
    testableCount: 0,
    equivalentCount: 0,
    budgetCount: 0,
    reason: "muex selected zero mutations",
  };
}

export function parseMuexCountOutput(params: {
  stdout: string;
  status: number | null;
  signal: string | null;
  stoppedEarly?: boolean;
  outputPath: string;
  outputExists: boolean;
}): EnginePreRunCountResult {
  const { foundCounts, testingCounts, hasEmptyMessage } = scanMuexCountLines(params.stdout);
  if (foundCounts.length > 1) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: "G6: muex pre-run count emitted multiple Found equivalent lines",
    };
  }
  if (testingCounts.length > 1) {
    return { ok: false, kind: "incomplete-report", reason: "G6: muex pre-run count emitted multiple Testing lines" };
  }
  const foundM = foundCounts[0];
  const testingN = testingCounts[0];
  if (testingN !== undefined) {
    return classifyMeasuredCount({
      foundM,
      testingN,
      hasEmptyMessage,
      stoppedEarly: params.stoppedEarly,
      status: params.status,
      signal: params.signal,
    });
  }
  return classifyZeroTestableCount({
    foundM,
    hasEmptyMessage,
    status: params.status,
    signal: params.signal,
    outputPath: params.outputPath,
    outputExists: params.outputExists,
  });
}

function isMuexCompileError(error: unknown): boolean {
  return typeof error === "string" && error.startsWith("{:compile_error, ") && error.endsWith("}");
}

function parseSingleMuexMutant(raw: unknown, index: number): EngineMutantRecord | string {
  const entry = asObject(raw);
  const rawStatus = nonEmptyText(entry?.status);
  const mutator = nonEmptyText(entry?.mutator);
  const description = nonEmptyText(entry?.description);
  const location = asObject(entry?.location);
  if (!entry || !rawStatus || !mutator || !description || !location) {
    return `G6: muex report contains malformed mutant entry at index ${index}`;
  }
  if (rawStatus === "invalid:compile_error") {
    return `G6: muex report contains disallowed synthetic status "${rawStatus}"`;
  }
  const file = nonEmptyText(location.file);
  if (!file || !isSafeRelativePath(file)) {
    return `G6: muex report contains unsafe mutant file path "${String(location.file)}"`;
  }
  const line = location.line;
  if (!Number.isSafeInteger(line) || (line as number) < 1) {
    return `G6: muex report contains invalid mutant line for ${file}`;
  }
  const lineNum = line as number;
  const rawOutcome = rawStatus === "invalid" && isMuexCompileError(entry.error) ? "invalid:compile_error" : rawStatus;
  const statusReason = nonEmptyText(entry.error);
  return {
    id: `muex:${index}`,
    file,
    line: lineNum,
    span: { startLine: lineNum, endLine: lineNum },
    rawOutcome,
    mutation: { mutator, description },
    ...(statusReason !== undefined ? { statusReason } : {}),
  };
}

export function parseMuexReport(rawText: string): MuexReportParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch {
    return { ok: false, kind: "incomplete-report", reason: "G6: malformed JSON in muex report" };
  }
  const doc = asObject(raw);
  if (!doc) {
    return { ok: false, kind: "incomplete-report", reason: "G6: muex report root must be a JSON object" };
  }
  const summary = asObject(doc.summary);
  if (!summary || !Array.isArray(doc.mutations)) {
    return { ok: false, kind: "incomplete-report", reason: "G6: muex report must contain summary and mutations" };
  }
  if (summary.partial !== undefined && typeof summary.partial !== "boolean") {
    return { ok: false, kind: "incomplete-report", reason: "G6: muex report summary.partial must be a boolean" };
  }
  if (summary.total !== undefined && (!Number.isSafeInteger(summary.total) || summary.total !== doc.mutations.length)) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: "G6: muex report summary.total does not match mutations length",
    };
  }
  const mutants: EngineMutantRecord[] = [];
  for (let index = 0; index < doc.mutations.length; index += 1) {
    const parsed = parseSingleMuexMutant(doc.mutations[index], index);
    if (typeof parsed === "string") {
      return { ok: false, kind: "incomplete-report", reason: parsed };
    }
    mutants.push(parsed);
  }
  return { ok: true, partial: summary.partial === true, controlPassed: true, mutants };
}

type MixKeywords = {
  apps_path: string[];
  test_paths: string[];
  app: string[];
};

const UNQUOTE_PARAM_RE = /(?<![\p{ID_Continue}@:])unquote(?:_splicing)?(?![\p{ID_Continue}@?!])/u;

function skipPipeWs(masked: string, pos: number): number {
  const skipped = matchSticky(/\s+/uy, masked, pos);
  return skipped ? pos + skipped.length : pos;
}

function isSingleDot(masked: string, pos: number): boolean {
  return masked[pos] === "." && masked[pos + 1] !== ".";
}

function buildParenCloseMap(masked: string): Map<number, number> {
  const closeMap = new Map<number, number>();
  const stack: number[] = [];
  for (const [i, ch] of masked.split("").entries()) {
    if (ch === "(") stack.push(i);
    else if (ch === ")") {
      for (const open of stack.splice(-1)) closeMap.set(open, i);
    }
  }
  return closeMap;
}

function stepWatchedPipePos(
  masked: string,
  pos: number,
  closeMap: ReadonlyMap<number, number>,
  watch: Set<number>,
): boolean {
  const headRe = /(?:def|defdelegate)(?![\p{ID_Continue}@?!])/uy;
  if (matchSticky(headRe, masked, pos)) return true;
  if (masked[pos] === "(") {
    const close = closeMap.get(pos);
    if (close === undefined) return true;
    const afterClose = skipPipeWs(masked, close + 1);
    if (isSingleDot(masked, afterClose)) {
      watch.add(skipPipeWs(masked, afterClose + 1));
    } else {
      const open = matchSticky(/\([\s;]*/uy, masked, pos);
      watch.add(pos + (open as string).length);
    }
    return false;
  }
  const segRe = /(?:[\p{ID_Continue}@]+[?!]?|:"__(?:S\d+|I|M)__")/uy;
  const seg = matchSticky(segRe, masked, pos);
  if (!seg) return false;
  let end = pos + seg.length;
  if (masked[end] === "(") {
    const close = closeMap.get(end);
    if (close === undefined) return true;
    end = close + 1;
  }
  const afterSeg = skipPipeWs(masked, end);
  if (isSingleDot(masked, afterSeg)) watch.add(skipPipeWs(masked, afterSeg + 1));
  return false;
}

function hasPipedDefOrDelegate(masked: string): boolean {
  const closeMap = buildParenCloseMap(masked);
  const watch = new Set<number>();
  for (const [pos, ch] of masked.split("").entries()) {
    if (ch === "|" && masked[pos + 1] === ">" && masked[pos - 1] !== ":" && masked[pos - 1] !== "<") {
      watch.add(skipPipeWs(masked, pos + 2));
    }
    if (watch.has(pos) && stepWatchedPipePos(masked, pos, closeMap, watch)) return true;
  }
  return false;
}

function hasDisallowedProjectForm(masked: string): boolean {
  return (
    /(?<!\.)\.\s*"__(?:S\d+|I|M)__"/u.test(masked) ||
    /(?<![\p{ID_Continue}@:])(?:defdelegate(?:\s*\([\s;(]*|\s+)(?:project(?![\p{ID_Continue}@?!])|\[)|defoverridable(?![\p{ID_Continue}@?!]|:(?!:)))/u.test(
      masked,
    ) ||
    /(?<![\p{ID_Continue}@:])def\s*\([\s;(]*project(?![\p{ID_Continue}@?!])/u.test(masked) ||
    /\.\s*def\s+project(?![\p{ID_Continue}@?!])/u.test(masked) ||
    /(?<![\p{ID_Continue}@:])(?:def|defdelegate)(?:\s*\([\s;(]*|\s+)unquote(?![\p{ID_Continue}@?!])/u.test(masked) ||
    hasPipedDefOrDelegate(masked) ||
    /\.\s*\|>/u.test(masked)
  );
}

function hasDefaultArgProjectDef(masked: string): boolean {
  const parenHeadRe = /(?<![\p{ID_Continue}@:])def\s+project(?![\p{ID_Continue}@?!])\s*\(/gu;
  for (const match of masked.matchAll(parenHeadRe)) {
    const parenIdx = match.index + match[0].length - 1;
    const tail = masked.slice(parenIdx);
    const parenEnd = findEnvelopeEnd(tail, "(");
    if (parenEnd === undefined) return true;
    const params = tail.slice(0, parenEnd);
    if (params.includes("\\\\") || UNQUOTE_PARAM_RE.test(params)) {
      return true;
    }
  }
  return false;
}

function projectHeadMatches(masked: string): RegExpExecArray[] {
  const headRe = /(?<![\p{ID_Continue}@:])def\s+project(?![\p{ID_Continue}@?!])(?!\s*\(\s*[^)\s])/gu;
  return [...masked.matchAll(headRe)];
}

function extractProjectListBody(
  lexed: LexedElixir,
  label: string,
): { ok: true; body: string } | { ok: false; kind: MutationEngineFailureKind; reason: string } {
  const unsafeInterp = lexed.interpMasked.some(
    (segment) =>
      hasDisallowedProjectForm(segment) || hasDefaultArgProjectDef(segment) || projectHeadMatches(segment).length > 0,
  );
  if (hasDisallowedProjectForm(lexed.masked) || hasDefaultArgProjectDef(lexed.masked) || unsafeInterp) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: `G6: ${label} must define exactly one static def project/0 keyword list`,
    };
  }
  const hits = projectHeadMatches(lexed.masked);
  if (hits.length !== 1) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: `G6: ${label} must define exactly one static def project/0 keyword list`,
    };
  }
  const hit = hits[0] as RegExpExecArray;
  const afterHead = lexed.masked.slice(hit.index + hit[0].length);
  const bodyHead = /^(?:\s*\(\s*\))?(?:(\s+do\b)|(\s*,\s*do:))/u.exec(afterHead);
  if (!bodyHead) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: `G6: ${label} must define exactly one static def project/0 keyword list`,
    };
  }
  const isBlock = bodyHead[1] !== undefined;
  const rest = afterHead.slice(bodyHead[0].length).trimStart();
  const end = findEnvelopeEnd(rest, "[");
  const valid =
    end !== undefined &&
    (isBlock
      ? /^\s*end(?![\w?!])/u.test(rest.slice(end + 1))
      : /^[ \t]*(?:\r?\n(?:\s*$|(?=\s*(?:@|(?!and\b|or\b|in\b|not\b|when\b)[A-Za-z_])))|;|end(?![\w?!])|$)/u.test(
          rest.slice(end + 1),
        ));
  if (!valid) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: `G6: ${label} def project/0 must return a static keyword list literal`,
    };
  }
  return { ok: true, body: rest.slice(1, end) };
}

function extractMixProject(
  lexed: LexedElixir,
  label: string,
): { ok: true; kw: MixKeywords } | { ok: false; kind: MutationEngineFailureKind; reason: string } {
  const listRes = extractProjectListBody(lexed, label);
  if (!listRes.ok) return listRes;
  const kw: MixKeywords = { apps_path: [], test_paths: [], app: [] };
  const entryRe = /^([A-Za-z_]\w*[?!]?):(?!:)([\s\S]+)/u;
  for (const entry of splitDepthZeroCommas(listRes.body)) {
    const match = entryRe.exec(entry);
    if (!match) {
      return {
        ok: false,
        kind: "policy-refusal",
        reason: `G6: ${label} def project/0 contains unsupported non-keyword entry`,
      };
    }
    const key = match[1] as string;
    if (key === "apps_path" || key === "test_paths" || key === "app") {
      kw[key].push((match[2] as string).trim());
    }
  }
  if (kw.app.length > 1) {
    return { ok: false, kind: "policy-refusal", reason: `G6: ${label} declares duplicate app entries` };
  }
  return { ok: true, kw };
}

function resolveMaskedString(expr: string, strings: ReadonlyMap<number, string>): string | undefined {
  const match = /^"__S(\d+)__"$/u.exec(expr);
  return match ? strings.get(Number(match[1])) : undefined;
}

function extractMixAppsPath(
  values: readonly string[],
  strings: ReadonlyMap<number, string>,
): { ok: true; appsPath?: string } | { ok: false; kind: MutationEngineFailureKind; reason: string } {
  if (values.length === 0) return { ok: true };
  if (values.length > 1) {
    return { ok: false, kind: "policy-refusal", reason: "G6: root mix.exs declares duplicate apps_path entries" };
  }
  const resolved = resolveMaskedString(values[0] as string, strings);
  if (!resolved || !isSafeRelativePath(resolved)) {
    return { ok: false, kind: "policy-refusal", reason: "G6: root mix.exs has non-literal or invalid apps_path" };
  }
  return { ok: true, appsPath: resolved };
}

function extractMixTestPaths(
  values: readonly string[],
  strings: ReadonlyMap<number, string>,
  label: string,
): { ok: true; testPaths: string[] } | { ok: false; kind: MutationEngineFailureKind; reason: string } {
  if (values.length === 0) return { ok: true, testPaths: ["test"] };
  if (values.length > 1) {
    return { ok: false, kind: "policy-refusal", reason: `G6: ${label} declares duplicate test_paths entries` };
  }
  const raw = values[0] as string;
  if (!hasSingleEnvelope(raw, "[")) {
    return { ok: false, kind: "policy-refusal", reason: `G6: ${label} has non-literal or invalid test_paths` };
  }
  const items = splitDepthZeroCommas(raw.slice(1, -1));
  if (items.length === 0) {
    return { ok: false, kind: "policy-refusal", reason: `G6: ${label} has non-literal or invalid test_paths` };
  }
  const resolved: string[] = [];
  for (const item of items) {
    const str = resolveMaskedString(item, strings);
    if (!str || !isSafeRelativePath(str)) {
      return { ok: false, kind: "policy-refusal", reason: `G6: ${label} has non-literal or invalid test_paths` };
    }
    resolved.push(str);
  }
  return { ok: true, testPaths: [...new Set(resolved)].sort() };
}

function extractMixAppName(values: readonly string[], fallback: string): string {
  const raw = values[0];
  const match = raw ? /^:([A-Za-z_]\w*)$/u.exec(raw) : null;
  return match ? (match[1] as string) : fallback;
}

function readAndLexMixExs(
  mixPath: string,
  label: string,
):
  | { ok: true; present: false }
  | { ok: true; present: true; lexed: LexedElixir }
  | { ok: false; kind: MutationEngineFailureKind; reason: string } {
  const stat = lstatSync(mixPath, { throwIfNoEntry: false });
  if (!stat) return { ok: true, present: false };
  if (!stat.isFile()) {
    return { ok: false, kind: "policy-refusal", reason: `G6: ${label} must be a regular file` };
  }
  const content = readOptionalUtf8(mixPath);
  if (content === null) {
    return { ok: false, kind: "failed-command", reason: `G6: cannot read ${label}` };
  }
  const lexed = lexElixirSource(content);
  if (!lexed.ok) {
    return { ok: false, kind: "policy-refusal", reason: `G6: ${label} has malformed Elixir syntax` };
  }
  return { ok: true, present: true, lexed };
}

function verifyAppsRootContained(
  scanRoot: string,
  appsRoot: string,
): { ok: true; isDir: boolean } | { ok: false; kind: MutationEngineFailureKind; reason: string } {
  const stat = lstatSync(appsRoot, { throwIfNoEntry: false });
  if (!stat) return { ok: true, isDir: false };
  if (!stat.isDirectory()) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: "G6: umbrella apps_path must be a directory inside the repository",
    };
  }
  const rootReal = realpathSync(scanRoot);
  const appsReal = realpathSync(appsRoot);
  if (!appsReal.startsWith(`${rootReal}/`)) {
    return { ok: false, kind: "policy-refusal", reason: "G6: umbrella apps_path escapes repository root" };
  }
  return { ok: true, isDir: true };
}

function discoverUmbrellaApps(
  scanRoot: string,
  appsDir: string,
  appsRoot: string,
): { ok: true; apps: MuexAppInfo[] } | { ok: false; kind: MutationEngineFailureKind; reason: string } {
  const apps: MuexAppInfo[] = [];
  const seenNames = new Map<string, string>();
  for (const entry of readdirSync(appsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isSafeElixirPathSegment(entry.name)) continue;
    const dir = `${appsDir}/${entry.name}`;
    const mixFile = readAndLexMixExs(join(scanRoot, dir, "mix.exs"), `${dir}/mix.exs`);
    if (!mixFile.ok) return mixFile;
    if (!mixFile.present) continue;
    const project = extractMixProject(mixFile.lexed, `${dir}/mix.exs`);
    if (!project.ok) return project;
    const testPathsRes = extractMixTestPaths(project.kw.test_paths, mixFile.lexed.strings, `${dir}/mix.exs`);
    if (!testPathsRes.ok) return testPathsRes;
    const name = extractMixAppName(project.kw.app, entry.name);
    const prevDir = seenNames.get(name);
    if (prevDir !== undefined) {
      return {
        ok: false,
        kind: "policy-refusal",
        reason: `G6: duplicate umbrella app name "${name}" in ${prevDir} and ${dir}`,
      };
    }
    seenNames.set(name, dir);
    apps.push({ name, dir, testPaths: testPathsRes.testPaths.map((tp) => `${dir}/${tp}`) });
  }
  return { ok: true, apps };
}

function discoverMuexWorkspace(scanRoot: string | undefined): MuexWorkspaceResult {
  if (!scanRoot) return { ok: true, kind: "plain", apps: [], testPaths: ["test"] };
  const rootMix = readAndLexMixExs(join(scanRoot, "mix.exs"), "root mix.exs");
  if (!rootMix.ok) return rootMix;
  let rootParsed: { kw: MixKeywords; strings: Map<number, string> } | undefined;
  if (rootMix.present) {
    const project = extractMixProject(rootMix.lexed, "root mix.exs");
    if (!project.ok) return project;
    rootParsed = { kw: project.kw, strings: rootMix.lexed.strings };
  }
  const appsPathRes = rootParsed
    ? extractMixAppsPath(rootParsed.kw.apps_path, rootParsed.strings)
    : { ok: true as const };
  if (!appsPathRes.ok) return appsPathRes;
  const explicit = appsPathRes.appsPath !== undefined;
  const appsDir = appsPathRes.appsPath ?? "apps";
  const appsRoot = join(scanRoot, appsDir);
  const appsCheck = verifyAppsRootContained(scanRoot, appsRoot);
  if (!appsCheck.ok) return appsCheck;
  if (explicit || appsCheck.isDir) {
    const discovered = appsCheck.isDir
      ? discoverUmbrellaApps(scanRoot, appsDir, appsRoot)
      : { ok: true as const, apps: [] };
    if (!discovered.ok) return discovered;
    return { ok: true, kind: "umbrella", apps: discovered.apps, testPaths: [] };
  }
  const testPathsRes = rootParsed
    ? extractMixTestPaths(rootParsed.kw.test_paths, rootParsed.strings, "root mix.exs")
    : { ok: true as const, testPaths: ["test"] };
  if (!testPathsRes.ok) return testPathsRes;
  return { ok: true, kind: "plain", apps: [], testPaths: testPathsRes.testPaths };
}

function planModeRuns(
  mode: EngineRunSpec["mode"],
  files: readonly string[],
  workspace: Extract<MuexWorkspaceResult, { ok: true }>,
): EngineRunSpec[] {
  if (files.length === 0) return [];
  const sortedFiles = [...files].sort();
  if (workspace.kind === "plain") {
    return [{ id: mode, mode, files: sortedFiles, testPaths: workspace.testPaths }];
  }
  const byDir = new Map<string, { app: MuexAppInfo; files: string[] }>();
  const unowned: string[] = [];
  for (const file of sortedFiles) {
    const owner = workspace.apps.find((app) => file.startsWith(`${app.dir}/`));
    if (!owner) {
      unowned.push(file);
      continue;
    }
    const existing = byDir.get(owner.dir);
    if (existing) existing.files.push(file);
    else byDir.set(owner.dir, { app: owner, files: [file] });
  }
  const runs: EngineRunSpec[] = [...byDir.values()]
    .sort((left, right) => left.app.name.localeCompare(right.app.name))
    .map((bucket) => ({
      id: `${mode}-${bucket.app.name}`,
      mode,
      files: bucket.files,
      app: bucket.app.name,
      testPaths: bucket.app.testPaths,
    }));
  if (unowned.length > 0) {
    runs.push({
      id: `${mode}-unowned`,
      mode,
      files: unowned,
      testPaths: [],
      unownedFiles: unowned,
      planError: {
        kind: "policy-refusal",
        reason: `G6: muex umbrella source file(s) outside apps directories: ${unowned.join(", ")}`,
      },
    });
  }
  return runs;
}

function planMuexRuns(
  selection: EngineSelectionPlan,
  lane: MutationEngineLane,
  ctx?: { scanRoot: string; candidateFiles: readonly string[]; baseFiles: readonly string[] },
): EngineRunSpec[] {
  const workspace = discoverMuexWorkspace(ctx?.scanRoot);
  if (!workspace.ok) {
    return [
      {
        id: "workspace-error",
        mode: "whole-scope",
        files: [],
        planError: { kind: workspace.kind, reason: workspace.reason },
      },
    ];
  }
  if (lane === "corpus" || lane === "broad") {
    return planModeRuns("whole-scope", selection.wholeFiles, workspace);
  }
  if (lane === "compare") {
    const wholeRuns = planModeRuns("whole-files", selection.wholeFiles, workspace);
    return [
      ...wholeRuns.map((run) => ({ ...run, id: `base-${run.id}`, revision: "base" as const })),
      ...wholeRuns.map((run) => ({ ...run, id: `candidate-${run.id}`, revision: "candidate" as const })),
      ...planModeRuns("new-files", selection.measuredNewFiles, workspace),
    ];
  }
  return [
    ...planModeRuns("changed-lines", selection.changedLineFiles, workspace),
    ...planModeRuns("new-files", selection.measuredNewFiles, workspace),
  ];
}

function buildMuexRequiredFlags(ctx: {
  mode: "count" | "measure";
  run: EngineRunSpec;
  outputPath: string;
  baseSha: string;
}): string[] {
  const testPaths = ctx.run.testPaths?.length ? ctx.run.testPaths : ["test"];
  const flags = ["--files", ctx.run.files.join(","), "--test-paths", testPaths.join(",")];
  if (ctx.run.mode === "changed-lines") {
    flags.push("--since", ctx.baseSha);
  }
  flags.push(
    "--format",
    "json",
    "--output",
    ctx.outputPath,
    "--no-filter",
    "--no-optimize",
    "--keep-metadata-mutations",
    "--fail-at",
    "0",
  );
  if (ctx.mode === "count") {
    flags.push("--verbose");
  }
  return flags;
}

function mapExecError(
  error: { code: ExecErrorCode; message: string },
  label: string,
): { ok: false; kind: MutationEngineFailureKind; reason: string } {
  if (error.code === "ENOENT") {
    return { ok: false, kind: "missing-tool", reason: "G6: mix is not installed" };
  }
  if (error.code === "ETIMEDOUT") {
    return { ok: false, kind: "deadline-exceeded", reason: `G6: ${label} timed out` };
  }
  if (error.code === "ECANCELED") {
    return { ok: false, kind: "failed-command", reason: `G6: ${label} failed: ${error.message}` };
  }
  return { ok: false, kind: "incomplete-report", reason: `G6: ${label} output exceeded buffer limit` };
}

async function runMuexControl(
  ctx: Parameters<MutationEngineAdapter["runControl"]>[0],
): ReturnType<MutationEngineAdapter["runControl"]> {
  const workspace = discoverMuexWorkspace(ctx.cwd);
  if (!workspace.ok) return workspace;
  if (workspace.kind === "umbrella") return { ok: true };
  const result = await runOwned(
    ["mix", "test"],
    { cwd: ctx.cwd, env: muexChildEnv(ctx.env), timeoutMs: ctx.timeoutMs, maxBytes: 16_777_216 },
    ctx.host,
  );
  if (result.error) return mapExecError(result.error, "unmutated mix test control");
  if (result.status !== 0) {
    return {
      ok: false,
      kind: "failed-command",
      reason: `G6: unmutated mix test control failed (exit ${String(result.status ?? result.signal)}); refusing muex run`,
    };
  }
  return { ok: true };
}

async function runMuexPreRunCount(ctx: {
  cwd: string;
  env: Record<string, string | undefined>;
  host?: ExecHost;
  run: EngineRunSpec;
  argv: readonly string[];
  outputPath: string;
  timeoutMs: number;
}): Promise<EnginePreRunCountResult> {
  if (ctx.run.planError) {
    return { ok: false, kind: ctx.run.planError.kind, reason: ctx.run.planError.reason };
  }
  const result = await runOwned(
    ["mix", "muex", ...ctx.argv],
    {
      cwd: ctx.cwd,
      env: muexChildEnv(ctx.env),
      timeoutMs: ctx.timeoutMs,
      maxBytes: 16_777_216,
      stopOnStdoutLine: isMuexTestingTrigger,
    },
    ctx.host,
  );
  if (result.error) return mapExecError(result.error, "muex pre-run count");
  const outputExists = lstatSync(ctx.outputPath, { throwIfNoEntry: false }) !== undefined;
  return parseMuexCountOutput({
    stdout: result.stdout,
    status: result.status,
    signal: result.signal,
    stoppedEarly: result.stoppedEarly,
    outputPath: ctx.outputPath,
    outputExists,
  });
}

async function runMuexMeasured(ctx: {
  cwd: string;
  env: Record<string, string | undefined>;
  host?: ExecHost;
  argv: readonly string[];
  timeoutMs: number;
}): Promise<{ ok: true } | { ok: false; kind: MutationEngineFailureKind; reason: string }> {
  const result = await runOwned(
    ["mix", "muex", ...ctx.argv],
    { cwd: ctx.cwd, env: muexChildEnv(ctx.env), timeoutMs: ctx.timeoutMs, maxBytes: 16_777_216 },
    ctx.host,
  );
  if (result.error) return mapExecError(result.error, "muex measured run");
  if (result.status !== 0) {
    const baselineFailed = result.stderr.includes("do not pass with NO mutation");
    return {
      ok: false,
      kind: "failed-command",
      reason: baselineFailed
        ? "G6: muex umbrella baseline failed; measurement invalidated"
        : `G6: muex measured run failed (exit ${String(result.status ?? result.signal)})`,
    };
  }
  return { ok: true };
}

export function createMuexAdapter(): MutationEngineAdapter {
  return {
    name: MUEX_ENGINE_NAME,
    languages: ["elixir"],
    canonicalLeg: "linux-arm64",
    selectionRule: MUEX_SELECTION_RULE,
    builtInOmissions: MUEX_BUILT_IN_OMISSIONS,
    optionsAllowlist: MUEX_OPTIONS_ALLOWLIST,
    outcomeTable: MUEX_OUTCOME_TABLE,
    measureNewSource: true,
    readPin: ({ lockTools }) => nonEmptyText(lockTools[MUEX_ENGINE_NAME]),
    readInstalledVersion: async ({ cwd }) => readMuexInstalledVersion(cwd),
    runControl: runMuexControl,
    planRuns: planMuexRuns,
    buildRequiredFlags: buildMuexRequiredFlags,
    runPreRunCount: runMuexPreRunCount,
    runMeasured: runMuexMeasured,
    parseReport: ({ outputPath, run }) => {
      const raw = readOptionalUtf8(outputPath);
      if (raw === null) {
        return { ok: false, kind: "incomplete-report", reason: `G6: cannot read muex report at ${outputPath}` };
      }
      const parsed = parseMuexReport(raw);
      if (!parsed.ok) return parsed;
      const allowedFiles = new Set(run.files);
      const unexpected = parsed.mutants.find((mutant) => !allowedFiles.has(mutant.file));
      if (unexpected) {
        return {
          ok: false,
          kind: "incomplete-report",
          reason: `G6: muex report contains out-of-scope file "${unexpected.file}"`,
        };
      }
      return parsed;
    },
  };
}
