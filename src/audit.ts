// `superman audit [--since <date>]` (spec §5.2; §9.2 condition 7). It reads the
// merges into the base branch since a date from the forge and reports every one
// that bypassed the approval rules. It is read-only.
import { loadConfigOrFail, type SupermanConfig } from "./config.ts";
import type { ExecHost } from "./exec.ts";
import { type ForgeContext, gh, latestApproverReview, list, reviewsOf, ToolFailure } from "./forge.ts";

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
  head: { sha: string };
};

/** Who merged a PR; a deleted account leaves no merger. */
function mergerOf(pull: MergedPull): string {
  return pull.merged_by?.login ?? "an unknown account";
}

/** What one audit window judged: a record per merge, the base's commit count and every violation. */
type Findings = { records: string[]; commits: number; violations: string[] };

/** §9.2 condition 7 for one merge: an approver merged it, and an approver approved its final head. */
async function mergeFindings(config: SupermanConfig, context: ForgeContext, pull: MergedPull): Promise<string[]> {
  const found: string[] = [];
  const merger = mergerOf(pull);
  if (!config.identity.approvers.includes(merger)) {
    found.push(`PR #${pull.number} was merged by ${merger}, not an approver`);
  }
  const approval = latestApproverReview(await reviewsOf(context, pull.number), config.identity.approvers);
  if (approval?.state !== "APPROVED" || approval.commit_id !== pull.head.sha) {
    found.push(`PR #${pull.number} was merged without an approval of its head ${pull.head.sha}`);
  }
  return [...found, ...(await squashFindings(context, pull))];
}

/**
 * The squash relates to the reviewed head by content, not by SHA: with the base
 * required up to date, squashing the approved head must leave its tree unchanged.
 */
async function squashFindings(context: ForgeContext, pull: MergedPull): Promise<string[]> {
  const tree = async (sha: string) =>
    (
      await gh<{ commit: { tree: { sha: string } } }>(
        context,
        ["api", `repos/${context.repo}/commits/${sha}`],
        `commit ${sha}`,
      )
    ).commit.tree.sha;
  const squashTree = await tree(pull.merge_commit_sha);
  const headTree = await tree(pull.head.sha);
  if (squashTree === headTree) return [];
  return [
    `PR #${pull.number}'s squash ${pull.merge_commit_sha} has tree ${squashTree}, not its approved head's tree ${headTree}`,
  ];
}

/** Every commit on the base branch since the date that no merged PR's squash produced. */
async function directPushes(config: SupermanConfig, context: ForgeContext, since: string, pulls: MergedPull[]) {
  const branch = config.forge.baseBranch;
  // GitHub documents `since` as YYYY-MM-DDTHH:MM:SSZ, without milliseconds.
  const after = `${new Date(Date.parse(since)).toISOString().slice(0, 19)}Z`;
  const commits = await list<{ sha: string }>(
    context,
    `repos/${context.repo}/commits?sha=${branch}&since=${after}&per_page=100`,
    `${branch}'s commits`,
  );
  const squashes = new Set(pulls.map((pull) => pull.merge_commit_sha));
  const pushes = commits
    .filter((commit) => !squashes.has(commit.sha))
    .map((commit) => `commit ${commit.sha} reached ${branch} without a PR`);
  return { commits: commits.length, pushes };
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
  for (const pull of pulls) violations.push(...(await mergeFindings(config, context, pull)));
  const { commits, pushes } = await directPushes(config, context, since, pulls);
  const records = pulls.map(
    (pull) =>
      `PR #${pull.number} head ${pull.head.sha} squash ${pull.merge_commit_sha} merged by ${mergerOf(pull)} at ${pull.merged_at}`,
  );
  return { records, commits, violations: [...violations, ...pushes] };
}

function summary(config: SupermanConfig, since: string, found: Findings): string {
  const merges = `${found.records.length} merge${found.records.length === 1 ? "" : "s"}`;
  const commits = `${found.commits} commit${found.commits === 1 ? "" : "s"} on ${config.forge.baseBranch}`;
  const verdict = found.violations.length ? `${found.violations.length} violation(s)` : "no violation";
  return `audit: since ${since}, ${merges} and ${commits} judged, ${verdict}\n`;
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
