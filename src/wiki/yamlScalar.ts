import type { YamlScalar, YamlValue } from "./types.ts";

export class YamlSyntaxError extends Error {
  readonly line: number;
  readonly column: number;
  constructor(message: string, line: number, column: number) {
    super(message);
    this.line = line;
    this.column = column;
  }
}

export function resolveTagUri(
  rawTag: string,
  tagHandles: ReadonlyMap<string, string>,
  line: number,
  column: number,
): string {
  if (rawTag === "!") return "!";
  if (rawTag.startsWith("!<")) return rawTag.slice(2, -1);
  const namedHandle = /^(![A-Za-z0-9-]+!)(.+)/u.exec(rawTag);
  if (namedHandle) {
    const handle = namedHandle[1] as string;
    const suffix = namedHandle[2] as string;
    const prefix = tagHandles.get(handle);
    if (prefix === undefined) {
      throw new YamlSyntaxError(`undefined tag handle "${handle}"`, line, column);
    }
    return `${prefix}${suffix}`;
  }
  if (rawTag.startsWith("!!")) {
    const secondaryPrefix = tagHandles.get("!!") ?? "tag:yaml.org,2002:";
    return `${secondaryPrefix}${rawTag.slice(2)}`;
  }
  const primaryPrefix = tagHandles.get("!");
  return primaryPrefix ? `${primaryPrefix}${rawTag.slice(1)}` : rawTag;
}

export function isUnsafeYamlTag(resolvedTag: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(resolvedTag);
  } catch {
    return true;
  }
  const tag = decoded.toLowerCase();
  const unsafeBareLang = /^(?:!!?|tag:yaml\.org,2002:)(?:js|javascript|python|ruby|php|perl|javax|java)(?:!|$)/u;
  const unsafeLangPath = /(?:^|[:/!])(?:js|javascript|python|ruby|php|perl|javax|java)[/:.]/u;
  const unsafeKeyword =
    /^(?:!!?|tag:yaml\.org,2002:)(?:exec|eval|function|regexp|undefined|object\/(?:apply|new|construct))(?:[/:.!]|$)/u;
  return unsafeBareLang.test(tag) || unsafeLangPath.test(tag) || unsafeKeyword.test(tag);
}

function isYamlNullText(raw: string): boolean {
  return raw === "" || raw === "null" || raw === "Null" || raw === "NULL" || raw === "~";
}

function parseYamlBool(raw: string): boolean | undefined {
  if (raw === "true" || raw === "True" || raw === "TRUE") return true;
  if (raw === "false" || raw === "False" || raw === "FALSE") return false;
  return undefined;
}

function parseYamlInt(raw: string): number | undefined {
  if (/^[-+]?[0-9]+$/u.test(raw)) return Number.parseInt(raw, 10);
  if (/^0o[0-7]+$/u.test(raw)) return Number.parseInt(raw.slice(2), 8);
  if (/^0x[0-9a-fA-F]+$/u.test(raw)) return Number.parseInt(raw, 16);
  return undefined;
}

function parseYamlFloat(raw: string): number | undefined {
  if (/^\+?(?:\.inf|\.Inf|\.INF)$/u.test(raw)) return Number.POSITIVE_INFINITY;
  if (/^-(?:\.inf|\.Inf|\.INF)$/u.test(raw)) return Number.NEGATIVE_INFINITY;
  if (/^(?:\.nan|\.NaN|\.NAN)$/u.test(raw)) return Number.NaN;
  if (/^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/u.test(raw)) {
    return Number(raw);
  }
  return undefined;
}

function resolvePlainScalar(raw: string): YamlScalar {
  if (isYamlNullText(raw)) return null;
  const boolVal = parseYamlBool(raw);
  if (boolVal !== undefined) return boolVal;
  const intVal = parseYamlInt(raw);
  if (intVal !== undefined) return intVal;
  const floatVal = parseYamlFloat(raw);
  if (floatVal !== undefined) return floatVal;
  return raw;
}

