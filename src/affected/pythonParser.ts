/**
 * Zero-dependency pure TypeScript lexer, static/relative import parser, and
 * conservative dynamic-import hazard detector for Python source files
 * (spec §3, §5.7, SUP-001, SUP-003). Never spawns Python.
 */

export type PythonImportSpec =
  | { kind: "import"; module: string }
  | { kind: "from"; level: number; module: string; names: string[]; isStar: boolean };

export type ParsedPythonFile = {
  imports: PythonImportSpec[];
  hazards: string[];
};

type TokenKind =
  | "IDENT"
  | "STRING"
  | "DOT"
  | "COMMA"
  | "STAR"
  | "LPAREN"
  | "RPAREN"
  | "SEMI"
  | "COLON"
  | "EQUAL"
  | "NEWLINE"
  | "OTHER";

type Token = { kind: TokenKind; value: string; interpolated?: boolean; hasEscape?: boolean };

const STRING_PREFIXES = new Set(["r", "u", "b", "f", "t", "rb", "br", "rf", "fr", "rt", "tr"]);
const DYNAMIC_LOADER_MODULES = new Set(["pkgutil", "importlib.util", "importlib.machinery", "runpy"]);
const DYNAMIC_BUILTINS = new Set(["__import__", "exec", "eval", "compile"]);
const DYNAMIC_ATTR_BUILTINS = new Set(["getattr", "setattr", "delattr"]);
const MUTATION_METHODS = new Set([
  "append",
  "insert",
  "extend",
  "clear",
  "pop",
  "remove",
  "reverse",
  "sort",
  "update",
  "setdefault",
  "popitem",
]);

type LexState = {
  mode: "code" | "comment" | "string" | "triple";
  quote: "'" | '"';
  closeCount: number;
  strPrefix: string;
  strValue: string;
  strHasEscape: boolean;
  ident: string;
  parenDepth: number;
  tokens: Token[];
  hazards: string[];
};

type AliasTracker = {
  sysAliases: Set<string>;
  sysPathAliases: Set<string>;
  sysModulesAliases: Set<string>;
  importlibAliases: Set<string>;
  importModuleAliases: Set<string>;
  importorskipAliases: Set<string>;
  builtinsAliases: Set<string>;
  dynamicBuiltinAliases: Set<string>;
};

type ScanCtx = {
  aliases: AliasTracker;
  imports: PythonImportSpec[];
  hazards: string[];
};

function flushIdent(state: LexState): void {
  if (!state.ident) return;
  state.tokens.push({ kind: "IDENT", value: state.ident });
  state.ident = "";
}

function startString(state: LexState, quote: "'" | '"', isTriple: boolean): number {
  const lower = state.ident.toLowerCase();
  if (STRING_PREFIXES.has(lower)) {
    state.strPrefix = lower;
    state.ident = "";
  } else {
    flushIdent(state);
    state.strPrefix = "";
  }
  state.mode = isTriple ? "triple" : "string";
  state.quote = quote;
  state.closeCount = 0;
  state.strValue = "";
  state.strHasEscape = false;
  return isTriple ? 2 : 0;
}

function emitStringToken(state: LexState): void {
  state.tokens.push({
    kind: "STRING",
    value: state.strValue,
    interpolated: state.strPrefix.includes("f") || state.strPrefix.includes("t"),
    hasEscape: state.strHasEscape,
  });
  state.mode = "code";
}

function consumeStringBackslash(state: LexState, next1: string | undefined, next2: string | undefined): number {
  state.strHasEscape = true;
  if (next1 === "\r" && next2 === "\n") {
    state.strValue += "\\\r\n";
    return 2;
  }
  state.strValue += `\\${next1}`;
  return 1;
}

function emitCodePunctuation(state: LexState, ch: string): void {
  if (ch === "(" || ch === "[" || ch === "{") {
    state.parenDepth += 1;
    state.tokens.push({ kind: ch === "(" ? "LPAREN" : "OTHER", value: ch });
    return;
  }
  if (ch === ")" || ch === "]" || ch === "}") {
    state.parenDepth -= 1;
    if (state.parenDepth < 0) state.hazards.push("unbalanced delimiters");
    state.tokens.push({ kind: ch === ")" ? "RPAREN" : "OTHER", value: ch });
    return;
  }
  const kindMap: Record<string, TokenKind> = {
    ".": "DOT",
    ",": "COMMA",
    "*": "STAR",
    "=": "EQUAL",
    ";": "SEMI",
    ":": "COLON",
  };
  state.tokens.push({ kind: kindMap[ch] ?? "OTHER", value: ch });
}

