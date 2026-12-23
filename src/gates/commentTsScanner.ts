import type { ScannedComment } from "../core/syntax/jsonc.ts";

export type TsJsScanOptions = {
  jsx: boolean;
  typescript: boolean;
};

type TokenKind =
  | "id"
  | "kw"
  | "prop"
  | "str"
  | "tpl"
  | "num"
  | "regex"
  | "jsx"
  | "punct"
  | "rparen-ctrl"
  | "rbrace-expr"
  | "rbrace-block"
  | "type-end";

type Token = { kind: TokenKind; value: string };

type JsxPhase = "open-tag" | "attr-eq" | "attr-val" | "children" | "close-name" | "close-gt";

type ContextFrame =
  | { kind: "brace"; brace: "block" | "expr" }
  | { kind: "template-expr" }
  | { kind: "jsx-expr" }
  | { kind: "jsx-type-args"; depth: number; templateBraces: number[] }
  | { kind: "jsx-tag"; tagName: string; phase: JsxPhase };

type ParenEntry = {
  isCtrl: boolean;
  isForHeader: boolean;
  sawForSeparator: boolean;
  contextDepth: number;
  bracketDepth: number;
};

type TernaryEntry = {
  parenDepth: number;
  contextDepth: number;
  bracketDepth: number;
};

type ScannerRegexes = {
  ws: RegExp;
  lineTerm: RegExp;
  lineRest: RegExp;
  dqStr: RegExp;
  sqStr: RegExp;
  tplSeg: RegExp;
  regex: RegExp;
  jsxDq: RegExp;
  jsxSq: RegExp;
  ident: RegExp;
  number: RegExp;
  jsxTag: RegExp;
  jsxAttr: RegExp;
  jsxStart: RegExp;
};

type ScanCursor = {
  text: string;
  lineStarts: number[];
  index: number;
  jsx: boolean;
  typescript: boolean;
  regexes: ScannerRegexes;
  beforeCode: boolean;
  atLineStart: boolean;
  hadNewline?: boolean;
  prevToken: Token | undefined;
  prevPrevToken: Token | undefined;
  contexts: ContextFrame[];
  parens: ParenEntry[];
  bracketDepth: number;
  pendingDeclExprDepth: number | undefined;
  inTypeAssertion: boolean;
  typeAngleDepth: number;
  ternaries: TernaryEntry[];
  comments: ScannedComment[];
};

function createScannerRegexes(): ScannerRegexes {
  return {
    ws: /\s+/uy,
    lineTerm: /[\r\n\u2028\u2029]/u,
    lineRest: /[^\r\n\u2028\u2029]*/uy,
    dqStr: /"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n])*"/uy,
    sqStr: /'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n])*'/uy,
    tplSeg: /(?:\\[\s\S]|[^\\`$]|\$(?!\{))*(?:`|\$\{)/uy,
    regex:
      /\/(?:\\[^\r\n\u2028\u2029]|\[(?:\\[^\r\n\u2028\u2029]|[^\]\\\r\n\u2028\u2029])*\]|[^/\\[\r\n\u2028\u2029])+\//uy,
    jsxDq: /"[^"]*"/uy,
    jsxSq: /'[^']*'/uy,
    ident: /[\p{ID_Start}$_][\p{ID_Continue}$]*/uy,
    number: /(?:\d|\.\d)[\w.]*/uy,
    jsxTag: /[\p{ID_Start}$_][\p{ID_Continue}$.:-]*/uy,
    jsxAttr: /[\p{ID_Start}$_][\p{ID_Continue}$:-]*/uy,
    jsxStart: /[\p{ID_Start}$_]/u,
  };
}

const REGEX_PREV_KW = new Set([
  "return",
  "case",
  "default",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "await",
  "yield",
  "else",
  "do",
  "debugger",
  "break",
  "continue",
  "of",
  "as",
  "satisfies",
]);

const EXPR_OPERATOR_KW = new Set([
  "return",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "await",
  "yield",
  "of",
  "as",
  "satisfies",
]);

const CTRL_PAREN_KW = new Set(["if", "while", "for", "with"]);
const NON_REGEX_PUNCT = new Set([")", "]", "++", "--", "."]);
const STMT_BOUNDARY_PUNCT = new Set([";", "{", "=>", ":"]);
const TYPE_ASSERTION_KEEP_PUNCT = new Set(["|", "&", "<", ".", "[", "("]);
const MULTI_CHAR_PUNCT: readonly string[] = ["...", "=>", "++", "--", "!=", "??", "&&", "||", "<=", "<<"];

