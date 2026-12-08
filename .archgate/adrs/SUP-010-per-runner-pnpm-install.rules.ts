/// <reference path="../rules.d.ts" />

// pnpm/action-setup installs into its `dest` input (`~/setup-pnpm` by default)
// and invokes npm, whose cache defaults to `~/.npm`. Runners of one host user
// share that home (and may hit EACCES on root-owned `~/.npm`, exit 243), and
// runner instances that share a single `_work` root collide inside
// `runner.temp` itself (ENOTEMPTY, exit 243). Every `pnpm/action-setup` step
// therefore sets both `with.dest` and `env.npm_config_cache` to run-unique
// subdirectories under `${{ runner.temp }}` ending in
// `-${{ github.run_id }}-${{ github.run_attempt }}` (ADR 0019).
// The forge reads an action's owner and name in any case.
const PNPM_SETUP = /^pnpm\/action-setup(?:@|$)/iu;
const DEST_KEY = /^dest$/iu;
const NPM_CACHE_KEY = /^npm_config_cache$/iu;
// A non-empty static subdirectory path under `${{ runner.temp }}` ending in
// `-${{ github.run_id }}-${{ github.run_attempt }}`. Only horizontal whitespace
// (`[ \t]*`) is permitted inside `${{ ... }}` so multiline expressions fail.
const RUN_UNIQUE_TEMP_SUBDIR =
  /^\$\{\{[ \t]*runner\.temp[ \t]*\}\}\/([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)-\$\{\{[ \t]*github\.run_id[ \t]*\}\}-\$\{\{[ \t]*github\.run_attempt[ \t]*\}\}$/u;

const FIX_ADVICE = `Set \`with.dest\` (e.g. \`\${{ runner.temp }}/setup-pnpm-<job>-\${{ github.run_id }}-\${{ github.run_attempt }}\`) and \`env.npm_config_cache\` (e.g. \`\${{ runner.temp }}/npm-cache-<job>-\${{ github.run_id }}-\${{ github.run_attempt }}\`) under the step (ADR 0019)`;

interface PathSpec {
  section: "with" | "env";
  pattern: RegExp;
  missingReason: string;
}

const DEST_SPEC: PathSpec = {
  section: "with",
  pattern: DEST_KEY,
  missingReason: "has no `with.dest`, so it installs into ~/setup-pnpm, which every runner of the host user shares",
};

const NPM_CACHE_SPEC: PathSpec = {
  section: "env",
  pattern: NPM_CACHE_KEY,
  missingReason:
    "has no `env.npm_config_cache`, so npm uses ~/.npm, which runners of the host user share and can fail with EACCES",
};

/** The value as a YAML mapping, or nothing when it is a scalar or a sequence. */
function asMapping(value: YamlValue | undefined): Record<string, YamlValue> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

/**
 * Whether a path is a non-empty, non-`.` / non-`..` subdirectory under
 * `${{ runner.temp }}` ending in `-${{ github.run_id }}-${{ github.run_attempt }}`,
 * with only horizontal whitespace inside expressions and no traversal or other
 * expressions.
 */
function isRunUniqueTempSubdir(value: YamlValue | undefined): boolean {
  if (typeof value !== "string") return false;
  const match = RUN_UNIQUE_TEMP_SUBDIR.exec(value);
  if (match === null) return false;
  return match[1].split("/").every((segment) => segment !== "." && segment !== "..");
}

function pathIssues(mapping: Record<string, YamlValue> | undefined, spec: PathSpec): string[] {
  const entries = mapping ? Object.entries(mapping).filter(([key]) => spec.pattern.test(key)) : [];
  if (entries.length === 0) return [spec.missingReason];
  const invalid = entries
    .filter(([, value]) => !isRunUniqueTempSubdir(value))
    .map(
      ([key, value]) =>
        `sets \`${spec.section}.${key}\` to \`${String(value)}\`, which is not a run-unique subdirectory under \${{ runner.temp }} ending in -\${{ github.run_id }}-\${{ github.run_attempt }}`,
    );
  if (invalid.length > 0) return invalid;
  if (entries.length > 1) {
    const keys = entries.map(([key]) => `\`${spec.section}.${key}\``).join(", ");
    return [`sets duplicate case-insensitive keys (${keys})`];
  }
  return [];
}

function stepIssues(step: Record<string, YamlValue>): string[] {
  if (typeof step.uses !== "string" || !PNPM_SETUP.test(step.uses)) return [];
  return [...pathIssues(asMapping(step.with), DEST_SPEC), ...pathIssues(asMapping(step.env), NPM_CACHE_SPEC)];
}

export default {
  rules: {
    "per-runner-pnpm-install": {
      description: `Every pnpm/action-setup step sets both \`with.dest\` and \`env.npm_config_cache\` to run-unique subdirectories under \`\${{ runner.temp }}\` ending in \`-\${{ github.run_id }}-\${{ github.run_attempt }}\``,
      async check(ctx) {
        for (const file of ctx.scopedFiles) {
          const jobs = asMapping(asMapping((await ctx.readYAML(file)).content)?.jobs) ?? {};
          for (const [job, definition] of Object.entries(jobs)) {
            const steps = asMapping(definition)?.steps;
            if (!Array.isArray(steps)) continue;
            steps.forEach((value, index) => {
              const step = asMapping(value);
              if (!step) return;
              for (const issue of stepIssues(step)) {
                ctx.report.violation({
                  message: `Job \`${job}\`, step ${index + 1}: pnpm/action-setup ${issue}`,
                  file,
                  fix: FIX_ADVICE,
                });
              }
            });
          }
        }
      },
    },
  },
} satisfies RuleSet;
