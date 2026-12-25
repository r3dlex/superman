/// <reference path="../rules.d.ts" />

const EXEC_SEAMS = ["src/exec.ts", ".superman/deno-bootstrap/exec.ts"];
const PRODUCT_SOURCE = /^(?:src\/).*\.[cm]?[jt]sx?$/u;
const CHILD_PROCESS =
  /(from\s+["'](node:)?child_process["'])|(require\(\s*["'](node:)?child_process["']\s*\))|(import\(\s*["'](node:)?child_process["']\s*\))/u;
const SHELL_TRUE = /\bshell\s*:\s*true\b/u;

const SOURCE = /\.[cm]?[jt]sx?$/u;
const DENO_SOURCE = /^(?:src\/|\.superman\/deno-bootstrap\/|\.scratch\/superman-v0\/)/u;
const DENO_CONFIG = /(?:^|\/)(?:deno\.jsonc?|import_map\.json)$/u;
const DENO_ROOT = /^\.superman\/deno-bootstrap\//u;
const GENERATED_HOOK_TEMPLATE = "src/templates/runtime.ts";
const GENERATED_NPM_LAUNCHER_TEMPLATE = "src/templates/npmLauncher.ts";
const CHILD_PROCESS_SPECIFIER = /^(?:node:)?child_process$/u;
const CHILD_PROCESS_LITERAL_GUARD = /\b(?:node:)?child_process\b/u;
const RELATIVE_MODULE_SPECIFIER = /^\.\.?\//u;
const STATIC_MODULE_DECLARATIONS = ["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"] as const;
const LOADER_CALLEE_NAMES = new Set(["require", "createRequire", "getBuiltinModule"]);
const CALL_CHAIN_METHODS = new Set(["call", "apply", "bind"]);
const CHILD_PROCESS_OUTSIDE_EXEC_VIOLATION = {
  message: "child_process imported outside src/exec.ts",
  fix: "Call the spawn helper exported by src/exec.ts instead",
};
const DENO_CHILD_PROCESS_VIOLATION = {
  message: "node:child_process is not a Deno spawn API",
  fix: "Use Deno.Command through the runtime's exec.ts instead",
};
const SPAWN_APIS = ["Command", "run", "spawn"] as const;
const SPAWN_API_SET = new Set<string>(SPAWN_APIS);
const SPAWN_API_PATTERN = SPAWN_APIS.join("|");
const FORBIDDEN_RUNTIME_GLOBALS = new Set([
  "Deno",
  "globalThis",
  "global",
  "self",
  "window",
  "Reflect",
  "eval",
  "Function",
]);
const FORBIDDEN_NPM_LAUNCHER_REFERENCES = new Set([
  ...FORBIDDEN_RUNTIME_GLOBALS,
  "process",
  "module",
  "require",
  "createRequire",
  "getBuiltinModule",
]);
const DENO_SPAWN = new RegExp(
  `\\bDeno\\s*(?:!\\s*)*(?:(?:\\?\\.|\\.)\\s*(${SPAWN_API_PATTERN})\\b|(?:\\?\\.\\s*)?\\[\\s*(["'\`])(${SPAWN_API_PATTERN})\\2\\s*\\])`,
  "u",
);
const SHELL_EXECUTABLE =
  /\bDeno\.(?:Command|run|spawn)\([^)]*["'](?:[^"']*\/)?(?:sh|bash|zsh|dash|ksh|cmd)(?:\.exe)?["']/u;
const BLANKET_PERMISSION = /(?:--allow-all\b|(?<![\w-])-A(?![\w-]))/u;
const FLAG_DECLARATION = /\[\s*["'](?:--allow-all|-A)["']\s*\]|[:=]\s*["'](?:--allow-all|-A)["']\s*[,;}]/u;
const LINE_TERMINATOR = /[\r\n\u2028\u2029]/u;
const ID_START = /[\p{ID_Start}$_]/u;
const ID_CONTINUE = /[\p{ID_Continue}$]/u;
const REGEX_PREFIX_CHARS = new Set([",", ":", "?", "=", "~", "^", "|", "&", "%", "*", "+", "-", "/"]);
const TYPE_OP_CHARS = new Set([":", "|", "&", "?", "=", ","]);
const ANGLE_RESET_CHARS = new Set([";", "?", ":", "="]);
const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "in",
  "instanceof",
  "new",
  "else",
  "do",
  "default",
  "extends",
  "continue",
  "break",
  "debugger",
  "await",
  "yield",
]);

type ParenKind = "control" | "for" | "header" | "expr";
type BraceKind = "block" | "expr";
type AngleKind = "assert" | "typeArgs" | "afterExpr";
type TypeDeclPhase = "none" | "pending" | "importPending" | "active";

const CONTROL_PAREN_KEYWORDS = new Map<string, ParenKind>([
  ["if", "control"],
  ["while", "control"],
  ["with", "control"],
  ["for", "for"],
  ["switch", "header"],
  ["catch", "header"],
]);
const BLOCK_PREFIX_KEYWORDS = new Set(["else", "do", "try", "finally", "catch"]);
const DECL_BLOCK_KEYWORDS = new Set(["function", "class", "interface", "enum", "namespace", "module"]);
const DECL_MODIFIER_KEYWORDS = new Set(["export", "async", "abstract"]);
const DECL_VAR_KEYWORDS = new Set(["const", "let", "var", "using"]);
const TYPE_DECL_KEYWORDS = new Set(["type", "declare"]);
const TYPE_EXPR_KEYWORDS = new Set(["as", "satisfies", "extends", "implements"]);
const TYPE_PREFIX_KEYWORDS = new Set(["keyof", "readonly", "is", "asserts", "infer", "unique", "typeof"]);
const TYPE_CONTINUATION_KEYWORDS = new Set([
  "extends",
  "from",
  "as",
  "import",
  "type",
  "keyof",
  "typeof",
  "readonly",
  "infer",
  "unique",
  "is",
  "asserts",
  "const",
  "let",
  "var",
  "function",
  "class",
  "declare",
]);
const NON_BINDING_FOR_KEYWORDS = new Set(["var", "let", "const", "await", "async", "in"]);

type MultiCharTokenRule = readonly [token: string, expectRegex: boolean, isArrow: boolean, resetsAngle: boolean];

const MULTI_CHAR_TOKENS: readonly MultiCharTokenRule[] = [
  ["...", true, false, false],
  ["=>", true, true, false],
  ["&&", true, false, true],
  ["||", true, false, true],
  ["??", true, false, true],
  ["==", true, false, true],
  ["!=", true, false, true],
  ["<=", true, false, false],
  ["<<", true, false, false],
  [">=", true, false, false],
  ["++", false, false, false],
  ["--", false, false, false],
];
const MAX_STRING_CANDIDATES = 32;

const SIMPLE_ESCAPES: Record<string, string> = {
  n: "\n",
  r: "\r",
  t: "\t",
  b: "\b",
  f: "\f",
  v: "\v",
  "0": "\0",
};

const WRAPPER_TYPES = new Set([
  "TSAsExpression",
  "TSNonNullExpression",
  "ParenthesizedExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "ChainExpression",
]);

function matchedSpawnApi(line: string): string | undefined {
  const match = DENO_SPAWN.exec(line);
  return match?.[1] ?? match?.[3];
}

function reportDenoSpawn(ctx: RuleContext, file: string, line: number, api: string): void {
  ctx.report.violation({
    message: `Deno.${api} outside the exec seam`,
    file,
    line,
    fix: "Call the spawn helper exported by the runtime's exec.ts instead",
  });
}

function reportRuntimeReference(ctx: RuleContext, file: string, line: number, name: string): void {
  ctx.report.violation({
    message: name === "Deno" ? "Deno reference outside the exec seam" : `${name} reference is not allowed in ${file}`,
    file,
    line,
    fix: "Keep runtime references inside template string literals or call the spawn helper exported by the runtime's exec.ts",
  });
}