function stepBackslash(state: LexState, next1: string | undefined, next2: string | undefined): number {
  if (next1 === "\n") return 1;
  if (next1 === "\r" && next2 === "\n") return 2;
  state.hazards.push("invalid backslash outside string");
  return 0;
}

function stepCodeChar(state: LexState, ch: string, next1: string | undefined, next2: string | undefined): number {
  if (ch === "\r") return 0;
  if (ch === "#") {
    flushIdent(state);
    state.mode = "comment";
    return 0;
  }
  if (ch === '"' || ch === "'") return startString(state, ch, next1 === ch && next2 === ch);
  if (state.ident.length > 0 ? /[A-Za-z0-9_]/u.test(ch) : /[A-Za-z_]/u.test(ch)) {
    state.ident += ch;
    return 0;
  }
  flushIdent(state);
  if (ch === "\\") return stepBackslash(state, next1, next2);
  if (ch === "\n") {
    if (state.parenDepth === 0) state.tokens.push({ kind: "NEWLINE", value: "\n" });
    return 0;
  }
  if (ch === " " || ch === "\t") return 0;
  emitCodePunctuation(state, ch);
  return 0;
}

function stepStringChar(state: LexState, ch: string, next1: string | undefined, next2: string | undefined): number {
  if (ch === "\\") return consumeStringBackslash(state, next1, next2);
  if (ch === "\n") {
    state.hazards.push("unterminated string literal");
    state.mode = "code";
    return 0;
  }
  if (ch === state.quote) {
    emitStringToken(state);
    return 0;
  }
  state.strValue += ch;
  return 0;
}

function stepTripleChar(state: LexState, ch: string, next1: string | undefined, next2: string | undefined): number {
  if (ch === "\\") {
    state.strValue += state.quote.repeat(state.closeCount);
    state.closeCount = 0;
    return consumeStringBackslash(state, next1, next2);
  }
  if (ch === state.quote) {
    state.closeCount += 1;
    if (state.closeCount === 3) {
      emitStringToken(state);
      state.closeCount = 0;
    }
    return 0;
  }
  state.strValue += `${state.quote.repeat(state.closeCount)}${ch}`;
  state.closeCount = 0;
  return 0;
}

function stepCommentChar(state: LexState, ch: string): void {
  if (ch !== "\n") return;
  state.mode = "code";
  if (state.parenDepth === 0) state.tokens.push({ kind: "NEWLINE", value: "\n" });
}

function lexPython(source: string): { tokens: Token[]; hazards: string[] } {
  const state: LexState = {
    mode: "code",
    quote: '"',
    closeCount: 0,
    strPrefix: "",
    strValue: "",
    strHasEscape: false,
    ident: "",
    parenDepth: 0,
    tokens: [],
    hazards: [],
  };
  const chars = [...source];
  let skip = 0;
  for (const [index, ch] of chars.entries()) {
    if (skip > 0) {
      skip -= 1;
      continue;
    }
    if (state.mode === "code") skip = stepCodeChar(state, ch, chars[index + 1], chars[index + 2]);
    else if (state.mode === "comment") stepCommentChar(state, ch);
    else if (state.mode === "string") skip = stepStringChar(state, ch, chars[index + 1], chars[index + 2]);
    else skip = stepTripleChar(state, ch, chars[index + 1], chars[index + 2]);
  }
  flushIdent(state);
  if (state.mode === "string" || state.mode === "triple") state.hazards.push("unterminated string literal");
  if (state.parenDepth !== 0) state.hazards.push("unbalanced delimiters");
  return { tokens: state.tokens, hazards: state.hazards };
}

type FStringState = {
  mode: "text" | "expr" | "comment" | "str" | "triple" | "spec";
  quote: "'" | '"';
  parenDepth: number;
  specDepth: number;
  buf: string;
  expressions: string[];
  hazards: string[];
};

