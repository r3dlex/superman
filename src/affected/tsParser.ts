/**
 * Zero-runtime-dependency TypeScript/JavaScript import, re-export, require,
 * literal dynamic-import, and triple-slash reference extractor (ADR 0003,
 * spec §5.7). Strips comments, strings, templates, and regex literals so
 * non-code text never creates false dependency edges, while detecting
 * non-literal `import(expr)`, `require(expr)`, `createRequire`, aliased
 * `require`, and ambient/module augmentations.
 */

export type ImportKind = "import" | "require" | "type";

type StaticSpecifier = { specifier: string; kind: ImportKind };
type DynamicImportIssue = { kind: "dynamic-import" | "dynamic-require" | "syntax-error"; detail: string };
export type ParsedTsSource = {
  specifiers: StaticSpecifier[];
  issues: DynamicImportIssue[];
  hasModuleSyntax: boolean;
  hasAmbientAugmentation: boolean;
};

type TokenKind = "id" | "str" | "punct" | "rparen-ctrl" | "rbrace-expr" | "tpl-dyn" | "jsx-open" | "other";
type Token = { kind: TokenKind; value: string };

const REGEX_PREV_PUNCT = [
  "(",
  "[",
  "{",
  "}",
  ",",
  ";",
  ":",
  "=",
  "=>",
  "!",
  "?",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "/",
  "%",
  "<",
  ">",
] as const;

const REGEX_PREV_KW = [
  "return",
  "case",
  "default",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "await",
  "yield",
  "else",
  "do",
  "new",
] as const;

const CTRL_PAREN_KW = ["if", "while", "for", "with"] as const;

type LexRegexes = {
  dq: RegExp;
  sq: RegExp;
  tpl: RegExp;
  regex: RegExp;
  word: RegExp;
  num: RegExp;
  ws: RegExp;
  jsxTag: RegExp;
  jsxAttr: RegExp;
};

type LexState = {
  tokens: Token[];
  tripleSlashRefs: StaticSpecifier[];
  issues: DynamicImportIssue[];
  open: string[];
  parenStack: boolean[];
  jsxTags: string[];
  hadNewline?: boolean;
};

function pushToken(state: LexState, token: Token): void {
  state.tokens.push(token);
  state.hadNewline = false;
}

function canPrecedeRegex(state: LexState): boolean {
  const prev = state.tokens.at(-1);
  if (!prev || prev.kind === "rparen-ctrl" || prev.kind === "tpl-dyn" || prev.kind === "jsx-open") return true;
  if (prev.kind === "str" && state.hadNewline) {
    const before = state.tokens.at(-2);
    return before?.kind === "id" && (before.value === "from" || before.value === "import");
  }
  if (prev.kind === "punct") return (REGEX_PREV_PUNCT as readonly string[]).includes(prev.value);
  return prev.kind === "id" && (REGEX_PREV_KW as readonly string[]).includes(prev.value);
}

function isExprBraceStart(state: LexState): boolean {
  const prev = state.tokens.at(-1);
  if (!prev) return false;
  if (prev.kind === "tpl-dyn" || prev.kind === "jsx-open") return true;
  if (prev.kind === "punct") {
    if (prev.value === ":") return state.open.at(-1) === "{expr";
    return (
      prev.value !== "{" &&
      prev.value !== "}" &&
      prev.value !== ";" &&
      prev.value !== "=>" &&
      (REGEX_PREV_PUNCT as readonly string[]).includes(prev.value)
    );
  }
  return prev.kind === "id" && prev.value !== "else" && (REGEX_PREV_KW as readonly string[]).includes(prev.value);
}

function unescapeString(raw: string): string {
  return raw.replace(/\\(.)/gu, "$1");
}

function lexTemplate(source: string, start: number, state: LexState, isStart: boolean, tplRe: RegExp): number {
  tplRe.lastIndex = start + 1;
  const match = tplRe.exec(source);
  if (!match) {
    state.issues.push({ kind: "syntax-error", detail: "unterminated template literal" });
    return source.length;
  }
  const body = match[0];
  const end = start + 1 + body.length;
  if (body.endsWith("${")) {
    pushToken(state, { kind: "tpl-dyn", value: "" });
    state.open.push("`");
    return end;
  }
  if (isStart) pushToken(state, { kind: "str", value: unescapeString(body.slice(0, -1)) });
  return end;
}

