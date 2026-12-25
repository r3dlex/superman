import { readFileSync } from "node:fs";
import { asObject } from "./core/json.ts";

const PR_BODY_REQUIRED_SECTIONS = [
  "Summary",
  "Agent's choices for review",
  "Evidence",
  "Merge Danger",
  "Rule conflict",
] as const;

type PrBodySection = (typeof PR_BODY_REQUIRED_SECTIONS)[number];
export type PrBodyValidation = { ok: true } | { ok: false; missing: PrBodySection[] };

export type BodySection = { visible: string[]; written: string[]; followed: boolean };

type Heading = { index: number; level: number; title: string; line: string };
type ParsedBody = { written: string[]; lines: string[]; headings: Heading[] };
type Fence = { char: string; length: number; rest: string };

function isBlank(text: string): boolean {
  for (const ch of text) {
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function headingOf(line: string, index: number): Heading[] {
  const content = line.trimStart();
  const indent = line.length - content.length;
  if (indent > 3) return [];
  if (content[0] !== "#") return [];
  let level = 1;
  if (content[1] === "#") level = 2;
  const separator = content[level];
  if (separator === undefined) return [{ index, level, title: "", line }];
  if (separator !== " " && separator !== "\t") return [];
  const titleText = content
    .slice(level + 1)
    .trimStart()
    .trimEnd();
  let title = titleText;
  let end = titleText.length;
  for (const ch of Array.from(titleText).reverse()) {
    if (ch !== "#") break;
    end -= 1;
  }
  if (titleText[end - 1] === " " || titleText[end - 1] === "\t") {
    title = titleText.slice(0, end - 1).trimEnd();
  }
  return [{ index, level, title, line }];
}

function fenceOf(line: string): Fence | undefined {
  const trimmed = line.trimStart();
  const indent = line.length - trimmed.length;
  if (indent > 3) return undefined;
  const char = trimmed[0];
  if (char !== "`" && char !== "~") return undefined;
  let length = 0;
  for (const ch of trimmed) {
    if (ch !== char) break;
    length += 1;
  }
  if (length < 3) return undefined;
  return { char, length, rest: trimmed.slice(length) };
}

function closingFence(line: string, fence: Fence): boolean {
  const marker = fenceOf(line);
  return marker !== undefined && marker.char === fence.char && marker.length >= fence.length && isBlank(marker.rest);
}

function stripRemaining(rest: string, text: string): { text: string; inComment: boolean } {
  const parts = rest.split("<!--");
  const before = parts.shift() ?? "";
  if (parts.length === 0) return { text: text + before, inComment: false };
  const afterOpen = parts.join("<!--");
  const closes = afterOpen.split("-->");
  if (closes.length < 2) return { text: text + before, inComment: true };
  closes.shift();
  return stripRemaining(closes.join("-->"), text + before);
}

function stripComments(line: string, inComment: boolean): { text: string; inComment: boolean } {
  if (!inComment) return stripRemaining(line, "");
  const parts = line.split("-->");
  if (parts.length < 2) return { text: "", inComment: true };
  parts.shift();
  return stripRemaining(parts.join("-->"), "");
}

function parseBody(body: string): ParsedBody {
  const written: string[] = [];
  const lines: string[] = [];
  const headings: Heading[] = [];
  let fence: Fence | undefined;
  let inComment = false;
  body
    .replaceAll("\r\n", "\n")
    .split("\n")
    .forEach((raw, index) => {
      written.push(raw);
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
  return { written, lines, headings };
}

function sectionsTitled({ written, lines, headings }: ParsedBody, title: string): BodySection[] {
  return headings.flatMap((heading, position) => {
    if (heading.level !== 2 || heading.title.toLowerCase() !== title.toLowerCase()) return [];
    const next = headings[position + 1];
    const range = [heading.index + 1, next?.index] as const;
    return [{ visible: lines.slice(...range), written: written.slice(...range), followed: next !== undefined }];
  });
}

export function bodySections(body: string, title: string): BodySection[] {
  return sectionsTitled(parseBody(body), title);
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
  const parsed = parseBody(body);
  const missing = PR_BODY_REQUIRED_SECTIONS.filter((title) => {
    const [section] = sectionsTitled(parsed, title);
    return section === undefined || section.visible.join("\n").trim().length === 0;
  });
  return missing.length > 0 ? { ok: false, missing } : { ok: true };
}