function stepFStringText(st: FStringState, ch: string, next: string | undefined): number {
  if (ch === "{") {
    if (next === "{") return 1;
    st.mode = "expr";
    st.parenDepth = 0;
    st.buf = "";
    return 0;
  }
  if (ch === "}") {
    if (next === "}") return 1;
    st.hazards.push("unmatched f-string closing brace");
  }
  return 0;
}

function stepFStringExpr(st: FStringState, ch: string, next1: string | undefined, next2: string | undefined): number {
  if (ch === "#") {
    st.mode = "comment";
    st.buf += ch;
    return 0;
  }
  if (ch === '"' || ch === "'") {
    st.quote = ch;
    if (next1 === ch && next2 === ch) {
      st.mode = "triple";
      st.buf += ch.repeat(3);
      return 2;
    }
    st.mode = "str";
    st.buf += ch;
    return 0;
  }
  if (ch === "(" || ch === "[" || ch === "{") {
    st.parenDepth += 1;
    st.buf += ch;
    return 0;
  }
  if (ch === ")" || ch === "]") {
    st.parenDepth -= 1;
    if (st.parenDepth < 0) st.hazards.push("unbalanced f-string delimiters");
    st.buf += ch;
    return 0;
  }
  if (ch === "}") {
    if (st.parenDepth === 0) {
      st.expressions.push(st.buf);
      st.buf = "";
      st.mode = st.specDepth > 0 ? "spec" : "text";
      if (st.specDepth > 0) st.specDepth -= 1;
      return 0;
    }
    st.parenDepth -= 1;
    st.buf += ch;
    return 0;
  }
  if (ch === ":" && st.parenDepth === 0) {
    st.expressions.push(st.buf);
    st.buf = "";
    st.mode = "spec";
    return 0;
  }
  st.buf += ch;
  return 0;
}

function stepFStringStr(st: FStringState, ch: string, next1: string | undefined, next2: string | undefined): number {
  if (ch === "\\") {
    if (next1 === "\r" && next2 === "\n") {
      st.buf += "\\\r\n";
      return 2;
    }
    st.buf += `\\${next1}`;
    return 1;
  }
  if (st.mode === "str") {
    if (ch === "\n") {
      st.hazards.push("unterminated f-string expression");
      st.mode = "expr";
      return 0;
    }
    st.buf += ch;
    if (ch === st.quote) st.mode = "expr";
    return 0;
  }
  if (ch === st.quote && next1 === st.quote && next2 === st.quote) {
    st.buf += st.quote.repeat(3);
    st.mode = "expr";
    return 2;
  }
  st.buf += ch;
  return 0;
}

function stepFStringSpec(st: FStringState, ch: string): void {
  if (ch === "}") {
    st.mode = st.specDepth > 0 ? "spec" : "text";
    if (st.specDepth > 0) st.specDepth -= 1;
    return;
  }
  if (ch === "{") {
    if (st.specDepth >= 2) {
      st.hazards.push("nested f-string expression");
      return;
    }
    st.specDepth += 1;
    st.mode = "expr";
    st.parenDepth = 0;
    st.buf = "";
  }
}

function extractFStringExpressions(raw: string): { expressions: string[]; hazards: string[] } {
  const chars = [...raw];
  const st: FStringState = {
    mode: "text",
    quote: "'",
    parenDepth: 0,
    specDepth: 0,
    buf: "",
    expressions: [],
    hazards: [],
  };
  let skip = 0;
  for (const [index, ch] of chars.entries()) {
    if (skip > 0) {
      skip -= 1;
      continue;
    }
    if (st.mode === "text") skip = stepFStringText(st, ch, chars[index + 1]);
    else if (st.mode === "expr") skip = stepFStringExpr(st, ch, chars[index + 1], chars[index + 2]);
    else if (st.mode === "comment") {
      st.buf += ch;
      if (ch === "\n") st.mode = "expr";
    } else if (st.mode === "spec") stepFStringSpec(st, ch);
    else skip = stepFStringStr(st, ch, chars[index + 1], chars[index + 2]);
  }
  if (st.mode !== "text") st.hazards.push("unterminated f-string expression");
  return { expressions: st.expressions, hazards: st.hazards };
}