function isAsciiDigit(c: string): boolean {
  return c >= "0" && c <= "9";
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (const match of text.matchAll(/\r\n|[\r\n\u2028\u2029]/gu)) {
    starts.push(match.index + match[0].length);
  }
  return starts;
}

function positionAt(lineStarts: readonly number[], offset: number): { line: number; column: number } {
  const lineIndex = lineStarts.findLastIndex((start) => start <= offset);
  return { line: lineIndex + 1, column: offset - lineStarts[lineIndex] + 1 };
}

function emitComment(cursor: ScanCursor, start: number, end: number): void {
  const pos = positionAt(cursor.lineStarts, start);
  cursor.comments.push({
    line: pos.line,
    column: pos.column,
    text: cursor.text.slice(start, end),
    beforeCode: cursor.beforeCode,
  });
}

function pushToken(cursor: ScanCursor, token: Token): void {
  cursor.beforeCode = false;
  cursor.atLineStart = false;
  cursor.hadNewline = false;
  cursor.prevPrevToken = cursor.prevToken;
  cursor.prevToken = token;
}

function clearTypeAssertionIfTopLevel(cursor: ScanCursor): void {
  if (cursor.typeAngleDepth === 0) cursor.inTypeAssertion = false;
}

function pruneTernaries(cursor: ScanCursor): void {
  cursor.ternaries = cursor.ternaries.filter(
    (entry) =>
      entry.parenDepth <= cursor.parens.length &&
      entry.contextDepth <= cursor.contexts.length &&
      entry.bracketDepth <= cursor.bracketDepth,
  );
}

function consumeWs(cursor: ScanCursor): number | undefined {
  cursor.regexes.ws.lastIndex = cursor.index;
  const match = cursor.regexes.ws.exec(cursor.text);
  if (!match) return undefined;
  if (cursor.regexes.lineTerm.test(match[0])) {
    cursor.atLineStart = true;
    cursor.hadNewline = true;
    clearTypeAssertionIfTopLevel(cursor);
  }
  return cursor.index + match[0].length;
}

function canPrecedeRegex(cursor: ScanCursor): boolean {
  const prev = cursor.prevToken;
  if (!prev) return true;
  if (prev.kind === "rparen-ctrl" || prev.kind === "rbrace-block") return true;
  if (prev.kind === "str" && cursor.hadNewline) {
    const before = cursor.prevPrevToken;
    return before?.kind === "id" && (before.value === "from" || before.value === "import");
  }
  if (prev.kind === "punct") return !NON_REGEX_PUNCT.has(prev.value);
  return prev.kind === "kw" && REGEX_PREV_KW.has(prev.value);
}

function isValueExpressionPosition(token: Token | undefined): boolean {
  if (!token) return false;
  if (token.kind === "punct") {
    return !STMT_BOUNDARY_PUNCT.has(token.value) && !NON_REGEX_PUNCT.has(token.value);
  }
  return token.kind === "kw" && EXPR_OPERATOR_KW.has(token.value);
}

function isExprBraceStart(cursor: ScanCursor): boolean {
  const prev = cursor.prevToken;
  if (prev?.kind === "punct" && prev.value === ":") {
    const top = cursor.contexts.at(-1);
    return top?.kind === "brace" && top.brace === "expr";
  }
  if (prev?.value === "default" && cursor.prevPrevToken?.value === "export") return true;
  if (isValueExpressionPosition(prev)) return true;
  if (cursor.parens.length === cursor.pendingDeclExprDepth) {
    cursor.pendingDeclExprDepth = undefined;
    return true;
  }
  return false;
}

function scanLineComment(cursor: ScanCursor): number {
  const start = cursor.index;
  cursor.regexes.lineRest.lastIndex = start;
  const match = cursor.regexes.lineRest.exec(cursor.text) as RegExpExecArray;
  const end = start + match[0].length;
  emitComment(cursor, start, end);
  return end;
}

