import type { FrontmatterExtraction, YamlParseResult, YamlValue } from "./types.ts";
import {
  applyScalarTag,
  canonicalMappingKey,
  isUnsafeYamlTag,
  parseBlockScalarHeader,
  readBlockScalar,
  readDoubleQuotedScalar,
  readSingleQuotedScalar,
  resolveTagUri,
  trimHorizontalEnd,
  trimHorizontalStart,
  validateCollectionTag,
  YamlSyntaxError,
} from "./yamlScalar.ts";

const MAX_YAML_BYTES = 65_536;
const MAX_DEPTH = 32;
const MAX_NODES = 4_096;
const MAX_ALIAS_EXPANSIONS = 256;

function isLineTail(tail: string): boolean {
  return /^[ \t]*(?:#|$)/u.test(tail);
}

function isFlowColonNext(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "," || ch === "]" || ch === "}";
}

type NodeProperties = {
  anchor?: string;
  rawTag?: string;
  resolvedTag?: string;
};

type ParserContext = {
  lines: string[];
  baseLine: number;
  tagHandles: Map<string, string>;
  anchors: Record<string, YamlValue>;
  activeAnchors: Record<string, boolean>;
  tags: Record<string, string>;
  nodeCount: number;
  aliasExpansions: number;
};

function encodePointerToken(segment: string): string {
  return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

function childPointer(parent: string, segment: string): string {
  return `${parent}/${encodePointerToken(segment)}`;
}

function countNode(ctx: ParserContext, line: number): void {
  ctx.nodeCount += 1;
  if (ctx.nodeCount > MAX_NODES) {
    throw new YamlSyntaxError(`YAML node budget exceeded (${MAX_NODES})`, line, 1);
  }
}

function checkDepth(depth: number, line: number): void {
  if (depth > MAX_DEPTH) {
    throw new YamlSyntaxError(`YAML nesting depth budget exceeded (${MAX_DEPTH})`, line, 1);
  }
}

function finishNode<T extends YamlValue>(
  ctx: ParserContext,
  pointer: string,
  props: NodeProperties,
  value: T,
  line: number,
): T {
  countNode(ctx, line);
  if (props.rawTag !== undefined) {
    ctx.tags[pointer || "/"] = props.rawTag;
  }
  if (props.anchor !== undefined) {
    ctx.anchors[props.anchor] = value;
  }
  return value;
}

function withActiveAnchor<T>(ctx: ParserContext, anchor: string | undefined, fn: () => T): T {
  if (anchor !== undefined) ctx.activeAnchors[anchor] = true;
  try {
    return fn();
  } finally {
    if (anchor !== undefined) delete ctx.activeAnchors[anchor];
  }
}

function setMappingProp(obj: Record<string, YamlValue>, key: string, value: YamlValue): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function cloneWithBudget(value: YamlValue, ctx: ParserContext, depth: number, line: number): YamlValue {
  checkDepth(depth, line);
  countNode(ctx, line);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => cloneWithBudget(item, ctx, depth + 1, line));
  }
  const out: Record<string, YamlValue> = {};
  for (const [k, v] of Object.entries(value)) {
    setMappingProp(out, k, cloneWithBudget(v, ctx, depth + 1, line));
  }
  return out;
}

function resolveAlias(name: string, ctx: ParserContext, depth: number, line: number): YamlValue {
  if (ctx.activeAnchors[name]) {
    throw new YamlSyntaxError(`cyclic YAML alias "*${name}"`, line, 1);
  }
  if (!(name in ctx.anchors)) {
    throw new YamlSyntaxError(`undefined YAML alias "*${name}"`, line, 1);
  }
  ctx.aliasExpansions += 1;
  if (ctx.aliasExpansions > MAX_ALIAS_EXPANSIONS) {
    throw new YamlSyntaxError(`YAML alias expansion budget exceeded (${MAX_ALIAS_EXPANSIONS})`, line, 1);
  }
  return cloneWithBudget(ctx.anchors[name] as YamlValue, ctx, depth, line);
}

function countIndent(lineText: string, lineNumber: number): number {
  const spaces = lineText.search(/[^ ]/u);
  if (lineText[spaces] === "\t") {
    throw new YamlSyntaxError("tabs are not allowed for YAML indentation", lineNumber, spaces + 1);
  }
  return spaces;
}

function isBlockIndicator(trimmed: string, mark: "-" | "?" | ":"): boolean {
  return trimmed === mark || trimmed.startsWith(`${mark} `) || trimmed.startsWith(`${mark}\t`);
}

function isMarkerLine(lineText: string, marker: "---" | "..."): boolean {
  return lineText.startsWith(marker) && isLineTail(lineText.slice(3));
}

function isCommentStart(text: string, index: number): boolean {
  return index === 0 || text[index - 1] === " " || text[index - 1] === "\t";
}

function splitPlainInlineComment(text: string): { text: string; hasComment: boolean } {
  const match = /[ \t]#/u.exec(text);
  if (!match) return { text: text.trimEnd(), hasComment: false };
  return { text: text.slice(0, match.index).trimEnd(), hasComment: true };
}

function hasPlainMappingColon(text: string): boolean {
  return /:(?:[ \t]|$)/u.test(splitPlainInlineComment(text).text);
}

