// One normalizer for the configured push remote: the forms Git accepts for
// github.com, reduced to `owner/repo`. `doctor` and `pr open` must agree on the
// comparison, so the rule lives here once.

export function normalizeRemote(url: string): string {
  return url
    .trim()
    .split(/\r?\n/u)[0]
    .replace(/^git@github\.com:/u, "")
    .replace(/^ssh:\/\/git@github\.com\//u, "")
    .replace(/^https?:\/\/[^@/]+@github\.com\//u, "")
    .replace(/^https?:\/\/github\.com\//u, "")
    .replace(/\.git$/u, "")
    .toLowerCase();
}

export function parseHttpsRemoteUrl(raw: string): URL | undefined {
  const trimmed = raw.trim();
  if (/[\r\n]/u.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined;
  return parsed;
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