function scanBlockComment(cursor: ScanCursor): number {
  const start = cursor.index;
  const close = cursor.text.indexOf("*/", start + 2);
  if (close === -1) throw new Error("Unterminated block comment");
  const end = close + 2;
  const raw = cursor.text.slice(start, end);
  emitComment(cursor, start, end);
  if (cursor.regexes.lineTerm.test(raw)) {
    cursor.atLineStart = true;
    cursor.hadNewline = true;
    clearTypeAssertionIfTopLevel(cursor);
  }
  return end;
}

function scanStringLiteral(cursor: ScanCursor, quote: '"' | "'"): number {
  const re = quote === '"' ? cursor.regexes.dqStr : cursor.regexes.sqStr;
  re.lastIndex = cursor.index;
  const match = re.exec(cursor.text);
  if (!match) throw new Error("Unterminated string literal");
  pushToken(cursor, { kind: "str", value: quote });
  return cursor.index + match[0].length;
}

function matchTemplateSegment(cursor: ScanCursor): { end: number; opensExpr: boolean } {
  const start = cursor.index + 1;
  cursor.regexes.tplSeg.lastIndex = start;
  const match = cursor.regexes.tplSeg.exec(cursor.text);
  if (!match) throw new Error("Unterminated template literal");
  return { end: start + match[0].length, opensExpr: match[0].endsWith("${") };
}

function scanTemplateSegment(cursor: ScanCursor): number {
  const { end, opensExpr } = matchTemplateSegment(cursor);
  if (opensExpr) {
    cursor.beforeCode = false;
    cursor.atLineStart = false;
    cursor.prevPrevToken = undefined;
    cursor.prevToken = undefined;
    cursor.contexts.push({ kind: "template-expr" });
    return end;
  }
  pushToken(cursor, { kind: "tpl", value: "`" });
  return end;
}

function scanRegexLiteral(cursor: ScanCursor): number {
  cursor.regexes.regex.lastIndex = cursor.index;
  const match = cursor.regexes.regex.exec(cursor.text);
  if (!match) throw new Error("Unterminated regular-expression literal");
  pushToken(cursor, { kind: "regex", value: "/re/" });
  return cursor.index + match[0].length;
}

function tryWsOrComment(cursor: ScanCursor): number | undefined {
  const ws = consumeWs(cursor);
  if (ws !== undefined) return ws;
  if (cursor.text.startsWith("//", cursor.index)) return scanLineComment(cursor);
  if (cursor.text.startsWith("/*", cursor.index)) return scanBlockComment(cursor);
  return undefined;
}

function skipWsOnly(text: string, pos: number, wsRe: RegExp): number {
  wsRe.lastIndex = pos;
  const match = wsRe.exec(text);
  return match ? pos + match[0].length : pos;
}

function readJsxTagToken(text: string, pos: number, tagRe: RegExp): string {
  tagRe.lastIndex = pos;
  const match = tagRe.exec(text);
  return match ? match[0] : "";
}

function skipQuotedAt(text: string, pos: number, quote: '"' | "'", regexes: ScannerRegexes): number {
  const re = quote === '"' ? regexes.dqStr : regexes.sqStr;
  re.lastIndex = pos;
  const match = re.exec(text);
  return match ? pos + match[0].length : text.length;
}

function parenDepthDelta(ch: string | undefined): number {
  if (ch === "(") return 1;
  return ch === ")" ? -1 : 0;
}

function findMatchingParen(text: string, openParenPos: number, regexes: ScannerRegexes): number {
  let pos = openParenPos + 1;
  let depth = 1;
  for (const _ of new Uint8Array(text.length)) {
    const ch = text[pos];
    if (ch === '"' || ch === "'") {
      pos = skipQuotedAt(text, pos, ch, regexes);
      continue;
    }
    depth += parenDepthDelta(ch);
    if (depth === 0) return pos;
    pos++;
  }
  return text.length;
}

function isTsGenericCallSignature(text: string, tagName: string, gtPos: number, regexes: ScannerRegexes): boolean {
  const afterGt = skipWsOnly(text, gtPos + 1, regexes.ws);
  if (text[afterGt] !== "(") return false;
  const closeParen = findMatchingParen(text, afterGt, regexes);
  const afterParen = skipWsOnly(text, closeParen + 1, regexes.ws);
  if (text.startsWith("=>", afterParen)) return true;
  return text[afterParen] === ":" && !text.includes(`</${tagName}`);
}

