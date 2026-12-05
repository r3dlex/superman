// The forge reads merge-ready and audit share (spec §9.2): `gh api` through the
// exec seam, bounded pagination, safe artifact reading, and approver review selection.
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExecHost, type ExecResult, exec } from "./exec.ts";
import { asObject } from "./json.ts";

/** A forge read that failed or answered something unreadable: exit 2, never a verdict. */
export class ToolFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolFailure";
  }
}

export type ForgeContext = { cwd: string; host: ExecHost; env: Record<string, string | undefined>; repo: string };

export type Review = { id: number; user: { login: string }; state: string; commit_id: string; submitted_at: string };

/** Metadata for one artifact uploaded by a workflow run. */
export type RunArtifact = { name: string; created_at: string; expired?: boolean };

/** A commit SHA-1 or SHA-256 id, as the receipt schema accepts it. */
export const SHA_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

/** Explicit command timeout for forge API and local Git lookups. */
export const TOOL_TIMEOUT_MS = 30_000;

const DOWNLOAD_TIMEOUT_MS = 60_000;
const PAGINATED_MAX_BYTES = 16 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 2 * 1024 * 1024;
const PAGE_SIZE = 100;

// A comment neither grants nor withdraws an approval, so only these states decide.
const DECIDING = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

type GhOptions = { maxBytes?: number };

/** A `gh` answer as JSON: a failed run or an unreadable answer is a tool failure. */
function parsed<T>(result: ExecResult, what: string): T {
  if (result.error || result.status !== 0) throw new ToolFailure(`cannot read ${what}`);
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new ToolFailure(`cannot parse ${what}`);
  }
}

export async function gh<T>(context: ForgeContext, args: string[], what: string, options: GhOptions = {}): Promise<T> {
  const execOptions = {
    cwd: context.cwd,
    env: context.env,
    timeoutMs: TOOL_TIMEOUT_MS,
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
  };
  return parsed<T>(await exec(["gh", ...args], execOptions, context.host), what);
}

/**
 * Like `gh`, but a resource GitHub hides or lacks (HTTP 404, or a non-rate-limit
 * HTTP 403 such as a private repository's rulesets without a paid plan) reads as absent.
 */
export async function ghOrAbsent<T>(context: ForgeContext, args: string[], what: string): Promise<T | undefined> {
  const result = await exec(
    ["gh", ...args],
    { cwd: context.cwd, env: context.env, timeoutMs: TOOL_TIMEOUT_MS, maxBytes: PAGINATED_MAX_BYTES },
    context.host,
  );
  // gh prints the HTTP status of a refused request on stderr; rate limits and exec errors stay tool failures.
  if (
    !result.error &&
    result.status !== 0 &&
    (/HTTP 404/u.test(result.stderr) || (/HTTP 403/u.test(result.stderr) && !/rate limit/iu.test(result.stderr)))
  ) {
    return undefined;
  }
  return parsed<T>(result, what);
}

/** A CI receipt as the artifact that carried it holds it: untrusted JSON. */
export type Carried = { artifact: string; receipt: Record<string, unknown> };