function unwrapExpr(node: EsTreeNode | undefined): EsTreeNode | undefined {
  let current = node;
  while (current && WRAPPER_TYPES.has(current.type)) {
    current = current.expression as EsTreeNode | undefined;
  }
  return current;
}

function combineStringCandidates(left: string[], right: string[]): string[] {
  const combined = new Set<string>();
  for (const prefix of left) {
    for (const suffix of right) {
      combined.add(prefix + suffix);
      if (combined.size > MAX_STRING_CANDIDATES) {
        throw new Error("String candidate expansion exceeded limit; inspection is incomplete");
      }
    }
  }
  return [...combined];
}

function mergeStringCandidates(first: string[], second: string[]): string[] {
  const merged = [...new Set([...first, ...second])];
  if (merged.length > MAX_STRING_CANDIDATES) {
    throw new Error("String candidate expansion exceeded limit; inspection is incomplete");
  }
  return merged;
}

function shouldUnwrapAssignment(target: EsTreeNode, exhaustive: boolean): boolean {
  return target.type === "AssignmentExpression" && (!exhaustive || (target.operator ?? "=") === "=");
}

function combineExhaustiveCandidates(left: string[] | undefined, right: string[] | undefined): string[] | undefined {
  return left && right ? combineStringCandidates(left, right) : undefined;
}

function mergeBranchCandidates(
  first: string[] | undefined,
  second: string[] | undefined,
  exhaustive: boolean,
): string[] | undefined {
  if (exhaustive && (!first || !second)) return undefined;
  const merged = mergeStringCandidates(first ?? [], second ?? []);
  return merged.length > 0 ? merged : undefined;
}

function resolveTemplateStrings(node: EsTreeNode, exhaustive: boolean): string[] | undefined {
  const expressions = (node.expressions as EsTreeNode[] | undefined) ?? [];
  const quasis = (node.quasis as { value?: { cooked?: unknown; raw?: unknown } }[] | undefined) ?? [];
  let candidates: string[] | undefined = [""];
  for (let idx = 0; idx < quasis.length; idx++) {
    const part = quasis[idx]?.value?.cooked ?? quasis[idx]?.value?.raw;
    if (typeof part !== "string") return undefined;
    candidates = candidates.map((prefix) => prefix + part);
    if (idx < expressions.length) {
      candidates = combineExhaustiveCandidates(candidates, resolveStaticStrings(expressions[idx], exhaustive));
      if (!candidates) return undefined;
    }
  }
  return candidates;
}

function resolveStaticStrings(node: EsTreeNode | undefined, exhaustive: boolean): string[] | undefined {
  const target = unwrapExpr(node);
  if (!target) return undefined;
  if (target.type === "Literal" && typeof target.value === "string") return [target.value];
  if (target.type === "BinaryExpression" && target.operator === "+") {
    return combineExhaustiveCandidates(
      resolveStaticStrings(target.left as EsTreeNode | undefined, exhaustive),
      resolveStaticStrings(target.right as EsTreeNode | undefined, exhaustive),
    );
  }
  if (target.type === "TemplateLiteral") return resolveTemplateStrings(target, exhaustive);
  if (target.type === "SequenceExpression") {
    const expressions = target.expressions as EsTreeNode[];
    return resolveStaticStrings(expressions[expressions.length - 1], exhaustive);
  }
  if (target.type === "ConditionalExpression") {
    return mergeBranchCandidates(
      resolveStaticStrings(target.consequent as EsTreeNode | undefined, exhaustive),
      resolveStaticStrings(target.alternate as EsTreeNode | undefined, exhaustive),
      exhaustive,
    );
  }
  if (target.type === "LogicalExpression") {
    return mergeBranchCandidates(
      resolveStaticStrings(target.left as EsTreeNode | undefined, exhaustive),
      resolveStaticStrings(target.right as EsTreeNode | undefined, exhaustive),
      exhaustive,
    );
  }
  if (shouldUnwrapAssignment(target, exhaustive)) {
    return resolveStaticStrings(target.right as EsTreeNode | undefined, exhaustive);
  }
  if (target.type === "AwaitExpression") {
    return resolveStaticStrings(target.argument as EsTreeNode | undefined, exhaustive);
  }
  return undefined;
}

function staticStringValues(node: EsTreeNode | undefined): string[] {
  return resolveStaticStrings(node, false) ?? [];
}

function exhaustiveStaticStrings(node: EsTreeNode | undefined): string[] | undefined {
  return resolveStaticStrings(node, true);
}

function staticPropertyNames(node: EsTreeNode): string[] {
  const isProperty = node.type === "Property";
  const key = unwrapExpr((isProperty ? node.key : node.property) as EsTreeNode | undefined);
  if (!key) return [];
  if (!node.computed && key.type === "Identifier") return [String(key.name)];
  if (node.computed || isProperty) return staticStringValues(key);
  return [];
}

function reflectGetArgs(node: EsTreeNode | undefined): EsTreeNode[] | undefined {
  const target = unwrapExpr(node);
  if (target?.type !== "CallExpression") return undefined;
  const callee = unwrapExpr(target.callee as EsTreeNode | undefined);
  if (callee?.type !== "MemberExpression") return undefined;
  const receiver = unwrapExpr(callee.object as EsTreeNode | undefined);
  const isReflect =
    (receiver?.type === "Identifier" && receiver.name === "Reflect") ||
    (receiver?.type === "MemberExpression" && staticPropertyNames(receiver).includes("Reflect"));
  if (!isReflect || !staticPropertyNames(callee).includes("get")) return undefined;
  return target.arguments as EsTreeNode[] | undefined;
}

function isCompositeDenoTarget(target: EsTreeNode): boolean {
  if (target.type === "LogicalExpression") {
    return isDenoTarget(target.left as EsTreeNode | undefined) || isDenoTarget(target.right as EsTreeNode | undefined);
  }
  if (target.type === "ConditionalExpression") {
    return (
      isDenoTarget(target.consequent as EsTreeNode | undefined) ||
      isDenoTarget(target.alternate as EsTreeNode | undefined)
    );
  }
  if (target.type === "SequenceExpression") {
    const expressions = target.expressions as EsTreeNode[] | undefined;
    return isDenoTarget(expressions?.[expressions.length - 1]);
  }
  if (target.type === "AssignmentExpression") return isDenoTarget(target.right as EsTreeNode | undefined);
  if (target.type === "AwaitExpression") return isDenoTarget(target.argument as EsTreeNode | undefined);
  return false;
}

function isDenoTarget(node: EsTreeNode | undefined): boolean {
  const target = unwrapExpr(node);
  if (!target) return false;
  if (target.type === "Identifier" && target.name === "Deno") return true;
  if (target.type === "MemberExpression") return staticPropertyNames(target).includes("Deno");
  const reflectArgs = reflectGetArgs(target);
  if (reflectArgs && staticStringValues(reflectArgs[1]).includes("Deno")) return true;
  return isCompositeDenoTarget(target);
}

interface ScanState {
  text: string;
  regexes: string[];
  seen: Map<string, number>;
  astLiterals: Map<string, number>;
  guardedPattern: RegExp;
  out: string;
  i: number;
}

interface ParenEntry {
  kind: ParenKind;
  forOfEligible: boolean;
  savedAngleDepth: number;
  savedBraceDepth: number;
  savedBracketDepth: number;
}

interface BraceEntry {
  kind: BraceKind;
  savedAngleDepth: number;
}

interface DeclHeader {
  kind: BraceKind;
  braceDepth: number;
  parenDepth: number;
  angleDepth: number;
  bracketDepth: number;
}

