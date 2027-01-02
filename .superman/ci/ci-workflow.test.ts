import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { fixtureEnvironment, runOwned } from "./raw-fixture.ts";

const COVERAGE_COLLECTOR = "src/main.ts gate coverage";
const RUNTIME_ENV_MANIFEST = ".superman/deno-bootstrap/runtime-env.json";
const RETIRED_STAGE_EVALUATOR = ".superman/deno-bootstrap/raw-gates.ts";
const RETIRED_POLICY_EVALUATOR = ".superman/deno-bootstrap/pr-policy.ts";
const RETIRED_WORKFLOW_TEMPLATE = ".superman/deno-bootstrap/ci.template.yml";

const repository = resolve(import.meta.dirname, "../..");
const retiredCandidateWorkflowPath = join(repository, ".github/workflows/deno-candidate.yml");
const ciWorkflowPath = join(repository, ".github/workflows/ci.yml");
const policyPath = join(repository, ".superman/ci/bootstrap.json");
const executionProfilesPath = join(repository, ".superman/ci/execution-profiles.json");
const runtimeEnvPath = join(repository, RUNTIME_ENV_MANIFEST);
const toolAssetsPath = join(repository, ".superman/ci/tool-assets.json");
const isolated = fixtureEnvironment();

const PR_SLOW_SHARD_COUNT = 8;
const PR_SLOW_SHARD_MAX_PARALLEL = 2;
const NIGHTLY_SHARD_COUNT = 12;
const NIGHTLY_BOOTSTRAP_GATES = ["G1", "G2", "G3", "G5", "G7", "G10", "G11", "G12", "G13"] as const;
const FROZEN_PNPM_INSTALL = "pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile";

const PINNED_CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
const PINNED_SETUP_NODE = "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce";
const PINNED_PNPM_SETUP = "pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115";
const PINNED_UPLOAD_ARTIFACT = "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9";
const PINNED_DOWNLOAD_ARTIFACT = "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333";

const PINNED_ACTIONS = new Set([
  PINNED_CHECKOUT,
  PINNED_SETUP_NODE,
  PINNED_PNPM_SETUP,
  PINNED_UPLOAD_ARTIFACT,
  PINNED_DOWNLOAD_ARTIFACT,
]);

const PRESERVED_BASE_PROFILES: Readonly<Record<string, { jobs: readonly string[]; profileHash: string }>> = {
  "linux-x64-precision5570": {
    jobs: ["bootstrap (ubuntu-24.04)", "g6-slow"],
    profileHash: "8cdf75b26e6d74e270b76867b1eba70012e45975df75978e216054bdf9c3126d",
  },
  "darwin-arm64-mbp": {
    jobs: ["bootstrap (macos-15)"],
    profileHash: "e7618851ebb0a8493389eb78a3cca09e1b2f17750a1cf619f00397203e8a46d5",
  },
  "darwin-arm64-mini": {
    jobs: ["bootstrap (macos-15)"],
    profileHash: "a28ed3803a0e7ff7376d96e11489c3c5fc71df85e69ba2242f294804bb7a0eea",
  },
  "linux-arm64-colima": {
    jobs: ["bootstrap (ubuntu-24.04-arm)"],
    profileHash: "38416fcbbd6863b4469621256fdc618dc5866549ce41037c79e0e71bac484739",
  },
  "linux-arm64-mini-1": {
    jobs: ["bootstrap (ubuntu-24.04-arm)"],
    profileHash: "209f706b0da09fc4faf26d2a823044c5850f8686cfcf31db2b102ec551f09520",
  },
  "linux-arm64-mini-2": {
    jobs: ["bootstrap (ubuntu-24.04-arm)"],
    profileHash: "8a1c02e8eba2f18245ad6f58c79ea82d21be274cc68063ce692ea8247e6c3816",
  },
  "linux-x64-5": {
    jobs: ["bootstrap (ubuntu-24.04)", "g6-slow"],
    profileHash: "d232e663a4104270c29dd9ca5b1f7de4c86ea869de7df11227aadfb7faf8cd71",
  },
  "linux-x64-6": {
    jobs: ["bootstrap (ubuntu-24.04)", "g6-slow"],
    profileHash: "c163c90f9765c1319057cef2ac83ebf7d527a8595907648a6b0fe89c18067416",
  },
  "linux-x64-7": {
    jobs: ["bootstrap (ubuntu-24.04)", "g6-slow"],
    profileHash: "bf373696cc4a7b91705844b2be9cde36eaabdc2101ac2057299eb48d29e58b20",
  },
  "linux-x64-8": {
    jobs: ["bootstrap (ubuntu-24.04)", "g6-slow"],
    profileHash: "18ed9ca1efe7c33f209045b00f1e6aa8be66439a14744a86c04ce0ef54102d48",
  },
};

const REVIEWED_FLAGS = [
  "--no-prompt",
  "--no-config",
  "--no-lock",
  "--no-npm",
  "--no-remote",
  "--allow-read",
  "--allow-write",
  "--allow-env",
  "--allow-run",
];

const BLANKET_GRANT = ["--allow", "all"].join("-");
const BLANKET_SHORT = ["-", "A"].join("");

const LINUX_X64_RUNNER = ["self-hosted", "Linux", "X64", "r3dlex-org"];

const PLATFORMS = [
  {
    os: "macos-15",
    platform: "darwin-arm64",
    runner: ["self-hosted", "macOS", "ARM64", "r3dlex-org"],
  },
  {
    os: "ubuntu-24.04",
    platform: "linux-x64",
    runner: LINUX_X64_RUNNER,
  },
  {
    os: "ubuntu-24.04-arm",
    platform: "linux-arm64",
    runner: ["self-hosted", "Linux", "ARM64", "r3dlex-linux-arm64"],
  },
];

const REVIEWED_ARCHGATE_VERSION = "0.63.0";

function expression(body: string): string {
  return `\${{ ${body} }}`;
}

const SAME_REPO_PR_GUARD = "github.event.pull_request.head.repo.full_name == github.repository";
const G6_SLOW_FAN_IN_IF = expression(`!cancelled() && github.event_name == 'pull_request' && ${SAME_REPO_PR_GUARD}`);
const G6_SLOW_SINGLE_IF = "needs.g6-slow-plan.result == 'success' && needs.g6-slow-plan.outputs.mode == 'single'";
const G6_SLOW_SHARDED_IF =
  "needs.g6-slow-plan.result == 'success' && needs.g6-slow-plan.outputs.mode == 'sharded-refresh'";
const NIGHTLY_SCHEDULE_IF = "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'";
const NIGHTLY_G11_IF = `(${NIGHTLY_SCHEDULE_IF}) && matrix.platform == 'linux-x64'`;

type SourceLine = { indent: number; text: string; blank: boolean };

type WorkflowStep = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  with: Record<string, string>;
  env: Record<string, string>;
};

type WorkflowJob = {
  id: string;
  name?: string;
  runsOn?: string;
  timeoutMinutes?: string;
  if?: string;
  failFast?: string;
  maxParallel?: string;
  needs: string[];
  outputs: Record<string, string>;
  env: Record<string, string>;
  legs: Record<string, string>[];
  steps: WorkflowStep[];
};

type WorkflowPolicy = {
  name?: string;
  triggers: string[];
  env: Record<string, string>;
  jobs: WorkflowJob[];
};

function sourceLines(source: string): SourceLine[] {
  return source.split(/\r?\n/u).map((raw) => {
    const text = raw.trim();
    return { indent: raw.length - raw.trimStart().length, text, blank: text.length === 0 };
  });
}

function splitKey(text: string): { key: string; value: string } | undefined {
  const match = /^([A-Za-z0-9_.$-]+):(?:\s+(.*))?$/u.exec(text);
  if (!match) return undefined;
  return { key: match[1], value: (match[2] ?? "").trim() };
}

function readBlock(lines: SourceLine[], from: number, indent: number): { lines: SourceLine[]; next: number } {
  const collected: SourceLine[] = [];
  let index = from;
  while (index < lines.length) {
    const line = lines[index];
    if (line.blank) {
      collected.push(line);
      index++;
      continue;
    }
    if (line.indent < indent) break;
    collected.push(line);
    index++;
  }
  return { lines: collected, next: index };
}

function readMapping(lines: SourceLine[], indent: number): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of lines) {
    if (line.blank || line.indent !== indent) continue;
    const split = splitKey(line.text);
    if (split) values[split.key] = split.value;
  }
  return values;
}

function parseNeedsValue(raw: string, innerLines: SourceLine[]): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed
      .slice(1, -1)
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (trimmed.length > 0) return [trimmed];
  const out: string[] = [];
  for (const line of innerLines) {
    if (!line.blank && line.indent === 6 && line.text.startsWith("- ")) {
      const value = line.text.slice(2).trim();
      if (value) out.push(value);
    }
  }
  return out;
}

function readMatrixLegs(lines: SourceLine[]): Record<string, string>[] {
  const legs: Record<string, string>[] = [];
  let current: Record<string, string> | undefined;
  for (const line of lines) {
    if (line.blank) continue;
    if (line.indent === 10 && line.text.startsWith("- ")) {
      current = {};
      legs.push(current);
      const split = splitKey(line.text.slice(2));
      if (split) current[split.key] = split.value;
      continue;
    }
    if (line.indent === 12 && current) {
      const split = splitKey(line.text);
      if (split) current[split.key] = split.value;
    }
  }
  return legs;
}

function parseStep(lines: SourceLine[]): WorkflowStep {
  const step: WorkflowStep = { with: {}, env: {} };
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.blank) {
      index++;
      continue;
    }
    const split = splitKey(line.text);
    if (!split) {
      index++;
      continue;
    }
    if (split.key === "run" && (split.value === "|" || split.value === ">" || split.value === "|-")) {
      const content: string[] = [];
      let scan = index + 1;
      while (scan < lines.length && (lines[scan].blank || lines[scan].indent > 8)) {
        if (!lines[scan].blank) content.push(lines[scan].text);
        scan++;
      }
      step.run = content.join("\n");
      index = scan;
      continue;
    }
    if (split.key === "run") {
      step.run = split.value;
      index++;
      continue;
    }
    if (split.key === "with" || split.key === "env") {
      const target = split.key === "with" ? step.with : step.env;
      let scan = index + 1;
      while (scan < lines.length) {
        const inner = lines[scan];
        if (inner.blank) {
          scan++;
          continue;
        }
        if (inner.indent <= 8) break;
        const innerSplit = splitKey(inner.text);
        if (!innerSplit) {
          scan++;
          continue;
        }
        if (innerSplit.value === "|" || innerSplit.value === ">" || innerSplit.value === "|-") {
          const content: string[] = [];
          let contentScan = scan + 1;
          while (contentScan < lines.length && (lines[contentScan].blank || lines[contentScan].indent > 8)) {
            if (!lines[contentScan].blank) content.push(lines[contentScan].text);
            contentScan++;
          }
          target[innerSplit.key] = content.join("\n");
          scan = contentScan;
          continue;
        }
        target[innerSplit.key] = innerSplit.value;
        scan++;
      }
      index = scan;
      continue;
    }
    if (split.key === "id") step.id = split.value;
    else if (split.key === "name") step.name = split.value;
    else if (split.key === "uses") step.uses = split.value;
    else if (split.key === "if") step.if = split.value;
    index++;
  }
  return step;
}

function readSteps(lines: SourceLine[]): WorkflowStep[] {
  const steps: WorkflowStep[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.blank || line.indent !== 6 || !line.text.startsWith("- ")) {
      index++;
      continue;
    }
    const block = readBlock(lines, index + 1, 8);
    steps.push(parseStep([{ indent: 6, text: line.text.slice(2), blank: false }, ...block.lines]));
    index = block.next;
  }
  return steps;
}

function parseJob(id: string, block: SourceLine[]): WorkflowJob {
  const job: WorkflowJob = { id, needs: [], outputs: {}, env: {}, legs: [], steps: [] };
  let index = 0;
  while (index < block.length) {
    const line = block[index];
    if (line.blank || line.indent !== 4) {
      index++;
      continue;
    }
    const split = splitKey(line.text);
    if (!split) {
      index++;
      continue;
    }
    if (split.key === "name") {
      job.name = split.value;
      index++;
      continue;
    }
    if (split.key === "runs-on") {
      job.runsOn = split.value;
      index++;
      continue;
    }
    if (split.key === "timeout-minutes") {
      job.timeoutMinutes = split.value;
      index++;
      continue;
    }
    if (split.key === "if") {
      job.if = split.value;
      index++;
      continue;
    }
    if (split.key === "needs") {
      const inner = readBlock(block, index + 1, 6);
      job.needs = parseNeedsValue(split.value, inner.lines);
      index = inner.next;
      continue;
    }
    if (split.key === "outputs") {
      const inner = readBlock(block, index + 1, 6);
      job.outputs = readMapping(inner.lines, 6);
      index = inner.next;
      continue;
    }
    if (split.key === "env") {
      const inner = readBlock(block, index + 1, 6);
      job.env = readMapping(inner.lines, 6);
      index = inner.next;
      continue;
    }
    if (split.key === "strategy") {
      const inner = readBlock(block, index + 1, 6);
      const strategyMap = readMapping(inner.lines, 6);
      if (strategyMap["fail-fast"] !== undefined) job.failFast = strategyMap["fail-fast"];
      if (strategyMap["max-parallel"] !== undefined) job.maxParallel = strategyMap["max-parallel"];
      job.legs = readMatrixLegs(inner.lines);
      index = inner.next;
      continue;
    }
    if (split.key === "steps") {
      const inner = readBlock(block, index + 1, 6);
      job.steps = readSteps(inner.lines);
      index = inner.next;
      continue;
    }
    index++;
  }
  return job;
}

function parseWorkflow(source: string): WorkflowPolicy {
  const lines = sourceLines(source);
  const policy: WorkflowPolicy = { triggers: [], env: {}, jobs: [] };
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.blank || line.indent !== 0) {
      index++;
      continue;
    }
    if (line.text === "jobs:") {
      index++;
      break;
    }
    const split = splitKey(line.text);
    if (!split) {
      index++;
      continue;
    }
    if (split.key === "name") {
      policy.name = split.value;
      index++;
      continue;
    }
    if (split.key === "on") {
      const block = readBlock(lines, index + 1, 2);
      policy.triggers = block.lines.filter((entry) => !entry.blank).map((entry) => entry.text);
      index = block.next;
      continue;
    }
    if (split.key === "env") {
      const block = readBlock(lines, index + 1, 2);
      policy.env = readMapping(block.lines, 2);
      index = block.next;
      continue;
    }
    index++;
  }
  while (index < lines.length) {
    const line = lines[index];
    if (line.blank) {
      index++;
      continue;
    }
    if (line.indent < 2) break;
    if (line.indent > 2) {
      index++;
      continue;
    }
    const header = /^([A-Za-z0-9_-]+):\s*$/u.exec(line.text);
    if (!header) {
      index++;
      continue;
    }
    const block = readBlock(lines, index + 1, 4);
    policy.jobs.push(parseJob(header[1], block.lines));
    index = block.next;
  }
  return policy;
}

type Producer = {
  workflow: string;
  job: string;
  jobId: string;
  os: string;
  platform: string;
  shard: string;
  runner: string[];
};

type RequiredCheck = { workflow: string; job: string; app: string; appId: number };

type RuntimeEnvManifest = {
  version: number;
  mode: string;
  allowlist: string[];
  fixed: Record<string, string>;
};

function renderName(template: string | undefined, leg: Record<string, string>): string {
  if (!template) return "";
  return template.replace(/\$\{\{\s*matrix\.([A-Za-z0-9_]+)\s*\}\}/gu, (_all, key: string) => leg[key] ?? "");
}

function parseRunner(value: string | undefined): string[] {
  if (!value) return [];
  let text = value.trim();
  if ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"')))
    text = text.slice(1, -1);
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      return [];
    }
  }
  return [];
}

function producersOf(workflowPath: string, workflow: WorkflowPolicy): Producer[] {
  const producers: Producer[] = [];
  for (const job of workflow.jobs) {
    for (const leg of job.legs.length ? job.legs : [{}]) {
      producers.push({
        workflow: workflowPath,
        job: renderName(job.name, leg),
        jobId: job.id,
        os: leg.os ?? "",
        platform: leg.platform ?? "",
        shard: leg.shard ?? "",
        runner: parseRunner(leg.runner ?? job.runsOn),
      });
    }
  }
  return producers;
}

