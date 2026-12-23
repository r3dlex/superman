export type TomlStatement =
  | { kind: "table"; isArray: boolean; segments: string[] }
  | { kind: "assignment"; segments: string[]; rawValue: string };

export type TomlLine = { source: string; statement?: TomlStatement };

type ScannedStatement = { statement?: TomlStatement; end: number };

export type TomlQuoteState = { quote: "'" | '"' | null; triple: boolean };

const TOML_SIMPLE_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  b: "\b",
  t: "\t",
  n: "\n",
  f: "\f",
  r: "\r",
};

export function escapeTomlString(value: string): string {
  return JSON.stringify(value).slice(1, -1).replaceAll("\x7f", "\\u007f");
}

function tomlError(reason: string): never {
  throw new Error(reason);
}

function matchSticky(pattern: RegExp, src: string, start: number): RegExpExecArray | null {
  pattern.lastIndex = start;
  return pattern.exec(src);
}

function skipInlineSpace(src: string, start: number): number {
  const match = matchSticky(/[ \t]*/uy, src, start) as RegExpExecArray;
  return start + match[0].length;
}

function skipToEol(src: string, start: number): number {
  const nl = src.indexOf("\n", start);
  return nl < 0 ? src.length : nl;
}

function decodeTomlUnicode(hex: string): string {
  const codePoint = Number.parseInt(hex, 16);
  if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) tomlError("invalid unicode escape");
  return String.fromCodePoint(codePoint);
}

function decodeTomlBasicStringBody(body: string): string {
  return body.replace(
    /\\(?:(["\\btnfr])|u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|(.))/gsu,
    (_full, simple: string | undefined, u4: string | undefined, u8: string | undefined) => {
      if (simple !== undefined) return TOML_SIMPLE_ESCAPES[simple] as string;
      const hex = u4 ?? u8;
      if (!hex) tomlError("invalid escape sequence");
      return decodeTomlUnicode(hex);
    },
  );
}

export function readTomlBasicString(src: string, start: number): { value: string; next: number } {
  const match = matchSticky(/"((?:[^"\\\n]|\\[^\n])*)"/uy, src, start);
  if (!match) tomlError("unterminated string");
  return { value: decodeTomlBasicStringBody(match[1] as string), next: start + match[0].length };
}

export function readTomlLiteralString(src: string, start: number): { value: string; next: number } {
  const match = matchSticky(/'([^'\n]*)'/uy, src, start);
  if (!match) tomlError("unterminated string");
  return { value: match[1] as string, next: start + match[0].length };
}

