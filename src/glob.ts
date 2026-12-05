import { escapeRegex } from "./remote.ts";

export type MatchOptions = { caseInsensitive?: boolean };

/**
 * The path-glob subset the config's `paths.protected` and `paths.tests`
 * declarations use. A pattern without `/` matches a basename at any depth;
 * a pattern with `/` matches the whole repository-relative path. `**` spans
 * segments (including newlines), `*` stays inside one segment and `?` matches
 * one character. Both pattern and path are NFC-normalized.
 */
function matchesGlob(pattern: string, path: string, options?: MatchOptions): boolean {
  const normalizedPattern = pattern.normalize("NFC");
  const normalized = path.normalize("NFC").replaceAll("\\", "/").replace(/^\.\//u, "");
  const anchored = normalizedPattern.includes("/");
  const source = anchored ? normalized : (normalized.split("/").at(-1) ?? normalized);
  const flags = options?.caseInsensitive ? "iu" : "u";
  return new RegExp(`^${toRegExp(normalizedPattern)}$`, flags).test(source);
}

export function matchesAny(patterns: readonly string[], path: string, options?: MatchOptions): boolean {
  return patterns.some((pattern) => matchesGlob(pattern, path, options));
}

function toRegExp(pattern: string): string {
  let result = "";
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index];
    if (character === "*" && pattern[index + 1] === "*") {
      index += 1;
      if (pattern[index + 1] === "/") {
        index += 1;
        result += "(?:[\\s\\S]*/)?";
      } else {
        result += "[\\s\\S]*";
      }
      continue;
    }
    if (character === "*") {
      result += "[^/]*";
      continue;
    }
    if (character === "?") {
      result += "[^/]";
      continue;
    }
    result += escapeRegex(character);
  }
  return result;
}

/**
 * A configured branch template such as `ticket/{slug}-{nn}` becomes the
 * pattern it describes. Only the documented placeholders are special.
 */
export function branchTemplate(template: string): RegExp {
  const escaped = escapeRegex(template);
  const pattern = escaped.replaceAll("\\{slug\\}", "([A-Za-z0-9._-]+)").replaceAll("\\{nn\\}", "(\\d+)");
  return new RegExp(`^${pattern}$`, "u");
}

export function branchMatches(template: string, branch: string): boolean {
  return branchTemplate(template).test(branch);
}