interface TokenContext {
  expectRegex: boolean;
  afterDot: boolean;
  afterTypeOp: boolean;
  atStatementStart: boolean;
  canStartDecl: boolean;
  pendingBlock: boolean;
  canPrecedeForOf: boolean;
  inTypeExpr: boolean;
  typeDecl: TypeDeclPhase;
  typeDeclCanEnd: boolean;
  typeDeclBraceDepth: number;
  declHeader: DeclHeader | null;
  lastWord: string;
  parenStack: ParenEntry[];
  braceStack: BraceEntry[];
  bracketAngleDepths: number[];
  angleStack: AngleKind[];
}

function createTokenContext(expression: boolean): TokenContext {
  return {
    expectRegex: true,
    afterDot: false,
    afterTypeOp: false,
    atStatementStart: !expression,
    canStartDecl: !expression,
    pendingBlock: false,
    canPrecedeForOf: false,
    inTypeExpr: false,
    typeDecl: "none",
    typeDeclCanEnd: false,
    typeDeclBraceDepth: 0,
    declHeader: null,
    lastWord: "",
    parenStack: [],
    braceStack: [],
    bracketAngleDepths: [],
    angleStack: [],
  };
}

function minAngleDepth(tok: TokenContext): number {
  const parenDepth = tok.parenStack[tok.parenStack.length - 1]?.savedAngleDepth ?? 0;
  const braceDepth = tok.braceStack[tok.braceStack.length - 1]?.savedAngleDepth ?? 0;
  const bracketDepth = tok.bracketAngleDepths[tok.bracketAngleDepths.length - 1] ?? 0;
  return Math.max(parenDepth, braceDepth, bracketDepth);
}

function resetAfterValue(tok: TokenContext): void {
  tok.expectRegex = false;
  tok.afterDot = false;
  tok.afterTypeOp = false;
  tok.atStatementStart = false;
  tok.canStartDecl = false;
  tok.pendingBlock = false;
  tok.canPrecedeForOf = false;
  tok.lastWord = "";
  if (tok.typeDecl === "active") tok.typeDeclCanEnd = true;
}

function advanceChar(state: ScanState): string {
  return state.text[state.i++];
}

function copyChars(state: ScanState, count: number): void {
  for (let n = 0; n < count; n++) state.out += advanceChar(state);
}

function blankChar(ch: string): string {
  return LINE_TERMINATOR.test(ch) ? ch : " ";
}

function decodeHexEscape(raw: string, i: number): { ch: string; next: number } | undefined {
  const esc = raw[i + 1];
  if (esc === "x" && /^[\da-fA-F]{2}$/u.test(raw.slice(i + 2, i + 4))) {
    return { ch: String.fromCharCode(Number.parseInt(raw.slice(i + 2, i + 4), 16)), next: i + 4 };
  }
  if (esc !== "u") return undefined;
  if (raw[i + 2] === "{") {
    const end = raw.indexOf("}", i + 3);
    if (end > i + 3 && /^[\da-fA-F]+$/u.test(raw.slice(i + 3, end))) {
      const cp = Number.parseInt(raw.slice(i + 3, end), 16);
      if (cp <= 0x10ffff) return { ch: String.fromCodePoint(cp), next: end + 1 };
    }
    return undefined;
  }
  if (/^[\da-fA-F]{4}$/u.test(raw.slice(i + 2, i + 6))) {
    return { ch: String.fromCharCode(Number.parseInt(raw.slice(i + 2, i + 6), 16)), next: i + 6 };
  }
  return undefined;
}

function decodeEscape(raw: string, i: number): { ch: string; next: number } {
  const esc = raw[i + 1];
  if (esc === "\r") return { ch: "", next: raw[i + 2] === "\n" ? i + 3 : i + 2 };
  if (esc === "\n" || esc === "\u2028" || esc === "\u2029") return { ch: "", next: i + 2 };
  return decodeHexEscape(raw, i) ?? { ch: SIMPLE_ESCAPES[esc] ?? esc, next: i + 2 };
}

function decodeLiteralText(raw: string, isTemplate: boolean): string {
  const normalized = isTemplate ? raw.replace(/\r\n?/gu, "\n") : raw;
  let out = "";
  let i = 0;
  while (i < normalized.length) {
    if (normalized[i] === "\\" && i + 1 < normalized.length) {
      const decoded = decodeEscape(normalized, i);
      out += decoded.ch;
      i = decoded.next;
    } else {
      out += normalized[i++];
    }
  }
  return out;
}

function consumeAstLiteral(literals: Map<string, number>, key: string): boolean {
  const remaining = literals.get(key) ?? 0;
  if (remaining <= 0) return false;
  literals.set(key, remaining - 1);
  return true;
}

function verifyBlankedSegment(state: ScanState, rawSegment: string, isTemplate: boolean): void {
  const decoded = decodeLiteralText(rawSegment, isTemplate);
  if (!state.guardedPattern.test(rawSegment) && !state.guardedPattern.test(decoded)) return;
  if (consumeAstLiteral(state.astLiterals, decoded)) return;
  if (isTemplate && consumeAstLiteral(state.astLiterals, rawSegment.replace(/\r\n?/gu, "\n"))) return;
  throw new Error("Cannot reconcile blanked literal with AST; inspection is incomplete");
}

function copyComment(state: ScanState): boolean {
  const { text } = state;
  if (text[state.i] !== "/") return false;
  if (text[state.i + 1] === "/") {
    while (state.i < text.length && !LINE_TERMINATOR.test(text[state.i])) state.out += advanceChar(state);
    return true;
  }
  if (text[state.i + 1] === "*") {
    copyChars(state, 2);
    while (state.i < text.length && !(text[state.i] === "*" && text[state.i + 1] === "/")) {
      state.out += advanceChar(state);
    }
    if (state.i < text.length) copyChars(state, 2);
    return true;
  }
  return false;
}

function blankDelimited(state: ScanState, quote: string): void {
  const isTemplate = quote === "`";
  state.out += " ";
  advanceChar(state);
  let segmentStart = state.i;
  while (state.i < state.text.length && state.text[state.i] !== quote) {
    if (state.text[state.i] === "\\" && state.i + 1 < state.text.length) {
      state.out += " ";
      advanceChar(state);
      state.out += blankChar(advanceChar(state));
    } else if (isTemplate && state.text[state.i] === "$" && state.text[state.i + 1] === "{") {
      verifyBlankedSegment(state, state.text.slice(segmentStart, state.i), true);
      copyChars(state, 2);
      scanSource(state, true);
      segmentStart = state.i;
    } else {
      state.out += blankChar(advanceChar(state));
    }
  }
  if (state.i >= state.text.length) {
    throw new Error("Cannot reconcile string literal with source; inspection is incomplete");
  }
  verifyBlankedSegment(state, state.text.slice(segmentStart, state.i), isTemplate);
  state.out += " ";
  advanceChar(state);
}

function isInvalidRegexEscape(text: string, idx: number): boolean {
  return idx + 1 >= text.length || LINE_TERMINATOR.test(text[idx + 1]);
}

function findRegexClosingSlash(text: string, start: number): number {
  let inClass = false;
  for (let idx = start + 1; idx < text.length; idx++) {
    const ch = text[idx];
    if (LINE_TERMINATOR.test(ch)) return -1;
    if (ch === "\\") {
      if (isInvalidRegexEscape(text, idx)) return -1;
      idx++;
    } else if (ch === "[") {
      inClass = true;
    } else if (ch === "]") {
      inClass = false;
    } else if (ch === "/" && !inClass) {
      return idx;
    }
  }
  return -1;
}

function scanRegexLiteral(text: string, start: number): string | undefined {
  const closeSlash = findRegexClosingSlash(text, start);
  if (closeSlash === -1) return undefined;
  let end = closeSlash + 1;
  while (end < text.length && ID_CONTINUE.test(text[end])) end++;
  return text.slice(start, end);
}

