// `superman audit [--since <date>]` (spec §5.2; §9.2 condition 7). It reads the
// merges into the base branch since a date from the forge and reports every one
// that bypassed the approval rules. It is read-only.
import { evaluateAuditSafetyState } from "./audit/incidents.ts";
import type { AuditSafetyEvaluationInput, AuditSafetyEvaluationResult } from "./audit/types.ts";
import { loadConfigOrFail, type SupermanConfig } from "./config.ts";
import type { ExecHost } from "./exec.ts";
import {
  carriedReceipts,
  type ForgeContext,
  gh,
  latestApproverReview,
  listSince,
  pages,
  reviewsOf,
  runArtifacts,
  SHA_PATTERN,
  ToolFailure,
} from "./forge.ts";
import { asObject } from "./json.ts";

export type AuditOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  since: string;
  safetyAudit?: AuditSafetyEvaluationInput;
};

/** Per-PR incident input supplied to ticket 23's attribution ledger (spec §5.7). */
export type AuditIncidentInput = {
  pr: number;
  branch: string;
  headSha: string;
  baseSha?: string;
  testedMergeSha?: string;
  squashSha: string;
  mergedAt: string;
  mergedBy: string;
  approver?: string;
  approvedAt?: string;
  runId?: number;
  runAttempt?: number;
  violations: string[];
};

export type AuditResult = {
  code: 0 | 1 | 2;
  stdout: string;
  stderr: string;
  incidentInputs?: AuditIncidentInput[];
  safetyReport?: AuditSafetyEvaluationResult;
};

type PullSummary = {
  number: number;
  updated_at?: string;
  merged_at: string | null;
};
type MergedPull = {
  number: number;
  merged_at: string;
  merged_by: { login: string } | null;
  merge_commit_sha: string;
  user?: { login: string } | null;
  head: { sha: string; ref: string };
};
type Run = {
  id: number;
  path: string;
  head_branch: string;
  run_number: number;
  run_attempt?: number;
  created_at?: string;
};
type RunEvidence = {
  runId?: number;
  runAttempt?: number;
  runCreatedAt?: string;
  baseSha?: string;
  testedMergeSha?: string;
};
/** One entry of the base branch's push history, as GitHub's activity feed records it. */
type Activity = { activity_type: string; after: string; timestamp: string; actor: { login: string } | null };

/** What one audit window judged: a line per merge, its direct pushes, violations and ticket-23 inputs. */
type Findings = {
  records: string[];
  merges: number;
  pushes: number;
  violations: string[];
  incidentInputs: AuditIncidentInput[];
};

// A merge through a PR is `pr_merge`; these reach the base without one.
const DIRECT = new Set(["push", "force_push"]);
// Spec §9.3 rapid-approval timing heuristic window relative to earliest run creation.
const RAPID_APPROVAL_SECONDS = 30;
const RAPID_APPROVAL_MS = RAPID_APPROVAL_SECONDS * 1000;
const RAPID_APPROVAL_PRE_ENQUEUE_MS = 60_000;
const ISO_SINCE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d{3})?(?:Z|[+-](\d{2}):(\d{2})))?$/u;

/** Parse a strict ISO-8601 UTC date (`YYYY-MM-DD`) or offset timestamp into epoch milliseconds. */
export function parseSince(since: string): number | undefined {
  const match = ISO_SINCE.exec(since);
  if (!match) return undefined;
  const calendar = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (calendar.toISOString().slice(0, 10) !== since.slice(0, 10)) return undefined;
  if (
    Number(match[4]) > 23 ||
    Number(match[5]) > 59 ||
    Number(match[6]) > 59 ||
    Number(match[7]) > 23 ||
    Number(match[8]) > 59
  ) {
    return undefined;
  }
  return Date.parse(since);
}

/** Who merged a PR, or pushed; a deleted account leaves nobody. */
function login(account: { login: string } | null): string {
  return account?.login ?? "an unknown account";
}