function logicalCommands(step: WorkflowStep): string[] {
  if (!step.run) return [];
  const commands: string[] = [];
  let inHeredoc = false;
  let buffer = "";
  for (const rawLine of step.run.split("\n")) {
    const line = rawLine.trim();
    if (inHeredoc) {
      if (/^[A-Z_]+$/u.test(line)) inHeredoc = false;
      continue;
    }
    if (line.startsWith("#")) continue;
    if (/<<-?\s*['"]?[A-Z_]+['"]?/u.test(line)) {
      inHeredoc = true;
      continue;
    }
    if (line.endsWith("\\")) {
      buffer += `${line.slice(0, -1).trim()} `;
      continue;
    }
    const full = `${buffer}${line}`.trim();
    buffer = "";
    if (full) commands.push(full);
  }
  if (buffer.trim()) commands.push(buffer.trim());
  return commands;
}

function commandLines(job: WorkflowJob): string[] {
  return job.steps.flatMap(logicalCommands);
}

function jobText(job: WorkflowJob): string {
  const parts: string[] = [job.id, job.name ?? "", job.runsOn ?? "", job.if ?? ""];
  for (const [key, value] of Object.entries(job.env)) parts.push(`${key}=${value}`);
  for (const [key, value] of Object.entries(job.outputs)) parts.push(`${key}=${value}`);
  for (const step of job.steps) {
    parts.push(step.id ?? "", step.name ?? "", step.uses ?? "", step.if ?? "", step.run ?? "");
    for (const [key, value] of Object.entries(step.with)) parts.push(`${key}=${value}`);
    for (const [key, value] of Object.entries(step.env)) parts.push(`${key}=${value}`);
  }
  return parts.join("\n");
}

const ENVIRONMENT_CONDITION = /\benv\.[A-Za-z_]/u;
const FILE_PRESENCE_CONDITION = /\b(?:hashFiles|fileExists)\(/u;
const OUTCOME_CONDITION = /\b(?:success|failure|cancelled)\(/u;
const ALWAYS_JOB_CONDITION = /\balways\(/u;
const AVAILABILITY_PROBE = /\b(?:command -v|type -p)\s|\bwhich\s+[A-Za-z_]/u;
const FILE_PRESENCE_PROBE = /\btest\s+-[ef]\s|\[\s+-[ef]\s/u;
const ENVIRONMENT_BRANCH = /\btest\s+-[nz]\s+"?\$\{|\[\s+-[nz]\s+"?\$\{/u;

function switchFindings(job: WorkflowJob): string[] {
  const findings: string[] = [];
  if (job.if) {
    if (ENVIRONMENT_CONDITION.test(job.if)) findings.push(`the workflow selects on an environment variable: ${job.if}`);
    if (FILE_PRESENCE_CONDITION.test(job.if)) findings.push(`the workflow selects on file presence: ${job.if}`);
    if (ALWAYS_JOB_CONDITION.test(job.if)) findings.push(`the workflow uses always() on a job condition: ${job.if}`);
    const allowedFanInCancelGuard = job.id === "g6-slow" && job.if === G6_SLOW_FAN_IN_IF;
    if (!allowedFanInCancelGuard && OUTCOME_CONDITION.test(job.if))
      findings.push(`the workflow selects on a previous outcome: ${job.if}`);
  }
  for (const step of job.steps) {
    if (!step.if) continue;
    if (ENVIRONMENT_CONDITION.test(step.if))
      findings.push(`the workflow selects on an environment variable: ${step.if}`);
    if (FILE_PRESENCE_CONDITION.test(step.if)) findings.push(`the workflow selects on file presence: ${step.if}`);
    if (OUTCOME_CONDITION.test(step.if)) findings.push(`the workflow selects on a previous outcome: ${step.if}`);
  }
  for (const line of commandLines(job)) {
    if (AVAILABILITY_PROBE.test(line)) findings.push(`the workflow probes tool availability: ${line}`);
    if (FILE_PRESENCE_PROBE.test(line)) findings.push(`the workflow probes file presence: ${line}`);
    if (ENVIRONMENT_BRANCH.test(line)) findings.push(`the workflow branches on an environment value: ${line}`);
  }
  return findings;
}

const NODE_EVALUATION_SURFACE = [
  ".superman/ci/raw-gates.ts",
  ".superman/ci/coverage.ts",
  ".superman/ci/pr-policy.ts",
  ".superman/ci/quality.ts",
  ".superman/ci/direct-gates.ts",
];

function stripGhaExpressions(line: string): string {
  return line.replace(/\$\{\{[^}]*\}\}/gu, "");
}

function fallbackFindings(job: WorkflowJob): string[] {
  const findings: string[] = [];
  for (const line of commandLines(job)) {
    for (const surface of NODE_EVALUATION_SURFACE)
      if (line.includes(surface)) findings.push(`the workflow evaluates the retired Node surface: ${line}`);
    if (stripGhaExpressions(line).includes("||")) findings.push(`the workflow carries a fallback operator: ${line}`);
  }
  return findings;
}

function blanketFindings(job: WorkflowJob): string[] {
  const findings: string[] = [];
  const text = jobText(job);
  if (text.includes(BLANKET_GRANT)) findings.push(`the workflow grants every capability with ${BLANKET_GRANT}`);
  const short = new RegExp(`(?<![\\w-])${BLANKET_SHORT}(?![\\w-])`, "u");
  if (short.test(text)) findings.push(`the workflow grants every capability with ${BLANKET_SHORT}`);
  return findings;
}

type DenoInvocation = {
  line: string;
  flags: string[];
  script: string;
  hasEnvI: boolean;
  envAssignments: Record<string, string>;
};

function denoInvocations(job: WorkflowJob): DenoInvocation[] {
  const invocations: DenoInvocation[] = [];
  for (const line of commandLines(job)) {
    const match = /(?:^|\s)(?:"?\$\{?(?:SUPERMAN_)?DENO_BIN\}?"?|deno)\s+run\s+(.+)$/u.exec(line);
    if (!match) continue;
    const prefix = line.slice(0, match.index).trim();
    const tokens = match[1].split(/\s+/u);
    const flags: string[] = [];
    let script = "";
    for (const token of tokens) {
      if (!script && token.startsWith("--")) {
        flags.push(token);
      } else if (!script) {
        script = token;
        break;
      }
    }
    const envMatch = /^(?:exec\s+)?env\s+-i\s+(.+)$/u.exec(prefix);
    const envAssignments: Record<string, string> = {};
    if (envMatch) {
      for (const pair of envMatch[1].matchAll(/([A-Za-z_][A-Za-z0-9_]*)=("(?:[^"\\]|\\.)*"|\S+)/gu)) {
        envAssignments[pair[1]] = pair[2];
      }
    }
    invocations.push({ line, flags, script, hasEnvI: Boolean(envMatch), envAssignments });
  }
  return invocations;
}

function permissionProfileFindings(job: WorkflowJob): string[] {
  const findings: string[] = [];
  const invocations = denoInvocations(job);
  if (!invocations.length) findings.push(`job ${job.id} runs no Deno subject`);
  for (const invocation of invocations) {
    if (JSON.stringify(invocation.flags) === JSON.stringify(REVIEWED_FLAGS)) continue;
    findings.push(`job ${job.id} does not carry the reviewed permission profile: ${invocation.flags.join(" ")}`);
  }
  return findings;
}

function envAllowlistFindings(job: WorkflowJob, manifest: RuntimeEnvManifest): string[] {
  const findings: string[] = [];
  const allowed = new Set([...manifest.allowlist, ...Object.keys(manifest.fixed)]);
  const invocations = denoInvocations(job);
  if (!invocations.length) findings.push(`job ${job.id} runs no Deno subject`);
  for (const invocation of invocations) {
    if (!invocation.hasEnvI) {
      findings.push(`job ${job.id} invokes Deno without env -i allowlist: ${invocation.line}`);
      continue;
    }
    for (const key of Object.keys(invocation.envAssignments)) {
      if (!allowed.has(key)) findings.push(`job ${job.id} passes unreviewed env var ${key} under env -i`);
    }
    for (const [fixedKey, fixedValue] of Object.entries(manifest.fixed)) {
      const actual = invocation.envAssignments[fixedKey]?.replace(/^["']|["']$/gu, "");
      if (actual !== fixedValue) {
        findings.push(`job ${job.id} does not pin fixed env var ${fixedKey}=${fixedValue} (got ${String(actual)})`);
      }
    }
  }
  return findings;
}

const DIRECT_DENO = /(?:\bdeno|"?\$\{?(?:SUPERMAN_)?DENO_BIN\}?"?)\s+(?:run\s+)?(?:test|lint|fmt|coverage|task)\b/u;

function directDenoFindings(job: WorkflowJob): string[] {
  const findings: string[] = [];
  for (const line of commandLines(job))
    if (DIRECT_DENO.test(line)) findings.push(`the workflow calls a banned Deno subcommand: ${line}`);
  return findings;
}

function platformFindings(job: WorkflowJob): string[] {
  const findings: string[] = [];
  const recorded = new Map(PLATFORMS.map((entry) => [entry.os, entry]));
  if (job.legs.length !== recorded.size)
    findings.push(`the bootstrap matrix covers ${job.legs.length} platforms, not ${recorded.size}`);
  for (const leg of job.legs) {
    const expected = recorded.get(leg.os ?? "");
    if (!expected) {
      findings.push(`the bootstrap matrix covers an unrecorded platform: ${leg.os ?? "(unnamed)"}`);
      continue;
    }
    if ((leg.platform ?? "") !== expected.platform)
      findings.push(`the bootstrap matrix binds ${leg.os} to ${leg.platform}, not ${expected.platform}`);
    const runner = parseRunner(leg.runner);
    if (JSON.stringify(runner) !== JSON.stringify(expected.runner))
      findings.push(`the bootstrap matrix runs ${leg.os} on ${runner.join(", ")}, not ${expected.runner.join(", ")}`);
  }
  return findings;
}

const LEVEL_CONTEXTS: Record<string, string[]> = {
  workflow: ["github", "inputs", "vars", "secrets"],
  job: ["github", "inputs", "vars", "secrets", "needs", "strategy", "matrix"],
  "job-outputs": ["github", "inputs", "vars", "secrets", "needs", "strategy", "matrix", "steps"],
  step: ["github", "inputs", "vars", "secrets", "needs", "strategy", "matrix", "runner", "env", "job", "steps"],
};

function contextFindings(entries: Record<string, string>, level: string): string[] {
  const allowed = LEVEL_CONTEXTS[level] ?? [];
  const findings: string[] = [];
  for (const [key, value] of Object.entries(entries))
    for (const match of value.matchAll(/\$\{\{\s*([A-Za-z_][A-Za-z0-9_]*)/gu))
      if (!allowed.includes(match[1]))
        findings.push(`the ${level} environment ${key} names ${match[1]}, which that level does not have`);
  return findings;
}

function rawDumpFindings(job: WorkflowJob): string[] {
  const findings: string[] = [];
  for (const step of job.steps) {
    if (!(step.uses ?? "").startsWith("actions/upload-artifact@")) continue;
    const path = step.with?.path ?? "";
    const entries = path
      .split("\n")
      .map((entry) => entry.trim())
      .filter((entry) => entry && !entry.startsWith("!"));
    const uploadsDirectory = entries.some((entry) => entry.endsWith("/") || !entry.endsWith(".json"));
    if (uploadsDirectory && !/!.*v8/u.test(path))
      findings.push(`the artifact ${step.with?.name ?? "(unnamed)"} uploads the raw coverage dumps`);
  }
  return findings;
}

function sourceBindingFindings(workflow: WorkflowPolicy, job: WorkflowJob): string[] {
  const findings: string[] = [];
  const checkout = job.steps.find((step) => (step.uses ?? "").startsWith("actions/checkout@"));
  if (!checkout) findings.push(`job ${job.id} does not check the source out`);
  else if ((checkout.with["fetch-depth"] ?? "") !== "0")
    findings.push(`job ${job.id} checks out a shallow history: fetch-depth ${checkout.with["fetch-depth"]}`);
  if ((workflow.env.HEAD_SHA ?? "") !== expression("github.event.pull_request.head.sha"))
    findings.push(`HEAD_SHA is bound to ${workflow.env.HEAD_SHA}, not the pull-request head commit`);
  if ((workflow.env.BASE_SHA ?? "") !== expression("github.event.pull_request.base.sha"))
    findings.push(`BASE_SHA is bound to ${workflow.env.BASE_SHA}, not the pull-request base commit`);
  if ("GITHUB_SHA" in workflow.env) findings.push("the workflow overrides GITHUB_SHA");
  if ("GITHUB_REF" in workflow.env) findings.push("the workflow overrides GITHUB_REF");
  for (const [key, value] of Object.entries(workflow.env))
    if (key.endsWith("_REF") && key !== "HEAD_REF" && key !== "BASE_REF")
      findings.push(`the workflow binds ${key} to a ref: ${value}`);
  return findings;
}

function denoProvisionIndex(job: WorkflowJob): number {
  return job.steps.findIndex(
    (step) => (step.run ?? "").includes("SUPERMAN_DENO_BIN") && (step.run ?? "").includes("extract-zip.ts"),
  );
}

function frozenPnpmInstallFindings(job: WorkflowJob): string[] {
  const findings: string[] = [];
  const installSteps = job.steps.filter((step) => (step.run ?? "").includes("pnpm install"));
  if (installSteps.length !== 1) {
    findings.push(`job ${job.id} must declare exactly one pnpm install step, found ${installSteps.length}`);
    return findings;
  }
  if ((installSteps[0].run ?? "").trim() !== FROZEN_PNPM_INSTALL) {
    findings.push(`job ${job.id} pnpm install must be exact "${FROZEN_PNPM_INSTALL}"`);
  }
  return findings;
}

function stepOrderFindings(job: WorkflowJob): string[] {
  const findings: string[] = [];
  const denoInstallIdx = denoProvisionIndex(job);
  const preInstallIdx = job.steps.findIndex((step) => (step.run ?? "").includes("src/main.ts gate ci --gate G8"));
  const pnpmSetupIdx = job.steps.findIndex((step) => (step.uses ?? "").startsWith("pnpm/action-setup@"));
  const pnpmInstallIdx = job.steps.findIndex((step) => (step.run ?? "").includes("pnpm install"));
  if (denoInstallIdx < 0) findings.push(`job ${job.id} does not provision checksum-locked Deno`);
  if (preInstallIdx < 0) findings.push(`job ${job.id} does not run pre-install src/main.ts gate ci --gate G8`);
  if (pnpmSetupIdx < 0) findings.push(`job ${job.id} does not run pnpm/action-setup`);
  if (pnpmInstallIdx < 0) findings.push(`job ${job.id} does not run pnpm install`);
  if (denoInstallIdx >= 0 && preInstallIdx >= 0 && denoInstallIdx >= preInstallIdx)
    findings.push(`job ${job.id} must provision Deno before pre-install policy`);
  if (preInstallIdx >= 0 && pnpmSetupIdx >= 0 && preInstallIdx >= pnpmSetupIdx)
    findings.push(`job ${job.id} must run pre-install policy before pnpm/action-setup`);
  if (preInstallIdx >= 0 && pnpmInstallIdx >= 0 && preInstallIdx >= pnpmInstallIdx)
    findings.push(`job ${job.id} must run pre-install policy before pnpm install`);
  if (pnpmSetupIdx >= 0 && pnpmInstallIdx >= 0 && pnpmSetupIdx >= pnpmInstallIdx)
    findings.push(`job ${job.id} must run pnpm/action-setup before pnpm install`);
  return [...findings, ...frozenPnpmInstallFindings(job)];
}

function nightlyShardOrderFindings(job: WorkflowJob): string[] {
  const findings: string[] = [];
  const denoInstallIdx = denoProvisionIndex(job);
  const pnpmSetupIdx = job.steps.findIndex((step) => (step.uses ?? "").startsWith("pnpm/action-setup@"));
  const pnpmInstallIdx = job.steps.findIndex((step) => (step.run ?? "").includes("pnpm install"));
  if (denoInstallIdx < 0) findings.push(`job ${job.id} does not provision checksum-locked Deno`);
  if (pnpmSetupIdx < 0) findings.push(`job ${job.id} does not run pnpm/action-setup`);
  if (pnpmInstallIdx < 0) findings.push(`job ${job.id} does not run pnpm install`);
  if (denoInstallIdx >= 0 && pnpmSetupIdx >= 0 && denoInstallIdx >= pnpmSetupIdx)
    findings.push(`job ${job.id} must provision Deno before pnpm/action-setup`);
  if (pnpmSetupIdx >= 0 && pnpmInstallIdx >= 0 && pnpmSetupIdx >= pnpmInstallIdx)
    findings.push(`job ${job.id} must run pnpm/action-setup before pnpm install`);
  return [...findings, ...frozenPnpmInstallFindings(job)];
}

function denoOnlyFindings(job: WorkflowJob): string[] {
  const findings: string[] = [];
  if (denoProvisionIndex(job) < 0) findings.push(`job ${job.id} does not provision checksum-locked Deno`);
  if (job.steps.some((step) => (step.uses ?? "").startsWith("pnpm/action-setup@")))
    findings.push(`Deno-only job ${job.id} must not run pnpm/action-setup`);
  if (job.steps.some((step) => (step.run ?? "").includes("pnpm install")))
    findings.push(`Deno-only job ${job.id} must not run pnpm install`);
  return findings;
}

function isArchgateInstallStep(step: WorkflowStep): boolean {
  const run = step.run ?? "";
  return run.includes(".superman/ci/tool-assets.json") && /\barchgate\b/u.test(run);
}

function extractNodeHeredoc(run: string): string | undefined {
  const match = /node\s+--input-type=module\s+<<'NODE'\n([\s\S]*?)\nNODE(?:\n|$)/u.exec(run);
  return match?.[1];
}

function stripJsLineComments(script: string): string {
  return script
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");
}

function allExecFileSyncCallsDisableShell(code: string): boolean {
  for (const match of code.matchAll(/\bshell\s*:\s*([^\s,}\]]+)/gu)) {
    if (match[1] !== "false") return false;
  }
  const calls = code.split("\n").filter((line) => /\bexecFileSync\s*\(/u.test(line));
  return calls.length > 0 && calls.every((line) => /\bshell\s*:\s*false\b/u.test(line));
}

function archgateStepContentFindings(jobId: string, step: WorkflowStep): string[] {
  const script = extractNodeHeredoc(step.run ?? "");
  if (!script) return [`job ${jobId} archgate provisioning must embed a node --input-type=module heredoc`];
  const code = stripJsLineComments(script);
  const singleToolArchgate = jobId !== "bootstrap";
  const checks: Array<[boolean, string]> = [
    [Boolean(step.env.EXPECTED_PLATFORM), `job ${jobId} archgate provisioning omits EXPECTED_PLATFORM`],
    [code.includes("EXPECTED_PLATFORM"), `job ${jobId} archgate provisioning skips platform check`],
    [
      /createHash\('sha256'\)\.update\(bytes\)\.digest\('hex'\)\s*!==\s*asset\.sha256/u.test(code),
      `job ${jobId} archgate provisioning skips SHA-256 verification`,
    ],
    [
      /if\s*\(\s*asset\.binarySha256\s*\)/u.test(code) && /!==\s*asset\.binarySha256/u.test(code),
      `job ${jobId} archgate provisioning omits optional binarySha256 verification`,
    ],
    [code.includes("https://github.com/"), `job ${jobId} archgate provisioning omits GitHub release URL guard`],
    [
      /\b(?:join|resolve)\(\s*process\.env\.RUNNER_TEMP\b/u.test(code),
      `job ${jobId} archgate provisioning omits RUNNER_TEMP isolation`,
    ],
    [
      allExecFileSyncCallsDisableShell(code),
      `job ${jobId} archgate provisioning must invoke every execFileSync with shell: false`,
    ],
    [code.includes("--version"), `job ${jobId} archgate provisioning does not verify --version`],
    [
      !singleToolArchgate || /versionOutput\.trim\(\)\s*!==\s*archgatePolicy\.version/u.test(code),
      `job ${jobId} archgate provisioning does not enforce pinned archgate version`,
    ],
    [
      /appendFileSync\(\s*process\.env\.GITHUB_ENV\s*,\s*`(?:ARCHGATE_BIN=|\$\{tool\.toUpperCase\(\)\}_BIN=)\$\{binary\}\\n`\s*\)/u.test(
        code,
      ),
      `job ${jobId} archgate provisioning does not export ARCHGATE_BIN to GITHUB_ENV`,
    ],
    [
      /appendFileSync\(\s*process\.env\.GITHUB_PATH\s*,\s*`\$\{directory\}\\n`\s*\)/u.test(code),
      `job ${jobId} archgate provisioning does not add archgate directory to GITHUB_PATH`,
    ],
  ];
  return checks.filter(([ok]) => !ok).map(([, message]) => message);
}

function archgateEnvForwardingFindings(job: WorkflowJob): string[] {
  const cliGates = denoInvocations(job).filter(
    (item) => item.script === "src/main.ts" && !item.line.includes("gate ci --gate G8"),
  );
  if (!cliGates.length) return [`job ${job.id} does not invoke src/main.ts gate`];
  const findings: string[] = [];
  const expectedArchgateEnv = `"\${ARCHGATE_BIN:-}"`;
  for (const inv of cliGates) {
    if (inv.envAssignments.ARCHGATE_BIN !== expectedArchgateEnv)
      findings.push(`job ${job.id} src/main.ts env -i does not forward ARCHGATE_BIN`);
    if (inv.envAssignments.PATH !== '"$PATH"') findings.push(`job ${job.id} src/main.ts env -i does not forward PATH`);
  }
  return findings;
}

function archgateProvisioningFindings(job: WorkflowJob, options?: { requiresPreInstallG8?: boolean }): string[] {
  const installIdx = job.steps.findIndex(isArchgateInstallStep);
  if (installIdx < 0) return [`job ${job.id} does not provision checksum-locked archgate`];
  const findings = archgateStepContentFindings(job.id, job.steps[installIdx]);
  const requiresPreInstall = options?.requiresPreInstallG8 ?? true;
  if (requiresPreInstall) {
    const preInstallIdx = job.steps.findIndex((step) => (step.run ?? "").includes("src/main.ts gate ci --gate G8"));
    if (preInstallIdx < 0 || installIdx <= preInstallIdx)
      findings.push(`job ${job.id} must provision archgate after pre-install policy`);
  } else {
    const pnpmInstallIdx = job.steps.findIndex((step) => (step.run ?? "").includes("pnpm install"));
    if (pnpmInstallIdx < 0 || installIdx <= pnpmInstallIdx)
      findings.push(`job ${job.id} must provision archgate after pnpm install`);
  }
  const gateIdx = job.steps.findIndex(
    (step) =>
      (step.run ?? "").includes(COVERAGE_COLLECTOR) ||
      ((step.run ?? "").includes("src/main.ts gate ") && !(step.run ?? "").includes("--gate G8")),
  );
  if (gateIdx < 0 || installIdx >= gateIdx)
    findings.push(`job ${job.id} must provision archgate before coverage/gate execution`);
  return [...findings, ...archgateEnvForwardingFindings(job)];
}

const GH_EXPR_OPEN = "$" + "{{";

function cliInvocationIdentityFindings(job: WorkflowJob, inv: DenoInvocation, expectedJobName: string): string[] {
  const findings: string[] = [];
  if (inv.envAssignments.SUPERMAN_WORKFLOW !== '".github/workflows/ci.yml"') {
    findings.push(`job ${job.id} src/main.ts invocation omits SUPERMAN_WORKFLOW=".github/workflows/ci.yml"`);
  }
  if (inv.envAssignments.SUPERMAN_JOB !== expectedJobName) {
    findings.push(`job ${job.id} src/main.ts invocation omits SUPERMAN_JOB=${expectedJobName}`);
  }
  for (const key of ["GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "RUNNER_NAME"] as const) {
    if (inv.envAssignments[key] !== `"\${${key}:-}"`) {
      findings.push(`job ${job.id} src/main.ts invocation omits ${key}`);
    }
  }
  return findings;
}

const HANDS_SHELL_TO_SUPERMAN =
  /^exec env -i (?:\w+=(?:"[^"]*"|[^"\s|&;()]+) )*"\$SUPERMAN_DENO_BIN" run (?:--[^\s|&;()]+ )*src\/main\.ts [^|&;()]*$/u;
const STARTS_COVERAGE_COLLECTOR =
  /^env -i (?:(?:\w+=(?:"[^"]*"|[^"\s|&;()]+)|\$\{\w+:\+\w+="[^"]*"\}) )*"\$SUPERMAN_DENO_BIN" run (?:--[^\s|&;()]+ )*src\/main\.ts gate coverage --mode "\$COVERAGE_MODE"$/u;
const HERE_DOCUMENT_OR_SUBSTITUTION = /<<|\$\(|`/u;
const EXEC_COMMAND = /(?:^|[;&|]\s*)exec\s/u;
const DENO_INVOCATION = /(?:^|[\s;|&])(?:"?\$\{?(?:SUPERMAN_)?DENO_BIN\}?"?(?:\s|$|[;|&])|deno\s+\S+)/u;

function nonSupermanExecFinding(jobId: string, stepName: string | undefined, command: string): string | undefined {
  if (!EXEC_COMMAND.test(command)) return undefined;
  if (command.includes(COVERAGE_COLLECTOR))
    return `job ${jobId} hands its shell to a collector that handles no signal: ${String(stepName)}`;
  if (command.includes("src/main.ts")) return undefined;
  if (DENO_INVOCATION.test(command))
    return `job ${jobId} hands its shell to a non-superman Deno script: ${String(stepName)}`;
  return undefined;
}

function shellHandoverFindings(job: WorkflowJob): string[] {
  const findings: string[] = [];
  for (const step of job.steps) {
    const commands = logicalCommands(step).map(stripGhaExpressions);
    const script = step.run ?? "";
    const isOneCommand = commands.length === 1 && !HERE_DOCUMENT_OR_SUBSTITUTION.test(script);
    const stepExecFindings = commands
      .map((command) => nonSupermanExecFinding(job.id, step.name, command))
      .filter((finding): finding is string => finding !== undefined);
    const isCoverageCollectorStep =
      (isOneCommand && STARTS_COVERAGE_COLLECTOR.test(commands[0])) ||
      stepExecFindings.some((finding) => finding.includes("collector that handles no signal"));
    if (
      script.includes("src/main.ts") &&
      !isCoverageCollectorStep &&
      !(isOneCommand && HANDS_SHELL_TO_SUPERMAN.test(commands[0]))
    )
      findings.push(`job ${job.id} does not hand its shell to superman: ${String(step.name)}`);
    findings.push(...stepExecFindings);
  }
  return findings;
}

function legacyScriptCutoverFindings(job: WorkflowJob): string[] {
  const findings: string[] = [];
  for (const inv of denoInvocations(job)) {
    if (inv.script === RETIRED_STAGE_EVALUATOR) {
      findings.push(`job ${job.id} still invokes raw-gates.ts instead of src/main.ts`);
    }
    if (inv.script === RETIRED_POLICY_EVALUATOR) {
      findings.push(`job ${job.id} still invokes pr-policy.ts instead of src/main.ts gate ci --gate G8`);
    }
  }
  return findings;
}

function cliGateCutoverFindings(jobs: readonly WorkflowJob[]): string[] {
  const findings = jobs.flatMap(legacyScriptCutoverFindings);
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const expectedJobs: Array<[string, string, string[]]> = [
    [
      "bootstrap",
      `"bootstrap (${GH_EXPR_OPEN} matrix.os }})"`,
      [
        "src/main.ts gate ci --gate G8",
        "src/main.ts gate ci --receipt .superman-ci/bootstrap.json",
        ...NIGHTLY_BOOTSTRAP_GATES.map(
          (gate) => `src/main.ts gate nightly --gate ${gate} --receipt .superman-ci/nightly-${gate.toLowerCase()}.json`,
        ),
      ],
    ],
    [
      "nightly-g6-shard",
      `"nightly-g6-shard (${GH_EXPR_OPEN} matrix.shard }})"`,
      [
        `src/main.ts gate nightly --gate G6 --mutation-shard ${GH_EXPR_OPEN} matrix.shard }}/${NIGHTLY_SHARD_COUNT} --receipt .superman-ci/nightly-g6-shard-${GH_EXPR_OPEN} matrix.shard }}.json`,
      ],
    ],
    [
      "nightly-g6-shard-wave-1",
      `"nightly-g6-shard (${GH_EXPR_OPEN} matrix.shard }})"`,
      [
        `src/main.ts gate nightly --gate G6 --mutation-shard ${GH_EXPR_OPEN} matrix.shard }}/${NIGHTLY_SHARD_COUNT} --receipt .superman-ci/nightly-g6-shard-${GH_EXPR_OPEN} matrix.shard }}.json`,
      ],
    ],
    [
      "nightly-g6-shard-wave-2",
      `"nightly-g6-shard (${GH_EXPR_OPEN} matrix.shard }})"`,
      [
        `src/main.ts gate nightly --gate G6 --mutation-shard ${GH_EXPR_OPEN} matrix.shard }}/${NIGHTLY_SHARD_COUNT} --receipt .superman-ci/nightly-g6-shard-${GH_EXPR_OPEN} matrix.shard }}.json`,
      ],
    ],
    [
      "nightly-g6-shard-wave-3",
      `"nightly-g6-shard (${GH_EXPR_OPEN} matrix.shard }})"`,
      [
        `src/main.ts gate nightly --gate G6 --mutation-shard ${GH_EXPR_OPEN} matrix.shard }}/${NIGHTLY_SHARD_COUNT} --receipt .superman-ci/nightly-g6-shard-${GH_EXPR_OPEN} matrix.shard }}.json`,
      ],
    ],
    [
      "nightly-corpus-merge",
      '"nightly-corpus-merge"',
      [
        `src/main.ts gate nightly-merge --shards "$RUNNER_TEMP/nightly-g6-shards-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" --expected-shards ${NIGHTLY_SHARD_COUNT} --receipt .superman-ci/nightly-corpus-merge.json`,
      ],
    ],
    ["g6-slow-plan", '"g6-slow-plan"', ['src/main.ts gate slow-plan >> "$GITHUB_OUTPUT"']],
    [
      "g6-slow-shard",
      `"g6-slow-shard (${GH_EXPR_OPEN} matrix.shard }})"`,
      [
        "src/main.ts gate ci --gate G8",
        `src/main.ts gate ci --gate G6 --mutation-lane slow --mutation-shard ${GH_EXPR_OPEN} matrix.shard }}/${PR_SLOW_SHARD_COUNT} --shard-leg linux-x64 --receipt .superman-ci/g6-slow-shard-${GH_EXPR_OPEN} matrix.shard }}.json`,
      ],
    ],
    [
      "g6-slow",
      '"g6-slow"',
      [
        "src/main.ts gate ci --gate G8",
        "src/main.ts gate ci --gate G6 --mutation-lane slow --receipt .superman-ci/g6-slow.json",
        `src/main.ts gate slow-merge --shards "$RUNNER_TEMP/g6-slow-shards-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" --expected-shards ${PR_SLOW_SHARD_COUNT} --shard-leg linux-x64 --receipt .superman-ci/g6-slow.json`,
      ],
    ],
  ];
  for (const [jobId, expectedJobName, expectedCommands] of expectedJobs) {
    const job = byId.get(jobId);
    if (!job) {
      findings.push(`missing expected job ${jobId}`);
      continue;
    }
    const cliInvocations = denoInvocations(job).filter((inv) => inv.script === "src/main.ts");
    for (const expectedCommand of expectedCommands) {
      if (!cliInvocations.some((inv) => inv.line.includes(expectedCommand))) {
        findings.push(`job ${job.id} does not invoke ${expectedCommand}`);
      }
    }
    for (const inv of cliInvocations) {
      findings.push(...cliInvocationIdentityFindings(job, inv, expectedJobName));
    }
  }
  return findings;
}

function hardFailingCoverageFindings(bootstrapJob: WorkflowJob): string[] {
  const findings: string[] = [];
  const coverageSteps = bootstrapJob.steps.filter((step) => (step.run ?? "").includes(COVERAGE_COLLECTOR));
  if (coverageSteps.length !== 1)
    findings.push(`bootstrap must run exactly one Deno coverage step, found ${coverageSteps.length}`);
  for (const step of coverageSteps) {
    const run = step.run ?? "";
    if (/set\s+\+e/u.test(run)) findings.push("coverage step must be hard-failing without set +e");
    if (/status.*-ne\s+1/u.test(run)) findings.push("coverage step must not tolerate exit code 1");
    if (!run.includes('--mode "$COVERAGE_MODE"')) findings.push('coverage step must pass --mode "$COVERAGE_MODE"');
  }
  return findings;
}

function sameSequence(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((entry, index) => entry === expected[index]);
}

function nightlyGateConditionFindings(bootstrap: WorkflowJob): string[] {
  const steps = bootstrap.steps.filter((step) => (step.name ?? "").startsWith("Nightly G"));
  const names = steps.map((step) => step.name ?? "");
  const expectedNames = NIGHTLY_BOOTSTRAP_GATES.map((gate) => `Nightly ${gate} via superman gate nightly`);
  if (!sameSequence(names, expectedNames))
    return [`bootstrap's nightly per-gate steps are [${names.join(", ")}], not [${expectedNames.join(", ")}]`];
  return NIGHTLY_BOOTSTRAP_GATES.flatMap((gate, index) => {
    const step = steps[index];
    const expectedIf = gate === "G11" ? NIGHTLY_G11_IF : NIGHTLY_SCHEDULE_IF;
    const command = `src/main.ts gate nightly --gate ${gate}`;
    const conditionFindings =
      step.if === expectedIf ? [] : [`bootstrap's Nightly ${gate} step runs under ${step.if}, not ${expectedIf}`];
    return (step.run ?? "").includes(`${command} `)
      ? conditionFindings
      : [...conditionFindings, `bootstrap's Nightly ${gate} step does not run ${command}`];
  });
}

