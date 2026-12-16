/// <reference path="../rules.d.ts" />

const WORKAROUND_SOURCE = "Source: docs/adr/0021-no-prose-comments.md";

function isRepoRelativePath(value: string): boolean {
  if (value.length === 0 || value.startsWith("/") || value.endsWith("/") || value.includes("\\")) return false;
  return !value.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
}

function firstBodyLine(text: string): string | undefined {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n/u.exec(text);
  const body = match ? text.slice(match[0].length) : text;
  return body
    .split(/\r?\n/u)
    .find((line) => line.trim() !== "")
    ?.trim();
}

function isSingleFileOrFolderScope(pattern: string): boolean {
  if (!isRepoRelativePath(pattern)) return false;
  const segments = pattern.split("/");
  const last = segments[segments.length - 1];
  const isFolderWildcard = last === "**" || last === "*";
  if (isFolderWildcard && segments.length < 2) return false;
  const literalSegments = isFolderWildcard ? segments.slice(0, -1) : segments;
  return literalSegments.every((segment) => !/[*?{}[\]!()|]/u.test(segment));
}

export default {
  rules: {
    "workaround-adr-valid": {
      description: "Workaround ADRs carry no rules, cite ADR 0021, and scope one existing file or folder",
      async check(ctx) {
        const adrFiles = (await ctx.glob(".archgate/adrs/*.md")).sort();
        for (const adrFile of adrFiles) {
          const parsed = await ctx.readYAML(adrFile);
          const frontmatter = parsed.frontmatter;
          if (frontmatter?.domain !== "workaround") continue;

          if (frontmatter.rules !== false) {
            ctx.report.violation({
              message: "Workaround ADR must set `rules: false` (it carries no rule of its own)",
              file: adrFile,
              fix: "Set `rules: false` in frontmatter and remove any companion .rules.ts file",
            });
          }

          const companion = adrFile.replace(/\.md$/u, ".rules.ts");
          let hasCompanion = true;
          try {
            await ctx.readFile(companion);
          } catch {
            hasCompanion = false;
          }
          if (hasCompanion) {
            ctx.report.violation({
              message: `Workaround ADR must not have a companion rule file (${companion})`,
              file: adrFile,
              fix: `Delete ${companion} and keep \`rules: false\``,
            });
          }

          const rawText = await ctx.readFile(adrFile);
          if (firstBodyLine(rawText) !== WORKAROUND_SOURCE) {
            ctx.report.violation({
              message: `Workaround ADR first body line must be \`${WORKAROUND_SOURCE}\``,
              file: adrFile,
              fix: `Set the first body line directly under frontmatter to \`${WORKAROUND_SOURCE}\``,
            });
          }

          const files = frontmatter.files;
          if (
            !Array.isArray(files) ||
            files.length !== 1 ||
            typeof files[0] !== "string" ||
            !isSingleFileOrFolderScope(files[0])
          ) {
            ctx.report.violation({
              message: "Workaround ADR `files` scope must name exactly one file or one folder",
              file: adrFile,
              fix: 'Set `files` to one repo-relative file path (e.g. `["src/file.ts"]`) or one folder glob (e.g. `["src/dir/**"]`)',
            });
            continue;
          }

          const matched = await ctx.glob(files[0]);
          if (matched.length === 0) {
            ctx.report.violation({
              message: `Workaround ADR scope "${files[0]}" matches no existing file in the repository`,
              file: adrFile,
              fix: "Point `files` at an existing file or folder (`dir/**`), or retire this workaround ADR",
            });
          }
        }
      },
    },
  },
} satisfies RuleSet;
