/// <reference path="../rules.d.ts" />

// pnpm/action-setup installs into its `dest` input, `~/setup-pnpm` when it is
// absent. Runners of one host user share that home, so only the runner's own
// temporary directory keeps one job's install out of another's (ADR 0019).
// The forge reads an action's owner and name in any case.
const PNPM_SETUP = /^pnpm\/action-setup(?:@|$)/iu;
const RUNNER_TEMP = /^\$\{\{\s*runner\.temp\s*\}\}(?:\/|$)/u;
const EXPRESSION = /\$\{\{/u;

/** The value as a YAML mapping, or nothing when it is a scalar or a sequence. */
function asMapping(value: YamlValue | undefined): Record<string, YamlValue> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

/**
 * Whether a `dest` stays inside the runner's own temporary directory: it
 * starts there, and neither a `..` segment nor a further expression, whose
 * value no reader of the workflow can see, leads it back out.
 */
function perRunner(dest: YamlValue | undefined): boolean {
  return (
    typeof dest === "string" &&
    RUNNER_TEMP.test(dest) &&
    dest.split(EXPRESSION).length === 2 &&
    !dest.split("/").includes("..")
  );
}

export default {
  rules: {
    "per-runner-pnpm-install": {
      description: `Every pnpm/action-setup step installs pnpm under \${{ runner.temp }}`,
      async check(ctx) {
        for (const file of ctx.scopedFiles) {
          const jobs = asMapping(asMapping((await ctx.readYAML(file)).content)?.jobs) ?? {};
          for (const [job, definition] of Object.entries(jobs)) {
            const steps = asMapping(definition)?.steps;
            if (!Array.isArray(steps)) continue;
            steps.forEach((value, index) => {
              const step = asMapping(value);
              if (typeof step?.uses !== "string" || !PNPM_SETUP.test(step.uses)) return;
              const dest = asMapping(step.with)?.dest;
              if (perRunner(dest)) return;
              const sharedInstall =
                dest === undefined
                  ? "has no `dest`, so it installs into ~/setup-pnpm, which every runner of the host user shares"
                  : `installs into \`${String(dest)}\`, outside the runner's own \${{ runner.temp }}`;
              ctx.report.violation({
                message: `Job \`${job}\`, step ${index + 1}: pnpm/action-setup ${sharedInstall}`,
                file,
                fix: `Set \`dest: \${{ runner.temp }}/setup-pnpm\` under the step's \`with:\` (ADR 0019)`,
              });
            });
          }
        }
      },
    },
  },
} satisfies RuleSet;
