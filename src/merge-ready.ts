import { resolve } from "node:path";
import { loadConfigOrFail, type SupermanConfig } from "./config.ts";
import { canonicalJson } from "./core/canonicalJson.ts";
import { sha256Hex } from "./core/hash.ts";
import { asObject } from "./core/json.ts";
import { type ExecHost, exec } from "./exec.ts";
import {
  type Carried,
  carriedReceipts,
  commentsOf,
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
import { parseStrictJsonObject } from "./gates/effectiveConfig.ts";
import type { TicketKind } from "./gates/traceability.ts";
import { branchTemplate } from "./glob.ts";
import { createIdentity } from "./identity.ts";
import { type AgentChoicesOutcome, evaluateAgentChoices } from "./mergeReady/agentChoices.ts";
import { decideCoverageRetirement } from "./mergeReady/coverageRetirement.ts";
import { evaluateExecutionIdentities } from "./mergeReady/executionIdentities.ts";
import { loadShardTreeEvidence } from "./mergeReady/forgeTree.ts";
import { evaluateMutationAudit, type MutationAuditOutcome } from "./mergeReady/mutationAudit.ts";
import { evaluateForgePathPolicy } from "./mergeReady/pathPolicy.ts";
import { loadProtectedPolicyBundle } from "./mergeReady/policyLoader.ts";
import { validateShardMergeMetadata } from "./mergeReady/qualityAccounting.ts";
import { evaluateRuntimeIdentities } from "./mergeReady/runtimeIdentity.ts";
import {
  claimsSlowJob,
  type ForgeJob,
  type ForgeRunSummary,
  type PairedJobReceipt,
  type RequiredCheckSpec,
  type ShardJobEvidence,
  type ShardTreeEvidence,
  type ShardWorkflowEvidence,
  SLOW_JOB,
} from "./mergeReady/types.ts";
import { parseReviewVersionBumpDeclaration } from "./prBody.ts";
import { receiptDirectory, type VersionBumpReceiptRecord, writeReceipt } from "./receipt.ts";
import { buildVersionBumpReceiptRecord, type ReleaseVersionTransitionResult } from "./versionBump.ts";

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
type Evidence = { checks: CheckIdentity[]; paired: PairedJobReceipt[]; testedBase?: string; testedMerge?: string };
type Context = ForgeContext & { evidence: Evidence; clock: { started: number; now: () => number } };
type Pull = {
  state?: string;
  body?: string | null;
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
type Job = ForgeJob;
type JudgedJob = { check: RequiredCheck; job: Job };
type CiReceipt = Carried["receipt"];
type ResultEntry = { gate?: unknown; status?: unknown; reason?: unknown };
type Base = { branch: string; sha: string };
type Integration = { pull: Pull; runs: Run[]; base: Base };
type Admission = {
  pull: Pull;
  approval?: Review;
  base: Base;
  reasons: string[];
  strict: boolean;
  mutationAudit: MutationAuditOutcome;
  agentChoices?: AgentChoicesOutcome;
  versionBump?: VersionBumpReceiptRecord;
};
type PrKind = "spec" | "ticket" | "chore";

const PASSING_OUTCOMES: ReadonlySet<unknown> = new Set(["pass", "n/a", "unarmed", "deferred"]);
const REASON_REQUIRED: ReadonlySet<unknown> = new Set(["n/a", "unarmed", "deferred"]);
const CHORE = /^chore\/(?:skills|wiki)-[A-Za-z0-9._-]+$/u;
const SHARD_JOB_PREFIX = "g6-slow-shard";
const SHARD_ARTIFACT_PREFIX = "g6-slow-shard-";
const BASE_CONDITIONS: [string, string][] = [
  ["§9.2 condition 1", "condition 1:"],
  ["§9.2 condition 3", "condition 3:"],
  ["§9.2 condition 4", "condition 4:"],
  ["§9.2 condition 5", "condition 5:"],
  ["§9.2 condition 6", "condition 6:"],
];
const IDENTITY_CONDITIONS: [string, string][] = [
  ["§5.5/§8 execution identities", "execution identity:"],
  ["§5.10 runtime identities", "runtime identity:"],
];

function pullAuthor(pull: Pull): string {
  return pull.user?.login ?? "an unknown account";
}

function authorReasons(config: SupermanConfig, context: Context, pull: Pull): string[] {
  const identity = createIdentity(config, { cwd: context.cwd, env: context.env });
  const author = identity.expectedAuthor();
  const actual = pullAuthor(pull);
  const reasons: string[] = [];
  if (actual !== author) reasons.push(`condition 1: the PR author is ${actual}, not ${author}`);
  else if (config.identity.approvers.includes(author))
    reasons.push(`condition 1: the PR author ${author} is an approver`);
  const headRepo = identity.pushRemote().repo;
  const headName = pull.head.repo?.full_name ?? "a deleted repository";
  if (headName.toLowerCase() !== headRepo.toLowerCase()) {
    reasons.push(`condition 1: the head repository is ${headName}, not ${headRepo}`);
  }
  return reasons;
}

function templates(config: SupermanConfig): { spec: string; ticket: string } {
  return { spec: config.branches?.spec ?? "spec/{slug}", ticket: config.branches?.ticket ?? "ticket/{slug}-{nn}" };
}

function prKinds(config: SupermanConfig, ref: string): PrKind[] {
  const { spec, ticket } = templates(config);
  const patterns: [PrKind, RegExp][] = [
    ["spec", branchTemplate(spec)],
    ["ticket", branchTemplate(ticket)],
    ["chore", CHORE],
  ];
  return patterns.filter(([, pattern]) => pattern.test(ref)).map(([kind]) => kind);
}

function kindReasons(config: SupermanConfig, pull: Pull): string[] {
  const [kind, ...more] = prKinds(config, pull.head.ref);
  if (more.length) {
    return [`condition 5: branch ${pull.head.ref} names more than one PR kind (${[kind, ...more].join(", ")})`];
  }
  if (kind !== undefined) return [];
  const { spec, ticket } = templates(config);
  return [`condition 5: branch ${pull.head.ref} names no PR kind (${spec}, ${ticket}, chore/skills-* or chore/wiki-*)`];
}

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

async function agentChoicesOutcome(
  config: SupermanConfig,
  context: Context,
  { number, pull, reviews }: { number: string; pull: Pull; reviews: Review[] },
): Promise<AgentChoicesOutcome | undefined> {
  const { approvers, reviewer } = config.identity;
  if (reviewer === undefined) return undefined;
  return evaluateAgentChoices({
    reviewer,
    approvers,
    agent: createIdentity(config, { cwd: context.cwd, env: context.env }).expectedAuthor(),
    head: pull.head.sha,
    description: pull.body,
    reviews,
    comments: await commentsOf(context, number),
  });
}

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
  return { reasons, judged, jobs };
}

function ranDuring(job: Job, upload: RunArtifact): boolean {
  const at = Date.parse(upload.created_at);
  return at >= Date.parse(job.started_at) && at <= Date.parse(job.completed_at ?? "");
}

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

function outcomeReasons(receipt: CiReceipt, run: Run): string[] {
  const reasons: string[] = [];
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

function matchJobsToUploads(
  judged: JudgedJob[],
  uploads: CarriedUpload[],
): { unmatched: Job[]; pairs: { judged: JudgedJob; upload: CarriedUpload }[]; slowMispaired: Job[] } {
  const matched = new Map<number, number>();
  const matchedJobs = new Set<number>();
  const isSlowReceiptUpload = (upload: CarriedUpload): boolean =>
    upload.receipts.some((receipt) => asObject(receipt.executionIdentity)?.job === SLOW_JOB);
  const artifactMatchesJob = (job: Job, upload: CarriedUpload): boolean =>
    job.name !== SLOW_JOB || isSlowReceiptUpload(upload);
  const assign = (jobIndex: number, visited: Set<number>, preferredOnly: boolean): boolean => {
    const job = judged[jobIndex].job;
    const candidates = [...uploads.entries()].filter(
      ([uploadIndex, upload]) =>
        !visited.has(uploadIndex) &&
        artifactMatchesJob(job, upload) &&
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
  const slowMispaired: Job[] = [];
  for (const [jobIndex, entry] of judged.entries()) {
    if (matchedJobs.has(jobIndex)) continue;
    if (!assign(jobIndex, new Set(), false)) {
      unmatched.push(entry.job);
      if (
        entry.job.name === SLOW_JOB &&
        uploads.some((upload) => !isSlowReceiptUpload(upload) && ranDuring(entry.job, upload.uploaded))
      ) {
        slowMispaired.push(entry.job);
      }
    }
  }
  const pairs: { judged: JudgedJob; upload: CarriedUpload }[] = [];
  for (const [uploadIndex, jobIndex] of matched.entries()) {
    pairs.push({ judged: judged[jobIndex], upload: uploads[uploadIndex] });
  }
  return { unmatched, pairs, slowMispaired };
}

async function evidenceReasons(
  context: Context,
  workflow: string,
  run: Run,
  judged: JudgedJob[],
  integration: Integration,
) {
  const artifacts = (await runArtifacts(context, run.id)).filter(
    (artifact) => artifact.name !== SHARD_JOB_PREFIX && !artifact.name.startsWith(SHARD_ARTIFACT_PREFIX),
  );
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
  const { unmatched, pairs, slowMispaired } = matchJobsToUploads(judged, [...uploadsByName.values()]);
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
  const reasons = [
    ...unmatched.map((job) => `condition 4: required job ${job.name} uploaded no CI receipt while it ran`),
    ...slowMispaired.map(
      (job) => `condition 4: required job ${job.name} must pair with its merged ${SLOW_JOB} receipt artifact`,
    ),
  ];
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

async function workflowReasons(context: Context, workflow: string, checks: RequiredCheck[], integration: Integration) {
  const { pull, runs } = integration;
  const run = runs
    .filter((entry) => entry.path === workflow && entry.head_branch === pull.head.ref)
    .sort((left, right) => right.run_number - left.run_number)[0];
  if (!run) {
    return {
      reasons: [`condition 4: no ${workflow} run tested the head ${pull.head.sha} on ${pull.head.ref}`],
      run: undefined,
      jobs: [] as Job[],
    };
  }
  const { reasons, judged, jobs } = await jobReasons(context, run, checks);
  if (judged.length === 0) return { reasons, run, jobs };
  return { reasons: [...reasons, ...(await evidenceReasons(context, workflow, run, judged, integration))], run, jobs };
}

async function readShardCheckRunApp(context: Context, job: Job): Promise<string | undefined> {
  const result = await exec(
    ["gh", "api", `repos/${context.repo}/check-runs/${job.id}`],
    { cwd: context.cwd, env: context.env, timeoutMs: TOOL_TIMEOUT_MS },
    context.host,
  );
  if (result.error || result.status !== 0) return undefined;
  const parsed = parseStrictJsonObject(result.stdout);
  if (!parsed) return undefined;
  const app = asObject(parsed.app);
  return typeof app?.slug === "string" ? app.slug : undefined;
}

async function buildShardEvidence(
  context: Context,
  workflow: string,
  run: Run,
  jobs: readonly Job[],
): Promise<ShardWorkflowEvidence> {
  const slowJobs = jobs.filter((job) => job.name === SLOW_JOB);
  const slowJob = slowJobs[0];
  const slowAttempt = slowJob?.run_attempt ?? run.run_attempt;
  const shardJobs: ShardJobEvidence[] = [];
  for (const job of jobs) {
    if (!job.name.startsWith(SHARD_JOB_PREFIX)) continue;
    let checkRunApp: string | undefined;
    if (job.conclusion !== "skipped" && (job.run_attempt ?? run.run_attempt) === slowAttempt) {
      checkRunApp = await readShardCheckRunApp(context, job);
    }
    shardJobs.push({ job, checkRunApp });
  }
  return { workflow, repository: context.repo, run, slowJobs, shardJobs };
}

async function loadShardTreeForReceipt(
  context: Context,
  bundle: Awaited<ReturnType<typeof loadProtectedPolicyBundle>>,
  paired: readonly PairedJobReceipt[],
  prKind: "spec" | "ticket" | "chore" | undefined,
): Promise<ShardTreeEvidence> {
  const slowClaims = paired.filter(claimsSlowJob);
  if (slowClaims.length > 1) {
    return { status: "invalid", reasons: [`duplicate ${SLOW_JOB} receipt claims are refused`] };
  }
  const slowItem = slowClaims.find((item) => item.job.name === SLOW_JOB);
  if (!slowItem) return { status: "absent" };
  const quality = asObject(slowItem.receipt.quality);
  if (!quality || !Object.hasOwn(quality, "shardMerge")) {
    return { status: "absent" };
  }
  if (quality.ratchetOk !== true || quality.criticalSurvivors !== 0) return { status: "absent" };
  const results = Array.isArray(slowItem.receipt.results) ? slowItem.receipt.results.map(asObject) : [];
  const g6 = results.find((entry) => entry?.gate === "G6");
  if (g6?.status !== "pass") return { status: "absent" };
  const parsed = validateShardMergeMetadata(quality.shardMerge);
  if (!parsed.ok) return { status: "absent" };
  const metadata = parsed.metadata;
  const slowAttempt = slowItem.job.run_attempt ?? slowItem.run.run_attempt;
  if (
    metadata.headSha !== slowItem.receipt.headSha ||
    metadata.baseSha !== slowItem.receipt.baseSha ||
    metadata.testedMergeSha !== slowItem.receipt.testedMergeSha ||
    metadata.evaluatedSha !== slowItem.receipt.evaluatedSha ||
    metadata.runId !== slowItem.run.id ||
    metadata.attempt !== slowAttempt ||
    metadata.repository !== context.repo ||
    metadata.workflow !== slowItem.check.workflow ||
    (prKind !== undefined && metadata.prKind !== prKind)
  ) {
    return { status: "absent" };
  }
  for (const shard of metadata.shards) {
    if (
      shard.headSha !== slowItem.receipt.headSha ||
      shard.baseSha !== slowItem.receipt.baseSha ||
      shard.testedMergeSha !== slowItem.receipt.testedMergeSha ||
      shard.evaluatedSha !== slowItem.receipt.evaluatedSha ||
      shard.runId !== slowItem.run.id ||
      shard.attempt !== slowAttempt
    ) {
      return { status: "absent" };
    }
  }
  const bootstrap = (bundle.bootstrap as unknown as { data?: Record<string, unknown> }).data;
  return loadShardTreeEvidence(context, metadata.evaluatedSha, bootstrap);
}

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

function scopeLine(condition8: boolean, agentChoices: AgentChoicesOutcome | undefined): string {
  const conditions = condition8 ? (agentChoices ? "1–6, 8 and 9" : "1–6 and 8") : agentChoices ? "1–6 and 9" : "1–6";
  return `merge-ready: checked §9.2 conditions ${conditions}, execution identities, runtime identities, quality accounting, and mutation-audit consequences; audit checks condition 7 after the merge\n`;
}

function mergerLine(agentChoices: AgentChoicesOutcome | undefined): string {
  if (agentChoices?.status !== "n/a") return "";
  const { reason, otherApprovers } = agentChoices;
  return `merge-ready: condition 9 is n/a: ${reason}; only ${otherApprovers.join(" or ")} may merge\n`;
}

function outcomeResult(gate: string, outcome: MutationAuditOutcome | AgentChoicesOutcome) {
  if (outcome.status === "pass") return { gate, status: outcome.status };
  const reason = outcome.status === "n/a" ? outcome.reason : outcome.reasons.join("; ");
  return { gate, status: outcome.status, reason };
}

function pinLine(branch: string, strict: boolean): string {
  if (strict) {
    return `merge-ready: the command pins the head only; ${branch} requires up-to-date checks, so GitHub refuses the merge once ${branch} moves\n`;
  }
  return `merge-ready: the command pins the head only; ${branch} does not require up-to-date checks, so its freshness holds only as of this check, and audit reviews the merge afterwards\n`;
}

function shortDigest(digest: string): string {
  return digest.slice(0, 12);
}

function verifyPairedCiVersionBump(
  item: PairedJobReceipt,
  versionTransition: Extract<ReleaseVersionTransitionResult, { applicable: true }>,
  reasons: string[],
): void {
  const vb = asObject(item.receipt.versionBump);
  if (
    !vb ||
    typeof vb.bumpClass !== "string" ||
    typeof vb.rationale !== "string" ||
    typeof vb.declarationDigest !== "string"
  ) {
    reasons.push(
      `condition 8: CI receipt for job ${item.job.name} (run ${item.run.id}) is missing versionBump declaration binding`,
    );
    return;
  }
  const expectedCiDigest = sha256Hex(canonicalJson({ bumpClass: vb.bumpClass, rationale: vb.rationale }));
  if (vb.declarationDigest !== expectedCiDigest) {
    reasons.push(
      `condition 8: CI receipt for job ${item.job.name} (run ${item.run.id}) carries an inconsistent versionBump declarationDigest`,
    );
    return;
  }
  if (versionTransition.declarationDigest === undefined) {
    reasons.push(
      `condition 8: current PR body has no valid Version-Bump declaration matching CI-evaluated declaration in job ${item.job.name} (${vb.bumpClass}, digest ${shortDigest(vb.declarationDigest)})`,
    );
  } else if (vb.declarationDigest !== versionTransition.declarationDigest) {
    reasons.push(
      `condition 8: current PR body Version-Bump declaration (${versionTransition.bumpClass}, digest ${shortDigest(versionTransition.declarationDigest)}) differs from CI-evaluated declaration in job ${item.job.name} (${vb.bumpClass}, digest ${shortDigest(vb.declarationDigest)})`,
    );
  }
  if (vb.matches !== true || vb.derivedSynced !== true) {
    reasons.push(
      `condition 8: CI receipt for job ${item.job.name} (run ${item.run.id}) did not record a passing synced Version-Bump comparison`,
    );
  }
  if (
    typeof vb.baseVersion !== "string" ||
    typeof vb.headVersion !== "string" ||
    typeof vb.expectedHeadVersion !== "string"
  ) {
    reasons.push(
      `condition 8: CI receipt for job ${item.job.name} (run ${item.run.id}) is missing base/head version comparison fields`,
    );
    return;
  }
  if (versionTransition.baseVersion !== undefined && vb.baseVersion !== versionTransition.baseVersion) {
    reasons.push(
      `condition 8: CI receipt for job ${item.job.name} evaluated base version "${vb.baseVersion}", but current base version is "${versionTransition.baseVersion}"`,
    );
  }
  if (versionTransition.headVersion !== undefined && vb.headVersion !== versionTransition.headVersion) {
    reasons.push(
      `condition 8: CI receipt for job ${item.job.name} evaluated head version "${vb.headVersion}", but current head version is "${versionTransition.headVersion}"`,
    );
  }
  if (
    versionTransition.expectedHeadVersion !== undefined &&
    vb.expectedHeadVersion !== versionTransition.expectedHeadVersion
  ) {
    reasons.push(
      `condition 8: CI receipt for job ${item.job.name} recorded expected head version "${vb.expectedHeadVersion}", not "${versionTransition.expectedHeadVersion}"`,
    );
  }
}

function verifyApprovalVersionBump(
  approval: Review | undefined,
  versionTransition: Extract<ReleaseVersionTransitionResult, { applicable: true }>,
  reasons: string[],
): void {
  if (approval?.state !== "APPROVED" || typeof approval.body !== "string") return;
  const reviewDecl = parseReviewVersionBumpDeclaration(approval.body);
  if (reviewDecl === undefined) return;
  if (!reviewDecl.ok) {
    reasons.push(
      `condition 8: approved review #${approval.id} contains an invalid Version-Bump declaration (${reviewDecl.reason})`,
    );
    return;
  }
  if (versionTransition.declarationDigest === undefined) {
    reasons.push(
      `condition 8: current PR body has no valid Version-Bump declaration matching approved review #${approval.id} declaration (${reviewDecl.declaration.bumpClass}, digest ${shortDigest(reviewDecl.declaration.declarationDigest)})`,
    );
    return;
  }
  if (reviewDecl.declaration.declarationDigest !== versionTransition.declarationDigest) {
    reasons.push(
      `condition 8: current PR body Version-Bump declaration (${versionTransition.bumpClass}, digest ${shortDigest(versionTransition.declarationDigest)}) differs from approved review #${approval.id} declaration (${reviewDecl.declaration.bumpClass}, digest ${shortDigest(reviewDecl.declaration.declarationDigest)})`,
    );
  }
}

function evaluateMergeReadyVersionBump(params: {
  versionTransition: ReleaseVersionTransitionResult | undefined;
  paired: readonly PairedJobReceipt[];
  approval: Review | undefined;
}): { reasons: string[]; versionBump?: VersionBumpReceiptRecord } {
  const { versionTransition, paired, approval } = params;
  if (!versionTransition?.applicable) return { reasons: [] };

  const transitionReasons = versionTransition.issues.map((issue) => `condition 8: ${issue}`);
  const reviewReasons: string[] = [];

  const g8Paired = paired.filter(({ receipt }) => Array.isArray(receipt.scope) && receipt.scope.includes("G8"));
  if (g8Paired.length === 0) {
    reviewReasons.push(
      "condition 8: no G8-scoped CI receipt is available to verify the reviewed Version-Bump declaration",
    );
  }
  for (const item of g8Paired) verifyPairedCiVersionBump(item, versionTransition, reviewReasons);
  verifyApprovalVersionBump(approval, versionTransition, reviewReasons);

  const versionBump = buildVersionBumpReceiptRecord(versionTransition, {
    requireBooleanMatches: true,
    reviewedDeclarationMatches: reviewReasons.length === 0,
  });

  return { reasons: [...new Set([...transitionReasons, ...reviewReasons])], versionBump };
}

function hasCondition8(admission: Pick<Admission, "versionBump" | "reasons">): boolean {
  return admission.versionBump !== undefined || admission.reasons.some((reason) => reason.startsWith("condition 8:"));
}

async function check(config: SupermanConfig, context: Context, number: string): Promise<Admission> {
  const repo = config.forge.repo;
  const pull = await gh<Pull>(context, ["api", `repos/${repo}/pulls/${number}`], "the PR");
  const reviews = await reviewsOf(context, number);
  const agentChoices = await agentChoicesOutcome(config, context, { number, pull, reviews });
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
    ...(agentChoices?.status === "fail" ? agentChoices.reasons : []),
  ];
  const checks = config.forge.requiredChecks as RequiredCheck[];
  const base = { branch: config.forge.baseBranch, sha: branch.commit.sha };
  const kinds = prKinds(config, pull.head.ref);
  const prKind = kinds.length === 1 ? kinds[0] : undefined;
  let ticketKind: TicketKind | undefined;
  let changedFiles: string[] = [];
  let versionTransition: ReleaseVersionTransitionResult | undefined;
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
      prBody: pull.body,
    });
    reasons.push(...pathPolicy.reasons);
    ticketKind = pathPolicy.ticketKind;
    changedFiles = pathPolicy.changedFiles;
    versionTransition = pathPolicy.versionTransition;
  }
  const workflowResults = new Map<string, { run: Run; jobs: Job[] }>();
  for (const workflow of new Set(checks.map((entry) => entry.workflow))) {
    const required = checks.filter((entry) => entry.workflow === workflow);
    const result = await workflowReasons(context, workflow, required, { pull, runs, base });
    reasons.push(...result.reasons);
    if (result.run) workflowResults.set(workflow, { run: result.run, jobs: result.jobs });
  }
  const bundle = await loadProtectedPolicyBundle(context, base.sha);
  let shardEvidence: ShardWorkflowEvidence | undefined;
  const slowCheck = checks.find((entry) => entry.job === SLOW_JOB);
  const slowWorkflow = slowCheck ? workflowResults.get(slowCheck.workflow) : undefined;
  if (slowCheck && slowWorkflow) {
    shardEvidence = await buildShardEvidence(context, slowCheck.workflow, slowWorkflow.run, slowWorkflow.jobs);
  } else if (!slowCheck) {
    const fallback = [...workflowResults.entries()].find(([, result]) =>
      result.jobs.some((job) => job.name === SLOW_JOB || job.name.startsWith(SHARD_JOB_PREFIX)),
    );
    if (fallback) {
      shardEvidence = await buildShardEvidence(context, fallback[0], fallback[1].run, fallback[1].jobs);
    }
  }
  const shardTree = await loadShardTreeForReceipt(context, bundle, context.evidence.paired, prKind);
  const coverageRetirement = await decideCoverageRetirement({
    context,
    baseCoverage: bundle.coverage,
    baseSha: base.sha,
    headSha: pull.head.sha,
    prKind,
    paired: context.evidence.paired,
  });
  const execCheck = evaluateExecutionIdentities({
    bundle,
    coverageRetirement,
    prKind,
    ticketKind,
    paired: context.evidence.paired,
    commentsConfig: config.gates.comments,
    wikiConfig: config.gates.wiki,
    shard: shardEvidence,
    tree: shardTree,
  });
  reasons.push(...execCheck.reasons);
  reasons.push(
    ...evaluateRuntimeIdentities({
      bundle,
      paired: context.evidence.paired,
      legPlatforms: execCheck.legPlatforms,
      shards: execCheck.shardRuntime,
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
  const strict = await strictBase(context, config.forge.baseBranch);
  const vbCheck = evaluateMergeReadyVersionBump({
    versionTransition,
    paired: context.evidence.paired,
    approval,
  });
  reasons.push(...vbCheck.reasons);
  return {
    pull,
    approval,
    base,
    reasons,
    strict,
    mutationAudit,
    agentChoices,
    versionBump: vbCheck.versionBump,
  };
}

async function writeMergeReadyReceipt(config: SupermanConfig, context: Context, number: string, admission: Admission) {
  const gitPath = await exec(
    ["git", "rev-parse", "--git-path", "superman/receipts"],
    { cwd: context.cwd, env: context.env, timeoutMs: TOOL_TIMEOUT_MS },
    context.host,
  );
  if (gitPath.error || gitPath.status !== 0) throw new ToolFailure("cannot resolve the receipt location");
  const { pull, approval, base, reasons, strict, mutationAudit, agentChoices, versionBump } = admission;
  const { started, now } = context.clock;
  const evidence = context.evidence;
  const path = resolve(
    receiptDirectory(context.cwd, gitPath.stdout.trim()),
    `merge-ready-${pull.head.sha}-${started}.json`,
  );
  const approved = approval?.state === "APPROVED" ? approval : undefined;
  const kinds = prKinds(config, pull.head.ref);
  const conditions: [string, string][] = hasCondition8(admission)
    ? [...BASE_CONDITIONS, ["§9.2 condition 8", "condition 8:"], ...IDENTITY_CONDITIONS]
    : [...BASE_CONDITIONS, ...IDENTITY_CONDITIONS];
  writeReceipt(path, {
    kind: "merge-ready",
    repo: context.repo,
    branch: pull.head.ref,
    ...(kinds.length === 1 ? { prKind: kinds[0] } : {}),
    headSha: pull.head.sha,
    ...(SHA_PATTERN.test(evidence.testedBase ?? "") ? { baseSha: evidence.testedBase } : {}),
    ...(SHA_PATTERN.test(evidence.testedMerge ?? "") ? { testedMergeSha: evidence.testedMerge } : {}),
    results: [
      ...conditions.map(([gate, prefix]) => {
        const failed = reasons.filter((reason) => reason.startsWith(prefix));
        return failed.length
          ? { gate, status: "fail" as const, reason: failed.join("; ") }
          : { gate, status: "pass" as const };
      }),
      ...(agentChoices ? [outcomeResult("§9.2 condition 9", agentChoices)] : []),
      outcomeResult("§5.4 mutation audit", mutationAudit),
    ],
    mergeReady: {
      pr: Number(number),
      author: pullAuthor(pull),
      ...(approved ? { approver: approved.user.login, reviewId: approved.id, reviewCommitId: approved.commit_id } : {}),
      currentBaseSha: base.sha,
      baseFreshness: strict ? "strict" : "best-effort",
      checks: evidence.checks,
      ...(versionBump ? { versionBump } : {}),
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
    const scope = scopeLine(hasCondition8(admission), admission.agentChoices);
    if (admission.reasons.length) {
      const stderr = admission.reasons.map((reason) => `merge-ready: ${reason}\n`).join("");
      return { code: 1, stdout: scope, stderr, receipt };
    }
    const command = `gh pr merge ${options.pr} --repo ${context.repo} --squash --match-head-commit ${admission.pull.head.sha}`;
    const lines = `${mergerLine(admission.agentChoices)}${pinLine(loaded.config.forge.baseBranch, admission.strict)}`;
    return { code: 0, stdout: `${scope}${lines}${command}\n`, stderr: "", receipt };
  } catch (error) {
    if (error instanceof ToolFailure) return { code: 2, stdout: "", stderr: `merge-ready: ${error.message}\n` };
    throw error;
  }
}