function leadingPropertyEnd(text: string): number {
  let pos = 0;
  for (const _step of [0, 1]) {
    const match = /^(?:&|!)\S*[ \t]+/u.exec(text.slice(pos));
    if (!match) break;
    pos += match[0].length;
  }
  return pos;
}

function isBlankOrComment(lineText: string): boolean {
  const trimmed = lineText.trimStart();
  return trimmed === "" || trimmed.startsWith("#");
}

function skipBlankAndCommentLines(lines: readonly string[], startIdx: number): number {
  for (let i = startIdx; i < lines.length; i += 1) {
    if (!isBlankOrComment(lines[i] as string)) return i;
  }
  return lines.length;
}

function applyPropertyToken(
  token: string,
  props: NodeProperties,
  ctx: ParserContext,
  lineNumber: number,
): number | undefined {
  if (token.startsWith("&")) {
    if (props.anchor !== undefined) {
      throw new YamlSyntaxError("duplicate anchor on single YAML node", lineNumber, 1);
    }
    const match = /^&([^\s,[\]{}]+)/u.exec(token);
    if (!match) throw new YamlSyntaxError("invalid YAML anchor syntax", lineNumber, 1);
    props.anchor = match[1];
    return match[0].length;
  }
  if (token.startsWith("!")) {
    if (props.rawTag !== undefined) {
      throw new YamlSyntaxError("duplicate tag on single YAML node", lineNumber, 1);
    }
    const match = /^(?:(!<[^\s>]+>)|(!(?!<)[^\s,[\]{}]*))/u.exec(token);
    if (!match) throw new YamlSyntaxError("invalid YAML tag syntax", lineNumber, 1);
    const rawTag = (match[1] ?? match[2]) as string;
    const resolvedTag = resolveTagUri(rawTag, ctx.tagHandles, lineNumber, 1);
    if (isUnsafeYamlTag(resolvedTag)) {
      throw new YamlSyntaxError(`unsafe executable YAML tag "${rawTag}" is rejected`, lineNumber, 1);
    }
    props.rawTag = rawTag;
    props.resolvedTag = resolvedTag;
    return rawTag.length;
  }
  return undefined;
}

function readNodeProperties(
  text: string,
  ctx: ParserContext,
  lineNumber: number,
  initial: NodeProperties = {},
): { props: NodeProperties; rest: string } {
  const props: NodeProperties = { ...initial };
  let rest = text.trimStart();
  for (const _step of [0, 1, 2]) {
    const consumed = applyPropertyToken(rest, props, ctx, lineNumber);
    if (consumed === undefined) break;
    const after = rest.slice(consumed);
    if (after !== "" && after[0] !== " " && after[0] !== "\t") {
      throw new YamlSyntaxError("expected whitespace after YAML node property", lineNumber, 1);
    }
    rest = after.trimStart();
  }
  return { props, rest };
}

function scanQuotedEnd(text: string, start: number): number {
  const re = text[start] === '"' ? /"(?:\\.|[^"\\])*"/uy : /'(?:''|[^'])*'(?!')/uy;
  re.lastIndex = start;
  return re.exec(text) ? re.lastIndex : text.length;
}

function scanFlowEnd(text: string, start: number): number {
  let depth = 1;
  let expectToken = true;
  let justClosedQuote = false;
  let skipUntil = 0;
  for (let i = start + 1; text[i] !== undefined; i += 1) {
    if (i < skipUntil) continue;
    const ch = text[i] as string;
    if (expectToken && (ch === '"' || ch === "'")) {
      skipUntil = scanQuotedEnd(text, i);
      expectToken = false;
      justClosedQuote = true;
      continue;
    }
    if (expectToken && (ch === "&" || ch === "!")) {
      const re = ch === "!" && text[i + 1] === "<" ? /!<[^\s>]+>/uy : /[^\s,[\]{}]+/uy;
      re.lastIndex = i;
      if (!re.exec(text)) return text.length;
      skipUntil = re.lastIndex;
      continue;
    }
    if (ch === "[" || ch === "{") {
      depth += 1;
      expectToken = true;
      justClosedQuote = false;
    } else if (ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
      expectToken = false;
      justClosedQuote = false;
    } else if (ch === "#" && isCommentStart(text, i)) {
      return text.length;
    } else if (
      ch === "," ||
      (expectToken && ch === "?" && (text[i + 1] === " " || text[i + 1] === "\t")) ||
      (ch === ":" && (justClosedQuote || isFlowColonNext(text[i + 1])))
    ) {
      expectToken = true;
      justClosedQuote = false;
    } else if (ch !== " " && ch !== "\t") {
      expectToken = false;
      justClosedQuote = false;
    }
  }
  return text.length;
}

function findBlockMappingColon(text: string): number | undefined {
  const start = leadingPropertyEnd(text);
  const first = text[start];
  const scanFrom =
    first === '"' || first === "'"
      ? scanQuotedEnd(text, start)
      : first === "[" || first === "{"
        ? scanFlowEnd(text, start)
        : start;
  for (let i = scanFrom; text[i] !== undefined; i += 1) {
    const ch = text[i] as string;
    if (ch === "#" && isCommentStart(text, i)) {
      return undefined;
    }
    if (ch === ":") {
      const next = text[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        return i;
      }
    }
  }
  return undefined;
}