function parseTripleSlashRef(commentLine: string): string | undefined {
  if (!commentLine.startsWith("///")) return undefined;
  const match = /<reference\s+(path|types)=["']([^"']+)["']/u.exec(commentLine);
  if (!match) return undefined;
  const attr = match[1] as string;
  const raw = match[2] as string;
  if (attr === "path" && !raw.startsWith("./") && !raw.startsWith("../") && !raw.startsWith("/")) {
    return `./${raw}`;
  }
  return raw;
}

function lexSlash(source: string, i: number, state: LexState, regexRe: RegExp): number {
  if (source[i + 1] === "/") {
    const nl = source.indexOf("\n", i);
    const end = nl === -1 ? source.length : nl;
    const ref = parseTripleSlashRef(source.slice(i, end));
    if (ref) state.tripleSlashRefs.push({ specifier: ref, kind: "type" });
    return end;
  }
  if (source[i + 1] === "*") {
    const close = source.indexOf("*/", i + 2);
    if (close === -1) {
      state.issues.push({ kind: "syntax-error", detail: "unterminated block comment" });
      return source.length;
    }
    if (source.slice(i, close).includes("\n")) state.hadNewline = true;
    return close + 2;
  }
  if (canPrecedeRegex(state)) {
    regexRe.lastIndex = i;
    const match = regexRe.exec(source);
    if (match) {
      pushToken(state, { kind: "other", value: "/re/" });
      return i + match[0].length;
    }
  }
  pushToken(state, { kind: "punct", value: "/" });
  return i + 1;
}

function skipWs(source: string, pos: number, wsRe: RegExp): number {
  wsRe.lastIndex = pos;
  const match = wsRe.exec(source);
  return pos + (match ? match[0].length : 0);
}

function lexJsxOpenStart(source: string, i: number, state: LexState, tagRe: RegExp): number | undefined {
  if (source[i + 1] === ">") {
    state.jsxTags.push("");
    state.open.push("jsx-child");
    return i + 2;
  }
  tagRe.lastIndex = i + 1;
  const match = tagRe.exec(source);
  if (!match) {
    state.issues.push({ kind: "syntax-error", detail: "unclosed or ambiguous JSX element" });
    return undefined;
  }
  state.jsxTags.push(match[0]);
  state.open.push("jsx-tag");
  return i + 1 + match[0].length;
}

function lexJsxTagStep(source: string, i: number, state: LexState, regexes: LexRegexes): number | undefined {
  const ch = source[i] as string;
  if (ch === ">") state.open[state.open.length - 1] = "jsx-child";
  if (ch === ">" || ch.trim() === "") return i + 1;
  if (source.startsWith("/>", i)) {
    state.open.pop();
    state.jsxTags.pop();
    pushToken(state, { kind: "other", value: "<jsx>" });
    return i + 2;
  }
  if (ch === "{") {
    state.open.push("jsx-attr");
    pushToken(state, { kind: "jsx-open", value: "{" });
    return i + 1;
  }
  regexes.jsxAttr.lastIndex = i;
  const attr = regexes.jsxAttr.exec(source);
  if (!attr || attr[0] === "extends") {
    state.issues.push({ kind: "syntax-error", detail: "ambiguous or invalid JSX tag syntax" });
    return undefined;
  }
  let pos = skipWs(source, i + attr[0].length, regexes.ws);
  if (source[pos] !== "=") return pos;
  pos = skipWs(source, pos + 1, regexes.ws);
  const valCh = source[pos];
  if (valCh === '"' || valCh === "'") {
    const close = source.indexOf(valCh, pos + 1);
    if (close === -1) {
      state.issues.push({ kind: "syntax-error", detail: "unclosed JSX attribute" });
      return undefined;
    }
    return close + 1;
  }
  if (valCh === "{") {
    state.open.push("jsx-attr");
    pushToken(state, { kind: "jsx-open", value: "{" });
    return pos + 1;
  }
  state.issues.push({ kind: "syntax-error", detail: "invalid JSX attribute value" });
  return undefined;
}