type WaveLegs = { shard: string; platform: string; runner: string[] };

function waveLegs(job: WorkflowJob): WaveLegs[] {
  return job.legs.map((leg) => ({
    shard: leg.shard,
    platform: leg.platform,
    runner: parseRunner(leg.runner),
  }));
}

function platformWave(firstShard: number): WaveLegs[] {
  return PLATFORMS.map((entry, idx) => ({
    shard: String(idx + firstShard),
    platform: entry.platform,
    runner: entry.runner,
  }));
}

type RuleModule = { default: { rules: Record<string, { check(context: unknown): Promise<void> }> } };

async function checkWithRules(file: string, context: unknown): Promise<void> {
  const loaded = (await import(pathToFileURL(join(repository, ".archgate/adrs", file)).href)) as RuleModule;
  for (const rule of Object.values(loaded.default.rules)) await rule.check(context);
}

async function publishedViolations(source: string, path: string): Promise<string[]> {
  const violations: string[] = [];
  const context = {
    projectRoot: repository,
    scopedFiles: [path],
    changedFiles: [path],
    glob: async (pattern: string) => (pattern === ".github/workflows/*.yml" ? [path] : []),
    readFile: async (file: string) => (file === path ? source : ""),
    report: {
      violation: (detail: { message: string; file?: string; line?: number }) =>
        violations.push(`${detail.file ?? path}:${detail.line ?? 0}: ${detail.message}`),
      warning: () => {},
      info: () => {},
    },
  };
  await checkWithRules("SUP-008-tests-through-superman.rules.ts", context);
  return violations;
}

