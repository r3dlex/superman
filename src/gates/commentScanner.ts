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

type YamlLineContext = { index: number; lineNumber: number };

const LINE_BREAK_RE = /\r\n|\n|\r/u;
const DOC_BOUNDARY_RE = /^(?:---|\.\.\.)(?:\s|$)/u;
const NODE_PROPERTY_RE = /^(?:&[^\s,[\]{}]+|!<[^\s>]+>|!(?!<)[^\s,[\]{}]*)/u;
const BLOCK_HEADER_RE = /^[|>](?:([1-9])([+-])?|([+-])([1-9])?)?(?=$|\s)/u;
const JSON_STRING_OR_COMMENT_RE = /"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu;
const TRAILING_COMMA_RE = /(?<![[{,][ \t\r\n]*),(?=[ \t\r\n]*[\]}])/gu;

function withoutBom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function countLeadingSpaces(line: string): number {
  return line.search(/[^ ]|$/u);
}

function noteBlankLine(state: YamlScanState, line: string): void {
  if (state.blockScalar) {
    state.blockScalar.maxEmptyIndent = Math.max(state.blockScalar.maxEmptyIndent, countLeadingSpaces(line));
  }
}

function continuesBlockScalar(scalar: BlockScalarState, line: string): boolean {
  if (DOC_BOUNDARY_RE.test(line)) return false;
  const indent = countLeadingSpaces(line);
  if (scalar.contentIndent === undefined) {
    if (indent <= scalar.parentIndent) return false;
    if (scalar.maxEmptyIndent > indent) throw new Error("Invalid YAML block scalar indentation");
    scalar.contentIndent = indent;
  }
  return indent >= scalar.contentIndent;
}

function consumeYamlNodeProperty(line: string, index: number): number {
  const property = NODE_PROPERTY_RE.exec(line.slice(index));
  if (!property) throw new Error("Invalid YAML node property");
  return index + property[0].length - 1;
}

function parseBlockScalarHeader(
  state: YamlScanState,
  line: string,
  context: YamlLineContext & { parentIndent: number },
): BlockScalarState {
  const { index, lineNumber, parentIndent } = context;
  const header = BLOCK_HEADER_RE.exec(line.slice(index));
  if (!header) throw new Error("Invalid YAML block scalar header");
  const trailing = line.slice(index + header[0].length).trimStart();
  if (trailing.startsWith("#")) {
    state.comments.push({ line: lineNumber, column: line.length - trailing.length + 1, text: trailing });
  } else if (trailing !== "") {
    throw new Error("Invalid YAML block scalar header");
  }
  const explicitIndent = header[1] ?? header[4];
  const contentIndent = explicitIndent === undefined ? undefined : Math.max(0, parentIndent) + Number(explicitIndent);
  return { parentIndent, contentIndent, maxEmptyIndent: 0 };
}

function stepQuotedYamlChar(state: YamlScanState, line: string, index: number): number {
  const c = line[index];
  if (state.quote === '"' && c === "\\") return index + 1;
  if (c !== state.quote) return index;
  if (state.quote === "'" && line[index + 1] === "'") return index + 1;
  state.quote = "";
  return index;
}

function opensYamlNode(state: YamlScanState, tracker: YamlLineTracker, line: string, index: number): boolean {
  const c = line[index];
  const inFlow = state.flowStack.length > 0;
  if (tracker.scalarStart && (c === "[" || c === "{")) {
    state.flowStack.push(c === "[" ? "]" : "}");
    return true;
  }
  if (inFlow && (c === "]" || c === "}")) {
    if (state.flowStack.pop() !== c) throw new Error("Mismatched YAML flow collection delimiter");
    return false;
  }
  if (inFlow && c === ",") return true;
  if (c !== ":" || (!inFlow && !/\s/u.test(line.charAt(index + 1)))) return false;
  tracker.mappingKeyCol = tracker.keyStartCol ?? state.openQuoteKeyCol;
  return true;
}