function isTsGenericArrowStart(cursor: ScanCursor, openAngleIndex: number): boolean {
  const { text, regexes } = cursor;
  const first = readJsxTagToken(text, openAngleIndex + 1, regexes.jsxTag);
  let pos = skipWsOnly(text, openAngleIndex + 1 + first.length, regexes.ws);
  if (first === "const" && regexes.jsxStart.test(text[pos] ?? "")) {
    const second = readJsxTagToken(text, pos, regexes.jsxTag);
    pos = skipWsOnly(text, pos + second.length, regexes.ws);
  }
  const next = text[pos];
  if (next === "," || next === "=") return true;
  if (next === ">") return isTsGenericCallSignature(text, first, pos, regexes);
  if (text.startsWith("extends", pos)) {
    const afterExtends = skipWsOnly(text, pos + 7, regexes.ws);
    if (afterExtends > pos + 7) {
      const ch = text[afterExtends];
      return ch !== undefined && ch !== "=" && ch !== ">" && ch !== "/";
    }
  }
  return false;
}

function scanTypeTemplateSegment(cursor: ScanCursor, templateBraces: number[]): number {
  const { end, opensExpr } = matchTemplateSegment(cursor);
  if (opensExpr) templateBraces.push(0);
  return end;
}

function stepTypeTemplateBrace(
  cursor: ScanCursor,
  frame: Extract<ContextFrame, { kind: "jsx-type-args" }>,
  c: string,
): number | undefined {
  if (frame.templateBraces.length === 0) return undefined;
  if (c === "{") {
    frame.templateBraces[frame.templateBraces.length - 1]++;
    return cursor.index + 1;
  }
  if (c === "}") {
    const last = frame.templateBraces.length - 1;
    if (frame.templateBraces[last] > 0) {
      frame.templateBraces[last]--;
      return cursor.index + 1;
    }
    frame.templateBraces.pop();
    return scanTypeTemplateSegment(cursor, frame.templateBraces);
  }
  return undefined;
}

function stepJsxTypeArg(cursor: ScanCursor, frame: Extract<ContextFrame, { kind: "jsx-type-args" }>): number {
  if (cursor.text.startsWith("//", cursor.index)) return scanLineComment(cursor);
  if (cursor.text.startsWith("/*", cursor.index)) return scanBlockComment(cursor);
  const c = cursor.text[cursor.index];
  if (c === '"' || c === "'") return scanStringLiteral(cursor, c);
  if (c === "`") return scanTypeTemplateSegment(cursor, frame.templateBraces);
  const braceNext = stepTypeTemplateBrace(cursor, frame, c);
  if (braceNext !== undefined) return braceNext;
  if (cursor.text.startsWith("=>", cursor.index)) return cursor.index + 2;
  if (c === "<") frame.depth++;
  else if (c === ">") {
    frame.depth--;
    if (frame.depth === 0 && frame.templateBraces.length === 0) cursor.contexts.pop();
  }
  return cursor.index + 1;
}

function enterJsxOpen(cursor: ScanCursor): number {
  cursor.beforeCode = false;
  const start = cursor.index + 1;
  const afterWs = skipWsOnly(cursor.text, start, cursor.regexes.ws);
  if (cursor.text[afterWs] === ">") {
    cursor.contexts.push({ kind: "jsx-tag", tagName: "", phase: "children" });
    return afterWs + 1;
  }
  const tagName = readJsxTagToken(cursor.text, start, cursor.regexes.jsxTag);
  if (tagName.length === 0) throw new Error("Invalid JSX opening tag");
  const afterName = start + tagName.length;
  cursor.contexts.push({ kind: "jsx-tag", tagName, phase: "open-tag" });
  if (cursor.typescript && cursor.text[afterName] === "<") {
    cursor.contexts.push({ kind: "jsx-type-args", depth: 1, templateBraces: [] });
    return afterName + 1;
  }
  return afterName;
}

function scanJsxStringAttribute(cursor: ScanCursor, quote: '"' | "'"): number {
  const re = quote === '"' ? cursor.regexes.jsxDq : cursor.regexes.jsxSq;
  re.lastIndex = cursor.index;
  const match = re.exec(cursor.text);
  if (!match) throw new Error("Unterminated JSX attribute string");
  return cursor.index + match[0].length;
}

