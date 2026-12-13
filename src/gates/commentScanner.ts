export type ScannedComment = {
  line: number;
  column: number;
  text: string;
};

type BlockScalarState = {
  parentIndent: number;
  contentIndent: number | undefined;
  maxEmptyIndent: number;
};

type YamlScanState = {
  quote: "" | '"' | "'";
  openQuoteKeyCol: number | undefined;
  flowStack: ("]" | "}")[];
  blockScalar: BlockScalarState | undefined;
  comments: ScannedComment[];
};

type YamlLineTracker = {
  scalarStart: boolean;
  blockSeqPosition: boolean;
  lastSeqCol: number | undefined;
  keyStartCol: number | undefined;
  mappingKeyCol: number | undefined;
};

const DOC_BOUNDARY_RE = /^(?:---|\.\.\.)(?:\s|$)/u;
const YAML_ANCHOR_RE = /^&[^\s,[\]{}]+/u;
const YAML_VERBATIM_TAG_RE = /^!<[^\s>]+>/u;
const BLOCK_HEADER_RE = /^[|>](?:([1-9])([+-])?|([+-])([1-9])?)?(?=$|\s)/u;
const JSON_HEX4_RE = /^[0-9a-fA-F]{4}$/u;
const JSON_VALID_SIMPLE_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"]);
const JSON_NUMBER_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/uy;

function countLeadingSpaces(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === " ") count++;
  return count;
}

function stepBlockScalarLine(state: YamlScanState, line: string): boolean {
  const scalar = state.blockScalar;
  if (scalar === undefined) return false;
  if (DOC_BOUNDARY_RE.test(line)) {
    state.blockScalar = undefined;
    return false;
  }
  const indent = countLeadingSpaces(line);
  if (line.trim() === "") {
    if (indent > scalar.maxEmptyIndent) {
      scalar.maxEmptyIndent = indent;
    }
    return true;
  }
  if (scalar.contentIndent === undefined) {
    if (indent <= scalar.parentIndent) {
      state.blockScalar = undefined;
      return false;
    }
    if (scalar.maxEmptyIndent > indent) {
      throw new Error("Invalid YAML block scalar indentation");
    }
    scalar.contentIndent = indent;
    return true;
  }
  if (indent >= scalar.contentIndent) return true;
  state.blockScalar = undefined;
  return false;
}

function consumeYamlNodeProperty(line: string, index: number): number {
  const rest = line.slice(index);
  if (line[index] === "&") {
    const match = YAML_ANCHOR_RE.exec(rest);
    if (!match) throw new Error("Invalid YAML anchor");
    return index + match[0].length - 1;
  }
  if (line[index + 1] === "<") {
    const match = YAML_VERBATIM_TAG_RE.exec(rest);
    if (!match) throw new Error("Invalid YAML verbatim tag");
    return index + match[0].length - 1;
  }
  let end = index + 1;
  while (end < line.length && !/[\s,[\]{}]/u.test(line[end])) end++;
  return end - 1;
}

function parseBlockScalarHeader(
  line: string,
  index: number,
  parentIndent: number,
  context: { lineNumber: number; comments: ScannedComment[] },
): BlockScalarState {
  const rest = line.slice(index);
  const match = BLOCK_HEADER_RE.exec(rest);
  if (!match) throw new Error("Invalid YAML block scalar header");
  const after = rest.slice(match[0].length);
  const trimmedAfter = after.trimStart();
  if (trimmedAfter.length > 0) {
    const wsLen = after.length - trimmedAfter.length;
    if (trimmedAfter.startsWith("#") && wsLen > 0) {
      context.comments.push({
        line: context.lineNumber,
        column: index + match[0].length + wsLen + 1,
        text: trimmedAfter,
      });
    } else {
      throw new Error("Invalid YAML block scalar header");
    }
  }
  const explicitDigit = match[1] ?? match[4];
  const contentIndent = explicitDigit !== undefined ? Math.max(0, parentIndent) + Number(explicitDigit) : undefined;
  return { parentIndent, contentIndent, maxEmptyIndent: 0 };
}

function stepQuotedYamlChar(state: YamlScanState, line: string, index: number): number {
  const c = line[index];
  if (state.quote === '"' && c === "\\") return index + 1;
  if (c === state.quote) {
    if (state.quote === "'" && line[index + 1] === "'") return index + 1;
    state.quote = "";
  }
  return index;
}