type FlowCursor = {
  source: string;
  pos: number;
  line: number;
};

function skipFlowTrivia(cursor: FlowCursor): void {
  const re = /(?:[ \t\n]|#[^\n]*)+/uy;
  re.lastIndex = cursor.pos;
  const match = re.exec(cursor.source);
  if (!match) return;
  const consumed = match[0];
  cursor.pos += consumed.length;
  cursor.line += consumed.split("\n").length - 1;
}

function readFlowProperties(cursor: FlowCursor, ctx: ParserContext): NodeProperties {
  const props: NodeProperties = {};
  for (const _step of [0, 1, 2]) {
    skipFlowTrivia(cursor);
    const consumed = applyPropertyToken(cursor.source.slice(cursor.pos), props, ctx, cursor.line);
    if (consumed === undefined) break;
    cursor.pos += consumed;
  }
  return props;
}

function foldFlowPlainScalar(raw: string): string {
  const parts: string[] = [];
  let blankLines = 0;
  for (const lineText of raw.split("\n")) {
    const cleaned = trimHorizontalStart(trimHorizontalEnd(lineText));
    if (cleaned === "") {
      blankLines += 1;
      continue;
    }
    if (parts.length > 0) {
      parts.push(blankLines === 0 ? " " : "\n".repeat(blankLines));
    }
    parts.push(cleaned);
    blankLines = 0;
  }
  return parts.join("");
}

function readFlowPlainScalar(cursor: FlowCursor, stopOnColon: boolean): string {
  const start = cursor.pos;
  for (const ch of cursor.source.slice(start)) {
    if (ch === "," || ch === "]" || ch === "}") break;
    if (ch === "[" || ch === "{") {
      throw new YamlSyntaxError(`unexpected "${ch}" inside flow plain scalar`, cursor.line, 1);
    }
    if (ch === "#" && (cursor.source[cursor.pos - 1] === " " || cursor.source[cursor.pos - 1] === "\t")) {
      break;
    }
    if (ch === ":" && isFlowColonNext(cursor.source[cursor.pos + 1])) {
      if (stopOnColon) break;
      throw new YamlSyntaxError("ambiguous unquoted colon in flow scalar", cursor.line, 1);
    }
    if (ch === "\n") cursor.line += 1;
    cursor.pos += ch.length;
  }
  return foldFlowPlainScalar(cursor.source.slice(start, cursor.pos));
}

function advanceFlowDelimiter(cursor: FlowCursor, closeChar: "]" | "}", kind: string): "closed" | "continue" {
  skipFlowTrivia(cursor);
  const ch = cursor.source[cursor.pos];
  if (ch === ",") {
    cursor.pos += 1;
    return "continue";
  }
  if (ch === closeChar) {
    cursor.pos += 1;
    return "closed";
  }
  if (cursor.pos >= cursor.source.length) return "continue";
  throw new YamlSyntaxError(`expected ',' or '${closeChar}' in flow ${kind}`, cursor.line, 1);
}

function runFlowCollectionLoop(
  cursor: FlowCursor,
  ctx: ParserContext,
  anchor: string | undefined,
  closingChar: "]" | "}",
  kind: "sequence" | "mapping",
  onItem: () => void,
): void {
  withActiveAnchor(ctx, anchor, () => {
    let closed = false;
    for (const _step of cursor.source) {
      skipFlowTrivia(cursor);
      if (cursor.pos >= cursor.source.length) break;
      if (cursor.source[cursor.pos] === closingChar) {
        cursor.pos += 1;
        closed = true;
        break;
      }
      onItem();
      if (advanceFlowDelimiter(cursor, closingChar, kind) === "closed") {
        closed = true;
        break;
      }
    }
    if (!closed) {
      throw new YamlSyntaxError(`unterminated flow ${kind}`, cursor.line, 1);
    }
  });
}

function parseFlowSequence(
  cursor: FlowCursor,
  ctx: ParserContext,
  depth: number,
  pointer: string,
  props: NodeProperties,
): YamlValue[] {
  const startLine = cursor.line;
  validateCollectionTag("seq", props.rawTag, props.resolvedTag, startLine, 1);
  cursor.pos += 1;
  const items: YamlValue[] = [];
  runFlowCollectionLoop(cursor, ctx, props.anchor, "]", "sequence", () => {
    const itemPointer = childPointer(pointer, String(items.length));
    const itemLine = cursor.line;
    const itemStartPos = cursor.pos;
    const keyVal = parseFlowNode(cursor, ctx, depth + 1, itemPointer, true);
    skipFlowTrivia(cursor);
    if (cursor.source[cursor.pos] === ":" && isFlowColonNext(cursor.source[cursor.pos + 1])) {
      const mapKey = canonicalMappingKey(keyVal, itemLine);
      cursor.pos += 1;
      const val = parseFlowNode(cursor, ctx, depth + 1, childPointer(itemPointer, mapKey), false);
      const pair: Record<string, YamlValue> = {};
      setMappingProp(pair, mapKey, val);
      items.push(pair);
    } else {
      if (cursor.pos === itemStartPos) {
        throw new YamlSyntaxError("unexpected token in flow sequence", cursor.line, 1);
      }
      items.push(keyVal);
    }
  });
  return finishNode(ctx, pointer, props, items, startLine);
}

function parseFlowMapping(
  cursor: FlowCursor,
  ctx: ParserContext,
  depth: number,
  pointer: string,
  props: NodeProperties,
): Record<string, YamlValue> {
  const startLine = cursor.line;
  validateCollectionTag("map", props.rawTag, props.resolvedTag, startLine, 1);
  cursor.pos += 1;
  const obj: Record<string, YamlValue> = {};
  const seenKeys = new Set<string>();
  runFlowCollectionLoop(cursor, ctx, props.anchor, "}", "mapping", () => {
    const keyLine = cursor.line;
    let explicitKey = false;
    if (cursor.source[cursor.pos] === "?" && /[ \t\n]/u.test(cursor.source[cursor.pos + 1] ?? "")) {
      explicitKey = true;
      cursor.pos += 1;
    }
    const keyNode = parseFlowNode(cursor, ctx, depth + 1, pointer, true);
    const key = canonicalMappingKey(keyNode, keyLine);
    if (seenKeys.has(key)) {
      throw new YamlSyntaxError(`duplicate YAML mapping key "${key}"`, keyLine, 1);
    }
    seenKeys.add(key);
    skipFlowTrivia(cursor);
    let val: YamlValue = null;
    if (cursor.source[cursor.pos] === ":") {
      cursor.pos += 1;
      val = parseFlowNode(cursor, ctx, depth + 1, childPointer(pointer, key), false);
    } else if (!explicitKey) {
      throw new YamlSyntaxError(`expected ':' after flow mapping key "${key}"`, cursor.line, 1);
    }
    setMappingProp(obj, key, val);
  });
  return finishNode(ctx, pointer, props, obj, startLine);
}

function parseFlowNode(
  cursor: FlowCursor,
  ctx: ParserContext,
  depth: number,
  pointer: string,
  allowMapColon: boolean,
): YamlValue {
  checkDepth(depth, cursor.line);
  const props = readFlowProperties(cursor, ctx);
  const ch = cursor.source[cursor.pos];
  if (ch === "*") {
    if (props.anchor !== undefined || props.rawTag !== undefined) {
      throw new YamlSyntaxError("YAML alias cannot carry anchor or tag properties", cursor.line, 1);
    }
    const match = /^\*([^\s,[\]{}]+)/u.exec(cursor.source.slice(cursor.pos));
    if (!match) throw new YamlSyntaxError("invalid YAML alias syntax", cursor.line, 1);
    cursor.pos += match[0].length;
    return resolveAlias(match[1] as string, ctx, depth, cursor.line);
  }
  if (ch === "[") return parseFlowSequence(cursor, ctx, depth, pointer, props);
  if (ch === "{") return parseFlowMapping(cursor, ctx, depth, pointer, props);
  const startLine = cursor.line;
  if (ch === '"' || ch === "'") {
    const res =
      ch === '"'
        ? readDoubleQuotedScalar(cursor.source, cursor.pos, startLine)
        : readSingleQuotedScalar(cursor.source, cursor.pos, startLine);
    cursor.pos = res.endIndex;
    cursor.line = res.endLine;
    const val = applyScalarTag(res.value, true, props.rawTag, props.resolvedTag, startLine, 1);
    return finishNode(ctx, pointer, props, val, startLine);
  }
  const raw = readFlowPlainScalar(cursor, allowMapColon);
  const val = applyScalarTag(raw, false, props.rawTag, props.resolvedTag, startLine, 1);
  return finishNode(ctx, pointer, props, val, startLine);
}

function consumeBlockLineTail(joined: string, pos: number, line: number, kind: string): number {
  const rest = joined.slice(pos);
  const nl = rest.indexOf("\n");
  const tail = nl === -1 ? rest : rest.slice(0, nl);
  if (!isLineTail(tail)) {
    throw new YamlSyntaxError(`unexpected trailing content after ${kind}`, line, 1);
  }
  return joined.slice(0, pos).split("\n").length;
}

function parseFlowFromBlockLines(
  ctx: ParserContext,
  startIdx: number,
  firstText: string,
  depth: number,
  pointer: string,
  props: NodeProperties,
): { value: YamlValue; nextIdx: number } {
  const joined = [firstText, ...ctx.lines.slice(startIdx + 1)].join("\n");
  const cursor: FlowCursor = { source: joined, pos: 0, line: ctx.baseLine + startIdx };
  const value =
    firstText[0] === "["
      ? parseFlowSequence(cursor, ctx, depth, pointer, props)
      : parseFlowMapping(cursor, ctx, depth, pointer, props);
  const consumedLines = consumeBlockLineTail(joined, cursor.pos, cursor.line, "flow collection");
  return { value, nextIdx: startIdx + consumedLines };
}

function parseQuotedFromBlockLines(
  ctx: ParserContext,
  startIdx: number,
  firstText: string,
  props: NodeProperties,
  pointer: string,
): { value: YamlValue; nextIdx: number } {
  const joined = [firstText, ...ctx.lines.slice(startIdx + 1)].join("\n");
  const startLine = ctx.baseLine + startIdx;
  const res =
    firstText[0] === '"' ? readDoubleQuotedScalar(joined, 0, startLine) : readSingleQuotedScalar(joined, 0, startLine);
  const consumedLines = consumeBlockLineTail(joined, res.endIndex, res.endLine, "quoted scalar");
  const value = applyScalarTag(res.value, true, props.rawTag, props.resolvedTag, startLine, 1);
  return { value: finishNode(ctx, pointer, props, value, startLine), nextIdx: startIdx + consumedLines };
}

function parseMultilinePlainScalar(
  ctx: ParserContext,
  startIdx: number,
  firstLineText: string,
  minIndent: number,
): { raw: string; nextIdx: number } {
  const first = splitPlainInlineComment(firstLineText);
  if (first.hasComment) return { raw: first.text, nextIdx: startIdx + 1 };
  const parts: string[] = [first.text];
  let nextIdx = startIdx + 1;
  let pendingBlanks = 0;
  for (const [offset, lineText] of ctx.lines.slice(startIdx + 1).entries()) {
    const idx = startIdx + 1 + offset;
    if (lineText.trim() === "") {
      pendingBlanks += 1;
      nextIdx = idx + 1;
      continue;
    }
    const trimmed = lineText.trimStart();
    if (trimmed.startsWith("#")) break;
    const indent = countIndent(lineText, ctx.baseLine + idx);
    if (indent <= minIndent) break;
    if (hasPlainMappingColon(trimmed) || isBlockIndicator(trimmed, "-")) break;
    if (pendingBlanks > 0) {
      parts.push("\n".repeat(pendingBlanks));
      pendingBlanks = 0;
    } else {
      parts.push(" ");
    }
    const cleaned = splitPlainInlineComment(trimmed);
    parts.push(cleaned.text);
    nextIdx = idx + 1;
    if (cleaned.hasComment) break;
  }
  return { raw: parts.join(""), nextIdx };
}

function parseInlineKey(rawKey: string, ctx: ParserContext, lineNumber: number): string {
  const { props, rest } = readNodeProperties(rawKey, ctx, lineNumber);
  const trimmed = rest.trimEnd();
  if (trimmed.startsWith("*")) {
    if (props.anchor !== undefined || props.rawTag !== undefined) {
      throw new YamlSyntaxError("YAML alias key cannot carry properties", lineNumber, 1);
    }
    const match = /^\*([^\s,[\]{}]+)$/u.exec(trimmed);
    if (!match) throw new YamlSyntaxError("invalid YAML alias key", lineNumber, 1);
    const resolved = resolveAlias(match[1] as string, ctx, 1, lineNumber);
    return canonicalMappingKey(resolved, lineNumber);
  }
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const q =
      trimmed[0] === '"'
        ? readDoubleQuotedScalar(trimmed, 0, lineNumber)
        : readSingleQuotedScalar(trimmed, 0, lineNumber);
    if (trimmed.slice(q.endIndex) !== "") {
      throw new YamlSyntaxError("unexpected trailing characters after quoted mapping key", lineNumber, 1);
    }
    const val = applyScalarTag(q.value, true, props.rawTag, props.resolvedTag, lineNumber, 1);
    if (props.anchor !== undefined) ctx.anchors[props.anchor] = val;
    return canonicalMappingKey(val, lineNumber);
  }
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    throw new YamlSyntaxError("non-scalar mapping key is not allowed", lineNumber, 1);
  }
  const val = applyScalarTag(trimmed, false, props.rawTag, props.resolvedTag, lineNumber, 1);
  if (props.anchor !== undefined) ctx.anchors[props.anchor] = val;
  return canonicalMappingKey(val, lineNumber);
}

