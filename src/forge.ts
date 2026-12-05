// The forge reads merge-ready and audit share (spec §9.2): `gh api` through the
// exec seam, bounded Link-header pagination, safe artifact reading, and review selection.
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

/** Options for bounded Link-header pagination with early cutoff at `sinceMs`. */
export type ListSinceOptions<T> = {
  path: string;
  what: string;
  sinceMs: number;
  timestamp: (item: T) => string | undefined;
};

/** A commit SHA-1 or SHA-256 id, as the receipt schema accepts it. */
export const SHA_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

/** Explicit command timeout for forge API and local Git lookups. */
export const TOOL_TIMEOUT_MS = 30_000;

const DOWNLOAD_TIMEOUT_MS = 60_000;
const PAGINATED_MAX_BYTES = 16 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 2 * 1024 * 1024;
const PAGE_SIZE = 100;
const MAX_PAGES = 100;
const PAGE_SLOTS = Array.from({ length: MAX_PAGES + 1 });
const HEADER_BLOCK_SLOTS = [0, 1, 2, 3];
const API_ORIGIN = "https://api.github.com";
const HEADER_BREAK = /\r?\n\r?\n/u;
const HTTP_STATUS = /^HTTP\/\d(?:\.\d)?\s+\d{3}/u;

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
    maxBytes: options.maxBytes,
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