function pushJsxExpression(cursor: ScanCursor): number {
  cursor.atLineStart = false;
  cursor.prevPrevToken = undefined;
  cursor.prevToken = undefined;
  cursor.contexts.push({ kind: "jsx-expr" });
  return cursor.index + 1;
}

function stepJsxOpenTag(cursor: ScanCursor, frame: Extract<ContextFrame, { kind: "jsx-tag" }>): number {
  const skipped = tryWsOrComment(cursor);
  if (skipped !== undefined) return skipped;
  const c = cursor.text[cursor.index];
  if (c === ">") {
    frame.phase = "children";
    return cursor.index + 1;
  }
  if (cursor.text.startsWith("/>", cursor.index)) {
    cursor.contexts.pop();
    pushToken(cursor, { kind: "jsx", value: "<jsx>" });
    return cursor.index + 2;
  }
  if (c === "{") return pushJsxExpression(cursor);
  cursor.regexes.jsxAttr.lastIndex = cursor.index;
  const attr = cursor.regexes.jsxAttr.exec(cursor.text);
  if (!attr) throw new Error("Invalid JSX tag syntax");
  frame.phase = "attr-eq";
  return cursor.index + attr[0].length;
}

function stepJsxAttrEq(cursor: ScanCursor, frame: Extract<ContextFrame, { kind: "jsx-tag" }>): number {
  const skipped = tryWsOrComment(cursor);
  if (skipped !== undefined) return skipped;
  if (cursor.text[cursor.index] === "=") {
    frame.phase = "attr-val";
    return cursor.index + 1;
  }
  frame.phase = "open-tag";
  return stepJsxOpenTag(cursor, frame);
}

function stepJsxAttrVal(cursor: ScanCursor, frame: Extract<ContextFrame, { kind: "jsx-tag" }>): number {
  const skipped = tryWsOrComment(cursor);
  if (skipped !== undefined) return skipped;
  const val = cursor.text[cursor.index];
  frame.phase = "open-tag";
  if (val === '"' || val === "'") return scanJsxStringAttribute(cursor, val);
  if (val === "<") return enterJsxOpen(cursor);
  if (val === "{") return pushJsxExpression(cursor);
  throw new Error("Invalid JSX attribute value");
}

function stepJsxCloseGt(cursor: ScanCursor): number {
  const skipped = tryWsOrComment(cursor);
  if (skipped !== undefined) return skipped;
  if (cursor.text[cursor.index] !== ">") throw new Error("Mismatched JSX closing tag");
  cursor.contexts.pop();
  pushToken(cursor, { kind: "jsx", value: "<jsx>" });
  return cursor.index + 1;
}

function stepJsxCloseName(cursor: ScanCursor, frame: Extract<ContextFrame, { kind: "jsx-tag" }>): number {
  const skipped = tryWsOrComment(cursor);
  if (skipped !== undefined) return skipped;
  const closing = readJsxTagToken(cursor.text, cursor.index, cursor.regexes.jsxTag);
  if (closing !== frame.tagName) throw new Error("Mismatched JSX closing tag");
  frame.phase = "close-gt";
  return cursor.index + closing.length;
}

function stepJsxChildren(cursor: ScanCursor, frame: Extract<ContextFrame, { kind: "jsx-tag" }>): number {
  if (cursor.text.startsWith("</", cursor.index)) {
    frame.phase = "close-name";
    return cursor.index + 2;
  }
  const c = cursor.text[cursor.index];
  if (c === "<") return enterJsxOpen(cursor);
  if (c === "{") return pushJsxExpression(cursor);
  if (c === ">" || c === "}") throw new Error("Unexpected JSX text delimiter");
  return cursor.index + 1;
}

function stepJsxTag(cursor: ScanCursor, frame: Extract<ContextFrame, { kind: "jsx-tag" }>): number {
  if (frame.phase === "children") return stepJsxChildren(cursor, frame);
  if (frame.phase === "open-tag") return stepJsxOpenTag(cursor, frame);
  if (frame.phase === "attr-eq") return stepJsxAttrEq(cursor, frame);
  if (frame.phase === "attr-val") return stepJsxAttrVal(cursor, frame);
  if (frame.phase === "close-name") return stepJsxCloseName(cursor, frame);
  return stepJsxCloseGt(cursor);
}

