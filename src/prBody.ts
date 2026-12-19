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

type BodyLine = { index: number; line: string };
type Heading = BodyLine & { level: number; title: string };
type Fence = { char: string; length: number; rest: string };

const HEADING = /^(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/u;
const FENCE_CHARS = ["`", "~"];

function fenceOf(line: string): Fence | undefined {
  const trimmed = line.trimStart();
  const char = trimmed.charAt(0);
  if (!FENCE_CHARS.includes(char)) return undefined;
  let length = 0;
  for (const ch of trimmed) {
    if (ch !== char) break;
    length += 1;
  }
  if (length < 3) return undefined;
  return { char, length, rest: trimmed.slice(length) };
}

function linesOutsideFences(lines: readonly string[]): BodyLine[] {
  const kept: BodyLine[] = [];
  let fence: Fence | undefined;
  lines.forEach((line, index) => {
    const marker = fenceOf(line);
    if (fence === undefined) {
      if (marker !== undefined) fence = marker;
      else kept.push({ index, line });
      return;
    }
    if (
      marker !== undefined &&
      marker.char === fence.char &&
      marker.length >= fence.length &&
      marker.rest.trim().length === 0
    ) {
      fence = undefined;
    }
  });
  return kept;
}

function headingsOf(lines: readonly BodyLine[]): Heading[] {
  return lines.flatMap((entry) => {
    const match = HEADING.exec(entry.line);
    if (!match?.[1] || !match[2]) return [];
    return [{ ...entry, level: match[1].length, title: match[2] }];
  });
}

export function prBodyFromEvent(env: Record<string, string | undefined>): string | undefined {
  if (env.GITHUB_EVENT_NAME !== "pull_request") return undefined;
  const parsed = asObject(JSON.parse(readFileSync(env.GITHUB_EVENT_PATH as string, "utf8")));
  const pr = asObject(parsed?.pull_request);
  return typeof pr?.body === "string" ? pr.body : "";
}

export function validatePrBody(body: string): PrBodyValidation {
  const cleaned = body.replace(/<!--[\s\S]*?-->/gu, "");
  const lines = cleaned.split(/\r?\n/u);
  const headings = headingsOf(linesOutsideFences(lines));
  const missing: PrBodySection[] = [];
  PR_BODY_REQUIRED_SECTIONS.forEach((section) => {
    const position = headings.findIndex((heading) => heading.title.toLowerCase() === section.toLowerCase());
    const heading = headings[position];
    const next = headings.slice(position + 1).find((candidate) => candidate.level <= (heading?.level ?? 0));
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