function stepYamlColonToken(state: YamlScanState, tracker: YamlLineTracker, line: string, index: number): boolean {
  if (line[index] !== ":") return false;
  const inFlow = state.flowStack.length > 0;
  if (!inFlow && index + 1 < line.length && !/\s/u.test(line[index + 1])) return false;
  if (!inFlow) {
    const keyCol = tracker.keyStartCol ?? state.openQuoteKeyCol;
    if (keyCol !== undefined) tracker.mappingKeyCol = keyCol;
    state.openQuoteKeyCol = undefined;
  }
  tracker.scalarStart = true;
  return true;
}

function stepYamlFlowOrColonToken(
  state: YamlScanState,
  tracker: YamlLineTracker,
  line: string,
  index: number,
): boolean {
  const c = line[index];
  const inFlow = state.flowStack.length > 0;
  if ((c === "[" || c === "{") && tracker.scalarStart) {
    state.flowStack.push(c === "[" ? "]" : "}");
    tracker.scalarStart = true;
    return true;
  }
  if ((c === "]" || c === "}") && inFlow) {
    if (state.flowStack.pop() !== c) throw new Error("Mismatched YAML flow collection delimiter");
    tracker.scalarStart = false;
    return true;
  }
  if (c === "," && inFlow) {
    tracker.scalarStart = true;
    return true;
  }
  return stepYamlColonToken(state, tracker, line, index);
}

function stepUnquotedYamlToken(
  state: YamlScanState,
  tracker: YamlLineTracker,
  line: string,
  context: { index: number; lineNumber: number },
): number | "done" {
  const { index, lineNumber } = context;
  const c = line[index];
  if ((c === "&" || c === "!") && tracker.scalarStart) {
    return consumeYamlNodeProperty(line, index);
  }
  if ((c === '"' || c === "'") && tracker.scalarStart) {
    state.quote = c;
    if (state.flowStack.length === 0 && tracker.mappingKeyCol === undefined) {
      state.openQuoteKeyCol = tracker.keyStartCol;
    }
    tracker.scalarStart = false;
    return index;
  }
  if ((c === "|" || c === ">") && tracker.scalarStart && state.flowStack.length === 0) {
    const parentIndent = tracker.mappingKeyCol ?? tracker.lastSeqCol ?? -1;
    state.blockScalar = parseBlockScalarHeader(line, index, parentIndent, { lineNumber, comments: state.comments });
    return "done";
  }
  if (stepYamlFlowOrColonToken(state, tracker, line, index)) return index;
  tracker.scalarStart = false;
  return index;
}

function isYamlBlockSeqIndicator(line: string, index: number): boolean {
  const c = line[index];
  if (c !== "-" && c !== "?") return false;
  return index + 1 === line.length || /\s/u.test(line[index + 1]);
}

function isYamlCommentStart(line: string, index: number): boolean {
  return line[index] === "#" && (index === 0 || /\s/u.test(line[index - 1]));
}

function stepYamlLineChar(
  state: YamlScanState,
  tracker: YamlLineTracker,
  line: string,
  context: { index: number; lineNumber: number },
): number | "done" {
  const { index, lineNumber } = context;
  if (state.quote !== "") return stepQuotedYamlChar(state, line, index);
  const c = line[index];
  if (c === " " || c === "\t") return index;
  if (isYamlCommentStart(line, index)) {
    state.comments.push({ line: lineNumber, column: index + 1, text: line.slice(index) });
    return "done";
  }
  if (tracker.blockSeqPosition && isYamlBlockSeqIndicator(line, index)) {
    tracker.lastSeqCol = index;
    tracker.scalarStart = true;
    return index;
  }
  if (tracker.blockSeqPosition) {
    tracker.blockSeqPosition = false;
    tracker.keyStartCol = index;
  }
  return stepUnquotedYamlToken(state, tracker, line, context);
}