export function applyScalarTag(
  raw: string,
  quoted: boolean,
  rawTag: string | undefined,
  resolvedTag: string | undefined,
  line: number,
  column: number,
): YamlScalar {
  if (resolvedTag === "!" || resolvedTag === "tag:yaml.org,2002:str") return raw;
  if (resolvedTag === "tag:yaml.org,2002:null") {
    if (isYamlNullText(raw)) return null;
    throw new YamlSyntaxError(`invalid !!null scalar "${raw}"`, line, column);
  }
  if (resolvedTag === "tag:yaml.org,2002:bool") {
    const parsed = parseYamlBool(raw);
    if (parsed !== undefined) return parsed;
    throw new YamlSyntaxError(`invalid !!bool scalar "${raw}"`, line, column);
  }
  if (resolvedTag === "tag:yaml.org,2002:int") {
    const parsed = parseYamlInt(raw);
    if (parsed !== undefined) return parsed;
    throw new YamlSyntaxError(`invalid !!int scalar "${raw}"`, line, column);
  }
  if (resolvedTag === "tag:yaml.org,2002:float") {
    const parsed = parseYamlFloat(raw);
    if (parsed !== undefined) return parsed;
    throw new YamlSyntaxError(`invalid !!float scalar "${raw}"`, line, column);
  }
  if (resolvedTag === "tag:yaml.org,2002:seq" || resolvedTag === "tag:yaml.org,2002:map") {
    throw new YamlSyntaxError(`collection tag ${rawTag} cannot apply to scalar`, line, column);
  }
  return quoted ? raw : resolvePlainScalar(raw);
}

export function validateCollectionTag(
  kind: "seq" | "map",
  rawTag: string | undefined,
  resolvedTag: string | undefined,
  line: number,
  column: number,
): void {
  const scalarTags = new Set<string | undefined>([
    "tag:yaml.org,2002:str",
    "tag:yaml.org,2002:null",
    "tag:yaml.org,2002:bool",
    "tag:yaml.org,2002:int",
    "tag:yaml.org,2002:float",
  ]);
  if (scalarTags.has(resolvedTag)) {
    throw new YamlSyntaxError(`scalar tag ${rawTag} cannot apply to ${kind}`, line, column);
  }
  if (kind === "seq" && resolvedTag === "tag:yaml.org,2002:map") {
    throw new YamlSyntaxError(`tag ${rawTag} does not match sequence`, line, column);
  }
  if (kind === "map" && resolvedTag === "tag:yaml.org,2002:seq") {
    throw new YamlSyntaxError(`tag ${rawTag} does not match mapping`, line, column);
  }
}

function decodeHexEscape(
  source: string,
  index: number,
  digits: number,
  line: number,
  column: number,
): { char: string; nextIndex: number } {
  const hex = source.slice(index, index + digits);
  if (hex.length !== digits || !/^[0-9a-fA-F]+$/u.test(hex)) {
    throw new YamlSyntaxError(`invalid hex escape sequence "\\${source[index - 1]}${hex}"`, line, column);
  }
  const codePoint = Number.parseInt(hex, 16);
  if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
    throw new YamlSyntaxError(`out-of-range Unicode escape "\\U${hex}"`, line, column);
  }
  return { char: String.fromCodePoint(codePoint), nextIndex: index + digits };
}

function simpleEscapeMap(): Readonly<Record<string, string>> {
  return {
    "0": "\u0000",
    a: "\u0007",
    b: "\b",
    t: "\t",
    "\t": "\t",
    n: "\n",
    v: "\u000b",
    f: "\f",
    r: "\r",
    e: "\u001b",
    " ": " ",
    '"': '"',
    "/": "/",
    "\\": "\\",
    N: "\u0085",
    _: "\u00a0",
    L: "\u2028",
    P: "\u2029",
  };
}

export function trimHorizontalEnd(text: string): string {
  for (let end = text.length; text[end - 1] !== undefined; end -= 1) {
    const ch = text[end - 1];
    if (ch !== " " && ch !== "\t") return text.slice(0, end);
  }
  return "";
}

export function trimHorizontalStart(text: string): string {
  for (let start = 0; text[start] !== undefined; start += 1) {
    const ch = text[start];
    if (ch !== " " && ch !== "\t") return text.slice(start);
  }
  return "";
}