async function sup010Findings(source: string, path: string): Promise<string[]> {
  const parsed = parseWorkflow(source);
  const jobs = Object.fromEntries(
    parsed.jobs.map((job) => [
      job.id,
      {
        env: job.env,
        steps: job.steps.map((step) => ({ uses: step.uses, with: step.with, env: step.env, run: step.run })),
      },
    ]),
  );
  const findings: string[] = [];
  const context = {
    scopedFiles: [path],
    readYAML: async () => ({ frontmatter: null, content: { env: parsed.env, jobs } }),
    report: {
      violation: (detail: { message: string }) => findings.push(detail.message),
      warning: () => {},
      info: () => {},
    },
  };
  await checkWithRules("SUP-010-per-runner-pnpm-install.rules.ts", context);
  return findings;
}

function mutate(source: string, from: string, to: string): string {
  assert.ok(source.includes(from), `the mutation target is absent from ci.yml: ${from}`);
  return source.replace(from, to);
}

function readRequiredChecks(): RequiredCheck[] {
  const policy = JSON.parse(readFileSync(policyPath, "utf8")) as { requiredChecks: RequiredCheck[] };
  return policy.requiredChecks;
}

type ParsedCi = {
  source: string;
  workflow: WorkflowPolicy;
  producers: Producer[];
  bootstrap: WorkflowJob;
  nightlyG6Shard: WorkflowJob;
  nightlyG6ShardWave1: WorkflowJob;
  nightlyG6ShardWave2: WorkflowJob;
  nightlyG6ShardWave3: WorkflowJob;
  nightlyCorpusMerge: WorkflowJob;
  g6SlowPlan: WorkflowJob;
  g6SlowShard: WorkflowJob;
  g6Slow: WorkflowJob;
};

function requireJob(workflow: WorkflowPolicy, id: string): WorkflowJob {
  const found = workflow.jobs.find((job) => job.id === id);
  assert.ok(found, `ci.yml declares no ${id} job`);
  return found;
}

function readCi(): ParsedCi {
  const source = readFileSync(ciWorkflowPath, "utf8");
  const workflow = parseWorkflow(source);
  const bootstrap = requireJob(workflow, "bootstrap");
  const nightlyG6Shard = requireJob(workflow, "nightly-g6-shard");
  const nightlyG6ShardWave1 = requireJob(workflow, "nightly-g6-shard-wave-1");
  const nightlyG6ShardWave2 = requireJob(workflow, "nightly-g6-shard-wave-2");
  const nightlyG6ShardWave3 = requireJob(workflow, "nightly-g6-shard-wave-3");
  const nightlyCorpusMerge = requireJob(workflow, "nightly-corpus-merge");
  const g6SlowPlan = requireJob(workflow, "g6-slow-plan");
  const g6SlowShard = requireJob(workflow, "g6-slow-shard");
  const g6Slow = requireJob(workflow, "g6-slow");
  return {
    source,
    workflow,
    producers: producersOf(".github/workflows/ci.yml", workflow),
    bootstrap,
    nightlyG6Shard,
    nightlyG6ShardWave1,
    nightlyG6ShardWave2,
    nightlyG6ShardWave3,
    nightlyCorpusMerge,
    g6SlowPlan,
    g6SlowShard,
    g6Slow,
  };
}

function readRuntimeEnv(): RuntimeEnvManifest {
  return JSON.parse(readFileSync(runtimeEnvPath, "utf8")) as RuntimeEnvManifest;
}

function canonicalSort(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalSort);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => [key, canonicalSort((value as Record<string, unknown>)[key])]),
  );
}

function canonicalProfileHashOf(profile: Record<string, unknown>): string {
  const { profileHash: _ignored, ...rest } = profile;
  return createHash("sha256")
    .update(JSON.stringify(canonicalSort(rest)))
    .digest("hex");
}

function profileHardwareIdentity(profile: Record<string, unknown>): Record<string, unknown> {
  const { id: _id, jobs: _jobs, profileHash: _hash, ...hardware } = profile;
  return hardware;
}

test("ci.yml produces all required check producers plus corpus shard/plan/merge jobs with exact SHA-pinned actions, runners, and timeouts", () => {
  const ci = readCi();
  const required = readRequiredChecks();
  for (const check of required) {
    assert.equal(check.workflow, ".github/workflows/ci.yml");
    assert.equal(check.app, "github-actions");
    assert.equal(check.appId, 15368);
    assert.ok(
      ci.producers.some((producer) => producer.job === check.job),
      `missing required check ${check.job}`,
    );
  }
  const expectedProducers = [
    "bootstrap (macos-15)",
    "bootstrap (ubuntu-24.04)",
    "bootstrap (ubuntu-24.04-arm)",
    "g6-slow",
    "g6-slow-plan",
    ...Array.from({ length: PR_SLOW_SHARD_COUNT }, (_, idx) => `g6-slow-shard (${idx})`),
    ...Array.from({ length: NIGHTLY_SHARD_COUNT }, (_, idx) => `nightly-g6-shard (${idx})`),
    "nightly-corpus-merge",
  ].sort();
  assert.deepEqual(ci.producers.map((producer) => producer.job).sort(), expectedProducers);
  assert.deepEqual(
    ci.workflow.jobs.map((job) => job.id),
    [
      "bootstrap",
      "nightly-g6-shard",
      "nightly-g6-shard-wave-1",
      "nightly-g6-shard-wave-2",
      "nightly-g6-shard-wave-3",
      "nightly-corpus-merge",
      "g6-slow",
      "g6-slow-plan",
      "g6-slow-shard",
    ],
  );
  assert.deepEqual(platformFindings(ci.bootstrap), []);
  for (const jobId of ["g6-slow-plan", "g6-slow-shard", "g6-slow", "nightly-corpus-merge"]) {
    const matching = ci.producers.filter((producer) => producer.jobId === jobId);
    assert.ok(matching.length > 0, `no producers for ${jobId}`);
    for (const producer of matching) assert.deepEqual(producer.runner, LINUX_X64_RUNNER, `${producer.job} runner`);
  }
  assert.equal(
    ci.bootstrap.timeoutMinutes,
    `${expression("(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && 60 || 75")}`,
  );
  assert.equal(ci.nightlyG6Shard.timeoutMinutes, "60");
  assert.equal(ci.nightlyG6ShardWave1.timeoutMinutes, "60");
  assert.equal(ci.nightlyG6ShardWave2.timeoutMinutes, "60");
  assert.equal(ci.nightlyG6ShardWave3.timeoutMinutes, "60");
  assert.equal(ci.nightlyCorpusMerge.timeoutMinutes, "15");
  assert.equal(ci.g6SlowPlan.timeoutMinutes, "15");
  assert.equal(ci.g6SlowShard.timeoutMinutes, "195");
  assert.equal(ci.g6Slow.timeoutMinutes, "300");

  for (const job of ci.workflow.jobs) {
    for (const step of job.steps) {
      if (step.uses !== undefined) {
        assert.equal(
          PINNED_ACTIONS.has(step.uses),
          true,
          `job ${job.id} uses unpinned or unreviewed action ${step.uses}`,
        );
      }
    }
  }

  const regrouped = mutate(
    ci.source,
    'runner: \'["self-hosted","Linux","ARM64","r3dlex-linux-arm64"]\'',
    'runner: \'["self-hosted","Linux","ARM64","r3dlex-org"]\'',
  );
  const regroupedFindings = platformFindings(parseWorkflow(regrouped).jobs[0]);
  assert.equal(regroupedFindings.length, 1);
  assert.match(regroupedFindings[0], /r3dlex-linux-arm64/u);
});

test("ci.yml enforces D25 nightly four-wave K=12 corpus sharding, main-only guards, pre-download cleanup, run-unique shard staging, and nightly-corpus-merge", () => {
  const ci = readCi();
  for (const job of [
    ci.bootstrap,
    ci.nightlyG6Shard,
    ci.nightlyG6ShardWave1,
    ci.nightlyG6ShardWave2,
    ci.nightlyG6ShardWave3,
    ci.nightlyCorpusMerge,
  ]) {
    const first = job.steps[0];
    assert.ok(first, `job ${job.id} has no steps`);
    assert.equal(first.name, "The nightly runs on main only", `job ${job.id} must guard main before checkout`);
    assert.equal(
      first.if,
      "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && github.ref != 'refs/heads/main'",
    );
    assert.match(first.run ?? "", /exit 1/u);
  }

  assert.deepEqual(ci.nightlyG6Shard.needs, ["bootstrap"]);
  assert.equal(
    ci.nightlyG6Shard.if,
    "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && needs.bootstrap.result == 'success'",
  );
  assert.equal(ci.nightlyG6Shard.failFast, "false");
  assert.deepEqual(waveLegs(ci.nightlyG6Shard), platformWave(0));

  assert.deepEqual(ci.nightlyG6ShardWave1.needs, ["nightly-g6-shard"]);
  assert.equal(
    ci.nightlyG6ShardWave1.if,
    "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && needs.nightly-g6-shard.result == 'success'",
  );
  assert.equal(ci.nightlyG6ShardWave1.failFast, "false");
  assert.deepEqual(waveLegs(ci.nightlyG6ShardWave1), platformWave(3));

  assert.deepEqual(ci.nightlyG6ShardWave2.needs, ["nightly-g6-shard-wave-1"]);
  assert.equal(
    ci.nightlyG6ShardWave2.if,
    "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && needs.nightly-g6-shard-wave-1.result == 'success'",
  );
  assert.equal(ci.nightlyG6ShardWave2.failFast, "false");
  assert.deepEqual(waveLegs(ci.nightlyG6ShardWave2), platformWave(6));

  assert.deepEqual(ci.nightlyG6ShardWave3.needs, ["nightly-g6-shard-wave-2"]);
  assert.equal(
    ci.nightlyG6ShardWave3.if,
    "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && needs.nightly-g6-shard-wave-2.result == 'success'",
  );
  assert.equal(ci.nightlyG6ShardWave3.failFast, "false");
  assert.deepEqual(waveLegs(ci.nightlyG6ShardWave3), platformWave(9));

  for (const waveJob of [ci.nightlyG6Shard, ci.nightlyG6ShardWave1, ci.nightlyG6ShardWave2, ci.nightlyG6ShardWave3]) {
    const upload = waveJob.steps.find((step) => step.uses === PINNED_UPLOAD_ARTIFACT);
    assert.ok(upload, `${waveJob.id} must upload its shard receipt`);
    assert.equal(upload.if, "always()");
    assert.equal(
      upload.with.name,
      `nightly-g6-shard-attempt-${expression("github.run_attempt")}-${expression("matrix.shard")}`,
    );
    assert.equal(upload.with.path, `.superman-ci/nightly-g6-shard-${expression("matrix.shard")}.json`);
  }

  assert.deepEqual(ci.nightlyCorpusMerge.needs, [
    "nightly-g6-shard",
    "nightly-g6-shard-wave-1",
    "nightly-g6-shard-wave-2",
    "nightly-g6-shard-wave-3",
  ]);
  assert.equal(
    ci.nightlyCorpusMerge.if,
    "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && needs.nightly-g6-shard.result == 'success' && needs.nightly-g6-shard-wave-1.result == 'success' && needs.nightly-g6-shard-wave-2.result == 'success' && needs.nightly-g6-shard-wave-3.result == 'success'",
  );
  assert.deepEqual(denoOnlyFindings(ci.nightlyCorpusMerge), []);

  const nightlyCleanIdx = ci.nightlyCorpusMerge.steps.findIndex(
    (step) => step.run === 'rm -rf "$RUNNER_TEMP/nightly-g6-shards-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"',
  );
  const nightlyDownloadIdx = ci.nightlyCorpusMerge.steps.findIndex((step) => step.uses === PINNED_DOWNLOAD_ARTIFACT);
  const nightlyMergeIdx = ci.nightlyCorpusMerge.steps.findIndex((step) =>
    (step.run ?? "").includes("src/main.ts gate nightly-merge"),
  );
  assert.ok(nightlyCleanIdx >= 0, "nightly-corpus-merge must clean its run-unique shard staging directory");
  assert.ok(nightlyDownloadIdx > nightlyCleanIdx, "nightly-corpus-merge download must follow pre-download cleanup");
  assert.ok(nightlyMergeIdx > nightlyDownloadIdx, "nightly-corpus-merge gate must follow download-artifact");

  const nightlyDownload = ci.nightlyCorpusMerge.steps[nightlyDownloadIdx];
  const runSuffix = `${expression("github.run_id")}-${expression("github.run_attempt")}`;
  assert.equal(nightlyDownload.with.pattern, `nightly-g6-shard-attempt-${expression("github.run_attempt")}-*`);
  assert.equal(nightlyDownload.with.path, `${expression("runner.temp")}/nightly-g6-shards-${runSuffix}`);
  assert.equal(nightlyDownload.with["merge-multiple"], "true");
  assert.equal(
    (ci.nightlyCorpusMerge.steps[nightlyMergeIdx].run ?? "").includes(expression("runner.temp")),
    false,
    "nightly-merge run script must reference $RUNNER_TEMP via shell env, not direct runner.temp GHA interpolation",
  );

  const bootstrapUnshardedNightly = ci.bootstrap.steps.some((step) =>
    /src\/main\.ts gate nightly(?! --gate G(?:1|2|3|5|7|10|11|12|13)\b)/u.test(step.run ?? ""),
  );
  assert.equal(bootstrapUnshardedNightly, false, "bootstrap must not run unsharded whole-scope G6 on nightly");
  const nightlyBootstrapMasquerade = ci.bootstrap.steps.some((step) =>
    /src\/main\.ts gate nightly [^\n]*--receipt \.superman-ci\/bootstrap\.json/u.test(step.run ?? ""),
  );
  assert.equal(
    nightlyBootstrapMasquerade,
    false,
    "single-gate nightly steps must not write .superman-ci/bootstrap.json",
  );

  assert.deepEqual(
    nightlyGateConditionFindings(ci.bootstrap),
    [],
    "each bootstrap nightly per-gate step must run exactly on the nightly triggers, G11 only on linux-x64",
  );
  const unrestrictedG11 = mutate(ci.source, NIGHTLY_G11_IF, NIGHTLY_SCHEDULE_IF);
  const g11Findings = nightlyGateConditionFindings(parseWorkflow(unrestrictedG11).jobs[0]);
  assert.deepEqual(g11Findings, [
    `bootstrap's Nightly G11 step runs under ${NIGHTLY_SCHEDULE_IF}, not ${NIGHTLY_G11_IF}`,
  ]);
});

