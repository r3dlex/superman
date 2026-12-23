import { parseJsonObject } from "../json.ts";

export type ScannedComment = {
  line: number;
  column: number;
  text: string;
  beforeCode: boolean;
};

const STRING_OR_COMMENT_TO_LINE_BREAK = /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu;
const STRING_OR_COMMENT_TO_LINE_FEED = /"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu;
const MULTILINE_STRING_OR_COMMENT_TO_LINE_FEED = /"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*.*?\*\//gsu;
const STRING_OR_TRAILING_COMMA = /"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/gu;
const MULTILINE_STRING_OR_TRAILING_COMMA_WITH_SPACE = /"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/gsu;

function blankComments(raw: string, stringOrComment: RegExp): string {
  return raw.replace(stringOrComment, (token) => (token.startsWith('"') ? token : " "));
}

function dropTrailingCommas(raw: string, stringOrTrailingComma: RegExp): string {
  return raw.replace(stringOrTrailingComma, (token) => (token.startsWith(",") ? "" : token));
}

export function stripJsoncComments(raw: string): string {
  return dropTrailingCommas(blankComments(raw, STRING_OR_COMMENT_TO_LINE_BREAK), STRING_OR_TRAILING_COMMA);
}

export function stripJsoncCommentsToLineFeed(raw: string): string {
  return dropTrailingCommas(blankComments(raw, STRING_OR_COMMENT_TO_LINE_FEED), STRING_OR_TRAILING_COMMA);
}

export function parseJsoncObject(raw: string): Record<string, unknown> | undefined {
  const withoutComments = blankComments(raw, MULTILINE_STRING_OR_COMMENT_TO_LINE_FEED);
  return parseJsonObject(dropTrailingCommas(withoutComments, MULTILINE_STRING_OR_TRAILING_COMMA_WITH_SPACE));
}

export function withoutBom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function positionAt(text: string, offset: number): { line: number; column: number } {
  const lines = text.slice(0, offset).split(/\r\n|\n|\r/u);
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
}

function assertJsonSyntax(stripped: string): void {
  try {
    JSON.parse(stripped.replace(/(?<![[{,][ \t\r\n]*),(?=[ \t\r\n]*[\]}])/gu, ""));
  } catch {
    throw new Error("Invalid JSON syntax");
  }
}

export function scanJsonComments(text: string): ScannedComment[] {
  const source = withoutBom(text);
  const comments: ScannedComment[] = [];
  let beforeCode = true;
  let lastEnd = 0;
  const stripped = source.replace(STRING_OR_COMMENT_TO_LINE_BREAK, (token: string, offset: number) => {
    if (/\S/u.test(source.slice(lastEnd, offset))) beforeCode = false;
    lastEnd = offset + token.length;
    if (token.startsWith('"')) {
      beforeCode = false;
      return token;
    }
    comments.push({ ...positionAt(source, offset), text: token, beforeCode });
    return " ";
  });
  assertJsonSyntax(stripped);
  return comments;
}
