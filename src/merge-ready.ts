// `superman merge-ready <pr>` (spec §5.2, §9.2). It re-checks a PR's admission
// against the forge, never against what CI claims, and prints the head-pinned
// merge command for the approver. It never approves or merges.
import { resolve } from "node:path";
import { loadConfigOrFail, type SupermanConfig } from "./config.ts";
import { type ExecHost, exec } from "./exec.ts";
import {
  type Carried,
  carriedReceipts,
  type ForgeContext,
  gh,
  ghOrAbsent,
  latestApproverReview,
  pages,
  type Review,
  type RunArtifact,
  reviewsOf,
  runArtifacts,
  SHA_PATTERN,
  TOOL_TIMEOUT_MS,
  ToolFailure,
} from "./forge.ts";
import { branchTemplate } from "./glob.ts";
import { createIdentity } from "./identity.ts";
import { asObject } from "./json.ts";
import { evaluateExecutionIdentities } from "./mergeReady/executionIdentities.ts";
import { evaluateMutationAudit, type MutationAuditOutcome } from "./mergeReady/mutationAudit.ts";
import { evaluateForgePathPolicy } from "./mergeReady/pathPolicy.ts";
import { loadProtectedPolicyBundle } from "./mergeReady/policyLoader.ts";
import { evaluateRuntimeIdentities } from "./mergeReady/runtimeIdentity.ts";
import type { ForgeJob, ForgeRunSummary, PairedJobReceipt, RequiredCheckSpec } from "./mergeReady/types.ts";
import { receiptDirectory, writeReceipt } from "./receipt.ts";

export type MergeReadyOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  now?: () => number;
  pr: string;
};

export type MergeReadyResult = { code: 0 | 1 | 2; stdout: string; stderr: string; receipt?: string };

type CheckIdentity = {
  workflow: string;
  job: string;
  app: string;
  runId: number;
  runAttempt: number;
  checkRunId: number;
};
/** What the checks observed, for the receipt: the producing jobs and the tested integration. */
type Evidence = { checks: CheckIdentity[]; paired: PairedJobReceipt[]; testedBase?: string; testedMerge?: string };
type Context = ForgeContext & { evidence: Evidence; clock: { started: number; now: () => number } };
type Pull = {
  state?: string;
  user?: { login: string } | null;
  head: { sha: string; ref: string; repo: { full_name: string } | null };
  base: { ref: string };
  draft?: boolean;
  mergeable?: boolean | null;
  mergeable_state?: string;
  changed_files?: number;
};
type RequiredCheck = RequiredCheckSpec;
type Run = ForgeRunSummary;
/** A job as its run's latest attempt lists it; a job a re-run carried over keeps its own start and end. */
type Job = ForgeJob;
type JudgedJob = { check: RequiredCheck; job: Job };
/** A CI receipt as an artifact carried it: untrusted JSON. */
type CiReceipt = Carried["receipt"];
type ResultEntry = { gate?: unknown; status?: unknown; reason?: unknown };
type Base = { branch: string; sha: string };
/** What CI's evidence is judged against: the PR now, its head's runs and the current base. */
type Integration = { pull: Pull; runs: Run[]; base: Base };
/** What merge-ready concluded about the PR: its reasons to refuse, and what the receipt records. */
type Admission = {
  pull: Pull;
  approval?: Review;
  base: Base;
  reasons: string[];
  strict: boolean;
  mutationAudit: MutationAuditOutcome;
};
type PrKind = "spec" | "ticket" | "chore";

// A gate's non-failing outcome statuses (spec §5.5), with the ci stage's slow-lane deferral (decision 52).
const PASSING_OUTCOMES: ReadonlySet<unknown> = new Set(["pass", "n/a", "unarmed", "deferred"]);
const REASON_REQUIRED: ReadonlySet<unknown> = new Set(["n/a", "unarmed", "deferred"]);
// §5.4's chore kinds are patterns, not configured templates.
const CHORE = /^chore\/(?:skills|wiki)-[A-Za-z0-9._-]+$/u;
const SCOPE =
  "merge-ready: checked §9.2 conditions 1–6, execution identities, runtime identities, quality accounting, and mutation-audit consequences; audit checks condition 7 after the merge\n";