test("ci.yml enforces D26 PR g6-slow-plan, K=8 g6-slow-shard matrix, pre-download cleanup, run-unique shard staging, and fail-closed g6-slow fan-in", () => {
  const ci = readCi();

  assert.equal(ci.bootstrap.if, `github.event_name != 'pull_request' || ${SAME_REPO_PR_GUARD}`);
  assert.equal(ci.g6SlowPlan.if, `github.event_name == 'pull_request' && ${SAME_REPO_PR_GUARD}`);
  assert.deepEqual(ci.g6SlowPlan.needs, []);
  assert.equal(ci.g6SlowPlan.outputs.mode, expression("steps.plan.outputs.mode"));
  assert.deepEqual(denoOnlyFindings(ci.g6SlowPlan), []);
  const planStep = ci.g6SlowPlan.steps.find((step) => step.id === "plan");
  assert.ok(planStep, "g6-slow-plan must declare step id: plan");
  assert.match(planStep.run ?? "", /src\/main\.ts gate slow-plan >> "\$GITHUB_OUTPUT"/u);

  assert.deepEqual(ci.g6SlowShard.needs, ["g6-slow-plan"]);
  assert.equal(
    ci.g6SlowShard.if,
    `github.event_name == 'pull_request' && ${SAME_REPO_PR_GUARD} && needs.g6-slow-plan.result == 'success' && needs.g6-slow-plan.outputs.mode == 'sharded-refresh'`,
  );
  assert.equal(ci.g6SlowShard.failFast, "false");
  assert.equal(ci.g6SlowShard.maxParallel, String(PR_SLOW_SHARD_MAX_PARALLEL));
  assert.deepEqual(
    ci.g6SlowShard.legs.map((leg) => leg.shard),
    Array.from({ length: PR_SLOW_SHARD_COUNT }, (_, idx) => String(idx)),
  );
  const shardUpload = ci.g6SlowShard.steps.find((step) => step.uses === PINNED_UPLOAD_ARTIFACT);
  assert.ok(shardUpload, "g6-slow-shard must upload attempt-scoped shard artifact");
  assert.equal(shardUpload.if, "always()");
  assert.equal(
    shardUpload.with.name,
    `g6-slow-shard-attempt-${expression("github.run_attempt")}-${expression("matrix.shard")}`,
  );
  assert.equal(shardUpload.with.path, `.superman-ci/g6-slow-shard-${expression("matrix.shard")}.json`);

  assert.deepEqual(ci.g6Slow.needs, ["g6-slow-plan", "g6-slow-shard"]);
  assert.equal(ci.g6Slow.if, G6_SLOW_FAN_IN_IF);

  const planGuardIdx = ci.g6Slow.steps.findIndex(
    (step) =>
      step.if ===
      "needs.g6-slow-plan.result != 'success' || (needs.g6-slow-plan.outputs.mode != 'single' && needs.g6-slow-plan.outputs.mode != 'sharded-refresh')",
  );
  assert.ok(planGuardIdx >= 0, "g6-slow must fail closed when g6-slow-plan fails or outputs an unknown mode");
  assert.match(ci.g6Slow.steps[planGuardIdx].run ?? "", /exit 1/u);

  const slowPnpmSetup = ci.g6Slow.steps.find((step) => step.uses === PINNED_PNPM_SETUP);
  const slowPnpmInstall = ci.g6Slow.steps.find((step) => (step.run ?? "").includes("pnpm install"));
  const slowArchgateInstall = ci.g6Slow.steps.find(isArchgateInstallStep);
  const slowSingleGate = ci.g6Slow.steps.find((step) =>
    (step.run ?? "").includes("src/main.ts gate ci --gate G6 --mutation-lane slow --receipt .superman-ci/g6-slow.json"),
  );
  assert.equal(slowPnpmSetup?.if, G6_SLOW_SINGLE_IF, "g6-slow must skip pnpm/action-setup outside mode=single");
  assert.equal(slowPnpmInstall?.if, G6_SLOW_SINGLE_IF, "g6-slow must skip pnpm install outside mode=single");
  assert.equal(slowArchgateInstall?.if, G6_SLOW_SINGLE_IF, "g6-slow must skip Archgate install outside mode=single");
  assert.equal(slowSingleGate?.if, G6_SLOW_SINGLE_IF, "g6-slow unsharded G6 step must run strictly on mode=single");

  const slowCleanIdx = ci.g6Slow.steps.findIndex(
    (step) => step.run === 'rm -rf "$RUNNER_TEMP/g6-slow-shards-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"',
  );
  const slowDownloadIdx = ci.g6Slow.steps.findIndex((step) => step.uses === PINNED_DOWNLOAD_ARTIFACT);
  const slowMergeIdx = ci.g6Slow.steps.findIndex((step) => (step.run ?? "").includes("src/main.ts gate slow-merge"));
  const shardResultGuardIdx = ci.g6Slow.steps.findIndex(
    (step) => step.if === `${G6_SLOW_SHARDED_IF} && needs.g6-slow-shard.result != 'success'`,
  );
  const slowUploadIdx = ci.g6Slow.steps.findIndex((step) => step.uses === PINNED_UPLOAD_ARTIFACT);

  assert.ok(slowCleanIdx > planGuardIdx, "g6-slow pre-download cleanup must follow the plan guard");
  assert.equal(ci.g6Slow.steps[slowCleanIdx].if, G6_SLOW_SHARDED_IF);
  assert.ok(slowDownloadIdx > slowCleanIdx, "g6-slow download-artifact must follow pre-download cleanup");
  assert.ok(slowMergeIdx > slowDownloadIdx, "g6-slow slow-merge must follow download-artifact");
  assert.ok(
    shardResultGuardIdx > slowMergeIdx,
    "g6-slow must run slow-merge before the shard matrix result guard so diagnostic failure receipts emit",
  );
  assert.ok(slowUploadIdx > shardResultGuardIdx, "g6-slow upload-artifact must run last");

  const slowDownload = ci.g6Slow.steps[slowDownloadIdx];
  const runSuffix = `${expression("github.run_id")}-${expression("github.run_attempt")}`;
  assert.equal(slowDownload.if, G6_SLOW_SHARDED_IF);
  assert.equal(slowDownload.with.pattern, `g6-slow-shard-attempt-${expression("github.run_attempt")}-*`);
  assert.equal(slowDownload.with.path, `${expression("runner.temp")}/g6-slow-shards-${runSuffix}`);
  assert.equal(slowDownload.with["merge-multiple"], "true");

  assert.equal(ci.g6Slow.steps[slowMergeIdx].if, G6_SLOW_SHARDED_IF);
  assert.equal(
    (ci.g6Slow.steps[slowMergeIdx].run ?? "").includes(expression("runner.temp")),
    false,
    "slow-merge run script must reference $RUNNER_TEMP via shell env, not direct runner.temp GHA interpolation",
  );
  assert.match(ci.g6Slow.steps[shardResultGuardIdx].run ?? "", /exit 1/u);
  assert.equal(ci.g6Slow.steps[slowUploadIdx].if, "always()");
  assert.equal(ci.g6Slow.steps[slowUploadIdx].with.name, "g6-slow");
  assert.equal(ci.g6Slow.steps[slowUploadIdx].with.path, ".superman-ci/g6-slow.json");
});

test("execution-profiles.json preserves all 10 base profiles byte-for-byte and adds 10 *-shards sibling profiles in exact bijection with ci.yml", () => {
  const doc = JSON.parse(readFileSync(executionProfilesPath, "utf8")) as {
    version: number;
    profiles: Array<Record<string, unknown>>;
  };
  assert.equal(doc.version, 1);
  assert.equal(doc.profiles.length, 20);
  const byId = new Map(doc.profiles.map((profile) => [String(profile.id), profile]));
  assert.equal(byId.size, 20, "execution-profiles.json must declare 20 unique profile IDs");

  const linuxX64ShardJobs = [
    "g6-slow-plan",
    ...Array.from({ length: PR_SLOW_SHARD_COUNT }, (_, idx) => `g6-slow-shard (${idx})`),
    "nightly-g6-shard (1)",
    "nightly-g6-shard (4)",
    "nightly-g6-shard (7)",
    "nightly-g6-shard (10)",
    "nightly-corpus-merge",
  ];
  const macosArm64ShardJobs = [
    "nightly-g6-shard (0)",
    "nightly-g6-shard (3)",
    "nightly-g6-shard (6)",
    "nightly-g6-shard (9)",
  ];
  const linuxArm64ShardJobs = [
    "nightly-g6-shard (2)",
    "nightly-g6-shard (5)",
    "nightly-g6-shard (8)",
    "nightly-g6-shard (11)",
  ];

  let linuxX64ShardRunnerCount = 0;
  for (const [baseId, expectedBase] of Object.entries(PRESERVED_BASE_PROFILES)) {
    const baseProfile = byId.get(baseId);
    assert.ok(baseProfile, `missing preserved base profile ${baseId}`);
    assert.deepEqual(baseProfile.jobs, expectedBase.jobs, `base profile ${baseId} jobs must stay unchanged`);
    assert.equal(
      baseProfile.profileHash,
      expectedBase.profileHash,
      `base profile ${baseId} profileHash must stay unchanged for main merge-ready admission`,
    );
    assert.equal(baseProfile.profileHash, canonicalProfileHashOf(baseProfile), `canonical hash mismatch on ${baseId}`);

    const shardId = `${baseId}-shards`;
    const shardProfile = byId.get(shardId);
    assert.ok(shardProfile, `missing sibling shard profile ${shardId}`);
    assert.equal(
      shardProfile.profileHash,
      canonicalProfileHashOf(shardProfile),
      `canonical hash mismatch on ${shardId}`,
    );
    assert.deepEqual(
      profileHardwareIdentity(shardProfile),
      profileHardwareIdentity(baseProfile),
      `${shardId} hardware/runner/inventory/access metadata must match ${baseId}`,
    );
    const platform = String(shardProfile.platform);
    const shardJobs = shardProfile.jobs as string[];
    for (const job of shardJobs) {
      assert.equal((baseProfile.jobs as string[]).includes(job), false, `${shardId} job ${job} overlaps ${baseId}`);
    }
    const runners = shardProfile.approvedRunners as Array<{ id: number; name: string }>;
    if (platform === "linux-x64") {
      assert.deepEqual(shardJobs, linuxX64ShardJobs, `linux-x64 shard jobs mismatch on ${shardId}`);
      linuxX64ShardRunnerCount += runners.length;
    } else if (platform === "macos-arm64") {
      assert.deepEqual(shardJobs, macosArm64ShardJobs, `macos-arm64 shard jobs mismatch on ${shardId}`);
    } else if (platform === "linux-arm64") {
      assert.deepEqual(shardJobs, linuxArm64ShardJobs, `linux-arm64 shard jobs mismatch on ${shardId}`);
    } else {
      assert.fail(`unexpected platform ${platform} on ${shardId}`);
    }
  }
  assert.equal(linuxX64ShardRunnerCount, PR_SLOW_SHARD_COUNT);

  const ci = readCi();
  const registeredJobs = [...new Set(doc.profiles.flatMap((profile) => profile.jobs as string[]))].sort();
  const producedJobs = [...new Set(ci.producers.map((producer) => producer.job))].sort();
  assert.deepEqual(
    registeredJobs,
    producedJobs,
    "execution-profiles.json jobs must form an exact bijection with ci.yml",
  );
});

test("retired candidate workflow and inert template are deleted", () => {
  assert.equal(existsSync(retiredCandidateWorkflowPath), false, "deno-candidate.yml must be deleted");
  assert.equal(existsSync(join(repository, RETIRED_WORKFLOW_TEMPLATE)), false, "ci.template.yml must be deleted");
  const workflows = readdirSync(join(repository, ".github/workflows"));
  assert.equal(workflows.includes("deno-candidate.yml"), false);
  for (const file of workflows) {
    const text = readFileSync(join(repository, ".github/workflows", file), "utf8");
    assert.ok(!text.includes("ci.template.yml"), `${file} references retired ci.template.yml`);
  }
});

test("ci.yml enforces Deno, G8 pre-install, pnpm/action-setup, and frozen pnpm install ordering across all jobs", () => {
  const ci = readCi();
  assert.deepEqual(stepOrderFindings(ci.bootstrap), []);
  assert.deepEqual(stepOrderFindings(ci.g6SlowShard), []);
  assert.deepEqual(stepOrderFindings(ci.g6Slow), []);
  assert.deepEqual(nightlyShardOrderFindings(ci.nightlyG6Shard), []);
  assert.deepEqual(nightlyShardOrderFindings(ci.nightlyG6ShardWave1), []);
  assert.deepEqual(nightlyShardOrderFindings(ci.nightlyG6ShardWave2), []);
  assert.deepEqual(nightlyShardOrderFindings(ci.nightlyG6ShardWave3), []);
  assert.deepEqual(denoOnlyFindings(ci.g6SlowPlan), []);
  assert.deepEqual(denoOnlyFindings(ci.nightlyCorpusMerge), []);
  assert.match(ci.source, /binarySha256/u, "ci.yml must verify binarySha256 checksums");

  const missingInstall = mutate(ci.source, `run: ${FROZEN_PNPM_INSTALL}`, "run: echo noop");
  const orderErrors = stepOrderFindings(parseWorkflow(missingInstall).jobs[0]);
  assert.ok(orderErrors.some((msg) => /pnpm install/u.test(msg)));

  const unfrozenInstall = mutate(ci.source, `run: ${FROZEN_PNPM_INSTALL}`, "run: pnpm install --frozen-lockfile");
  const unfrozenErrors = stepOrderFindings(parseWorkflow(unfrozenInstall).jobs[0]);
  assert.ok(unfrozenErrors.some((msg) => /--ignore-scripts --ignore-pnpmfile/u.test(msg)));

  const swappedPnpm = ci.source.replace(
    /(\n {6}- uses: pnpm\/action-setup@[^\n]+\n {8}env:\n {10}npm_config_cache: [^\n]+\n {8}with:\n {10}dest: [^\n]+)(\n {6}- run: pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile)/u,
    "$2$1",
  );
  assert.notEqual(swappedPnpm, ci.source);
  const swappedErrors = stepOrderFindings(parseWorkflow(swappedPnpm).jobs[0]);
  assert.ok(swappedErrors.some((msg) => /pnpm\/action-setup before pnpm install/u.test(msg)));
});

test("ci.yml switches bootstrap, nightly shards/merge, g6-slow-plan/shards/merge, and pre-install to src/main.ts gate with execution identities", () => {
  const ci = readCi();
  assert.deepEqual(cliGateCutoverFindings(ci.workflow.jobs), []);

  const reverted = mutate(
    ci.source,
    "src/main.ts gate ci --gate G6 --mutation-lane slow --receipt .superman-ci/g6-slow.json",
    `${RETIRED_STAGE_EVALUATOR} --stage ci --gate G6 --mutation-lane slow --receipt .superman-ci/g6-slow.json`,
  );
  const revertedFindings = cliGateCutoverFindings(parseWorkflow(reverted).jobs);
  assert.ok(revertedFindings.some((msg) => /raw-gates\.ts/u.test(msg)));

  const missingJob = mutate(ci.source, 'SUPERMAN_JOB="g6-slow"', 'SUPERMAN_JOB="wrong-job"');
  const jobFindings = cliGateCutoverFindings(parseWorkflow(missingJob).jobs);
  assert.ok(jobFindings.some((msg) => /SUPERMAN_JOB="g6-slow"/u.test(msg)));
});