/** §9.2 condition 7 and §9.3 heuristic for one merge: an approver merged it and approved its final head. */
async function mergeFindings(
  config: SupermanConfig,
  context: ForgeContext,
  pull: MergedPull,
  earliestRunCreatedAt: string | undefined,
): Promise<{ violations: string[]; approver?: string; approvedAt?: string }> {
  const found: string[] = [];
  const merger = login(pull.merged_by);
  if (!config.identity.approvers.includes(merger)) {
    found.push(`PR #${pull.number} was merged by ${merger}, not an approver`);
  }
  const mergedMs = Date.parse(pull.merged_at);
  const preMerge = (await reviewsOf(context, pull.number)).filter(
    (review) => Date.parse(review.submitted_at) <= mergedMs,
  );
  const approval = latestApproverReview(preMerge, config.identity.approvers);
  if (approval?.state !== "APPROVED" || approval.commit_id !== pull.head.sha) {
    found.push(`PR #${pull.number} was merged without an approval of its head ${pull.head.sha}`);
    return { violations: found };
  }
  for (const approver of config.identity.approvers) {
    if (latestApproverReview(preMerge, [approver])?.state === "CHANGES_REQUESTED") {
      found.push(`PR #${pull.number} was merged with ${approver}'s latest review requesting changes`);
    }
  }
  if (pull.user?.login === approval.user.login) {
    found.push(`PR #${pull.number} was self-approved by ${approval.user.login}`);
  }
  const deltaMs = Date.parse(approval.submitted_at) - Date.parse(earliestRunCreatedAt ?? "");
  if (Number.isFinite(deltaMs) && deltaMs >= -RAPID_APPROVAL_PRE_ENQUEUE_MS && deltaMs <= RAPID_APPROVAL_MS) {
    const timing =
      deltaMs >= 0
        ? `${Math.round(deltaMs / 1000)}s after push`
        : `${Math.round(-deltaMs / 1000)}s before run creation`;
    found.push(
      `PR #${pull.number} was approved by ${approval.user.login} ${timing} (heuristic: <= ${RAPID_APPROVAL_SECONDS}s)`,
    );
  }
  return { violations: found, approver: approval.user.login, approvedAt: approval.submitted_at };
}

function matchingCiReceipt(receipt: Record<string, unknown>, pull: MergedPull): boolean {
  return (
    receipt.stage === "ci" &&
    receipt.headSha === pull.head.sha &&
    receipt.branch === pull.head.ref &&
    typeof receipt.testedMergeSha === "string" &&
    SHA_PATTERN.test(receipt.testedMergeSha)
  );
}

/** The tested merge CI's latest required run per workflow recorded for the PR's final head, if its receipts remain. */
async function runEvidence(config: SupermanConfig, context: ForgeContext, pull: MergedPull): Promise<RunEvidence> {
  const workflows = new Set((config.forge.requiredChecks as { workflow: string }[]).map((check) => check.workflow));
  const matchingRuns = (
    await pages<Run>(
      context,
      `repos/${context.repo}/actions/runs?head_sha=${pull.head.sha}&event=pull_request&per_page=100`,
      "workflow_runs",
      `PR #${pull.number}'s runs`,
    )
  ).filter((entry) => workflows.has(entry.path) && entry.head_branch === pull.head.ref);
  if (matchingRuns.length === 0) return {};
  const earliestRunCreatedAt = matchingRuns
    .filter((entry) => typeof entry.created_at === "string" && Number.isFinite(Date.parse(entry.created_at)))
    .sort(
      (left, right) => Date.parse(left.created_at as string) - Date.parse(right.created_at as string),
    )[0]?.created_at;
  const latestPerWorkflow: Run[] = [];
  for (const workflow of workflows) {
    const latest = matchingRuns
      .filter((entry) => entry.path === workflow)
      .sort((left, right) => right.run_number - left.run_number)[0];
    if (latest) latestPerWorkflow.push(latest);
  }
  const fallback = latestPerWorkflow[0] as Run;
  for (const run of latestPerWorkflow) {
    const names = [...new Set((await runArtifacts(context, run.id)).map((artifact) => artifact.name))];
    const merge = (await carriedReceipts(context, run.id, names)).find(({ receipt }) =>
      matchingCiReceipt(receipt, pull),
    );
    if (!merge) continue;
    const baseSha =
      typeof merge.receipt.baseSha === "string" && SHA_PATTERN.test(merge.receipt.baseSha)
        ? merge.receipt.baseSha
        : undefined;
    return {
      runId: run.id,
      runAttempt: run.run_attempt,
      runCreatedAt: earliestRunCreatedAt,
      baseSha,
      testedMergeSha: merge.receipt.testedMergeSha as string,
    };
  }
  return {
    runId: fallback.id,
    runAttempt: fallback.run_attempt,
    runCreatedAt: earliestRunCreatedAt,
  };
}