function scanYamlLine(state: YamlScanState, line: string, lineNumber: number): void {
  if (stepBlockScalarLine(state, line)) return;
  const inRoot = state.quote === "" && state.flowStack.length === 0;
  if (inRoot) state.openQuoteKeyCol = undefined;
  const hasDocBoundary = inRoot && DOC_BOUNDARY_RE.test(line);
  const tracker: YamlLineTracker = {
    scalarStart: state.quote === "",
    blockSeqPosition: inRoot && !hasDocBoundary,
    lastSeqCol: undefined,
    keyStartCol: undefined,
    mappingKeyCol: undefined,
  };
  for (let index = hasDocBoundary ? 3 : 0; index < line.length; index++) {
    const next = stepYamlLineChar(state, tracker, line, { index, lineNumber });
    if (next === "done") return;
    index = next;
  }
}

export function scanYamlComments(text: string): ScannedComment[] {
  const normalized = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const lines = normalized.split(/\r\n|\n|\r/u);
  const state: YamlScanState = {
    quote: "",
    openQuoteKeyCol: undefined,
    flowStack: [],
    blockScalar: undefined,
    comments: [],
  };
  for (let index = 0; index < lines.length; index++) {
    scanYamlLine(state, lines[index], index + 1);
  }
  if (state.quote !== "") throw new Error("Unterminated YAML quoted scalar");
  if (state.flowStack.length > 0) throw new Error("Unterminated YAML flow collection");
  return state.comments;
}

type JsonScanCursor = {
  text: string;
  index: number;
  line: number;
  column: number;
  stripped: string[];
  comments: ScannedComment[];
};

function advanceJsonChar(cursor: JsonScanCursor): string {
  const c = cursor.text[cursor.index++];
  if (c === "\r" || c === "\u2028" || c === "\u2029") {
    cursor.line++;
    cursor.column = 1;
  } else if (c === "\n") {
    if (cursor.text[cursor.index - 2] !== "\r") cursor.line++;
    cursor.column = 1;
  } else {
    cursor.column++;
  }
  return c;
}

function scanJsonStringEscape(cursor: JsonScanCursor): void {
  if (cursor.index >= cursor.text.length) throw new Error("Unterminated JSON string escape");
  const esc = advanceJsonChar(cursor);
  if (esc === "u") {
    const hex = cursor.text.slice(cursor.index, cursor.index + 4);
    if (!JSON_HEX4_RE.test(hex)) throw new Error("Invalid unicode escape in JSON string");
    for (let k = 0; k < 4; k++) advanceJsonChar(cursor);
    return;
  }
  if (!JSON_VALID_SIMPLE_ESCAPES.has(esc)) {
    throw new Error(`Invalid escape \\${esc} in JSON string`);
  }
}

function scanJsonStringLiteral(cursor: JsonScanCursor): void {
  const start = cursor.index;
  advanceJsonChar(cursor);
  while (cursor.index < cursor.text.length) {
    const c = advanceJsonChar(cursor);
    if (c === '"') {
      cursor.stripped.push(cursor.text.slice(start, cursor.index));
      return;
    }
    if (c === "\\") scanJsonStringEscape(cursor);
    else if (c.charCodeAt(0) < 0x20) throw new Error("Unescaped control character in JSON string");
  }
  throw new Error("Unterminated JSON string");
}

function consumeJsonBlockBody(cursor: JsonScanCursor): void {
  while (cursor.index < cursor.text.length) {
    if (cursor.text[cursor.index] === "*" && cursor.text[cursor.index + 1] === "/") {
      advanceJsonChar(cursor);
      advanceJsonChar(cursor);
      return;
    }
    advanceJsonChar(cursor);
  }
  throw new Error("Unterminated block comment");
}

function scanJsonComment(cursor: JsonScanCursor, kind: "line" | "block"): void {
  const startLine = cursor.line;
  const startCol = cursor.column;
  const offset = cursor.index;
  advanceJsonChar(cursor);
  advanceJsonChar(cursor);
  if (kind === "line") {
    while (cursor.index < cursor.text.length && !/[\r\n\u2028\u2029]/u.test(cursor.text[cursor.index])) {
      advanceJsonChar(cursor);
    }
  } else {
    consumeJsonBlockBody(cursor);
  }
  cursor.comments.push({ line: startLine, column: startCol, text: cursor.text.slice(offset, cursor.index) });
  cursor.stripped.push(" ");
}

type SyntaxCursor = { text: string; index: number };