function readReceiptFile(path: string, label: string): Record<string, unknown> | undefined {
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new ToolFailure(`artifact file ${label} is not a regular file`);
  if (stat.size > MAX_RECEIPT_BYTES) {
    throw new ToolFailure(`artifact file ${label} exceeds ${MAX_RECEIPT_BYTES} bytes`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new ToolFailure(`cannot parse artifact file ${label}`);
  }
  const receipt = asObject(raw);
  return receipt?.schema === "superman.receipt/1" ? receipt : undefined;
}

/** Non-expired artifacts uploaded by a workflow run. */
export async function runArtifacts(context: ForgeContext, runId: number): Promise<RunArtifact[]> {
  const artifacts = await pages<RunArtifact>(
    context,
    `repos/${context.repo}/actions/runs/${runId}/artifacts?per_page=${PAGE_SIZE}`,
    "artifacts",
    `run ${runId}'s artifacts`,
  );
  return artifacts.filter((artifact) => !artifact.expired);
}

/**
 * The CI receipts a run's artifacts carry, as `gh run download` writes them:
 * one directory per artifact name (or flat files in `--dir` when a single `--name`
 * is requested), holding the newest upload of each name.
 */
export async function carriedReceipts(context: ForgeContext, runId: number, names: string[]): Promise<Carried[]> {
  const directory = mkdtempSync(join(tmpdir(), "superman-forge-"));
  const nameArgs = names.flatMap((name) => ["--name", name]);
  try {
    const downloaded = await exec(
      ["gh", "run", "download", String(runId), "--repo", context.repo, "--dir", directory, ...nameArgs],
      { cwd: context.cwd, env: context.env, timeoutMs: DOWNLOAD_TIMEOUT_MS },
      context.host,
    );
    if (downloaded.error || downloaded.status !== 0) throw new ToolFailure(`cannot download run ${runId}'s artifacts`);
    const found: Carried[] = [];
    for (const entry of readdirSync(directory)) {
      const entryPath = join(directory, entry);
      const stat = lstatSync(entryPath);
      if (stat.isSymbolicLink()) throw new ToolFailure(`artifact entry ${entry} is a symlink`);
      if (stat.isDirectory()) {
        for (const file of readdirSync(entryPath)) {
          if (!file.endsWith(".json")) continue;
          const receipt = readReceiptFile(join(entryPath, file), `${entry}/${file}`);
          if (receipt) found.push({ artifact: entry, receipt });
        }
      } else if (names.length === 1 && entry.endsWith(".json")) {
        const artifact = names[0] as string;
        const receipt = readReceiptFile(entryPath, `${artifact}/${entry}`);
        if (receipt) found.push({ artifact, receipt });
      }
    }
    return found;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Every page of a paginated list, each page's array under `key`. */
export async function pages<T>(context: ForgeContext, path: string, key: string, what: string): Promise<T[]> {
  const all = await gh<Record<string, T[]>[]>(context, ["api", "--paginate", "--slurp", path], what, {
    maxBytes: PAGINATED_MAX_BYTES,
  });
  return all.flatMap((page) => page[key] ?? []);
}

/** Every page of a list the forge answers as a bare array. */
async function list<T>(context: ForgeContext, path: string, what: string): Promise<T[]> {
  return (
    await gh<T[][]>(context, ["api", "--paginate", "--slurp", path], what, { maxBytes: PAGINATED_MAX_BYTES })
  ).flat();
}

/**
 * Bounded page-by-page read of a descending list endpoint whose path already
 * carries a query string; stops once a page has fewer than 100 items or its
 * final item is older than `sinceMs`.
 */
export async function listSince<T>(
  context: ForgeContext,
  path: string,
  what: string,
  sinceMs: number,
  timestamp: (item: T) => string | undefined,
): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; ; page++) {
    const items = await gh<T[]>(context, ["api", `${path}&per_page=${PAGE_SIZE}&page=${page}`], what, {
      maxBytes: PAGINATED_MAX_BYTES,
    });
    if (!Array.isArray(items)) throw new ToolFailure(`cannot parse ${what}`);
    all.push(...items);
    if (items.length < PAGE_SIZE) break;
    const lastMs = Date.parse(timestamp(items[items.length - 1] as T) ?? "");
    if (Number.isFinite(lastMs) && lastMs < sinceMs) break;
  }
  return all;
}

/** Every review of a PR, all pages. */
export async function reviewsOf(context: ForgeContext, number: string | number): Promise<Review[]> {
  return list<Review>(
    context,
    `repos/${context.repo}/pulls/${number}/reviews?per_page=${PAGE_SIZE}`,
    `PR #${number}'s reviews`,
  );
}

/** The latest deciding review by any of these approvers, tie-broken by monotonic review id. */
export function latestApproverReview(reviews: Review[], approvers: string[]): Review | undefined {
  return reviews
    .filter((review) => approvers.includes(review.user?.login) && DECIDING.has(review.state))
    .sort((left, right) => Date.parse(left.submitted_at) - Date.parse(right.submitted_at) || left.id - right.id)
    .at(-1);
}