function lexJsxChildStep(source: string, i: number, state: LexState, regexes: LexRegexes): number | undefined {
  if (source.startsWith("</", i)) {
    regexes.jsxTag.lastIndex = i + 2;
    const match = regexes.jsxTag.exec(source);
    const closeName = match ? match[0] : "";
    const pos = skipWs(source, i + 2 + closeName.length, regexes.ws);
    const expected = state.jsxTags.pop();
    state.open.pop();
    if (closeName !== expected || source[pos] !== ">") {
      state.issues.push({ kind: "syntax-error", detail: "mismatched JSX closing tag" });
      return undefined;
    }
    pushToken(state, { kind: "other", value: "<jsx>" });
    return pos + 1;
  }
  if (source[i] === "<") return lexJsxOpenStart(source, i, state, regexes.jsxTag);
  if (source[i] === "{") {
    state.open.push("jsx-expr");
    pushToken(state, { kind: "jsx-open", value: "{" });
    return i + 1;
  }
  return i + 1;
}

function lexStep(source: string, i: number, state: LexState, regexes: LexRegexes, jsx: boolean): number | undefined {
  const ch = source[i] as string;
  if (ch === "\n" || ch === "\r") {
    state.hadNewline = true;
    return i + 1;
  }
  if (ch.trim() === "") return i + 1;
  if (ch === "/") return lexSlash(source, i, state, regexes.regex);
  if (jsx && ch === "<" && canPrecedeRegex(state)) {
    return lexJsxOpenStart(source, i, state, regexes.jsxTag);
  }
  if (ch === '"' || ch === "'") {
    const re = ch === '"' ? regexes.dq : regexes.sq;
    re.lastIndex = i;
    const match = re.exec(source);
    if (!match) {
      state.issues.push({ kind: "syntax-error", detail: "unterminated string literal" });
      return undefined;
    }
    pushToken(state, { kind: "str", value: unescapeString(match[0].slice(1, -1)) });
    return i + match[0].length;
  }
  if (ch === "`") return lexTemplate(source, i, state, true, regexes.tpl);
  if (ch === "{") {
    state.open.push(isExprBraceStart(state) ? "{expr" : "{");
    pushToken(state, { kind: "punct", value: "{" });
    return i + 1;
  }
  if (ch === "}") {
    const opened = state.open.pop();
    if (opened === "`") return lexTemplate(source, i, state, false, regexes.tpl);
    pushToken(state, { kind: opened === "{expr" ? "rbrace-expr" : "punct", value: "}" });
    return i + 1;
  }
  if (ch === "(") {
    const prev = state.tokens.at(-1);
    state.parenStack.push(prev?.kind === "id" && (CTRL_PAREN_KW as readonly string[]).includes(prev.value));
    pushToken(state, { kind: "punct", value: "(" });
    return i + 1;
  }
  if (ch === ")") {
    const isCtrl = state.parenStack.pop() === true;
    pushToken(state, { kind: isCtrl ? "rparen-ctrl" : "punct", value: ")" });
    return i + 1;
  }
  const two = source.slice(i, i + 2);
  if (two === "++" || two === "--" || two === "</" || two === "=>" || two === "<<") {
    pushToken(state, { kind: "punct", value: two });
    return i + 2;
  }
  regexes.word.lastIndex = i;
  const word = regexes.word.exec(source);
  if (word) {
    pushToken(state, { kind: "id", value: word[0] });
    return i + word[0].length;
  }
  regexes.num.lastIndex = i;
  const num = regexes.num.exec(source);
  if (num) {
    pushToken(state, { kind: "other", value: "0" });
    return i + num[0].length;
  }
  pushToken(state, { kind: "punct", value: ch });
  return i + 1;
}

function lexTs(source: string, jsx: boolean): LexState {
  const state: LexState = {
    tokens: [],
    tripleSlashRefs: [],
    issues: [],
    open: [],
    parenStack: [],
    jsxTags: [],
  };
  const regexes: LexRegexes = {
    dq: /"(?:\\[^\r\n]|[^"\\\r\n])*"/uy,
    sq: /'(?:\\[^\r\n]|[^'\\\r\n])*'/uy,
    tpl: /(?:\\[\s\S]|[^\\`$]|\$(?!\{))*(?:`|\$\{)/uy,
    regex: /\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\\\r\n])+\/[a-z]*/uy,
    word: /[A-Za-z_$][A-Za-z0-9_$]*/uy,
    num: /\d[\w.]*/uy,
    ws: /\s+/uy,
    jsxTag: /[A-Za-z_$][\w$.:-]*/uy,
    jsxAttr: /[A-Za-z_$][\w$:-]*/uy,
  };
  let i = 0;
  for (const _ of new Uint8Array(source.length)) {
    if (i >= source.length) break;
    const mode = state.open.at(-1);
    const next =
      mode === "jsx-tag"
        ? lexJsxTagStep(source, i, state, regexes)
        : mode === "jsx-child"
          ? lexJsxChildStep(source, i, state, regexes)
          : lexStep(source, i, state, regexes, jsx);
    if (next === undefined) break;
    i = next;
  }
  if (state.jsxTags.length > 0 && state.issues.length === 0) {
    state.issues.push({ kind: "syntax-error", detail: "unclosed JSX element" });
  }
  return state;
}