function stepSlash(cursor: ScanCursor): number {
  const next = cursor.text[cursor.index + 1];
  if (next === "/") return scanLineComment(cursor);
  if (next === "*") return scanBlockComment(cursor);
  if (canPrecedeRegex(cursor)) return scanRegexLiteral(cursor);
  clearTypeAssertionIfTopLevel(cursor);
  pushToken(cursor, { kind: "punct", value: "/" });
  return cursor.index + 1;
}

function stepBrace(cursor: ScanCursor, ch: "{" | "}"): number {
  if (ch === "{") {
    const braceKind: "block" | "expr" = isExprBraceStart(cursor) ? "expr" : "block";
    cursor.contexts.push({ kind: "brace", brace: braceKind });
    pushToken(cursor, { kind: "punct", value: "{" });
    return cursor.index + 1;
  }
  const top = cursor.contexts.pop();
  pruneTernaries(cursor);
  if (top?.kind === "template-expr") return scanTemplateSegment(cursor);
  if (cursor.parens.length === cursor.pendingDeclExprDepth) {
    cursor.pendingDeclExprDepth = undefined;
  }
  clearTypeAssertionIfTopLevel(cursor);
  pushToken(cursor, {
    kind: top?.kind === "brace" && top.brace === "expr" ? "rbrace-expr" : "rbrace-block",
    value: "}",
  });
  return cursor.index + 1;
}

function stepParen(cursor: ScanCursor, ch: "(" | ")"): number {
  if (ch === "(") {
    const prev = cursor.prevToken;
    const isForAwait = prev?.value === "await" && cursor.prevPrevToken?.value === "for";
    const isCtrl = (prev?.kind === "kw" && CTRL_PAREN_KW.has(prev.value)) || isForAwait;
    const isForHeader = (prev?.kind === "kw" && prev.value === "for") || isForAwait;
    cursor.parens.push({
      isCtrl,
      isForHeader,
      sawForSeparator: false,
      contextDepth: cursor.contexts.length,
      bracketDepth: cursor.bracketDepth,
    });
    pushToken(cursor, { kind: "punct", value: "(" });
    return cursor.index + 1;
  }
  const closed = cursor.parens.pop();
  pruneTernaries(cursor);
  clearTypeAssertionIfTopLevel(cursor);
  pushToken(cursor, { kind: closed?.isCtrl ? "rparen-ctrl" : "punct", value: ")" });
  return cursor.index + 1;
}

function isActiveForOf(cursor: ScanCursor): boolean {
  const topParen = cursor.parens.at(-1);
  return Boolean(
    topParen?.isForHeader &&
      !topParen.sawForSeparator &&
      topParen.contextDepth === cursor.contexts.length &&
      topParen.bracketDepth === cursor.bracketDepth,
  );
}

function isValuePositionBeforeDecl(cursor: ScanCursor, word: string): boolean {
  const prev = cursor.prevToken;
  if (isValueExpressionPosition(prev)) return true;
  return (
    word === "function" &&
    prev?.value === "async" &&
    !cursor.hadNewline &&
    isValueExpressionPosition(cursor.prevPrevToken)
  );
}

function isTypeAssertionKeyword(cursor: ScanCursor, word: string): boolean {
  if (!cursor.typescript || (word !== "as" && word !== "satisfies")) return false;
  return !cursor.hadNewline && !canPrecedeRegex(cursor);
}

function classifyIdentifier(cursor: ScanCursor, word: string): TokenKind {
  const prev = cursor.prevToken;
  if (prev?.kind === "punct" && prev.value === ".") return "prop";
  if (word === "of") return isActiveForOf(cursor) ? "kw" : "id";
  if (isTypeAssertionKeyword(cursor, word)) {
    cursor.inTypeAssertion = true;
    return "kw";
  }
  if (word === "as" || word === "satisfies") return "id";
  if (word === "function" || word === "class") {
    if (isValuePositionBeforeDecl(cursor, word)) cursor.pendingDeclExprDepth = cursor.parens.length;
    return "kw";
  }
  return REGEX_PREV_KW.has(word) || CTRL_PAREN_KW.has(word) ? "kw" : "id";
}