function foldQuotedBreak(source: string, start: number): { text: string; nextIndex: number; linesAdded: number } {
  const re = /(?:\n[ \t]*)+/uy;
  re.lastIndex = start;
  const match = (re.exec(source) as RegExpExecArray)[0];
  const breaks = match.split("\n").length - 1;
  const text = breaks === 1 ? " " : "\n".repeat(breaks - 1);
  return { text, nextIndex: re.lastIndex, linesAdded: breaks };
}

type QuotedStep =
  { kind: "done"; endIndex: number } | { kind: "append"; text: string; nextPos: number; linesAdded: number };

function readQuotedScalar(
  source: string,
  start: number,
  startLine: number,
  label: "double" | "single",
  step: (ch: string, pos: number, line: number) => QuotedStep | undefined,
): { value: string; endIndex: number; endLine: number } {
  let skipUntil = 0;
  let line = startLine;
  const parts: string[] = [];
  let seg = "";
  for (let pos = start + 1; source[pos] !== undefined; pos += 1) {
    if (pos < skipUntil) continue;
    const ch = source[pos] as string;
    const handled = step(ch, pos, line);
    if (handled) {
      if (handled.kind === "done")
        return { value: `${parts.join("")}${seg}`, endIndex: handled.endIndex, endLine: line };
      parts.push(seg, handled.text);
      seg = "";
      skipUntil = handled.nextPos;
      line += handled.linesAdded;
      continue;
    }
    if (ch === "\n") {
      const folded = foldQuotedBreak(source, pos);
      parts.push(trimHorizontalEnd(seg), folded.text);
      seg = "";
      skipUntil = folded.nextIndex;
      line += folded.linesAdded;
      continue;
    }
    seg += ch;
  }
  throw new YamlSyntaxError(`unterminated ${label}-quoted scalar`, startLine, 1);
}

export function readDoubleQuotedScalar(
  source: string,
  start: number,
  startLine: number,
): { value: string; endIndex: number; endLine: number } {
  const escapes = simpleEscapeMap();
  return readQuotedScalar(source, start, startLine, "double", (ch, pos, line) => {
    if (ch === '"') return { kind: "done", endIndex: pos + 1 };
    if (ch !== "\\") return undefined;
    const next = source[pos + 1];
    if (next === undefined) throw new YamlSyntaxError("unterminated double-quoted scalar", startLine, 1);
    if (next === "\n") {
      const folded = foldQuotedBreak(source, pos + 1);
      return {
        kind: "append",
        text: "\n".repeat(folded.linesAdded - 1),
        nextPos: folded.nextIndex,
        linesAdded: folded.linesAdded,
      };
    }
    if (Object.hasOwn(escapes, next)) {
      return { kind: "append", text: escapes[next] as string, nextPos: pos + 2, linesAdded: 0 };
    }
    if (next === "x" || next === "u" || next === "U") {
      const digits = next === "x" ? 2 : next === "u" ? 4 : 8;
      const decoded = decodeHexEscape(source, pos + 2, digits, line, 1);
      return { kind: "append", text: decoded.char, nextPos: decoded.nextIndex, linesAdded: 0 };
    }
    throw new YamlSyntaxError(`invalid escape sequence "\\${next}"`, line, 1);
  });
}

export function readSingleQuotedScalar(
  source: string,
  start: number,
  startLine: number,
): { value: string; endIndex: number; endLine: number } {
  return readQuotedScalar(source, start, startLine, "single", (ch, pos) => {
    if (ch !== "'") return undefined;
    if (source[pos + 1] === "'") return { kind: "append", text: "'", nextPos: pos + 2, linesAdded: 0 };
    return { kind: "done", endIndex: pos + 1 };
  });
}

export type BlockScalarHeader = {
  style: "|" | ">";
  chomp: "clip" | "strip" | "keep";
  explicitIndent: number | undefined;
};

