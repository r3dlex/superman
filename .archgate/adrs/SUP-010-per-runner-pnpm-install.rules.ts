/// <reference path="../rules.d.ts" />

// pnpm/action-setup defaults to ~/setup-pnpm and ~/.npm (shared-home ENOENT /
// root-owned EACCES exit 243), and shared `_work` roots collide inside
// `runner.temp` (ENOTEMPTY exit 243). Every `pnpm/action-setup` step sets both
// `with.dest` and `env.npm_config_cache` to run-unique subdirs under
// `${{ runner.temp }}` ending in `-${{ github.run_id }}-${{ github.run_attempt }}`,
// and every checksum-locked tool-provisioning step isolates installs into a
// job-, run- and attempt-unique subdir under `RUNNER_TEMP` with fail-closed env
// guards (ADR 0019).
// The forge reads an action's owner and name in any case.
const PNPM_SETUP = /^pnpm\/action-setup(?:@|$)/iu;
const DEST_KEY = /^dest$/iu;
const NPM_CACHE_KEY = /^npm_config_cache$/iu;
// A non-empty static subdirectory path under `${{ runner.temp }}` ending in
// `-${{ github.run_id }}-${{ github.run_attempt }}`. Only horizontal whitespace
// (`[ \t]*`) is permitted inside `${{ ... }}` so multiline expressions fail.
const RUN_UNIQUE_TEMP_SUBDIR =
  /^\$\{\{[ \t]*runner\.temp[ \t]*\}\}\/([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)-\$\{\{[ \t]*github\.run_id[ \t]*\}\}-\$\{\{[ \t]*github\.run_attempt[ \t]*\}\}$/u;

const TOOL_NAME_PATH = /\bsuperman-(?:deno|denort|archgate|trivy)\b/u;
const TOOL_PROVISION_SOURCE = /\.superman\/ci\/tool-assets\.json|\bsuperman-\$\{[A-Za-z_][A-Za-z0-9_]*\}/u;
const TOOL_PROVISION_INDICATOR =
  /\b(?:RUNNER_TEMP|GITHUB_PATH|GITHUB_ENV|writeFileSync)\b|(?<![.\w-])tar(?![.\w-])|\brunner\.temp\b|\bfetch\s*\(|\bmkdir(?:Sync)?\b|extract-zip/u;
const TOOL_ENV_VALUE = /\bsuperman-(?:deno|denort|archgate|trivy)\b|\$\{\{[ \t]*runner\.temp[ \t]*\}\}/u;
const NODE_RUNNER_TEMP_EXPR = "process\\.env(?:\\.RUNNER_TEMP|\\[['\"]RUNNER_TEMP['\"]\\])";
const NODE_RUNNER_TEMP_JOIN = new RegExp(`\\b(join|resolve)\\(\\s*${NODE_RUNNER_TEMP_EXPR}\\s*,([^)]+)\\)`, "gu");
const TOOL_SEGMENT = "(?:[A-Za-z0-9._-]|\\$\\{[A-Za-z_][A-Za-z0-9_]*\\})+";
const NODE_TOOL_SUBDIR = new RegExp(
  `^\`(${TOOL_SEGMENT}(?:/${TOOL_SEGMENT})*)-\\$\\{process\\.env\\.GITHUB_RUN_ID\\}-\\$\\{process\\.env\\.GITHUB_RUN_ATTEMPT\\}\`$`,
  "u",
);
const SHELL_RUNNER_TEMP = "(?:\\$RUNNER_TEMP|\\$\\{RUNNER_TEMP(?::?-[^}]*)?\\})";
const DIRECT_TEMP_PATH = new RegExp(
  `(?:"${SHELL_RUNNER_TEMP}"|${SHELL_RUNNER_TEMP}|\\$\\{${NODE_RUNNER_TEMP_EXPR}\\}|\\$\\{\\{[ \\t]*runner\\.temp[ \\t]*\\}\\})\\/[^\\s"'\`]+|\\b${NODE_RUNNER_TEMP_EXPR}\\s*\\+`,
  "gu",
);
const FAIL_CLOSED_IF = /\bif\s*\(([^)]+)\)\s*(?:\{[^}]*\b(?:throw|process\.exit)\b|\b(?:throw|process\.exit)\b)/gu;
const REQUIRED_NODE_ENV_GUARDS = ["RUNNER_TEMP", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"] as const;

const PNPM_FIX_ADVICE = `Set \`with.dest\` (e.g. \`\${{ runner.temp }}/setup-pnpm-<job>-\${{ github.run_id }}-\${{ github.run_attempt }}\`) and \`env.npm_config_cache\` (e.g. \`\${{ runner.temp }}/npm-cache-<job>-\${{ github.run_id }}-\${{ github.run_attempt }}\`) under the step (ADR 0019)`;
const TOOL_FIX_ADVICE = `Isolate tool installs under \`RUNNER_TEMP\` with job, run ID and run attempt (e.g. \`join(process.env.RUNNER_TEMP, \`superman-<tool>-<job>-\${process.env.GITHUB_RUN_ID}-\${process.env.GITHUB_RUN_ATTEMPT}\`)\` with a fail-closed guard on \`RUNNER_TEMP\`, \`GITHUB_RUN_ID\`, and \`GITHUB_RUN_ATTEMPT\`, or a \`step.env\` path \`\${{ runner.temp }}/superman-<tool>-<job>-\${{ github.run_id }}-\${{ github.run_attempt }}\`) (ADR 0019)`;

interface PathSpec {
  section: "with" | "env";
  pattern: RegExp;
  missingReason: string;
}

interface ScopedEnvEntry {
  scope: "workflow.env" | "job.env" | "step.env";
  key: string;
  value: YamlValue;
}

interface StepContext {
  job: string;
  step: Record<string, YamlValue>;
  workflowEnv: Record<string, YamlValue> | undefined;
  jobEnv: Record<string, YamlValue> | undefined;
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

function hasSafeSegments(path: string): boolean {
  return path.split("/").every((segment) => segment !== "." && segment !== "..");
}

function lastSegment(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1];
}

function hasJobSuffix(segment: string, job: string): boolean {
  const suffix = `-${job}`;
  if (!segment.endsWith(suffix)) return false;
  const base = segment.slice(0, -suffix.length);
  return base.length > 0 && base !== "." && base !== "..";
}

/**
 * Extract the non-empty, traversal-free relative prefix of a path under
 * `${{ runner.temp }}` ending in `-${{ github.run_id }}-${{ github.run_attempt }}`,
 * or null when invalid.
 */
function runUniqueTempPrefix(value: YamlValue | undefined): string | null {
  if (typeof value !== "string") return null;
  const match = RUN_UNIQUE_TEMP_SUBDIR.exec(value);
  if (match === null || !hasSafeSegments(match[1])) return null;
  return match[1];
}

function pathIssues(mapping: Record<string, YamlValue> | undefined, spec: PathSpec): string[] {
  const entries = mapping ? Object.entries(mapping).filter(([key]) => spec.pattern.test(key)) : [];
  if (entries.length === 0) return [spec.missingReason];
  const invalid = entries
    .filter(([, value]) => runUniqueTempPrefix(value) === null)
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

function pnpmStepIssues(step: Record<string, YamlValue>): string[] {
  if (typeof step.uses !== "string" || !PNPM_SETUP.test(step.uses)) return [];
  return [...pathIssues(asMapping(step.with), DEST_SPEC), ...pathIssues(asMapping(step.env), NPM_CACHE_SPEC)];
}

function readQuoted(script: string, start: number): number {
  const quote = script[start];
  let i = start + 1;
  while (i < script.length) {
    if (script[i] === "\\") {
      i += 2;
      continue;
    }
    if (script[i] === quote) return i + 1;
    i++;
  }
  return i;
}

function skipLine(script: string, start: number): number {
  const nl = script.indexOf("\n", start);
  return nl < 0 ? script.length : nl;
}

function isLineCommentStart(script: string, i: number): boolean {
  const ch = script[i];
  const prev = i > 0 ? script[i - 1] : "\n";
  if (ch === "/" && script[i + 1] === "/") return prev !== ":";
  return ch === "#" && /\s/u.test(prev);
}

function stripComments(script: string): string {
  let out = "";
  let i = 0;
  while (i < script.length) {
    const ch = script[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const end = readQuoted(script, i);
      out += script.slice(i, end);
      i = end;
    } else if (ch === "/" && script[i + 1] === "*") {
      const end = script.indexOf("*/", i + 2);
      out += " ";
      i = end < 0 ? script.length : end + 2;
    } else if (isLineCommentStart(script, i)) {
      i = skipLine(script, i);
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function isJobRunUniqueNodeSubdir(arg: string, job: string): boolean {
  const match = NODE_TOOL_SUBDIR.exec(arg);
  if (match === null || !hasSafeSegments(match[1])) return false;
  return hasJobSuffix(lastSegment(match[1]), job);
}

function referencesEnvKey(code: string, key: string): boolean {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(
    `(?:(?:process\\.env\\.|\\$)${escaped}\\b|process\\.env\\[['"]${escaped}['"]\\]|\\$\\{${escaped}(?::\\?[^}]*)?\\})`,
    "u",
  ).test(code);
}

function referencedLowerKeys(
  scopes: readonly [ScopedEnvEntry["scope"], Record<string, YamlValue> | undefined][],
  code: string,
): Set<string> {
  const referenced = new Set<string>();
  for (const [scope, mapping] of scopes) {
    if (!mapping) continue;
    for (const key of Object.keys(mapping)) {
      if (scope === "step.env" || referencesEnvKey(code, key)) referenced.add(key.toLowerCase());
    }
  }
  return referenced;
}

function collectScopedEnv(
  scopes: readonly [ScopedEnvEntry["scope"], Record<string, YamlValue> | undefined][],
  code: string,
): ScopedEnvEntry[] {
  const referencedLower = referencedLowerKeys(scopes, code);
  const overridden = new Set<string>();
  const collected: ScopedEnvEntry[] = [];
  for (let idx = scopes.length - 1; idx >= 0; idx--) {
    const [scope, mapping] = scopes[idx];
    if (!mapping) continue;
    const localKeys: string[] = [];
    for (const [key, value] of Object.entries(mapping)) {
      if (overridden.has(key) || !referencedLower.has(key.toLowerCase())) continue;
      collected.push({ scope, key, value });
      localKeys.push(key);
    }
    for (const key of localKeys) overridden.add(key);
  }
  return collected;
}

function envEntryLabel(entry: ScopedEnvEntry): string {
  return entry.scope === "step.env" ? `env.${entry.key}` : `${entry.scope}.${entry.key}`;
}

function toolEnvGroupIssues(
  job: string,
  code: string,
  entries: ScopedEnvEntry[],
): { issues: string[]; isolated: number } {
  const relevant = entries.some(({ value }) => typeof value === "string" && TOOL_ENV_VALUE.test(value));
  if (!relevant) return { issues: [], isolated: 0 };
  const invalid = entries.filter(({ value }) => {
    const prefix = runUniqueTempPrefix(value);
    return prefix === null || !hasJobSuffix(lastSegment(prefix), job);
  });
  if (invalid.length > 0) {
    return {
      isolated: 0,
      issues: invalid.map(
        (entry) =>
          `sets \`${envEntryLabel(entry)}\` to \`${String(entry.value)}\`, which is not a job-, run- and attempt-unique subdirectory under \${{ runner.temp }} ending in -${job}-\${{ github.run_id }}-\${{ github.run_attempt }}`,
      ),
    };
  }
  if (entries.length > 1) {
    const keys = entries.map((entry) => `\`${envEntryLabel(entry)}\``).join(", ");
    return { isolated: 0, issues: [`sets duplicate case-insensitive keys (${keys})`] };
  }
  return { issues: [], isolated: referencesEnvKey(code, entries[0].key) ? 1 : 0 };
}

function toolEnvIssues(
  job: string,
  code: string,
  envEntries: ScopedEnvEntry[],
): { issues: string[]; isolated: number } {
  const byLower = new Map<string, ScopedEnvEntry[]>();
  for (const entry of envEntries) {
    const lower = entry.key.toLowerCase();
    const group = byLower.get(lower);
    if (group) group.push(entry);
    else byLower.set(lower, [entry]);
  }
  const issues: string[] = [];
  let isolated = 0;
  for (const entries of byLower.values()) {
    const result = toolEnvGroupIssues(job, code, entries);
    issues.push(...result.issues);
    isolated += result.isolated;
  }
  return { issues, isolated };
}

function missingFailClosedEnvGuards(code: string): string[] {
  const conditions = [...code.matchAll(FAIL_CLOSED_IF)]
    .map((match) => match[1])
    .filter((condition) => !condition.includes("&&"));
  return REQUIRED_NODE_ENV_GUARDS.filter((name) => {
    const negated = new RegExp(`!\\s*process\\.env(?:\\.${name}\\b|\\[['"]${name}['"]\\])`, "u");
    return !conditions.some((condition) => negated.test(condition));
  });
}

function toolRunIssues(job: string, code: string): { issues: string[]; isolated: number } {
  const issues: string[] = [];
  let isolated = 0;
  for (const match of code.matchAll(NODE_RUNNER_TEMP_JOIN)) {
    const verb = match[1] === "resolve" ? "resolves" : "joins";
    const arg = match[2].trim().replace(/,\s*$/u, "").trim();
    if (isJobRunUniqueNodeSubdir(arg, job)) {
      isolated++;
    } else {
      issues.push(
        `${verb} \`process.env.RUNNER_TEMP\` with \`${arg}\`, which is not a job-, run- and attempt-unique subdirectory ending in -${job}-\${process.env.GITHUB_RUN_ID}-\${process.env.GITHUB_RUN_ATTEMPT}`,
      );
    }
  }
  for (const match of code.matchAll(DIRECT_TEMP_PATH)) {
    issues.push(
      `uses inline runner temp path \`${match[0]}\` in \`run\`; inline runner-temp paths are disallowed — use \`join(process.env.RUNNER_TEMP, ...)\` or an isolated \`step.env\` variable`,
    );
  }
  if (isolated > 0) {
    const missing = missingFailClosedEnvGuards(code);
    if (missing.length > 0) {
      issues.push(`does not fail closed when required env vars are missing (${missing.join(", ")})`);
    }
  }
  return { issues, isolated };
}

function isToolProvisionStep(code: string, envEntries: ScopedEnvEntry[]): boolean {
  if (TOOL_NAME_PATH.test(code)) return true;
  if (TOOL_PROVISION_SOURCE.test(code) && TOOL_PROVISION_INDICATOR.test(code)) return true;
  return envEntries.some(({ value }) => typeof value === "string" && TOOL_NAME_PATH.test(value));
}

function toolStepIssues({ job, step, workflowEnv, jobEnv }: StepContext): string[] {
  if (typeof step.run !== "string") return [];
  const code = stripComments(step.run);
  const envEntries = collectScopedEnv(
    [
      ["workflow.env", workflowEnv],
      ["job.env", jobEnv],
      ["step.env", asMapping(step.env)],
    ],
    code,
  );
  if (!isToolProvisionStep(code, envEntries)) return [];

  const envCheck = toolEnvIssues(job, code, envEntries);
  const runCheck = toolRunIssues(job, code);
  const issues = [...envCheck.issues, ...runCheck.issues];
  if (issues.length === 0 && envCheck.isolated + runCheck.isolated === 0) {
    issues.push(
      `does not isolate tool installs into a job-, run- and attempt-unique subdirectory under \`RUNNER_TEMP\` for job \`${job}\``,
    );
  }
  return issues;
}

interface StepRuleOptions {
  checkStep: (stepCtx: StepContext) => string[];
  prefix: string;
  fix: string;
}

async function checkWorkflowSteps(ctx: RuleContext, options: StepRuleOptions): Promise<void> {
  for (const file of ctx.scopedFiles) {
    const workflow = asMapping((await ctx.readYAML(file)).content);
    const workflowEnv = asMapping(workflow?.env);
    const jobs = asMapping(workflow?.jobs) ?? {};
    for (const [job, definition] of Object.entries(jobs)) {
      const jobMapping = asMapping(definition);
      if (!jobMapping || !Array.isArray(jobMapping.steps)) continue;
      const jobEnv = asMapping(jobMapping.env);
      jobMapping.steps.forEach((value, index) => {
        const step = asMapping(value);
        if (!step) return;
        for (const issue of options.checkStep({ job, step, workflowEnv, jobEnv })) {
          ctx.report.violation({
            message: `Job \`${job}\`, step ${index + 1}: ${options.prefix} ${issue}`,
            file,
            fix: options.fix,
          });
        }
      });
    }
  }
}

export default {
  rules: {
    "per-runner-pnpm-install": {
      description: `Every pnpm/action-setup step sets both \`with.dest\` and \`env.npm_config_cache\` to run-unique subdirectories under \`\${{ runner.temp }}\` ending in \`-\${{ github.run_id }}-\${{ github.run_attempt }}\``,
      async check(ctx) {
        await checkWorkflowSteps(ctx, {
          checkStep: ({ step }) => pnpmStepIssues(step),
          prefix: "pnpm/action-setup",
          fix: PNPM_FIX_ADVICE,
        });
      },
    },
    "per-runner-tool-install": {
      description:
        "Every checksum-locked tool-provisioning step isolates installs into a job-, run- and attempt-unique subdirectory under `RUNNER_TEMP` with fail-closed env guards",
      async check(ctx) {
        await checkWorkflowSteps(ctx, {
          checkStep: toolStepIssues,
          prefix: "tool install",
          fix: TOOL_FIX_ADVICE,
        });
      },
    },
  },
} satisfies RuleSet;