function assertArchgateScriptsParse(t: TestContext, jobs: WorkflowJob[]): void {
  const checkDir = mkdtempSync(join(tmpdir(), "superman-ci-script-check-"));
  t.after(() => rmSync(checkDir, { recursive: true, force: true }));
  for (const job of jobs) {
    const script = extractNodeHeredoc(job.steps.find(isArchgateInstallStep)?.run ?? "");
    assert.ok(script, `job ${job.id} archgate step must embed a node --input-type=module heredoc`);
    const file = join(checkDir, `${job.id}-archgate.mjs`);
    writeFileSync(file, script);
    const checked = runOwned(process.execPath, ["--check", file], {
      cwd: repository,
      env: isolated,
      encoding: "utf8",
      shell: false,
      timeout: 30_000,
    });
    assert.equal(checked.status, 0, `${job.id} archgate script syntax check failed: ${checked.stderr}`);
  }
}

function mutateG6SlowBlock(source: string, pattern: RegExp | string, replacement: string): string {
  const marker = "\n  g6-slow:\n";
  const endMarker = "\n  g6-slow-plan:\n";
  const idx = source.indexOf(marker);
  const endIdx = source.indexOf(endMarker, idx + marker.length);
  assert.notEqual(idx, -1, "g6-slow job block absent from ci.yml");
  assert.notEqual(endIdx, -1, "g6-slow-plan job block absent after g6-slow in ci.yml");
  const head = source.slice(0, idx);
  const block = source.slice(idx, endIdx);
  const tail = source.slice(endIdx);
  const mutatedBlock = block.replace(pattern, replacement);
  assert.notEqual(mutatedBlock, block, `mutation did not match g6-slow block: ${pattern}`);
  return `${head}${mutatedBlock}${tail}`;
}

function assertG6SlowArchgateMutation(source: string, pattern: RegExp, replacement: string, expected: RegExp): void {
  const mutated = mutateG6SlowBlock(source, pattern, replacement);
  const job = parseWorkflow(mutated).jobs.find((entry) => entry.id === "g6-slow");
  assert.ok(job, "mutated ci.yml must retain g6-slow");
  const findings = archgateProvisioningFindings(job);
  assert.equal(findings.length, 1, `expected 1 finding, got: ${findings.join("; ")}`);
  assert.match(findings[0], expected);
}

const G6_ARCHGATE_HEADER = "(\\n {6}- name: Verify platform and install checksum-locked Archgate[\\s\\S]*?)";
const G6_SLOW_ARCHGATE_MUTATIONS: Array<[RegExp, string, RegExp]> = [
  [
    new RegExp(
      `${G6_ARCHGATE_HEADER}appendFileSync\\(process\\.env\\.GITHUB_PATH, \`\\$\\{directory\\}\\\\n\`\\);`,
      "u",
    ),
    "$1// GITHUB_PATH omitted",
    /GITHUB_PATH/u,
  ],
  [
    new RegExp(
      `${G6_ARCHGATE_HEADER}appendFileSync\\(process\\.env\\.GITHUB_PATH, \`\\$\\{directory\\}\\\\n\`\\);`,
      "u",
    ),
    `$1appendFileSync(process.env.GITHUB_PATH, \`\${binary}\\n\`);`,
    /GITHUB_PATH/u,
  ],
  [
    new RegExp(
      `${G6_ARCHGATE_HEADER}appendFileSync\\(process\\.env\\.GITHUB_ENV, \`ARCHGATE_BIN=\\$\\{binary\\}\\\\n\`\\);`,
      "u",
    ),
    "$1// ARCHGATE_BIN omitted",
    /ARCHGATE_BIN/u,
  ],
  [
    new RegExp(
      `${G6_ARCHGATE_HEADER}if \\(createHash\\('sha256'\\)\\.update\\(bytes\\)\\.digest\\('hex'\\) !== asset\\.sha256\\) throw new Error\\('archgate checksum mismatch'\\);`,
      "u",
    ),
    "$1// checksum omitted",
    /SHA-256/u,
  ],
  [new RegExp(`${G6_ARCHGATE_HEADER}if \\(asset\\.binarySha256\\)`, "u"), "$1if (false)", /binarySha256/u],
  [
    new RegExp(`${G6_ARCHGATE_HEADER}!asset\\.url\\.startsWith\\('https://github\\.com/'\\)`, "u"),
    "$1false",
    /GitHub/u,
  ],
  [new RegExp(`${G6_ARCHGATE_HEADER}join\\(process\\.env\\.RUNNER_TEMP`, "u"), "$1join('/tmp'", /RUNNER_TEMP/u],
  [
    new RegExp(
      `${G6_ARCHGATE_HEADER}execFileSync\\('tar', \\['-xzf', archive, '-C', directory\\], \\{ shell: false \\}\\);`,
      "u",
    ),
    "$1execFileSync('tar', ['-xzf', archive, '-C', directory]);",
    /shell: false/u,
  ],
  [
    new RegExp(`${G6_ARCHGATE_HEADER}if \\(versionOutput\\.trim\\(\\) !== archgatePolicy\\.version\\)`, "u"),
    "$1if (false)",
    /pinned archgate version/u,
  ],
  [
    /(\n {6}- name: Verify platform and install checksum-locked Archgate(?:\n {8}if: [^\n]+)?\n {8}env:\n) {10}EXPECTED_PLATFORM: linux-x64/u,
    "$1          OTHER_VAR: linux-x64",
    /omits EXPECTED_PLATFORM/u,
  ],
  [
    /(\n {6}- name: G6 slow lane via superman gate ci[\s\S]*?)ARCHGATE_BIN="\$\{ARCHGATE_BIN:-\}"/u,
    '$1ARCHGATE_BIN=""',
    /src\/main\.ts env -i does not forward ARCHGATE_BIN/u,
  ],
  [
    /\n {6}- name: Verify platform and install checksum-locked Archgate[\s\S]*?\n {10}NODE/u,
    "",
    /does not provision checksum-locked archgate/u,
  ],
];

function assertG6SlowArchgateMutations(source: string): void {
  for (const [pattern, replacement, expected] of G6_SLOW_ARCHGATE_MUTATIONS)
    assertG6SlowArchgateMutation(source, pattern, replacement, expected);
  const swapped = mutateG6SlowBlock(
    source,
    /(\n {6}- name: Verify platform and install checksum-locked Archgate[\s\S]*?\n {10}NODE)(\n {6}- name: G6 slow lane via superman gate ci[\s\S]*?--receipt \.superman-ci\/g6-slow\.json)/u,
    "$2$1",
  );
  const swappedJob = parseWorkflow(swapped).jobs.find((entry) => entry.id === "g6-slow");
  assert.ok(swappedJob, "swapped ci.yml must retain g6-slow");
  const orderFindings = archgateProvisioningFindings(swappedJob);
  assert.equal(orderFindings.length, 1, `expected 1 finding, got: ${orderFindings.join("; ")}`);
  assert.match(orderFindings[0], /before coverage\/gate execution/u);
}

test("ci.yml provisions checksum-locked archgate onto ARCHGATE_BIN and GITHUB_PATH before src/main.ts gate in every dependency-installing job", (t) => {
  const ci = readCi();
  const assets = JSON.parse(readFileSync(toolAssetsPath, "utf8")) as {
    archgate?: { version?: string; "linux-x64"?: { url?: string; sha256?: string } };
  };
  assert.equal(assets.archgate?.version, REVIEWED_ARCHGATE_VERSION);
  assert.match(assets.archgate?.["linux-x64"]?.sha256 ?? "", /^[a-f0-9]{64}$/u);
  assert.ok((assets.archgate?.["linux-x64"]?.url ?? "").startsWith("https://github.com/"));

  assert.deepEqual(archgateProvisioningFindings(ci.bootstrap), []);
  assert.deepEqual(archgateProvisioningFindings(ci.g6SlowShard), []);
  assert.deepEqual(archgateProvisioningFindings(ci.g6Slow), []);
  assert.deepEqual(archgateProvisioningFindings(ci.nightlyG6Shard, { requiresPreInstallG8: false }), []);
  assert.deepEqual(archgateProvisioningFindings(ci.nightlyG6ShardWave1, { requiresPreInstallG8: false }), []);
  assert.deepEqual(archgateProvisioningFindings(ci.nightlyG6ShardWave2, { requiresPreInstallG8: false }), []);
  assert.deepEqual(archgateProvisioningFindings(ci.nightlyG6ShardWave3, { requiresPreInstallG8: false }), []);

  const slowInstall = ci.g6Slow.steps.find(isArchgateInstallStep);
  assert.ok(slowInstall, "g6-slow must include an archgate provisioning step");
  assert.equal(slowInstall.if, G6_SLOW_SINGLE_IF);
  assert.equal(slowInstall.env.EXPECTED_PLATFORM, "linux-x64");
  assertArchgateScriptsParse(t, [
    ci.bootstrap,
    ci.nightlyG6Shard,
    ci.nightlyG6ShardWave1,
    ci.nightlyG6ShardWave2,
    ci.nightlyG6ShardWave3,
    ci.g6SlowShard,
    ci.g6Slow,
  ]);
  assertG6SlowArchgateMutations(ci.source);
});

test("ci.yml never evaluates retired Node CI scripts or carries shell fallback operators", () => {
  const ci = readCi();
  for (const job of ci.workflow.jobs) {
    assert.deepEqual(fallbackFindings(job), [], job.id);
  }
  const fallback = mutate(ci.source, "src/main.ts gate ci --gate G8", ".superman/ci/pr-policy.ts");
  const findings = fallbackFindings(parseWorkflow(fallback).jobs[0]);
  assert.equal(findings.length, 1);
  assert.match(findings[0], /retired Node surface/u);
});

test("ci.yml selects nothing by environment, file presence, tool availability, always(), or success()/failure()/cancelled() outside g6-slow's exact !cancelled() fan-in guard", () => {
  const ci = readCi();
  for (const job of ci.workflow.jobs) {
    assert.deepEqual(switchFindings(job), [], job.id);
  }
  const byAvailability = mutate(ci.source, `run: ${FROZEN_PNPM_INSTALL}`, "run: command -v deno");
  const findings = switchFindings(parseWorkflow(byAvailability).jobs[0]);
  assert.equal(findings.length, 1);
  assert.match(findings[0], /availability/u);

  const alwaysFanIn = mutateG6SlowBlock(
    ci.source,
    `if: ${G6_SLOW_FAN_IN_IF}`,
    `if: ${expression("always() && github.event_name == 'pull_request'")}`,
  );
  const alwaysJob = parseWorkflow(alwaysFanIn).jobs.find((job) => job.id === "g6-slow");
  assert.ok(alwaysJob);
  assert.match(switchFindings(alwaysJob).join("\n"), /uses always\(\) on a job condition/u);

  const unguardedCancel = mutateG6SlowBlock(ci.source, `if: ${G6_SLOW_FAN_IN_IF}`, `if: ${expression("!cancelled()")}`);
  const unguardedJob = parseWorkflow(unguardedCancel).jobs.find((job) => job.id === "g6-slow");
  assert.ok(unguardedJob);
  assert.match(switchFindings(unguardedJob).join("\n"), /previous outcome/u);

  const otherCancelled = mutate(ci.source, "if: github.event_name == 'pull_request'", `if: ${G6_SLOW_FAN_IN_IF}`);
  const otherFindings = parseWorkflow(otherCancelled)
    .jobs.filter((job) => job.id !== "g6-slow")
    .flatMap(switchFindings);
  assert.ok(otherFindings.some((msg) => /previous outcome/u.test(msg)));
});

test("ci.yml carries the reviewed permission profile, no blanket grant, no banned Deno subcommand, and env -i allowlist matching runtime-env.json", () => {
  const ci = readCi();
  const runtimeEnv = readRuntimeEnv();
  assert.equal(runtimeEnv.mode, "env-i-allowlist");
  assert.equal(runtimeEnv.fixed.DENO_NO_UPDATE_CHECK, "1");
  assert.equal(runtimeEnv.fixed.DENO_NO_PACKAGE_JSON, "1");
  for (const job of ci.workflow.jobs) {
    assert.deepEqual(permissionProfileFindings(job), [], job.id);
    assert.deepEqual(blanketFindings(job), [], job.id);
    assert.deepEqual(directDenoFindings(job), [], job.id);
    assert.deepEqual(envAllowlistFindings(job, runtimeEnv), [], job.id);
  }
  const allEnvKeys = new Set(
    ci.workflow.jobs.flatMap((job) => denoInvocations(job).flatMap((inv) => Object.keys(inv.envAssignments))),
  );
  for (const key of runtimeEnv.allowlist) {
    assert.equal(allEnvKeys.has(key), true, `runtime-env.json allowlist var ${key} not passed in ci.yml`);
  }

  const narrowed = mutate(
    ci.source,
    "--allow-read --allow-write --allow-env --allow-run src/main.ts gate ci --gate G8",
    "--allow-read --allow-write --allow-env src/main.ts gate ci --gate G8",
  );
  assert.equal(permissionProfileFindings(parseWorkflow(narrowed).jobs[0]).length, 1);

  const widened = mutate(
    ci.source,
    "--allow-read --allow-write --allow-env --allow-run src/main.ts gate ci --gate G8",
    `--allow-read --allow-write --allow-env --allow-run ${BLANKET_GRANT} src/main.ts gate ci --gate G8`,
  );
  assert.equal(blanketFindings(parseWorkflow(widened).jobs[0]).length, 1);

  const unallowlisted = mutate(
    ci.source,
    "DENO_NO_PACKAGE_JSON=1 \\",
    "DENO_NO_PACKAGE_JSON=1 \\\n            SECRET_LEAK=1 \\",
  );
  const envFindings = envAllowlistFindings(parseWorkflow(unallowlisted).jobs[0], runtimeEnv);
  assert.equal(envFindings.length, 1);
  assert.match(envFindings[0], /SECRET_LEAK/u);

  const banned = mutate(ci.source, `run: ${FROZEN_PNPM_INSTALL}`, 'run: "$SUPERMAN_DENO_BIN" test .superman/ci');
  assert.equal(directDenoFindings(parseWorkflow(banned).jobs[0]).length, 1);
});

const EXEC_ENV_I = "exec env -i ";
const COVERAGE_PASSTHROUGH = 'COVERAGE_MODE="$COVERAGE_MODE"';
const COVERAGE_TIMEOUT_KEY = "COVERAGE_TEST_TIMEOUT_MS";
const COVERAGE_TIMEOUT_PASSTHROUGH = `${COVERAGE_TIMEOUT_KEY}="$${COVERAGE_TIMEOUT_KEY}"`;
const COVERAGE_TIMEOUT_GUARD = `\${${COVERAGE_TIMEOUT_KEY}:+${COVERAGE_TIMEOUT_PASSTHROUGH}}`;
const COVERAGE_TIMEOUT_LEG_BUDGET = expression(`matrix.platform == 'linux-x64' && '2400000' || ''`);
const JOB_DIRECTORY = "`<job>";

type PassthroughReference = { superman: string[]; coverage: string[] };

type ProvisionFamily = {
  stepName: string;
  jobs: readonly string[];
  directoryPrefix: (jobId: string) => string;
};

const PROVISION_FAMILIES: readonly ProvisionFamily[] = [
  {
    stepName: "Verify platform and install checksum-locked Deno",
    jobs: [
      "bootstrap",
      "nightly-g6-shard",
      "nightly-g6-shard-wave-1",
      "nightly-g6-shard-wave-2",
      "nightly-g6-shard-wave-3",
      "nightly-corpus-merge",
      "g6-slow",
      "g6-slow-plan",
      "g6-slow-shard",
    ],
    directoryPrefix: (jobId) => `\`superman-deno-${jobId}-`,
  },
  {
    stepName: "Verify platform and install checksum-locked Archgate",
    jobs: [
      "nightly-g6-shard",
      "nightly-g6-shard-wave-1",
      "nightly-g6-shard-wave-2",
      "nightly-g6-shard-wave-3",
      "g6-slow",
      "g6-slow-shard",
    ],
    directoryPrefix: (jobId) => `\`superman-archgate-${jobId}-`,
  },
];