function stepTypeAssertionAngle(cursor: ScanCursor, c: string): number | undefined {
  const prevKind = cursor.prevToken?.kind;
  if (c === "<" && cursor.inTypeAssertion && (prevKind === "id" || prevKind === "prop")) {
    cursor.typeAngleDepth++;
    return undefined;
  }
  if (c === ">" && cursor.typeAngleDepth > 0) {
    cursor.typeAngleDepth--;
    pushToken(cursor, { kind: "type-end", value: ">" });
    return cursor.index + 1;
  }
  return undefined;
}

function stepAngleOrPunct(cursor: ScanCursor): number {
  const c = cursor.text[cursor.index];
  if (cursor.text.startsWith("?.", cursor.index) && !isAsciiDigit(cursor.text[cursor.index + 2] ?? "")) {
    pushToken(cursor, { kind: "punct", value: "." });
    return cursor.index + 2;
  }
  for (const multi of MULTI_CHAR_PUNCT) {
    if (cursor.text.startsWith(multi, cursor.index)) {
      clearTypeAssertionIfTopLevel(cursor);
      pushToken(cursor, { kind: "punct", value: multi });
      return cursor.index + multi.length;
    }
  }
  const angleNext = stepTypeAssertionAngle(cursor, c);
  if (angleNext !== undefined) return angleNext;
  return stepSinglePunct(cursor, c);
}

function isPostfixBang(cursor: ScanCursor, c: string): boolean {
  return c === "!" && cursor.typescript && !cursor.hadNewline && !canPrecedeRegex(cursor);
}

function markForHeaderSeparator(cursor: ScanCursor): void {
  const topParen = cursor.parens.at(-1);
  if (
    topParen?.isForHeader &&
    topParen.contextDepth === cursor.contexts.length &&
    topParen.bracketDepth === cursor.bracketDepth
  ) {
    topParen.sawForSeparator = true;
  }
}

function matchTernaryColon(cursor: ScanCursor): boolean {
  const top = cursor.ternaries.at(-1);
  if (
    !top ||
    top.parenDepth !== cursor.parens.length ||
    top.contextDepth !== cursor.contexts.length ||
    top.bracketDepth !== cursor.bracketDepth
  ) {
    return false;
  }
  cursor.ternaries.pop();
  return true;
}

function stepTernaryOrSemicolon(cursor: ScanCursor, c: string): string {
  if (c === "?" && cursor.typeAngleDepth === 0) {
    cursor.ternaries.push({
      parenDepth: cursor.parens.length,
      contextDepth: cursor.contexts.length,
      bracketDepth: cursor.bracketDepth,
    });
    return c;
  }
  if (c === ":" && cursor.typeAngleDepth === 0) {
    return matchTernaryColon(cursor) ? "?:" : c;
  }
  if (c === ";") {
    cursor.ternaries = cursor.ternaries.filter((entry) => entry.contextDepth < cursor.contexts.length);
    cursor.typeAngleDepth = 0;
    if (cursor.parens.length === cursor.pendingDeclExprDepth) cursor.pendingDeclExprDepth = undefined;
  }
  return c;
}

function stepBracketOrTernary(cursor: ScanCursor, c: string): string {
  if (c === "[") {
    cursor.bracketDepth++;
    return c;
  }
  if (c === "]") {
    cursor.bracketDepth--;
    pruneTernaries(cursor);
    return c;
  }
  return stepTernaryOrSemicolon(cursor, c);
}

function stepSinglePunct(cursor: ScanCursor, c: string): number {
  if (isPostfixBang(cursor, c)) {
    clearTypeAssertionIfTopLevel(cursor);
    return cursor.index + 1;
  }
  const value = stepBracketOrTernary(cursor, c);
  if (c === ";" || c === "=") markForHeaderSeparator(cursor);
  if (!TYPE_ASSERTION_KEEP_PUNCT.has(c)) clearTypeAssertionIfTopLevel(cursor);
  pushToken(cursor, { kind: "punct", value });
  return cursor.index + 1;
}

function shouldStartJsx(cursor: ScanCursor): boolean {
  if (!cursor.jsx || !canPrecedeRegex(cursor)) return false;
  const afterWs = skipWsOnly(cursor.text, cursor.index + 1, cursor.regexes.ws);
  if (cursor.text[afterWs] === ">") return true;
  const next = cursor.text[cursor.index + 1];
  if (next === undefined || !cursor.regexes.jsxStart.test(next)) return false;
  return !cursor.typescript || !isTsGenericArrowStart(cursor, cursor.index);
}