function parseInlineValue(
  ctx: ParserContext,
  lineIdx: number,
  rawAfterColon: string,
  parentIndent: number,
  depth: number,
  pointer: string,
  allowSeqAtSameIndent: boolean,
  inheritedProps: NodeProperties = {},
): { value: YamlValue; nextIdx: number } {
  const lineNumber = ctx.baseLine + lineIdx;
  const { props, rest } = readNodeProperties(rawAfterColon, ctx, lineNumber, inheritedProps);

  if (rest === "" || rest.startsWith("#")) {
    const nextIdx = skipBlankAndCommentLines(ctx.lines, lineIdx + 1);
    if (nextIdx < ctx.lines.length) {
      const nextLine = ctx.lines[nextIdx] as string;
      const nextIndent = countIndent(nextLine, ctx.baseLine + nextIdx);
      const nextTrimmed = nextLine.slice(nextIndent);
      const seqAtSame = allowSeqAtSameIndent && nextIndent === parentIndent && isBlockIndicator(nextTrimmed, "-");
      if (nextIndent > parentIndent || seqAtSame) {
        return parseBlockNode(ctx, nextIdx, nextIndent, depth + 1, pointer, props);
      }
    }
    const val = applyScalarTag("", false, props.rawTag, props.resolvedTag, lineNumber, 1);
    return { value: finishNode(ctx, pointer, props, val, lineNumber), nextIdx };
  }

  if (rest.startsWith("|") || rest.startsWith(">")) {
    const header = parseBlockScalarHeader(rest, lineNumber);
    const block = readBlockScalar(ctx.lines, lineIdx + 1, header, parentIndent, ctx.baseLine);
    const value = applyScalarTag(block.value, true, props.rawTag, props.resolvedTag, lineNumber, 1);
    return { value: finishNode(ctx, pointer, props, value, lineNumber), nextIdx: block.nextLineIdx };
  }

  if (rest.startsWith("[") || rest.startsWith("{")) {
    return parseFlowFromBlockLines(ctx, lineIdx, rest, depth, pointer, props);
  }

  if (rest.startsWith('"') || rest.startsWith("'")) {
    return parseQuotedFromBlockLines(ctx, lineIdx, rest, props, pointer);
  }

  const stripped = splitPlainInlineComment(rest).text;
  if (stripped.startsWith("*")) {
    if (props.anchor !== undefined || props.rawTag !== undefined) {
      throw new YamlSyntaxError("YAML alias cannot carry anchor or tag properties", lineNumber, 1);
    }
    const match = /^\*([^\s,[\]{}]+)$/u.exec(stripped);
    if (!match) throw new YamlSyntaxError("invalid YAML alias syntax", lineNumber, 1);
    return { value: resolveAlias(match[1] as string, ctx, depth, lineNumber), nextIdx: lineIdx + 1 };
  }

  if (hasPlainMappingColon(stripped)) {
    throw new YamlSyntaxError("ambiguous nested mapping colon in plain scalar value", lineNumber, 1);
  }

  const plain = parseMultilinePlainScalar(ctx, lineIdx, rest, parentIndent);
  const value = applyScalarTag(plain.raw, false, props.rawTag, props.resolvedTag, lineNumber, 1);
  return { value: finishNode(ctx, pointer, props, value, lineNumber), nextIdx: plain.nextIdx };
}

