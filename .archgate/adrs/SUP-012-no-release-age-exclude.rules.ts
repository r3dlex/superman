/// <reference path="../rules.d.ts" />

const PACKAGE_JSON = /(?:^|\/)package\.json$/u;
const PNPM_WORKSPACE = /(?:^|\/)pnpm-workspace\.ya?ml$/u;
const NPMRC = /(?:^|\/)\.npmrc$/u;
const EXCLUDE_JSON_KEY = /^minimum(?:-release-age-exclude|ReleaseAgeExclude)$/iu;
const YAML_EXCLUDE_KEY = /(?:^|[{,])\s*["']?(?:minimumReleaseAgeExclude|minimum-release-age-exclude)["']?\s*:/iu;
const NPMRC_EXCLUDE_KEY = /^\s*(?:minimum-release-age-exclude|minimumReleaseAgeExclude)(?:\[\])?\s*=/iu;

function hasExcludeKey(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => hasExcludeKey(item));
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (EXCLUDE_JSON_KEY.test(key) || hasExcludeKey(entry)) return true;
  }
  return false;
}

function findMatchingLines(text: string, pattern: RegExp, commentStart: RegExp): number[] {
  const hits: number[] = [];
  text.split(/\r?\n/u).forEach((raw, index) => {
    if (commentStart.test(raw)) return;
    const code = raw.replace(/(^|\s)#.*$/u, "");
    if (pattern.test(code)) hits.push(index + 1);
  });
  return hits;
}

function reportViolation(ctx: RuleContext, file: string, line?: number): void {
  ctx.report.violation({
    message: "minimumReleaseAgeExclude is forbidden (ADR 0022)",
    file,
    ...(line !== undefined ? { line } : {}),
    fix: "Remove minimumReleaseAgeExclude and pick an aged release or wait out the 24-hour window",
  });
}

async function checkFile(ctx: RuleContext, file: string): Promise<void> {
  if (PACKAGE_JSON.test(file)) {
    if (hasExcludeKey(await ctx.readJSON(file))) reportViolation(ctx, file);
    return;
  }
  const matcher = PNPM_WORKSPACE.test(file)
    ? { pattern: YAML_EXCLUDE_KEY, commentStart: /^\s*#/u }
    : NPMRC.test(file)
      ? { pattern: NPMRC_EXCLUDE_KEY, commentStart: /^\s*[#;]/u }
      : undefined;
  if (!matcher) return;
  for (const line of findMatchingLines(await ctx.readFile(file), matcher.pattern, matcher.commentStart)) {
    reportViolation(ctx, file, line);
  }
}

export default {
  rules: {
    "no-release-age-exclude": {
      description: "Repository manifests and pnpm configs never declare minimumReleaseAgeExclude",
      async check(ctx) {
        for (const file of ctx.scopedFiles) {
          await checkFile(ctx, file);
        }
      },
    },
  },
} satisfies RuleSet;
