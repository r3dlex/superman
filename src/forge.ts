// The forge reads merge-ready and audit share (spec §9.2): `gh api` through the
// exec seam, every page of a list, and the approver review that decides a PR.
import { type ExecHost, exec } from "./exec.ts";

/** A forge read that failed or answered something unreadable: exit 2, never a verdict. */
export class ToolFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolFailure";
  }
}

export type ForgeContext = { cwd: string; host: ExecHost; env: Record<string, string | undefined>; repo: string };

export type Review = { id: number; user: { login: string }; state: string; commit_id: string; submitted_at: string };

// A comment neither grants nor withdraws an approval, so only these states decide.
const DECIDING = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

export async function gh<T>(context: ForgeContext, args: string[], what: string): Promise<T> {
  const result = await exec(["gh", ...args], { cwd: context.cwd, env: context.env }, context.host);
  if (result.error || result.status !== 0) throw new ToolFailure(`cannot read ${what}`);
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new ToolFailure(`cannot parse ${what}`);
  }
}

/** Every page of a paginated list, each page's array under `key`. */
export async function pages<T>(context: ForgeContext, path: string, key: string, what: string): Promise<T[]> {
  const all = await gh<Record<string, T[]>[]>(context, ["api", "--paginate", "--slurp", path], what);
  return all.flatMap((page) => page[key] ?? []);
}

/** Every page of a list the forge answers as a bare array. */
export async function list<T>(context: ForgeContext, path: string, what: string): Promise<T[]> {
  return (await gh<T[][]>(context, ["api", "--paginate", "--slurp", path], what)).flat();
}

/** Every review of a PR, all pages. */
export async function reviewsOf(context: ForgeContext, number: string | number): Promise<Review[]> {
  return list<Review>(context, `repos/${context.repo}/pulls/${number}/reviews?per_page=100`, `PR #${number}'s reviews`);
}

/** The latest deciding review by any of these approvers. */
export function latestApproverReview(reviews: Review[], approvers: string[]): Review | undefined {
  return reviews
    .filter((review) => approvers.includes(review.user?.login) && DECIDING.has(review.state))
    .sort((left, right) => left.submitted_at.localeCompare(right.submitted_at))
    .at(-1);
}