function parseCompactBlockItem(
  ctx: ParserContext,
  idx: number,
  itemCol: number,
  trimmedAfter: string,
  depth: number,
  itemPointer: string,
  kind: "seq" | "map",
): { value: YamlValue; nextIdx: number } {
  ctx.lines[idx] = `${" ".repeat(itemCol)}${trimmedAfter}`;
  return kind === "seq"
    ? parseBlockSequence(ctx, idx, itemCol, depth + 1, itemPointer, {})
    : parseBlockMapping(ctx, idx, itemCol, depth + 1, itemPointer, {});
}

type BlockCollectionLine =
  { stop: true; idx: number } | { stop: false; idx: number; lineNumber: number; trimmed: string };

function nextBlockCollectionLine(
  ctx: ParserContext,
  startIdx: number,
  expectedIndent: number,
  kind: "sequence" | "mapping",
): BlockCollectionLine {
  const idx = skipBlankAndCommentLines(ctx.lines, startIdx);
  if (idx >= ctx.lines.length) return { stop: true, idx };
  const lineText = ctx.lines[idx] as string;
  const lineNumber = ctx.baseLine + idx;
  const indent = countIndent(lineText, lineNumber);
  if (indent < expectedIndent) return { stop: true, idx };
  if (indent > expectedIndent) {
    throw new YamlSyntaxError(`unexpected indentation inside YAML ${kind}`, lineNumber, indent + 1);
  }
  return { stop: false, idx, lineNumber, trimmed: lineText.slice(indent) };
}