export function parseBlockScalarHeader(rawHeader: string, line: number): BlockScalarHeader {
  const match = /^([|>])(?:([1-9])([+-])?|([+-])([1-9])?)?(.*)/u.exec(rawHeader) as RegExpExecArray;
  const rawTrailing = match[6] ?? "";
  const trailing = rawTrailing.trimStart();
  if (trailing !== "" && !trailing.startsWith("#")) {
    throw new YamlSyntaxError(`unexpected trailing text in block scalar header "${rawHeader}"`, line, 1);
  }
  if (trailing.startsWith("#") && !/^[ \t]/u.test(rawTrailing)) {
    throw new YamlSyntaxError("comment after block scalar header requires preceding whitespace", line, 1);
  }
  const style = match[1] as "|" | ">";
  const indentDigits = match[2] ?? match[5];
  const chompChar = match[3] ?? match[4];
  const chomp = chompChar === "-" ? "strip" : chompChar === "+" ? "keep" : "clip";
  return {
    style,
    chomp,
    explicitIndent: indentDigits === undefined ? undefined : Number.parseInt(indentDigits, 10),
  };
}

function countLeadingSpaces(lineText: string): number {
  return (/^ */u.exec(lineText) as RegExpExecArray)[0].length;
}

function foldBlockLines(contentLines: readonly string[]): string {
  let out = "";
  let prevIndented: boolean | undefined;
  let emptyCount = 0;
  for (const current of contentLines) {
    if (current === "") {
      emptyCount += 1;
      continue;
    }
    const curIndented = current[0] === " " || current[0] === "\t";
    if (prevIndented === undefined) {
      out += "\n".repeat(emptyCount);
    } else if (prevIndented || curIndented) {
      out += "\n".repeat(emptyCount + 1);
    } else {
      out += emptyCount === 0 ? " " : "\n".repeat(emptyCount);
    }
    out += current;
    prevIndented = curIndented;
    emptyCount = 0;
  }
  return out;
}

export function readBlockScalar(
  lines: readonly string[],
  startLineIdx: number,
  header: BlockScalarHeader,
  parentIndent: number,
  baseLineNumber: number,
): { value: string; nextLineIdx: number } {
  let contentIndent =
    header.explicitIndent === undefined ? undefined : Math.max(0, parentIndent) + header.explicitIndent;
  let maxLeadingEmpty = 0;
  const rawCollected: string[] = [];
  let idx = startLineIdx;

  for (const [offset, lineText] of lines.slice(startLineIdx).entries()) {
    const curIdx = startLineIdx + offset;
    const spaces = countLeadingSpaces(lineText);
    const isEmpty = lineText.slice(spaces) === "";
    if (isEmpty) {
      maxLeadingEmpty = Math.max(maxLeadingEmpty, spaces);
      rawCollected.push(lineText);
      idx = curIdx + 1;
      continue;
    }
    if (contentIndent === undefined) {
      if (spaces <= parentIndent) break;
      if (maxLeadingEmpty > spaces) {
        throw new YamlSyntaxError("blank line indented past block scalar content", baseLineNumber + curIdx, 1);
      }
      contentIndent = spaces;
    }
    if (spaces < contentIndent) break;
    rawCollected.push(lineText);
    idx = curIdx + 1;
  }

  const effectiveIndent = contentIndent ?? Math.max(0, parentIndent) + 1;
  const stripped = rawCollected.map((entry) => entry.slice(effectiveIndent));

  let trailingEmpty = 0;
  for (const entry of [...stripped].reverse()) {
    if (entry !== "") break;
    trailingEmpty += 1;
  }
  const core = stripped.slice(0, stripped.length - trailingEmpty);
  if (core.length === 0) {
    return { value: header.chomp === "keep" ? "\n".repeat(trailingEmpty) : "", nextLineIdx: idx };
  }
  const body = header.style === "|" ? core.join("\n") : foldBlockLines(core);
  const suffix = header.chomp === "strip" ? "" : header.chomp === "keep" ? "\n".repeat(trailingEmpty + 1) : "\n";
  return { value: `${body}${suffix}`, nextLineIdx: idx };
}

export function canonicalMappingKey(key: YamlValue, line: number): string {
  if (key === null) throw new YamlSyntaxError("null or empty mapping key is ambiguous", line, 1);
  if (typeof key === "object") throw new YamlSyntaxError("non-scalar mapping key is not allowed", line, 1);
  return String(key);
}