const JSON_WS_RE = /[ \t\r\n]+/uy;

function skipSyntaxWs(cursor: SyntaxCursor): void {
  JSON_WS_RE.lastIndex = cursor.index;
  const match = JSON_WS_RE.exec(cursor.text);
  if (match) cursor.index += match[0].length;
}

function skipSyntaxString(cursor: SyntaxCursor): void {
  cursor.index++;
  while (cursor.text[cursor.index] !== '"') {
    if (cursor.text[cursor.index] === "\\") cursor.index++;
    cursor.index++;
  }
  cursor.index++;
}

function stepCollectionSeparator(cursor: SyntaxCursor, closeChar: "]" | "}", label: "array" | "object"): boolean {
  skipSyntaxWs(cursor);
  const sep = cursor.text[cursor.index];
  if (sep === ",") {
    cursor.index++;
    skipSyntaxWs(cursor);
    if (cursor.text[cursor.index] === closeChar) {
      cursor.index++;
      return false;
    }
    return true;
  }
  if (sep === closeChar) {
    cursor.index++;
    return false;
  }
  throw new Error(`Invalid JSON ${label} syntax at offset ${cursor.index}`);
}

function validateSyntaxArray(cursor: SyntaxCursor): void {
  cursor.index++;
  skipSyntaxWs(cursor);
  if (cursor.text[cursor.index] === "]") {
    cursor.index++;
    return;
  }
  do {
    validateSyntaxValue(cursor);
  } while (stepCollectionSeparator(cursor, "]", "array"));
}

function validateSyntaxObject(cursor: SyntaxCursor): void {
  cursor.index++;
  skipSyntaxWs(cursor);
  if (cursor.text[cursor.index] === "}") {
    cursor.index++;
    return;
  }
  do {
    if (cursor.text[cursor.index] !== '"') throw new Error(`Invalid JSON object key at offset ${cursor.index}`);
    skipSyntaxString(cursor);
    skipSyntaxWs(cursor);
    if (cursor.text[cursor.index] !== ":") throw new Error(`Expected ':' in JSON object at offset ${cursor.index}`);
    cursor.index++;
    validateSyntaxValue(cursor);
  } while (stepCollectionSeparator(cursor, "}", "object"));
}

function validateSyntaxValue(cursor: SyntaxCursor): void {
  skipSyntaxWs(cursor);
  if (cursor.index >= cursor.text.length) throw new Error("Unexpected end of JSON input");
  const c = cursor.text[cursor.index];
  if (c === "{") {
    validateSyntaxObject(cursor);
    return;
  }
  if (c === "[") {
    validateSyntaxArray(cursor);
    return;
  }
  if (c === '"') {
    skipSyntaxString(cursor);
    return;
  }
  if (cursor.text.startsWith("true", cursor.index) || cursor.text.startsWith("null", cursor.index)) {
    cursor.index += 4;
    return;
  }
  if (cursor.text.startsWith("false", cursor.index)) {
    cursor.index += 5;
    return;
  }
  JSON_NUMBER_RE.lastIndex = cursor.index;
  const num = JSON_NUMBER_RE.exec(cursor.text);
  if (!num) throw new Error(`Invalid JSON token at offset ${cursor.index}`);
  cursor.index += num[0].length;
}

export function scanJsonComments(text: string): ScannedComment[] {
  const normalized = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const cursor: JsonScanCursor = { text: normalized, index: 0, line: 1, column: 1, stripped: [], comments: [] };
  while (cursor.index < normalized.length) {
    const c = normalized[cursor.index];
    if (c === '"') {
      scanJsonStringLiteral(cursor);
    } else if (c === "/" && normalized[cursor.index + 1] === "/") {
      scanJsonComment(cursor, "line");
    } else if (c === "/" && normalized[cursor.index + 1] === "*") {
      scanJsonComment(cursor, "block");
    } else {
      cursor.stripped.push(advanceJsonChar(cursor));
    }
  }
  const syntax: SyntaxCursor = { text: cursor.stripped.join(""), index: 0 };
  validateSyntaxValue(syntax);
  skipSyntaxWs(syntax);
  if (syntax.index !== syntax.text.length) {
    throw new Error(`Unexpected trailing JSON content at offset ${syntax.index}`);
  }
  return cursor.comments;
}