function parseBlockSequence(
  ctx: ParserContext,
  startIdx: number,
  seqIndent: number,
  depth: number,
  pointer: string,
  props: NodeProperties,
): { value: YamlValue[]; nextIdx: number } {
  const startLine = ctx.baseLine + startIdx;
  checkDepth(depth, startLine);
  validateCollectionTag("seq", props.rawTag, props.resolvedTag, startLine, 1);
  const items: YamlValue[] = [];
  let idx = startIdx;
  withActiveAnchor(ctx, props.anchor, () => {
    for (const _step of ctx.lines) {
      const next = nextBlockCollectionLine(ctx, idx, seqIndent, "sequence");
      idx = next.idx;
      if (next.stop) break;
      if (!isBlockIndicator(next.trimmed, "-")) break;
      const afterDash = next.trimmed.slice(1);
      const itemPointer = childPointer(pointer, String(items.length));
      const trimmedAfter = afterDash.trimStart();
      const itemCol = seqIndent + 1 + (afterDash.length - trimmedAfter.length);
      let res: { value: YamlValue; nextIdx: number };
      if (isBlockIndicator(trimmedAfter, "-")) {
        res = parseCompactBlockItem(ctx, idx, itemCol, trimmedAfter, depth, itemPointer, "seq");
      } else if (isBlockIndicator(trimmedAfter, "?") || findBlockMappingColon(trimmedAfter) !== undefined) {
        res = parseCompactBlockItem(ctx, idx, itemCol, trimmedAfter, depth, itemPointer, "map");
      } else {
        res = parseInlineValue(ctx, idx, trimmedAfter, seqIndent, depth + 1, itemPointer, false);
      }
      items.push(res.value);
      idx = res.nextIdx;
    }
  });
  return { value: finishNode(ctx, pointer, props, items, startLine), nextIdx: idx };
}

