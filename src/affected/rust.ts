import { posix } from "node:path";
import { typecheckArgvs } from "../config.ts";
import { execText } from "../exec.ts";
import { expandChangedPaths, repositoryFiles, tagSuffix } from "./changedPaths.ts";
import { walkDependents } from "./dependents.ts";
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

const PLAIN_LITERAL = /^"([^"\\]*)"$/u;
const OPEN_DELIMITERS = new Set(["(", "[", "{"]);
const CLOSE_DELIMITERS = new Set([")", "]", "}"]);
const ATTRIBUTE_VALUE_DELIMITERS = new Set([",", ")", "]", "}"]);
const USE_CONTINUATION = new Set([":", "{", "}", ",", "*", "as"]);
const REPETITION_OPS = new Set(["*", "+", "?"]);
const CODE_HASH_BOUNDARY = new Set([",", ")", "}", "]", ";"]);
const DOC_HASH_BOUNDARY = new Set([",", ")", "}", ";"]);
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
  dependents: ReadonlyMap<string, readonly string[]>;
  exportsMacro: boolean;
};
type Cursor = { lastIndex: number };
type CodeToken = { text: string; start: number; end: number };
type DocSpan = { text: string; startToken: number; endToken: number; conditional: boolean };
type DocBlock = { text: string; spans: DocSpan[]; hasConditional: boolean };
type MergeFrame = { spans: DocSpan[]; prevEnd: number; containerEnd: number };
type RawDocLex = { tokens: CodeToken[]; tokenByStart: Map<number, number> };
type DocScan = RawDocLex & {
  source: string;
  skip: Int32Array;
  nextLineStart: Int32Array;
  nextQuoteEnd: Int32Array;
  blockCommentEnds: ReadonlyMap<number, number>;
  parenClose: ReadonlyMap<number, number>;
  attrCloseCache: Map<number, number>;
  rawEndsByHashes: Map<number, ReadonlyMap<number, number>>;
};
type DocMessages = { path: string; meta: string; use: string };
type DocScanState = { file: string; reasons: Set<string>; messages: DocMessages; sawCfgAttr: boolean };
type ConditionalDocState = {
  sawInclude: boolean;
  sawUse: boolean;
  sawHash: boolean;
  sawHashPath: boolean;
  sawDollar: boolean;
};
type SpanSignals = {
  hasInclude: boolean;
  hasUse: boolean;
  hasHash: boolean;
  hasPath: boolean;
  hasHashPath: boolean;
  hasBang: boolean;
  hasDollar: boolean;
  hasEq: boolean;
  hasPathThenEq: boolean;
  hasBracketAttrHead: boolean;
};
type LexedSource = { tokens: CodeToken[]; docSpans: DocSpan[] };
type ScanContext = Scanned & { source: string; tokens: readonly CodeToken[] };
type AttrKind = "path" | "doc" | "cfg_attr" | "meta";
type AttrBounds = { attrStart: number; head: number; close: number };
type DocValueBounds = AttrBounds & { conditional: boolean; valueStart: number; valueEnd: number };
type AttributeScan = { reasons: string[]; docSpans: DocSpan[]; docIncludeIndices: Set<number> };
type ReadKind = "data" | "code" | "path" | "doc";

function hasNestedCrate(owner: Crate, crates: readonly Crate[]): boolean {
  return crates.some((crate) => crate.id !== owner.id && (owner.dir === "" || crate.dir.startsWith(`${owner.dir}/`)));
}

function nestedPathScope(scanned: Scanned): boolean {
  if (hasNestedCrate(scanned.owner, scanned.crates)) return true;
  if (!scanned.exportsMacro) return false;
  const reachable = walkDependents(scanned.owner.id, scanned.dependents, String);
  return scanned.crates.some((crate) => reachable.has(crate.id) && hasNestedCrate(crate, scanned.crates));
}

