// `superman merge-ready <pr>` (spec §5.2, §9.2). It re-checks a PR's admission
// against the forge, never against what CI claims, and prints the head-pinned
// merge command for the approver. It never approves or merges.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfigOrFail, type SupermanConfig } from "./config.ts";
import { type ExecHost, exec } from "./exec.ts";
import { branchTemplate } from "./glob.ts";
import { createIdentity } from "./identity.ts";
import { receiptDirectory, writeReceipt } from "./receipt.ts";

export type MergeReadyOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  now?: () => number;
  pr: string;
};

export type MergeReadyResult = { code: 0 | 1 | 2; stdout: string; stderr: string; receipt?: string };

class ToolFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolFailure";
  }
}

type CheckIdentity = {
  workflow: string;
  job: string;
  app: string;
  runId: number;
  runAttempt: number;
  checkRunId: number;
};
/** What the checks observed, for the receipt: the producing jobs and the tested integration. */
type Evidence = { checks: CheckIdentity[]; testedBase?: string; testedMerge?: string };
type Context = {
  cwd: string;
  host: ExecHost;
  env: Record<string, string | undefined>;
  repo: string;
  evidence: Evidence;
  clock: { started: number; now: () => number };
};
type Pull = {
  user?: { login: string };
  head: { sha: string; ref: string; repo?: { full_name?: string } };
  base?: { ref?: string };
  mergeable?: boolean | null;
  mergeable_state?: string;
};
type Review = { id: number; user: { login: string }; state: string; commit_id: string; submitted_at: string };
type RequiredCheck = { workflow: string; job: string; app: string };
type Run = { id: number; path: string; head_branch: string; run_number: number; run_attempt: number };
type Job = { id: number; name: string; conclusion: string | null; run_attempt: number };
type Artifact = { name: string; created_at: string };
type Receipt = {
  schema?: unknown;
  stage?: unknown;
  branch?: unknown;
  headSha?: unknown;
  baseSha?: unknown;
  testedMergeSha?: unknown;
  scope?: unknown;
  results?: unknown;
};
type Base = { branch: string; sha: string };
/** What CI's evidence is judged against: the PR now, its head's runs and the current base. */
type Integration = { pull: Pull; runs: Run[]; base: Base };
type Verdict = { pull: Pull; approval?: Review; base: Base; reasons: string[]; strict: boolean };
type PrKind = "spec" | "ticket" | "chore";

// A comment neither grants nor withdraws an approval, so only these states decide.
const DECIDING = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);
// A gate's outcome statuses (spec §5.5), with the ci stage's slow-lane deferral (decision 52).
const OUTCOMES = new Set(["pass", "n/a", "unarmed", "fail", "deferred"]);
// §5.4's chore kinds are patterns, not configured templates.
const CHORE = /^chore\/(?:skills|wiki)-[A-Za-z0-9._-]+$/u;
const SHA = /^[a-f0-9]{40}$/u;
// Until ticket 38 lands, merge-ready lists its scope (spec §9.2's build order, decision 59).
const NOT_CHECKED = [
  "condition 5's path policy recomputed from the forge",
  "the execution identities with complete quality accounting",
  "the runtime identities",
  "the mutation-audit consequences",
];
const SCOPE =
  "merge-ready: checked §9.2 conditions 1–4 and 6 and condition 5's PR-kind check; audit checks condition 7 after the merge\n" +
  `merge-ready: ticket 38 adds the rest, so check these by hand: ${NOT_CHECKED.slice(0, -1).join(", ")} and ${NOT_CHECKED.at(-1)}\n`;
// The receipt's results: each judged §9.2 condition and the prefix its reasons carry.
const CONDITIONS: [string, string][] = [
  ["§9.2 condition 1", "condition 1:"],
  ["§9.2 condition 3", "condition 3:"],
  ["§9.2 condition 4", "condition 4:"],
  ["§9.2 condition 5 (PR kind)", "condition 5:"],
  ["§9.2 condition 6", "condition 6:"],
];

async function gh<T>(context: Context, args: string[], what: string): Promise<T> {
  const result = await exec(["gh", ...args], { cwd: context.cwd, env: context.env }, context.host);
  if (result.error || result.status !== 0) throw new ToolFailure(`cannot read ${what}`);
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new ToolFailure(`cannot parse ${what}`);
  }
}