function parseExplicitMappingKey(
  ctx: ParserContext,
  idx: number,
  mapIndent: number,
  depth: number,
): { key: string; nextIdx: number } {
  const lineNumber = ctx.baseLine + idx;
  const trimmed = (ctx.lines[idx] as string).slice(mapIndent);
  const afterQ = trimmed.slice(1).trimStart();
  if (afterQ !== "" && !afterQ.startsWith("#")) {
    const res = parseInlineValue(ctx, idx, afterQ, mapIndent, depth + 1, "", false);
    return { key: canonicalMappingKey(res.value, lineNumber), nextIdx: res.nextIdx };
  }
  const nextIdx = skipBlankAndCommentLines(ctx.lines, idx + 1);
  if (nextIdx >= ctx.lines.length) throw new YamlSyntaxError("missing key after explicit '?'", lineNumber, 1);
  const keyIndent = countIndent(ctx.lines[nextIdx] as string, ctx.baseLine + nextIdx);
  if (keyIndent <= mapIndent) throw new YamlSyntaxError("missing indented key after explicit '?'", lineNumber, 1);
  const res = parseBlockNode(ctx, nextIdx, keyIndent, depth + 1, "", {});
  return { key: canonicalMappingKey(res.value, ctx.baseLine + nextIdx), nextIdx: res.nextIdx };
}

function parseBlockMapping(
  ctx: ParserContext,
  startIdx: number,
  mapIndent: number,
  depth: number,
  pointer: string,
  props: NodeProperties,
): { value: Record<string, YamlValue>; nextIdx: number } {
  const startLine = ctx.baseLine + startIdx;
  checkDepth(depth, startLine);
  validateCollectionTag("map", props.rawTag, props.resolvedTag, startLine, 1);
  const obj: Record<string, YamlValue> = {};
  const seenKeys = new Set<string>();
  let idx = startIdx;
  withActiveAnchor(ctx, props.anchor, () => {
    for (const _step of ctx.lines) {
      const next = nextBlockCollectionLine(ctx, idx, mapIndent, "mapping");
      idx = next.idx;
      if (next.stop) break;
      const { lineNumber, trimmed } = next;
      if (isBlockIndicator(trimmed, "?")) {
        const keyRes = parseExplicitMappingKey(ctx, idx, mapIndent, depth);
        if (seenKeys.has(keyRes.key)) {
          throw new YamlSyntaxError(`duplicate YAML mapping key "${keyRes.key}"`, lineNumber, 1);
        }
        seenKeys.add(keyRes.key);
        const valIdx = skipBlankAndCommentLines(ctx.lines, keyRes.nextIdx);
        if (valIdx < ctx.lines.length) {
          const vLine = ctx.lines[valIdx] as string;
          const vIndent = countIndent(vLine, ctx.baseLine + valIdx);
          const vTrimmed = vLine.slice(vIndent);
          if (vIndent === mapIndent && isBlockIndicator(vTrimmed, ":")) {
            const valRes = parseInlineValue(
              ctx,
              valIdx,
              vTrimmed.slice(1),
              mapIndent,
              depth + 1,
              childPointer(pointer, keyRes.key),
              true,
            );
            setMappingProp(obj, keyRes.key, valRes.value);
            idx = valRes.nextIdx;
            continue;
          }
        }
        setMappingProp(obj, keyRes.key, null);
        idx = valIdx;
        continue;
      }
      const colonIdx = findBlockMappingColon(trimmed);
      if (colonIdx === undefined) {
        throw new YamlSyntaxError("expected ':' in YAML mapping entry", lineNumber, mapIndent + 1);
      }
      const key = parseInlineKey(trimmed.slice(0, colonIdx), ctx, lineNumber);
      if (seenKeys.has(key)) {
        throw new YamlSyntaxError(`duplicate YAML mapping key "${key}"`, lineNumber, mapIndent + 1);
      }
      seenKeys.add(key);
      const valRes = parseInlineValue(
        ctx,
        idx,
        trimmed.slice(colonIdx + 1),
        mapIndent,
        depth + 1,
        childPointer(pointer, key),
        true,
      );
      setMappingProp(obj, key, valRes.value);
      idx = valRes.nextIdx;
    }
  });
  return { value: finishNode(ctx, pointer, props, obj, startLine), nextIdx: idx };
}

function parseBlockNode(
  ctx: ParserContext,
  startIdx: number,
  nodeIndent: number,
  depth: number,
  pointer: string,
  inheritedProps: NodeProperties,
): { value: YamlValue; nextIdx: number } {
  const lineText = ctx.lines[startIdx] as string;
  const trimmed = lineText.slice(nodeIndent);
  if (isBlockIndicator(trimmed, "-")) {
    return parseBlockSequence(ctx, startIdx, nodeIndent, depth, pointer, inheritedProps);
  }
  if (isBlockIndicator(trimmed, "?") || findBlockMappingColon(trimmed) !== undefined) {
    return parseBlockMapping(ctx, startIdx, nodeIndent, depth, pointer, inheritedProps);
  }
  return parseInlineValue(ctx, startIdx, trimmed, nodeIndent - 1, depth, pointer, false, inheritedProps);
}