function isDynamicLoaderModule(mod: string): boolean {
  return DYNAMIC_LOADER_MODULES.has(mod) || mod.startsWith("pkgutil.");
}

function splitTokensByKind(tokens: readonly Token[], separator: TokenKind): Token[][] {
  const groups: Token[][] = [[]];
  for (const token of tokens) {
    if (token.kind === separator) groups.push([]);
    else (groups.at(-1) as Token[]).push(token);
  }
  return groups;
}

function parseDottedName(tokens: readonly Token[]): string | undefined {
  if (tokens.length % 2 === 0) return undefined;
  const parts: string[] = [];
  for (const [index, token] of tokens.entries()) {
    if (index % 2 === 0) {
      if (token.kind !== "IDENT") return undefined;
      parts.push(token.value);
    } else if (token.kind !== "DOT") {
      return undefined;
    }
  }
  return parts.join(".");
}

function parseImportClause(clause: readonly Token[], ctx: ScanCtx): void {
  const asIdx = clause.findIndex((tok) => tok.kind === "IDENT" && tok.value === "as");
  const modName = parseDottedName(asIdx !== -1 ? clause.slice(0, asIdx) : clause);
  if (!modName) {
    ctx.hazards.push("malformed import statement");
    return;
  }
  let boundName = modName.split(".")[0] as string;
  if (asIdx !== -1) {
    const aliasTokens = clause.slice(asIdx + 1);
    if (aliasTokens.length !== 1 || (aliasTokens[0] as Token).kind !== "IDENT") {
      ctx.hazards.push("malformed import alias");
      return;
    }
    boundName = (aliasTokens[0] as Token).value;
  }
  if (modName === "sys") ctx.aliases.sysAliases.add(boundName);
  if (modName === "importlib") ctx.aliases.importlibAliases.add(boundName);
  if (modName === "builtins") ctx.aliases.builtinsAliases.add(boundName);
  if (isDynamicLoaderModule(modName)) ctx.hazards.push(`dynamic loader module ${modName}`);
  ctx.imports.push({ kind: "import", module: modName });
}

function parseImportStatement(stmt: readonly Token[], ctx: ScanCtx): void {
  for (const clause of splitTokensByKind(stmt.slice(1), "COMMA")) {
    parseImportClause(clause, ctx);
  }
}

function unwrapParenthesized(tokens: readonly Token[]): { inner: Token[]; parenthesized: boolean } {
  if (tokens[0]?.kind === "LPAREN" && (tokens.at(-1) as Token).kind === "RPAREN") {
    return { inner: tokens.slice(1, -1), parenthesized: true };
  }
  return { inner: [...tokens], parenthesized: false };
}

function parseFromSource(sourceTokens: readonly Token[]): { level: number; module: string } | undefined {
  let level = 0;
  let counting = true;
  for (const token of sourceTokens) {
    if (counting && token.kind === "DOT") level += 1;
    else counting = false;
  }
  const modTokens = sourceTokens.slice(level);
  if (modTokens.length === 0) return { level, module: "" };
  const module = parseDottedName(modTokens);
  return module ? { level, module } : undefined;
}

function recordFromAliases(
  source: { level: number; module: string },
  imported: string,
  bound: string,
  aliases: AliasTracker,
): string | undefined {
  if (source.level !== 0) return undefined;
  if (source.module === "importlib") {
    if (imported === "import_module") aliases.importModuleAliases.add(bound);
    if (imported === "util" || imported === "machinery") return `dynamic loader module importlib.${imported}`;
  }
  if (source.module === "sys") {
    if (imported === "path") aliases.sysPathAliases.add(bound);
    if (imported === "modules") aliases.sysModulesAliases.add(bound);
    if (imported === "meta_path" || imported === "path_hooks") return `dynamic sys.${imported} import hook`;
  }
  if (source.module === "builtins" && DYNAMIC_BUILTINS.has(imported)) aliases.dynamicBuiltinAliases.add(bound);
  if (source.module === "pytest" && imported === "importorskip") aliases.importorskipAliases.add(bound);
  return undefined;
}

