/**
 * The path-glob subset the config's `paths.protected` and `paths.tests`
 * declarations use. A pattern without `/` matches a basename at any depth;
 * a pattern with `/` matches the whole repository-relative path. `**` spans
 * segments, `*` stays inside one segment and `?` matches one character.
 */
function matchesGlob(pattern: string, path: string): boolean {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//u, "");
  const anchored = pattern.includes("/");
  const source = anchored ? normalized : (normalized.split("/").at(-1) ?? normalized);
  return new RegExp(`^${toRegExp(pattern)}$`, "u").test(source);
}

export function matchesAny(patterns: readonly string[], path: string): boolean {
  return patterns.some((pattern) => matchesGlob(pattern, path));
}

function toRegExp(pattern: string): string {
  let result = "";
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index];
    if (character === "*" && pattern[index + 1] === "*") {
      index += 1;
      if (pattern[index + 1] === "/") {
        index += 1;
        result += "(?:.*/)?";
      } else {
        result += ".*";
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
    result += character.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  }
  return result;
}

/**
 * A configured branch template such as `ticket/{slug}-{nn}` becomes the
 * pattern it describes. Only the documented placeholders are special.
 */
export function branchMatches(template: string, branch: string): boolean {
  const escaped = template.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  const pattern = escaped.replaceAll("\\{slug\\}", "[^/]+").replaceAll("\\{nn\\}", "\\d+");
  return new RegExp(`^${pattern}$`, "u").test(branch);
}
