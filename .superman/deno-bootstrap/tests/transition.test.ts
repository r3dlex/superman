/// <reference path="../../../.archgate/rules.d.ts" />
// Post-cutover CI workflow and transition invariants for `.github/workflows/ci.yml`.
//
// The suite is Node-hosted on purpose, like the sibling suites in this root: it
// inspects `.github/workflows/ci.yml` through a line-oriented workflow reader
// and drives the pinned Deno runtime as an owned child against disposable
// `mkdtempSync` repositories. Nothing is written into the repository tree.
//
// What it proves:
//   - `.github/workflows/ci.yml` produces exactly the recorded required checks
//     (`bootstrap (macos-15)`, `bootstrap (ubuntu-24.04)`,
//     `bootstrap (ubuntu-24.04-arm)`, `g6-slow`) with exact runners and timeouts.
//   - `.github/workflows/deno-candidate.yml` and `.superman/deno-bootstrap/ci.template.yml`
//     are retired and deleted.
//   - Both `bootstrap` and `g6-slow` provision pinned Deno before pre-install
//     `src/main.ts gate ci --gate G8` and before `pnpm install`, with zero
//     references to retired Node CI scripts or `.superman/deno-bootstrap/raw-gates.ts`.
//   - Both `bootstrap` and `g6-slow` invoke `src/main.ts gate ci` / `gate nightly`
//     with exact `SUPERMAN_WORKFLOW`, `SUPERMAN_JOB`, `GITHUB_RUN_ID`,
//     `GITHUB_RUN_ATTEMPT`, and `RUNNER_NAME` execution-identity bindings.
//   - Both `bootstrap` and `g6-slow` provision checksum-locked Archgate onto
//     `GITHUB_ENV` (`ARCHGATE_BIN`) and `GITHUB_PATH` after pre-install policy
//     and before running `coverage.ts` / `src/main.ts gate`, with syntactically
//     valid embedded provisioning scripts.
//   - Every operational Deno invocation runs under `env -i` matching
//     `.superman/deno-bootstrap/runtime-env.json`, carries the exact reviewed
//     permission profile with no blanket grant and no banned Deno subcommand,
//     and executes a single hard-failing coverage step (no `set +e` tolerance).
//   - `.superman/ci/tool-assets.json` passes full GC05 `validateToolAssets`
//     across all entries (`archgate`, `trivy`, `deno`, `denort`), and its
//     `deno.digests` match the 4 reviewed `runtime-*.json` manifests byte-for-byte.
//   - `.superman/ci/bootstrap.json` declares GC01 `declarations`, GC02 G11
//     `delegations`, and explicit deferred `broadAudit` policy.
//   - The expected forge evidence names the tested merge by its parent pair,
//     and profile/tool/source identity guards catch drift.
//
// Every workflow guard is shown reachable via a mutated copy of `ci.yml`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import sup008 from "../../../.archgate/adrs/SUP-008-tests-through-superman.rules.ts";
import sup010 from "../../../.archgate/adrs/SUP-010-per-runner-pnpm-install.rules.ts";
import { validatePolicyInventories } from "../../../src/gates/inventories.ts";
import { assertToolAssetAllowed, validateToolAssets } from "../../../src/gates/toolAssets.ts";
import { fixture, fixtureEnvironment, runOwned } from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, denoPermissions } from "../exec.ts";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const denoRoot = join(repository, ".superman/deno-bootstrap");
const retiredTemplatePath = join(denoRoot, "ci.template.yml");
const retiredCandidateWorkflowPath = join(repository, ".github/workflows/deno-candidate.yml");
const ciWorkflowPath = join(repository, ".github/workflows/ci.yml");
const policyPath = join(repository, ".superman/ci/bootstrap.json");
const runtimeEnvPath = join(denoRoot, "runtime-env.json");
const toolAssetsPath = join(repository, ".superman/ci/tool-assets.json");
const isolated = fixtureEnvironment();

const OPERATIONAL_PROFILE = { read: [] as string[], write: [] as string[], env: true, run: [] as string[] };
const REVIEWED_FLAGS = [...DENO_LAUNCH_FLAGS, ...denoPermissions(OPERATIONAL_PROFILE)];

const BLANKET_GRANT = ["--allow", "all"].join("-");
const BLANKET_SHORT = ["-", "A"].join("");

const PLATFORMS = [
  {
    os: "macos-15",
    platform: "darwin-arm64",
    runner: ["self-hosted", "macOS", "ARM64", "r3dlex-org"],
  },
  {
    os: "ubuntu-24.04",
    platform: "linux-x64",
    runner: ["self-hosted", "Linux", "X64", "r3dlex-org"],
  },
  {
    os: "ubuntu-24.04-arm",
    platform: "linux-arm64",
    runner: ["self-hosted", "Linux", "ARM64", "r3dlex-linux-arm64"],
  },
];

const REVIEWED_ARCHGATE_VERSION = "0.61.0";

function explicitDeno(): string {
  const binary = process.env.SUPERMAN_DENO_BIN;
  if (!binary) throw new Error("explicit Deno path is required");
  if (binary === process.execPath) throw new Error("Node is not a Deno launch fallback");
  return binary;
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function expression(body: string): string {
  return `\${{ ${body} }}`;
}

// ---------------------------------------------------------------------------
// Line-oriented workflow reader.
// ---------------------------------------------------------------------------

type SourceLine = { indent: number; text: string; blank: boolean };

type WorkflowStep = {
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
    if (split.key === "name") step.name = split.value;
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
  const job: WorkflowJob = { id, env: {}, legs: [], steps: [] };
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
    if (split.key === "env") {
      const inner = readBlock(block, index + 1, 6);
      job.env = readMapping(inner.lines, 6);
      index = inner.next;
      continue;
    }
    if (split.key === "strategy") {
      const inner = readBlock(block, index + 1, 6);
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

// ---------------------------------------------------------------------------
// Policy surface and post-cutover CI guards.
// ---------------------------------------------------------------------------

type Producer = {
  workflow: string;
  job: string;
  jobId: string;
  os: string;
  platform: string;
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
        runner: parseRunner(leg.runner ?? job.runsOn),
      });
    }
  }
  return producers;
}