function parseFromTargetClause(clause: readonly Token[]): { imported: string; bound: string } | undefined {
  if (clause.length === 1 && (clause[0] as Token).kind === "IDENT") {
    const name = (clause[0] as Token).value;
    return { imported: name, bound: name };
  }
  if (
    clause.length === 3 &&
    (clause[0] as Token).kind === "IDENT" &&
    (clause[1] as Token).kind === "IDENT" &&
    (clause[1] as Token).value === "as" &&
    (clause[2] as Token).kind === "IDENT"
  ) {
    return { imported: (clause[0] as Token).value, bound: (clause[2] as Token).value };
  }
  return undefined;
}

function parseFromTargets(
  rawTargetTokens: readonly Token[],
  source: { level: number; module: string },
  ctx: ScanCtx,
): { names: string[]; isStar: boolean } | undefined {
  const { inner, parenthesized } = unwrapParenthesized(rawTargetTokens);
  if (inner.length === 1 && (inner[0] as Token).kind === "STAR") {
    if (
      source.level === 0 &&
      (source.module === "importlib" || source.module === "sys" || source.module === "builtins")
    ) {
      ctx.hazards.push(`dynamic loader module ${source.module}`);
    }
    return { names: [], isStar: true };
  }
  const clauses = splitTokensByKind(inner, "COMMA");
  const names: string[] = [];
  for (const [index, clause] of clauses.entries()) {
    if (clause.length === 0) {
      if (parenthesized && index === clauses.length - 1 && names.length > 0) continue;
      ctx.hazards.push("malformed from-import target");
      return undefined;
    }
    const parsed = parseFromTargetClause(clause);
    if (!parsed) {
      ctx.hazards.push("malformed from-import target");
      return undefined;
    }
    const aliasHazard = recordFromAliases(source, parsed.imported, parsed.bound, ctx.aliases);
    if (aliasHazard) ctx.hazards.push(aliasHazard);
    names.push(parsed.imported);
  }
  return { names, isStar: false };
}

function parseFromStatement(stmt: readonly Token[], ctx: ScanCtx): void {
  const importIdx = stmt.findIndex((tok) => tok.kind === "IDENT" && tok.value === "import");
  if (importIdx <= 1) {
    ctx.hazards.push("malformed from-import statement");
    return;
  }
  const source = parseFromSource(stmt.slice(1, importIdx));
  if (!source) {
    ctx.hazards.push("malformed from-import module");
    return;
  }
  if (source.level === 0 && isDynamicLoaderModule(source.module)) {
    ctx.hazards.push(`dynamic loader module ${source.module}`);
  }
  const parsedTargets = parseFromTargets(stmt.slice(importIdx + 1), source, ctx);
  if (parsedTargets) ctx.imports.push({ kind: "from", level: source.level, module: source.module, ...parsedTargets });
}

function isBracketAssignment(tokens: readonly Token[], startIdx: number): boolean {
  let depth = 0;
  for (const [offset, tok] of tokens.slice(startIdx).entries()) {
    if (tok.value === "[") {
      depth += 1;
    } else if (tok.value === "]") {
      depth -= 1;
      if (depth === 0) return tokens[startIdx + offset + 1]?.kind === "EQUAL";
    }
  }
  return false;
}

function isMutatedAt(tokens: readonly Token[], targetIdx: number): boolean {
  const nextIdx = targetIdx + 1;
  const next = tokens[nextIdx];
  if (!next) return false;
  if (next.kind === "EQUAL" && tokens[targetIdx + 2]?.kind !== "EQUAL") return true;
  if ((next.value === "+" || next.value === "|") && tokens[targetIdx + 2]?.kind === "EQUAL") return true;
  if (next.kind === "DOT") {
    const attr = tokens[targetIdx + 2];
    return Boolean(attr && MUTATION_METHODS.has(attr.value));
  }
  return next.value === "[" && isBracketAssignment(tokens, nextIdx);
}

