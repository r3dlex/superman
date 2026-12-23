export type SourceToken = { text: string; kind: "word" | "literal" | "punct"; start: number; end: number };

export type BracketMap = { closing: Map<number, number>; opening: Map<number, number> };

export const KEYWORDS_BEFORE_REGEX: ReadonlySet<string> = new Set([
  "return",
  "typeof",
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

export const KEYWORDS_BEFORE_CONTROL_PAREN: ReadonlySet<string> = new Set(["if", "while", "for", "with"]);

const REGEX_AFTER: ReadonlySet<string> = new Set([...KEYWORDS_BEFORE_REGEX, "instanceof"]);

const TEMPLATE_SEGMENT_RE = /(?:\\[\s\S]|[^\\`$]|\$(?!\{))*(?:`|\$\{)/uy;
const WHITESPACE_RE = /\s+/uy;

export function readTemplateSegment(
  source: string,
  start: number,
): { end: number; opensExpression: boolean } | undefined {
  TEMPLATE_SEGMENT_RE.lastIndex = start;
  const match = TEMPLATE_SEGMENT_RE.exec(source);
  if (!match) return undefined;
  return { end: start + match[0].length, opensExpression: match[0].endsWith("${") };
}

export function skipWhitespace(source: string, pos: number): number {
  WHITESPACE_RE.lastIndex = pos;
  const match = WHITESPACE_RE.exec(source);
  return match ? pos + match[0].length : pos;
}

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

function scanTemplateSegment(source: string, at: number, tokens: SourceToken[], open: string[]): number | undefined {
  const segment = readTemplateSegment(source, at);
  if (!segment) return undefined;
  tokens.push({ text: "`", kind: "literal", start: at - 1, end: segment.end });
  if (segment.opensExpression) open.push("`");
  return segment.end;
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