function passthroughAssignments(inv: DenoInvocation): string[] {
  return Object.entries(inv.envAssignments).map(([key, value]) =>
    key === "SUPERMAN_JOB" ? `${key}=<job>` : `${key}=${value}`,
  );
}

function isSupermanPassthrough(inv: DenoInvocation): boolean {
  return inv.line.startsWith(EXEC_ENV_I) && inv.script === "src/main.ts";
}

function passthroughCommand(inv: DenoInvocation): string {
  return inv.line.slice(inv.line.indexOf(inv.script));
}

function cloneDrift(expected: readonly string[], actual: readonly string[]): string {
  const lacks = expected.filter((entry) => !actual.includes(entry));
  const adds = actual.filter((entry) => !expected.includes(entry));
  return `lacks [${lacks.join(", ")}], adds [${adds.join(", ")}], or orders them differently`;
}

function repeatedAssignments(inv: DenoInvocation): string[] {
  return Object.keys(inv.envAssignments).filter((key) => {
    const assignments = new RegExp(`(?<![A-Za-z0-9_])${key}=`, "gu");
    return [...inv.line.matchAll(assignments)].length !== 1;
  });
}

function envIBlockCloneFindings(job: WorkflowJob, inv: DenoInvocation, reference: PassthroughReference): string[] {
  const command = passthroughCommand(inv);
  const label = `job ${job.id} env -i block for ${command}`;
  const isCoverageCollector =
    inv.line.startsWith("env -i ") &&
    inv.script === "src/main.ts" &&
    command === `${COVERAGE_COLLECTOR} --mode "$COVERAGE_MODE"`;
  if (!isSupermanPassthrough(inv) && !isCoverageCollector)
    return [`${label} is neither an ${EXEC_ENV_I}src/main.ts passthrough nor the env -i coverage collector`];
  const repeated = repeatedAssignments(inv);
  if (repeated.length > 0) return [`${label} repeats the env -i assignment ${repeated.join(", ")}`];
  const expected = isCoverageCollector ? reference.coverage : reference.superman;
  const assignments = passthroughAssignments(inv);
  if (sameSequence(assignments, expected)) return [];
  const family = isCoverageCollector ? " plus COVERAGE_MODE and COVERAGE_TEST_TIMEOUT_MS" : "";
  return [`${label} is not a clone of bootstrap's reference${family}: ${cloneDrift(expected, assignments)}`];
}

function passthroughCloneFindings(workflow: WorkflowPolicy, source: string): string[] {
  const bootstrap = workflow.jobs.find((job) => job.id === "bootstrap");
  const referenceInv = bootstrap ? denoInvocations(bootstrap).find(isSupermanPassthrough) : undefined;
  if (!referenceInv) return [`ci.yml declares no bootstrap ${EXEC_ENV_I}src/main.ts reference block`];
  const superman = passthroughAssignments(referenceInv);
  const fixedIndex = superman.indexOf("DENO_NO_UPDATE_CHECK=1");
  const coverage = [
    ...superman.slice(0, fixedIndex),
    COVERAGE_PASSTHROUGH,
    COVERAGE_TIMEOUT_PASSTHROUGH,
    ...superman.slice(fixedIndex),
  ];
  const invocations = workflow.jobs.flatMap((job) => denoInvocations(job).map((inv) => ({ job, inv })));
  const findings = invocations
    .filter(({ inv }) => inv.hasEnvI)
    .flatMap(({ job, inv }) => envIBlockCloneFindings(job, inv, { superman, coverage }));
  const supermanBlocks = invocations.filter(({ inv }) => isSupermanPassthrough(inv)).length;
  const declared = source.split(EXEC_ENV_I).length - 1;
  if (declared !== supermanBlocks)
    findings.push(
      `ci.yml declares ${declared} ${EXEC_ENV_I}blocks but only ${supermanBlocks} run src/main.ts through Deno`,
    );
  return findings;
}

type ProvisionMember = { jobId: string; run: string };

function firstDifferingLine(actual: string, expected: string): string {
  const absent = "(absent)";
  const actualLines = [...actual.split("\n"), absent];
  const expectedLines = [...expected.split("\n"), absent];
  const index = actualLines.findIndex((line, at) => line !== expectedLines[at]);
  return `"${actualLines[index]}" instead of "${expectedLines[index]}"`;
}

function provisionCloneFindings(jobs: readonly WorkflowJob[], family: ProvisionFamily): string[] {
  const members: ProvisionMember[] = jobs.flatMap((job) =>
    job.steps.filter((step) => step.name === family.stepName).map((step) => ({ jobId: job.id, run: step.run ?? "" })),
  );
  const [reference, ...others] = members;
  if (
    !reference ||
    !sameSequence(
      members.map((member) => member.jobId),
      family.jobs,
    )
  ) {
    const actual = members.map((member) => member.jobId).join(", ");
    return [`"${family.stepName}" steps sit in jobs [${actual}], not [${family.jobs.join(", ")}]`];
  }
  const referenceRun = reference.run.replaceAll(family.directoryPrefix(reference.jobId), JOB_DIRECTORY);
  return others.flatMap((member) => {
    const run = member.run.replaceAll(family.directoryPrefix(member.jobId), JOB_DIRECTORY);
    return run === referenceRun
      ? []
      : [
          `job ${member.jobId} step "${family.stepName}" is not a clone of job ${reference.jobId}'s: ${firstDifferingLine(run, referenceRun)}`,
        ];
  });
}

function passthroughSourceLines(...entries: string[]): string {
  return entries.map((entry) => `            ${entry} \\`).join("\n");
}

function passthroughCloneFindingsOf(workflow: string): string[] {
  return passthroughCloneFindings(parseWorkflow(workflow), workflow);
}

function provisionCloneFindingsOf(workflow: string): string[] {
  const { jobs } = parseWorkflow(workflow);
  return PROVISION_FAMILIES.flatMap((family) => provisionCloneFindings(jobs, family));
}

function assertSingleFinding(findings: string[], label: string, detail: string): void {
  assert.equal(findings.length, 1, findings.join("\n"));
  assert.ok(findings[0].startsWith(label), findings[0]);
  assert.ok(findings[0].includes(detail), findings[0]);
}

const SLOW_LANE_BLOCK =
  "job g6-slow env -i block for src/main.ts gate ci --gate G6 --mutation-lane slow --receipt .superman-ci/g6-slow.json";
const SLOW_PLAN_BLOCK = 'job g6-slow-plan env -i block for src/main.ts gate slow-plan >> "$GITHUB_OUTPUT"';
const SLOW_PLAN_DENO_CLONE_LABEL =
  'job g6-slow-plan step "Verify platform and install checksum-locked Deno" is not a clone of job bootstrap\'s: ';
const G6_SLOW_ARCHGATE_CLONE_LABEL =
  'job g6-slow step "Verify platform and install checksum-locked Archgate" is not a clone of job nightly-g6-shard\'s: ';

function assertPassthroughCloneMutations(source: string): void {
  const slowLaneHead = [
    "- name: G6 slow lane via superman gate ci",
    `        if: ${G6_SLOW_SINGLE_IF}`,
    "        run: |",
    `          ${EXEC_ENV_I}\\`,
  ].join("\n");
  const slowLaneWithHome = `${slowLaneHead}\n${passthroughSourceLines('PATH="$PATH"', 'HOME="$HOME"')}`;
  const slowLaneWithoutHome = `${slowLaneHead}\n${passthroughSourceLines('PATH="$PATH"')}`;
  const droppedHome = passthroughCloneFindingsOf(mutate(source, slowLaneWithHome, slowLaneWithoutHome));
  assertSingleFinding(droppedHome, SLOW_LANE_BLOCK, 'lacks [HOME="$HOME"], adds []');

  const planIdentity = passthroughSourceLines(
    'SUPERMAN_WORKFLOW=".github/workflows/ci.yml"',
    'SUPERMAN_JOB="g6-slow-plan"',
  );
  const planMutations: Array<[string, string]> = [
    [
      passthroughSourceLines(
        'SUPERMAN_WORKFLOW=".github/workflows/ci.yml"',
        COVERAGE_PASSTHROUGH,
        'SUPERMAN_JOB="g6-slow-plan"',
      ),
      `lacks [], adds [${COVERAGE_PASSTHROUGH}],`,
    ],
    [
      passthroughSourceLines(
        'SUPERMAN_WORKFLOW=".github/workflows/ci.yml"',
        'SUPERMAN_WORKFLOW=".github/workflows/ci.yml"',
        'SUPERMAN_JOB="g6-slow-plan"',
      ),
      "repeats the env -i assignment SUPERMAN_WORKFLOW",
    ],
  ];
  for (const [replacement, detail] of planMutations)
    assertSingleFinding(passthroughCloneFindingsOf(mutate(source, planIdentity, replacement)), SLOW_PLAN_BLOCK, detail);

  const coverageCommand = `${COVERAGE_COLLECTOR} --mode "$COVERAGE_MODE"`;
  const trailingCoverage = `${coverageCommand} && echo bypass`;
  assertSingleFinding(
    passthroughCloneFindingsOf(mutate(source, coverageCommand, trailingCoverage)),
    `job bootstrap env -i block for ${trailingCoverage}`,
    `is neither an ${EXEC_ENV_I}src/main.ts passthrough nor the env -i coverage collector`,
  );
}

function assertProvisionCloneMutations(source: string): void {
  const nodeRunSuffix = `\${process.env.GITHUB_RUN_ID}-\${process.env.GITHUB_RUN_ATTEMPT}`;
  const planDenoDirectory = `\`superman-deno-g6-slow-plan-${nodeRunSuffix}\``;
  const foreignDenoDirectory = planDenoDirectory.replace("g6-slow-plan-", "g6-slow-");
  assertSingleFinding(
    provisionCloneFindingsOf(mutate(source, planDenoDirectory, foreignDenoDirectory)),
    SLOW_PLAN_DENO_CLONE_LABEL,
    foreignDenoDirectory,
  );

  const slowArchgateDirectory = `\`superman-archgate-g6-slow-${nodeRunSuffix}\`);`;
  const recursiveMkdir = `${slowArchgateDirectory}\n          mkdirSync(directory, { recursive: true });`;
  const shallowArchgateMkdir = provisionCloneFindingsOf(
    mutate(source, recursiveMkdir, recursiveMkdir.replace("recursive: true", "recursive: false")),
  );
  assertSingleFinding(
    shallowArchgateMkdir,
    G6_SLOW_ARCHGATE_CLONE_LABEL,
    '"mkdirSync(directory, { recursive: false });" instead of "mkdirSync(directory, { recursive: true });"',
  );
}

test("ci.yml keeps every exec env -i passthrough block and every Deno/Archgate provisioning script a clone of its family reference across jobs", () => {
  const ci = readCi();
  assert.deepEqual(
    passthroughCloneFindingsOf(ci.source),
    [],
    "every exec env -i src/main.ts block must equal bootstrap's first passthrough up to the SUPERMAN_JOB value, and the env -i coverage collector block must equal it plus COVERAGE_MODE and COVERAGE_TEST_TIMEOUT_MS",
  );
  assert.deepEqual(provisionCloneFindingsOf(ci.source), []);
  assertPassthroughCloneMutations(ci.source);
  assertProvisionCloneMutations(ci.source);
});

test("ci.yml runs a single hard-failing Deno coverage step with no shortfall tolerance", () => {
  const ci = readCi();
  assert.deepEqual(hardFailingCoverageFindings(ci.bootstrap), []);

  const tolerated = mutate(
    ci.source,
    `${COVERAGE_COLLECTOR} --mode "$COVERAGE_MODE"`,
    `${COVERAGE_COLLECTOR} --mode "$COVERAGE_MODE"\n          set +e`,
  );
  const findings = hardFailingCoverageFindings(parseWorkflow(tolerated).jobs[0]);
  assert.equal(findings.length, 1);
  assert.match(findings[0], /set \+e/u);
});

function coverageTimeoutBudgetFindings(workflow: WorkflowPolicy): string[] {
  const findings: string[] = [];
  const bootstrap = requireJob(workflow, "bootstrap");
  const coverage = bootstrap.steps.find((step) => (step.run ?? "").includes(COVERAGE_COLLECTOR));
  if (!coverage) return ["bootstrap runs no Deno coverage step"];
  if (coverage.if !== undefined)
    findings.push(`the coverage step must run on every leg, but carries if: ${coverage.if}`);
  if (coverage.env[COVERAGE_TIMEOUT_KEY] !== COVERAGE_TIMEOUT_LEG_BUDGET)
    findings.push(
      `the coverage step must budget ${COVERAGE_TIMEOUT_KEY} as ${COVERAGE_TIMEOUT_LEG_BUDGET} (got ${coverage.env[COVERAGE_TIMEOUT_KEY]})`,
    );
  const [command] = logicalCommands(coverage);
  if (!command?.includes(` ${COVERAGE_PASSTHROUGH} ${COVERAGE_TIMEOUT_GUARD} DENO_NO_UPDATE_CHECK=1 `))
    findings.push(
      `the coverage env -i block must pass ${COVERAGE_TIMEOUT_GUARD} after COVERAGE_MODE and before DENO_NO_UPDATE_CHECK=1`,
    );
  if (!readRuntimeEnv().allowlist.includes(COVERAGE_TIMEOUT_KEY))
    findings.push(`runtime-env.json allowlist must admit ${COVERAGE_TIMEOUT_KEY}`);
  const stepNames = (step: WorkflowStep) =>
    [step.name ?? "", step.uses ?? "", step.if ?? "", step.run ?? "", ...Object.entries(step.env).flat()]
      .join("\n")
      .includes(COVERAGE_TIMEOUT_KEY);
  const names = (entries: Record<string, string>) =>
    Object.entries(entries).flat().join("\n").includes(COVERAGE_TIMEOUT_KEY);
  const foreign = workflow.jobs.flatMap((job) => [
    ...(names(job.env) ? [`job ${job.id} env`] : []),
    ...job.steps
      .filter((step) => step !== coverage && stepNames(step))
      .map((step) => `job ${job.id} step "${step.name}"`),
  ]);
  if (names(workflow.env)) foreign.unshift("workflow env");
  findings.push(...foreign.map((where) => `${where} names ${COVERAGE_TIMEOUT_KEY} outside the coverage step`));
  const x64Legs = bootstrap.legs.filter((leg) => leg.platform === "linux-x64").map((leg) => leg.os);
  if (!sameSequence(x64Legs, ["ubuntu-24.04"]))
    findings.push(`linux-x64 must be the ubuntu-24.04 leg alone, not [${x64Legs.join(", ")}]`);
  return findings;
}

test("ci.yml budgets the coverage test-process timeout at 40 minutes on the Linux x64 leg alone and hands it to the collector only when set", () => {
  const ci = readCi();
  assert.deepEqual(coverageTimeoutBudgetFindings(ci.workflow), []);
  const ceiling = expression(
    "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && 60 || 75",
  );
  assert.equal(ci.bootstrap.timeoutMinutes, ceiling);

  const guardLine = `            ${COVERAGE_TIMEOUT_GUARD} \\\n`;
  const mutations: Array<[string, RegExp]> = [
    [
      mutate(ci.source, guardLine, `            ${COVERAGE_TIMEOUT_PASSTHROUGH} \\\n`),
      /must pass \$\{COVERAGE_TEST_TIMEOUT_MS:\+/u,
    ],
    [mutate(ci.source, guardLine, ""), /must pass \$\{COVERAGE_TEST_TIMEOUT_MS:\+/u],
    [mutate(ci.source, "'2400000'", "'1200000'"), /must budget COVERAGE_TEST_TIMEOUT_MS as .*2400000/u],
    [
      mutate(
        ci.source,
        COVERAGE_TIMEOUT_LEG_BUDGET,
        expression("matrix.platform == 'linux-x64' && '2400000' || '1200000'"),
      ),
      /must budget COVERAGE_TEST_TIMEOUT_MS as .*'' \}\}/u,
    ],
    [
      mutate(
        ci.source,
        `    timeout-minutes: ${ceiling}`,
        `    timeout-minutes: ${ceiling}\n    env:\n      COVERAGE_TEST_TIMEOUT_MS: '1200000'`,
      ),
      /job bootstrap env names COVERAGE_TEST_TIMEOUT_MS outside the coverage step/u,
    ],
  ];
  for (const [workflow, expected] of mutations) {
    const findings = coverageTimeoutBudgetFindings(parseWorkflow(workflow));
    assert.equal(findings.length, 1, `${findings.join("\n")}\n${expected}`);
    assert.match(findings[0], expected);
  }
});