function consumeRegexLiteral(state: ScanState, expectRegex: boolean): boolean {
  if (state.text[state.i] !== "/") return false;
  if (!expectRegex) {
    if (state.regexes.some((raw) => state.text.startsWith(raw, state.i))) {
      throw new Error("Cannot reconcile AST regex literals with source; inspection is incomplete");
    }
    return false;
  }
  const regex = scanRegexLiteral(state.text, state.i);
  if (regex === undefined) return false;
  state.seen.set(regex, (state.seen.get(regex) ?? 0) + 1);
  for (let n = 0; n < regex.length; n++) state.out += blankChar(advanceChar(state));
  return true;
}

function consumeMultiCharToken(state: ScanState, tok: TokenContext): boolean {
  for (const [token, expectRegex, isArrow, resetsAngle] of MULTI_CHAR_TOKENS) {
    if (!state.text.startsWith(token, state.i)) continue;
    copyChars(state, token.length);
    if (resetsAngle) {
      tok.angleStack.length = minAngleDepth(tok);
      tok.inTypeExpr = false;
    }
    if (tok.typeDecl === "pending" || tok.typeDecl === "importPending") tok.typeDecl = "none";
    if (tok.typeDecl === "active") tok.typeDeclCanEnd = false;
    tok.expectRegex = expectRegex;
    tok.afterTypeOp = isArrow;
    tok.pendingBlock = isArrow && tok.declHeader === null && tok.typeDecl !== "active";
    tok.afterDot = false;
    tok.atStatementStart = false;
    tok.canStartDecl = false;
    tok.canPrecedeForOf = false;
    tok.lastWord = "";
    return true;
  }
  return false;
}

function advanceTypeDeclOnIdentifier(word: string, tok: TokenContext): boolean {
  if (tok.typeDecl === "pending" || tok.typeDecl === "importPending") {
    tok.typeDecl = "active";
    tok.typeDeclCanEnd = !TYPE_CONTINUATION_KEYWORDS.has(word);
  } else if (tok.typeDecl === "active") {
    tok.typeDeclCanEnd = !TYPE_CONTINUATION_KEYWORDS.has(word);
  }
  if (word === "import" && tok.canStartDecl) {
    tok.typeDecl = "importPending";
    tok.typeDeclCanEnd = false;
    tok.typeDeclBraceDepth = tok.braceStack.length;
    tok.atStatementStart = false;
    tok.canStartDecl = false;
    tok.pendingBlock = false;
    return true;
  }
  if (TYPE_DECL_KEYWORDS.has(word) && tok.canStartDecl) {
    tok.typeDecl = "pending";
    tok.typeDeclCanEnd = false;
    tok.typeDeclBraceDepth = tok.braceStack.length;
    tok.atStatementStart = false;
    tok.canStartDecl = word === "declare";
    tok.pendingBlock = false;
    return true;
  }
  return false;
}

function updateKeywordContext(word: string, tok: TokenContext): void {
  if (advanceTypeDeclOnIdentifier(word, tok)) return;
  if (BLOCK_PREFIX_KEYWORDS.has(word)) {
    tok.pendingBlock = true;
    tok.atStatementStart = word !== "catch";
    tok.canStartDecl = tok.atStatementStart;
    return;
  }
  tok.pendingBlock = false;
  if (DECL_BLOCK_KEYWORDS.has(word)) {
    if (tok.declHeader === null) {
      tok.declHeader = {
        kind: tok.canStartDecl ? "block" : "expr",
        braceDepth: tok.braceStack.length,
        parenDepth: tok.parenStack.length,
        angleDepth: tok.angleStack.length,
        bracketDepth: tok.bracketAngleDepths.length,
      };
    }
    tok.atStatementStart = false;
    tok.canStartDecl = false;
    return;
  }
  if (TYPE_EXPR_KEYWORDS.has(word)) tok.inTypeExpr = true;
  if (DECL_MODIFIER_KEYWORDS.has(word)) return;
  tok.atStatementStart = false;
  if (word !== "default") tok.canStartDecl = false;
}

function isInTypeContext(tok: TokenContext): boolean {
  return tok.inTypeExpr || tok.declHeader !== null || tok.typeDecl === "active";
}

function scanIdentifierToken(state: ScanState, tok: TokenContext): void {
  const start = state.i;
  while (state.i < state.text.length && ID_CONTINUE.test(state.text[state.i])) state.out += advanceChar(state);
  const word = state.text.slice(start, state.i);
  if (tok.afterDot) {
    resetAfterValue(tok);
    tok.canPrecedeForOf = true;
    return;
  }
  const topParen = tok.parenStack[tok.parenStack.length - 1];
  const isForOf = word === "of" && Boolean(topParen?.forOfEligible) && tok.canPrecedeForOf;
  if (isForOf && topParen) topParen.forOfEligible = false;
  tok.expectRegex = REGEX_PREFIX_KEYWORDS.has(word) || isForOf;
  tok.afterTypeOp = TYPE_EXPR_KEYWORDS.has(word) || (TYPE_PREFIX_KEYWORDS.has(word) && isInTypeContext(tok));
  updateKeywordContext(word, tok);
  tok.canPrecedeForOf = !NON_BINDING_FOR_KEYWORDS.has(word);
  tok.afterDot = false;
  tok.lastWord = word;
}

function resetInsideOpenDelimiter(tok: TokenContext): void {
  tok.expectRegex = true;
  tok.afterTypeOp = true;
  tok.afterDot = false;
  tok.atStatementStart = false;
  tok.canStartDecl = false;
  tok.pendingBlock = false;
  tok.canPrecedeForOf = false;
  tok.lastWord = "";
}

function scanParenToken(state: ScanState, tok: TokenContext, c: string): boolean {
  if (c === "(") {
    state.out += advanceChar(state);
    if (tok.typeDecl === "pending" || tok.typeDecl === "importPending") tok.typeDecl = "none";
    const kind = CONTROL_PAREN_KEYWORDS.get(tok.lastWord) ?? "expr";
    tok.parenStack.push({
      kind,
      forOfEligible: kind === "for",
      savedAngleDepth: tok.angleStack.length,
      savedBraceDepth: tok.braceStack.length,
      savedBracketDepth: tok.bracketAngleDepths.length,
    });
    resetInsideOpenDelimiter(tok);
    return true;
  }
  if (c !== ")") return false;
  state.out += advanceChar(state);
  const entry = tok.parenStack.pop();
  tok.angleStack.length = entry ? entry.savedAngleDepth : 0;
  const isControl = entry?.kind === "control" || entry?.kind === "for";
  tok.expectRegex = isControl;
  tok.afterTypeOp = false;
  tok.atStatementStart = isControl;
  tok.canStartDecl = isControl;
  tok.pendingBlock = isControl || entry?.kind === "header";
  tok.canPrecedeForOf = false;
  tok.inTypeExpr = false;
  if (tok.typeDecl === "active") tok.typeDeclCanEnd = true;
  tok.afterDot = false;
  tok.lastWord = "";
  return true;
}

function scanBracketToken(state: ScanState, tok: TokenContext, c: string): boolean {
  if (c === "[") {
    state.out += advanceChar(state);
    if (tok.typeDecl === "pending" || tok.typeDecl === "importPending") tok.typeDecl = "none";
    tok.bracketAngleDepths.push(tok.angleStack.length);
    resetInsideOpenDelimiter(tok);
    return true;
  }
  if (c !== "]") return false;
  state.out += advanceChar(state);
  const saved = tok.bracketAngleDepths.pop();
  tok.angleStack.length = saved ?? 0;
  resetAfterValue(tok);
  tok.canPrecedeForOf = true;
  tok.inTypeExpr = false;
  return true;
}

function openAngleKind(tok: TokenContext): AngleKind {
  if (tok.expectRegex) return "assert";
  return isInTypeContext(tok) ? "typeArgs" : "afterExpr";
}