function stepCode(cursor: ScanCursor): number {
  const ws = consumeWs(cursor);
  if (ws !== undefined) return ws;
  const c = cursor.text[cursor.index];
  if (c === "/") return stepSlash(cursor);
  if (cursor.text.startsWith("<!--", cursor.index)) return scanLineComment(cursor);
  if (cursor.atLineStart && cursor.text.startsWith("-->", cursor.index)) return scanLineComment(cursor);
  if (c === "<" && shouldStartJsx(cursor)) return enterJsxOpen(cursor);
  return stepCodeToken(cursor, c);
}

function stepWordOrNumber(cursor: ScanCursor): number | undefined {
  cursor.regexes.number.lastIndex = cursor.index;
  const num = cursor.regexes.number.exec(cursor.text);
  if (num) {
    pushToken(cursor, { kind: "num", value: "0" });
    return cursor.index + num[0].length;
  }
  cursor.regexes.ident.lastIndex = cursor.index;
  const word = cursor.regexes.ident.exec(cursor.text);
  if (word) {
    const kind = classifyIdentifier(cursor, word[0]);
    pushToken(cursor, { kind, value: word[0] });
    return cursor.index + word[0].length;
  }
  return undefined;
}

function stepCodeToken(cursor: ScanCursor, c: string): number {
  if (c === '"' || c === "'") return scanStringLiteral(cursor, c);
  if (c === "`") return scanTemplateSegment(cursor);
  if (c === "{" || c === "}") return stepBrace(cursor, c);
  if (c === "(" || c === ")") return stepParen(cursor, c);
  if (c === "#") {
    cursor.regexes.ident.lastIndex = cursor.index + 1;
    const match = cursor.regexes.ident.exec(cursor.text);
    if (!match) throw new Error("Unexpected '#' token");
    pushToken(cursor, { kind: "id", value: "#" });
    return cursor.index + 1 + match[0].length;
  }
  const wordOrNum = stepWordOrNumber(cursor);
  if (wordOrNum !== undefined) return wordOrNum;
  return stepAngleOrPunct(cursor);
}

function stepCursor(cursor: ScanCursor): number {
  const top = cursor.contexts.at(-1);
  if (top?.kind === "jsx-tag") return stepJsxTag(cursor, top);
  if (top?.kind === "jsx-type-args") return stepJsxTypeArg(cursor, top);
  return stepCode(cursor);
}

function unclosedContextMessage(frame: ContextFrame): string | undefined {
  if (frame.kind === "template-expr") return "Unterminated template literal";
  if (frame.kind === "jsx-expr") return "Unterminated JSX expression";
  if (frame.kind === "jsx-type-args") return "Unterminated JSX type arguments";
  if (frame.kind !== "jsx-tag") return undefined;
  if (frame.phase === "close-name" || frame.phase === "close-gt") return "Mismatched JSX closing tag";
  return frame.phase === "children" ? "Unterminated JSX element" : "Unterminated JSX tag";
}

function assertClosedContexts(contexts: readonly ContextFrame[]): void {
  for (const frame of [...contexts].reverse()) {
    const message = unclosedContextMessage(frame);
    if (message) throw new Error(message);
  }
}

export function scanTsJsComments(text: string, options: TsJsScanOptions): ScannedComment[] {
  const normalized = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const regexes = createScannerRegexes();
  const cursor: ScanCursor = {
    text: normalized,
    lineStarts: buildLineStarts(normalized),
    index: 0,
    jsx: options.jsx,
    typescript: options.typescript,
    regexes,
    beforeCode: true,
    atLineStart: true,
    prevToken: undefined,
    prevPrevToken: undefined,
    contexts: [],
    parens: [],
    bracketDepth: 0,
    pendingDeclExprDepth: undefined,
    inTypeAssertion: false,
    typeAngleDepth: 0,
    ternaries: [],
    comments: [],
  };
  if (normalized.startsWith("#!")) {
    regexes.lineRest.lastIndex = 0;
    const shebang = regexes.lineRest.exec(normalized) as RegExpExecArray;
    cursor.index = shebang[0].length;
  }
  for (const _ of new Uint8Array(normalized.length)) {
    if (cursor.text[cursor.index] === undefined) break;
    cursor.index = stepCursor(cursor);
  }
  assertClosedContexts(cursor.contexts);
  return cursor.comments;
}