function isDelTarget(tokens: readonly Token[], index: number): boolean {
  const before = tokens.slice(0, index);
  let prev: Token | undefined;
  for (const tok of before.slice().reverse()) {
    if (tok.kind === "LPAREN" || tok.value === "[") continue;
    prev = tok;
    break;
  }
  if (!prev) return false;
  if (prev.kind === "IDENT" && prev.value === "del") return true;
  if (prev.kind !== "COMMA") return false;
  const lastColon = before.findLastIndex((tok) => tok.kind === "COLON");
  const stmtHead = before[lastColon + 1];
  return stmtHead?.kind === "IDENT" && stmtHead.value === "del";
}

function checkDynamicImportHelper(
  tokens: readonly Token[],
  index: number,
  allowTrailingArgs: boolean,
  label: string,
  ctx: ScanCtx,
): void {
  if (tokens[index + 1]?.kind !== "LPAREN") {
    ctx.hazards.push(`non-call ${label} reference`);
    return;
  }
  const arg = tokens[index + 2];
  const close = tokens[index + 3];
  const validClose = close?.kind === "RPAREN" || (allowTrailingArgs && close?.kind === "COMMA");
  if (
    arg?.kind === "STRING" &&
    !arg.interpolated &&
    !arg.hasEscape &&
    validClose &&
    /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/u.test(arg.value)
  ) {
    ctx.imports.push({ kind: "import", module: arg.value });
  } else {
    ctx.hazards.push(`non-literal ${label} call`);
  }
}

function checkSysOrPluginHazard(tokens: readonly Token[], index: number, ctx: ScanCtx): void {
  const tok = tokens[index] as Token;
  const prev = tokens[index - 1];
  const next = tokens[index + 1];
  if (ctx.aliases.sysAliases.has(tok.value) && next?.kind === "DOT") {
    const attr = tokens[index + 2]?.value;
    if (attr === "meta_path" || attr === "path_hooks") {
      ctx.hazards.push(`dynamic sys.${attr} import hook`);
      return;
    }
    if (attr === "path" && (isMutatedAt(tokens, index + 2) || isDelTarget(tokens, index))) {
      ctx.hazards.push("sys.path mutation");
      return;
    }
    if (attr === "modules" && (isMutatedAt(tokens, index + 2) || isDelTarget(tokens, index))) {
      ctx.hazards.push("sys.modules mutation");
      return;
    }
  }
  if (prev?.kind === "DOT") return;
  if (
    tok.value === "pytest_plugins" &&
    (next?.kind === "COLON" || isMutatedAt(tokens, index) || isDelTarget(tokens, index))
  ) {
    ctx.hazards.push("dynamic pytest_plugins declaration");
    return;
  }
  if (ctx.aliases.sysPathAliases.has(tok.value) && (isMutatedAt(tokens, index) || isDelTarget(tokens, index))) {
    ctx.hazards.push("sys.path mutation");
    return;
  }
  if (ctx.aliases.sysModulesAliases.has(tok.value) && (isMutatedAt(tokens, index) || isDelTarget(tokens, index))) {
    ctx.hazards.push("sys.modules mutation");
    return;
  }
  if (ctx.aliases.importlibAliases.has(tok.value) && next?.kind === "DOT") {
    const attr = tokens[index + 2]?.value;
    if (attr === "machinery" || attr === "util") {
      ctx.hazards.push(`dynamic loader access importlib.${attr}`);
    }
  }
}