/** The tree SHA of a commit object, read from GitHub's lightweight Git Data API. */
async function commitTree(context: ForgeContext, sha: string): Promise<string> {
  if (typeof sha !== "string" || !SHA_PATTERN.test(sha)) {
    throw new ToolFailure(`invalid commit ${String(sha)}`);
  }
  const commit = asObject(
    await gh<unknown>(context, ["api", `repos/${context.repo}/git/commits/${sha}`], `commit ${sha}`),
  );
  const treeSha = asObject(commit?.tree)?.sha;
  if (typeof treeSha !== "string" || !SHA_PATTERN.test(treeSha)) {
    throw new ToolFailure(`cannot parse commit ${sha}`);
  }
  return treeSha;
}

/**
 * The squash relates to the tested integration by content, not by SHA: it must
 * carry the tree of the merge CI tested, on a strict base and a best-effort one.
 */
async function squashFindings(context: ForgeContext, pull: MergedPull, testedMergeSha: string | undefined) {
  if (!testedMergeSha) {
    return { violations: [], notes: [`PR #${pull.number}: no CI receipt is left to map its squash; unverifiable`] };
  }
  const squashTree = await commitTree(context, pull.merge_commit_sha);
  const mergeTree = await commitTree(context, testedMergeSha);
  if (squashTree === mergeTree) return { violations: [], notes: [] };
  return {
    violations: [
      `PR #${pull.number}'s squash ${pull.merge_commit_sha} has tree ${squashTree}, not its tested merge ${testedMergeSha}'s tree ${mergeTree}`,
    ],
    notes: [],
  };
}

/** Every push to the base branch since the date that no PR merge made, read from GitHub's activity feed. */
async function directPushes(config: SupermanConfig, context: ForgeContext, sinceMs: number): Promise<string[]> {
  const branch = config.forge.baseBranch;
  const activity = await listSince<Activity>(context, {
    path: `repos/${context.repo}/activity?ref=refs/heads/${branch}`,
    what: `${branch}'s activity`,
    sinceMs,
    timestamp: (entry) => entry.timestamp,
  });
  return activity
    .filter((entry) => DIRECT.has(entry.activity_type) && Date.parse(entry.timestamp) >= sinceMs)
    .map(
      (entry) =>
        `${login(entry.actor)} ${entry.activity_type === "push" ? "pushed" : "force-pushed"} ${entry.after} to ${branch} at ${entry.timestamp} without a PR`,
    );
}

async function findings(config: SupermanConfig, context: ForgeContext, sinceMs: number): Promise<Findings> {
  const summaries = (
    await listSince<PullSummary>(context, {
      path: `repos/${context.repo}/pulls?state=closed&base=${config.forge.baseBranch}&sort=updated&direction=desc`,
      what: "the closed PRs",
      sinceMs,
      timestamp: (pull) => pull.updated_at,
    })
  ).filter((pull) => Date.parse(pull.merged_at ?? "") >= sinceMs);
  const violations: string[] = [];
  const records: string[] = [];
  const incidentInputs: AuditIncidentInput[] = [];
  for (const entry of summaries) {
    // GitHub's closed-PR list endpoint omits `merged_by`; read each merged PR directly.
    const pull = await gh<MergedPull>(
      context,
      ["api", `repos/${context.repo}/pulls/${entry.number}`],
      `PR #${entry.number}`,
    );
    const evidence = await runEvidence(config, context, pull);
    const merge = await mergeFindings(config, context, pull, evidence.runCreatedAt);
    const squash = await squashFindings(context, pull, evidence.testedMergeSha);
    const prViolations = [...merge.violations, ...squash.violations];
    violations.push(...prViolations);
    const mergedBy = login(pull.merged_by);
    records.push(
      `PR #${pull.number} head ${pull.head.sha} squash ${pull.merge_commit_sha} merged by ${mergedBy} at ${pull.merged_at}`,
      ...squash.notes,
    );
    incidentInputs.push({
      pr: pull.number,
      branch: pull.head.ref,
      headSha: pull.head.sha,
      ...(evidence.baseSha === undefined ? {} : { baseSha: evidence.baseSha }),
      ...(evidence.testedMergeSha === undefined ? {} : { testedMergeSha: evidence.testedMergeSha }),
      squashSha: pull.merge_commit_sha,
      mergedAt: pull.merged_at,
      mergedBy,
      ...(merge.approver === undefined ? {} : { approver: merge.approver }),
      ...(merge.approvedAt === undefined ? {} : { approvedAt: merge.approvedAt }),
      ...(evidence.runId === undefined ? {} : { runId: evidence.runId }),
      ...(evidence.runAttempt === undefined ? {} : { runAttempt: evidence.runAttempt }),
      violations: prViolations,
    });
  }
  const pushes = await directPushes(config, context, sinceMs);
  return {
    records,
    merges: summaries.length,
    pushes: pushes.length,
    violations: [...violations, ...pushes],
    incidentInputs,
  };
}