/** Every page of a paginated list, each page's array under `key`. */
async function pages<T>(context: Context, path: string, key: string, what: string): Promise<T[]> {
  const all = await gh<Record<string, T[]>[]>(context, ["api", "--paginate", "--slurp", path], what);
  return all.flatMap((page) => page[key] ?? []);
}

async function receipts(context: Context, run: Run): Promise<Receipt[]> {
  const directory = mkdtempSync(join(tmpdir(), "superman-merge-ready-"));
  try {
    const downloaded = await exec(
      ["gh", "run", "download", String(run.id), "--repo", context.repo, "--dir", directory],
      { cwd: context.cwd, env: context.env },
      context.host,
    );
    if (downloaded.error || downloaded.status !== 0) throw new ToolFailure(`cannot download run ${run.id}'s artifacts`);
    const found: Receipt[] = [];
    for (const artifact of readdirSync(directory)) {
      for (const file of readdirSync(join(directory, artifact))) {
        if (!file.endsWith(".json")) continue;
        const body = JSON.parse(readFileSync(join(directory, artifact, file), "utf8")) as Receipt;
        if (body.schema === "superman.receipt/1") found.push(body);
      }
    }
    return found;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function latestApproverReview(reviews: Review[], approvers: string[]): Review | undefined {
  return reviews
    .filter((review) => approvers.includes(review.user?.login) && DECIDING.has(review.state))
    .sort((left, right) => left.submitted_at.localeCompare(right.submitted_at))
    .at(-1);
}

/** Condition 1: the agent identity authored the PR from the repository it pushes to. */
function authorReasons(config: SupermanConfig, context: Context, pull: Pull): string[] {
  const identity = createIdentity(config, { cwd: context.cwd, env: context.env });
  const author = identity.expectedAuthor();
  const reasons: string[] = [];
  if (pull.user?.login !== author) reasons.push(`condition 1: the PR author is ${pull.user?.login}, not ${author}`);
  else if (config.identity.approvers.includes(author))
    reasons.push(`condition 1: the PR author ${author} is an approver`);
  const headRepo = identity.pushRemote().repo;
  if (pull.head.repo?.full_name?.toLowerCase() !== headRepo.toLowerCase()) {
    reasons.push(`condition 1: the head repository is ${pull.head.repo?.full_name}, not ${headRepo}`);
  }
  return reasons;
}

/** The PR kind the head branch names under §5.3's templates and §5.4's chore patterns, if any. */
function prKind(config: SupermanConfig, ref: string): PrKind | undefined {
  if (branchTemplate(config.branches?.spec ?? "spec/{slug}").test(ref)) return "spec";
  if (branchTemplate(config.branches?.ticket ?? "ticket/{slug}-{nn}").test(ref)) return "ticket";
  return CHORE.test(ref) ? "chore" : undefined;
}

/** Condition 5's PR-kind check: the head branch names a PR kind. */
function kindReasons(config: SupermanConfig, pull: Pull): string[] {
  if (prKind(config, pull.head.ref)) return [];
  const spec = config.branches?.spec ?? "spec/{slug}";
  const ticket = config.branches?.ticket ?? "ticket/{slug}-{nn}";
  return [`condition 5: branch ${pull.head.ref} names no PR kind (${spec}, ${ticket}, chore/skills-* or chore/wiki-*)`];
}

/** Condition 6: the PR targets the configured base branch and GitHub reports it mergeable. */
function baseReasons(config: SupermanConfig, pull: Pull): string[] {
  const reasons: string[] = [];
  if (pull.base?.ref !== config.forge.baseBranch) {
    reasons.push(`condition 6: the PR targets ${pull.base?.ref}, not ${config.forge.baseBranch}`);
  }
  if (pull.mergeable === false)
    reasons.push(`condition 6: GitHub reports the PR not mergeable (${pull.mergeable_state})`);
  else if (pull.mergeable !== true) {
    reasons.push("condition 6: GitHub has not computed whether the PR is mergeable yet; rerun merge-ready");
  }
  return reasons;
}

/** Condition 3: the latest approver review approves the exact head, and none requests changes. */
function approvalReasons(reviews: Review[], approvers: string[], head: string): string[] {
  const reasons = approvers
    .filter((approver) => latestApproverReview(reviews, [approver])?.state === "CHANGES_REQUESTED")
    .map((approver) => `condition 3: ${approver}'s latest review requests changes`);
  const approval = latestApproverReview(reviews, approvers);
  if (approval?.state !== "APPROVED")
    reasons.push(`condition 3: no approver's latest review approves the head ${head}`);
  else if (approval.commit_id !== head) {
    reasons.push(
      `condition 3: ${approval.user.login}'s latest review approved ${approval.commit_id}, not the head ${head}`,
    );
  }
  return reasons;
}

/** Condition 4: an Actions job's check run shares its id, and its App is the producer GitHub recorded. */
async function producerReasons(context: Context, run: Run, job: Job, required: RequiredCheck): Promise<string[]> {
  const checkRun = await gh<{ app?: { slug?: string } }>(
    context,
    ["api", `repos/${context.repo}/check-runs/${job.id}`],
    `job ${required.job}'s check run`,
  );
  if (checkRun.app?.slug !== required.app) {
    return [
      `condition 4: required job ${required.job}'s check run comes from ${checkRun.app?.slug}, not ${required.app}`,
    ];
  }
  context.evidence.checks.push({
    workflow: required.workflow,
    job: required.job,
    app: required.app,
    runId: run.id,
    runAttempt: run.run_attempt,
    checkRunId: job.id,
  });
  return [];
}

/** Condition 4: every required job of the run exists and succeeded. */
async function jobReasons(context: Context, run: Run, required: RequiredCheck[]): Promise<string[]> {
  const jobs = await pages<Job>(
    context,
    `repos/${context.repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
    "jobs",
    `run ${run.id}'s jobs`,
  );
  const reasons: string[] = [];
  for (const check of required) {
    const job = jobs.find((entry) => entry.name === check.job);
    if (!job) reasons.push(`condition 4: ${check.workflow} run ${run.id} has no required job ${check.job}`);
    else if (job.run_attempt !== run.run_attempt) {
      reasons.push(
        `condition 4: required job ${check.job} ran in attempt ${job.run_attempt}, but run ${run.id} is at attempt ${run.run_attempt}`,
      );
    } else if (job.conclusion !== "success") {
      reasons.push(`condition 4: required job ${check.job} concluded ${job.conclusion}, not success`);
    } else reasons.push(...(await producerReasons(context, run, job, check)));
  }
  return reasons;
}

/**
 * Condition 4: artifacts carry no attempt number, so an artifact belongs to the
 * judged attempt only when it was uploaded after that attempt started.
 */
async function artifactReasons(context: Context, run: Run): Promise<string[]> {
  const attempt = await gh<{ run_started_at: string }>(
    context,
    ["api", `repos/${context.repo}/actions/runs/${run.id}/attempts/${run.run_attempt}`],
    `run ${run.id}'s attempt ${run.run_attempt}`,
  );
  const artifacts = await pages<Artifact>(
    context,
    `repos/${context.repo}/actions/runs/${run.id}/artifacts?per_page=100`,
    "artifacts",
    `run ${run.id}'s artifacts`,
  );
  return artifacts
    .filter((artifact) => Date.parse(artifact.created_at) < Date.parse(attempt.run_started_at))
    .map(
      (artifact) =>
        `condition 4: artifact ${artifact.name} was uploaded at ${artifact.created_at}, before run ${run.id}'s attempt ${run.run_attempt} started at ${attempt.run_started_at}`,
    );
}

/** Conditions 4 and 5: the receipt is CI's evidence for this head on this branch, not another integration's. */
function bindingReasons(receipt: Receipt, run: Run, pull: Pull): string[] {
  const reasons: string[] = [];
  if (receipt.stage !== "ci") {
    reasons.push(`condition 4: a receipt of run ${run.id} comes from stage ${String(receipt.stage)}, not ci`);
  }
  if (receipt.headSha !== pull.head.sha) {
    reasons.push(
      `condition 4: a CI receipt of run ${run.id} names head ${String(receipt.headSha)}, not ${pull.head.sha}`,
    );
  }
  if (receipt.branch !== pull.head.ref) {
    reasons.push(
      `condition 5: a CI receipt of run ${run.id} names branch ${String(receipt.branch)}, not ${pull.head.ref}`,
    );
  }
  return reasons;
}

/** Condition 4: every gate the receipt's scope names has an outcome (spec §5.5's status completeness). */
function outcomeReasons(receipt: Receipt, run: Run): string[] {
  const scope = Array.isArray(receipt.scope) ? (receipt.scope as unknown[]) : [];
  const results = Array.isArray(receipt.results) ? (receipt.results as { gate?: unknown; status?: unknown }[]) : [];
  return scope
    .filter((gate) => !results.some((result) => result?.gate === gate && OUTCOMES.has(String(result?.status))))
    .map((gate) => `condition 4: a CI receipt of run ${run.id} has no outcome for ${String(gate)}`);
}

/** Conditions 4 and 6: each receipt's tested merge joins its base and this head, and that base is current. */
async function receiptReasons(context: Context, run: Run, pull: Pull, base: Base): Promise<string[]> {
  const head = pull.head.sha;
  const found = await receipts(context, run);
  if (found.length === 0) return [`condition 4: ${run.path} run ${run.id} uploaded no CI receipt`];
  const reasons: string[] = [];
  for (const receipt of found) {
    reasons.push(...bindingReasons(receipt, run, pull), ...outcomeReasons(receipt, run));
    const merge = await gh<{ parents: { sha: string }[] }>(
      context,
      ["api", `repos/${context.repo}/commits/${String(receipt.testedMergeSha)}`],
      "the tested merge",
    );
    const parents = merge.parents.map((parent) => parent.sha);
    if (parents.length !== 2 || parents[0] !== receipt.baseSha || parents[1] !== head) {
      reasons.push(
        `condition 4: tested merge ${String(receipt.testedMergeSha)} merges ${parents.join(" and ")}, not ${String(receipt.baseSha)} and ${head}`,
      );
    }
    if (receipt.baseSha !== base.sha) {
      reasons.push(`condition 6: CI tested base ${String(receipt.baseSha)}, but ${base.branch} is at ${base.sha}`);
    }
    context.evidence.testedBase ??= String(receipt.baseSha);
    context.evidence.testedMerge ??= String(receipt.testedMergeSha);
  }
  return reasons;
}

/** The required workflow's latest run for this head and branch, judged whole. */
async function workflowReasons(context: Context, checks: RequiredCheck[], integration: Integration) {
  const { pull, runs, base } = integration;
  const workflow = checks[0]?.workflow ?? "";
  const run = runs
    .filter((entry) => entry.path === workflow && entry.head_branch === pull.head.ref)
    .sort((left, right) => right.run_number - left.run_number)[0];
  if (!run) return [`condition 4: no ${workflow} run tested the head ${pull.head.sha} on ${pull.head.ref}`];
  return [
    ...(await jobReasons(context, run, checks)),
    ...(await artifactReasons(context, run)),
    ...(await receiptReasons(context, run, pull, base)),
  ];
}

/** Whether the base's rules make GitHub refuse a merge whose checks are not up to date with it. */
async function strictBase(context: Context, branch: string): Promise<boolean> {
  const rules = (
    await gh<{ type?: string; parameters?: { strict_required_status_checks_policy?: boolean } }[][]>(
      context,
      ["api", "--paginate", "--slurp", `repos/${context.repo}/rules/branches/${branch}`],
      `the ${branch} branch's rules`,
    )
  ).flat();
  return rules.some(
    (rule) => rule.type === "required_status_checks" && rule.parameters?.strict_required_status_checks_policy === true,
  );
}

/** What the printed command guards: the head always, the base only where GitHub enforces freshness. */
function pinLine(branch: string, strict: boolean): string {
  if (strict) {
    return `merge-ready: the command pins the head only; ${branch} requires up-to-date checks, so GitHub refuses the merge once ${branch} moves\n`;
  }
  return `merge-ready: the command pins the head only; ${branch} does not require up-to-date checks, so its freshness holds only as of this check, and audit reviews the merge afterwards\n`;
}

async function check(config: SupermanConfig, context: Context, number: string): Promise<Verdict> {
  const repo = config.forge.repo;
  const pull = await gh<Pull>(context, ["api", `repos/${repo}/pulls/${number}`], "the PR");
  const reviews = (
    await gh<Review[][]>(
      context,
      ["api", "--paginate", "--slurp", `repos/${repo}/pulls/${number}/reviews?per_page=100`],
      "the PR's reviews",
    )
  ).flat();
  const branch = await gh<{ commit: { sha: string } }>(
    context,
    ["api", `repos/${repo}/branches/${config.forge.baseBranch}`],
    `the ${config.forge.baseBranch} branch`,
  );
  const runs = await pages<Run>(
    context,
    `repos/${repo}/actions/runs?head_sha=${pull.head.sha}&event=pull_request&per_page=100`,
    "workflow_runs",
    "the head's workflow runs",
  );
  const reasons = [
    ...authorReasons(config, context, pull),
    ...kindReasons(config, pull),
    ...baseReasons(config, pull),
    ...approvalReasons(reviews, config.identity.approvers, pull.head.sha),
  ];
  const checks = config.forge.requiredChecks as RequiredCheck[];
  const base = { branch: config.forge.baseBranch, sha: branch.commit.sha };
  for (const workflow of new Set(checks.map((entry) => entry.workflow))) {
    const required = checks.filter((entry) => entry.workflow === workflow);
    reasons.push(...(await workflowReasons(context, required, { pull, runs, base })));
  }
  const approval = latestApproverReview(reviews, config.identity.approvers);
  return { pull, approval, base, reasons, strict: await strictBase(context, config.forge.baseBranch) };
}

/** The merge-ready receipt (spec §5.5): one result per judged condition, the evidence and the listed scope. */
async function writeMergeReadyReceipt(config: SupermanConfig, context: Context, number: string, verdict: Verdict) {
  const gitPath = await exec(
    ["git", "rev-parse", "--git-path", "superman/receipts"],
    { cwd: context.cwd, env: context.env },
    context.host,
  );
  if (gitPath.error || gitPath.status !== 0) throw new ToolFailure("cannot resolve the receipt location");
  const { pull, approval, base, reasons, strict } = verdict;
  const { started, now } = context.clock;
  const evidence = context.evidence;
  const path = resolve(
    receiptDirectory(context.cwd, gitPath.stdout.trim()),
    `merge-ready-${pull.head.sha}-${started}.json`,
  );
  const approved = approval?.state === "APPROVED" ? approval : undefined;
  writeReceipt(path, {
    kind: "merge-ready",
    repo: context.repo,
    branch: pull.head.ref,
    prKind: prKind(config, pull.head.ref),
    headSha: pull.head.sha,
    ...(SHA.test(evidence.testedBase ?? "") ? { baseSha: evidence.testedBase } : {}),
    ...(SHA.test(evidence.testedMerge ?? "") ? { testedMergeSha: evidence.testedMerge } : {}),
    results: CONDITIONS.map(([gate, prefix]) => {
      const failed = reasons.filter((reason) => reason.startsWith(prefix));
      return failed.length
        ? { gate, status: "fail" as const, reason: failed.join("; ") }
        : { gate, status: "pass" as const };
    }),
    mergeReady: {
      pr: Number(number),
      author: pull.user?.login ?? "unknown",
      ...(approved ? { approver: approved.user.login, reviewId: approved.id, reviewCommitId: approved.commit_id } : {}),
      currentBaseSha: base.sha,
      baseFreshness: strict ? "strict" : "best-effort",
      checks: evidence.checks,
      notChecked: { until: "ticket 38", checks: NOT_CHECKED },
    },
    startedAt: new Date(started).toISOString(),
    durationMs: Math.max(0, Math.round(now() - started)),
  });
  return path;
}

export async function runMergeReady(options: MergeReadyOptions): Promise<MergeReadyResult> {
  const loaded = loadConfigOrFail(options.cwd);
  if (!loaded.ok) return loaded.failure;
  if (!options.host) return { code: 2, stdout: "", stderr: "merge-ready: no exec host\n" };
  const now = options.now ?? Date.now;
  const context: Context = {
    cwd: options.cwd,
    host: options.host,
    env: options.env ?? process.env,
    repo: loaded.config.forge.repo,
    evidence: { checks: [] },
    clock: { started: now(), now },
  };
  try {
    const verdict = await check(loaded.config, context, options.pr);
    const receipt = await writeMergeReadyReceipt(loaded.config, context, options.pr, verdict);
    if (verdict.reasons.length) {
      const stderr = verdict.reasons.map((reason) => `merge-ready: ${reason}\n`).join("");
      return { code: 1, stdout: SCOPE, stderr, receipt };
    }
    const command = `gh pr merge ${options.pr} --repo ${context.repo} --squash --match-head-commit ${verdict.pull.head.sha}`;
    const pin = pinLine(loaded.config.forge.baseBranch, verdict.strict);
    return { code: 0, stdout: `${SCOPE}${pin}${command}\n`, stderr: "", receipt };
  } catch (error) {
    if (error instanceof ToolFailure) return { code: 2, stdout: "", stderr: `merge-ready: ${error.message}\n` };
    throw error;
  }
}