// The receipt's results: each judged §9.2 condition and the prefix its reasons carry.
const CONDITIONS: [string, string][] = [
  ["§9.2 condition 1", "condition 1:"],
  ["§9.2 condition 3", "condition 3:"],
  ["§9.2 condition 4", "condition 4:"],
  ["§9.2 condition 5", "condition 5:"],
  ["§9.2 condition 6", "condition 6:"],
  ["§5.5/§8 execution identities", "execution identity:"],
  ["§5.10 runtime identities", "runtime identity:"],
];

function pullAuthor(pull: Pull): string {
  return pull.user?.login ?? "an unknown account";
}

/** Condition 1: the agent identity authored the PR from the repository it pushes to. */
function authorReasons(config: SupermanConfig, context: Context, pull: Pull): string[] {
  const identity = createIdentity(config, { cwd: context.cwd, env: context.env });
  const author = identity.expectedAuthor();
  const actual = pullAuthor(pull);
  const reasons: string[] = [];
  if (actual !== author) reasons.push(`condition 1: the PR author is ${actual}, not ${author}`);
  else if (config.identity.approvers.includes(author))
    reasons.push(`condition 1: the PR author ${author} is an approver`);
  const headRepo = identity.pushRemote().repo;
  // A deleted fork leaves the PR with no head repository.
  const headName = pull.head.repo?.full_name ?? "a deleted repository";
  if (headName.toLowerCase() !== headRepo.toLowerCase()) {
    reasons.push(`condition 1: the head repository is ${headName}, not ${headRepo}`);
  }
  return reasons;
}

/** The configured spec and ticket branch templates, or §5.3's defaults. */
function templates(config: SupermanConfig): { spec: string; ticket: string } {
  return { spec: config.branches?.spec ?? "spec/{slug}", ticket: config.branches?.ticket ?? "ticket/{slug}-{nn}" };
}

/** Every PR kind the head branch names under §5.3's templates and §5.4's chore patterns. */
function prKinds(config: SupermanConfig, ref: string): PrKind[] {
  const { spec, ticket } = templates(config);
  const patterns: [PrKind, RegExp][] = [
    ["spec", branchTemplate(spec)],
    ["ticket", branchTemplate(ticket)],
    ["chore", CHORE],
  ];
  return patterns.filter(([, pattern]) => pattern.test(ref)).map(([kind]) => kind);
}

/** Condition 5's PR-kind check: the head branch names exactly one PR kind. */
function kindReasons(config: SupermanConfig, pull: Pull): string[] {
  const [kind, ...more] = prKinds(config, pull.head.ref);
  if (more.length) {
    return [`condition 5: branch ${pull.head.ref} names more than one PR kind (${[kind, ...more].join(", ")})`];
  }
  if (kind !== undefined) return [];
  const { spec, ticket } = templates(config);
  return [`condition 5: branch ${pull.head.ref} names no PR kind (${spec}, ${ticket}, chore/skills-* or chore/wiki-*)`];
}

/** Condition 6: the PR is open, targets the configured base branch, is not a draft and GitHub reports it mergeable. */
function baseReasons(config: SupermanConfig, pull: Pull, number: string): string[] {
  const reasons: string[] = [];
  if (pull.base.ref !== config.forge.baseBranch) {
    reasons.push(`condition 6: the PR targets ${pull.base.ref}, not ${config.forge.baseBranch}`);
  }
  if (pull.state !== "open") {
    reasons.push(`condition 6: PR #${number} is ${String(pull.state)}, not open`);
    return reasons;
  }
  if (pull.draft === true) reasons.push("condition 6: the PR is still a draft");
  if (pull.mergeable === false)
    reasons.push(`condition 6: GitHub reports the PR not mergeable (${pull.mergeable_state})`);
  else if (pull.mergeable !== true) {
    reasons.push("condition 6: GitHub has not computed whether the PR is mergeable yet; rerun merge-ready");
  }
  return reasons;
}