function summary(config: SupermanConfig, since: string, found: Findings): string {
  const { merges } = found;
  const counted = `${merges} merge${merges === 1 ? "" : "s"} and ${found.pushes} direct push${found.pushes === 1 ? "" : "es"} to ${config.forge.baseBranch}`;
  const verdict = found.violations.length ? `${found.violations.length} violation(s)` : "no violation";
  return `audit: since ${since}, ${counted} judged, ${verdict}\n`;
}

function formatSafetySummary(report: AuditSafetyEvaluationResult): { stdout: string; stderr: string; failed: boolean } {
  const rateText = report.selectionMissRate === null ? "n/a" : `${(report.selectionMissRate * 100).toFixed(1)}%`;
  const stdoutLines = [
    `audit: safety state=${report.payload.state} windowPrs=${report.windowPrCount} selectionMissRate=${rateText} misses=${report.selectionMisses.length} stalePasses=${report.staleCachedPasses.length} failedTargets=${report.failedTargets.length} flakes=${report.flakes.length} lookupMisses=${report.lookupMisses.length} unresolved=${report.unresolved.length} unavailableSelfHosted=${report.unavailableSelfHostedAttempts.length} failedSelfHosted=${report.failedSelfHostedAttempts.length}`,
  ];
  const stderrLines: string[] = [];
  for (const miss of report.selectionMisses) stderrLines.push(`audit: selection-miss ${miss.reason}`);
  for (const stale of report.staleCachedPasses) stderrLines.push(`audit: stale-cached-pass ${stale.reason}`);
  for (const targetFail of report.failedTargets) stderrLines.push(`audit: failed-target ${targetFail.reason}`);
  for (const item of report.unresolved) stderrLines.push(`audit: unresolved ${item.reason}`);
  const failed =
    !report.trusted ||
    report.selectionMisses.length > 0 ||
    report.staleCachedPasses.length > 0 ||
    report.failedTargets.length > 0;
  return {
    stdout: `${stdoutLines.join("\n")}\n`,
    stderr: stderrLines.length > 0 ? `${stderrLines.join("\n")}\n` : "",
    failed,
  };
}

export async function runAudit(options: AuditOptions): Promise<AuditResult> {
  const sinceMs = parseSince(options.since);
  if (sinceMs === undefined) {
    return { code: 2, stdout: "", stderr: `audit: invalid --since date: ${options.since}\n` };
  }
  const loaded = loadConfigOrFail(options.cwd);
  if (!loaded.ok) return loaded.failure;
  if (!options.host) return { code: 2, stdout: "", stderr: "audit: no exec host\n" };
  const context: ForgeContext = {
    cwd: options.cwd,
    host: options.host,
    env: options.env ?? process.env,
    repo: loaded.config.forge.repo,
  };
  try {
    const found = await findings(loaded.config, context, sinceMs);
    let stdout =
      found.records.map((record) => `audit: ${record}\n`).join("") + summary(loaded.config, options.since, found);
    let stderr = found.violations.map((line) => `audit: ${line}\n`).join("");
    let failed = found.violations.length > 0;
    let safetyReport: AuditSafetyEvaluationResult | undefined;
    if (options.safetyAudit) {
      safetyReport = await evaluateAuditSafetyState(options.safetyAudit);
      const formatted = formatSafetySummary(safetyReport);
      stdout += formatted.stdout;
      stderr += formatted.stderr;
      failed = failed || formatted.failed;
    }
    return {
      code: failed ? 1 : 0,
      stdout,
      stderr,
      incidentInputs: found.incidentInputs,
      ...(safetyReport ? { safetyReport } : {}),
    };
  } catch (error) {
    if (error instanceof ToolFailure) return { code: 2, stdout: "", stderr: `audit: ${error.message}\n` };
    throw error;
  }
}
