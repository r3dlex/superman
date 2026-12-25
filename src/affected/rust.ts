import { posix } from "node:path";
import { typecheckArgvs } from "../config.ts";
import { withLeftOut } from "../toolEnv.ts";
import { expandChangedPaths, repositoryFiles, tagSuffix } from "./changedPaths.ts";
import { walkDependents } from "./dependents.ts";
import { runProviderTool } from "./providerTool.ts";
import {
  type FeatureNode,
  type FeaturePackage,
  featureTriggers,
  isProcMacro,
  lookups,
  type ResolvedGraph,
  specOf,
} from "./rustFeatures.ts";
import type {
  AffectedProvider,
  AffectedProviderInput,
  ProviderForceFullTrigger,
  ProviderOutput,
  ProviderTarget,
} from "./types.ts";

const CARGO_METADATA = "cargo metadata --format-version 1 --locked";
const MAX_CARGO_OUTPUT_BYTES = 16 * 1024 * 1024;

type Crate = {
  id: string;
  name: string;
  spec: string;
  dir: string;
  member: boolean;
  local: boolean;
  files: string[];
};

type CargoGraph = ResolvedGraph & {
  crates: Crate[];
  manifests: ReadonlySet<string>;
  dependents: Map<string, string[]>;
  triggers: ProviderForceFullTrigger[];
};

type CargoPackage = Omit<FeaturePackage, "targets"> & {
  source: string | null;
  manifest_path: string;
  edition?: string;
  targets: { kind: string[]; name: string; src_path: string; edition?: string }[];
};

type CargoMetadata = {
  workspace_root: string;
  workspace_members: string[];
  packages: CargoPackage[];
  resolve: { nodes: FeatureNode[] } | null;
};

const OPAQUE_LOCAL_TARGETS: readonly { kind: string; what: string }[] = [
  { kind: "custom-build", what: "has a build script, whose inputs cargo metadata does not show" },
  { kind: "proc-macro", what: "is a proc macro, whose expansion may read inputs cargo metadata does not show" },
];

function localTargetTriggers(
  pkg: CargoPackage,
  member: boolean,
  crates: readonly Crate[],
  workspaceRoot: string,
): ProviderForceFullTrigger[] {
  const role = member ? "workspace member" : "local package";
  return pkg.targets.flatMap((target) => {
    const file = posix.relative(workspaceRoot, target.src_path);
    const triggers = OPAQUE_LOCAL_TARGETS.filter((kind) => target.kind.includes(kind.kind)).map((kind) => ({
      file,
      reason: `${role} ${pkg.name} ${kind.what}`,
    }));
    const edition = target.edition ?? pkg.edition;
    if (Number(edition) < 2021) {
      triggers.push({
        file,
        reason: `crate ${pkg.name} builds its ${target.kind.join(", ")} target ${target.name} under Rust edition ${edition}, which this 2021+ scan does not lex`,
      });
    }
    if (ownerOf(file, crates)?.id !== pkg.id) {
      triggers.push({
        file,
        reason: `crate ${pkg.name} builds its ${target.kind.join(", ")} target ${target.name} from ${file}, outside its package directory`,
      });
    } else if (!file.endsWith(".rs")) {
      triggers.push({
        file,
        reason: `crate ${pkg.name} builds its ${target.kind.join(", ")} target ${target.name} from ${file}, which this scan does not read`,
      });
    }
    return triggers;
  });
}

const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";

const INPUT_FREE_PROC_MACROS: readonly string[] = ["serde_derive", "thiserror-impl"];

function dependencyMacroTriggers(pkg: CargoPackage): ProviderForceFullTrigger[] {
  if (!isProcMacro(pkg) || (INPUT_FREE_PROC_MACROS.includes(pkg.name) && pkg.source === CRATES_IO)) return [];
  return [
    {
      reason: `dependency ${specOf(pkg)} is a proc macro off the reviewed input-free list, so its expansion may read inputs cargo metadata does not show`,
    },
  ];
}

function pushDependent(dependents: Map<string, string[]>, target: string, from: string): void {
  const list = dependents.get(target) ?? [];
  list.push(from);
  dependents.set(target, list);
}

const longestManifestDirFirst = (left: Crate, right: Crate): number => right.dir.length - left.dir.length;

function isOutsideWorkspace(path: string): boolean {
  return path === ".." || path.startsWith("../");
}

function parseCargoGraph(stdout: string): CargoGraph {
  const metadata = JSON.parse(stdout) as CargoMetadata;
  if (!metadata.resolve) throw new Error("cargo metadata reported no resolve graph");
  const packages = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const isMember = (pkg: CargoPackage) => metadata.workspace_members.includes(pkg.id);
  const manifests = new Set(metadata.packages.map((pkg) => posix.relative(metadata.workspace_root, pkg.manifest_path)));
  const crates = metadata.packages
    .map((pkg) => {
      const dir = posix.relative(metadata.workspace_root, posix.dirname(pkg.manifest_path));
      return {
        id: pkg.id,
        name: pkg.name,
        spec: specOf(pkg),
        dir,
        member: isMember(pkg),
        local: pkg.source === null,
        files: [],
      };
    })
    .filter((crate) => !isOutsideWorkspace(crate.dir));
  const dependents = new Map<string, string[]>();
  for (const node of metadata.resolve.nodes) {
    for (const dep of node.deps) pushDependent(dependents, dep.pkg, node.id);
  }
  crates.sort(longestManifestDirFirst);
  return {
    crates,
    manifests,
    packages,
    nodes: new Map(metadata.resolve.nodes.map((node) => [node.id, node])),
    dependents,
    triggers: [
      ...metadata.packages
        .filter((pkg) => pkg.source === null)
        .flatMap((pkg) => localTargetTriggers(pkg, isMember(pkg), crates, metadata.workspace_root)),
      ...metadata.packages.filter((pkg) => pkg.source !== null).flatMap(dependencyMacroTriggers),
    ],
  };
}

function ownerOf(path: string, crates: readonly Crate[]): Crate | undefined {
  if (isOutsideWorkspace(path)) return undefined;
  return crates.find((crate) => crate.dir === "" || path === crate.dir || path.startsWith(`${crate.dir}/`));
}

const MAX_REASON_EXPR = 120;
const OPEN_DELIMITERS = new Set(["(", "[", "{"]);
const CLOSE_DELIMITERS = new Set([")", "]", "}"]);
const ATTRIBUTE_VALUE_DELIMITERS = new Set([",", ")", "]", "}"]);
const USE_CONTINUATION = new Set([":", "{", "}", ",", "*", "as"]);
const REPETITION_OPS = new Set(["*", "+", "?"]);
const DOC_HASH_BOUNDARY = new Set([",", ")", "}", "]", ";"]);
const ITEM_BOUNDARIES = new Set(["", ";", "{", "}", "]"]);
const RAW_PREFIXES = new Set(["r", "br", "cr"]);
const REP_SEP_EXCLUDE = new Set(["", '"', "'", "(", ")", "[", "]", "{", "}", "*", "+", "?"]);
const DOC_USE_BIT = { ready: 1, ident: 2 } as const;
const SIMPLE_ESCAPES: Record<string, string> = {
  n: "\n",
  r: "\r",
  t: "\t",
  "0": "\0",
  "\\": "\\",
  '"': '"',
  "'": "'",
};

type Scanned = {
  file: string;
  owner: Crate;
  crates: readonly Crate[];
  hasNestedPathScope: boolean;
};
type Cursor = { lastIndex: number };
type CodeToken = { text: string; start: number; end: number };
type DocSpan = { text: string; startToken: number; endToken: number; conditional: boolean };
type DocBlock = { text: string; spans: DocSpan[]; hasConditional: boolean };
type MergeFrame = { spans: DocSpan[]; prevEnd: number; containerEnd: number };
type RawDocLex = { tokens: CodeToken[]; tokenByStart: Map<number, number> };
type RawStringIndex = {
  quotePos: Int32Array;
  quoteHashes: Int32Array;
  quoteSuffixEnd: Int32Array;
  tree: Int32Array;
};
type CodeDelimiters = {
  bracket: ReadonlyMap<number, number>;
  paren: ReadonlyMap<number, number>;
  brace: ReadonlyMap<number, number>;
};
type CodeMetaState = {
  attrEnd: number;
  lastAttrOpen: number;
  macroEnd: number;
  macroCallEnd: number;
};
type MacroScan = {
  tokens: readonly CodeToken[];
  delims: CodeDelimiters;
  next: (index: number) => number;
};
type DocScan = RawDocLex & {
  source: string;
  skip: Int32Array;
  nextLineStart: Int32Array;
  nextQuoteEnd: Int32Array;
  blockCommentEnds: ReadonlyMap<number, number>;
  delims: CodeDelimiters;
  codeSkip: Int32Array;
  rawCloseHashes: Set<number>;
  enclosingClose?: Int32Array;
  rawStrings?: RawStringIndex;
  afterNonPunct?: Map<number, number>;
};
type DocMessages = { include: string; path: string; visualizer: string; meta: string; use: string };
type DocScanState = {
  file: string;
  reasons: Set<string>;
  messages: DocMessages;
  sawCfgAttr: boolean;
  sawDollar: boolean;
  sawBracketAttrHead: boolean;
  lastAttrOpen: number;
  macroBodyEnd: number;
  macroCallEnd: number;
  codeEnd: number;
  prevCodeTok: string;
};
type ConditionalDocState = {
  sawInclude: boolean;
  sawUse: boolean;
  sawHash: boolean;
  sawHashPath: boolean;
  sawHashVisualizer: boolean;
  sawDollar: boolean;
  sawTrailingHash: boolean;
  sawTrailingBracket: boolean;
  sawBracketHead: boolean;
};
type SpanSignals = {
  hasInclude: boolean;
  hasUse: boolean;
  hasHash: boolean;
  hasPath: boolean;
  hasDoc: boolean;
  hasCfgAttr: boolean;
  hasVisualizer: boolean;
  hasAttrHeadWord: boolean;
  hasHashPath: boolean;
  hasHashVisualizer: boolean;
  hasBang: boolean;
  hasDollar: boolean;
  hasEq: boolean;
  hasLParen: boolean;
  hasPathThenEq: boolean;
  hasVisualizerThenLParen: boolean;
  hasOtherAttrPair: boolean;
  hasTrailingHash: boolean;
  hasTrailingBracket: boolean;
  startsWithHashBoundary: boolean;
  hasBracketHead: boolean;
  hasBracketAttrHead: boolean;
  hasMacroRules: boolean;
};
type LexedSource = { tokens: CodeToken[]; docSpans: DocSpan[] };
type ScanContext = Scanned & { source: string; tokens: readonly CodeToken[] };
type AttrKind = "path" | "doc" | "cfg_attr" | "visualizer" | "meta";
type AttrFrame = {
  attrStart: number;
  close: number;
  active: boolean;
  inMacro: boolean;
  pathStart: number;
  pathKind: ReadKind;
  docStart: number;
  docDepth: number;
  conditional: boolean;
};
type DocValueBounds = {
  attrStart: number;
  close: number;
  conditional: boolean;
  valueStart: number;
  valueEnd: number;
};
type AttributeScan = { reasons: string[]; docSpans: DocSpan[]; docIncludeIndices: Set<number> };
type ReadKind = "data" | "code" | "path" | "doc" | "macro_data" | "macro_code";

