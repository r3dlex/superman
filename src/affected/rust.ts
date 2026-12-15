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
  targets: { kind: string[]; name: string; src_path: string }[];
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
const USE_CONTINUATION = new Set(["#", ":", "{", "}", ",", "*", "as"]);
const SIMPLE_ESCAPES: Record<string, string> = {
  n: "\n",
  r: "\r",
  t: "\t",
  "0": "\0",
  "\\": "\\",
  '"': '"',
  "'": "'",
};

type Scanned = { file: string; owner: Crate; crates: readonly Crate[] };
type Cursor = { lastIndex: number };
type CodeToken = { text: string; start: number; end: number };
type DocSpan = { text: string; startToken: number; endToken: number };
type LexedSource = { tokens: CodeToken[]; docSpans: DocSpan[] };
type ScanContext = Scanned & { source: string; tokens: readonly CodeToken[] };
type AttrKind = "path" | "doc" | "cfg_attr";
type AttrBounds = { attrStart: number; head: number; close: number };
type DocValueBounds = AttrBounds & { valueStart: number; valueEnd: number };
type AttributeScan = { reasons: string[]; docSpans: DocSpan[]; docIncludeIndices: Set<number> };
type ReadKind = "data" | "code" | "doc";
type UseScanState = { mode: "idle" | "ready" | "ident"; bracketDepth: number };

