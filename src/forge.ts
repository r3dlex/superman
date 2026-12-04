// The forge reads merge-ready and audit share (spec §9.2): `gh api` through the
// exec seam, every page of a list, and the approver review that decides a PR.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExecHost, type ExecResult, exec } from "./exec.ts";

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

/** A `gh` answer as JSON: a failed run or an unreadable answer is a tool failure. */
function parsed<T>(result: ExecResult, what: string): T {
  if (result.error || result.status !== 0) throw new ToolFailure(`cannot read ${what}`);
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new ToolFailure(`cannot parse ${what}`);
  }
}

export async function gh<T>(context: ForgeContext, args: string[], what: string): Promise<T> {
  return parsed<T>(await exec(["gh", ...args], { cwd: context.cwd, env: context.env }, context.host), what);
}

/**
 * Like `gh`, but a resource GitHub hides or lacks (HTTP 403 or 404), such as a
 * private repository's rulesets without a paid plan, reads as absent.
 */
export async function ghOrAbsent<T>(context: ForgeContext, args: string[], what: string): Promise<T | undefined> {
  const result = await exec(["gh", ...args], { cwd: context.cwd, env: context.env }, context.host);
  // gh prints the HTTP status of a refused request on stderr.
  if (/HTTP 40[34]/u.test(result.stderr)) return undefined;
  return parsed<T>(result, what);
}

/** A CI receipt as the artifact that carried it holds it: untrusted JSON. */
export type Carried = { artifact: string; receipt: Record<string, unknown> };

/**
 * The CI receipts a run's artifacts carry, as `gh run download` writes them:
 * one directory per artifact name, holding the newest upload of that name.
 */
export async function carriedReceipts(context: ForgeContext, runId: number): Promise<Carried[]> {
  const directory = mkdtempSync(join(tmpdir(), "superman-forge-"));
  try {
    const downloaded = await exec(
      ["gh", "run", "download", String(runId), "--repo", context.repo, "--dir", directory],
      { cwd: context.cwd, env: context.env },
      context.host,
    );
    if (downloaded.error || downloaded.status !== 0) throw new ToolFailure(`cannot download run ${runId}'s artifacts`);
    const found: Carried[] = [];
    for (const artifact of readdirSync(directory)) {
      for (const file of readdirSync(join(directory, artifact))) {
        if (!file.endsWith(".json")) continue;
        let receipt: Record<string, unknown>;
        try {
          receipt = JSON.parse(readFileSync(join(directory, artifact, file), "utf8")) as Record<string, unknown>;
        } catch {
          throw new ToolFailure(`cannot parse artifact file ${artifact}/${file}`);
        }
        if (receipt.schema === "superman.receipt/1") found.push({ artifact, receipt });
      }
    }
    return found;
  } finally {
    rmSync(directory, { recursive: true });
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