/** Join shell line continuations (`\`) into logical command lines, skipping heredoc data and comments. */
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
  for (const step of job.steps) {
    parts.push(step.name ?? "", step.uses ?? "", step.if ?? "", step.run ?? "");
    for (const [key, value] of Object.entries(step.with)) parts.push(`${key}=${value}`);
    for (const [key, value] of Object.entries(step.env)) parts.push(`${key}=${value}`);
  }
  return parts.join("\n");
}

function conditionsOf(job: WorkflowJob): string[] {
  const conditions: string[] = [];
  if (job.if) conditions.push(job.if);
  for (const step of job.steps) if (step.if) conditions.push(step.if);
  return conditions;
}

const ENVIRONMENT_CONDITION = /\benv\.[A-Za-z_]/u;
const FILE_PRESENCE_CONDITION = /\b(?:hashFiles|fileExists)\(/u;
const OUTCOME_CONDITION = /\b(?:success|failure|cancelled)\(/u;
const AVAILABILITY_PROBE = /\b(?:command -v|type -p)\s|\bwhich\s+[A-Za-z_]/u;
const FILE_PRESENCE_PROBE = /\btest\s+-[ef]\s|\[\s+-[ef]\s/u;
const ENVIRONMENT_BRANCH = /\btest\s+-[nz]\s+"?\$\{|\[\s+-[nz]\s+"?\$\{/u;

function switchFindings(job: WorkflowJob): string[] {
  const findings: string[] = [];
  for (const condition of conditionsOf(job)) {
    if (ENVIRONMENT_CONDITION.test(condition))
      findings.push(`the workflow selects on an environment variable: ${condition}`);
    if (FILE_PRESENCE_CONDITION.test(condition)) findings.push(`the workflow selects on file presence: ${condition}`);
    if (OUTCOME_CONDITION.test(condition)) findings.push(`the workflow selects on a previous outcome: ${condition}`);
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

/** Parse every Deno `run` invocation in a job, including its `env -i` allowlist assignments. */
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
    const envMatch = /^env\s+-i\s+(.+)$/u.exec(prefix);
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

function stepOrderFindings(job: WorkflowJob): string[] {
  const findings: string[] = [];
  const denoInstallIdx = job.steps.findIndex(
    (step) => (step.run ?? "").includes("SUPERMAN_DENO_BIN") && (step.run ?? "").includes("extract-zip.ts"),
  );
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
      jobId !== "g6-slow" || /versionOutput\.trim\(\)\s*!==\s*archgatePolicy\.version/u.test(code),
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

function archgateProvisioningFindings(job: WorkflowJob): string[] {
  const installIdx = job.steps.findIndex(isArchgateInstallStep);
  if (installIdx < 0) return [`job ${job.id} does not provision checksum-locked archgate`];
  const findings = archgateStepContentFindings(job.id, job.steps[installIdx]);
  const preInstallIdx = job.steps.findIndex((step) => (step.run ?? "").includes("src/main.ts gate ci --gate G8"));
  const gateIdx = job.steps.findIndex(
    (step) =>
      (step.run ?? "").includes(".superman/deno-bootstrap/coverage.ts") ||
      ((step.run ?? "").includes("src/main.ts gate ") && !(step.run ?? "").includes("--gate G8")),
  );
  if (preInstallIdx < 0 || installIdx <= preInstallIdx)
    findings.push(`job ${job.id} must provision archgate after pre-install policy`);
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

function legacyScriptCutoverFindings(job: WorkflowJob): string[] {
  const findings: string[] = [];
  for (const inv of denoInvocations(job)) {
    if (inv.script === ".superman/deno-bootstrap/raw-gates.ts") {
      findings.push(`job ${job.id} still invokes raw-gates.ts instead of src/main.ts`);
    }
    if (inv.script === ".superman/deno-bootstrap/pr-policy.ts") {
      findings.push(`job ${job.id} still invokes pr-policy.ts instead of src/main.ts gate ci --gate G8`);
    }
  }
  return findings;
}

function cliGateCutoverFindings(ci: { bootstrap: WorkflowJob; g6Slow: WorkflowJob }): string[] {
  const findings = [...legacyScriptCutoverFindings(ci.bootstrap), ...legacyScriptCutoverFindings(ci.g6Slow)];
  const expectedJobs: Array<[WorkflowJob, string, string]> = [
    [
      ci.bootstrap,
      `"bootstrap (${GH_EXPR_OPEN} matrix.os }})"`,
      `src/main.ts gate ${GH_EXPR_OPEN} (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && 'nightly' || 'ci' }} --receipt .superman-ci/bootstrap.json`,
    ],
    [ci.g6Slow, '"g6-slow"', "src/main.ts gate ci --gate G6 --mutation-lane slow --receipt .superman-ci/g6-slow.json"],
  ];
  for (const [job, expectedJobName, expectedCommand] of expectedJobs) {
    const cliInvocations = denoInvocations(job).filter((inv) => inv.script === "src/main.ts");
    if (!cliInvocations.some((inv) => inv.line.includes(expectedCommand))) {
      findings.push(`job ${job.id} does not invoke ${expectedCommand}`);
    }
    for (const inv of cliInvocations) {
      findings.push(...cliInvocationIdentityFindings(job, inv, expectedJobName));
    }
  }
  return findings;
}

function hardFailingCoverageFindings(bootstrapJob: WorkflowJob): string[] {
  const findings: string[] = [];
  const coverageSteps = bootstrapJob.steps.filter((step) =>
    (step.run ?? "").includes(".superman/deno-bootstrap/coverage.ts"),
  );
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

type RunProfile = { driver?: string; tools?: string; policy?: string };

function profileFindings(expected: RunProfile | undefined, observed: RunProfile | undefined): string[] {
  const findings: string[] = [];
  if (!expected || !observed) return ["a receipt binds no run profile"];
  const expectedKeys = Object.keys(expected).sort();
  const observedKeys = Object.keys(observed).sort();
  if (JSON.stringify(expectedKeys) !== JSON.stringify(observedKeys))
    findings.push(`the profile shapes differ: ${observedKeys.join(", ")} against ${expectedKeys.join(", ")}`);
  if (observed.driver !== expected.driver)
    findings.push(`the driver identity differs: ${observed.driver} against ${expected.driver}`);
  if (observed.tools !== expected.tools)
    findings.push(`the reviewed tool identity differs: ${observed.tools} against ${expected.tools}`);
  if (observed.policy !== expected.policy)
    findings.push(`the reviewed policy identity differs: ${observed.policy} against ${expected.policy}`);
  return findings;
}

function expectedDenoProfile(root: string, stage: string): RunProfile {
  const bootstrap = JSON.parse(readFileSync(join(root, ".superman/ci/bootstrap.json"), "utf8")) as {
    tools?: unknown;
    quality?: unknown;
    stages?: Record<string, { gates?: unknown; feedback?: unknown }>;
  };
  const declaration = bootstrap.stages?.[stage] ?? null;
  const driver = ["direct-gates.ts", "raw-gates.ts", "quality.ts", "replay.ts"]
    .map((file) => `${file}:${sha256(readFileSync(join(denoRoot, file)))}`)
    .join("\n");
  return {
    driver: sha256(driver),
    tools: sha256(JSON.stringify(bootstrap.tools ?? null)),
    policy: sha256(
      JSON.stringify({
        quality: bootstrap.quality ?? null,
        gates: declaration?.gates ?? null,
        feedback: declaration?.feedback ?? null,
      }),
    ),
  };
}

// ---------------------------------------------------------------------------
// Fixtures.
// ---------------------------------------------------------------------------

function repositoryFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "superman-transition-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const git = (...args: string[]) => {
    const result = runOwned("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      env: isolated,
      encoding: "utf8",
      shell: false,
      timeout: 60_000,
    });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Transition Fixture");
  git("config", "user.email", "fixture@example.invalid");
  write(".gitignore", "node_modules\n");
  write("package.json", `${JSON.stringify({ name: "transition-fixture", type: "module" })}\n`);
  write(
    ".superman/ci/bootstrap.json",
    `${JSON.stringify({
      version: 1,
      tools: { node: "26" },
      stages: {
        "pre-pr": { feedback: "partial", scope: "staged", gates: ["G4"] },
        ci: { feedback: "partial", scope: "staged", gates: ["G4"] },
      },
    })}\n`,
  );
  git("add", "--all");
  git("commit", "--quiet", "-m", "approved base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("switch", "--quiet", "-c", "ticket/demo-01");
  write("README.md", "proposed documentation\n");
  git("add", "--all");
  git("commit", "--quiet", "-m", "candidate");
  const head = git("rev-parse", "HEAD");
  git("switch", "--quiet", "main");
  write("base.md", "independently advanced base\n");
  git("add", "--all");
  git("commit", "--quiet", "-m", "advanced base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("merge", "--quiet", "--no-ff", "-m", "test integration", "ticket/demo-01");
  const merge = git("rev-parse", "HEAD");
  return { root, git, write, base, head, merge };
}

function childEnvironment(repo: ReturnType<typeof repositoryFixture>, githubSha: string) {
  const eventPath = join(repo.root, ".git", "event.json");
  writeFileSync(
    eventPath,
    `${JSON.stringify({
      pull_request: {
        head: { sha: repo.head, ref: "ticket/demo-01" },
        base: { sha: repo.base },
        merge_commit_sha: repo.merge,
      },
    })}\n`,
  );
  const environment: Record<string, string | undefined> = {
    ...isolated,
    HEAD_REF: "ticket/demo-01",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_SHA: githubSha,
  };
  delete environment.NODE_TEST_CONTEXT;
  delete environment.DENO_COVERAGE_DIR;
  return environment;
}

function runRoute(
  repo: ReturnType<typeof repositoryFixture>,
  route: { command: string; args: string[]; receipt: string },
  environment: Record<string, string | undefined>,
) {
  const receiptPath = join(repo.root, ".git", route.receipt);
  const result = runOwned(route.command, [...route.args, "--receipt", receiptPath], {
    cwd: repo.root,
    env: environment,
    encoding: "utf8",
    shell: false,
    timeout: 600_000,
  });
  assert.ifError(result.error);
  return {
    status: result.status,
    receipt: existsSync(receiptPath) ? (JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown>) : {},
  };
}

function runDenoRoute(repo: ReturnType<typeof repositoryFixture>, githubSha: string) {
  const environment = childEnvironment(repo, githubSha);
  const candidate = runRoute(
    repo,
    {
      command: explicitDeno(),
      args: ["run", ...REVIEWED_FLAGS, join(denoRoot, "raw-gates.ts"), "--gate", "G4"],
      receipt: "receipt-deno.json",
    },
    environment,
  );
  return { environment, candidate };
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
  } as unknown as RuleContext;
  for (const rule of Object.values(sup008.rules)) await rule.check(context);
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
  } as unknown as RuleContext;
  for (const rule of Object.values(sup010.rules)) await rule.check(context);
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

function readCi(): {
  source: string;
  workflow: WorkflowPolicy;
  producers: Producer[];
  bootstrap: WorkflowJob;
  g6Slow: WorkflowJob;
} {
  const source = readFileSync(ciWorkflowPath, "utf8");
  const workflow = parseWorkflow(source);
  const bootstrap = workflow.jobs.find((job) => job.id === "bootstrap");
  const g6Slow = workflow.jobs.find((job) => job.id === "g6-slow");
  assert.ok(bootstrap, "ci.yml declares no bootstrap job");
  assert.ok(g6Slow, "ci.yml declares no g6-slow job");
  return { source, workflow, producers: producersOf(".github/workflows/ci.yml", workflow), bootstrap, g6Slow };
}

function readRuntimeEnv(): RuntimeEnvManifest {
  return JSON.parse(readFileSync(runtimeEnvPath, "utf8")) as RuntimeEnvManifest;
}

// ---------------------------------------------------------------------------
// Tests.
// ---------------------------------------------------------------------------

test("ci.yml produces exactly the recorded required check producers with exact runners and timeouts", () => {
  const ci = readCi();
  const required = readRequiredChecks();
  assert.deepEqual(ci.producers.map((producer) => producer.job).sort(), required.map((check) => check.job).sort());
  for (const check of required) {
    assert.equal(check.workflow, ".github/workflows/ci.yml");
    assert.equal(check.app, "github-actions");
    assert.equal(check.appId, 15368);
    assert.ok(ci.producers.some((producer) => producer.job === check.job));
  }
  assert.deepEqual(platformFindings(ci.bootstrap), []);
  const slow = ci.producers.find((producer) => producer.job === "g6-slow");
  assert.deepEqual(slow?.runner, ["self-hosted", "Linux", "X64", "r3dlex-org"]);
  assert.equal(
    ci.bootstrap.timeoutMinutes,
    `${expression("(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && 150 || 75")}`,
  );
  assert.equal(ci.g6Slow.timeoutMinutes, "150");

  const regrouped = mutate(
    ci.source,
    'runner: \'["self-hosted","Linux","ARM64","r3dlex-linux-arm64"]\'',
    'runner: \'["self-hosted","Linux","ARM64","r3dlex-org"]\'',
  );
  const regroupedFindings = platformFindings(parseWorkflow(regrouped).jobs[0]);
  assert.equal(regroupedFindings.length, 1);
  assert.match(regroupedFindings[0], /r3dlex-linux-arm64/u);
});

test("retired candidate workflow and inert template are deleted", () => {
  assert.equal(existsSync(retiredCandidateWorkflowPath), false, "deno-candidate.yml must be deleted");
  assert.equal(existsSync(retiredTemplatePath), false, "ci.template.yml must be deleted");
  const workflows = readdirSync(join(repository, ".github/workflows"));
  assert.equal(workflows.includes("deno-candidate.yml"), false);
  for (const file of workflows) {
    const text = readFileSync(join(repository, ".github/workflows", file), "utf8");
    assert.ok(!text.includes("ci.template.yml"), `${file} references retired ci.template.yml`);
  }
});

test("ci.yml provisions Deno before pre-install policy and before pnpm install in both jobs", () => {
  const ci = readCi();
  assert.deepEqual(stepOrderFindings(ci.bootstrap), []);
  assert.deepEqual(stepOrderFindings(ci.g6Slow), []);
  assert.match(ci.source, /binarySha256/u, "ci.yml must verify binarySha256 checksums");

  const reordered = mutate(
    ci.source,
    "run: pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile",
    "run: echo noop",
  );
  const orderErrors = stepOrderFindings(parseWorkflow(reordered).jobs[0]);
  assert.equal(orderErrors.length, 1);
  assert.match(orderErrors[0], /pnpm install/u);
});

test("ci.yml switches bootstrap, nightly, g6-slow, and pre-install to src/main.ts gate with execution identities", () => {
  const ci = readCi();
  assert.deepEqual(cliGateCutoverFindings(ci), []);

  const reverted = mutate(
    ci.source,
    "src/main.ts gate ci --gate G6 --mutation-lane slow --receipt .superman-ci/g6-slow.json",
    ".superman/deno-bootstrap/raw-gates.ts --stage ci --gate G6 --mutation-lane slow --receipt .superman-ci/g6-slow.json",
  );
  const revertedParsed = parseWorkflow(reverted);
  const revertedFindings = cliGateCutoverFindings({
    bootstrap: revertedParsed.jobs[0],
    g6Slow: revertedParsed.jobs[1],
  });
  assert.ok(revertedFindings.some((msg) => /raw-gates\.ts/u.test(msg)));

  const missingJob = mutate(ci.source, 'SUPERMAN_JOB="g6-slow"', 'SUPERMAN_JOB="wrong-job"');
  const missingJobParsed = parseWorkflow(missingJob);
  const jobFindings = cliGateCutoverFindings({
    bootstrap: missingJobParsed.jobs[0],
    g6Slow: missingJobParsed.jobs[1],
  });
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

function assertG6SlowArchgateMutation(source: string, pattern: RegExp, replacement: string, expected: RegExp): void {
  const mutated = source.replace(pattern, replacement);
  assert.notEqual(mutated, source, `mutation did not match ci.yml: ${pattern}`);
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
    /(\n {6}- name: Verify platform and install checksum-locked Archgate\n {8}env:\n) {10}EXPECTED_PLATFORM: linux-x64/u,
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
  const swapped = source.replace(
    /(\n {6}- name: Verify platform and install checksum-locked Archgate[\s\S]*?\n {10}NODE)(\n {6}- name: G6 slow lane via superman gate ci[\s\S]*?--receipt \.superman-ci\/g6-slow\.json)/u,
    "$2$1",
  );
  assert.notEqual(swapped, source, "ordering mutation did not match g6-slow steps");
  const swappedJob = parseWorkflow(swapped).jobs.find((entry) => entry.id === "g6-slow");
  assert.ok(swappedJob, "swapped ci.yml must retain g6-slow");
  const orderFindings = archgateProvisioningFindings(swappedJob);
  assert.equal(orderFindings.length, 1, `expected 1 finding, got: ${orderFindings.join("; ")}`);
  assert.match(orderFindings[0], /before coverage\/gate execution/u);
}

test("ci.yml provisions checksum-locked archgate onto ARCHGATE_BIN and GITHUB_PATH before src/main.ts gate in both jobs", (t) => {
  const ci = readCi();
  const assets = JSON.parse(readFileSync(toolAssetsPath, "utf8")) as {
    archgate?: { version?: string; "linux-x64"?: { url?: string; sha256?: string } };
  };
  assert.equal(assets.archgate?.version, REVIEWED_ARCHGATE_VERSION);
  assert.match(assets.archgate?.["linux-x64"]?.sha256 ?? "", /^[a-f0-9]{64}$/u);
  assert.ok((assets.archgate?.["linux-x64"]?.url ?? "").startsWith("https://github.com/"));

  assert.deepEqual(archgateProvisioningFindings(ci.bootstrap), []);
  assert.deepEqual(archgateProvisioningFindings(ci.g6Slow), []);
  const slowInstall = ci.g6Slow.steps.find(isArchgateInstallStep);
  assert.ok(slowInstall, "g6-slow must include an archgate provisioning step");
  assert.equal(slowInstall.env.EXPECTED_PLATFORM, "linux-x64");
  assertArchgateScriptsParse(t, [ci.bootstrap, ci.g6Slow]);
  assertG6SlowArchgateMutations(ci.source);
});

test("ci.yml never evaluates retired Node CI scripts or carries shell fallback operators", () => {
  const ci = readCi();
  assert.deepEqual(fallbackFindings(ci.bootstrap), []);
  assert.deepEqual(fallbackFindings(ci.g6Slow), []);
  const fallback = mutate(ci.source, "src/main.ts gate ci --gate G8", ".superman/ci/pr-policy.ts");
  const findings = fallbackFindings(parseWorkflow(fallback).jobs[0]);
  assert.equal(findings.length, 1);
  assert.match(findings[0], /retired Node surface/u);
});

test("ci.yml selects nothing by environment, file presence or tool availability", () => {
  const ci = readCi();
  assert.deepEqual(switchFindings(ci.bootstrap), []);
  assert.deepEqual(switchFindings(ci.g6Slow), []);
  const byAvailability = mutate(
    ci.source,
    "run: pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile",
    "run: command -v deno",
  );
  const findings = switchFindings(parseWorkflow(byAvailability).jobs[0]);
  assert.equal(findings.length, 1);
  assert.match(findings[0], /availability/u);
});

test("ci.yml carries the reviewed permission profile, no blanket grant, no banned Deno subcommand, and env -i allowlist matching runtime-env.json", () => {
  const ci = readCi();
  const runtimeEnv = readRuntimeEnv();
  assert.equal(runtimeEnv.mode, "env-i-allowlist");
  assert.equal(runtimeEnv.fixed.DENO_NO_UPDATE_CHECK, "1");
  assert.equal(runtimeEnv.fixed.DENO_NO_PACKAGE_JSON, "1");
  for (const job of [ci.bootstrap, ci.g6Slow]) {
    assert.deepEqual(permissionProfileFindings(job), []);
    assert.deepEqual(blanketFindings(job), []);
    assert.deepEqual(directDenoFindings(job), []);
    assert.deepEqual(envAllowlistFindings(job, runtimeEnv), []);
  }
  // Every variable declared in runtime-env.json allowlist is referenced in ci.yml.
  const allEnvKeys = new Set(
    [ci.bootstrap, ci.g6Slow].flatMap((job) => denoInvocations(job).flatMap((inv) => Object.keys(inv.envAssignments))),
  );
  for (const key of runtimeEnv.allowlist) {
    assert.equal(allEnvKeys.has(key), true, `runtime-env.json allowlist var ${key} not passed in ci.yml`);
  }

  // Mutation reachability for permission profile, blanket grant, env -i, and banned Deno subcommand.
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

  const banned = mutate(
    ci.source,
    "run: pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile",
    'run: "$SUPERMAN_DENO_BIN" test .superman/deno-bootstrap/tests',
  );
  assert.equal(directDenoFindings(parseWorkflow(banned).jobs[0]).length, 1);
});

test("ci.yml runs a single hard-failing Deno coverage step with no shortfall tolerance", () => {
  const ci = readCi();
  assert.deepEqual(hardFailingCoverageFindings(ci.bootstrap), []);

  const tolerated = mutate(
    ci.source,
    '.superman/deno-bootstrap/coverage.ts --mode "$COVERAGE_MODE"',
    '.superman/deno-bootstrap/coverage.ts --mode "$COVERAGE_MODE"\n          set +e',
  );
  const findings = hardFailingCoverageFindings(parseWorkflow(tolerated).jobs[0]);
  assert.equal(findings.length, 1);
  assert.match(findings[0], /set \+e/u);
});

function replaceNth(source: string, target: string, replacement: string, index: number): string {
  let pos = -1;
  for (let i = 0; i <= index; i++) {
    pos = source.indexOf(target, pos + 1);
    assert.notEqual(pos, -1, `occurrence ${index} of target absent from ci.yml: ${target}`);
  }
  return `${source.slice(0, pos)}${replacement}${source.slice(pos + target.length)}`;
}

async function assertCiPnpmInstallPolicy(ci: ReturnType<typeof readCi>): Promise<void> {
  assert.deepEqual(await sup010Findings(ci.source, ".github/workflows/ci.yml"), []);
  const runSuffix = `${expression("github.run_id")}-${expression("github.run_attempt")}`;
  const bootstrapDest = `${expression("runner.temp")}/setup-pnpm-bootstrap-${runSuffix}`;
  const bootstrapCache = `${expression("runner.temp")}/npm-cache-bootstrap-${runSuffix}`;
  const slowDest = `${expression("runner.temp")}/setup-pnpm-g6-slow-${runSuffix}`;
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

  for (const [job, expectedDest, expectedCache] of [
    [ci.bootstrap, bootstrapDest, bootstrapCache],
    [ci.g6Slow, slowDest, slowCache],
  ] as const) {
    const pnpmSteps = job.steps.filter((step) => (step.uses ?? "").startsWith("pnpm/action-setup@"));
    assert.equal(pnpmSteps.length, 1, `expected 1 pnpm/action-setup step in ${job.id}`);
    assert.equal(pnpmSteps[0].with.dest, expectedDest, `pnpm/action-setup dest in ${job.id}`);
    assert.equal(pnpmSteps[0].env.npm_config_cache, expectedCache, `pnpm/action-setup npm_config_cache in ${job.id}`);
  }
}

function assertCiNodeVersionPin(ci: ReturnType<typeof readCi>): void {
  for (const job of [ci.bootstrap, ci.g6Slow]) {
    const nodeSteps = job.steps.filter((step) => (step.uses ?? "").startsWith("actions/setup-node@"));
    assert.equal(nodeSteps.length, 1, `expected 1 actions/setup-node step in ${job.id}`);
    assert.equal(
      nodeSteps[0].with["node-version"],
      "'26.14.0'",
      `actions/setup-node node-version in ${job.id} must pin exact 26.14.0 for runner fleet parity`,
    );
  }
}

async function assertCiToolInstallPolicy(ci: ReturnType<typeof readCi>): Promise<void> {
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

test("ci.yml installs pnpm and tools per-runner (SUP-010), pins Node, uses valid contexts, omits raw v8 dumps, binds source, and satisfies SUP-008", async () => {
  const ci = readCi();
  await assertCiPnpmInstallPolicy(ci);
  assertCiNodeVersionPin(ci);
  await assertCiToolInstallPolicy(ci);

  assert.deepEqual(contextFindings(ci.workflow.env, "workflow"), []);
  for (const job of ci.workflow.jobs) {
    assert.deepEqual(contextFindings(job.env, "job"), []);
    for (const step of job.steps) assert.deepEqual(contextFindings(step.env, "step"), []);
    assert.deepEqual(rawDumpFindings(job), []);
    assert.deepEqual(sourceBindingFindings(ci.workflow, job), []);
  }

  assert.deepEqual(await publishedViolations(ci.source, ".github/workflows/ci.yml"), []);
  const activated = mutate(ci.source, "run: pnpm install", "run: superman gate ci\n      - run: pnpm install");
  assert.deepEqual(await publishedViolations(activated, ".github/workflows/ci.yml"), []);
  const offending = mutate(activated, "run: pnpm install", "run: deno test\n      - run: pnpm install");
  const sup008Findings = await publishedViolations(offending, ".github/workflows/ci.yml");
  assert.equal(sup008Findings.length, 1);
  assert.match(sup008Findings[0], /SUP-008/u);
});

test("tool-assets.json passes full GC05 validateToolAssets and deno.digests match runtime-*.json SHA-256s", () => {
  const assets = JSON.parse(readFileSync(toolAssetsPath, "utf8")) as Record<string, Record<string, unknown>> & {
    deno?: { digests?: Array<{ name: string; path: string; sha256: string }> };
  };
  assert.deepEqual(validateToolAssets(assets), { ok: true, errors: [] });
  for (const [tool, platforms] of [
    ["archgate", ["darwin-arm64", "linux-x64", "linux-arm64"]],
    ["trivy", ["linux-x64", "darwin-arm64"]],
    ["deno", ["darwin-arm64", "linux-x64", "linux-arm64"]],
    ["denort", ["darwin-arm64", "linux-x64", "linux-arm64"]],
  ] as const) {
    for (const platform of platforms) {
      const admitted = assertToolAssetAllowed(assets, tool, platform, { legKind: "required" });
      assert.equal(admitted.ok, true, `required leg must admit accepted ${tool}.${platform}`);
      if (admitted.ok) assert.equal(admitted.status, "accepted");
    }
  }
  const digests = assets.deno?.digests ?? [];
  assert.equal(digests.length, 4);
  for (const entry of digests) {
    const target = resolve(repository, entry.path);
    assert.equal(existsSync(target), true, `missing digest target: ${entry.path}`);
    assert.equal(sha256(readFileSync(target)), entry.sha256, `digest mismatch for ${entry.name}`);
  }
});

test("bootstrap.json declares GC01 gate declarations, GC02 G11 delegations, and deferred broadAudit policy", () => {
  const bootstrap = JSON.parse(readFileSync(policyPath, "utf8")) as {
    declarations?: Array<{ gate: string; stage: string; leg: string; status: string; reason: string }>;
    delegations?: { G11?: Record<string, Record<string, { delegatedTo: string; reason: string }>> };
    broadAudit?: { status: string; until: string; reason: string };
  };
  const legs = ["darwin-arm64", "linux-x64", "linux-arm64"] as const;
  const decls = bootstrap.declarations ?? [];
  const hasDecl = (gate: string, stage: string, leg: string, status: string) =>
    decls.some(
      (d) => d.gate === gate && d.stage === stage && d.leg === leg && d.status === status && d.reason.trim().length > 0,
    );
  for (const leg of legs) {
    for (const stage of ["pre-pr", "ci", "nightly"] as const) {
      assert.equal(hasDecl("G12", stage, leg, "unarmed"), true, `missing G12 unarmed for ${stage}/${leg}`);
      assert.equal(hasDecl("G6", stage, leg, "n/a"), true, `missing G6 n/a for ${stage}/${leg}`);
      assert.equal(hasDecl("G8", stage, leg, "n/a"), true, `missing G8 n/a for ${stage}/${leg}`);
      assert.equal(hasDecl("G9", stage, leg, "n/a"), true, `missing G9 n/a for ${stage}/${leg}`);
    }
    assert.equal(hasDecl("G4", "nightly", leg, "n/a"), true, `missing G4 n/a for nightly/${leg}`);
  }
  for (const stage of ["ci", "nightly"] as const) {
    for (const leg of ["darwin-arm64", "linux-arm64"] as const) {
      const entry = bootstrap.delegations?.G11?.[stage]?.[leg];
      assert.equal(entry?.delegatedTo, "linux-x64", `missing G11 delegation for ${stage}/${leg}`);
      assert.ok((entry?.reason ?? "").trim().length > 0, `missing G11 delegation reason for ${stage}/${leg}`);
    }
  }
  assert.equal(bootstrap.broadAudit?.status, "deferred");
  assert.equal(bootstrap.broadAudit?.until, "spec/superman-v0-broad-audit");
  assert.ok((bootstrap.broadAudit?.reason ?? "").includes("decision 59"));
  assert.deepEqual(validatePolicyInventories({ root: repository, allowReopenedDispositions: true }), {
    ok: true,
    errors: [],
  });
});

test("the Deno policy scan accepts this repository's tree under the reviewed spec policy without errors", () => {
  const head = runOwned("git", ["rev-parse", "HEAD"], {
    cwd: repository,
    env: isolated,
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  const sha = head.stdout.trim();
  // Compare HEAD against itself so this repository-wide policy scan stays
  // branch-independent: on future ticket/* or chore/* PRs, scanning origin/main..HEAD
  // under HEAD_REF=spec/superman-v0 would falsely flag legitimate src/ and test/
  // changes while still validating the full effective policy closure, collisions,
  // aliases and knowledge roots on HEAD.
  const env = {
    ...isolated,
    HEAD_REF: "spec/superman-v0",
    HEAD_SHA: sha,
    BASE_SHA: sha,
  };
  const deno = runOwned(
    explicitDeno(),
    [
      "run",
      "--no-prompt",
      "--no-config",
      "--no-lock",
      "--no-npm",
      "--no-remote",
      "--allow-read",
      "--allow-write",
      "--allow-env",
      "--allow-run",
      ".superman/deno-bootstrap/pr-policy.ts",
    ],
    { cwd: repository, env, encoding: "utf8", shell: false, timeout: 600_000 },
  );
  const findings = (deno.stdout ?? "")
    .split("\n")
    .filter((line) => line.startsWith("::error"))
    .sort();
  assert.equal(deno.status, 0, `${deno.stdout}${deno.stderr}`);
  assert.deepEqual(findings, []);
});

test("the local result binds the exact source, the tool identities and the permission profile identity", (t) => {
  const head = runOwned("git", ["rev-parse", "HEAD"], {
    cwd: repository,
    env: isolated,
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  assert.equal(head.status, 0);
  const source = head.stdout.trim();
  assert.match(source, /^[a-f0-9]{40}$/u);
  const assets = JSON.parse(readFileSync(toolAssetsPath, "utf8"));
  const platform = `${process.platform}-${process.arch}`;
  const expectedDeno = assets.deno?.[platform]?.binarySha256;
  assert.ok(expectedDeno, `the pinned deno digest for ${platform} is not registered`);
  assert.equal(sha256(readFileSync(explicitDeno())), expectedDeno);
  const archgate = process.env.ARCHGATE_BIN;
  assert.ok(archgate, "an explicit archgate path is required");
  const archgateVersion = runOwned(archgate, ["--version"], {
    cwd: repository,
    env: isolated,
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  assert.equal(archgateVersion.status, 0, archgateVersion.stderr);
  assert.match(archgateVersion.stdout, new RegExp(`\\b${REVIEWED_ARCHGATE_VERSION}\\b`, "u"));
  const ci = readCi();
  const invocations = denoInvocations(ci.bootstrap);
  assert.ok(invocations.length > 0);
  assert.equal(sha256(invocations[0].flags.join("\n")), sha256(REVIEWED_FLAGS.join("\n")));
  const repo = fixture(t, "spec/transition");
  const wrongArchgate = join(repo.root, ".tools/archgate-wrong-version");
  writeFileSync(
    wrongArchgate,
    `#!${process.execPath}\nif (process.argv.slice(2).join(" ") !== "--version") throw new Error("Unexpected Archgate execution");\nconsole.log("0.0.0");\n`,
    { mode: 0o755 },
  );
  repo.commit();
  const rejected = repo.runGate("G1", [], { ARCHGATE_BIN: wrongArchgate });
  assert.equal(rejected.status, 1, rejected.output);
  assert.equal(rejected.receipt.policyPreflight.status, "pass");
  assert.equal(rejected.receipt.results[0].gate, "G1");
  assert.equal(rejected.receipt.results[0].status, "fail");
  assert.equal(rejected.receipt.results[0].reason, "archgate executable version mismatch: 0.0.0");
  assert.equal(rejected.receipt.tools.archgate, undefined);
  assert.equal(rejected.receipt.inputIntegrity.status, "pass");
});

test("the expected forge evidence names the tested merge, never the head alone", (t) => {
  const repo = repositoryFixture(t);
  assert.deepEqual(repo.git("rev-list", "--parents", "-n", "1", repo.merge).split(" "), [
    repo.merge,
    repo.base,
    repo.head,
  ]);
  const tested = runDenoRoute(repo, repo.merge);
  assert.equal(tested.candidate.receipt.baseSha, repo.base);
  assert.equal(tested.candidate.receipt.headSha, repo.head);
  assert.equal(tested.candidate.receipt.evaluatedSha, repo.merge);
  assert.equal(tested.candidate.receipt.testedMergeSha, repo.merge);
  assert.equal(tested.candidate.receipt.eventMergeSha, repo.merge);
  assert.equal(tested.candidate.receipt.error, undefined);
  const expectedProfile = expectedDenoProfile(repo.root, "pre-pr");
  const candidateProfile = tested.candidate.receipt.profile as RunProfile | undefined;
  assert.deepEqual(profileFindings(expectedProfile, candidateProfile), []);

  repo.git("switch", "--quiet", "--detach", repo.head);
  const headOnly = runDenoRoute(repo, repo.head);
  assert.match(String(headOnly.candidate.receipt.error), /tested merge is not the recorded base\/head integration/u);
  assert.equal(headOnly.candidate.receipt.testedMergeSha, undefined);
});

test("the profile check detects drifted shape, tools, policy, and driver identities", (t) => {
  const repo = repositoryFixture(t);
  const tested = runDenoRoute(repo, repo.merge);
  const expectedProfile = expectedDenoProfile(repo.root, "pre-pr");
  const candidateProfile = tested.candidate.receipt.profile as RunProfile | undefined;
  assert.deepEqual(profileFindings(expectedProfile, candidateProfile), []);
  const policy = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8")) as {
    tools: unknown;
    stages: unknown;
    quality: unknown;
  };
  const preCorrection = {
    tools: sha256(JSON.stringify(policy.tools ?? null)),
    policy: sha256(JSON.stringify({ stages: policy.stages ?? null, quality: policy.quality ?? null })),
  };
  const findings = profileFindings(expectedProfile, preCorrection);
  assert.equal(findings.length, 3);
  assert.match(findings[0], /profile shapes differ/u);
  assert.match(findings[1], /driver identity differs/u);
  assert.match(findings[2], /reviewed policy identity differs/u);
  const driftedTools = { ...candidateProfile, tools: sha256("drifted") };
  assert.deepEqual(profileFindings(expectedProfile, driftedTools), [
    `the reviewed tool identity differs: ${driftedTools.tools} against ${expectedProfile.tools}`,
  ]);
  const driftedDriver = { ...candidateProfile, driver: sha256("drifted-driver") };
  assert.deepEqual(profileFindings(expectedProfile, driftedDriver), [
    `the driver identity differs: ${driftedDriver.driver} against ${expectedProfile.driver}`,
  ]);
});

test("the child environment carries no test-runner context", (t) => {
  const repo = repositoryFixture(t);
  const environment = childEnvironment(repo, repo.merge);
  assert.equal(environment.NODE_TEST_CONTEXT, undefined);
  assert.ok(process.env.NODE_TEST_CONTEXT, "the test runner marks its children");
  const root = mkdtempSync(join(tmpdir(), "superman-transition-context-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    join(root, "case.test.ts"),
    'import { test } from "node:test";\ntest("the case runs", () => {\n  console.log("CASE-RAN");\n});\n',
  );
  const inherited = runOwned(process.execPath, ["--test", "case.test.ts"], {
    cwd: root,
    env: { ...isolated },
    encoding: "utf8",
    shell: false,
    timeout: 600_000,
  });
  const cleaned = runOwned(process.execPath, ["--test", "case.test.ts"], {
    cwd: root,
    env: { ...isolated, NODE_TEST_CONTEXT: undefined },
    encoding: "utf8",
    shell: false,
    timeout: 600_000,
  });
  assert.ok(!inherited.stdout.includes("CASE-RAN"), "a child that inherits the marker reports as a test child");
  assert.ok(cleaned.stdout.includes("CASE-RAN"), "a child without the marker runs its case");
});

test("critical-campaign.host.test.ts parameterizes Deno identity from tool-assets.json and every declared span resolves uniquely", () => {
  const hostSource = readFileSync(join(repository, ".scratch/superman-v0/critical-campaign.host.test.ts"), "utf8");
  const assets = JSON.parse(readFileSync(join(repository, ".superman/ci/tool-assets.json"), "utf8")) as {
    deno: {
      version: string;
      "darwin-arm64": { binarySha256: string };
      "linux-x64": { binarySha256: string };
      "linux-arm64": { binarySha256: string };
    };
  };
  assert.equal(
    hostSource.includes(assets.deno["darwin-arm64"].binarySha256),
    false,
    "critical-campaign.host.test.ts must read Deno binarySha256 from tool-assets.json rather than hardcoding darwin-arm64",
  );
  assert.match(hostSource, /tool-assets\.json/u);
  assert.match(hostSource, /\$\{process\.platform\}-\$\{process\.arch\}/u);

  const campaign = JSON.parse(readFileSync(join(repository, ".superman/ci/critical-campaign.json"), "utf8")) as {
    root: string;
    groups: Array<{
      id: string;
      spans: Array<{ module: string; anchor: string; occurrence?: number }>;
    }>;
  };
  assert.equal(campaign.groups.length, 8);
  for (const group of campaign.groups) {
    for (const span of group.spans) {
      const text = readFileSync(join(repository, campaign.root, span.module), "utf8");
      const starts: number[] = [];
      for (let at = text.indexOf(span.anchor); at >= 0; at = text.indexOf(span.anchor, at + 1)) starts.push(at);
      assert.ok(starts.length > 0, `${group.id} ${span.module}: anchor missing`);
      if (span.occurrence === undefined) {
        assert.equal(starts.length, 1, `${group.id} ${span.module}: anchor repeats ${starts.length} times`);
      } else {
        assert.ok(starts[span.occurrence] !== undefined, `${group.id} ${span.module}: occurrence out of range`);
      }
    }
  }
});