function advanceTomlMultilineEscape(src: string, pos: number): number {
  const afterWs = skipInlineSpace(src, pos + 1);
  if (src[afterWs] === "\n") return afterWs;
  const esc = matchSticky(/\\(?:["\\btnfr]|u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8}))/uy, src, pos);
  if (!esc) tomlError("invalid escape sequence");
  const hex = esc[1] ?? esc[2];
  if (hex) decodeTomlUnicode(hex);
  return pos + esc[0].length;
}

function scanTomlMultilineBasic(src: string, start: number): number {
  let cursor = 0;
  for (const match of src.slice(start + 3).matchAll(/\\|"{3,}/gu)) {
    const pos = start + 3 + match.index;
    if (match[0] === "\\") {
      if (pos >= cursor) cursor = advanceTomlMultilineEscape(src, pos);
    } else {
      const runLen = pos + match[0].length - Math.max(pos, cursor);
      if (runLen >= 6) tomlError("invalid multiline string delimiter");
      if (runLen >= 3) return pos + match[0].length;
    }
  }
  tomlError("unterminated multiline string");
}

function scanTomlMultilineLiteral(src: string, start: number): number {
  const match = /'{3,}/u.exec(src.slice(start + 3));
  if (!match) tomlError("unterminated multiline string");
  if (match[0].length >= 6) tomlError("invalid multiline string delimiter");
  return start + 3 + match.index + match[0].length;
}

function readTomlKeySegment(src: string, start: number): { key: string; next: number } {
  if (src[start] === '"') {
    const parsed = readTomlBasicString(src, start);
    return { key: parsed.value, next: parsed.next };
  }
  if (src[start] === "'") {
    const parsed = readTomlLiteralString(src, start);
    return { key: parsed.value, next: parsed.next };
  }
  const bare = matchSticky(/[A-Za-z0-9_-]+/uy, src, start);
  if (!bare) tomlError("invalid key");
  return { key: bare[0], next: start + bare[0].length };
}

export function readTomlDottedKey(src: string, start: number): { segments: string[]; next: number } {
  let seg = readTomlKeySegment(src, skipInlineSpace(src, start));
  const segments = [seg.key];
  let pos = skipInlineSpace(src, seg.next);
  for (const _ch of src) {
    if (src[pos] !== ".") break;
    seg = readTomlKeySegment(src, skipInlineSpace(src, pos + 1));
    segments.push(seg.key);
    pos = skipInlineSpace(src, seg.next);
  }
  return { segments, next: pos };
}

function assertRestOfLineBlankOrComment(src: string, start: number): number {
  const pos = skipInlineSpace(src, start);
  if (pos === src.length || src[pos] === "\n") return pos;
  if (src[pos] === "#") return skipToEol(src, pos);
  tomlError("unexpected trailing token");
}

function advanceCompositeToken(src: string, pos: number, tok: string, stack: Array<"[" | "{">): number {
  if (tok === "#") return skipToEol(src, pos);
  if (tok === '"""') return scanTomlMultilineBasic(src, pos);
  if (tok === "'''") return scanTomlMultilineLiteral(src, pos);
  if (tok === '"') return readTomlBasicString(src, pos).next;
  if (tok === "'") return readTomlLiteralString(src, pos).next;
  if (tok === "[" || tok === "{") {
    stack.push(tok);
    return pos;
  }
  if (stack.pop() !== (tok === "]" ? "[" : "{")) tomlError("unbalanced brackets");
  return pos + 1;
}

function scanTomlComposite(src: string, start: number): number {
  const stack: Array<"[" | "{"> = [src[start] as "[" | "{"];
  let cursor = 0;
  for (const match of src.slice(start + 1).matchAll(/#|"""|'''|"|'|[[\]{}]/gu)) {
    const pos = start + 1 + match.index;
    if (pos < cursor) continue;
    cursor = advanceCompositeToken(src, pos, match[0], stack);
    if (stack.length === 0) return cursor;
  }
  tomlError("unbalanced brackets");
}

function scanTomlBareScalar(src: string, start: number): { valueEnd: number; stmtEnd: number } {
  const eol = skipToEol(src, start);
  const body = src.slice(start, eol).split("#")[0] as string;
  if (/["'[\]{}]/u.test(body)) tomlError("invalid bare value");
  return { valueEnd: start + body.length, stmtEnd: eol };
}

function scanTomlValue(src: string, start: number): { valueEnd: number; stmtEnd: number } {
  const pos = skipInlineSpace(src, start);
  if (pos === src.length || src[pos] === "\n" || src[pos] === "#") tomlError("missing value");
  const ch = src[pos] as string;
  let valueEnd: number;
  if (src.startsWith('"""', pos)) valueEnd = scanTomlMultilineBasic(src, pos);
  else if (src.startsWith("'''", pos)) valueEnd = scanTomlMultilineLiteral(src, pos);
  else if (ch === '"') valueEnd = readTomlBasicString(src, pos).next;
  else if (ch === "'") valueEnd = readTomlLiteralString(src, pos).next;
  else if (ch === "[" || ch === "{") valueEnd = scanTomlComposite(src, pos);
  else return scanTomlBareScalar(src, pos);
  return { valueEnd, stmtEnd: assertRestOfLineBlankOrComment(src, valueEnd) };
}

function parseTomlHeader(src: string, first: number): ScannedStatement {
  const isArray = src[first + 1] === "[";
  const { segments, next } = readTomlDottedKey(src, first + (isArray ? 2 : 1));
  const closePos = skipInlineSpace(src, next);
  const closeDelim = isArray ? "]]" : "]";
  if (!src.startsWith(closeDelim, closePos)) tomlError("unterminated table header");
  const end = assertRestOfLineBlankOrComment(src, closePos + closeDelim.length);
  return { statement: { kind: "table", isArray, segments }, end };
}

function parseTomlAssignment(src: string, first: number): ScannedStatement {
  const { segments, next } = readTomlDottedKey(src, first);
  const eqPos = skipInlineSpace(src, next);
  if (src[eqPos] !== "=") tomlError("expected '=' after key");
  const { valueEnd, stmtEnd } = scanTomlValue(src, eqPos + 1);
  const rawValue = src.slice(eqPos + 1, valueEnd).trim();
  return { statement: { kind: "assignment", segments, rawValue }, end: stmtEnd };
}

function collectLineStarts(src: string): number[] {
  const starts = [0];
  for (const match of src.matchAll(/\n/gu)) starts.push(match.index + 1);
  return starts;
}

function readTomlStatement(src: string, first: number): ScannedStatement {
  if (first === src.length || src[first] === "\n" || src[first] === "#") return { end: skipToEol(src, first) };
  return src[first] === "[" ? parseTomlHeader(src, first) : parseTomlAssignment(src, first);
}

export function scanTomlLines(text: string): { lines: TomlLine[]; error?: string } {
  const src = text.replace(/^\uFEFF/u, "").replaceAll("\r\n", "\n");
  const lines: TomlLine[] = [];
  let cursor = 0;
  try {
    for (const lineStart of collectLineStarts(src)) {
      if (lineStart < cursor) continue;
      const { statement, end } = readTomlStatement(src, skipInlineSpace(src, lineStart));
      lines.push({ source: src.slice(lineStart, end), statement });
      cursor = end + 1;
    }
  } catch (error) {
    return { lines, error: (error as Error).message };
  }
  return { lines };
}

export function parseTomlStatements(text: string): { statements: TomlStatement[]; error?: string } {
  const { lines, error } = scanTomlLines(text);
  return { statements: lines.flatMap(({ statement }) => statement ?? []), error };
}

function skipTomlWsAndComments(src: string, start: number): number {
  const match = matchSticky(/(?:[ \t\n]|#[^\n]*)*/uy, src, start) as RegExpExecArray;
  return start + match[0].length;
}

function skipTomlInlineValue(src: string, start: number): number {
  if (src.startsWith('"""', start)) return scanTomlMultilineBasic(src, start);
  if (src.startsWith("'''", start)) return scanTomlMultilineLiteral(src, start);
  const ch = src[start];
  if (ch === '"') return readTomlBasicString(src, start).next;
  if (ch === "'") return readTomlLiteralString(src, start).next;
  if (ch === "[" || ch === "{") return scanTomlComposite(src, start);
  const bare = matchSticky(/[^ \t\n,#}]+/uy, src, start);
  if (!bare || /["'[\]{}=]/u.test(bare[0])) tomlError("invalid bare value");
  return start + bare[0].length;
}

export function scanTomlInlineTableTopKeys(raw: string): string[] | undefined {
  if (!raw.startsWith("{")) return undefined;
  const end = raw.length - 1;
  const keys: string[] = [];
  let pos = skipTomlWsAndComments(raw, 1);
  try {
    for (const _ch of raw) {
      if (pos >= end) break;
      const { segments, next } = readTomlDottedKey(raw, pos);
      keys.push(segments[0]);
      pos = skipTomlWsAndComments(raw, next);
      if (raw[pos] !== "=") return undefined;
      pos = skipTomlWsAndComments(raw, pos + 1);
      pos = skipTomlWsAndComments(raw, skipTomlInlineValue(raw, pos));
      if (pos === end) break;
      if (raw[pos] !== ",") return undefined;
      pos = skipTomlWsAndComments(raw, pos + 1);
      if (pos === end) return undefined;
    }
  } catch {
    return undefined;
  }
  return keys;
}

export function walkTomlText(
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

export function splitTomlItems(raw: string): string[] {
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
  items.push(current.trim());
  return items;
}

export function splitTomlList(raw: string): string[] {
  const items = splitTomlItems(raw);
  return items.at(-1) === "" ? items.slice(0, -1) : items;
}

export function scanTomlLine(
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
