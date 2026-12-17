import type { MarkdownHeading, MarkdownLink, MarkdownParseResult } from "./types.ts";

const ASCII_PUNCT = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";

function isAsciiPunctuation(ch: string | undefined): boolean {
  return ASCII_PUNCT.includes(ch as string);
}

function normalizeReferenceLabel(label: string): string {
  return label.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();
}

function stripInlineFormattingForSlug(raw: string): string {
  let text = raw.replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1");
  text = text.replace(/\[\[[^\]|]+\|([^\]]+)\]\]/gu, "$1");
  text = text.replace(/\[\[([^\]|#]+)#[^\]]+\]\]/gu, "$1");
  return text.replace(/[*~]/gu, "").trim();
}

export function slugifyHeadingBase(rawHeading: string): string {
  const plain = stripInlineFormattingForSlug(rawHeading).normalize("NFC").toLowerCase();
  return plain.replace(/[^\p{L}\p{M}\p{N} _-]/gu, "").replaceAll(" ", "-");
}

export function allocateHeadingSlug(rawHeading: string, seen: Set<string>): string {
  const base = slugifyHeadingBase(rawHeading);
  if (!seen.has(base)) {
    seen.add(base);
    return base;
  }
  let suffix = 1;
  while (seen.has(`${base}-${suffix}`)) suffix += 1;
  const unique = `${base}-${suffix}`;
  seen.add(unique);
  return unique;
}

export type FenceState = { char: "`" | "~"; length: number };

export function parseOpeningFence(line: string): FenceState | undefined {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)/u.exec(line);
  if (!match) return undefined;
  const marker = match[1] as string;
  const info = match[2] as string;
  if (marker[0] === "`" && info.includes("`")) return undefined;
  return { char: marker[0] as "`" | "~", length: marker.length };
}

export function isClosingFence(line: string, fence: FenceState): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line);
  if (!match) return false;
  const marker = match[1] as string;
  return marker[0] === fence.char && marker.length >= fence.length;
}

function isIndentedCodeLine(line: string): boolean {
  return /^(?: {4}|\t)/u.test(line);
}

function listMarkerIndent(line: string): number | undefined {
  const match = /^( {0,3}(?:[-+*]|\d+[.)])[ \t]+)/u.exec(line);
  return match ? (match[1] as string).length : undefined;
}

function isListItemLine(line: string): boolean {
  return listMarkerIndent(line) !== undefined;
}

function stripBlockquotePrefix(line: string): { quoteDepth: number; rest: string } {
  let rest = line;
  let quoteDepth = 0;
  for (const _step of line) {
    const match = /^ {0,3}> ?/u.exec(rest);
    if (!match) break;
    quoteDepth += 1;
    rest = rest.slice(match[0].length);
  }
  return { quoteDepth, rest };
}

function stripLeadingIndent(text: string, indentOffset: number): string {
  const leadingSpaces = (/^ */u.exec(text) as RegExpExecArray)[0].length;
  return text.slice(Math.min(leadingSpaces, indentOffset));
}