function checkDynamicAt(tokens: readonly Token[], index: number, ctx: ScanCtx): void {
  const tok = tokens[index] as Token;
  if (tok.kind !== "IDENT") return;
  checkSysOrPluginHazard(tokens, index, ctx);

  const prev = tokens[index - 1];
  const next = tokens[index + 1];
  if (
    (tok.value === "import_module" && prev?.kind === "DOT") ||
    (ctx.aliases.importModuleAliases.has(tok.value) && prev?.kind !== "DOT")
  ) {
    checkDynamicImportHelper(tokens, index, false, "importlib.import_module", ctx);
    return;
  }
  if (
    (tok.value === "importorskip" && prev?.kind === "DOT") ||
    (ctx.aliases.importorskipAliases.has(tok.value) && prev?.kind !== "DOT")
  ) {
    checkDynamicImportHelper(tokens, index, true, "pytest.importorskip", ctx);
    return;
  }
  if (tok.value === "__import__") {
    ctx.hazards.push("dynamic __import__ call");
    return;
  }
  if (
    prev?.kind === "DOT" &&
    ctx.aliases.builtinsAliases.has(tokens[index - 2]?.value ?? "") &&
    DYNAMIC_BUILTINS.has(tok.value)
  ) {
    ctx.hazards.push(`dynamic ${tok.value} call`);
    return;
  }
  if (ctx.aliases.dynamicBuiltinAliases.has(tok.value) && prev?.kind !== "DOT") {
    ctx.hazards.push(`dynamic builtin alias ${tok.value}`);
    return;
  }
  if (next?.kind !== "LPAREN") return;
  if (tok.value === "spec_from_file_location") {
    ctx.hazards.push("dynamic importlib.util.spec_from_file_location call");
    return;
  }
  if (tok.value === "discover" && prev?.kind === "DOT") {
    ctx.hazards.push("dynamic unittest test discovery");
    return;
  }
  if (DYNAMIC_ATTR_BUILTINS.has(tok.value) && prev?.kind !== "DOT") {
    const target = tokens[index + 2];
    if (
      target?.kind === "IDENT" &&
      (ctx.aliases.importlibAliases.has(target.value) ||
        ctx.aliases.builtinsAliases.has(target.value) ||
        ctx.aliases.sysAliases.has(target.value))
    ) {
      ctx.hazards.push(`dynamic ${tok.value} on ${target.value}`);
    }
    return;
  }
  if (DYNAMIC_BUILTINS.has(tok.value) && prev?.kind !== "DOT") {
    ctx.hazards.push(`dynamic ${tok.value} call`);
  }
}

function scanInterpolatedToken(token: Token, ctx: ScanCtx, fstringDepth: number): void {
  if (!token.interpolated) return;
  const extracted = extractFStringExpressions(token.value);
  ctx.hazards.push(...extracted.hazards);
  for (const expr of extracted.expressions) {
    if (fstringDepth >= 2) {
      ctx.hazards.push("nested f-string expression");
      continue;
    }
    const sub = lexPython(expr);
    ctx.hazards.push(...sub.hazards);
    scanTokens(sub.tokens, ctx, fstringDepth + 1);
  }
}

function isImportClause(clause: readonly Token[]): boolean {
  return clause[0]?.kind === "IDENT" && (clause[0].value === "import" || clause[0].value === "from");
}

function scanTokens(tokens: readonly Token[], ctx: ScanCtx, fstringDepth: number): void {
  const statements: Token[][] = [[]];
  for (const token of tokens) {
    if (token.kind === "NEWLINE" || token.kind === "SEMI") statements.push([]);
    else (statements.at(-1) as Token[]).push(token);
  }
  const execStatements: Token[][] = [];
  for (const stmt of statements) {
    const clauses = splitTokensByKind(stmt, "COLON");
    if (clauses.some(isImportClause)) {
      for (const clause of clauses) {
        if (isImportClause(clause)) {
          if ((clause[0] as Token).value === "import") parseImportStatement(clause, ctx);
          else parseFromStatement(clause, ctx);
        } else {
          execStatements.push(clause);
        }
      }
    } else {
      execStatements.push(stmt);
    }
  }
  for (const stmt of execStatements) {
    for (const [index, token] of stmt.entries()) {
      checkDynamicAt(stmt, index, ctx);
      scanInterpolatedToken(token, ctx, fstringDepth);
    }
  }
}

/** Parses Python source text in pure TypeScript into static/relative imports and conservative hazards. */
export function parsePythonSource(source: string): ParsedPythonFile {
  const lexed = lexPython(source);
  const ctx: ScanCtx = {
    aliases: {
      sysAliases: new Set(["sys"]),
      sysPathAliases: new Set(),
      sysModulesAliases: new Set(),
      importlibAliases: new Set(["importlib"]),
      importModuleAliases: new Set(),
      importorskipAliases: new Set(),
      builtinsAliases: new Set(["builtins", "__builtins__"]),
      dynamicBuiltinAliases: new Set(),
    },
    imports: [],
    hazards: [...lexed.hazards],
  };
  scanTokens(lexed.tokens, ctx, 0);
  return { imports: ctx.imports, hazards: [...new Set(ctx.hazards)] };
}