function isId(tokens: readonly Token[], index: number, value: string): boolean {
  const tok = tokens[index];
  return tok?.kind === "id" && tok.value === value;
}

function isPunct(tokens: readonly Token[], index: number, value: string): boolean {
  const tok = tokens[index];
  return tok?.kind === "punct" && tok.value === value;
}

function isColonKeyNext(tokens: readonly Token[], index: number): boolean {
  return isPunct(tokens, index, ":") || (isPunct(tokens, index, "?") && isPunct(tokens, index + 1, ":"));
}

function strAt(tokens: readonly Token[], index: number): string | undefined {
  const tok = tokens[index];
  return tok?.kind === "str" ? tok.value : undefined;
}

function collectParenSnippet(tokens: readonly Token[], openIndex: number): string {
  const parts: string[] = [];
  let depth = 0;
  for (let i = openIndex + 1; tokens[i] !== undefined; i += 1) {
    const tok = tokens[i] as Token;
    if (tok.value === "(") depth += 1;
    else if (tok.value === ")") {
      if (depth === 0) break;
      depth -= 1;
    }
    if (parts.length < 8) {
      parts.push(tok.kind === "str" ? `"${tok.value}"` : tok.kind === "tpl-dyn" ? "`...`" : tok.value);
    }
  }
  return parts.join(" ") || "expr";
}

function parseImportDecl(tokens: readonly Token[], i: number, specifiers: StaticSpecifier[]): void {
  const isTypeOnly = isId(tokens, i + 1, "type") && !isId(tokens, i + 2, "from") && !isPunct(tokens, i + 2, ",");
  for (let j = i + 1; tokens[j] !== undefined; j += 1) {
    const fromSpec = isId(tokens, j, "from") ? strAt(tokens, j + 1) : undefined;
    if (fromSpec !== undefined) {
      specifiers.push({ specifier: fromSpec, kind: isTypeOnly ? "type" : "import" });
      return;
    }
    if (isPunct(tokens, j, ";")) return;
  }
}

function parseExportReexport(tokens: readonly Token[], i: number, specifiers: StaticSpecifier[]): void {
  let j = i + 1;
  const isTypeOnly = isId(tokens, j, "type");
  if (isTypeOnly) j += 1;
  if (isPunct(tokens, j, "*")) {
    j += 1;
    if (isId(tokens, j, "as")) j += 2;
    const spec = isId(tokens, j, "from") ? strAt(tokens, j + 1) : undefined;
    if (spec !== undefined) specifiers.push({ specifier: spec, kind: isTypeOnly ? "type" : "import" });
    return;
  }
  if (!isPunct(tokens, j, "{")) return;
  for (; tokens[j] !== undefined; j += 1) {
    if (isPunct(tokens, j, "}")) break;
  }
  const spec = isId(tokens, j + 1, "from") ? strAt(tokens, j + 2) : undefined;
  if (spec !== undefined) specifiers.push({ specifier: spec, kind: isTypeOnly ? "type" : "import" });
}

function readStaticStringConcat(tokens: readonly Token[], index: number): { value: string; next: number } | undefined {
  const head = strAt(tokens, index);
  if (head === undefined) return undefined;
  const next = index + 1;
  if (!isPunct(tokens, next, "+")) return { value: head, next };
  const tail = readStaticStringConcat(tokens, index + 2);
  return tail ? { value: head + tail.value, next: tail.next } : undefined;
}

