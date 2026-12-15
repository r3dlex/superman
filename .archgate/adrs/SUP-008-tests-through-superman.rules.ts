/// <reference path="../rules.d.ts" />

const WORKFLOWS = [".github/workflows/*.yml", ".github/workflows/*.yaml"];
const GATE_PREFIX = /(?:^|[\s"'/;(&|])(?:superman|(?:[^\s"'/;(&|]*\/)?src\/main\.ts)["']?\s+gate\b/u;
const SUPERMAN_GATE = GATE_PREFIX;
const NIGHTLY_GATE = new RegExp(
  `${GATE_PREFIX.source}\\s+(?:nightly\\b|["']?\\$\\{\\{[^}]*['"]nightly['"][^}]*\\}\\}["']?)`,
  "u",
);
const AFFECTED = /--affected\b/u;
const SCHEDULE = /^\s*schedule\s*:/u;
const IF_FALSE = /^\s*(-\s+)?if\s*:\s*(false|\$\{\{\s*false\s*\}\})\s*$/u;
const RUN_KEY = /^(\s*(?:-\s+)?)run\s*:(.*)$/u;
const BLOCK_SCALAR = /^[|>](?:[+-]\d*|\d+[+-]?)?$/u;
const YAML_STRUCT = /^\s*(?:-\s|[A-Za-z0-9_-]+\s*:)/u;
const DIRECT = [
  /\b(vitest|jest|stryker|jscpd|knip|pytest)\b/u,
  /\bbiome\s+(check|ci|lint|format)\b/u,
  /\barchgate\s+check\b/u,
  /\bmix\s+(test|muex)\b/u,
  /\bcargo\s+(test|nextest)\b/u,
  /\bdotnet\s+test\b/u,
  /\b(cabal|stack|go)\s+test\b/u,
  /\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b/u,
  /\bnx\s+(affected|run-many)\b/u,
  /\bmoon\s+(run|ci)\b/u,
  /\bturbo\s+run\b/u,
  // ADR 0016: the Deno runtime is reached through `superman gate` too. `deno
  // test` is the counterpart of the banned `vitest`/`jest` runners; `deno lint`
  // and `deno fmt` are the `biome lint|format` counterparts; `deno coverage` is
  // a coverage gate invocation, and this repository's gates include coverage
  // (G5/G6); and `deno task` is the indirection SUP-008 exists to catch. The
  // Deno typecheck is not listed: the rule above keeps the typecheck out of
  // SUP-008's scope and leaves it to SUP-006. `deno bench` is not listed
  // either: a benchmark run is neither a test nor a gate.
  /\bdeno\s+(test|lint|fmt|coverage|task)\b/u,
];

interface Line {
  file: string;
  line: number;
  code: string;
  inRun: boolean;
}

function leadingSpaces(raw: string): number {
  return raw.length - raw.trimStart().length;
}

function stripComment(raw: string): string {
  return raw.replace(/(^|\s)#.*$/u, "");
}

interface RunBlockState {
  indent: number;
  mode: "block" | "plain";
}

function insideRunBlock(raw: string, state: RunBlockState): boolean {
  return leadingSpaces(raw) > state.indent && (state.mode === "block" || !YAML_STRUCT.test(raw));
}

function startRunBlock(runMatch: RegExpExecArray, file: string, line: number, lines: Line[]): RunBlockState {
  const rest = runMatch[2];
  const trimmed = rest.trim();
  const indent = runMatch[1].length;
  if (BLOCK_SCALAR.test(trimmed)) return { indent, mode: "block" };
  if (trimmed !== "") lines.push({ file, line, code: rest, inRun: true });
  return { indent, mode: "plain" };
}

function appendBlockLine(file: string, line: number, raw: string, lines: Line[]): void {
  const code = stripComment(raw);
  if (code.trim() !== "") lines.push({ file, line, code, inRun: true });
}

function parseWorkflowLines(file: string, text: string): Line[] {
  const lines: Line[] = [];
  let block: RunBlockState | null = null;
  for (const [index, raw] of text.split(/\r?\n/u).entries()) {
    const line = index + 1;
    if (block !== null && raw.trim() === "") continue;
    if (block !== null && insideRunBlock(raw, block)) {
      appendBlockLine(file, line, raw, lines);
      continue;
    }
    block = null;
    const code = stripComment(raw);
    if (code.trim() === "") continue;
    const runMatch = RUN_KEY.exec(code);
    if (runMatch) {
      block = startRunBlock(runMatch, file, line, lines);
      continue;
    }
    lines.push({ file, line, code, inRun: false });
  }
  return lines;
}

async function workflowLines(ctx: RuleContext): Promise<Line[]> {
  const files = new Set<string>();
  for (const pattern of WORKFLOWS) for (const f of await ctx.glob(pattern)) files.add(f);
  const lines: Line[] = [];
  for (const file of [...files].sort()) {
    lines.push(...parseWorkflowLines(file, await ctx.readFile(file)));
  }
  return lines;
}

export default {
  rules: {
    "tests-only-through-superman": {
      description: "Once CI runs `superman gate`, workflows call no test runner or change-scoped gate tool directly",
      async check(ctx) {
        const runLines = (await workflowLines(ctx)).filter((l) => l.inRun);
        if (!runLines.some((l) => SUPERMAN_GATE.test(l.code))) return;
        for (const l of runLines) {
          if (SUPERMAN_GATE.test(l.code) || !DIRECT.some((re) => re.test(l.code))) continue;
          ctx.report.violation({
            message: "Tests and change-scoped gates run only through `superman gate` (SUP-008)",
            file: l.file,
            line: l.line,
            fix: "Put the command in superman.config.json gate argv and call `superman gate ci`/`nightly`",
          });
        }
      },
    },
    "nightly-full-run": {
      description: "Affected mode needs a scheduled, full `superman gate nightly` that is not disabled",
      async check(ctx) {
        const lines = await workflowLines(ctx);
        const runLines = lines.filter((l) => l.inRun);
        const metaLines = lines.filter((l) => !l.inRun);
        const nightly = runLines.filter((l) => NIGHTLY_GATE.test(l.code));
        for (const l of nightly) {
          if (!AFFECTED.test(l.code)) continue;
          ctx.report.violation({
            message: "`superman gate nightly` must run the full suite, never --affected",
            file: l.file,
            line: l.line,
            fix: "Drop --affected from the nightly gate",
          });
        }
        const nightlyFiles = new Set(nightly.map((l) => l.file));
        for (const l of metaLines) {
          if (!nightlyFiles.has(l.file) || !IF_FALSE.test(l.code)) continue;
          ctx.report.violation({
            message: "A workflow that runs the nightly full gate may not disable jobs or steps with `if: false`",
            file: l.file,
            line: l.line,
            fix: "Remove the `if: false`; changing the nightly run needs a spec PR that amends ADR 0010",
          });
        }
        const affected = runLines.find((l) => AFFECTED.test(l.code) && !NIGHTLY_GATE.test(l.code));
        if (affected === undefined) return;
        const scheduled = [...nightlyFiles].some((f) => metaLines.some((l) => l.file === f && SCHEDULE.test(l.code)));
        if (scheduled) return;
        ctx.report.violation({
          message: "`--affected` is used but no scheduled workflow runs `superman gate nightly`",
          file: affected.file,
          line: affected.line,
          fix: "Add a `schedule:` trigger with a job running `superman gate nightly` (ADR 0010)",
        });
      },
    },
  },
} satisfies RuleSet;