function scanAngleToken(state: ScanState, tok: TokenContext, c: string): boolean {
  if (c !== "<" && c !== ">") return false;
  state.out += advanceChar(state);
  if (c === "<") {
    tok.angleStack.push(openAngleKind(tok));
    tok.expectRegex = true;
    tok.afterTypeOp = true;
  } else {
    const kind = tok.angleStack.length > minAngleDepth(tok) ? tok.angleStack.pop() : undefined;
    tok.expectRegex = kind === undefined || kind === "assert";
    tok.afterTypeOp = false;
  }
  if (tok.typeDecl === "active") tok.typeDeclCanEnd = c === ">";
  tok.afterDot = false;
  tok.atStatementStart = false;
  tok.canStartDecl = false;
  tok.pendingBlock = false;
  tok.canPrecedeForOf = false;
  tok.lastWord = "";
  return true;
}

function scanWhitespace(state: ScanState, tok: TokenContext, c: string): void {
  state.out += advanceChar(state);
  if (!LINE_TERMINATOR.test(c)) return;
  if (tok.typeDecl === "pending") {
    tok.typeDecl = "none";
    return;
  }
  if (
    tok.typeDecl === "active" &&
    tok.typeDeclCanEnd &&
    tok.parenStack.length === 0 &&
    tok.angleStack.length === 0 &&
    tok.bracketAngleDepths.length === 0 &&
    tok.braceStack.length === tok.typeDeclBraceDepth
  ) {
    tok.typeDecl = "none";
    tok.typeDeclCanEnd = false;
    tok.expectRegex = true;
    tok.afterTypeOp = false;
    tok.atStatementStart = true;
    tok.canStartDecl = true;
    tok.inTypeExpr = false;
    tok.lastWord = "";
  }
}

function isAtDeclDepth(tok: TokenContext): boolean {
  const header = tok.declHeader;
  return (
    header !== null &&
    tok.braceStack.length === header.braceDepth &&
    tok.parenStack.length === header.parenDepth &&
    tok.angleStack.length === header.angleDepth &&
    tok.bracketAngleDepths.length === header.bracketDepth
  );
}

function applySemicolonContext(tok: TokenContext): void {
  const topParen = tok.parenStack[tok.parenStack.length - 1];
  if (topParen?.kind === "for") topParen.forOfEligible = false;
  if (isAtDeclDepth(tok)) tok.declHeader = null;
  tok.expectRegex = true;
  tok.afterTypeOp = false;
  tok.afterDot = false;
  tok.atStatementStart = true;
  tok.canStartDecl = true;
  tok.pendingBlock = false;
  tok.canPrecedeForOf = false;
  tok.inTypeExpr = false;
  if (
    tok.braceStack.length === tok.typeDeclBraceDepth &&
    tok.parenStack.length === 0 &&
    tok.bracketAngleDepths.length === 0
  ) {
    tok.typeDecl = "none";
    tok.typeDeclCanEnd = false;
  }
  tok.lastWord = "";
  tok.angleStack.length = minAngleDepth(tok);
}

function updateAngleOnPunctuation(tok: TokenContext, c: string): void {
  if (ANGLE_RESET_CHARS.has(c)) {
    tok.angleStack.length = minAngleDepth(tok);
    tok.inTypeExpr = c === ":";
    return;
  }
  if (
    c === "," &&
    tok.angleStack.length > minAngleDepth(tok) &&
    tok.angleStack[tok.angleStack.length - 1] === "afterExpr"
  ) {
    tok.angleStack.length = minAngleDepth(tok);
  }
}

function clearForOfOnTopLevelEquals(tok: TokenContext): void {
  const topParen = tok.parenStack[tok.parenStack.length - 1];
  if (
    topParen?.forOfEligible &&
    tok.braceStack.length === topParen.savedBraceDepth &&
    tok.bracketAngleDepths.length === topParen.savedBracketDepth
  ) {
    topParen.forOfEligible = false;
  }
}

function scanSemicolonOrPunctuation(state: ScanState, tok: TokenContext, c: string): void {
  state.out += advanceChar(state);
  if (c === ";") {
    applySemicolonContext(tok);
    return;
  }
  if (c === "!") {
    tok.afterDot = false;
    tok.atStatementStart = false;
    tok.canStartDecl = false;
    tok.pendingBlock = false;
    tok.canPrecedeForOf = false;
    tok.lastWord = "";
    return;
  }
  if (c === "*" && tok.typeDecl === "importPending") tok.typeDecl = "active";
  else if (tok.typeDecl === "pending" || tok.typeDecl === "importPending") tok.typeDecl = "none";
  if (tok.typeDecl === "active") tok.typeDeclCanEnd = !REGEX_PREFIX_CHARS.has(c);
  if (c === "=") clearForOfOnTopLevelEquals(tok);
  updateAngleOnPunctuation(tok, c);
  tok.expectRegex = REGEX_PREFIX_CHARS.has(c);
  tok.afterTypeOp = TYPE_OP_CHARS.has(c);
  tok.afterDot = c === ".";
  tok.atStatementStart = false;
  tok.canStartDecl = false;
  tok.pendingBlock = false;
  tok.canPrecedeForOf = false;
  tok.lastWord = "";
}

function scanCodeToken(state: ScanState, tok: TokenContext): void {
  const c = state.text[state.i];
  if (/\s/u.test(c)) {
    scanWhitespace(state, tok, c);
    return;
  }
  if (ID_START.test(c)) {
    scanIdentifierToken(state, tok);
    return;
  }
  if (c === "#") {
    state.out += advanceChar(state);
    while (state.i < state.text.length && ID_CONTINUE.test(state.text[state.i])) state.out += advanceChar(state);
    resetAfterValue(tok);
    return;
  }
  if (
    consumeMultiCharToken(state, tok) ||
    scanParenToken(state, tok, c) ||
    scanBracketToken(state, tok, c) ||
    scanAngleToken(state, tok, c)
  ) {
    return;
  }
  scanSemicolonOrPunctuation(state, tok, c);
}

function tryConsumeCommentOrLiteral(state: ScanState, tok: TokenContext): boolean {
  if (copyComment(state)) return true;
  if (consumeRegexLiteral(state, tok.expectRegex)) {
    resetAfterValue(tok);
    return true;
  }
  const c = state.text[state.i];
  if (c === '"' || c === "'" || c === "`") {
    blankDelimited(state, c);
    if (tok.typeDecl === "importPending") tok.typeDecl = "active";
    else if (tok.typeDecl === "pending") tok.typeDecl = "none";
    resetAfterValue(tok);
    return true;
  }
  return false;
}

function resolveBraceKind(tok: TokenContext, atDeclBody: boolean): BraceKind {
  if (atDeclBody && tok.declHeader) return tok.declHeader.kind;
  if (tok.atStatementStart || tok.pendingBlock) return "block";
  const isMethodBody =
    tok.declHeader === null &&
    !tok.expectRegex &&
    !tok.afterTypeOp &&
    tok.braceStack.length > 0 &&
    !DECL_VAR_KEYWORDS.has(tok.lastWord);
  return isMethodBody ? "block" : "expr";
}

function openBraceContext(tok: TokenContext): void {
  if (tok.typeDecl === "importPending") tok.typeDecl = "active";
  else if (tok.typeDecl === "pending") tok.typeDecl = "none";
  const atDeclBody = !tok.afterTypeOp && isAtDeclDepth(tok);
  const kind = resolveBraceKind(tok, atDeclBody);
  if (atDeclBody) tok.declHeader = null;
  tok.braceStack.push({ kind, savedAngleDepth: tok.angleStack.length });
  const isBodyStart = kind === "block" || atDeclBody;
  tok.expectRegex = true;
  tok.afterTypeOp = false;
  tok.afterDot = false;
  tok.atStatementStart = isBodyStart;
  tok.canStartDecl = isBodyStart;
  tok.pendingBlock = false;
  tok.canPrecedeForOf = false;
  tok.inTypeExpr = false;
  tok.lastWord = "";
}