function parseCallLikeSpecifier(
  tokens: readonly Token[],
  openIndex: number,
  kind: "import" | "require",
  specifiers: StaticSpecifier[],
  issues: DynamicImportIssue[],
): void {
  const literal = readStaticStringConcat(tokens, openIndex + 1);
  if (
    literal !== undefined &&
    (isPunct(tokens, literal.next, ")") || (kind === "import" && isPunct(tokens, literal.next, ",")))
  ) {
    specifiers.push({ specifier: literal.value, kind });
    return;
  }
  if (isColonKeyNext(tokens, openIndex + 2)) return;
  const snippet = collectParenSnippet(tokens, openIndex);
  issues.push({
    kind: kind === "import" ? "dynamic-import" : "dynamic-require",
    detail: `${kind}(${snippet})`,
  });
}

function isPropertyOrDeclPrev(tokens: readonly Token[], index: number): boolean {
  return isPunct(tokens, index, ".") || isId(tokens, index, "function") || isId(tokens, index, "class");
}

/** Extracts static specifiers, dynamic loader issues, and top-level module/ambient flags from TS/JS source text. */
export function parseTsSource(source: string, jsx = false): ParsedTsSource {
  const { tokens, tripleSlashRefs, issues } = lexTs(source, jsx);
  const specifiers: StaticSpecifier[] = [...tripleSlashRefs];
  let hasModuleSyntax = false;
  let hasAmbientAugmentation = false;
  let braceDepth = 0;

  for (let i = 0; tokens[i] !== undefined; i += 1) {
    const tok = tokens[i] as Token;
    if (tok.kind === "punct" || tok.kind === "rbrace-expr" || tok.kind === "jsx-open") {
      if (tok.value === "{") braceDepth += 1;
      else if (tok.value === "}") braceDepth -= 1;
      continue;
    }
    if (tok.kind !== "id") continue;

    if (tok.value === "createRequire") {
      issues.push({ kind: "dynamic-require", detail: "createRequire()" });
      continue;
    }
    if (isPropertyOrDeclPrev(tokens, i - 1)) continue;

    if (
      tok.value === "declare" &&
      braceDepth === 0 &&
      (isId(tokens, i + 1, "global") || (isId(tokens, i + 1, "module") && strAt(tokens, i + 2) !== undefined))
    ) {
      hasAmbientAugmentation = true;
      continue;
    }

    if (tok.value === "import") {
      if (isPunct(tokens, i + 1, ".")) {
        if (isId(tokens, i + 2, "meta") && isPunct(tokens, i + 3, ".") && isId(tokens, i + 4, "resolve")) {
          if (isPunct(tokens, i + 5, "(")) {
            parseCallLikeSpecifier(tokens, i + 5, "import", specifiers, issues);
          } else if (!isColonKeyNext(tokens, i + 5)) {
            issues.push({ kind: "dynamic-import", detail: "aliased import.meta.resolve" });
          }
        }
        continue;
      }
      if (isColonKeyNext(tokens, i + 1)) continue;
      if (isPunct(tokens, i + 1, "(")) {
        parseCallLikeSpecifier(tokens, i + 1, "import", specifiers, issues);
        continue;
      }
      if (braceDepth === 0) hasModuleSyntax = true;
      const sideEffect = strAt(tokens, i + 1);
      if (sideEffect !== undefined) {
        specifiers.push({ specifier: sideEffect, kind: "import" });
        continue;
      }
      parseImportDecl(tokens, i, specifiers);
      continue;
    }

    if (tok.value === "export") {
      if (braceDepth === 0) hasModuleSyntax = true;
      parseExportReexport(tokens, i, specifiers);
      continue;
    }

    if (tok.value === "require") {
      if (isPunct(tokens, i + 1, "(")) {
        parseCallLikeSpecifier(tokens, i + 1, "require", specifiers, issues);
      } else if (isPunct(tokens, i + 1, ".") && isId(tokens, i + 2, "resolve")) {
        if (isPunct(tokens, i + 3, "(")) {
          parseCallLikeSpecifier(tokens, i + 3, "require", specifiers, issues);
        } else {
          issues.push({ kind: "dynamic-require", detail: "aliased require.resolve" });
        }
      } else if (!isPunct(tokens, i + 1, ".") && !isColonKeyNext(tokens, i + 1)) {
        issues.push({ kind: "dynamic-require", detail: "aliased require" });
      }
    }
  }

  return { specifiers, issues, hasModuleSyntax, hasAmbientAugmentation };
}
