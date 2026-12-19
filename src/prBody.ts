import { readFileSync } from "node:fs";
import { asObject } from "./json.ts";

const PR_BODY_REQUIRED_SECTIONS = [
  "Summary",
  "Agent's choices for review",
  "Evidence",
  "Merge Danger",
  "Rule conflict",
] as const;

type PrBodySection = (typeof PR_BODY_REQUIRED_SECTIONS)[number];
export type PrBodyValidation = { ok: true } | { ok: false; missing: PrBodySection[] };

type Heading = { index: number; level: number; title: string; line: string };
type Fence = { char: string; length: number; rest: string };

function isBlank(text: string): boolean {
  for (const ch of text) {
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function headingOf(line: string, index: number): Heading[] {
  let cursor = 0;
  while (line[cursor] === " ") cursor += 1;
  if (cursor > 3) return [];
  const hashStart = cursor;
  while (line[cursor] === "#") cursor += 1;
  const level = cursor - hashStart;
  if (level === 0) return [];
  if (line[cursor] !== " " && line[cursor] !== "\t") return [];
  while (line[cursor] === " " || line[cursor] === "\t") cursor += 1;
  let end = line.length;
  while (line[end - 1] === " " || line[end - 1] === "\t") end -= 1;
  let closingHashes = end;
  while (line[closingHashes - 1] === "#") closingHashes -= 1;
  if (line[closingHashes - 1] === " " || line[closingHashes - 1] === "\t") {
    end = closingHashes;
    while (line[end - 1] === " " || line[end - 1] === "\t") end -= 1;
  }
  return [{ index, level, title: line.slice(cursor, end), line }];
}

function fenceOf(line: string): Fence | undefined {
  let indent = 0;
  while (line[indent] === " ") indent += 1;
  if (indent > 3) return undefined;
  const trimmed = line.slice(indent);
  const char = trimmed[0];
  if (char !== "`" && char !== "~") return undefined;
  let length = 0;
  while (trimmed[length] === char) length += 1;
  if (length < 3) return undefined;
  return { char, length, rest: trimmed.slice(length) };
}

function closingFence(line: string, fence: Fence): boolean {
  const marker = fenceOf(line);
  return marker !== undefined && marker.char === fence.char && marker.length >= fence.length && isBlank(marker.rest);
}

function stripComments(line: string, inComment: boolean): { text: string; inComment: boolean } {
  let text = "";
  let index = 0;
  if (inComment) {
    const end = line.indexOf("-->", index);
    if (end === -1) return { text, inComment: true };
    index = end + 3;
  }
  for (;;) {
    const start = line.indexOf("<!--", index);
    if (start === -1) {
      text += line.slice(index);
      return { text, inComment: false };
    }
    text += line.slice(index, start);
    const end = line.indexOf("-->", start);
    if (end === -1) return { text, inComment: true };
    index = end + 3;
  }
}

function parseBody(body: string): { lines: string[]; headings: Heading[] } {
  const lines: string[] = [];
  const headings: Heading[] = [];
  let fence: Fence | undefined;
  let inComment = false;
  body
    .replaceAll("\r\n", "\n")
    .split("\n")
    .forEach((raw, index) => {
      if (fence !== undefined) {
        lines.push(raw);
        if (closingFence(raw, fence)) fence = undefined;
        return;
      }
      if (!inComment) {
        const opener = fenceOf(raw);
        if (opener !== undefined) {
          fence = opener;
          lines.push(raw);
          return;
        }
      }
      const stripped = stripComments(raw, inComment);
      inComment = stripped.inComment;
      lines.push(stripped.text);
      headings.push(...headingOf(stripped.text, index));
    });
  return { lines, headings };
}

export function prBodyFromEvent(env: Record<string, string | undefined>): string | undefined {
  if (env.GITHUB_EVENT_NAME !== "pull_request") return undefined;
  const eventPath = env.GITHUB_EVENT_PATH;
  if (!eventPath) throw new Error("GITHUB_EVENT_PATH is missing");
  const parsed = JSON.parse(readFileSync(eventPath, "utf8"));
  const pr = asObject(asObject(parsed)?.pull_request);
  return typeof pr?.body === "string" ? pr.body : "";
}

export function validatePrBody(body: string): PrBodyValidation {
  const { lines, headings } = parseBody(body);
  const missing: PrBodySection[] = [];
  PR_BODY_REQUIRED_SECTIONS.forEach((section) => {
    const position = headings.findIndex(
      (heading) => heading.level === 2 && heading.title.toLowerCase() === section.toLowerCase(),
    );
    const heading = headings[position];
    const next = headings.slice(position + 1).find((candidate) => candidate.level <= 2);
    const end = next?.index ?? lines.length;
    const hasContent =
      heading !== undefined &&
      lines
        .slice(heading.index + 1, end)
        .join("\n")
        .trim().length > 0;
    if (!hasContent) missing.push(section);
  });
  return missing.length > 0 ? { ok: false, missing } : { ok: true };
}