/** Condition 3: the latest approver review approves the exact head, is not self-approval, and none requests changes. */
function approvalReasons(reviews: Review[], approvers: string[], head: string, author: string | undefined): string[] {
  const reasons = approvers
    .filter((approver) => latestApproverReview(reviews, [approver])?.state === "CHANGES_REQUESTED")
    .map((approver) => `condition 3: ${approver}'s latest review requests changes`);
  const approval = latestApproverReview(reviews, approvers);
  if (approval?.state !== "APPROVED")
    reasons.push(`condition 3: no approver's latest review approves the head ${head}`);
  else if (approval.user.login === author) {
    reasons.push(`condition 3: ${approval.user.login} cannot approve their own PR`);
  } else if (approval.commit_id !== head) {
    reasons.push(
      `condition 3: ${approval.user.login}'s latest review approved ${approval.commit_id}, not the head ${head}`,
    );
  }
  return reasons;
}

/** Condition 4: an Actions job's check run shares its id, and its App is the producer GitHub recorded. */
async function producerReasons(context: Context, run: Run, job: Job, required: RequiredCheck): Promise<string[]> {
  const checkRun = await gh<{ app?: { slug?: string } | null }>(
    context,
    ["api", `repos/${context.repo}/check-runs/${job.id}`],
    `job ${required.job}'s check run`,
  );
  const slug = checkRun.app?.slug ?? "an unknown app";
  if (slug !== required.app) {
    return [`condition 4: required job ${required.job}'s check run comes from ${slug}, not ${required.app}`];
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

/**
 * Condition 4: every required job of the run exists, and every job carrying a
 * required name succeeded, so a success cannot hide its namesake's failure.
 */
async function jobReasons(context: Context, run: Run, required: RequiredCheck[]) {
  const jobs = await pages<Job>(
    context,
    `repos/${context.repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
    "jobs",
    `run ${run.id}'s jobs`,
  );
  const reasons: string[] = [];
  const judged: JudgedJob[] = [];
  for (const check of required) {
    const named = jobs.filter((entry) => entry.name === check.job);
    if (named.length === 0)
      reasons.push(`condition 4: ${check.workflow} run ${run.id} has no required job ${check.job}`);
    for (const job of named) {
      if (job.conclusion !== "success") {
        reasons.push(`condition 4: required job ${check.job} concluded ${job.conclusion}, not success`);
      } else {
        reasons.push(...(await producerReasons(context, run, job, check)));
        judged.push({ check, job });
      }
    }
  }
  return { reasons, judged };
}

/** Whether the job was running when the artifact was uploaded: its own steps uploaded it. */
function ranDuring(job: Job, upload: RunArtifact): boolean {
  const at = Date.parse(upload.created_at);
  return at >= Date.parse(job.started_at) && at <= Date.parse(job.completed_at ?? "");
}

/** Conditions 4 and 5: the receipt is CI's evidence for this head on this branch, not another integration's. */
function bindingReasons(receipt: CiReceipt, run: Run, pull: Pull): string[] {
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

function hasReason(entry: ResultEntry): boolean {
  return typeof entry.reason === "string" && entry.reason.trim().length > 0;
}

/** One gate's outcome check: every recorded outcome for `gate` must be a valid passing outcome. */
function gateOutcomeReason(results: ResultEntry[], gate: string, runId: number): string | undefined {
  const entries = results.filter((result) => result.gate === gate);
  if (entries.some((entry) => entry.status === "fail")) {
    return `condition 4: a CI receipt of run ${runId} reports fail for ${gate}`;
  }
  const reasonless = entries.find((entry) => REASON_REQUIRED.has(entry.status) && !hasReason(entry));
  if (reasonless) {
    return `condition 4: a CI receipt of run ${runId} reports ${String(reasonless.status)} for ${gate} without a reason`;
  }
  if (entries.length > 0 && entries.every((entry) => PASSING_OUTCOMES.has(entry.status))) return undefined;
  const invalid = entries.find((entry) => !PASSING_OUTCOMES.has(entry.status));
  if (invalid && entries.some((entry) => PASSING_OUTCOMES.has(entry.status))) {
    return `condition 4: a CI receipt of run ${runId} reports ${String(invalid.status)} for ${gate}`;
  }
  return `condition 4: a CI receipt of run ${runId} has no outcome for ${gate}`;
}

function integrityFailed(integrity: unknown): boolean {
  if (integrity === undefined || integrity === "pass") return false;
  return asObject(integrity)?.status !== "pass";
}

function validVerdict(receipt: CiReceipt, hasDeferred: boolean): boolean {
  if (receipt.verdict === "pass") return !hasDeferred;
  if (receipt.verdict === "deferred") return hasDeferred;
  if (receipt.verdict === "partial-feedback") return receipt.feedback === "scoped" && !hasDeferred;
  return false;
}

/** Condition 4: the receipt passed integrity/verdict and every gate in its declared scope has a valid passing outcome. */
function outcomeReasons(receipt: CiReceipt, run: Run): string[] {
  const reasons: string[] = [];
  // A malformed entry is no outcome; dropping it leaves the gate without one unless another names it.
  const results = Array.isArray(receipt.results)
    ? receipt.results.map(asObject).filter((entry): entry is ResultEntry => entry !== undefined)
    : [];
  if (
    !validVerdict(
      receipt,
      results.some((entry) => entry.status === "deferred"),
    )
  ) {
    reasons.push(`condition 4: a CI receipt of run ${run.id} reports verdict ${String(receipt.verdict)}, not pass`);
  }
  if (integrityFailed(receipt.inputIntegrity)) {
    reasons.push(`condition 4: a CI receipt of run ${run.id} reports failed inputIntegrity`);
  }
  if (typeof receipt.evaluatedSha !== "string" || receipt.evaluatedSha !== receipt.testedMergeSha) {
    reasons.push(
      `condition 4: a CI receipt of run ${run.id} evaluated ${String(receipt.evaluatedSha)}, not tested merge ${String(receipt.testedMergeSha)}`,
    );
  }
  if (!Array.isArray(receipt.scope) || receipt.scope.length === 0) {
    reasons.push(`condition 4: a CI receipt of run ${run.id} declares no gate scope`);
    return reasons;
  }
  if (!receipt.scope.every((gate): gate is string => typeof gate === "string" && gate.length > 0)) {
    reasons.push(`condition 4: a CI receipt of run ${run.id} declares an invalid gate in scope`);
    return reasons;
  }
  const declared: ReadonlySet<unknown> = new Set(receipt.scope);
  for (const entry of results) {
    if (declared.has(entry.gate)) continue;
    if (entry.status === "pass" || (entry.status === "n/a" && hasReason(entry))) continue;
    reasons.push(
      entry.status === "n/a"
        ? `condition 4: a CI receipt of run ${run.id} reports n/a for ${String(entry.gate)} without a reason`
        : `condition 4: a CI receipt of run ${run.id} reports ${String(entry.status)} for ${String(entry.gate)}`,
    );
  }
  for (const gate of receipt.scope) {
    const issue = gateOutcomeReason(results, gate, run.id);
    if (issue) reasons.push(issue);
  }
  return reasons;
}

/** Parent commit SHAs of the tested merge, read from GitHub's lightweight Git Data API. */
async function testedMergeParents(context: ForgeContext, sha: string): Promise<string[]> {
  const commit = asObject(
    await gh<unknown>(context, ["api", `repos/${context.repo}/git/commits/${sha}`], "the tested merge"),
  );
  if (!Array.isArray(commit?.parents)) throw new ToolFailure("cannot parse the tested merge");
  const parents: string[] = [];
  for (const entry of commit.parents) {
    const parentSha = asObject(entry)?.sha;
    if (typeof parentSha !== "string" || !SHA_PATTERN.test(parentSha)) {
      throw new ToolFailure("cannot parse the tested merge");
    }
    parents.push(parentSha);
  }
  return parents;
}

/** Conditions 4 and 6: the receipt's tested merge joins its base and this head, and that base is current. */
async function mergeReasons(context: Context, receipt: CiReceipt, pull: Pull, base: Base): Promise<string[]> {
  const head = pull.head.sha;
  if (typeof receipt.testedMergeSha !== "string" || !SHA_PATTERN.test(receipt.testedMergeSha)) {
    return [`condition 4: a CI receipt names invalid tested merge ${String(receipt.testedMergeSha)}`];
  }
  const parents = await testedMergeParents(context, receipt.testedMergeSha);
  const reasons: string[] = [];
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
  return reasons;
}

type CarriedUpload = { artifact: string; uploaded: RunArtifact; receipts: CiReceipt[] };

/**
 * Maximum 1:1 matching of required jobs to distinct uploaded receipt artifacts
 * active during each job: one artifact uploaded during overlapping matrix jobs
 * can satisfy at most one job, preferring artifacts whose receipt names that job.
 */
function matchJobsToUploads(
  judged: JudgedJob[],
  uploads: CarriedUpload[],
): { unmatched: Job[]; pairs: { judged: JudgedJob; upload: CarriedUpload }[] } {
  const matched = new Map<number, number>();
  const matchedJobs = new Set<number>();
  const assign = (jobIndex: number, visited: Set<number>, preferredOnly: boolean): boolean => {
    const job = judged[jobIndex].job;
    const candidates = [...uploads.entries()].filter(
      ([uploadIndex, upload]) =>
        !visited.has(uploadIndex) &&
        ranDuring(job, upload.uploaded) &&
        (!preferredOnly || upload.receipts.some((r) => asObject(r.executionIdentity)?.job === job.name)),
    );
    for (const [uploadIndex] of candidates) {
      if (matched.has(uploadIndex)) continue;
      matched.set(uploadIndex, jobIndex);
      return true;
    }
    for (const [uploadIndex] of candidates) {
      if (assign(matched.get(uploadIndex) as number, new Set([...visited, uploadIndex]), preferredOnly)) {
        matched.set(uploadIndex, jobIndex);
        return true;
      }
    }
    return false;
  };
  for (const [jobIndex] of judged.entries()) {
    if (assign(jobIndex, new Set(), true)) matchedJobs.add(jobIndex);
  }
  const unmatched: Job[] = [];
  for (const [jobIndex, entry] of judged.entries()) {
    if (matchedJobs.has(jobIndex)) continue;
    if (!assign(jobIndex, new Set(), false)) unmatched.push(entry.job);
  }
  const pairs: { judged: JudgedJob; upload: CarriedUpload }[] = [];
  for (const [uploadIndex, jobIndex] of matched.entries()) {
    pairs.push({ judged: judged[jobIndex], upload: uploads[uploadIndex] });
  }
  return { unmatched, pairs };
}

/**
 * Condition 4: each required job uploaded a distinct CI receipt while it ran.
 * A re-run keeps every attempt's uploads, and `gh run download` fetches the
 * newest of each name, so an upload no judged job was running for is another
 * attempt's and no evidence.
 */
async function evidenceReasons(
  context: Context,
  workflow: string,
  run: Run,
  judged: JudgedJob[],
  integration: Integration,
) {
  const artifacts = await runArtifacts(context, run.id);
  // GitHub lists the newest upload of a name first, the one gh downloads.
  const newestByName = new Map<string, RunArtifact>();
  for (const artifact of artifacts) {
    if (!newestByName.has(artifact.name)) newestByName.set(artifact.name, artifact);
  }
  const candidateByName = new Map<string, RunArtifact>();
  for (const artifact of newestByName.values()) {
    if (judged.some(({ job }) => ranDuring(job, artifact))) candidateByName.set(artifact.name, artifact);
  }
  const carried = (await carriedReceipts(context, run.id, [...candidateByName.keys()])).flatMap(
    ({ artifact, receipt }) => {
      const uploaded = candidateByName.get(artifact);
      return uploaded ? [{ artifact, uploaded, receipt }] : [];
    },
  );
  const uploadsByName = new Map<string, CarriedUpload>();
  for (const { artifact, uploaded, receipt } of carried) {
    const existing = uploadsByName.get(artifact);
    if (existing) existing.receipts.push(receipt);
    else uploadsByName.set(artifact, { artifact, uploaded, receipts: [receipt] });
  }
  const { unmatched, pairs } = matchJobsToUploads(judged, [...uploadsByName.values()]);
  for (const { judged: entry, upload } of pairs) {
    for (const receipt of upload.receipts) {
      context.evidence.paired.push({
        workflow,
        check: entry.check,
        run,
        job: entry.job,
        artifact: upload.artifact,
        receipt,
      });
    }
  }
  const reasons = unmatched.map((job) => `condition 4: required job ${job.name} uploaded no CI receipt while it ran`);
  const checkedMerges = new Set<string>();
  for (const { receipt } of carried) {
    reasons.push(...bindingReasons(receipt, run, integration.pull), ...outcomeReasons(receipt, run));
    const key = `${String(receipt.testedMergeSha)}\0${String(receipt.baseSha)}`;
    if (!checkedMerges.has(key)) {
      checkedMerges.add(key);
      reasons.push(...(await mergeReasons(context, receipt, integration.pull, integration.base)));
    }
  }
  return [...new Set(reasons)];
}

/** The required workflow's latest run for this head and branch, judged whole. */
async function workflowReasons(context: Context, workflow: string, checks: RequiredCheck[], integration: Integration) {
  const { pull, runs } = integration;
  const run = runs
    .filter((entry) => entry.path === workflow && entry.head_branch === pull.head.ref)
    .sort((left, right) => right.run_number - left.run_number)[0];
  if (!run) return [`condition 4: no ${workflow} run tested the head ${pull.head.sha} on ${pull.head.ref}`];
  const { reasons, judged } = await jobReasons(context, run, checks);
  if (judged.length === 0) return reasons;
  return [...reasons, ...(await evidenceReasons(context, workflow, run, judged, integration))];
}

/**
 * Whether the base's rules make GitHub refuse a merge whose checks are not up to
 * date with it. Rulesets GitHub hides or lacks mean best effort.
 */
async function strictBase(context: Context, branch: string): Promise<boolean> {
  const rules = await ghOrAbsent<
    { type: string; parameters?: { strict_required_status_checks_policy?: boolean } | null }[][]
  >(
    context,
    ["api", "--paginate", "--slurp", `repos/${context.repo}/rules/branches/${branch}`],
    `the ${branch} branch's rules`,
  );
  return (rules ?? [])
    .flat()
    .some(
      (rule) =>
        rule.type === "required_status_checks" && rule.parameters?.strict_required_status_checks_policy === true,
    );
}

/** What the printed command guards: the head always, the base only where GitHub enforces freshness. */
function pinLine(branch: string, strict: boolean): string {
  if (strict) {
    return `merge-ready: the command pins the head only; ${branch} requires up-to-date checks, so GitHub refuses the merge once ${branch} moves\n`;
  }
  return `merge-ready: the command pins the head only; ${branch} does not require up-to-date checks, so its freshness holds only as of this check, and audit reviews the merge afterwards\n`;
}

async function check(config: SupermanConfig, context: Context, number: string): Promise<Admission> {
  const repo = config.forge.repo;
  const pull = await gh<Pull>(context, ["api", `repos/${repo}/pulls/${number}`], "the PR");
  const reviews = await reviewsOf(context, number);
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
    ...baseReasons(config, pull, number),
    ...approvalReasons(reviews, config.identity.approvers, pull.head.sha, pull.user?.login),
  ];
  const checks = config.forge.requiredChecks as RequiredCheck[];
  const base = { branch: config.forge.baseBranch, sha: branch.commit.sha };
  const kinds = prKinds(config, pull.head.ref);
  const prKind = kinds.length === 1 ? kinds[0] : undefined;
  let ticketKind: "behavior" | "refactor" | "knowledge" | undefined;
  let changedFiles: string[] = [];
  if (prKind) {
    const pathPolicy = await evaluateForgePathPolicy({
      config,
      context,
      prNumber: number,
      branch: pull.head.ref,
      prKind,
      baseSha: base.sha,
      headSha: pull.head.sha,
      expectedChangedFiles: pull.changed_files,
    });
    reasons.push(...pathPolicy.reasons);
    ticketKind = pathPolicy.ticketKind;
    changedFiles = pathPolicy.changedFiles;
  }
  for (const workflow of new Set(checks.map((entry) => entry.workflow))) {
    const required = checks.filter((entry) => entry.workflow === workflow);
    reasons.push(...(await workflowReasons(context, workflow, required, { pull, runs, base })));
  }
  const bundle = await loadProtectedPolicyBundle(context, base.sha);
  const execCheck = evaluateExecutionIdentities({
    bundle,
    prKind,
    ticketKind,
    paired: context.evidence.paired,
  });
  reasons.push(...execCheck.reasons);
  reasons.push(
    ...evaluateRuntimeIdentities({
      bundle,
      paired: context.evidence.paired,
      legPlatforms: execCheck.legPlatforms,
    }),
  );
  const mutationAudit = evaluateMutationAudit({
    bundle,
    approvers: config.identity.approvers,
    nowMs: context.clock.started,
    changedFiles,
  });
  reasons.push(...mutationAudit.reasons);
  const approval = latestApproverReview(reviews, config.identity.approvers);
  return { pull, approval, base, reasons, strict: await strictBase(context, config.forge.baseBranch), mutationAudit };
}

/** The merge-ready receipt (spec §5.5): one result per judged condition, the evidence and the listed scope. */
async function writeMergeReadyReceipt(config: SupermanConfig, context: Context, number: string, admission: Admission) {
  const gitPath = await exec(
    ["git", "rev-parse", "--git-path", "superman/receipts"],
    { cwd: context.cwd, env: context.env, timeoutMs: TOOL_TIMEOUT_MS },
    context.host,
  );
  if (gitPath.error || gitPath.status !== 0) throw new ToolFailure("cannot resolve the receipt location");
  const { pull, approval, base, reasons, strict, mutationAudit } = admission;
  const { started, now } = context.clock;
  const evidence = context.evidence;
  const path = resolve(
    receiptDirectory(context.cwd, gitPath.stdout.trim()),
    `merge-ready-${pull.head.sha}-${started}.json`,
  );
  const approved = approval?.state === "APPROVED" ? approval : undefined;
  const kinds = prKinds(config, pull.head.ref);
  const mutationResult =
    mutationAudit.status === "n/a"
      ? { gate: "§5.4 mutation audit", status: "n/a" as const, reason: mutationAudit.reason }
      : mutationAudit.status === "fail"
        ? { gate: "§5.4 mutation audit", status: "fail" as const, reason: mutationAudit.reasons.join("; ") }
        : { gate: "§5.4 mutation audit", status: "pass" as const };
  writeReceipt(path, {
    kind: "merge-ready",
    repo: context.repo,
    branch: pull.head.ref,
    ...(kinds.length === 1 ? { prKind: kinds[0] } : {}),
    headSha: pull.head.sha,
    ...(SHA_PATTERN.test(evidence.testedBase ?? "") ? { baseSha: evidence.testedBase } : {}),
    ...(SHA_PATTERN.test(evidence.testedMerge ?? "") ? { testedMergeSha: evidence.testedMerge } : {}),
    results: [
      ...CONDITIONS.map(([gate, prefix]) => {
        const failed = reasons.filter((reason) => reason.startsWith(prefix));
        return failed.length
          ? { gate, status: "fail" as const, reason: failed.join("; ") }
          : { gate, status: "pass" as const };
      }),
      mutationResult,
    ],
    mergeReady: {
      pr: Number(number),
      author: pullAuthor(pull),
      ...(approved ? { approver: approved.user.login, reviewId: approved.id, reviewCommitId: approved.commit_id } : {}),
      currentBaseSha: base.sha,
      baseFreshness: strict ? "strict" : "best-effort",
      checks: evidence.checks,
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
    evidence: { checks: [], paired: [] },
    clock: { started: now(), now },
  };
  try {
    const admission = await check(loaded.config, context, options.pr);
    const receipt = await writeMergeReadyReceipt(loaded.config, context, options.pr, admission);
    if (admission.reasons.length) {
      const stderr = admission.reasons.map((reason) => `merge-ready: ${reason}\n`).join("");
      return { code: 1, stdout: SCOPE, stderr, receipt };
    }
    const command = `gh pr merge ${options.pr} --repo ${context.repo} --squash --match-head-commit ${admission.pull.head.sha}`;
    const pin = pinLine(loaded.config.forge.baseBranch, admission.strict);
    return { code: 0, stdout: `${SCOPE}${pin}${command}\n`, stderr: "", receipt };
  } catch (error) {
    if (error instanceof ToolFailure) return { code: 2, stdout: "", stderr: `merge-ready: ${error.message}\n` };
    throw error;
  }
}