function parseDirectivesAndMarkers(
  rawLines: readonly string[],
  baseLine: number,
): { contentLines: string[]; contentBaseLine: number; tagHandles: Map<string, string> } {
  const tagHandles = new Map<string, string>();
  let contentStart = rawLines.length;
  let sawYamlDirective = false;
  let sawDocStart = false;
  for (const [idx, lineText] of rawLines.entries()) {
    const lineNumber = baseLine + idx;
    if (isBlankOrComment(lineText)) continue;
    if (lineText.startsWith("%YAML")) {
      if (sawYamlDirective) throw new YamlSyntaxError("duplicate %YAML directive", lineNumber, 1);
      const cleaned = splitPlainInlineComment(lineText).text;
      if (!/^[ \t]+1\.2$/u.test(cleaned.slice(5))) {
        throw new YamlSyntaxError(`unsupported %YAML directive "${lineText}"`, lineNumber, 1);
      }
      sawYamlDirective = true;
      continue;
    }
    if (lineText.startsWith("%TAG")) {
      const cleaned = splitPlainInlineComment(lineText).text;
      const match = /^[ \t]+(!!?|![A-Za-z0-9-]+!)[ \t]+(\S+)$/u.exec(cleaned.slice(4));
      if (!match) throw new YamlSyntaxError(`invalid %TAG directive "${lineText}"`, lineNumber, 1);
      tagHandles.set(match[1] as string, match[2] as string);
      continue;
    }
    if (lineText.startsWith("%")) {
      throw new YamlSyntaxError(`unsupported YAML directive "${lineText}"`, lineNumber, 1);
    }
    if (isMarkerLine(lineText, "---")) {
      sawDocStart = true;
      contentStart = idx + 1;
      break;
    }
    contentStart = idx;
    break;
  }
  if ((sawYamlDirective || tagHandles.size > 0) && !sawDocStart) {
    throw new YamlSyntaxError(
      "YAML directives must be followed by document start marker '---'",
      baseLine + contentStart,
      1,
    );
  }
  let endIdx = rawLines.length;
  for (const [offset, text] of rawLines.slice(contentStart).entries()) {
    const i = contentStart + offset;
    if (isMarkerLine(text, "...")) {
      endIdx = i;
      const tail = skipBlankAndCommentLines(rawLines, i + 1);
      if (tail < rawLines.length) {
        throw new YamlSyntaxError("multiple YAML documents are not allowed", baseLine + tail, 1);
      }
      break;
    }
    if (isMarkerLine(text, "---")) {
      throw new YamlSyntaxError("multiple YAML documents are not allowed", baseLine + i, 1);
    }
  }
  return {
    contentLines: rawLines.slice(contentStart, endIdx),
    contentBaseLine: baseLine + contentStart,
    tagHandles,
  };
}

export function parseYaml(input: string, baseLine = 1): YamlParseResult {
  try {
    if (Buffer.byteLength(input, "utf8") > MAX_YAML_BYTES) {
      return {
        ok: false,
        line: baseLine,
        column: 1,
        message: `YAML input exceeds ${MAX_YAML_BYTES}-byte safety budget`,
      };
    }
    const normalized = input.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
    const rawLines = (normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized).split("\n");
    const { contentLines, contentBaseLine, tagHandles } = parseDirectivesAndMarkers(rawLines, baseLine);
    const startIdx = skipBlankAndCommentLines(contentLines, 0);
    if (startIdx >= contentLines.length) {
      return { ok: true, value: null, tags: {} };
    }
    const ctx: ParserContext = {
      lines: contentLines,
      baseLine: contentBaseLine,
      tagHandles,
      anchors: Object.create(null) as Record<string, YamlValue>,
      activeAnchors: Object.create(null) as Record<string, boolean>,
      tags: {},
      nodeCount: 0,
      aliasExpansions: 0,
    };
    const rootIndent = countIndent(contentLines[startIdx] as string, contentBaseLine + startIdx);
    const parsed = parseBlockNode(ctx, startIdx, rootIndent, 1, "", {});
    const remaining = skipBlankAndCommentLines(contentLines, parsed.nextIdx);
    if (remaining < contentLines.length) {
      throw new YamlSyntaxError("unexpected trailing YAML content", contentBaseLine + remaining, 1);
    }
    return { ok: true, value: parsed.value, tags: ctx.tags };
  } catch (error) {
    if (error instanceof YamlSyntaxError) {
      return { ok: false, line: error.line, column: error.column, message: error.message };
    }
    throw error;
  }
}

export function extractFrontmatter(content: string): FrontmatterExtraction {
  const normalized = content.replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  const first = lines[0] ?? "";
  if (!/^---[ \t]*$/u.test(first)) {
    return { ok: true, hasFrontmatter: false, body: normalized, bodyStartLine: 1 };
  }
  for (const [offset, lineText] of lines.slice(1).entries()) {
    const i = offset + 1;
    if (/^(?:---|\.\.\.)[ \t]*$/u.test(lineText)) {
      return {
        ok: true,
        hasFrontmatter: true,
        yaml: i > 1 ? `${lines.slice(1, i).join("\n")}\n` : "",
        yamlStartLine: 2,
        body: lines.slice(i + 1).join("\n"),
        bodyStartLine: i + 2,
      };
    }
  }
  return { ok: false, line: 1, message: "unterminated YAML frontmatter (missing closing '---')" };
}
