export const DEFAULT_COMMENT_BASELINE_PATH = ".superman/comment-baselines.json";

export type CommentBaseline = {
  exclude: string[];
};

const ALLOWED_TOP_KEYS = new Set(["version", "decision", "exclude", "directives", "counts"]);
const UNSUPPORTED_GLOB_CHARS_RE = /[{}[\]!()|]/u;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isRepoRelativePath(value: string): boolean {
  if (value.includes("\\")) return false;
  return !value.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
}

function isValidExcludePattern(value: string): boolean {
  if (!isRepoRelativePath(value) || UNSUPPORTED_GLOB_CHARS_RE.test(value)) return false;
  return value.split("/").every((segment) => segment === "**" || !segment.includes("**"));
}

function segmentSource(part: string): string {
  return part
    .replace(/[.+^$]/gu, "\\$&")
    .replaceAll("*", "[^/]*")
    .replaceAll("?", "[^/]");
}

function excludePatternSource(pattern: string): string {
  const parts = pattern.split("/");
  return parts
    .map((part, index) => {
      const last = index === parts.length - 1;
      if (part === "**") return last ? "[^/]+(?:/[^/]+)*" : "(?:[^/]+/)*";
      return last ? segmentSource(part) : `${segmentSource(part)}/`;
    })
    .join("");
}

export function matchesExcludePattern(filePath: string, pattern: string): boolean {
  return new RegExp(`^${excludePatternSource(pattern)}$`, "u").test(filePath);
}

export function matchesAnyExclude(filePath: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesExcludePattern(filePath, pattern));
}

function validateExcludeList(rawExclude: unknown): string[] {
  if (!Array.isArray(rawExclude)) throw new Error("Baseline `exclude` must be an array");
  const seen = new Set<string>();
  for (const entry of rawExclude) {
    if (typeof entry !== "string" || !isValidExcludePattern(entry)) {
      throw new Error(`Baseline exclude entry "${String(entry)}" is invalid`);
    }
    if (seen.has(entry)) throw new Error(`Baseline has duplicate exclude entry "${entry}"`);
    seen.add(entry);
  }
  return [...seen];
}

export function parseCommentBaseline(rawText: string): CommentBaseline {
  const parsed: unknown = JSON.parse(rawText);
  if (!isPlainObject(parsed)) throw new Error("Baseline root must be a JSON object");
  const unknownKey = Object.keys(parsed).find((key) => !ALLOWED_TOP_KEYS.has(key));
  if (unknownKey !== undefined) throw new Error(`Baseline has unknown top-level field "${unknownKey}"`);
  if (parsed.version !== 1) throw new Error("Baseline `version` must be 1");
  if (parsed.decision !== undefined && (typeof parsed.decision !== "string" || parsed.decision.trim() === "")) {
    throw new Error("Baseline `decision` must be a non-empty string when present");
  }
  if (!Array.isArray(parsed.directives)) throw new Error("Baseline `directives` must be an array");
  if (!isPlainObject(parsed.counts)) throw new Error("Baseline `counts` must be an object");
  return { exclude: validateExcludeList(parsed.exclude) };
}