function readReasons(scanned: Scanned, arg: string, kind: ReadKind): string[] {
  const { file, owner, crates } = scanned;
  const literal = PLAIN_LITERAL.exec(arg)?.[1];
  const outside = [`${file} reads ${arg}, which is not a literal path inside crate ${owner.name}`];
  if (literal === undefined || posix.isAbsolute(literal)) return outside;
  const path = posix.join(posix.dirname(file), literal);
  if (ownerOf(path, crates) !== owner) return outside;
  if (kind === "doc") return [`${file} includes ${arg} as doc, which this scan does not read`];
  if ((kind === "code" || kind === "path") && !literal.endsWith(".rs")) {
    return [`${file} includes ${arg} as code, which this scan does not read`];
  }
  if (kind === "path" && (nestedPathScope(scanned) || literal.split("/").includes(".."))) {
    return [
      `${file} uses #[path = ${arg}] whose module-relative target this scan cannot resolve within crate ${owner.name}`,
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

function sliceTokens(source: string, tokens: readonly CodeToken[], from: number, to: number): string {
  return from === to ? "" : source.slice(tokens[from].start, tokens[to - 1].end);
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

function pathValuesInAttribute(ctx: ScanContext, body: readonly CodeToken[]): string[] {
  const reasons: string[] = [];
  let valueStart = -1;
  const finishValue = (end: number) => {
    reasons.push(...readReasons(ctx, sliceTokens(ctx.source, body, valueStart, end), "path"));
    valueStart = -1;
  };
  for (const [i, tok] of body.entries()) {
    if (valueStart !== -1) {
      if (ATTRIBUTE_VALUE_DELIMITERS.has(tok.text)) finishValue(i);
    } else if (unraw(tok.text) === "path" && tokenText(body, i + 1) === "=") {
      valueStart = i + 2;
    }
  }
  if (valueStart !== -1) finishValue(body.length);
  return reasons;
}

function recordDocValue(
  ctx: ScanContext,
  body: readonly CodeToken[],
  bounds: DocValueBounds,
  result: AttributeScan,
): void {
  const { attrStart, head, close, conditional, valueStart, valueEnd } = bounds;
  if (valueEnd - valueStart === 1 && body[valueStart].text === '"') {
    const tok = body[valueStart];
    result.docSpans.push({
      text: decodeRustString(ctx.source.slice(tok.start, tok.end)),
      startToken: attrStart,
      endToken: close + 1,
      conditional,
    });
  } else if (unraw(tokenText(body, valueStart)) === "include_str") {
    result.docIncludeIndices.add(head + valueStart);
  } else {
    result.reasons.push(
      `${ctx.file} computes doc from ${sliceTokens(ctx.source, body, valueStart, valueEnd)}, which this scan does not read`,
    );
  }
}

function nextDelimiterDepth(depth: number, text: string): number {
  if (OPEN_DELIMITERS.has(text)) return depth + 1;
  return CLOSE_DELIMITERS.has(text) ? depth - 1 : depth;
}

function scanDocValues(ctx: ScanContext, body: readonly CodeToken[], bounds: AttrBounds, result: AttributeScan): void {
  let valueStart = -1;
  let depth = 0;
  let conditional = false;
  for (const [i, tok] of body.entries()) {
    if (valueStart === -1) {
      const kind = classifyAttr(tok.text, tokenText(body, i + 1));
      if (kind === "doc") valueStart = i + 2;
      else if (kind === "cfg_attr") conditional = true;
    } else if (depth === 0 && ATTRIBUTE_VALUE_DELIMITERS.has(tok.text)) {
      recordDocValue(ctx, body, { ...bounds, conditional, valueStart, valueEnd: i }, result);
      valueStart = -1;
    } else {
      depth = nextDelimiterDepth(depth, tok.text);
    }
  }
  if (valueStart !== -1) {
    recordDocValue(ctx, body, { ...bounds, conditional, valueStart, valueEnd: body.length }, result);
  }
}

function classifyAttr(name: string, next: string | undefined): AttrKind | undefined {
  if (name === "$") return "meta";
  const raw = unraw(name);
  if ((raw === "path" || raw === "doc" || raw === "cfg_attr") && next === "$") return "meta";
  if (raw === "path" && next === "=") return "path";
  if (raw === "doc" && next === "=") return "doc";
  if (raw === "cfg_attr" && next === "(") return "cfg_attr";
  return undefined;
}

function afterBang(tokens: readonly CodeToken[], index: number): number {
  return tokenText(tokens, index + 1) === "!" ? index + 2 : index + 1;
}

function attrAt(
  tokens: readonly CodeToken[],
  hashIndex: number,
): { open: number; head: number; kind: AttrKind } | undefined {
  if (tokens[hashIndex].text !== "#") return undefined;
  const open = afterBang(tokens, hashIndex);
  if (tokenText(tokens, open) !== "[") return undefined;
  const head = open + 1;
  const kind = classifyAttr(tokenText(tokens, head), tokenText(tokens, head + 1));
  return kind === undefined ? undefined : { open, head, kind };
}

function scanAttrBody(ctx: ScanContext, bounds: AttrBounds, result: AttributeScan): void {
  const body = ctx.tokens.slice(bounds.head, bounds.close);
  result.reasons.push(...pathValuesInAttribute(ctx, body));
  scanDocValues(ctx, body, bounds, result);
}

function scanAttributes(ctx: ScanContext, closeOf: ReadonlyMap<number, number>): AttributeScan {
  const result: AttributeScan = { reasons: [], docSpans: [], docIncludeIndices: new Set() };
  const { tokens } = ctx;
  for (let i = 0; i < tokens.length; i += 1) {
    const attr = attrAt(tokens, i);
    if (attr === undefined) continue;
    const close = closeOf.get(attr.open);
    if (close === undefined) {
      const label = attr.kind === "doc" ? "doc" : "path";
      result.reasons.push(`${ctx.file} has an unclosed ${label} attribute that this scan cannot read`);
      break;
    }
    scanAttrBody(ctx, { attrStart: i, head: attr.head, close }, result);
    i = close;
  }
  return result;
}

function isAttrHead(tokens: readonly CodeToken[], index: number): boolean {
  const open = afterBang(tokens, index);
  return (
    tokenText(tokens, open) === "[" &&
    classifyAttr(tokenText(tokens, open + 1), tokenText(tokens, open + 2)) !== undefined
  );
}

function repetitionOp(tokens: readonly CodeToken[], closeParenOf: ReadonlyMap<number, number>, open: number): number {
  const close = closeParenOf.get(open) ?? tokens.length;
  return REPETITION_OPS.has(tokenText(tokens, close + 1)) ? close + 1 : close + 2;
}

function isDollarMeta(
  tokens: readonly CodeToken[],
  closeParenOf: ReadonlyMap<number, number>,
  dollarIndex: number,
): boolean {
  if (isAttrHead(tokens, dollarIndex + 1)) return true;
  const op = repetitionOp(tokens, closeParenOf, dollarIndex + 1);
  return REPETITION_OPS.has(tokenText(tokens, op)) && isAttrHead(tokens, op);
}

function attrEndOrMeta(tokens: readonly CodeToken[], closeOf: ReadonlyMap<number, number>, i: number): number {
  const target = afterBang(tokens, i);
  const next = tokenText(tokens, target);
  if (next === "$" || CODE_HASH_BOUNDARY.has(next)) return -2;
  return next === "[" ? (closeOf.get(target) ?? tokens.length) - 1 : 0;
}

function hasMetaAttribute(
  tokens: readonly CodeToken[],
  closeOf: ReadonlyMap<number, number>,
  closeParenOf: ReadonlyMap<number, number>,
): boolean {
  let attrEnd = -1;
  for (let i = 0; i < tokens.length; i += 1) {
    const text = tokens[i].text;
    if (i <= attrEnd) {
      if (text === "$") return true;
      continue;
    }
    if (text === "$" && isDollarMeta(tokens, closeParenOf, i)) return true;
    if (text === "#") {
      const end = attrEndOrMeta(tokens, closeOf, i);
      if (end === -2) return true;
      attrEnd = end;
    }
  }
  return false;
}

function includeCallEnd(tokens: readonly CodeToken[], from: number): number | undefined {
  for (let i = from; i < tokens.length; i += 1) {
    if (CLOSE_DELIMITERS.has(tokens[i].text)) return i;
  }
  return undefined;
}

function includeKind(isCode: boolean, asDoc: boolean): ReadKind {
  if (asDoc) return "doc";
  return isCode ? "code" : "data";
}

function includeMacroReasons(ctx: ScanContext, docIncludeIndices: ReadonlySet<number>): string[] {
  const { source, tokens } = ctx;
  const reasons: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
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
      ...readReasons(ctx, sliceTokens(source, tokens, argStart, close), includeKind(isCode, docIncludeIndices.has(i))),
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
  let nextQuote = source.length;
  for (let k = n - 1; k >= 1; k -= 1) {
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
    if (unescapedQuotes.has(tokens[k].start)) nextQuote = tokens[k].end;
  }
  return { skip, nextLineStart, nextQuoteEnd };
}

function buildDocScan(source: string): DocScan {
  const raw = lexRawDoc(source);
  const blockCommentEnds = matchBlockComments(source);
  return {
    ...raw,
    source,
    ...buildDocTables(source, raw, blockCommentEnds),
    blockCommentEnds,
    parenClose: matchDelimiters(raw.tokens, "(", ")"),
    attrCloseCache: new Map(),
    rawEndsByHashes: new Map(),
  };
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

function hasHashesAt(source: string, index: number, hashes: number): boolean {
  for (let count = 0; count < hashes; count += 1) {
    if (source.charCodeAt(index + count) !== 35) return false;
  }
  return true;
}

function buildRawEnds(source: string, hashes: number): ReadonlyMap<number, number> {
  const ends = new Map<number, number>();
  const pending: number[] = [];
  const quote = /"/gu;
  for (let match = quote.exec(source); match !== null; match = quote.exec(source)) {
    const afterQuote = quote.lastIndex;
    if (hasHashesAt(source, afterQuote, hashes)) {
      const cursor = { lastIndex: afterQuote + hashes };
      skipLiteralSuffix(source, cursor);
      for (const start of pending) ends.set(start, cursor.lastIndex);
      pending.length = 0;
    }
    pending.push(afterQuote);
  }
  return ends;
}

function skipDocAttrToken(doc: DocScan, cursor: Cursor, text: string, start: number): void {
  if (text === "/*") {
    cursor.lastIndex = doc.blockCommentEnds.get(start) ?? doc.source.length;
  } else if (text === "//") {
    cursor.lastIndex = doc.nextLineStart[doc.tokenByStart.get(start) as number] ?? doc.source.length;
  } else if (text === '"') {
    cursor.lastIndex = doc.nextQuoteEnd[doc.tokenByStart.get(start) as number];
    skipLiteralSuffix(doc.source, cursor);
  } else if (text === "'") {
    skipCharOrLifetime(doc.source, cursor);
  } else if (text.endsWith('"')) {
    const hashes = text.length - text.indexOf("r") - 2;
    let ends = doc.rawEndsByHashes.get(hashes);
    if (ends === undefined) {
      ends = buildRawEnds(doc.source, hashes);
      doc.rawEndsByHashes.set(hashes, ends);
    }
    cursor.lastIndex = ends.get(cursor.lastIndex) ?? doc.source.length;
  }
}

function findUseAttrClose(doc: DocScan, openIdx: number): number {
  const cached = doc.attrCloseCache.get(openIdx);
  if (cached !== undefined) return cached;
  const stack: number[] = [openIdx];
  const token = docAttrScanner();
  token.lastIndex = doc.tokens[openIdx].end;
  for (let match = token.exec(doc.source); match !== null; match = token.exec(doc.source)) {
    const text = match[0];
    if (text === "[") {
      stack.push(doc.tokenByStart.get(match.index) as number);
    } else if (text === "]") {
      const closeIdx = doc.tokenByStart.get(match.index) as number;
      doc.attrCloseCache.set(stack.pop() as number, closeIdx);
      if (stack.length === 0) return closeIdx;
    } else {
      skipDocAttrToken(doc, token, text, match.index);
    }
  }
  for (const open of stack) doc.attrCloseCache.set(open, doc.tokens.length);
  return doc.tokens.length;
}

function stepDocUseToken(text: string, mode: "ready" | "ident"): "hit" | "ready" | "ident" | "stop" {
  if (USE_CONTINUATION.has(text)) return "ready";
  if (mode !== "ready" || !/^(?:r#)?[\p{XID_Start}_]/u.test(text)) return "stop";
  return unraw(text) === "include" ? "hit" : "ident";
}

function nextDocUseIndex(doc: DocScan, i: number, mode: "idle" | "ready" | "ident"): number {
  const next = i + 1;
  return mode === "idle" ? next : nextDoc(doc, next);
}

function scanDocUseRange(doc: DocScan, start: number, end: number, ranges: [number, number][]): boolean {
  let mode: "idle" | "ready" | "ident" = "idle";
  for (let i = start; i < end; i = nextDocUseIndex(doc, i, mode)) {
    const text = doc.tokens[i].text;
    if (text === "use") {
      mode = "ready";
      continue;
    }
    if (mode === "idle") continue;
    const after = nextDoc(doc, i + 1);
    if (text === "#" && tokenText(doc.tokens, after) === "[") {
      const close = findUseAttrClose(doc, after);
      ranges.push([after, Math.min(close, end)]);
      i = close;
      continue;
    }
    const next = stepDocUseToken(text, mode);
    if (next === "hit") return true;
    mode = next === "stop" ? "idle" : next;
  }
  return false;
}

function hasDocIncludeImport(doc: DocScan): boolean {
  const ranges: [number, number][] = [[0, doc.tokens.length]];
  for (let r = 0; r < ranges.length; r += 1) {
    const [start, end] = ranges[r];
    if (scanDocUseRange(doc, start, end, ranges)) return true;
  }
  return false;
}

function docAttrAfterBang(doc: DocScan, index: number): number {
  const next = nextDoc(doc, index + 1);
  return tokenText(doc.tokens, next) === "!" ? nextDoc(doc, next + 1) : next;
}

function docBracketAttrKind(doc: DocScan, openIdx: number): AttrKind | undefined {
  if (tokenText(doc.tokens, openIdx) !== "[") return undefined;
  const headIdx = nextDoc(doc, openIdx + 1);
  return classifyAttr(tokenText(doc.tokens, headIdx), tokenText(doc.tokens, nextDoc(doc, headIdx + 1)));
}

function docRepetitionOp(doc: DocScan, dollarIdx: number): number {
  const open = nextDoc(doc, dollarIdx + 1);
  const close = doc.parenClose.get(open) ?? doc.tokens.length;
  const after = nextDoc(doc, close + 1);
  return REPETITION_OPS.has(tokenText(doc.tokens, after)) ? after : nextDoc(doc, after + 1);
}

function isDocDollarMeta(doc: DocScan, dollarIdx: number): boolean {
  if (docBracketAttrKind(doc, docAttrAfterBang(doc, nextDoc(doc, dollarIdx + 1))) !== undefined) return true;
  const op = docRepetitionOp(doc, dollarIdx);
  return (
    REPETITION_OPS.has(tokenText(doc.tokens, op)) && docBracketAttrKind(doc, docAttrAfterBang(doc, op)) !== undefined
  );
}

function isRawStringCloseHash(source: string, index: number): boolean {
  for (let pos = index - 1; pos >= 0; pos -= 1) {
    const code = source.charCodeAt(pos);
    if (code === 34) return true;
    if (code !== 35) return false;
  }
  return false;
}

function recordDocHashAttr(doc: DocScan, hashIdx: number, state: DocScanState): void {
  const openIdx = docAttrAfterBang(doc, hashIdx);
  const next = tokenText(doc.tokens, openIdx);
  const standaloneHash = DOC_HASH_BOUNDARY.has(next) && !isRawStringCloseHash(doc.source, doc.tokens[hashIdx].start);
  const kind = next === "$" || standaloneHash ? "meta" : docBracketAttrKind(doc, openIdx);
  if (kind === "path") state.reasons.add(state.messages.path);
  else if (kind === "meta") state.reasons.add(state.messages.meta);
  else if (kind === "cfg_attr") state.sawCfgAttr = true;
}

function scanDocToken(doc: DocScan, i: number, state: DocScanState): void {
  const tok = doc.tokens[i].text;
  const name = unraw(tok);
  if (name === "include_str" || name === "include_bytes" || (name === "include" && nextDocIs(doc, i, "!", "$"))) {
    state.reasons.add(`${state.file} names ${name} outside an include call this scan can read`);
  } else if (tok === "#") {
    recordDocHashAttr(doc, i, state);
  } else if (tok === "$" && (state.sawCfgAttr || isDocDollarMeta(doc, i))) {
    state.reasons.add(state.messages.meta);
  } else if (state.sawCfgAttr && name === "path" && nextDocIs(doc, i, "=", "$")) {
    state.reasons.add(state.messages.path);
  }
}

function docMessages(file: string): DocMessages {
  return {
    path: `${file} names a path attribute in documentation that this scan does not read`,
    meta: `${file} builds an attribute from a macro metavariable that this scan cannot read`,
    use: `${file} imports include with a use declaration, which can rename it beyond this textual scan`,
  };
}

function docScanReasons(file: string, doc: DocScan, reasons: Set<string>): void {
  const state: DocScanState = { file, reasons, sawCfgAttr: false, messages: docMessages(file) };
  for (let i = 0; i < doc.tokens.length; i += 1) scanDocToken(doc, i, state);
  if (hasDocIncludeImport(doc)) reasons.add(state.messages.use);
}

function stepConditionalToken(signals: SpanSignals, tok: string): void {
  const name = unraw(tok);
  if (name === "include") signals.hasInclude = true;
  else if (tok === "use") signals.hasUse = true;
  else if (tok === "#") signals.hasHash = true;
  else if (name === "path") {
    signals.hasPath = true;
    signals.hasHashPath = signals.hasHash;
  } else if (tok === "!") signals.hasBang = true;
  else if (tok === "$") signals.hasDollar = true;
  else if (tok === "=") {
    signals.hasEq = true;
    signals.hasPathThenEq = signals.hasPath;
  }
}

function scanConditionalSpan(doc: DocScan): SpanSignals {
  const signals: SpanSignals = {
    hasInclude: false,
    hasUse: false,
    hasHash: false,
    hasPath: false,
    hasHashPath: false,
    hasBang: false,
    hasDollar: false,
    hasEq: false,
    hasPathThenEq: false,
    hasBracketAttrHead: false,
  };
  for (let i = 0; i < doc.tokens.length; i += 1) {
    stepConditionalToken(signals, doc.tokens[i].text);
    if (docBracketAttrKind(doc, i) !== undefined) signals.hasBracketAttrHead = true;
  }
  return signals;
}

function recordConditionalMatches(
  file: string,
  state: ConditionalDocState,
  signals: SpanSignals,
  reasons: Set<string>,
): void {
  const messages = docMessages(file);
  if (state.sawInclude && (signals.hasBang || signals.hasDollar)) {
    reasons.add(`${file} names include outside an include call this scan can read`);
  }
  if (state.sawUse && signals.hasInclude) reasons.add(messages.use);
  if ((state.sawHashPath && signals.hasEq) || (state.sawHash && signals.hasPathThenEq)) reasons.add(messages.path);
  if ((state.sawHash && signals.hasDollar) || (state.sawDollar && signals.hasBracketAttrHead)) {
    reasons.add(messages.meta);
  }
}

function conditionalDocReasons(file: string, spans: readonly DocSpan[], reasons: Set<string>): void {
  const state: ConditionalDocState = {
    sawInclude: false,
    sawUse: false,
    sawHash: false,
    sawHashPath: false,
    sawDollar: false,
  };
  for (const span of spans) {
    const signals = scanConditionalSpan(buildDocScan(cleanDocBlock(span.text)));
    recordConditionalMatches(file, state, signals, reasons);
    state.sawInclude ||= signals.hasInclude;
    state.sawUse ||= signals.hasUse;
    state.sawHashPath ||= signals.hasHashPath || (state.sawHash && signals.hasPath);
    state.sawHash ||= signals.hasHash;
    state.sawDollar ||= signals.hasDollar;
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
  const closeParenOf = matchDelimiters(tokens, "(", ")");
  const attrs = scanAttributes(ctx, closeOf);
  const docBlocks = mergeDocBlocks(tokens, closeOf, [...attrs.docSpans, ...docSpans]);
  const reasons = [
    ...includeMacroReasons(ctx, attrs.docIncludeIndices),
    ...docBlockReasons(scanned.file, docBlocks),
    ...attrs.reasons,
  ];
  if (hasMetaAttribute(tokens, closeOf, closeParenOf)) {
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
  const triggers: ProviderForceFullTrigger[] = [];
  for (const entry of files) {
    const scanned: Scanned = {
      file: entry.file,
      owner: entry.owner,
      crates: graph.crates,
      dependents: graph.dependents,
      exportsMacro: macroExportCrates.has(entry.owner.id),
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

function runCargo(argv: readonly string[], input: AffectedProviderInput): Promise<string> {
  return execText(
    argv,
    { cwd: input.repo.root, env: input.repo.env, maxBytes: MAX_CARGO_OUTPUT_BYTES },
    input.repo.host,
  );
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