function hasNestedCrate(owner: Crate, crates: readonly Crate[]): boolean {
  return crates.some((crate) => crate.id !== owner.id && (owner.dir === "" || crate.dir.startsWith(`${owner.dir}/`)));
}

function cratesReachingNested(graph: CargoGraph, cratesWithNested: ReadonlySet<string>): ReadonlySet<string> {
  const { node } = lookups(graph);
  const seen = new Set(cratesWithNested);
  for (const id of seen) {
    for (const dep of node(id).deps) seen.add(dep.pkg);
  }
  return seen;
}

function readOutsideReason(scanned: Scanned, arg: string): string {
  return `${scanned.file} reads ${arg}, which is not a literal path inside crate ${scanned.owner.name}`;
}

function readReasons(scanned: Scanned, arg: string, kind: ReadKind): string[] {
  const { file, owner, crates } = scanned;
  const literal = /^"([^"\\]*)"$/u.exec(arg)?.[1];
  const outside = [readOutsideReason(scanned, arg)];
  if (literal === undefined || posix.isAbsolute(literal)) return outside;
  const path = posix.join(posix.dirname(file), literal);
  if (ownerOf(path, crates) !== owner) return outside;
  if (kind === "doc") return [`${file} includes ${arg} as doc, which this scan does not read`];
  if ((kind === "code" || kind === "macro_code" || kind === "path") && !literal.endsWith(".rs")) {
    return [`${file} includes ${arg} as code, which this scan does not read`];
  }
  if (
    (kind === "path" || kind === "macro_data" || kind === "macro_code") &&
    (scanned.hasNestedPathScope || literal.split("/").includes(".."))
  ) {
    return [
      kind === "path"
        ? `${file} uses #[path = ${arg}] whose module-relative target this scan cannot resolve within crate ${owner.name}`
        : `${file} uses a macro-relative path ${arg} whose callsite target this scan cannot resolve within crate ${owner.name}`,
    ];
  }
  return [];
}

function unraw(text: string): string {
  return text.startsWith("r#") ? text.slice(2) : text;
}

function tokenText(tokens: readonly CodeToken[], index: number): string {
  return tokens[index]?.text ?? "";
}

function isLineDocComment(comment: string): boolean {
  return comment.startsWith("//!") || (comment.startsWith("///") && !comment.startsWith("////"));
}

function isBlockDocComment(comment: string): boolean {
  return comment.startsWith("/*!") || (comment.startsWith("/**") && !comment.startsWith("/***"));
}

function blockDocText(comment: string): string {
  const body = comment.endsWith("*/") ? comment.slice(3, -2) : comment.slice(3);
  return body.replace(/\n[ \t]*\*(?!\/)/gu, "\n");
}

function skipLiteralSuffix(source: string, cursor: Cursor): void {
  const suffix = /[\p{XID_Start}_]\p{XID_Continue}*/duy;
  suffix.lastIndex = cursor.lastIndex;
  const match = suffix.exec(source);
  if (match !== null) cursor.lastIndex = (match.indices as [[number, number]])[0][1];
}

function skipBlockComment(source: string, cursor: Cursor): void {
  const marker = /\/\*|\*\//gu;
  marker.lastIndex = cursor.lastIndex;
  let depth = 1;
  for (let match = marker.exec(source); match !== null; match = marker.exec(source)) {
    depth += match[0] === "/*" ? 1 : -1;
    if (depth === 0) {
      cursor.lastIndex = marker.lastIndex;
      return;
    }
  }
  cursor.lastIndex = source.length;
}