function replaceNth(source: string, target: string, replacement: string, index: number): string {
  let pos = -1;
  for (let i = 0; i <= index; i++) {
    pos = source.indexOf(target, pos + 1);
    assert.notEqual(pos, -1, `occurrence ${index} of target absent from ci.yml: ${target}`);
  }
  return `${source.slice(0, pos)}${replacement}${source.slice(pos + target.length)}`;
}

test("ci.yml hands the shell of every step that starts superman to superman, so that a cancelled step reaches it", () => {
  const { source } = readCi();
  const findingsOf = (workflow: string) => parseWorkflow(workflow).jobs.flatMap(shellHandoverFindings);
  assert.deepEqual(findingsOf(source), []);

  const starts = source.split("exec env -i").length - 1;
  assert.ok(starts > 0);
  for (let index = 0; index < starts; index += 1) {
    const findings = findingsOf(replaceNth(source, "exec env -i", "env -i", index));
    assert.equal(findings.length, 1);
    assert.match(findings[0], /does not hand its shell to superman/u);
  }

  const start = "src/main.ts gate ci --gate G8";
  for (const redirect of ["> gate.log", '>> "$GITHUB_OUTPUT"', "2> gate.log"])
    assert.deepEqual(findingsOf(mutate(source, start, `${start} ${redirect}`)), [], redirect);

  const program = '"$SUPERMAN_DENO_BIN" run';
  const otherForms = [
    [start, `${start} | tee gate.log`],
    [start, `${start} > >(tee gate.log)`],
    [start, `${start} &`],
    [start, `${start} && echo done`],
    [start, `${start} || true`],
    [start, `${start}; echo done`],
    [start, `${start}\n          echo done`],
    [start, `${start} --base "$(git rev-parse HEAD^)"`],
    [start, `${start} --base \`git rev-parse HEAD^\``],
    [start, `${start} <<NODE\n          NODE`],
    [start, `${start}\n          node <<NODE\n          NODE`],
    ["exec env -i", "node <<NODE\n          NODE\n          exec env -i"],
    [program, `timeout 60 ${program}`],
    [program, `bash -c 'true "$@"' ${program}`],
    [start, `other.ts ${start}`],
    [`${COVERAGE_COLLECTOR} --mode "$COVERAGE_MODE"`, `${COVERAGE_COLLECTOR} --mode "$COVERAGE_MODE" && echo done`],
    [
      `${COVERAGE_COLLECTOR} --mode "$COVERAGE_MODE"`,
      `${COVERAGE_COLLECTOR} --mode "$COVERAGE_MODE"\n          src/main.ts gate ci --gate G8`,
    ],
    ...["&", "|", ";"].map((sep) => ["DENO_NO_UPDATE_CHECK=1", `CI=true${sep}`]),
    ["--allow-run", "--allow-run&"],
  ];
  const isRefused = ([from, to]: string[]) =>
    /^job \S+ does not hand its shell to superman: [^\n]*$/u.test(findingsOf(mutate(source, from, to)).join("\n"));
  assert.deepEqual(
    otherForms.filter((form) => !isRefused(form)).map(([, accepted]) => accepted),
    [],
  );

  for (const execPrefix of ["exec env -i", "true && exec env -i", "exec\tenv -i"]) {
    const collector = findingsOf(mutate(source, "          env -i", `          ${execPrefix}`));
    assert.equal(collector.length, 1, execPrefix);
    assert.match(collector[0], /collector that handles no signal/u, execPrefix);
  }

  const otherDeno = findingsOf(
    mutate(mutate(source, "          env -i", "          exec env -i"), COVERAGE_COLLECTOR, ".superman/other.ts"),
  );
  assert.equal(otherDeno.length, 1);
  assert.match(otherDeno[0], /non-superman Deno/u);
});

async function assertCiPnpmInstallPolicy(ci: ParsedCi): Promise<void> {
  assert.deepEqual(await sup010Findings(ci.source, ".github/workflows/ci.yml"), []);
  const runSuffix = `${expression("github.run_id")}-${expression("github.run_attempt")}`;
  const pnpmJobs: Array<[WorkflowJob, string]> = [
    [ci.bootstrap, "bootstrap"],
    [ci.nightlyG6Shard, "nightly-g6-shard"],
    [ci.nightlyG6ShardWave1, "nightly-g6-shard-wave-1"],
    [ci.nightlyG6ShardWave2, "nightly-g6-shard-wave-2"],
    [ci.nightlyG6ShardWave3, "nightly-g6-shard-wave-3"],
    [ci.g6SlowShard, "g6-slow-shard"],
    [ci.g6Slow, "g6-slow"],
  ];
  const bootstrapDest = `${expression("runner.temp")}/setup-pnpm-bootstrap-${runSuffix}`;
  const bootstrapCache = `${expression("runner.temp")}/npm-cache-bootstrap-${runSuffix}`;
  const slowCache = `${expression("runner.temp")}/npm-cache-g6-slow-${runSuffix}`;

  for (const [from, to, expected] of [
    [`dest: ${bootstrapDest}`, "dest: ~/setup-pnpm", /sets `with\.dest` to `~\/setup-pnpm`/u],
    [
      `dest: ${bootstrapDest}`,
      `dest: ${expression("runner.temp")}/setup-pnpm-bootstrap`,
      /not a run-unique subdirectory/u,
    ],
    [
      `dest: ${bootstrapDest}`,
      `dest: ${expression("runner.temp")}/setup-pnpm-${expression("env.UP")}`,
      /not a run-unique subdirectory/u,
    ],
    [`npm_config_cache: ${bootstrapCache}`, "OTHER_ENV: value", /has no `env\.npm_config_cache`/u],
    [`npm_config_cache: ${slowCache}`, "npm_config_cache: ~/.npm", /sets `env\.npm_config_cache` to `~\/\.npm`/u],
    [
      `npm_config_cache: ${slowCache}`,
      `npm_config_cache: ${expression("runner.temp")}/npm-cache-g6-slow`,
      /not a run-unique subdirectory/u,
    ],
  ] as const) {
    const findings = await sup010Findings(mutate(ci.source, from, to), ".github/workflows/ci.yml");
    assert.equal(findings.length, 1, `expected 1 finding for ${from} -> ${to}, got: ${findings.join("; ")}`);
    assert.match(findings[0], expected);
  }

  for (const [job, slug] of pnpmJobs) {
    const expectedDest = `${expression("runner.temp")}/setup-pnpm-${slug}-${runSuffix}`;
    const expectedCache = `${expression("runner.temp")}/npm-cache-${slug}-${runSuffix}`;
    const pnpmSteps = job.steps.filter((step) => (step.uses ?? "").startsWith("pnpm/action-setup@"));
    assert.equal(pnpmSteps.length, 1, `expected 1 pnpm/action-setup step in ${job.id}`);
    assert.equal(pnpmSteps[0].with.dest, expectedDest, `pnpm/action-setup dest in ${job.id}`);
    assert.equal(pnpmSteps[0].env.npm_config_cache, expectedCache, `pnpm/action-setup npm_config_cache in ${job.id}`);
  }
}

function assertCiNodeVersionPin(ci: ParsedCi): void {
  for (const job of ci.workflow.jobs) {
    const nodeSteps = job.steps.filter((step) => (step.uses ?? "").startsWith("actions/setup-node@"));
    assert.equal(nodeSteps.length, 1, `expected 1 actions/setup-node step in ${job.id}`);
    assert.equal(
      nodeSteps[0].with["node-version"],
      "'26.15.0'",
      `actions/setup-node node-version in ${job.id} must pin exact 26.15.0 for runner fleet parity`,
    );
  }
}

async function assertCiToolInstallPolicy(ci: ParsedCi): Promise<void> {
  const nodeRunSuffix = `\${process.env.GITHUB_RUN_ID}-\${process.env.GITHUB_RUN_ATTEMPT}`;
  for (const [from, to, expected] of [
    [
      `\`superman-deno-bootstrap-${nodeRunSuffix}\``,
      "'superman-deno'",
      /joins `process\.env\.RUNNER_TEMP` with `'superman-deno'`/u,
    ],
    [
      `\`superman-\${tool}-bootstrap-${nodeRunSuffix}\``,
      `\`superman-\${tool}\``,
      /joins `process\.env\.RUNNER_TEMP` with ``superman-\$\{tool\}``/u,
    ],
    [
      `\`superman-deno-nightly-g6-shard-${nodeRunSuffix}\``,
      "'superman-deno'",
      /joins `process\.env\.RUNNER_TEMP` with `'superman-deno'`/u,
    ],
    [
      `\`superman-archgate-nightly-g6-shard-${nodeRunSuffix}\``,
      `\`superman-archgate-bootstrap-${nodeRunSuffix}\``,
      /ending in -nightly-g6-shard-\$\{process\.env\.GITHUB_RUN_ID\}-\$\{process\.env\.GITHUB_RUN_ATTEMPT\}/u,
    ],
    [
      `\`superman-deno-nightly-g6-shard-wave-1-${nodeRunSuffix}\``,
      "'superman-deno'",
      /joins `process\.env\.RUNNER_TEMP` with `'superman-deno'`/u,
    ],
    [
      `\`superman-archgate-nightly-g6-shard-wave-1-${nodeRunSuffix}\``,
      `\`superman-archgate-bootstrap-${nodeRunSuffix}\``,
      /ending in -nightly-g6-shard-wave-1-\$\{process\.env\.GITHUB_RUN_ID\}-\$\{process\.env\.GITHUB_RUN_ATTEMPT\}/u,
    ],
    [
      `\`superman-deno-nightly-g6-shard-wave-2-${nodeRunSuffix}\``,
      "'superman-deno'",
      /joins `process\.env\.RUNNER_TEMP` with `'superman-deno'`/u,
    ],
    [
      `\`superman-archgate-nightly-g6-shard-wave-2-${nodeRunSuffix}\``,
      `\`superman-archgate-bootstrap-${nodeRunSuffix}\``,
      /ending in -nightly-g6-shard-wave-2-\$\{process\.env\.GITHUB_RUN_ID\}-\$\{process\.env\.GITHUB_RUN_ATTEMPT\}/u,
    ],
    [
      `\`superman-deno-nightly-g6-shard-wave-3-${nodeRunSuffix}\``,
      "'superman-deno'",
      /joins `process\.env\.RUNNER_TEMP` with `'superman-deno'`/u,
    ],
    [
      `\`superman-archgate-nightly-g6-shard-wave-3-${nodeRunSuffix}\``,
      `\`superman-archgate-bootstrap-${nodeRunSuffix}\``,
      /ending in -nightly-g6-shard-wave-3-\$\{process\.env\.GITHUB_RUN_ID\}-\$\{process\.env\.GITHUB_RUN_ATTEMPT\}/u,
    ],
    [
      `\`superman-deno-nightly-corpus-merge-${nodeRunSuffix}\``,
      "'superman-deno'",
      /joins `process\.env\.RUNNER_TEMP` with `'superman-deno'`/u,
    ],
    [
      `\`superman-deno-g6-slow-plan-${nodeRunSuffix}\``,
      "'superman-deno'",
      /joins `process\.env\.RUNNER_TEMP` with `'superman-deno'`/u,
    ],
    [
      `\`superman-deno-g6-slow-shard-${nodeRunSuffix}\``,
      "'superman-deno'",
      /joins `process\.env\.RUNNER_TEMP` with `'superman-deno'`/u,
    ],
    [
      `\`superman-archgate-g6-slow-shard-${nodeRunSuffix}\``,
      `\`superman-archgate-g6-slow-${nodeRunSuffix}\``,
      /ending in -g6-slow-shard-\$\{process\.env\.GITHUB_RUN_ID\}-\$\{process\.env\.GITHUB_RUN_ATTEMPT\}/u,
    ],
    [
      `\`superman-deno-g6-slow-${nodeRunSuffix}\``,
      "'superman-deno'",
      /joins `process\.env\.RUNNER_TEMP` with `'superman-deno'`/u,
    ],
    [
      `\`superman-archgate-g6-slow-${nodeRunSuffix}\``,
      `\`superman-archgate-bootstrap-${nodeRunSuffix}\``,
      /ending in -g6-slow-\$\{process\.env\.GITHUB_RUN_ID\}-\$\{process\.env\.GITHUB_RUN_ATTEMPT\}/u,
    ],
  ] as const) {
    const findings = await sup010Findings(mutate(ci.source, from, to), ".github/workflows/ci.yml");
    assert.equal(
      findings.length,
      1,
      `expected 1 tool-isolation finding for ${from} -> ${to}, got: ${findings.join("; ")}`,
    );
    assert.match(findings[0], expected);
  }
  const guardLine =
    "if (!process.env.RUNNER_TEMP || !process.env.GITHUB_RUN_ID || !process.env.GITHUB_RUN_ATTEMPT) throw new Error('Missing RUNNER_TEMP, GITHUB_RUN_ID, or GITHUB_RUN_ATTEMPT');";
  for (const [occurrence, replacement, expected] of [
    [0, "if (!process.env.GITHUB_RUN_ID || !process.env.GITHUB_RUN_ATTEMPT) throw new Error('x');", /\(RUNNER_TEMP\)/u],
    [1, "if (!process.env.RUNNER_TEMP || !process.env.GITHUB_RUN_ATTEMPT) throw new Error('x');", /\(GITHUB_RUN_ID\)/u],
    [2, "if (!process.env.RUNNER_TEMP || !process.env.GITHUB_RUN_ID) throw new Error('x');", /\(GITHUB_RUN_ATTEMPT\)/u],
    [3, "// guard removed", /\(RUNNER_TEMP, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT\)/u],
  ] as const) {
    const findings = await sup010Findings(
      replaceNth(ci.source, guardLine, replacement, occurrence),
      ".github/workflows/ci.yml",
    );
    assert.equal(
      findings.length,
      1,
      `expected 1 guard finding for occurrence ${occurrence}, got: ${findings.join("; ")}`,
    );
    assert.match(findings[0], expected);
  }
}

test("ci.yml installs pnpm and tools per runner, pins Node, uses valid contexts, omits raw v8 dumps, binds source, and runs tests only through superman", async () => {
  const ci = readCi();
  await assertCiPnpmInstallPolicy(ci);
  assertCiNodeVersionPin(ci);
  await assertCiToolInstallPolicy(ci);

  assert.deepEqual(contextFindings(ci.workflow.env, "workflow"), []);
  for (const job of ci.workflow.jobs) {
    assert.deepEqual(contextFindings(job.env, "job"), [], job.id);
    assert.deepEqual(contextFindings(job.outputs, "job-outputs"), [], job.id);
    for (const step of job.steps) assert.deepEqual(contextFindings(step.env, "step"), [], job.id);
    assert.deepEqual(rawDumpFindings(job), [], job.id);
    assert.deepEqual(sourceBindingFindings(ci.workflow, job), [], job.id);
  }
  const invalidJobEnv = mutate(
    ci.source,
    "  g6-slow-plan:\n    name: g6-slow-plan",
    `  g6-slow-plan:\n    name: g6-slow-plan\n    env:\n      BAD_STEPS_REF: ${expression("steps.plan.outputs.mode")}`,
  );
  const mutatedPlan = parseWorkflow(invalidJobEnv).jobs.find((job) => job.id === "g6-slow-plan");
  assert.ok(mutatedPlan);
  assert.match(
    contextFindings(mutatedPlan.env, "job").join("\n"),
    /the job environment BAD_STEPS_REF names steps, which that level does not have/u,
  );

  assert.deepEqual(await publishedViolations(ci.source, ".github/workflows/ci.yml"), []);
  const activated = mutate(ci.source, "run: pnpm install", "run: superman gate ci\n      - run: pnpm install");
  assert.deepEqual(await publishedViolations(activated, ".github/workflows/ci.yml"), []);
  const offending = mutate(activated, "run: pnpm install", "run: deno test\n      - run: pnpm install");
  const sup008Findings = await publishedViolations(offending, ".github/workflows/ci.yml");
  assert.equal(sup008Findings.length, 1);
  assert.match(sup008Findings[0], /SUP-008/u);
});