function closeBraceContext(tok: TokenContext): void {
  const entry = tok.braceStack.pop();
  tok.angleStack.length = entry ? entry.savedAngleDepth : 0;
  const isBlock = entry?.kind === "block";
  if (tok.declHeader && tok.braceStack.length < tok.declHeader.braceDepth) tok.declHeader = null;
  tok.expectRegex = isBlock;
  tok.afterTypeOp = false;
  tok.atStatementStart = isBlock;
  tok.canStartDecl = isBlock;
  tok.pendingBlock = false;
  tok.canPrecedeForOf = !isBlock;
  tok.inTypeExpr = false;
  if (tok.braceStack.length < tok.typeDeclBraceDepth) {
    tok.typeDecl = "none";
    tok.typeDeclCanEnd = false;
  } else if (tok.typeDecl === "active") {
    tok.typeDeclCanEnd = true;
  }
  tok.afterDot = false;
  tok.lastWord = "";
}

function scanBraceToken(state: ScanState, tok: TokenContext, expression: boolean): "return" | "handled" | "none" {
  const c = state.text[state.i];
  if (c === "{") {
    state.out += advanceChar(state);
    openBraceContext(tok);
    return "handled";
  }
  if (c !== "}") return "none";
  state.out += advanceChar(state);
  if (expression && tok.braceStack.length === 0) return "return";
  closeBraceContext(tok);
  return "handled";
}

function scanSource(state: ScanState, expression = false): void {
  const tok = createTokenContext(expression);
  while (state.i < state.text.length) {
    if (tryConsumeCommentOrLiteral(state, tok)) continue;
    const brace = scanBraceToken(state, tok, expression);
    if (brace === "return") return;
    if (brace === "none") scanCodeToken(state, tok);
  }
  if (expression) {
    throw new Error("Cannot reconcile template interpolation with source; inspection is incomplete");
  }
}

function verifyReconciledLiterals(state: ScanState, expected: Map<string, number>): void {
  if (state.seen.size !== expected.size) {
    throw new Error("Cannot reconcile AST regex literals with source; inspection is incomplete");
  }
  for (const [raw, count] of expected) {
    if (state.seen.get(raw) !== count) {
      throw new Error("Cannot reconcile AST regex literals with source; inspection is incomplete");
    }
  }
  for (const [literal, count] of state.astLiterals) {
    if (count > 0 && state.guardedPattern.test(literal)) {
      throw new Error("Cannot reconcile blanked literal with AST; inspection is incomplete");
    }
  }
}

function blankStringLiterals(
  text: string,
  regexes: string[],
  astLiterals: Map<string, number>,
  guardedPattern: RegExp,
): string {
  const expected = new Map<string, number>();
  for (const regex of regexes) expected.set(regex, (expected.get(regex) ?? 0) + 1);
  const state: ScanState = { text, regexes, seen: new Map(), astLiterals, guardedPattern, out: "", i: 0 };
  if (state.text.startsWith("#!")) {
    while (state.i < state.text.length && !LINE_TERMINATOR.test(state.text[state.i])) {
      state.out += advanceChar(state);
    }
  }
  scanSource(state);
  verifyReconciledLiterals(state, expected);
  return state.out;
}

function collectPatternSpawnApis(
  pattern: EsTreeNode | undefined,
  fallbackLine: number,
): { api: string; line: number }[] {
  const inner = pattern?.type === "AssignmentPattern" ? (pattern.left as EsTreeNode | undefined) : pattern;
  if (inner?.type !== "ObjectPattern") return [];
  const results: { api: string; line: number }[] = [];
  for (const prop of (inner.properties as EsTreeNode[] | undefined) ?? []) {
    if (prop.type !== "Property") continue;
    for (const api of staticPropertyNames(prop)) {
      if (SPAWN_API_SET.has(api)) results.push({ api, line: prop.loc?.start.line ?? fallbackLine });
    }
  }
  return results;
}

function collectAstRegexes(ctx: RuleContext, tree: EsTreeProgram): string[] {
  const regexes: string[] = [];
  for (const literal of ctx.findAstNodes(tree, "Literal")) {
    const info = literal.regex as { pattern?: unknown; flags?: unknown } | undefined;
    if (typeof info?.pattern === "string" && typeof info.flags === "string") {
      regexes.push(`/${info.pattern}/${info.flags}`);
    }
  }
  return regexes.sort((left, right) => right.length - left.length);
}

function collectAstLiterals(ctx: RuleContext, tree: EsTreeProgram): Map<string, number> {
  const literals = new Map<string, number>();
  const add = (value: string) => literals.set(value, (literals.get(value) ?? 0) + 1);
  for (const node of ctx.findAstNodes(tree, "Literal")) {
    if (typeof node.value === "string") add(node.value);
  }
  for (const node of ctx.findAstNodes(tree, "TemplateElement")) {
    const val = node.value as { cooked?: unknown; raw?: unknown } | undefined;
    const text = typeof val?.cooked === "string" ? val.cooked : typeof val?.raw === "string" ? val.raw : undefined;
    if (text !== undefined) add(text);
  }
  return literals;
}

function reportSpawnCandidates(
  candidates: string[],
  line: number,
  reportOnce: (line: number, api: string) => void,
): void {
  for (const api of candidates) {
    if (SPAWN_API_SET.has(api)) reportOnce(line, api);
  }
}

function reportMemberAndReflectSpawns(
  ctx: RuleContext,
  tree: EsTreeProgram,
  reportOnce: (line: number, api: string) => void,
): void {
  for (const node of ctx.findAstNodes(tree, "MemberExpression")) {
    if (isDenoTarget(node.object as EsTreeNode | undefined)) {
      reportSpawnCandidates(staticPropertyNames(node), node.loc?.start.line ?? 1, reportOnce);
    }
  }
  for (const node of ctx.findAstNodes(tree, "CallExpression")) {
    const args = reflectGetArgs(node);
    if (args && isDenoTarget(args[0])) {
      reportSpawnCandidates(staticStringValues(args[1]), node.loc?.start.line ?? 1, reportOnce);
    }
  }
}

function forEachObjectPatternProperty(
  ctx: RuleContext,
  tree: EsTreeProgram,
  visit: (prop: EsTreeNode, line: number) => void,
): void {
  for (const pattern of ctx.findAstNodes(tree, "ObjectPattern")) {
    for (const prop of (pattern.properties as EsTreeNode[] | undefined) ?? []) {
      if (prop.type === "Property") visit(prop, prop.loc?.start.line ?? pattern.loc?.start.line ?? 1);
    }
  }
}

function reportNestedObjectPatternSpawns(
  ctx: RuleContext,
  tree: EsTreeProgram,
  reportOnce: (line: number, api: string) => void,
): void {
  forEachObjectPatternProperty(ctx, tree, (prop, line) => {
    if (!staticPropertyNames(prop).includes("Deno")) return;
    for (const hit of collectPatternSpawnApis(prop.value as EsTreeNode | undefined, line)) {
      reportOnce(hit.line, hit.api);
    }
  });
}

function reportDestructuredSpawns(
  ctx: RuleContext,
  tree: EsTreeProgram,
  reportOnce: (line: number, api: string) => void,
): void {
  for (const [nodeType, patternKey, targetKey] of [
    ["VariableDeclarator", "id", "init"],
    ["AssignmentExpression", "left", "right"],
    ["AssignmentPattern", "left", "right"],
  ] as const) {
    for (const node of ctx.findAstNodes(tree, nodeType)) {
      if (!isDenoTarget(node[targetKey] as EsTreeNode | undefined)) continue;
      for (const hit of collectPatternSpawnApis(
        node[patternKey] as EsTreeNode | undefined,
        node.loc?.start.line ?? 1,
      )) {
        reportOnce(hit.line, hit.api);
      }
    }
  }
  reportNestedObjectPatternSpawns(ctx, tree, reportOnce);
}

