/// <reference path="../rules.d.ts" />

const SOURCE_LINE = /^Source: (docs\/adr\/\d{4}-[a-z0-9-]+\.md)$/u;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;
const STATUS_LINE = /^Status\s*:\s*(.*)$/u;

function firstBodyLine(text: string): string | undefined {
  const match = FRONTMATTER.exec(text);
  const body = match ? text.slice(match[0].length) : text;
  return body
    .split(/\r?\n/u)
    .find((line) => line.trim() !== "")
    ?.trim();
}

function unquoteYamlScalar(raw: string): string {
  const withoutComment = raw.replace(/(^|\s)#.*$/u, "").trim();
  if (
    (withoutComment.startsWith('"') && withoutComment.endsWith('"')) ||
    (withoutComment.startsWith("'") && withoutComment.endsWith("'"))
  ) {
    return withoutComment.slice(1, -1).trim();
  }
  return withoutComment;
}

function checkAcceptedStatus(target: string, text: string): { message: string; fix: string } | undefined {
  const fm = FRONTMATTER.exec(text);
  if (!fm) {
    return {
      message: `Source ${target} has no YAML frontmatter declaring \`Status: accepted\``,
      fix: "Add YAML frontmatter with `Status: accepted` to the linked why-ADR",
    };
  }
  const statuses = fm[1]
    .split(/\r?\n/u)
    .map((line) => STATUS_LINE.exec(line.trim()))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => unquoteYamlScalar(match[1]));
  if (statuses.length > 1) {
    return {
      message: `Source ${target} declares duplicate Status fields in frontmatter`,
      fix: "Keep a single `Status: accepted` frontmatter entry in the linked why-ADR",
    };
  }
  if (statuses.length === 0) {
    return {
      message: `Source ${target} must declare \`Status: accepted\` in its frontmatter`,
      fix: "Add `Status: accepted` to the linked why-ADR frontmatter",
    };
  }
  if (statuses[0] !== "accepted") {
    return {
      message: `Source ${target} has Status "${statuses[0]}"; enforced Archgate ADRs require \`Status: accepted\``,
      fix: "Accept the why-ADR through a reviewed spec PR before linking an Archgate ADR to it",
    };
  }
  return undefined;
}

async function readSourceTarget(ctx: RuleContext, file: string): Promise<string | null> {
  const line = firstBodyLine(await ctx.readFile(file));
  return line === undefined ? null : (SOURCE_LINE.exec(line)?.[1] ?? null);
}

export default {
  rules: {
    "source-link": {
      description:
        "The first body line of an Archgate ADR is `Source: docs/adr/NNNN-slug.md` and points to an existing file",
      async check(ctx) {
        for (const file of ctx.scopedFiles) {
          const target = await readSourceTarget(ctx, file);
          if (target === null) {
            ctx.report.violation({
              message: "First body line must be `Source: docs/adr/NNNN-slug.md`",
              file,
              fix: "Add the Source line right below the frontmatter",
            });
            continue;
          }
          if ((await ctx.glob(target)).length === 0) {
            ctx.report.violation({
              message: `Source points to a missing file: ${target}`,
              file,
              fix: "Create the docs/adr decision first, or fix the path",
            });
          }
        }
      },
    },
    "source-accepted": {
      description: "The why-ADR linked by an Archgate ADR declares `Status: accepted` in its frontmatter",
      async check(ctx) {
        for (const file of ctx.scopedFiles) {
          const target = await readSourceTarget(ctx, file);
          if (target === null || (await ctx.glob(target)).length === 0) continue;
          const problem = checkAcceptedStatus(target, await ctx.readFile(target));
          if (problem) {
            ctx.report.violation({
              message: problem.message,
              file,
              fix: problem.fix,
            });
          }
        }
      },
    },
  },
} satisfies RuleSet;