function readArtifactDir(dirPath: string, artifact: string): Carried[] {
  const found: Carried[] = [];
  for (const file of readdirSync(dirPath)) {
    if (!file.endsWith(".json")) continue;
    const receipt = readReceiptFile(join(dirPath, file), `${artifact}/${file}`);
    if (receipt) found.push({ artifact, receipt });
  }
  return found;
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

function collectDownloaded(directory: string, names: string[]): Carried[] {
  const requested = new Set(names);
  const found: Carried[] = [];
  for (const entry of readdirSync(directory)) {
    const entryPath = join(directory, entry);
    const stat = lstatSync(entryPath);
    if (stat.isSymbolicLink()) throw new ToolFailure(`artifact entry ${entry} is a symlink`);
    if (stat.isDirectory()) {
      if (requested.has(entry)) found.push(...readArtifactDir(entryPath, entry));
      continue;
    }
    if (names.length !== 1 || !entry.endsWith(".json")) continue;
    const artifact = names[0] as string;
    const receipt = readReceiptFile(entryPath, `${artifact}/${entry}`);
    if (receipt) found.push({ artifact, receipt });
  }
  return found;
}

/**
 * The CI receipts a run's artifacts carry, as `gh run download` writes them:
 * one directory per requested artifact name (or flat top-level files in `--dir`
 * when a single `--name` is requested, ignoring internal subdirectories).
 */
export async function carriedReceipts(context: ForgeContext, runId: number, names: string[]): Promise<Carried[]> {
  if (names.length === 0) return [];
  const directory = mkdtempSync(join(tmpdir(), "superman-forge-"));
  const nameArgs = names.flatMap((name) => ["--name", name]);
  try {
    const downloaded = await exec(
      ["gh", "run", "download", String(runId), "--repo", context.repo, "--dir", directory, ...nameArgs],
      { cwd: context.cwd, env: context.env, timeoutMs: DOWNLOAD_TIMEOUT_MS },
      context.host,
    );
    if (downloaded.error || downloaded.status !== 0) throw new ToolFailure(`cannot download run ${runId}'s artifacts`);
    return collectDownloaded(directory, names);
  } finally {
    rmSync(directory, { recursive: true });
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

function splitHttpResponse(raw: string, what: string): { headers: string; body: string } {
  let rest = raw;
  let headers = "";
  for (const _ of HEADER_BLOCK_SLOTS) {
    if (!HTTP_STATUS.test(rest)) break;
    const match = HEADER_BREAK.exec(rest);
    if (!match) throw new ToolFailure(`cannot parse ${what}`);
    headers = rest.split(HEADER_BREAK, 1)[0] as string;
    rest = rest.slice(match.index + match[0].length);
  }
  if (!headers) throw new ToolFailure(`cannot parse ${what}`);
  return { headers, body: rest };
}

type TokenState = "plain" | "quote" | "escape" | "angle";

function nextTokenState(state: TokenState, ch: string): TokenState {
  if (state === "escape") return "quote";
  if (state === "quote") return ch === "\\" ? "escape" : ch === '"' ? "plain" : "quote";
  if (state === "angle") return ch === ">" ? "plain" : "angle";
  return ch === '"' ? "quote" : ch === "<" ? "angle" : "plain";
}

function splitHeaderTokens(text: string, delimiter: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let state: TokenState = "plain";
  for (const ch of text) {
    if (state === "plain" && ch === delimiter) {
      tokens.push(current);
      current = "";
      continue;
    }
    current += ch;
    state = nextTokenState(state, ch);
  }
  tokens.push(current);
  return tokens;
}

function hasNextRelation(rawParams: string): boolean {
  for (const param of splitHeaderTokens(rawParams, ";").slice(1)) {
    const match = /^rel\s*=\s*(?:"([^"]*)"|([^\s;]+))$/iu.exec(param.trim());
    if (!match) continue;
    const value = (match[1] ?? match[2]) as string;
    if (value.split(/\s/u).some((token) => token.toLowerCase() === "next")) return true;
  }
  return false;
}

function safeNextUrl(candidate: string, what: string): string {
  if (candidate.includes("\\") || candidate.startsWith("//")) {
    throw new ToolFailure(`invalid next link while reading ${what}`);
  }
  let parsedUrl: URL;
  try {
    parsedUrl = candidate.startsWith("/") ? new URL(candidate, API_ORIGIN) : new URL(candidate);
  } catch {
    throw new ToolFailure(`invalid next link while reading ${what}`);
  }
  if (parsedUrl.origin !== API_ORIGIN || parsedUrl.username || parsedUrl.password) {
    throw new ToolFailure(`invalid next link while reading ${what}`);
  }
  return `${parsedUrl.pathname}${parsedUrl.search}`;
}

function nextLink(headers: string, what: string): string | undefined {
  for (const line of headers.split(/\r?\n/u)) {
    const header = /^link:(.*)/iu.exec(line);
    if (!header) continue;
    for (const entry of splitHeaderTokens(header[1] as string, ",")) {
      const match = /^<([^>]+)>(.*)/u.exec(entry.trim());
      if (match && hasNextRelation(match[2] as string)) return safeNextUrl(match[1] as string, what);
    }
  }
  return undefined;
}

function parseArray<T>(body: string, what: string): T[] {
  try {
    const parsedBody: unknown = JSON.parse(body);
    if (Array.isArray(parsedBody)) return parsedBody as T[];
  } catch {
    // Handled by the parse failure below.
  }
  throw new ToolFailure(`cannot parse ${what}`);
}

async function fetchLinkedPage<T>(
  context: ForgeContext,
  target: string,
  what: string,
): Promise<{ items: T[]; next: string | undefined }> {
  const result = await exec(
    ["gh", "api", "--include", target],
    { cwd: context.cwd, env: context.env, timeoutMs: TOOL_TIMEOUT_MS, maxBytes: PAGINATED_MAX_BYTES },
    context.host,
  );
  if (result.error || result.status !== 0) throw new ToolFailure(`cannot read ${what}`);
  const { headers, body } = splitHttpResponse(result.stdout, what);
  return { items: parseArray<T>(body, what), next: nextLink(headers, what) };
}

/**
 * Bounded Link-header (`rel="next"`) pagination for descending list endpoints
 * (works for both page-based `/pulls` and cursor-based `/activity`). Stops
 * early on an empty page, when the last item is older than `sinceMs`, or when
 * no `rel="next"` link is returned.
 */
export async function listSince<T>(context: ForgeContext, options: ListSinceOptions<T>): Promise<T[]> {
  const { path, what, sinceMs, timestamp } = options;
  const all: T[] = [];
  const visited = new Set<string>();
  let target: string | undefined = `${path}&per_page=${PAGE_SIZE}`;
  for (const _ of PAGE_SLOTS) {
    if (target === undefined) break;
    const key = new URL(target, `${API_ORIGIN}/`).href;
    if (visited.has(key) || visited.size >= MAX_PAGES) {
      throw new ToolFailure(`pagination loop or limit while reading ${what}`);
    }
    visited.add(key);
    const page: { items: T[]; next: string | undefined } = await fetchLinkedPage<T>(context, target, what);
    all.push(...page.items);
    if (page.items.length === 0) break;
    const lastMs = Date.parse(timestamp(page.items[page.items.length - 1] as T) ?? "");
    if (lastMs < sinceMs) break;
    target = page.next;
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