function addNodeIfPresent(set: Set<EsTreeNode>, node: unknown): void {
  if (node && typeof node === "object") set.add(node as EsTreeNode);
}

function addExcludedObjectAndMemberKeys(ctx: RuleContext, tree: EsTreeProgram, excluded: Set<EsTreeNode>): void {
  for (const obj of ctx.findAstNodes(tree, "ObjectExpression")) {
    for (const prop of (obj.properties as EsTreeNode[] | undefined) ?? []) {
      if (prop.type === "Property" && !prop.computed && !prop.shorthand) addNodeIfPresent(excluded, prop.key);
    }
  }
  for (const type of ["MethodDefinition", "PropertyDefinition"] as const) {
    for (const member of ctx.findAstNodes(tree, type)) {
      if (!member.computed) addNodeIfPresent(excluded, member.key);
    }
  }
}

function collectNonReferenceIdentifiers(ctx: RuleContext, tree: EsTreeProgram): Set<EsTreeNode> {
  const excluded = new Set<EsTreeNode>();
  addExcludedObjectAndMemberKeys(ctx, tree, excluded);
  for (const [type, key] of [
    ["LabeledStatement", "label"],
    ["BreakStatement", "label"],
    ["ContinueStatement", "label"],
    ["ImportSpecifier", "imported"],
    ["ExportSpecifier", "exported"],
  ] as const) {
    for (const node of ctx.findAstNodes(tree, type)) addNodeIfPresent(excluded, node[key]);
  }
  return excluded;
}

function reportForbiddenCandidates(
  candidates: string[],
  line: number,
  forbidden: ReadonlySet<string>,
  reportReference: (line: number, name: string) => void,
): void {
  for (const name of candidates) {
    if (forbidden.has(name)) reportReference(line, name);
  }
}

function reportRuntimePatternReferences(
  ctx: RuleContext,
  tree: EsTreeProgram,
  forbidden: ReadonlySet<string>,
  reportReference: (line: number, name: string) => void,
): void {
  forEachObjectPatternProperty(ctx, tree, (prop, line) => {
    reportForbiddenCandidates(staticPropertyNames(prop), line, forbidden, reportReference);
  });
}

function reportRuntimeReferences(
  ctx: RuleContext,
  tree: EsTreeProgram,
  forbidden: ReadonlySet<string>,
  reportReference: (line: number, name: string) => void,
): void {
  const excluded = collectNonReferenceIdentifiers(ctx, tree);
  for (const node of ctx.findAstNodes(tree, "Identifier")) {
    if (typeof node.name === "string" && forbidden.has(node.name) && !excluded.has(node)) {
      reportReference(node.loc?.start.line ?? 1, node.name);
    }
  }
  for (const node of ctx.findAstNodes(tree, "MemberExpression")) {
    reportForbiddenCandidates(staticPropertyNames(node), node.loc?.start.line ?? 1, forbidden, reportReference);
  }
  for (const node of ctx.findAstNodes(tree, "CallExpression")) {
    const args = reflectGetArgs(node);
    if (args) {
      reportForbiddenCandidates(staticStringValues(args[1]), node.loc?.start.line ?? 1, forbidden, reportReference);
    }
  }
  reportRuntimePatternReferences(ctx, tree, forbidden, reportReference);
}

function importedSpecifierName(imported: EsTreeNode | undefined): string | undefined {
  if (imported?.type === "Identifier") return String(imported.name);
  if (imported?.type === "Literal" && typeof imported.value === "string") return imported.value;
  return undefined;
}

function reportImportedSpecifierReferences(
  ctx: RuleContext,
  tree: EsTreeProgram,
  forbidden: ReadonlySet<string>,
  reportReference: (line: number, name: string) => void,
): void {
  for (const node of ctx.findAstNodes(tree, "ImportSpecifier")) {
    const name = importedSpecifierName(node.imported as EsTreeNode | undefined);
    if (name && forbidden.has(name)) reportReference(node.loc?.start.line ?? 1, name);
  }
}

function createReferenceReporter(
  ctx: RuleContext,
  file: string,
  reportedLines: ReadonlySet<number>,
): (line: number, name: string) => void {
  const reportedRefs = new Set<string>();
  return (line: number, name: string) => {
    if (reportedLines.has(line)) return;
    const key = `${line}:${name}`;
    if (reportedRefs.has(key)) return;
    reportedRefs.add(key);
    reportRuntimeReference(ctx, file, line, name);
  };
}

function blankedTemplateLines(ctx: RuleContext, tree: EsTreeProgram, text: string, guardedPattern: RegExp): string[] {
  return blankStringLiterals(text, collectAstRegexes(ctx, tree), collectAstLiterals(ctx, tree), guardedPattern).split(
    /\r\n?|[\n\u2028\u2029]/u,
  );
}

async function checkGeneratedHookTemplate(ctx: RuleContext, file: string): Promise<void> {
  const text = await ctx.readFile(file);
  const tree = await ctx.ast(file, "typescript");
  const reportedSpawns = new Set<string>();
  const reportedSpawnLines = new Set<number>();
  const reportOnce = (line: number, api: string) => {
    const key = `${line}:${api}`;
    if (reportedSpawns.has(key)) return;
    reportedSpawns.add(key);
    reportedSpawnLines.add(line);
    reportDenoSpawn(ctx, file, line, api);
  };
  const reportReferenceOnce = createReferenceReporter(ctx, file, reportedSpawnLines);
  const lines = blankedTemplateLines(ctx, tree, text, DENO_SPAWN);
  for (let idx = 0; idx < lines.length; idx++) {
    const api = matchedSpawnApi(lines[idx]);
    if (api) reportOnce(idx + 1, api);
  }
  reportMemberAndReflectSpawns(ctx, tree, reportOnce);
  reportDestructuredSpawns(ctx, tree, reportOnce);
  reportRuntimeReferences(ctx, tree, FORBIDDEN_RUNTIME_GLOBALS, reportReferenceOnce);
}

function hasChildProcessCandidate(candidates: string[]): boolean {
  return candidates.some((candidate) => CHILD_PROCESS_SPECIFIER.test(candidate));
}

function compositeCalleeTargets(target: EsTreeNode): EsTreeNode[] | undefined {
  if (target.type === "SequenceExpression") {
    const expressions = target.expressions as EsTreeNode[];
    return calleeTargets(expressions[expressions.length - 1]);
  }
  if (target.type === "ConditionalExpression") {
    return [
      ...calleeTargets(target.consequent as EsTreeNode | undefined),
      ...calleeTargets(target.alternate as EsTreeNode | undefined),
    ];
  }
  if (target.type === "LogicalExpression") {
    return [
      ...calleeTargets(target.left as EsTreeNode | undefined),
      ...calleeTargets(target.right as EsTreeNode | undefined),
    ];
  }
  if (target.type === "AssignmentExpression") return calleeTargets(target.right as EsTreeNode | undefined);
  if (target.type === "AwaitExpression") return calleeTargets(target.argument as EsTreeNode | undefined);
  return undefined;
}

function calleeTargets(node: EsTreeNode | undefined): EsTreeNode[] {
  const target = unwrapExpr(node);
  if (!target) return [];
  const composite = compositeCalleeTargets(target);
  if (composite) return composite;
  if (target.type === "MemberExpression" && staticPropertyNames(target).some((name) => CALL_CHAIN_METHODS.has(name))) {
    return calleeTargets(target.object as EsTreeNode | undefined);
  }
  if (target.type === "CallExpression") return calleeTargets(target.callee as EsTreeNode | undefined);
  return [target];
}