function stepUnquotedYamlToken(
  state: YamlScanState,
  tracker: YamlLineTracker,
  line: string,
  context: YamlLineContext,
): number {
  const { index } = context;
  const c = line[index];
  if (tracker.scalarStart && (c === "&" || c === "!")) return consumeYamlNodeProperty(line, index);
  if (tracker.scalarStart && (c === '"' || c === "'")) {
    state.quote = c;
    state.openQuoteKeyCol = tracker.keyStartCol;
    tracker.scalarStart = false;
    return index;
  }
  if (tracker.scalarStart && state.flowStack.length === 0 && (c === "|" || c === ">")) {
    const parentIndent = tracker.mappingKeyCol ?? tracker.lastSeqCol ?? -1;
    state.blockScalar = parseBlockScalarHeader(state, line, { ...context, parentIndent });
    return line.length;
  }
  tracker.scalarStart = opensYamlNode(state, tracker, line, index);
  return index;
}

function isYamlBlockSeqIndicator(line: string, index: number): boolean {
  const c = line[index];
  return (c === "-" || c === "?") && /\s/u.test(line.charAt(index + 1));
}

function isYamlCommentStart(line: string, index: number): boolean {
  return line[index] === "#" && (index === 0 || /\s/u.test(line[index - 1]));
}

function stepYamlLineChar(
  state: YamlScanState,
  tracker: YamlLineTracker,
  line: string,
  context: YamlLineContext,
): number {
  const { index, lineNumber } = context;
  if (state.quote !== "") return stepQuotedYamlChar(state, line, index);
  const c = line[index];
  if (c === " " || c === "\t") return index;
  if (isYamlCommentStart(line, index)) {
    state.comments.push({ line: lineNumber, column: index + 1, text: line.slice(index) });
    return line.length;
  }
  if (tracker.blockSeqPosition && isYamlBlockSeqIndicator(line, index)) {
    tracker.lastSeqCol = index;
    return index;
  }
  if (tracker.blockSeqPosition) {
    tracker.blockSeqPosition = false;
    tracker.keyStartCol = index;
  }
  return stepUnquotedYamlToken(state, tracker, line, context);
}

function scanYamlLine(state: YamlScanState, line: string, lineNumber: number): void {
  if (line.trim() === "") {
    noteBlankLine(state, line);
    return;
  }
  if (state.blockScalar) {
    if (continuesBlockScalar(state.blockScalar, line)) return;
    state.blockScalar = undefined;
  }
  const startsInQuote = state.quote !== "";
  const tracker: YamlLineTracker = {
    scalarStart: !startsInQuote,
    blockSeqPosition: !startsInQuote,
    lastSeqCol: undefined,
    keyStartCol: undefined,
    mappingKeyCol: undefined,
  };
  let resumeAt = DOC_BOUNDARY_RE.test(line) ? 3 : 0;
  for (const index of line.split("").keys()) {
    if (index < resumeAt) continue;
    resumeAt = stepYamlLineChar(state, tracker, line, { index, lineNumber }) + 1;
  }
}

export function scanYamlComments(text: string): ScannedComment[] {
  const state: YamlScanState = {
    quote: "",
    openQuoteKeyCol: undefined,
    flowStack: [],
    blockScalar: undefined,
    comments: [],
  };
  withoutBom(text)
    .split(LINE_BREAK_RE)
    .forEach((line, index) => {
      scanYamlLine(state, line, index + 1);
    });
  if (state.quote !== "") throw new Error("Unterminated YAML quoted scalar");
  if (state.flowStack.length > 0) throw new Error("Unterminated YAML flow collection");
  return state.comments;
}

function positionAt(text: string, offset: number): { line: number; column: number } {
  const lines = text.slice(0, offset).split(LINE_BREAK_RE);
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
}

function assertJsonSyntax(stripped: string): void {
  try {
    JSON.parse(stripped.replace(TRAILING_COMMA_RE, ""));
  } catch {
    throw new Error("Invalid JSON syntax");
  }
}

export function scanJsonComments(text: string): ScannedComment[] {
  const source = withoutBom(text);
  const comments: ScannedComment[] = [];
  const stripped = source.replace(JSON_STRING_OR_COMMENT_RE, (token: string, offset: number) => {
    if (token.startsWith('"')) return token;
    comments.push({ ...positionAt(source, offset), text: token });
    return " ";
  });
  assertJsonSyntax(stripped);
  return comments;
}
