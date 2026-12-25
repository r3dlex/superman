import { readFileSync } from "node:fs";
import { canonicalJson } from "./core/canonicalJson.ts";
import { sha256Hex } from "./core/hash.ts";
import { asObject } from "./core/json.ts";

export const VERSION_BUMP_CLASSES = ["major", "minor", "patch", "none"] as const;
export type VersionBumpClass = (typeof VERSION_BUMP_CLASSES)[number];

type ParsedVersionBumpDeclaration = {
  bumpClass: VersionBumpClass;
  rationale: string;
  declarationDigest: string;
};

export type VersionBumpDeclarationResult =
  { ok: true; declaration: ParsedVersionBumpDeclaration } | { ok: false; reason: string };

const EXACT_VERSION_BUMP_PREFIX = "Version-Bump:";
const EXACT_RATIONALE_PREFIX = "Rationale:";
const CONTROL_CHARS = /\p{Cc}/u;
const LIST_ITEM_PREFIX = /^\s*(?:[-*+]|\d+[.)])\s/u;
const BACKTICKED_LIST_VERSION_BUMP = /^\s*(?:[-*+]|\d+[.)])\s+`version-bump[^`]*`/iu;
const VERSION_BUMP_CANDIDATE = /^\s*(?:(?:[-*+>#]|\d+[.)])\s*)*[*_`]*version-bump[*_`]*\s*(?::[*_`]*(.*)|$)/iu;
const RATIONALE_CANDIDATE = /^\s*(?:(?:[-*+>#]|\d+[.)])\s*)*[*_`]*rationale[*_`]*\s*:/iu;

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
type ParsedBody = { written: string[]; lines: string[]; headings: Heading[]; outsideFence: (string | undefined)[] };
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
  const outsideFence: (string | undefined)[] = [];
  let fence: Fence | undefined;
  let inComment = false;
  body
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .forEach((raw, index) => {
      written.push(raw);
      if (fence !== undefined) {
        lines.push(raw);
        outsideFence.push(undefined);
        if (closingFence(raw, fence)) fence = undefined;
        return;
      }
      if (!inComment) {
        const opener = fenceOf(raw);
        if (opener !== undefined) {
          fence = opener;
          lines.push(raw);
          outsideFence.push(undefined);
          return;
        }
      }
      const stripped = stripComments(raw, inComment);
      inComment = stripped.inComment;
      lines.push(stripped.text);
      outsideFence.push(stripped.text);
      headings.push(...headingOf(stripped.text, index));
    });
  return { written, lines, headings, outsideFence };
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

function isVersionBumpClass(value: string): value is VersionBumpClass {
  return (VERSION_BUMP_CLASSES as readonly string[]).includes(value);
}

function maskChoicesSection(
  outsideFence: readonly (string | undefined)[],
  headings: readonly Heading[],
): (string | undefined)[] {
  const masked = [...outsideFence];
  headings.forEach((heading, pos) => {
    if (heading.level === 2 && heading.title.toLowerCase() === "agent's choices for review") {
      masked.fill(undefined, heading.index, headings[pos + 1]?.index);
    }
  });
  return masked;
}

function isVersionBumpCandidate(outsideFence: readonly (string | undefined)[], index: number): boolean {
  const match = outsideFence[index]?.match(VERSION_BUMP_CANDIDATE);
  if (!match) return false;
  const line = outsideFence[index] as string;
  if (!LIST_ITEM_PREFIX.test(line)) return true;
  if (BACKTICKED_LIST_VERSION_BUMP.test(line)) return false;
  const afterColon = (match[1] ?? "").trim();
  if (!/\s/u.test(afterColon)) return true;
  return Boolean(outsideFence[index + 1]?.match(RATIONALE_CANDIDATE));
}

function validateDeclarationFromCandidates(
  masked: readonly (string | undefined)[],
  candidateIndices: readonly number[],
): VersionBumpDeclarationResult {
  if (candidateIndices.length === 0) {
    return { ok: false, reason: "PR body is missing required Version-Bump: major|minor|patch|none declaration" };
  }
  if (candidateIndices.length > 1) {
    return { ok: false, reason: "PR body contains duplicate Version-Bump declarations" };
  }
  const idx = candidateIndices[0] as number;
  const declLine = masked[idx] as string;
  if (!declLine.startsWith(EXACT_VERSION_BUMP_PREFIX)) {
    return {
      ok: false,
      reason: 'Version-Bump declaration must use exact "Version-Bump: major|minor|patch|none" line format',
    };
  }
  const rawClass = declLine.slice(EXACT_VERSION_BUMP_PREFIX.length).trim();
  if (!isVersionBumpClass(rawClass)) {
    return {
      ok: false,
      reason: `invalid Version-Bump class "${rawClass || "(empty)"}"; expected major, minor, patch, or none`,
    };
  }
  const nextLine = masked[idx + 1];
  if (!nextLine?.startsWith(EXACT_RATIONALE_PREFIX)) {
    return {
      ok: false,
      reason: 'Version-Bump declaration must be followed immediately by a "Rationale: <reason>" line',
    };
  }
  const rationale = nextLine.slice(EXACT_RATIONALE_PREFIX.length).trim();
  if (rationale.length === 0) {
    return { ok: false, reason: "Version-Bump Rationale must be non-empty" };
  }
  if (CONTROL_CHARS.test(rationale)) {
    return { ok: false, reason: "Version-Bump Rationale must not contain control characters" };
  }
  if (masked[idx + 2]?.match(RATIONALE_CANDIDATE)) {
    return { ok: false, reason: "Version-Bump declaration contains duplicate Rationale lines" };
  }
  const declarationDigest = sha256Hex(canonicalJson({ bumpClass: rawClass, rationale }));
  return { ok: true, declaration: { bumpClass: rawClass, rationale, declarationDigest } };
}

export function hasVersionBumpDeclarationCandidate(body: string): boolean {
  const { outsideFence, headings } = parseBody(body);
  const masked = maskChoicesSection(outsideFence, headings);
  return masked.some((_, index) => isVersionBumpCandidate(masked, index));
}

export function parseVersionBumpDeclaration(body: string): VersionBumpDeclarationResult {
  const { outsideFence, headings } = parseBody(body);
  const masked = maskChoicesSection(outsideFence, headings);
  const candidateIndices: number[] = [];
  masked.forEach((_, index) => {
    if (isVersionBumpCandidate(masked, index)) candidateIndices.push(index);
  });
  return validateDeclarationFromCandidates(masked, candidateIndices);
}

export function parseReviewVersionBumpDeclaration(body: string): VersionBumpDeclarationResult | undefined {
  const { outsideFence, headings } = parseBody(body);
  const masked = maskChoicesSection(outsideFence, headings);
  const topLevelIndices: number[] = [];
  masked.forEach((line, index) => {
    if (line?.startsWith(EXACT_VERSION_BUMP_PREFIX)) topLevelIndices.push(index);
  });
  if (topLevelIndices.length === 0) return undefined;
  return validateDeclarationFromCandidates(masked, topLevelIndices);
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