function isLoaderNamedCallee(callee: EsTreeNode): boolean {
  if (callee.type === "Identifier") return LOADER_CALLEE_NAMES.has(String(callee.name));
  return (
    callee.type === "MemberExpression" && staticPropertyNames(callee).some((name) => LOADER_CALLEE_NAMES.has(name))
  );
}

function isChildProcessCall(node: EsTreeNode): boolean {
  const reflectArgs = reflectGetArgs(node);
  if (reflectArgs) {
    const candidates = exhaustiveStaticStrings(reflectArgs[1]);
    return !candidates || hasChildProcessCandidate(candidates);
  }
  if (!calleeTargets(node.callee as EsTreeNode | undefined).some(isLoaderNamedCallee)) return false;
  for (const arg of (node.arguments as EsTreeNode[] | undefined) ?? []) staticStringValues(arg);
  return true;
}

function reportNonRelativeModuleDeclarations(
  ctx: RuleContext,
  tree: EsTreeProgram,
  reportOnce: (line: number) => void,
): void {
  for (const type of STATIC_MODULE_DECLARATIONS) {
    for (const node of ctx.findAstNodes(tree, type)) {
      if (node.source === null || node.source === undefined) continue;
      const candidates = exhaustiveStaticStrings(node.source as EsTreeNode);
      if (!candidates || candidates.some((spec) => !RELATIVE_MODULE_SPECIFIER.test(spec))) {
        reportOnce(node.loc?.start.line ?? 1);
      }
    }
  }
}

function reportAstChildProcessImports(ctx: RuleContext, tree: EsTreeProgram, reportOnce: (line: number) => void): void {
  reportNonRelativeModuleDeclarations(ctx, tree, reportOnce);
  for (const node of ctx.findAstNodes(tree, "ImportExpression")) {
    staticStringValues(node.source as EsTreeNode | undefined);
    reportOnce(node.loc?.start.line ?? 1);
  }
  for (const node of ctx.findAstNodes(tree, "MetaProperty")) {
    reportOnce(node.loc?.start.line ?? 1);
  }
  for (const node of ctx.findAstNodes(tree, "CallExpression")) {
    if (isChildProcessCall(node)) reportOnce(node.loc?.start.line ?? 1);
  }
}

async function checkGeneratedNpmLauncherTemplate(
  ctx: RuleContext,
  file: string,
  violation: { message: string; fix: string },
): Promise<void> {
  const text = await ctx.readFile(file);
  const tree = await ctx.ast(file, "typescript");
  const reportedLines = new Set<number>();
  const reportOnce = (line: number) => {
    if (reportedLines.has(line)) return;
    reportedLines.add(line);
    ctx.report.violation({ message: violation.message, file, line, fix: violation.fix });
  };
  const reportReferenceOnce = createReferenceReporter(ctx, file, reportedLines);
  const lines = blankedTemplateLines(ctx, tree, text, CHILD_PROCESS_LITERAL_GUARD);
  for (let idx = 0; idx < lines.length; idx++) {
    if (CHILD_PROCESS.test(lines[idx])) reportOnce(idx + 1);
  }
  reportAstChildProcessImports(ctx, tree, reportOnce);
  reportRuntimeReferences(ctx, tree, FORBIDDEN_NPM_LAUNCHER_REFERENCES, reportReferenceOnce);
  reportImportedSpecifierReferences(ctx, tree, FORBIDDEN_NPM_LAUNCHER_REFERENCES, reportReferenceOnce);
}

async function checkChildProcessBoundary(
  ctx: RuleContext,
  file: string,
  violation: { message: string; fix: string },
): Promise<void> {
  if (file === GENERATED_NPM_LAUNCHER_TEMPLATE) {
    await checkGeneratedNpmLauncherTemplate(ctx, file, violation);
    return;
  }
  for (const m of await ctx.grep(file, CHILD_PROCESS)) {
    ctx.report.violation({ message: violation.message, file: m.file, line: m.line, fix: violation.fix });
  }
}

async function checkDenoSpawns(ctx: RuleContext, file: string): Promise<void> {
  if (file === GENERATED_HOOK_TEMPLATE) {
    await checkGeneratedHookTemplate(ctx, file);
    return;
  }
  for (const m of await ctx.grep(file, DENO_SPAWN)) {
    const api = matchedSpawnApi(m.content);
    if (api) reportDenoSpawn(ctx, m.file, m.line, api);
  }
}

async function checkDenoSourceFile(ctx: RuleContext, file: string): Promise<void> {
  if (!isExecSeam(file)) await checkDenoSpawns(ctx, file);
  if (!PRODUCT_SOURCE.test(file)) {
    for (const m of await ctx.grep(file, SHELL_TRUE)) {
      ctx.report.violation({
        message: "shell: true is not allowed",
        file: m.file,
        line: m.line,
        fix: "Pass an argv array to Deno.Command; never spawn a shell interpreter",
      });
    }
  }
  for (const m of await ctx.grep(file, SHELL_EXECUTABLE)) {
    ctx.report.violation({
      message: "Deno shell-equivalent spawn is not allowed",
      file: m.file,
      line: m.line,
      fix: "Pass an argv array to Deno.Command; never spawn a shell interpreter",
    });
  }
}

async function checkBlanketPermissions(ctx: RuleContext, file: string, source: boolean): Promise<void> {
  if (!DENO_ROOT.test(file) && !PRODUCT_SOURCE.test(file) && !DENO_CONFIG.test(file)) return;
  if (!DENO_CONFIG.test(file) && !source && !/\.jsonc?$/u.test(file)) return;
  for (const m of await ctx.grep(file, BLANKET_PERMISSION)) {
    if (FLAG_DECLARATION.test(m.content)) continue;
    ctx.report.violation({
      message: "Deno blanket permission grant is not allowed",
      file: m.file,
      line: m.line,
      fix: "Use the reviewed explicit permission profile; ADR 0016 forbids -A and --allow-all",
    });
  }
}

function isExecSeam(file: string): boolean {
  return EXEC_SEAMS.includes(file);
}

export default {
  rules: {
    "child-process-only-in-exec": {
      description:
        "No product source outside src/exec.ts may import node:child_process (deno-exec-boundary also bans it inside src/exec.ts per ADR 0016)",
      async check(ctx) {
        for (const file of ctx.scopedFiles) {
          if (!PRODUCT_SOURCE.test(file)) continue;
          if (isExecSeam(file)) continue;
          await checkChildProcessBoundary(ctx, file, CHILD_PROCESS_OUTSIDE_EXEC_VIOLATION);
        }
      },
    },
    "no-shell-true": {
      description: "No process is spawned with shell: true",
      async check(ctx) {
        for (const file of ctx.scopedFiles) {
          if (!PRODUCT_SOURCE.test(file)) continue;
          for (const m of await ctx.grep(file, SHELL_TRUE)) {
            ctx.report.violation({
              message: "shell: true is not allowed",
              file: m.file,
              line: m.line,
              fix: "Pass an argv array and spawn with shell: false",
            });
          }
        }
      },
    },
    "deno-exec-boundary": {
      description: "Deno spawns go through the exec seam, without a shell or a blanket permission grant",
      async check(ctx) {
        for (const file of ctx.scopedFiles) {
          const source = SOURCE.test(file) && DENO_SOURCE.test(file);
          if (source) await checkDenoSourceFile(ctx, file);
          if (DENO_ROOT.test(file) || PRODUCT_SOURCE.test(file)) {
            await checkChildProcessBoundary(ctx, file, DENO_CHILD_PROCESS_VIOLATION);
          }
          await checkBlanketPermissions(ctx, file, source);
        }
      },
    },
  },
} satisfies RuleSet;