function skipQuotedString(source: string, cursor: Cursor): void {
  const token = /\\["\\]|"/gu;
  token.lastIndex = cursor.lastIndex;
  for (let match = token.exec(source); match !== null; match = token.exec(source)) {
    if (match[0] === '"') {
      cursor.lastIndex = token.lastIndex;
      skipLiteralSuffix(source, cursor);
      return;
    }
  }
  cursor.lastIndex = source.length;
}

function skipRawString(source: string, cursor: Cursor, opener: string): void {
  const hashes = opener.length - opener.indexOf("r") - 2;
  const quote = /"/gu;
  quote.lastIndex = cursor.lastIndex;
  for (let match = quote.exec(source); match !== null; match = quote.exec(source)) {
    let count = 0;
    while (count < hashes && source.charCodeAt(quote.lastIndex + count) === 35) count += 1;
    if (count === hashes) {
      cursor.lastIndex = quote.lastIndex + hashes;
      skipLiteralSuffix(source, cursor);
      return;
    }
  }
  cursor.lastIndex = source.length;
}

function skipCharOrLifetime(source: string, cursor: Cursor): void {
  const body =
    /(?:\\x[0-9a-fA-F]{2}|\\u\{[0-9a-fA-F_]+\}|\\.|[^'\\])'(?:[\p{XID_Start}_]\p{XID_Continue}*)?|(?:r#)?[\p{XID_Start}_]\p{XID_Continue}*/duy;
  body.lastIndex = cursor.lastIndex;
  const match = body.exec(source);
  if (match !== null) cursor.lastIndex = (match.indices as [[number, number]])[0][1];
}

function skipComment(source: string, cursor: Cursor, text: string, lexed: LexedSource): void {
  const start = cursor.lastIndex - text.length;
  const tokenIndex = lexed.tokens.length;
  if (text === "/*") {
    skipBlockComment(source, cursor);
    const comment = source.slice(start, cursor.lastIndex);
    if (isBlockDocComment(comment)) {
      lexed.docSpans.push({
        text: blockDocText(comment),
        startToken: tokenIndex,
        endToken: tokenIndex,
        conditional: false,
      });
    }
  } else if (isLineDocComment(text)) {
    lexed.docSpans.push({ text: text.slice(3), startToken: tokenIndex, endToken: tokenIndex, conditional: false });
  }
}

function consumeLiteral(source: string, cursor: Cursor, text: string): string {
  if (text === '"') {
    skipQuotedString(source, cursor);
    return '"';
  }
  if (text === "'") {
    skipCharOrLifetime(source, cursor);
    return "'";
  }
  if (text.endsWith('"')) {
    skipRawString(source, cursor, text);
    return '"';
  }
  return text;
}

function rustTokenScanner(): RegExp {
  return /\/\*|\/\/[^\n]*|"|'|r#[\p{XID_Start}_]\p{XID_Continue}*|[bc]?r#*"|\p{XID_Continue}+|[^\s\p{Pattern_White_Space}]/gu;
}

function lexRust(source: string): LexedSource {
  const lexed: LexedSource = { tokens: [], docSpans: [] };
  const token = rustTokenScanner();
  for (let match = token.exec(source); match !== null; match = token.exec(source)) {
    const text = match[0];
    if (text === "/*" || text.startsWith("//")) {
      skipComment(source, token, text, lexed);
    } else {
      lexed.tokens.push({ text: consumeLiteral(source, token, text), start: match.index, end: token.lastIndex });
    }
  }
  return lexed;
}

function decodeQuotedBody(inner: string): string {
  return inner.replace(
    /\\(?:\r?\n[ \t\r\n]*|x([0-9a-fA-F]{2})|u\{([0-9a-fA-F_]+)\}|([nrt0\\"']))/gu,
    (_match, hex?: string, unicode?: string, simple?: string) => {
      if (hex !== undefined) return String.fromCharCode(Number.parseInt(hex, 16));
      if (unicode !== undefined) {
        const code = Number.parseInt(unicode.replaceAll("_", ""), 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : "";
      }
      return simple === undefined ? "" : SIMPLE_ESCAPES[simple];
    },
  );
}

function decodeRustString(raw: string): string {
  const inner = raw.slice(raw.indexOf('"') + 1, raw.lastIndexOf('"'));
  return raw.startsWith('"') ? decodeQuotedBody(inner) : inner;
}

function isSingleStringToken(tokens: readonly CodeToken[], from: number, to: number): boolean {
  return to - from === 1 && tokens[from].text === '"';
}

function sliceTokensBounded(source: string, tokens: readonly CodeToken[], from: number, to: number): string {
  const start = tokens[from].start;
  const end = tokens[to - 1].end;
  return end - start > MAX_REASON_EXPR
    ? `${source.slice(start, start + MAX_REASON_EXPR)}...`
    : source.slice(start, end);
}

function readTokenReasons(ctx: ScanContext, from: number, to: number, kind: ReadKind): string[] {
  if (!isSingleStringToken(ctx.tokens, from, to)) {
    return [readOutsideReason(ctx, sliceTokensBounded(ctx.source, ctx.tokens, from, to))];
  }
  return readReasons(ctx, ctx.source.slice(ctx.tokens[from].start, ctx.tokens[from].end), kind);
}

function matchDelimiters(tokens: readonly CodeToken[], open: string, close: string): ReadonlyMap<number, number> {
  const closeOf = new Map<number | undefined, number>();
  const stack: number[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].text === open) stack.push(i);
    else if (tokens[i].text === close) closeOf.set(stack.pop(), i);
  }
  return closeOf as ReadonlyMap<number, number>;
}

function recordDocValue(ctx: ScanContext, bounds: DocValueBounds, result: AttributeScan): void {
  const { tokens } = ctx;
  const { attrStart, close, conditional, valueStart, valueEnd } = bounds;
  if (isSingleStringToken(tokens, valueStart, valueEnd)) {
    const tok = tokens[valueStart];
    result.docSpans.push({
      text: decodeRustString(ctx.source.slice(tok.start, tok.end)),
      startToken: attrStart,
      endToken: close + 1,
      conditional,
    });
  } else if (unraw(tokenText(tokens, valueStart)) === "include_str") {
    result.docIncludeIndices.add(valueStart);
  } else {
    result.reasons.push(
      `${ctx.file} computes doc from ${sliceTokensBounded(ctx.source, tokens, valueStart, valueEnd)}, which this scan does not read`,
    );
  }
}

function nextDelimiterDepth(depth: number, text: string): number {
  if (OPEN_DELIMITERS.has(text)) return depth + 1;
  return CLOSE_DELIMITERS.has(text) ? depth - 1 : depth;
}

function isAttrHeadName(text: string): boolean {
  const raw = unraw(text);
  return raw === "path" || raw === "doc" || raw === "cfg_attr" || raw === "debugger_visualizer";
}

function classifyAttr(name: string, next: string | undefined): AttrKind | undefined {
  if (name === "$") return "meta";
  const raw = unraw(name);
  if (isAttrHeadName(raw) && next === "$") return "meta";
  if (raw === "path" && next === "=") return "path";
  if (raw === "doc" && next === "=") return "doc";
  if (raw === "cfg_attr" && next === "(") return "cfg_attr";
  if (raw === "debugger_visualizer" && next === "(") return "visualizer";
  return undefined;
}

function attrValueKind(name: string, inMacro: boolean): ReadKind | undefined {
  if (name === "path") return "path";
  if (name === "natvis_file" || name === "gdb_script_file") return inMacro ? "macro_data" : "data";
  return undefined;
}

function afterBang(tokens: readonly CodeToken[], index: number): number {
  return tokenText(tokens, index + 1) === "!" ? index + 2 : index + 1;
}

function attrAt(tokens: readonly CodeToken[], hashIndex: number): AttrKind | undefined {
  if (tokens[hashIndex].text !== "#") return undefined;
  const open = afterBang(tokens, hashIndex);
  if (tokenText(tokens, open) !== "[") return undefined;
  return classifyAttr(tokenText(tokens, open + 1), tokenText(tokens, open + 2));
}

function finishAttrFrameValues(ctx: ScanContext, frame: AttrFrame, result: AttributeScan): void {
  if (frame.pathStart !== -1) {
    result.reasons.push(...readTokenReasons(ctx, frame.pathStart, frame.close, frame.pathKind));
  }
  if (frame.docStart !== -1) {
    recordDocValue(ctx, { ...frame, valueStart: frame.docStart, valueEnd: frame.close }, result);
  }
}

function stepActiveAttrToken(ctx: ScanContext, frame: AttrFrame, index: number, result: AttributeScan): void {
  const { tokens } = ctx;
  const text = tokens[index].text;
  if (frame.pathStart !== -1) {
    if (ATTRIBUTE_VALUE_DELIMITERS.has(text)) {
      result.reasons.push(...readTokenReasons(ctx, frame.pathStart, index, frame.pathKind));
      frame.pathStart = -1;
    }
  } else if (tokenText(tokens, index + 1) === "=") {
    const kind = attrValueKind(unraw(text), frame.inMacro);
    if (kind !== undefined) {
      frame.pathStart = index + 2;
      frame.pathKind = kind;
    }
  }
  if (frame.docStart === -1) {
    const kind = classifyAttr(text, tokenText(tokens, index + 1));
    if (kind === "doc") frame.docStart = index + 2;
    else if (kind === "cfg_attr") frame.conditional = true;
  } else if (frame.docDepth === 0 && ATTRIBUTE_VALUE_DELIMITERS.has(text)) {
    recordDocValue(ctx, { ...frame, valueStart: frame.docStart, valueEnd: index }, result);
    frame.docStart = -1;
  } else {
    frame.docDepth = nextDelimiterDepth(frame.docDepth, text);
  }
}

function makeAttrFrame(attrStart: number, close: number, active: boolean, inMacro: boolean): AttrFrame {
  return {
    attrStart,
    close,
    active,
    inMacro,
    pathStart: -1,
    pathKind: "path",
    docStart: -1,
    docDepth: 0,
    conditional: false,
  };
}

function unclosedAttrReason(file: string, kind: AttrKind): string {
  return `${file} has an unclosed ${kind === "doc" ? "doc" : "path"} attribute that this scan cannot read`;
}

function scanAttributes(ctx: ScanContext, delims: CodeDelimiters): AttributeScan {
  const result: AttributeScan = { reasons: [], docSpans: [], docIncludeIndices: new Set() };
  const { tokens } = ctx;
  const stack: AttrFrame[] = [];
  let macroEnd = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const top = stack[stack.length - 1];
    if (top !== undefined && i === top.close) {
      finishAttrFrameValues(ctx, stack.pop() as AttrFrame, result);
      continue;
    }
    macroEnd = Math.max(macroEnd, macroBodyEndAt(tokens, delims, i));
    const attr = attrAt(tokens, i);
    const close = attrClose(tokens, i, delims.bracket);
    if (attr !== undefined && close === undefined) {
      result.reasons.push(unclosedAttrReason(ctx.file, attr));
      break;
    }
    if (close !== undefined) {
      stack.push(makeAttrFrame(i, close, attr !== undefined, i < macroEnd));
      continue;
    }
    if (top?.active) stepActiveAttrToken(ctx, top, i, result);
  }
  return result;
}

function isRustIdent(text: string): boolean {
  return /^(?:r#)?[\p{XID_Start}_]/u.test(text);
}

function isDigitStart(text: string): boolean {
  return /^[0-9]/u.test(text);
}

function isRepSepPunct(text: string): boolean {
  return !REP_SEP_EXCLUDE.has(text) && !/\p{XID_Continue}/u.test(text);
}

function isAdjacent(tokens: readonly CodeToken[], index: number): boolean {
  return tokens[index].end === tokens[index + 1]?.start;
}

function isPrefixLiteral(tokens: readonly CodeToken[], cur: number): boolean {
  const text = tokens[cur].text;
  if ((text !== "b" && text !== "c") || !isAdjacent(tokens, cur)) return false;
  const next = tokens[cur + 1].text;
  return next === '"' || next === "'";
}

function skipNumericToken(tokens: readonly CodeToken[], start: number): number {
  const wordToken = /^\p{XID_Continue}+$/u;
  let last = start;
  if (isAdjacent(tokens, last) && tokens[last + 1].text === ".") {
    last += 1;
    if (isAdjacent(tokens, last) && wordToken.test(tokens[last + 1].text)) last += 1;
  }
  if (/[eE]$/u.test(tokens[last].text) && isAdjacent(tokens, last)) {
    const sign = tokens[last + 1].text;
    if ((sign === "+" || sign === "-") && isAdjacent(tokens, last + 1) && wordToken.test(tokens[last + 2].text)) {
      last += 2;
    }
  }
  return last;
}

function codeSepLast(tokens: readonly CodeToken[], cur: number): number {
  if (isPrefixLiteral(tokens, cur)) return cur + 1;
  if (isDigitStart(tokens[cur].text)) return skipNumericToken(tokens, cur);
  return cur;
}

function findRepetitionOp(
  tokens: readonly CodeToken[],
  close: number,
  nextOf: (index: number) => number,
  afterNonPunct: (index: number) => number,
): number {
  let cur = nextOf(close);
  const first = tokenText(tokens, cur);
  if (first === "") return tokens.length;
  if ((first === "*" || first === "+") && isAdjacent(tokens, cur) && tokenText(tokens, cur + 1) === "=") {
    return nextOf(cur + 1);
  }
  if (REPETITION_OPS.has(first)) return cur;
  if (!isRepSepPunct(first)) {
    const after = afterNonPunct(cur);
    return REPETITION_OPS.has(tokenText(tokens, after)) ? after : tokens.length;
  }
  for (let step = 0; step < 3; step += 1) {
    cur = nextOf(cur);
    if (REPETITION_OPS.has(tokenText(tokens, cur))) return cur;
    if (!isRepSepPunct(tokenText(tokens, cur))) return tokens.length;
  }
  return tokens.length;
}

function isAttrHead(tokens: readonly CodeToken[], openIdx: number): boolean {
  return classifyAttr(tokenText(tokens, openIdx + 1), tokenText(tokens, openIdx + 2)) !== undefined;
}

function isAttrTarget(tokens: readonly CodeToken[], index: number): boolean {
  return tokenText(tokens, afterBang(tokens, index)) === "$";
}

function repetitionOp(tokens: readonly CodeToken[], closeParenOf: ReadonlyMap<number, number>, open: number): number {
  const close = closeParenOf.get(open) ?? tokens.length;
  return findRepetitionOp(
    tokens,
    close,
    (index) => index + 1,
    (cur) => codeSepLast(tokens, cur) + 1,
  );
}

function isDollarMeta(
  tokens: readonly CodeToken[],
  closeParenOf: ReadonlyMap<number, number>,
  dollarIndex: number,
): boolean {
  const next = dollarIndex + 1;
  if (isRustIdent(tokenText(tokens, next))) return isAttrTarget(tokens, next);
  const op = repetitionOp(tokens, closeParenOf, next);
  return REPETITION_OPS.has(tokenText(tokens, op)) && isAttrTarget(tokens, op);
}

function codeMacroBodyEnd(tokens: readonly CodeToken[], delims: CodeDelimiters, openIdx: number): number {
  const open = tokenText(tokens, openIdx);
  if (open === "{") return delims.brace.get(openIdx) ?? tokens.length;
  if (open === "(") return delims.paren.get(openIdx) ?? tokens.length;
  return open === "[" ? (delims.bracket.get(openIdx) ?? tokens.length) : 0;
}

function macroBodyEndAt(tokens: readonly CodeToken[], delims: CodeDelimiters, i: number): number {
  if (unraw(tokens[i].text) !== "macro_rules" || tokenText(tokens, i + 1) !== "!") return 0;
  return isRustIdent(tokenText(tokens, i + 2)) ? codeMacroBodyEnd(tokens, delims, i + 3) : 0;
}

function attrEndOrMeta(tokens: readonly CodeToken[], closeOf: ReadonlyMap<number, number>, i: number): number {
  const target = afterBang(tokens, i);
  const next = tokenText(tokens, target);
  if (next === "[") return closeOf.get(target) ?? tokens.length;
  return next === "(" || next === "" ? -1 : -2;
}

function collectBoundMetavars(scan: MacroScan, from: number, to: number): Set<string> {
  const { tokens, next } = scan;
  const bound = new Set<string>();
  for (let i = from; i !== to; i = next(i + 1)) {
    if (tokens[i].text !== "$") continue;
    const identIdx = next(i + 1);
    const colonIdx = next(identIdx + 1);
    if (isRustIdent(tokenText(tokens, identIdx)) && tokenText(tokens, colonIdx) === ":") {
      bound.add(tokens[identIdx].text);
    }
  }
  return bound;
}

function hasUnboundTransDollar(scan: MacroScan, from: number, to: number, bound: ReadonlySet<string>): boolean {
  const { tokens, next } = scan;
  for (let i = from; i !== to; i = next(i + 1)) {
    if (tokens[i].text !== "$") continue;
    const name = tokenText(tokens, next(i + 1));
    if (name !== "(" && name !== "crate" && !bound.has(name)) return true;
  }
  return false;
}

function nextMacroArm(scan: MacroScan, pos: number, bodyEnd: number): number {
  const { tokens, delims, next } = scan;
  const matchEnd = codeMacroBodyEnd(tokens, delims, pos) || tokens.length;
  const eq = next(matchEnd + 1);
  if (tokenText(tokens, eq) !== "=" || !isAdjacent(tokens, eq) || tokenText(tokens, eq + 1) !== ">") {
    return Number.NaN;
  }
  const transOpen = next(eq + 2);
  const transEnd = codeMacroBodyEnd(tokens, delims, transOpen) || tokens.length;
  if (transEnd >= bodyEnd) return Number.NaN;
  const bound = collectBoundMetavars(scan, pos, matchEnd);
  if (hasUnboundTransDollar(scan, transOpen, transEnd, bound)) return Number.NaN;
  const after = next(transEnd + 1);
  return tokenText(tokens, after) === ";" ? next(after + 1) : after;
}

function hasUnboundMacroDollar(scan: MacroScan, bodyOpen: number): boolean {
  const bodyEnd = codeMacroBodyEnd(scan.tokens, scan.delims, bodyOpen);
  let pos = scan.next(bodyOpen + 1);
  while (pos < bodyEnd) pos = nextMacroArm(scan, pos, bodyEnd);
  return Number.isNaN(pos);
}

function stepCodeMacroRules(
  tokens: readonly CodeToken[],
  delims: CodeDelimiters,
  i: number,
  state: CodeMetaState,
): boolean {
  if (i < state.macroEnd || i < state.macroCallEnd || !ITEM_BOUNDARIES.has(tokenText(tokens, i - 1))) return true;
  const end = macroBodyEndAt(tokens, delims, i);
  if (end === 0 || hasUnboundMacroDollar({ tokens, delims, next: (idx) => idx }, i + 3)) return true;
  state.macroEnd = end;
  return false;
}

function isCodeDollarMeta(
  tokens: readonly CodeToken[],
  delims: CodeDelimiters,
  i: number,
  state: CodeMetaState,
): boolean {
  if (state.attrEnd !== -1 || i >= state.macroEnd) return true;
  const next = tokenText(tokens, i + 1);
  if (next !== "(" && !isRustIdent(next)) return true;
  return isDollarMeta(tokens, delims.paren, i);
}

function stepCodeMeta(tokens: readonly CodeToken[], delims: CodeDelimiters, i: number, state: CodeMetaState): boolean {
  if (i === state.attrEnd) {
    state.attrEnd = -1;
    return false;
  }
  const text = tokens[i].text;
  if (unraw(text) === "macro_rules") return stepCodeMacroRules(tokens, delims, i, state);
  if (text === "$") return isCodeDollarMeta(tokens, delims, i, state);
  if (text === "[") return i !== state.lastAttrOpen && isAttrHead(tokens, i);
  if (isRustIdent(text) && tokenText(tokens, i + 1) === "!") {
    state.macroCallEnd = Math.max(state.macroCallEnd, codeMacroBodyEnd(tokens, delims, i + 2));
    return false;
  }
  if (text !== "#") return false;
  const end = attrEndOrMeta(tokens, delims.bracket, i);
  if (end === -2) return true;
  state.attrEnd = Math.max(state.attrEnd, end);
  state.lastAttrOpen = afterBang(tokens, i);
  return false;
}

function hasMetaAttribute(tokens: readonly CodeToken[], delims: CodeDelimiters): boolean {
  const state: CodeMetaState = {
    attrEnd: -1,
    lastAttrOpen: -1,
    macroEnd: 0,
    macroCallEnd: 0,
  };
  for (let i = 0; i < tokens.length; i += 1) {
    if (stepCodeMeta(tokens, delims, i, state)) return true;
  }
  return false;
}

function includeCallEnd(tokens: readonly CodeToken[], from: number): number | undefined {
  for (let i = from; i < tokens.length; i += 1) {
    if (CLOSE_DELIMITERS.has(tokens[i].text)) return i;
  }
  return undefined;
}

function includeKind(isCode: boolean, asDoc: boolean, inMacro: boolean): ReadKind {
  if (asDoc) return "doc";
  if (inMacro) return isCode ? "macro_code" : "macro_data";
  return isCode ? "code" : "data";
}

function includeMacroReasons(
  ctx: ScanContext,
  delims: CodeDelimiters,
  docIncludeIndices: ReadonlySet<number>,
): string[] {
  const { tokens } = ctx;
  const reasons: string[] = [];
  let macroEnd = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    macroEnd = Math.max(macroEnd, macroBodyEndAt(tokens, delims, i));
    const name = unraw(tokens[i].text);
    const isCode = name === "include";
    if (!isCode && name !== "include_str" && name !== "include_bytes") continue;
    const next = tokenText(tokens, i + 1);
    const hasBang = next === "!";
    if (isCode && !hasBang && next !== "$") continue;
    const open = i + 2;
    if (!hasBang || !OPEN_DELIMITERS.has(tokenText(tokens, open))) {
      reasons.push(`${ctx.file} names ${name} outside an include call this scan can read`);
      continue;
    }
    const argStart = open + 1;
    const close = includeCallEnd(tokens, argStart);
    if (close === undefined) {
      reasons.push(`${ctx.file} names ${name} outside an include call this scan can read`);
      break;
    }
    reasons.push(
      ...readTokenReasons(ctx, argStart, close, includeKind(isCode, docIncludeIndices.has(i), i < macroEnd)),
    );
    i = close;
  }
  return reasons;
}

function attrClose(
  tokens: readonly CodeToken[],
  hashIndex: number,
  closeOf: ReadonlyMap<number, number>,
): number | undefined {
  return tokens[hashIndex].text === "#" ? closeOf.get(afterBang(tokens, hashIndex)) : undefined;
}

function stepAttributes(
  tokens: readonly CodeToken[],
  closeOf: ReadonlyMap<number, number>,
  from: number,
  target: number,
): number {
  let pos = Math.min(from, target);
  for (; pos < target; pos += 1) {
    const close = attrClose(tokens, pos, closeOf);
    if (close === undefined) return 0;
    pos = close;
  }
  return pos;
}

function makeDocBlock(spans: DocSpan[]): DocBlock {
  return {
    text: spans.map((span) => span.text).join("\n"),
    spans,
    hasConditional: spans.some((span) => span.conditional),
  };
}

function compareDocSpans(left: DocSpan, right: DocSpan): number {
  return left.startToken - right.startToken || left.endToken - right.endToken;
}

function stepMergeFrame(
  tokens: readonly CodeToken[],
  closeOf: ReadonlyMap<number, number>,
  stack: MergeFrame[],
  span: DocSpan,
): DocBlock | undefined {
  const top = stack[stack.length - 1];
  if (span.endToken < top.prevEnd) {
    stack.push({ spans: [span], prevEnd: span.endToken, containerEnd: top.prevEnd });
    return undefined;
  }
  const reached = stepAttributes(tokens, closeOf, top.prevEnd, span.startToken);
  if (reached < span.startToken) {
    const finished = makeDocBlock(top.spans);
    top.spans = [span];
    top.prevEnd = span.endToken;
    return finished;
  }
  if (reached > span.startToken) {
    top.prevEnd = reached;
    stack.push({ spans: [span], prevEnd: span.endToken, containerEnd: reached });
    return undefined;
  }
  top.spans.push(span);
  top.prevEnd = span.endToken;
  return undefined;
}

function flushMergeFrames(stack: MergeFrame[], blocks: DocBlock[], startToken: number): void {
  for (let depth = stack.length - 1; depth >= 1; depth -= 1) {
    if (startToken < stack[depth].containerEnd) break;
    blocks.push(makeDocBlock((stack.pop() as MergeFrame).spans));
  }
}

function mergeDocBlocks(
  tokens: readonly CodeToken[],
  closeOf: ReadonlyMap<number, number>,
  spans: readonly DocSpan[],
): DocBlock[] {
  if (spans.length === 0) return [];
  const ordered = [...spans].sort(compareDocSpans);
  const blocks: DocBlock[] = [];
  const stack: MergeFrame[] = [{ spans: [ordered[0]], prevEnd: ordered[0].endToken, containerEnd: 0 }];
  for (const span of ordered.slice(1)) {
    flushMergeFrames(stack, blocks, span.startToken);
    const finished = stepMergeFrame(tokens, closeOf, stack, span);
    if (finished !== undefined) blocks.push(finished);
  }
  for (const frame of stack) blocks.push(makeDocBlock(frame.spans));
  return blocks;
}

function cleanDocBlock(text: string): string {
  return text
    .replace(/^(?:[ \t]*(?:>|[-*+][ \t]|\d+[.)][ \t]))+/gmu, "")
    .replace(
      /^(?:(?![\r\n])[\s\p{Pattern_White_Space}])*(?:(#)#|#(?:(?![\r\n])[\s\p{Pattern_White_Space}]|(?=\r?$)))/gmu,
      (_match, hash?: string) => hash ?? "",
    );
}

function lexRawDoc(source: string): RawDocLex {
  const tokens: CodeToken[] = [];
  const tokenByStart = new Map<number, number>();
  const token = /r#[\p{XID_Start}_]\p{XID_Continue}*|\p{XID_Continue}+|[^\s\p{Pattern_White_Space}]/gu;
  for (let match = token.exec(source); match !== null; match = token.exec(source)) {
    tokenByStart.set(match.index, tokens.length);
    tokens.push({ text: match[0], start: match.index, end: token.lastIndex });
  }
  return { tokens, tokenByStart };
}

function matchBlockComments(source: string): ReadonlyMap<number, number> {
  const ends = new Map<number | undefined, number>();
  const stack: number[] = [];
  const marker = /\/\*|\*\//gu;
  for (let match = marker.exec(source); match !== null; match = marker.exec(source)) {
    if (match[0] === "/*") stack.push(match.index);
    else ends.set(stack.pop(), marker.lastIndex);
  }
  return ends as ReadonlyMap<number, number>;
}

function collectUnescapedQuotes(source: string): ReadonlySet<number> {
  const quotes = new Set<number>();
  const token = /\\["\\]|"/gu;
  for (let match = token.exec(source); match !== null; match = token.exec(source)) {
    if (match[0] === '"') quotes.add(match.index);
  }
  return quotes;
}

function buildDocTables(
  source: string,
  raw: RawDocLex,
  blockCommentEnds: ReadonlyMap<number, number>,
): { skip: Int32Array; nextLineStart: Int32Array; nextQuoteEnd: Int32Array } {
  const { tokens, tokenByStart } = raw;
  const n = tokens.length;
  const skip = new Int32Array(n + 1);
  const nextLineStart = new Int32Array(n);
  const nextQuoteEnd = new Int32Array(n);
  const unescapedQuotes = collectUnescapedQuotes(source);
  skip[n] = n;
  let nextLine = n;
  let nextLineOffset = source.length;
  let nextQuote = 0;
  const cursor = { lastIndex: 0 };
  for (let k = n - 1; k >= 0; k -= 1) {
    if (k + 1 < n && source.slice(tokens[k].end, tokens[k + 1].start).includes("\n")) {
      nextLine = k + 1;
      nextLineOffset = tokens[k + 1].start;
    }
    if (source.startsWith("//", tokens[k].start)) {
      skip[k] = skip[nextLine];
    } else {
      const blockEnd = blockCommentEnds.get(tokens[k].start);
      skip[k] = blockEnd === undefined ? k : skip[(tokenByStart.get(blockEnd - 1) as number) + 1];
    }
    nextLineStart[k] = nextLineOffset;
    nextQuoteEnd[k] = nextQuote;
    if (unescapedQuotes.has(tokens[k].start)) {
      cursor.lastIndex = tokens[k].end;
      skipLiteralSuffix(source, cursor);
      nextQuote = cursor.lastIndex;
    }
  }
  return { skip, nextLineStart, nextQuoteEnd };
}

function rawOpener(tokens: readonly CodeToken[], start: number): { quoteIdx: number; hashes: number } | undefined {
  if (!RAW_PREFIXES.has(tokens[start].text)) return undefined;
  let hashes = 0;
  for (; isAdjacent(tokens, start + hashes) && tokens[start + hashes + 1].text === "#"; hashes += 1) {}
  const idx = start + hashes;
  if (isAdjacent(tokens, idx) && tokens[idx + 1].text === '"') return { quoteIdx: idx + 1, hashes };
  return undefined;
}

function markRawAt(doc: DocScan, i: number): number {
  const { tokens, tokenByStart } = doc;
  const opener = rawOpener(tokens, i);
  if (opener === undefined) return 0;
  const index = ensureRawStrings(doc);
  const matchIdx = findFirstRawQuote(
    index,
    1,
    { lo: 0, hi: index.quotePos.length - 1 },
    { afterPos: tokens[opener.quoteIdx].end, hashes: opener.hashes },
  );
  if (matchIdx === -1) return opener.quoteIdx + 1;
  const closeIdx = tokenByStart.get(index.quotePos[matchIdx]) as number;
  for (let d = 1; d <= opener.hashes; d += 1) doc.rawCloseHashes.add(tokens[closeIdx + d].start);
  return closeIdx + opener.hashes + 1;
}

function docSkipEnd(doc: DocScan, i: number): number {
  if (doc.skip[i] > i) return doc.skip[i];
  const text = doc.tokens[i].text;
  if (text === '"') return tokenIndexAtOrAfter(doc, doc.nextQuoteEnd[i]);
  if (text === "'") return docAfterChar(doc, i);
  return markRawAt(doc, i);
}

function recordDocDelimiter(
  text: string,
  index: number,
  stacks: ReadonlyMap<string, number[]>,
  closeMaps: ReadonlyMap<string, [number[], Map<number | undefined, number>]>,
): void {
  const openStack = stacks.get(text);
  if (openStack !== undefined) {
    openStack.push(index);
    return;
  }
  const closeEntry = closeMaps.get(text);
  if (closeEntry !== undefined) closeEntry[1].set(closeEntry[0].pop(), index);
}

function buildDocDelimiters(doc: DocScan): CodeDelimiters {
  const { tokens, codeSkip } = doc;
  const paren = new Map<number | undefined, number>();
  const bracket = new Map<number | undefined, number>();
  const brace = new Map<number | undefined, number>();
  const stacks = new Map<string, number[]>([
    ["(", []],
    ["[", []],
    ["{", []],
  ]);
  const closeMaps = new Map<string, [number[], Map<number | undefined, number>]>([
    [")", [stacks.get("(") as number[], paren]],
    ["]", [stacks.get("[") as number[], bracket]],
    ["}", [stacks.get("{") as number[], brace]],
  ]);
  const chainStarts: number[] = [];
  let skipUntil = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const text = tokens[i].text;
    if (i < skipUntil) continue;
    const end = docSkipEnd(doc, i);
    skipUntil = end;
    if (end > i) chainStarts.push(i);
    else {
      codeSkip[i] = i;
      for (const start of chainStarts) codeSkip[start] = i;
      chainStarts.length = 0;
      recordDocDelimiter(text, i, stacks, closeMaps);
    }
  }
  return {
    bracket: bracket as ReadonlyMap<number, number>,
    paren: paren as ReadonlyMap<number, number>,
    brace: brace as ReadonlyMap<number, number>,
  };
}

function buildDocScan(source: string): DocScan {
  const raw = lexRawDoc(source);
  const blockCommentEnds = matchBlockComments(source);
  const empty = new Map<number, number>();
  const doc: DocScan = {
    ...raw,
    source,
    ...buildDocTables(source, raw, blockCommentEnds),
    blockCommentEnds,
    delims: { bracket: empty, paren: empty, brace: empty },
    codeSkip: new Int32Array(raw.tokens.length).fill(raw.tokens.length),
    rawCloseHashes: new Set(),
  };
  doc.delims = buildDocDelimiters(doc);
  return doc;
}

function nextDoc(doc: DocScan, from: number): number {
  return Math.max(from, doc.skip[Math.min(from, doc.tokens.length)]);
}

function nextDocIs(doc: DocScan, index: number, first: string, second: string): boolean {
  const next = tokenText(doc.tokens, nextDoc(doc, index + 1));
  return next === first || next === second;
}

function docAttrScanner(): RegExp {
  return /\/\*|\/\/|"|'|r#[\p{XID_Start}_]\p{XID_Continue}*|[bc]?r#*"|\p{XID_Continue}+|[^\s\p{Pattern_White_Space}]/gu;
}

function countHashesAt(source: string, index: number): number {
  const hashes = /#+/uy;
  hashes.lastIndex = index;
  return hashes.exec(source)?.[0].length ?? 0;
}

function buildRawTree(index: RawStringIndex, node: number, lo: number, hi: number): number {
  if (lo === hi) {
    const value = index.quoteHashes[lo];
    index.tree[node] = value;
    return value;
  }
  const mid = (lo + hi) >> 1;
  const value = Math.max(buildRawTree(index, node * 2, lo, mid), buildRawTree(index, node * 2 + 1, mid + 1, hi));
  index.tree[node] = value;
  return value;
}

function buildRawStringIndex(source: string): RawStringIndex {
  const positions: number[] = [];
  const hashes: number[] = [];
  const suffixEnds: number[] = [];
  const quote = /"/gu;
  const cursor = { lastIndex: 0 };
  for (let match = quote.exec(source); match !== null; match = quote.exec(source)) {
    const afterQuote = quote.lastIndex;
    const count = countHashesAt(source, afterQuote);
    cursor.lastIndex = afterQuote + count;
    skipLiteralSuffix(source, cursor);
    positions.push(match.index);
    hashes.push(count);
    suffixEnds.push(cursor.lastIndex);
  }
  const index: RawStringIndex = {
    quotePos: Int32Array.from(positions),
    quoteHashes: Int32Array.from(hashes),
    quoteSuffixEnd: Int32Array.from(suffixEnds),
    tree: new Int32Array(positions.length * 4),
  };
  buildRawTree(index, 1, 0, positions.length - 1);
  return index;
}

function findFirstRawQuote(
  index: RawStringIndex,
  node: number,
  range: { lo: number; hi: number },
  query: { afterPos: number; hashes: number },
): number {
  if (index.quotePos[range.hi] < query.afterPos || index.tree[node] < query.hashes) return -1;
  if (range.lo === range.hi) return range.lo;
  const mid = (range.lo + range.hi) >> 1;
  const left = findFirstRawQuote(index, node * 2, { lo: range.lo, hi: mid }, query);
  return left !== -1 ? left : findFirstRawQuote(index, node * 2 + 1, { lo: mid + 1, hi: range.hi }, query);
}

function ensureRawStrings(doc: DocScan): RawStringIndex {
  if (doc.rawStrings === undefined) doc.rawStrings = buildRawStringIndex(doc.source);
  return doc.rawStrings;
}

function findRawClose(doc: DocScan, afterPos: number, hashes: number): number {
  const index = ensureRawStrings(doc);
  const matchIdx = findFirstRawQuote(index, 1, { lo: 0, hi: index.quotePos.length - 1 }, { afterPos, hashes });
  if (matchIdx === -1) return doc.source.length;
  return index.quoteHashes[matchIdx] === hashes
    ? index.quoteSuffixEnd[matchIdx]
    : index.quotePos[matchIdx] + 1 + hashes;
}

function skipDocAttrToken(doc: DocScan, cursor: Cursor, text: string, start: number): void {
  if (text === "/*") {
    cursor.lastIndex = doc.blockCommentEnds.get(start) ?? doc.source.length;
  } else if (text === "//") {
    cursor.lastIndex = doc.nextLineStart[doc.tokenByStart.get(start) as number];
  } else if (text === '"') {
    const end = doc.nextQuoteEnd[doc.tokenByStart.get(start) as number];
    cursor.lastIndex = end === 0 ? doc.source.length : end;
  } else if (text === "'") {
    skipCharOrLifetime(doc.source, cursor);
  } else if (text.endsWith('"')) {
    const hashes = text.length - text.indexOf("r") - 2;
    cursor.lastIndex = findRawClose(doc, cursor.lastIndex, hashes);
  }
}

function finishAttrFrame(enclosingClose: Int32Array, frames: number[][], closeIdx: number): number {
  for (const pos of frames.pop() as number[]) enclosingClose[pos] = closeIdx;
  return closeIdx;
}

function resolveKnownClose(doc: DocScan, token: RegExp, frames: number[][]): number | undefined {
  const enclosingClose = doc.enclosingClose as Int32Array;
  const { tokens } = doc;
  let resolved = tokens.length;
  for (let frame = frames.pop(); frame !== undefined; frame = frames.pop()) {
    const known = enclosingClose[token.lastIndex];
    if (known === -1) {
      frames.push(frame);
      return undefined;
    }
    resolved = known;
    if (known === tokens.length) return known;
    for (const pos of frame) enclosingClose[pos] = known;
    token.lastIndex = tokens[known].end;
  }
  return resolved;
}

function advanceAttrPos(doc: DocScan, token: RegExp, frames: number[][]): number | undefined {
  const known = resolveKnownClose(doc, token, frames);
  if (known !== undefined) return known;
  const pos = token.lastIndex;
  (doc.enclosingClose as Int32Array)[pos] = doc.tokens.length;
  frames[frames.length - 1].push(pos);
  return undefined;
}

function findUseAttrClose(doc: DocScan, openIdx: number): number {
  if (doc.enclosingClose === undefined) doc.enclosingClose = new Int32Array(doc.source.length + 1).fill(-1);
  const { enclosingClose, tokens, tokenByStart } = doc;
  const frames: number[][] = [[]];
  const token = docAttrScanner();
  token.lastIndex = tokens[openIdx].end;
  const initial = advanceAttrPos(doc, token, frames);
  if (initial !== undefined) return initial;
  for (let match = token.exec(doc.source); match !== null; match = token.exec(doc.source)) {
    const text = match[0];
    if (text === "[") {
      frames.push([]);
    } else if (text === "]") {
      const closeIdx = finishAttrFrame(enclosingClose, frames, tokenByStart.get(match.index) as number);
      if (frames.length === 0) return closeIdx;
    } else {
      skipDocAttrToken(doc, token, text, match.index);
    }
    const resolved = advanceAttrPos(doc, token, frames);
    if (resolved !== undefined) return resolved;
  }
  return tokens.length;
}

function stepDocUseToken(text: string, mode: "ready" | "ident"): "hit" | "ready" | "ident" | "stop" {
  if (USE_CONTINUATION.has(text)) return "ready";
  if (mode !== "ready" || !isRustIdent(text)) return "stop";
  return unraw(text) === "include" ? "hit" : "ident";
}

function scanDocUseFrom(doc: DocScan, startIdx: number, visited: Uint8Array): boolean {
  let mode: "ready" | "ident" = "ready";
  for (let i = nextDoc(doc, startIdx + 1); i < doc.tokens.length; i = nextDoc(doc, i + 1)) {
    const bit = DOC_USE_BIT[mode];
    if ((visited[i] & bit) !== 0) return false;
    visited[i] |= bit;
    const text = doc.tokens[i].text;
    const after = nextDoc(doc, i + 1);
    if (text === "#" && tokenText(doc.tokens, after) === "[") {
      i = findUseAttrClose(doc, after);
      continue;
    }
    const next = stepDocUseToken(text, mode);
    if (next === "hit") return true;
    if (next === "stop") return false;
    mode = next;
  }
  return false;
}

function hasDocIncludeImport(doc: DocScan): boolean {
  const visited = new Uint8Array(doc.tokens.length);
  for (let i = 0; i < doc.tokens.length; i += 1) {
    if (doc.tokens[i].text === "use" && scanDocUseFrom(doc, i, visited)) return true;
  }
  return false;
}

function docAttrAfterBang(doc: DocScan, index: number): number {
  const next = nextDoc(doc, index + 1);
  return tokenText(doc.tokens, next) === "!" ? nextDoc(doc, next + 1) : next;
}

function docBracketAttrKind(doc: DocScan, openIdx: number): AttrKind | undefined {
  const headIdx = nextDoc(doc, openIdx + 1);
  return classifyAttr(tokenText(doc.tokens, headIdx), tokenText(doc.tokens, nextDoc(doc, headIdx + 1)));
}

function findTokenEndAfter(tokens: readonly CodeToken[], offset: number, lo: number, hi: number): number {
  if (lo === hi) return lo;
  const mid = (lo + hi) >> 1;
  return tokens[mid].end <= offset
    ? findTokenEndAfter(tokens, offset, mid + 1, hi)
    : findTokenEndAfter(tokens, offset, lo, mid);
}

function tokenIndexAtOrAfter(doc: DocScan, offset: number): number {
  return nextDoc(doc, findTokenEndAfter(doc.tokens, offset, 0, doc.tokens.length));
}

function docAfterChar(doc: DocScan, quoteIdx: number): number {
  const cursor = { lastIndex: doc.tokens[quoteIdx].end };
  skipCharOrLifetime(doc.source, cursor);
  return tokenIndexAtOrAfter(doc, cursor.lastIndex);
}

function docAfterQuote(doc: DocScan, quoteIdx: number): number {
  const end = doc.nextQuoteEnd[quoteIdx];
  return end === 0 ? doc.tokens.length : tokenIndexAtOrAfter(doc, end);
}

function computeDocAfterNonPunctSep(doc: DocScan, cur: number): number {
  const { tokens } = doc;
  const text = tokens[cur].text;
  if (text === '"') return docAfterQuote(doc, cur);
  if (text === "'") return docAfterChar(doc, cur);
  if (isPrefixLiteral(tokens, cur)) {
    return tokens[cur + 1].text === '"' ? docAfterQuote(doc, cur + 1) : docAfterChar(doc, cur + 1);
  }
  const raw = rawOpener(tokens, cur);
  if (raw !== undefined) {
    return tokenIndexAtOrAfter(doc, findRawClose(doc, tokens[raw.quoteIdx].end, raw.hashes));
  }
  const last = isDigitStart(text) ? skipNumericToken(tokens, cur) : cur;
  return nextDoc(doc, last + 1);
}

function docAfterNonPunctSep(doc: DocScan, cur: number): number {
  doc.afterNonPunct ??= new Map();
  const cached = doc.afterNonPunct.get(cur);
  if (cached !== undefined) return cached;
  const result = computeDocAfterNonPunctSep(doc, cur);
  doc.afterNonPunct.set(cur, result);
  return result;
}

function docRepetitionOp(doc: DocScan, open: number): number {
  const close = doc.delims.paren.get(open) ?? doc.tokens.length;
  return findRepetitionOp(
    doc.tokens,
    close,
    (index) => nextDoc(doc, index + 1),
    (cur) => docAfterNonPunctSep(doc, cur),
  );
}

function isDocDollarMeta(doc: DocScan, dollarIdx: number): boolean {
  const next = nextDoc(doc, dollarIdx + 1);
  if (isRustIdent(tokenText(doc.tokens, next))) {
    return tokenText(doc.tokens, docAttrAfterBang(doc, next)) === "$";
  }
  const op = docRepetitionOp(doc, next);
  return REPETITION_OPS.has(tokenText(doc.tokens, op)) && tokenText(doc.tokens, docAttrAfterBang(doc, op)) === "$";
}

function recordDocMacroRules(doc: DocScan, index: number, state: DocScanState): void {
  if (index < state.macroBodyEnd || index < state.macroCallEnd || !ITEM_BOUNDARIES.has(state.prevCodeTok)) {
    state.reasons.add(state.messages.meta);
    return;
  }
  const bang = nextDoc(doc, index + 1);
  const name = nextDoc(doc, bang + 1);
  const openIdx = nextDoc(doc, name + 1);
  const end = codeMacroBodyEnd(doc.tokens, doc.delims, openIdx);
  if (tokenText(doc.tokens, bang) !== "!" || !isRustIdent(tokenText(doc.tokens, name)) || end === 0) {
    state.reasons.add(state.messages.meta);
    return;
  }
  const scan: MacroScan = { tokens: doc.tokens, delims: doc.delims, next: (idx) => doc.codeSkip[idx] ?? idx };
  if (hasUnboundMacroDollar(scan, openIdx)) state.reasons.add(state.messages.meta);
  state.macroBodyEnd = end;
}

function recordDocHashAttr(doc: DocScan, hashIdx: number, state: DocScanState): void {
  const openIdx = docAttrAfterBang(doc, hashIdx);
  const next = tokenText(doc.tokens, openIdx);
  const standaloneHash = DOC_HASH_BOUNDARY.has(next) && !doc.rawCloseHashes.has(doc.tokens[hashIdx].start);
  if (next === "$" || standaloneHash) {
    state.reasons.add(state.messages.meta);
    return;
  }
  if (next !== "[") return;
  state.lastAttrOpen = openIdx;
  const kind = docBracketAttrKind(doc, openIdx);
  if (kind === "path") state.reasons.add(state.messages.path);
  else if (kind === "visualizer") state.reasons.add(state.messages.visualizer);
  else if (kind === "cfg_attr") state.sawCfgAttr = true;
}

function recordDocBracket(doc: DocScan, index: number, state: DocScanState): void {
  if (docBracketAttrKind(doc, index) === undefined) return;
  state.sawBracketAttrHead = true;
  if (index !== state.lastAttrOpen) state.reasons.add(state.messages.meta);
}

function scanDocToken(doc: DocScan, i: number, state: DocScanState): void {
  const tok = doc.tokens[i].text;
  const name = unraw(tok);
  if (name === "include_str" || name === "include_bytes" || (name === "include" && nextDocIs(doc, i, "!", "$"))) {
    state.reasons.add(`${state.file} names ${name} outside an include call this scan can read`);
  } else if (name === "macro_rules") {
    recordDocMacroRules(doc, i, state);
  } else if (tok === "#") {
    recordDocHashAttr(doc, i, state);
  } else if (tok === "[") {
    recordDocBracket(doc, i, state);
  } else if (tok === "$") {
    state.sawDollar = true;
    if (DOC_HASH_BOUNDARY.has(tokenText(doc.tokens, nextDoc(doc, i + 1))) || isDocDollarMeta(doc, i)) {
      state.reasons.add(state.messages.meta);
    }
  } else if (state.sawCfgAttr && name === "path" && nextDocIs(doc, i, "=", "$")) {
    state.reasons.add(state.messages.path);
  } else if (state.sawCfgAttr && name === "debugger_visualizer" && nextDocIs(doc, i, "(", "$")) {
    state.reasons.add(state.messages.visualizer);
  }
}

function advanceDocContext(doc: DocScan, i: number, state: DocScanState): void {
  if (i < state.codeEnd) return;
  const tok = doc.tokens[i].text;
  state.codeEnd = doc.skip[i];
  if (doc.skip[i] > i) return;
  state.prevCodeTok = tok;
  state.codeEnd = doc.codeSkip[i];
  if (isRustIdent(tok)) {
    const bangIdx = nextDoc(doc, i + 1);
    if (tokenText(doc.tokens, bangIdx) === "!") {
      const end = codeMacroBodyEnd(doc.tokens, doc.delims, nextDoc(doc, bangIdx + 1));
      state.macroCallEnd = Math.max(state.macroCallEnd, end);
    }
  }
}

function docMessages(file: string): DocMessages {
  return {
    include: `${file} names include outside an include call this scan can read`,
    path: `${file} names a path attribute in documentation that this scan does not read`,
    visualizer: `${file} names a debugger_visualizer attribute in documentation that this scan does not read`,
    meta: `${file} builds an attribute from a macro metavariable that this scan cannot read`,
    use: `${file} imports include with a use declaration, which can rename it beyond this textual scan`,
  };
}

function docScanReasons(file: string, doc: DocScan, reasons: Set<string>): void {
  const state: DocScanState = {
    file,
    reasons,
    sawCfgAttr: false,
    sawDollar: false,
    sawBracketAttrHead: false,
    lastAttrOpen: -1,
    macroBodyEnd: 0,
    macroCallEnd: 0,
    codeEnd: 0,
    prevCodeTok: "",
    messages: docMessages(file),
  };
  for (let i = 0; i < doc.tokens.length; i += 1) {
    scanDocToken(doc, i, state);
    advanceDocContext(doc, i, state);
  }
  if (state.sawDollar && state.sawBracketAttrHead) reasons.add(state.messages.meta);
  if (hasDocIncludeImport(doc)) reasons.add(state.messages.use);
}

function stepConditionalWord(signals: SpanSignals, name: string): void {
  if (isAttrHeadName(name)) signals.hasAttrHeadWord = true;
  if (name === "include") signals.hasInclude = true;
  else if (name === "macro_rules") signals.hasMacroRules = true;
  else if (name === "path") {
    signals.hasPath = true;
    signals.hasHashPath = signals.hasHash;
  } else if (name === "doc") signals.hasDoc = true;
  else if (name === "cfg_attr") signals.hasCfgAttr = true;
  else if (name === "debugger_visualizer") {
    signals.hasVisualizer = true;
    signals.hasHashVisualizer = signals.hasHash;
  }
}

function stepConditionalToken(signals: SpanSignals, tok: string): void {
  stepConditionalWord(signals, unraw(tok));
  if (tok === "use") signals.hasUse = true;
  else if (tok === "#") signals.hasHash = true;
  else if (tok === "!") signals.hasBang = true;
  else if (tok === "$") signals.hasDollar = true;
  else if (tok === "=") {
    signals.hasEq = true;
    signals.hasPathThenEq = signals.hasPath;
    signals.hasOtherAttrPair ||= signals.hasDoc;
  } else if (tok === "(") {
    signals.hasLParen = true;
    signals.hasVisualizerThenLParen = signals.hasVisualizer;
    signals.hasOtherAttrPair ||= signals.hasCfgAttr || signals.hasVisualizer;
  }
}

function docStartsWithHashBoundary(doc: DocScan): boolean {
  const first = nextDoc(doc, 0);
  const boundary = tokenText(doc.tokens, first) === "!" ? nextDoc(doc, first + 1) : first;
  return DOC_HASH_BOUNDARY.has(tokenText(doc.tokens, boundary));
}

function recordConditionalBracket(doc: DocScan, i: number, signals: SpanSignals): void {
  if (docBracketAttrKind(doc, i) !== undefined) signals.hasBracketAttrHead = true;
  const nextIdx = nextDoc(doc, i + 1);
  if (nextIdx === doc.tokens.length) signals.hasTrailingBracket = true;
  else if (isAttrHeadName(tokenText(doc.tokens, nextIdx))) signals.hasBracketHead = true;
}

function stepConditionalDocAt(doc: DocScan, i: number, signals: SpanSignals, lastAttrOpen: number): number {
  const text = doc.tokens[i].text;
  stepConditionalToken(signals, text);
  if (text === "#") {
    const openIdx = docAttrAfterBang(doc, i);
    if (tokenText(doc.tokens, openIdx) === "[") return openIdx;
    if (!doc.rawCloseHashes.has(doc.tokens[i].start) && openIdx === doc.tokens.length) {
      signals.hasTrailingHash = true;
    }
  } else if (text === "[" && i !== lastAttrOpen) {
    recordConditionalBracket(doc, i, signals);
  }
  return lastAttrOpen;
}

function scanConditionalSpan(doc: DocScan): SpanSignals {
  const signals: SpanSignals = {
    hasInclude: false,
    hasUse: false,
    hasHash: false,
    hasPath: false,
    hasDoc: false,
    hasCfgAttr: false,
    hasVisualizer: false,
    hasAttrHeadWord: false,
    hasHashPath: false,
    hasHashVisualizer: false,
    hasBang: false,
    hasDollar: false,
    hasEq: false,
    hasLParen: false,
    hasPathThenEq: false,
    hasVisualizerThenLParen: false,
    hasOtherAttrPair: false,
    hasTrailingHash: false,
    hasTrailingBracket: false,
    startsWithHashBoundary: docStartsWithHashBoundary(doc),
    hasBracketHead: false,
    hasBracketAttrHead: false,
    hasMacroRules: false,
  };
  let lastAttrOpen = -1;
  for (let i = 0; i < doc.tokens.length; i += 1) {
    lastAttrOpen = stepConditionalDocAt(doc, i, signals, lastAttrOpen);
  }
  return signals;
}

function hasConditionalMetaMatch(state: ConditionalDocState, signals: SpanSignals, hasMultiSpan: boolean): boolean {
  const hasAttrOp = signals.hasEq || signals.hasLParen;
  const hasPair = signals.hasPathThenEq || signals.hasOtherAttrPair;
  if (hasMultiSpan && signals.hasMacroRules) return true;
  if (state.sawHash && signals.hasDollar) return true;
  if (state.sawTrailingHash && signals.startsWithHashBoundary) return true;
  if (signals.hasBracketAttrHead || (state.sawBracketHead && hasAttrOp)) return true;
  return state.sawTrailingBracket && (hasPair || (state.sawDollar && signals.hasDollar));
}

function recordConditionalMatches(
  messages: DocMessages,
  state: ConditionalDocState,
  signals: SpanSignals,
  reasons: Set<string>,
): void {
  if (state.sawInclude && (signals.hasBang || signals.hasDollar)) {
    reasons.add(messages.include);
  }
  if (state.sawUse && signals.hasInclude) reasons.add(messages.use);
  if ((state.sawHashPath && signals.hasEq) || (state.sawHash && signals.hasPathThenEq)) reasons.add(messages.path);
  if ((state.sawHashVisualizer && signals.hasLParen) || (state.sawHash && signals.hasVisualizerThenLParen)) {
    reasons.add(messages.visualizer);
  }
}

function advanceConditionalState(state: ConditionalDocState, signals: SpanSignals): void {
  state.sawInclude ||= signals.hasInclude;
  state.sawUse ||= signals.hasUse;
  state.sawHashPath ||= signals.hasHashPath || (state.sawHash && signals.hasPath);
  state.sawHashVisualizer ||= signals.hasHashVisualizer || (state.sawHash && signals.hasVisualizer);
  state.sawHash ||= signals.hasHash;
  state.sawDollar ||= signals.hasDollar;
  state.sawTrailingHash ||= signals.hasTrailingHash;
  state.sawBracketHead ||= signals.hasBracketHead || (state.sawTrailingBracket && signals.hasAttrHeadWord);
  state.sawTrailingBracket ||= signals.hasTrailingBracket;
}

function conditionalDocReasons(file: string, spans: readonly DocSpan[], reasons: Set<string>): void {
  const messages = docMessages(file);
  const hasMultiSpan = spans.length >= 2;
  const state: ConditionalDocState = {
    sawInclude: false,
    sawUse: false,
    sawHash: false,
    sawHashPath: false,
    sawHashVisualizer: false,
    sawDollar: false,
    sawTrailingHash: false,
    sawTrailingBracket: false,
    sawBracketHead: false,
  };
  for (const span of spans) {
    const signals = scanConditionalSpan(buildDocScan(cleanDocBlock(span.text)));
    recordConditionalMatches(messages, state, signals, reasons);
    if (hasConditionalMetaMatch(state, signals, hasMultiSpan)) reasons.add(messages.meta);
    advanceConditionalState(state, signals);
  }
}

function docBlockReasons(file: string, docBlocks: readonly DocBlock[]): string[] {
  const reasons: string[] = [];
  for (const block of docBlocks) {
    const blockReasons = new Set<string>();
    docScanReasons(file, buildDocScan(cleanDocBlock(block.text)), blockReasons);
    if (block.hasConditional) {
      conditionalDocReasons(file, block.spans, blockReasons);
    }
    reasons.push(...blockReasons);
  }
  return reasons;
}

function hasIncludeImport(tokens: readonly CodeToken[]): boolean {
  let inUse = false;
  let bracketDepth = 0;
  for (const tok of tokens) {
    if (tok.text === "[") bracketDepth += 1;
    else if (tok.text === "]") bracketDepth -= 1;
    else if (tok.text === ";" && bracketDepth === 0) inUse = false;
    else if (tok.text === "use") inUse = true;
    else if (unraw(tok.text) === "include" && inUse) return true;
  }
  return false;
}

function hiddenInputs(scanned: Scanned, source: string, lexed: LexedSource): string[] {
  const { tokens, docSpans } = lexed;
  const ctx: ScanContext = { ...scanned, source, tokens };
  const closeOf = matchDelimiters(tokens, "[", "]");
  const delims: CodeDelimiters = {
    bracket: closeOf,
    paren: matchDelimiters(tokens, "(", ")"),
    brace: matchDelimiters(tokens, "{", "}"),
  };
  const attrs = scanAttributes(ctx, delims);
  const docBlocks = mergeDocBlocks(tokens, closeOf, [...attrs.docSpans, ...docSpans]);
  const reasons = [
    ...includeMacroReasons(ctx, delims, attrs.docIncludeIndices),
    ...docBlockReasons(scanned.file, docBlocks),
    ...attrs.reasons,
  ];
  if (hasMetaAttribute(tokens, delims)) {
    reasons.push(`${scanned.file} builds an attribute from a macro metavariable that this scan cannot read`);
  }
  if (hasIncludeImport(tokens)) {
    reasons.push(
      `${scanned.file} imports include with a use declaration, which can rename it beyond this textual scan`,
    );
  }
  return reasons;
}

const INDEX_REVISION = "";

async function hiddenInputTriggers(
  input: AffectedProviderInput,
  graph: CargoGraph,
): Promise<ProviderForceFullTrigger[]> {
  const revision = input.repo.staged ? INDEX_REVISION : input.head;
  const files: { file: string; owner: Crate; source: string; lexed: LexedSource }[] = [];
  const macroExportCrates = new Set<string>();
  for (const file of input.repo.candidateFiles.filter((path) => path.endsWith(".rs"))) {
    const owner = ownerOf(file, graph.crates);
    if (!owner?.local) continue;
    const source = await input.repo.readBlob(revision, file);
    if (source === undefined) throw new Error(`cannot read ${file} to scan its inputs`);
    const lexed = lexRust(source);
    if (lexed.tokens.some((tok) => unraw(tok.text) === "macro_export")) macroExportCrates.add(owner.id);
    files.push({ file, owner, source, lexed });
  }
  const cratesWithNested = new Set(
    graph.crates.filter((crate) => hasNestedCrate(crate, graph.crates)).map((crate) => crate.id),
  );
  const reachesNested = cratesReachingNested(graph, cratesWithNested);
  const triggers: ProviderForceFullTrigger[] = [];
  for (const entry of files) {
    const scanned: Scanned = {
      file: entry.file,
      owner: entry.owner,
      crates: graph.crates,
      hasNestedPathScope:
        cratesWithNested.has(entry.owner.id) ||
        (macroExportCrates.has(entry.owner.id) && reachesNested.has(entry.owner.id)),
    };
    for (const reason of hiddenInputs(scanned, entry.source, entry.lexed)) {
      triggers.push({ file: entry.file, reason });
    }
  }
  return triggers;
}

const ALL_TARGETS = "--all-targets";

const CARRIED_VERBATIM_FLAGS: readonly string[] = ["--release", "--locked", "--frozen", "--offline", ALL_TARGETS];
const CARRIED_VERBATIM_FLAG_PREFIXES: readonly string[] = ["--target=", "--profile="];

const WORKSPACE_SELECTION_FLAGS: readonly string[] = ["--workspace", "--all"];

type GateRule = { name: string; subcommand: string; requiresAllTargets: boolean };
const TEST_GATE: GateRule = { name: "test", subcommand: "test", requiresAllTargets: false };
const CHECK_GATE: GateRule = { name: "typecheck", subcommand: "check", requiresAllTargets: true };

function gateFlags(rule: GateRule, gate: readonly string[]): { flags: string[]; problems: string[] } {
  const cannot = (what: string) => [
    `the configured full ${rule.name} command ${what}, which a per-crate cargo ${rule.subcommand} cannot reproduce`,
  ];
  if (gate[0] !== "cargo") return { flags: [], problems: cannot(`runs ${gate[0]}, not cargo`) };
  if (gate[1] !== rule.subcommand) return { flags: [], problems: cannot(`runs cargo ${gate[1]}`) };
  const flags = gate.slice(2).filter((flag) => !WORKSPACE_SELECTION_FLAGS.includes(flag));
  const foreign = flags.filter(
    (flag) =>
      !CARRIED_VERBATIM_FLAGS.includes(flag) &&
      !CARRIED_VERBATIM_FLAG_PREFIXES.some((prefix) => flag.startsWith(prefix)),
  );
  const noWorkspace = gate.some((flag) => WORKSPACE_SELECTION_FLAGS.includes(flag))
    ? []
    : cannot("builds the root package or the default members (no --workspace)");
  const noAllTargets =
    rule.requiresAllTargets && !flags.includes(ALL_TARGETS)
      ? cannot(`builds no dev-dependency targets (no ${ALL_TARGETS})`)
      : [];
  return {
    flags,
    problems: [...noWorkspace, ...noAllTargets, ...foreign.flatMap((flag) => cannot(`passes ${flag}`))],
  };
}

function targetId(name: string): string {
  return `rust:${name}`;
}

async function runCargo(argv: readonly string[], { repo }: AffectedProviderInput): Promise<string> {
  const caller = { ...repo, declaredEnv: repo.config.gates.env };
  const result = await runProviderTool(argv, caller, { maxBytes: MAX_CARGO_OUTPUT_BYTES });
  if (result.error) throw new Error(withLeftOut(result.error.message, result));
  if (result.status !== 0) {
    const failure = `command failed (${String(result.status)}): ${argv.join(" ")}\n${result.stderr}`;
    throw new Error(withLeftOut(failure, result));
  }
  return result.stdout;
}

function foreignManifestTriggers(
  candidateFiles: readonly string[],
  known: ReadonlySet<string>,
): ProviderForceFullTrigger[] {
  return candidateFiles
    .filter((path) => posix.basename(path) === "Cargo.toml" && path !== "Cargo.toml" && !known.has(path))
    .map((file) => ({
      file,
      reason: `${file} is a Cargo manifest outside every workspace member, so its packages are not in the selected graph`,
    }));
}

function selectAffected(
  graph: CargoGraph,
  touches: ReturnType<typeof expandChangedPaths>,
): {
  claimed: string[];
  outsideMembers: ProviderForceFullTrigger[];
  selected: Map<string, Set<string>>;
} {
  const claimed: string[] = [];
  const outsideMembers: ProviderForceFullTrigger[] = [];
  const selected = new Map<string, Set<string>>();
  const { pkg } = lookups(graph);
  const label = (id: string) => targetId(pkg(id).name);
  for (const { path, tag } of touches) {
    const owner = ownerOf(path, graph.crates);
    if (!owner) continue;
    if (!owner.member) {
      outsideMembers.push({
        file: path,
        reason: `${path} belongs to crate ${owner.name}, which is not a workspace member`,
      });
      continue;
    }
    claimed.push(path);
    for (const [id, chain] of walkDependents(owner.id, graph.dependents, label)) {
      const reason = `${path} → ${chain} (${id === owner.id ? "crate" : "reverse-dependency"}${tagSuffix(tag)})`;
      selected.set(id, new Set([...(selected.get(id) ?? []), reason]));
    }
  }
  return { claimed, outsideMembers, selected };
}

function checkGateFlags(typecheck: AffectedProviderInput["repo"]["config"]["gates"]["typecheck"]): {
  flags: string[];
  problems: string[];
} {
  const commands = typecheckArgvs(typecheck);
  return commands.length === 1
    ? gateFlags(CHECK_GATE, commands[0])
    : {
        flags: [],
        problems: [
          `the configured full typecheck runs ${commands.length} commands, which a per-crate cargo check cannot reproduce`,
        ],
      };
}

async function evaluateRust(input: AffectedProviderInput): Promise<ProviderOutput> {
  const toolVersion = (await runCargo(["cargo", "--version"], input)).trim();
  const graph = parseCargoGraph(await runCargo(CARGO_METADATA.split(" "), input));
  const testGate = gateFlags(TEST_GATE, input.repo.config.gates.test);
  const checkGate = checkGateFlags(input.repo.config.gates.typecheck);
  const touches = expandChangedPaths(input.changed);
  for (const file of repositoryFiles(input.repo, touches)) {
    ownerOf(file, graph.crates)?.files.push(file);
  }
  const { claimed, outsideMembers, selected } = selectAffected(graph, touches);
  const targets = graph.crates.flatMap((crate): ProviderTarget[] => {
    const reasons = selected.get(crate.id);
    if (!reasons || !crate.member) return [];
    return [
      {
        id: targetId(crate.name),
        files: crate.files,
        reasons: [...reasons],
        commands: {
          test: ["cargo", "test", "-p", crate.spec, ...testGate.flags],
          ...(checkGate.problems.length > 0
            ? {}
            : { typecheck: ["cargo", "check", "-p", crate.spec, ...checkGate.flags] }),
        },
      },
    ];
  });
  return {
    targets,
    claimed,
    precision: "package",
    confidence: "exact",
    typecheckGraph:
      claimed.length > 0 && checkGate.problems.length > 0
        ? { status: "unavailable", reason: checkGate.problems.join("; ") }
        : { status: "verified", reason: CARGO_METADATA },
    toolVersion,
    forceFullTriggers: [
      ...(claimed.length > 0
        ? [
            ...graph.crates
              .filter((crate) => crate.member && selected.has(crate.id))
              .flatMap((crate) => featureTriggers(crate.id, graph)),
            ...testGate.problems.map((reason) => ({ reason })),
          ]
        : []),
      ...outsideMembers,
      ...graph.triggers,
      ...foreignManifestTriggers(input.repo.candidateFiles, graph.manifests),
      ...(await hiddenInputTriggers(input, graph)),
    ],
  };
}

export function createRustProvider(): AffectedProvider {
  return {
    id: "rust",
    async detect(repo) {
      return repo.candidateFiles.includes("Cargo.toml");
    },
    affected: evaluateRust,
  };
}