export function stripInlineCodeSpans(text: string): string {
  let out = "";
  let skipUntil = 0;
  for (const [pos, ch] of text.split("").entries()) {
    if (pos < skipUntil) continue;
    if (ch === "\\" && isAsciiPunctuation(text[pos + 1])) {
      out += text.slice(pos, pos + 2);
      skipUntil = pos + 2;
      continue;
    }
    if (ch === "`") {
      const span = findCodeSpanEnd(text, pos);
      if (span) {
        skipUntil = span.endIndex;
      } else {
        const ticks = (/^`+/u.exec(text.slice(pos)) as RegExpExecArray)[0];
        out += ticks;
        skipUntil = pos + ticks.length;
      }
      continue;
    }
    out += ch;
  }
  return out;
}

function skipWs(text: string, pos: number): number {
  const match = /^[ \t\n]+/u.exec(text.slice(pos));
  return match ? pos + match[0].length : pos;
}

function parseLinkDestination(source: string, start: number): { destination: string; endIndex: number } | undefined {
  const rest = source.slice(start);
  if (rest[0] === "<") {
    let out = "";
    let skipUntil = 1;
    for (const [i, ch] of rest.split("").entries()) {
      if (i < skipUntil) continue;
      if (ch === "\n" || ch === "<") return undefined;
      if (ch === "\\" && isAsciiPunctuation(rest[i + 1])) {
        out += rest[i + 1] as string;
        skipUntil = i + 2;
        continue;
      }
      if (ch === ">") return { destination: out, endIndex: start + i + 1 };
      out += ch;
    }
    return undefined;
  }

  let parenDepth = 0;
  let out = "";
  let endOffset = rest.length;
  let skipUntil = 0;
  for (const [i, ch] of rest.split("").entries()) {
    if (i < skipUntil) continue;
    if (ch === " " || ch === "\t" || ch === "\n") {
      endOffset = i;
      break;
    }
    if (ch === "\\" && isAsciiPunctuation(rest[i + 1])) {
      out += rest[i + 1] as string;
      skipUntil = i + 2;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      out += ch;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) {
        endOffset = i;
        break;
      }
      parenDepth -= 1;
      out += ch;
      continue;
    }
    out += ch;
  }
  if (parenDepth !== 0) return undefined;
  return { destination: out, endIndex: start + endOffset };
}

function skipOptionalTitle(source: string, start: number): { endIndex: number } | undefined {
  const pos = skipWs(source, start);
  const open = source[pos];
  if (open !== '"' && open !== "'" && open !== "(") return undefined;
  const close = open === "(" ? ")" : open;
  const rest = source.slice(pos + 1);
  let skipUntil = 0;
  for (const [i, ch] of rest.split("").entries()) {
    if (i < skipUntil) continue;
    if (ch === "\\" && isAsciiPunctuation(rest[i + 1])) {
      skipUntil = i + 2;
      continue;
    }
    if (ch === close) return { endIndex: pos + 1 + i + 1 };
  }
  return undefined;
}

function parseReferenceDefinitionAt(
  lines: readonly string[],
  startIdx: number,
): { label: string; destination: string; nextIdx: number } | undefined {
  const firstLine = lines[startIdx] as string;
  if (!/^ {0,3}\[/u.test(firstLine)) return undefined;
  const openBracket = firstLine.indexOf("[");
  const afterOpen = firstLine.slice(openBracket + 1);
  let rawLabel = "";
  let closeOffset = -1;
  let skipUntil = 0;
  for (const [i, ch] of afterOpen.split("").entries()) {
    if (i < skipUntil) continue;
    if (ch === "\\" && isAsciiPunctuation(afterOpen[i + 1])) {
      rawLabel += `\\${afterOpen[i + 1] as string}`;
      skipUntil = i + 2;
      continue;
    }
    if (ch === "[") return undefined;
    if (ch === "]") {
      closeOffset = i;
      break;
    }
    rawLabel += ch;
  }
  const colonPos = openBracket + 1 + closeOffset + 1;
  if (closeOffset === -1 || firstLine[colonPos] !== ":") return undefined;
  const normalizedLabel = normalizeReferenceLabel(rawLabel);
  if (!normalizedLabel) return undefined;

  let afterColon = firstLine.slice(colonPos + 1).trim();
  let consumedIdx = startIdx;
  if (afterColon === "") {
    const nextLine = lines[startIdx + 1];
    if (nextLine === undefined || nextLine.trim() === "") return undefined;
    afterColon = nextLine.trim();
    consumedIdx = startIdx + 1;
  }
  const dest = parseLinkDestination(afterColon, 0);
  if (!dest) return undefined;
  const tail = afterColon.slice(dest.endIndex);
  if (tail !== "") {
    if (!/^[ \t]/u.test(tail)) return undefined;
    const title = skipOptionalTitle(tail, 0);
    if (!title || tail.slice(title.endIndex) !== "") return undefined;
  } else {
    const nextLine = lines[consumedIdx + 1];
    if (nextLine !== undefined) {
      const title = skipOptionalTitle(nextLine, 0);
      if (title && nextLine.slice(title.endIndex).trim() === "") {
        consumedIdx += 1;
      }
    }
  }
  return { label: normalizedLabel, destination: dest.destination, nextIdx: consumedIdx + 1 };
}

function findCodeSpanEnd(text: string, start: number): { endIndex: number; tickCount: number } | undefined {
  const openRun = (/^`+/u.exec(text.slice(start)) as RegExpExecArray)[0];
  const bodyStart = start + openRun.length;
  for (const match of text.slice(bodyStart).matchAll(/`+/gu)) {
    if (match[0].length === openRun.length) {
      return { endIndex: bodyStart + match.index + openRun.length, tickCount: openRun.length };
    }
  }
  return undefined;
}

function skipEscapeOrCodeSpan(text: string, pos: number): number | undefined {
  const ch = text[pos];
  if (ch === "\\" && isAsciiPunctuation(text[pos + 1])) return pos + 2;
  if (ch !== "`") return undefined;
  const span = findCodeSpanEnd(text, pos);
  if (span) return span.endIndex;
  return pos + (/^`+/u.exec(text.slice(pos)) as RegExpExecArray)[0].length;
}

function walkUnescapedInline(text: string, start: number, visit: (pos: number, ch: string) => number | "stop"): void {
  let skipUntil = start;
  for (const [pos, ch] of text.split("").entries()) {
    if (pos < skipUntil) continue;
    const skipped = skipEscapeOrCodeSpan(text, pos);
    if (skipped !== undefined) {
      skipUntil = skipped;
      continue;
    }
    const next = visit(pos, ch);
    if (next === "stop") break;
    skipUntil = next;
  }
}

function findMatchingBracket(text: string, openPos: number): number | undefined {
  let depth = 1;
  let found: number | undefined;
  walkUnescapedInline(text, openPos + 1, (pos, ch) => {
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        found = pos;
        return "stop";
      }
    }
    return 0;
  });
  return found;
}

function parseInlineParenDestination(
  text: string,
  openParenPos: number,
): { destination: string; endIndex: number } | undefined {
  const pos = skipWs(text, openParenPos + 1);
  const dest = parseLinkDestination(text, pos);
  if (!dest) return undefined;
  let tail = skipWs(text, dest.endIndex);
  if (text[tail] !== ")") {
    const title = skipOptionalTitle(text, tail);
    if (!title) return undefined;
    tail = skipWs(text, title.endIndex);
  }
  if (text[tail] !== ")") return undefined;
  return { destination: dest.destination, endIndex: tail };
}

function countLinesBefore(text: string, index: number): number {
  return text.slice(0, index).split("\n").length - 1;
}

function emitBracketLink(params: {
  isImage: boolean;
  kind: "inline" | "reference";
  rawTarget: string;
  label: string;
  line: number;
  definitions: ReadonlyMap<string, string>;
  links: MarkdownLink[];
}): boolean {
  if (!params.isImage) {
    const inner: MarkdownLink[] = [];
    scanInlineText(params.label, params.line, params.definitions, inner, false);
    if (inner.some((item) => item.kind !== "image")) return false;
    params.links.push(...inner);
  } else {
    scanInlineText(params.label, params.line, params.definitions, params.links, true);
  }
  params.links.push({
    kind: params.isImage ? "image" : params.kind,
    rawTarget: params.rawTarget,
    label: params.label,
    line: params.line,
  });
  return true;
}

function scanInlineText(
  text: string,
  baseLine: number,
  definitions: ReadonlyMap<string, string>,
  links: MarkdownLink[],
  imagesOnly = false,
): void {
  walkUnescapedInline(text, 0, (pos, ch) => {
    if (!imagesOnly && ch === "[" && text[pos + 1] === "[") {
      const lineEnd = text.indexOf("\n", pos + 2);
      const sameLine = lineEnd === -1 ? text.slice(pos + 2) : text.slice(pos + 2, lineEnd);
      const relClose = sameLine.indexOf("]]");
      if (relClose !== -1) {
        const inner = sameLine.slice(0, relClose);
        if (!inner.includes("[") && !inner.includes("]")) {
          const line = baseLine + countLinesBefore(text, pos);
          links.push({ kind: "wikilink", rawTarget: inner, label: inner, line });
          return pos + 2 + relClose + 2;
        }
      }
    }
    const isImage = ch === "!" && text[pos + 1] === "[";
    if (!isImage && (imagesOnly || ch !== "[")) return 0;
    const openPos = isImage ? pos + 1 : pos;
    const closePos = findMatchingBracket(text, openPos);
    if (closePos === undefined) return 0;
    const label = text.slice(openPos + 1, closePos);
    const line = baseLine + countLinesBefore(text, pos);
    const afterBracket = closePos + 1;

    if (text[afterBracket] === "(") {
      const parsed = parseInlineParenDestination(text, afterBracket);
      if (
        parsed &&
        emitBracketLink({ isImage, kind: "inline", rawTarget: parsed.destination, label, line, definitions, links })
      ) {
        return parsed.endIndex;
      }
    }

    if (text[afterBracket] === "[") {
      const refClose = findMatchingBracket(text, afterBracket);
      if (refClose !== undefined) {
        const rawRef = text.slice(afterBracket + 1, refClose);
        const lookupKey = normalizeReferenceLabel(rawRef === "" ? label : rawRef);
        const resolved = definitions.get(lookupKey);
        if (
          resolved !== undefined &&
          emitBracketLink({ isImage, kind: "reference", rawTarget: resolved, label, line, definitions, links })
        ) {
          return refClose;
        }
      }
    }

    const shortcutKey = normalizeReferenceLabel(label);
    const shortcutDest = definitions.get(shortcutKey);
    if (
      shortcutDest !== undefined &&
      text[afterBracket] !== "(" &&
      text[afterBracket] !== "[" &&
      emitBracketLink({ isImage, kind: "reference", rawTarget: shortcutDest, label, line, definitions, links })
    ) {
      return afterBracket;
    }
    return 0;
  });
}

type ProseSegment = { text: string; startLine: number };
type ActiveFence = FenceState & { quoteDepth: number; indentOffset: number };

function tryOpenBlockFence(
  lineText: string,
  prevWasList: boolean,
  listIndent: number,
  listQuoteDepth: number,
): ActiveFence | undefined {
  const { quoteDepth, rest } = stripBlockquotePrefix(lineText);
  const direct = parseOpeningFence(rest);
  if (direct) return { ...direct, quoteDepth, indentOffset: 0 };
  if (prevWasList && quoteDepth === listQuoteDepth) {
    const spaces = (/^ */u.exec(rest) as RegExpExecArray)[0].length;
    if (spaces >= listIndent) {
      const nested = parseOpeningFence(rest.slice(listIndent));
      if (nested) return { ...nested, quoteDepth, indentOffset: listIndent };
    }
  }
  return undefined;
}

export function parseMarkdown(body: string, bodyStartLine = 1): MarkdownParseResult {
  const normalized = body.replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  const headings: MarkdownHeading[] = [];
  const headingSlugs = new Set<string>();
  const definitions = new Map<string, string>();
  const proseSegments: ProseSegment[] = [];

  let fence: ActiveFence | undefined;
  let prevBlank = true;
  let prevWasList = false;
  let listIndent = 0;
  let listQuoteDepth = 0;
  let nextIdx = 0;

  let currentProse: string[] = [];
  let currentProseStart = bodyStartLine;
  const flushProse = (): void => {
    proseSegments.push({ text: currentProse.join("\n"), startLine: currentProseStart });
    currentProse = [];
  };

  for (const [idx, lineText] of lines.entries()) {
    if (idx < nextIdx) continue;
    const lineNumber = bodyStartLine + idx;

    if (fence) {
      const stripped = stripBlockquotePrefix(lineText);
      if (stripped.quoteDepth < fence.quoteDepth) {
        fence = undefined;
      } else {
        const candidate = stripLeadingIndent(stripped.rest, fence.indentOffset);
        if (isClosingFence(candidate, fence)) {
          prevWasList = fence.indentOffset > 0;
          fence = undefined;
        }
        prevBlank = false;
        continue;
      }
    }

    if (lineText.trim() === "") {
      flushProse();
      prevBlank = true;
      continue;
    }

    const opening = tryOpenBlockFence(lineText, prevWasList, listIndent, listQuoteDepth);
    if (opening) {
      flushProse();
      fence = opening;
      continue;
    }

    if (prevBlank && !prevWasList && isIndentedCodeLine(lineText)) {
      continue;
    }

    const recordHeading = (level: number, rawText: string): void => {
      flushProse();
      const slug = allocateHeadingSlug(rawText, headingSlugs);
      headings.push({ level, text: rawText, slug, line: lineNumber });
      proseSegments.push({ text: rawText, startLine: lineNumber });
      prevBlank = false;
      prevWasList = false;
    };

    const atx = /^ {0,3}(#{1,6})(?:[ \t](.*)|[ \t]*)$/u.exec(lineText);
    if (atx) {
      recordHeading((atx[1] as string).length, (atx[2] ?? "").replace(/[ \t]#+[ \t]*$/u, "").trim());
      continue;
    }

    const refDef = parseReferenceDefinitionAt(lines, idx);
    if (refDef) {
      flushProse();
      if (!definitions.has(refDef.label)) {
        definitions.set(refDef.label, refDef.destination);
      }
      prevBlank = false;
      prevWasList = false;
      nextIdx = refDef.nextIdx;
      continue;
    }

    const nextLine = lines[idx + 1];
    const isPlainParagraphLine =
      !isListItemLine(lineText) && !/^ {0,3}>/u.test(lineText) && !/^ {0,3}(?:[-*_][ \t]*){3,}$/u.test(lineText);
    if (isPlainParagraphLine && nextLine?.match(/^ {0,3}(=+|-+)[ \t]*$/u)) {
      recordHeading(nextLine.trim()[0] === "=" ? 1 : 2, lineText.trim());
      nextIdx = idx + 2;
      continue;
    }

    if (currentProse.length === 0) currentProseStart = lineNumber;
    currentProse.push(lineText);
    const bq = stripBlockquotePrefix(lineText);
    const markerIndent = listMarkerIndent(bq.rest);
    if (markerIndent !== undefined) {
      prevWasList = true;
      listIndent = markerIndent;
      listQuoteDepth = bq.quoteDepth;
    } else {
      prevWasList = prevWasList && bq.quoteDepth === listQuoteDepth && /^ {2,}/u.test(bq.rest);
    }
    prevBlank = false;
  }
  flushProse();

  const links: MarkdownLink[] = [];
  for (const segment of proseSegments) {
    scanInlineText(segment.text, segment.startLine, definitions, links);
  }
  return { headings, headingSlugs, links, definitions };
}
