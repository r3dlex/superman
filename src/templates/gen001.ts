/**
 * Generated GEN-001 Archgate ADR and executable rule (spec §5.2, §10, §11.1).
 * Links every Archgate ADR back to an existing why-ADR file under the
 * configured `paths.whyAdrs` directory so enforced rules stay traceable.
 */
import { escapeRegex } from "../remote.ts";
import { normalizeAdrsDir } from "./config.ts";

export function gen001AdrTemplate(whyAdrs = "docs/adr"): string {
  const dir = normalizeAdrsDir(whyAdrs);
  return [
    "---",
    "id: GEN-001",
    `title: Every Archgate ADR links an existing ${dir} decision`,
    "domain: general",
    "rules: true",
    'files: [".archgate/adrs/*.md"]',
    "---",
    "",
    `Source: ${dir}/0001-record-decisions.md`,
    "",
    "## Context",
    "",
    `Keep two ADR tiers: short "why" ADRs in \`${dir}/\` and enforced Archgate ADRs with \`.rules.ts\` here.`,
    "",
    "## Decision",
    "",
    `The first non-empty line of every Archgate ADR body is \`Source: ${dir}/NNNN-slug.md\`, and that file exists in the repository.`,
    "",
    "## Compliance and Enforcement",
    "",
    "Rule `source-link` reads each scoped ADR and reports a missing, malformed or dangling `Source:` line.",
    "",
  ].join("\n");
}

export function gen001RulesTemplate(whyAdrs = "docs/adr"): string {
  const dir = normalizeAdrsDir(whyAdrs);
  const patternDir = escapeRegex(dir).replaceAll("/", "\\/").replaceAll("\r", "\\r").replaceAll("\n", "\\n");
  return [
    '/// <reference path="../rules.d.ts" />',
    "",
    `const SOURCE_LINE = /^Source: (${patternDir}\\/\\d{4}-[a-z0-9-]+\\.md)$/u;`,
    "",
    "function firstBodyLine(text: string): string | undefined {",
    "  const match = /^---\\r?\\n[\\s\\S]*?\\r?\\n---\\r?\\n/u.exec(text);",
    "  const body = match ? text.slice(match[0].length) : text;",
    "  return body",
    "    .split(/\\r?\\n/u)",
    '    .find((line) => line.trim() !== "")',
    "    ?.trim();",
    "}",
    "",
    "export default {",
    "  rules: {",
    '    "source-link": {',
    `      description: ${JSON.stringify(`The first body line of an Archgate ADR is \`Source: ${dir}/NNNN-slug.md\` and points to an existing file`)},`,
    "      async check(ctx) {",
    "        for (const file of ctx.scopedFiles) {",
    "          const line = firstBodyLine(await ctx.readFile(file));",
    "          const match = line === undefined ? null : SOURCE_LINE.exec(line);",
    "          if (!match) {",
    "            ctx.report.violation({",
    `              message: ${JSON.stringify(`First body line must be \`Source: ${dir}/NNNN-slug.md\``)},`,
    "              file,",
    '              fix: "Add the Source line right below the frontmatter",',
    "            });",
    "            continue;",
    "          }",
    "          const target = match[1];",
    "          const found = await ctx.glob(target);",
    "          if (found.length === 0) {",
    "            ctx.report.violation({",
    "              message: `Source points to a missing file: ${target}`,",
    "              file,",
    `              fix: ${JSON.stringify(`Create the ${dir} decision first, or fix the path`)},`,
    "            });",
    "          }",
    "        }",
    "      },",
    "    },",
    "  },",
    "} satisfies RuleSet;",
    "",
  ].join("\n");
}
