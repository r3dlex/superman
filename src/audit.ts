// `superman audit [--since <date>]` (spec §5.2; §9.2 condition 7). It reads the
// merges into the base branch since a date from the forge and reports every one
// that bypassed the approval rules. It is read-only.
import { loadConfigOrFail, type SupermanConfig } from "./config.ts";
import type { ExecHost } from "./exec.ts";
import {
  carriedReceipts,
  type ForgeContext,
  gh,
  latestApproverReview,
  list,
  pages,
  reviewsOf,
  ToolFailure,
} from "./forge.ts";

export type AuditOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  since: string;
};

export type AuditResult = { code: 0 | 1 | 2; stdout: string; stderr: string };

type MergedPull = {
  number: number;
  merged_at: string | null;
  merged_by: { login: string } | null;
  merge_commit_sha: string;
  head: { sha: string; ref: string };
};
type Run = { id: number; path: string; head_branch: string; run_number: number };
/** One entry of the base branch's push history, as GitHub's activity feed records it. */
type Activity = { activity_type: string; after: string; timestamp: string; actor: { login: string } | null };

/** What one audit window judged: a line per merge, its direct pushes and every violation. */
type Findings = { records: string[]; merges: number; pushes: number; violations: string[] };

// A merge through a PR is `pr_merge`; these reach the base without one.
const DIRECT = new Set(["push", "force_push"]);

/** Who merged a PR, or pushed; a deleted account leaves nobody. */
function login(account: { login: string } | null): string {
  return account?.login ?? "an unknown account";
}

/** §9.2 condition 7 for one merge: an approver merged it, and an approver approved its final head. */
async function mergeFindings(config: SupermanConfig, context: ForgeContext, pull: MergedPull): Promise<string[]> {
  const found: string[] = [];
  const merger = login(pull.merged_by);
  if (!config.identity.approvers.includes(merger)) {
    found.push(`PR #${pull.number} was merged by ${merger}, not an approver`);
  }
  const approval = latestApproverReview(await reviewsOf(context, pull.number), config.identity.approvers);
  if (approval?.state !== "APPROVED" || approval.commit_id !== pull.head.sha) {
    found.push(`PR #${pull.number} was merged without an approval of its head ${pull.head.sha}`);
  }
  return found;
}

/** The tested merge CI's latest required run for the PR's final head recorded, if its receipts remain. */
async function testedMerge(config: SupermanConfig, context: ForgeContext, pull: MergedPull) {
  const workflows = new Set((config.forge.requiredChecks as { workflow: string }[]).map((check) => check.workflow));
  const run = (
    await pages<Run>(
      context,
      `repos/${context.repo}/actions/runs?head_sha=${pull.head.sha}&event=pull_request&per_page=100`,
      "workflow_runs",
      `PR #${pull.number}'s runs`,
    )
  )
    .filter((entry) => workflows.has(entry.path) && entry.head_branch === pull.head.ref)
    .sort((left, right) => right.run_number - left.run_number)[0];
  if (!run) return undefined;
  try {
    const merge = (await carriedReceipts(context, run.id)).find(
      ({ receipt }) => typeof receipt.testedMergeSha === "string",
    );
    return merge?.receipt.testedMergeSha as string | undefined;
  } catch (error) {
    // Artifacts expire; a run whose receipts are gone leaves the mapping unverifiable, not violated.
    if (error instanceof ToolFailure) return undefined;
    throw error;
  }
}

/**
 * The squash relates to the tested integration by content, not by SHA: it must
 * carry the tree of the merge CI tested, on a strict base and a best-effort one.
 */
async function squashFindings(config: SupermanConfig, context: ForgeContext, pull: MergedPull) {
  const merge = await testedMerge(config, context, pull);
  if (!merge) {
    return { violations: [], notes: [`PR #${pull.number}: no CI receipt is left to map its squash; unverifiable`] };
  }
  const tree = async (sha: string) =>
    (
      await gh<{ commit: { tree: { sha: string } } }>(
        context,
        ["api", `repos/${context.repo}/commits/${sha}`],
        `commit ${sha}`,
      )
    ).commit.tree.sha;
  const squashTree = await tree(pull.merge_commit_sha);
  const mergeTree = await tree(merge);
  if (squashTree === mergeTree) return { violations: [], notes: [] };
  return {
    violations: [
      `PR #${pull.number}'s squash ${pull.merge_commit_sha} has tree ${squashTree}, not its tested merge ${merge}'s tree ${mergeTree}`,
    ],
    notes: [],
  };
}

/** Every push to the base branch since the date that no PR merge made, read from GitHub's activity feed. */
async function directPushes(config: SupermanConfig, context: ForgeContext, since: string): Promise<string[]> {
  const branch = config.forge.baseBranch;
  const activity = await list<Activity>(
    context,
    `repos/${context.repo}/activity?ref=refs/heads/${branch}&per_page=100`,
    `${branch}'s activity`,
  );
  return activity
    .filter((entry) => DIRECT.has(entry.activity_type) && Date.parse(entry.timestamp) >= Date.parse(since))
    .map(
      (entry) =>
        `${login(entry.actor)} ${entry.activity_type === "push" ? "pushed" : "force-pushed"} ${entry.after} to ${branch} at ${entry.timestamp} without a PR`,
    );
}

async function findings(config: SupermanConfig, context: ForgeContext, since: string): Promise<Findings> {
  const pulls = (
    await list<MergedPull>(
      context,
      `repos/${context.repo}/pulls?state=closed&base=${config.forge.baseBranch}&sort=updated&direction=desc&per_page=100`,
      "the closed PRs",
    )
  ).filter((pull) => Date.parse(pull.merged_at ?? "") >= Date.parse(since));
  const violations: string[] = [];
  const records: string[] = [];
  for (const pull of pulls) {
    violations.push(...(await mergeFindings(config, context, pull)));
    const squash = await squashFindings(config, context, pull);
    violations.push(...squash.violations);
    records.push(
      `PR #${pull.number} head ${pull.head.sha} squash ${pull.merge_commit_sha} merged by ${login(pull.merged_by)} at ${pull.merged_at}`,
      ...squash.notes,
    );
  }
  const pushes = await directPushes(config, context, since);
  return { records, merges: pulls.length, pushes: pushes.length, violations: [...violations, ...pushes] };
}

function summary(config: SupermanConfig, since: string, found: Findings): string {
  const { merges } = found;
  const counted = `${merges} merge${merges === 1 ? "" : "s"} and ${found.pushes} direct push${found.pushes === 1 ? "" : "es"} to ${config.forge.baseBranch}`;
  const verdict = found.violations.length ? `${found.violations.length} violation(s)` : "no violation";
  return `audit: since ${since}, ${counted} judged, ${verdict}\n`;
}

export async function runAudit(options: AuditOptions): Promise<AuditResult> {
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
    const found = await findings(loaded.config, context, options.since);
    const stdout =
      found.records.map((record) => `audit: ${record}\n`).join("") + summary(loaded.config, options.since, found);
    const stderr = found.violations.map((line) => `audit: ${line}\n`).join("");
    return { code: found.violations.length ? 1 : 0, stdout, stderr };
  } catch (error) {
    if (error instanceof ToolFailure) return { code: 2, stdout: "", stderr: `audit: ${error.message}\n` };
    throw error;
  }
}