function readReasons({ file, owner, crates }: Scanned, arg: string, kind: ReadKind): string[] {
  const literal = PLAIN_LITERAL.exec(arg)?.[1];
  const outside = [`${file} reads ${arg}, which is not a literal path inside crate ${owner.name}`];
  if (literal === undefined || posix.isAbsolute(literal)) return outside;
  const path = posix.join(posix.dirname(file), literal);
  if (ownerOf(path, crates) !== owner) return outside;
  if (kind === "doc") return [`${file} includes ${arg} as doc, which this scan does not read`];
  return kind === "code" && !literal.endsWith(".rs")
    ? [`${file} includes ${arg} as code, which this scan does not read`]
    : [];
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
  const closer = new RegExp(`"${opener.slice(opener.indexOf("r") + 1, -1)}`, "dgu");
  closer.lastIndex = cursor.lastIndex;
  const end = closer.exec(source);
  if (end === null) {
    cursor.lastIndex = source.length;
    return;
  }
  cursor.lastIndex = (end.indices as [[number, number]])[0][1];
  skipLiteralSuffix(source, cursor);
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
      lexed.docSpans.push({ text: blockDocText(comment), startToken: tokenIndex, endToken: tokenIndex });
    }
  } else if (isLineDocComment(text)) {
    lexed.docSpans.push({ text: text.slice(3), startToken: tokenIndex, endToken: tokenIndex });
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

function lexRust(source: string): LexedSource {
  const lexed: LexedSource = { tokens: [], docSpans: [] };
  const token = /\/\*|\/\/[^\n]*|"|'|r#[\p{XID_Start}_]\p{XID_Continue}*|[bc]?r#*"|\p{XID_Continue}+|\S/gu;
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

function attributeEnd(tokens: readonly CodeToken[], open: number): number | undefined {
  let depth = 1;
  for (let i = open + 1; i < tokens.length; i += 1) {
    if (tokens[i].text === "[") depth += 1;
    else if (tokens[i].text === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return undefined;
}

function pathValuesInAttribute(ctx: ScanContext, body: readonly CodeToken[]): string[] {
  const reasons: string[] = [];
  let valueStart = -1;
  const finishValue = (end: number) => {
    reasons.push(...readReasons(ctx, sliceTokens(ctx.source, body, valueStart, end), "code"));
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
  const { attrStart, head, close, valueStart, valueEnd } = bounds;
  if (valueEnd - valueStart === 1 && body[valueStart].text === '"') {
    const tok = body[valueStart];
    result.docSpans.push({
      text: decodeRustString(ctx.source.slice(tok.start, tok.end)),
      startToken: attrStart,
      endToken: close + 1,
    });
  } else if (unraw(tokenText(body, valueStart)) === "include_str") {
    result.docIncludeIndices.add(head + valueStart);
  } else {
    result.reasons.push(
      `${ctx.file} computes doc from ${sliceTokens(ctx.source, body, valueStart, valueEnd)}, which this scan does not read`,
    );
  }
}

function scanDocValues(ctx: ScanContext, body: readonly CodeToken[], bounds: AttrBounds, result: AttributeScan): void {
  let valueStart = -1;
  let depth = 0;
  const finishValue = (end: number) => {
    recordDocValue(ctx, body, { ...bounds, valueStart, valueEnd: end }, result);
    valueStart = -1;
  };
  for (const [i, tok] of body.entries()) {
    if (valueStart === -1) {
      if (unraw(tok.text) === "doc" && tokenText(body, i + 1) === "=") valueStart = i + 2;
      continue;
    }
    if (OPEN_DELIMITERS.has(tok.text)) depth += 1;
    else if (depth === 0 && ATTRIBUTE_VALUE_DELIMITERS.has(tok.text)) finishValue(i);
    else if (CLOSE_DELIMITERS.has(tok.text)) depth -= 1;
  }
  if (valueStart !== -1) finishValue(body.length);
}

function classifyAttr(name: string, next: string | undefined): AttrKind | undefined {
  const raw = unraw(name);
  if (raw === "path" && next === "=") return "path";
  if (raw === "doc" && next === "=") return "doc";
  if (raw === "cfg_attr" && next === "(") return "cfg_attr";
  return undefined;
}

function attrAt(
  tokens: readonly CodeToken[],
  hashIndex: number,
): { open: number; head: number; kind: AttrKind } | undefined {
  if (tokens[hashIndex].text !== "#") return undefined;
  const open = tokenText(tokens, hashIndex + 1) === "!" ? hashIndex + 2 : hashIndex + 1;
  if (tokenText(tokens, open) !== "[") return undefined;
  const head = open + 1;
  const kind = classifyAttr(tokenText(tokens, head), tokenText(tokens, head + 1));
  return kind === undefined ? undefined : { open, head, kind };
}

function scanAttributes(ctx: ScanContext): AttributeScan {
  const result: AttributeScan = { reasons: [], docSpans: [], docIncludeIndices: new Set() };
  const { tokens } = ctx;
  for (let i = 0; i < tokens.length; i += 1) {
    const attr = attrAt(tokens, i);
    if (attr === undefined) continue;
    const close = attributeEnd(tokens, attr.open);
    if (close === undefined) {
      const label = attr.kind === "doc" ? "doc" : "path";
      result.reasons.push(`${ctx.file} has an unclosed ${label} attribute that this scan cannot read`);
      break;
    }
    const body = tokens.slice(attr.head, close);
    if (attr.kind !== "doc") {
      result.reasons.push(...pathValuesInAttribute(ctx, body));
    }
    if (attr.kind !== "path") {
      scanDocValues(ctx, body, { attrStart: i, head: attr.head, close }, result);
    }
    i = close;
  }
  return result;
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
    const hasBang = tokenText(tokens, i + 1) === "!";
    if (isCode && !hasBang) continue;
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

function mergeDocBlocks(spans: readonly DocSpan[]): string[] {
  if (spans.length === 0) return [];
  const ordered = [...spans].sort((left, right) => left.startToken - right.startToken);
  const blocks: string[] = [];
  let parts: string[] = [ordered[0].text];
  let prevEnd = ordered[0].endToken;
  for (const span of ordered.slice(1)) {
    if (span.startToken <= prevEnd) {
      parts.push(span.text);
    } else {
      blocks.push(parts.join("\n"));
      parts = [span.text];
    }
    prevEnd = span.endToken;
  }
  blocks.push(parts.join("\n"));
  return blocks;
}

function lexDoc(source: string, skipComments: boolean): string[] {
  const tokens: string[] = [];
  const token = skipComments
    ? /\/\*|\/\/[^\n]*|r#[\p{XID_Start}_]\p{XID_Continue}*|\p{XID_Continue}+|\S/gu
    : /r#[\p{XID_Start}_]\p{XID_Continue}*|\p{XID_Continue}+|\S/gu;
  for (let match = token.exec(source); match !== null; match = token.exec(source)) {
    const text = match[0];
    if (text === "/*") skipBlockComment(source, token);
    else if (!text.startsWith("//")) tokens.push(text);
  }
  return tokens;
}

function stepDocUse(state: UseScanState, tok: string): boolean {
  if (state.bracketDepth > 0) {
    if (tok === "[") state.bracketDepth += 1;
    else if (tok === "]") state.bracketDepth -= 1;
    return false;
  }
  if (tok === "use") {
    state.mode = "ready";
    return false;
  }
  if (state.mode === "idle") return false;
  if (tok === "[") {
    state.bracketDepth = 1;
  } else if (USE_CONTINUATION.has(tok)) {
    state.mode = "ready";
  } else if (state.mode === "ready" && /^(?:r#)?[\p{XID_Start}_]/u.test(tok)) {
    if (unraw(tok) === "include") return true;
    state.mode = "ident";
  } else {
    state.mode = "idle";
  }
  return false;
}

function hasDocIncludeImport(tokens: readonly string[]): boolean {
  const state: UseScanState = { mode: "idle", bracketDepth: 0 };
  return tokens.some((tok) => stepDocUse(state, tok));
}

function docAttrAt(tokens: readonly string[], hashIndex: number): AttrKind | undefined {
  const open = tokens[hashIndex + 1] === "!" ? hashIndex + 2 : hashIndex + 1;
  if (tokens[open] !== "[") return undefined;
  return classifyAttr(tokens[open + 1] ?? "", tokens[open + 2]);
}

function isDocIncludeMention(name: string, next: string | undefined): boolean {
  return name === "include_str" || name === "include_bytes" || (name === "include" && next === "!");
}

function docTokenReasons(file: string, tokens: readonly string[], reasons: Set<string>): void {
  const pathReason = `${file} names a path attribute in documentation that this scan does not read`;
  let sawCfgAttr = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const name = unraw(tok);
    if (isDocIncludeMention(name, tokens[i + 1])) {
      reasons.add(`${file} names ${name} outside an include call this scan can read`);
    } else if (tok === "#") {
      const kind = docAttrAt(tokens, i);
      if (kind === "path") reasons.add(pathReason);
      else if (kind === "cfg_attr") sawCfgAttr = true;
    } else if (sawCfgAttr && name === "path" && tokens[i + 1] === "=") {
      reasons.add(pathReason);
    }
  }
  if (hasDocIncludeImport(tokens)) {
    reasons.add(`${file} imports include with a use declaration, which can rename it beyond this textual scan`);
  }
}

function docBlockReasons(file: string, docBlocks: readonly string[]): string[] {
  const reasons: string[] = [];
  for (const block of docBlocks) {
    const cleaned = block.replace(/^[ \t]*#(?:[ \t]|(?=\r?$))/gmu, "");
    const blockReasons = new Set<string>();
    docTokenReasons(
      file,
      lexRust(cleaned).tokens.map((tok) => tok.text),
      blockReasons,
    );
    docTokenReasons(file, lexDoc(cleaned, true), blockReasons);
    docTokenReasons(file, lexDoc(cleaned, false), blockReasons);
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

function hiddenInputs(scanned: Scanned, source: string): string[] {
  const { tokens, docSpans } = lexRust(source);
  const ctx: ScanContext = { ...scanned, source, tokens };
  const attrs = scanAttributes(ctx);
  const docBlocks = mergeDocBlocks([...docSpans, ...attrs.docSpans]);
  const reasons = [
    ...includeMacroReasons(ctx, attrs.docIncludeIndices),
    ...docBlockReasons(scanned.file, docBlocks),
    ...attrs.reasons,
  ];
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
  crates: readonly Crate[],
): Promise<ProviderForceFullTrigger[]> {
  const revision = input.repo.staged ? INDEX_REVISION : input.head;
  const triggers: ProviderForceFullTrigger[] = [];
  for (const file of input.repo.candidateFiles.filter((path) => path.endsWith(".rs"))) {
    const owner = ownerOf(file, crates);
    if (!owner?.local) continue;
    const source = await input.repo.readBlob(revision, file);
    if (source === undefined) throw new Error(`cannot read ${file} to scan its inputs`);
    for (const reason of hiddenInputs({ file, owner, crates }, source)) triggers.push({ file, reason });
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
      ...(await hiddenInputTriggers(input, graph.crates)),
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
