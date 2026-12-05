// Shared merged-base ticket, open-PR and common-dir claim readers for
// `superman claim` and `superman next` (spec §5.2, §5.3, §5.4).
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { SupermanConfig } from "./config.ts";
import { type ExecHost, exec } from "./exec.ts";
import { asObject, text } from "./json.ts";
import { escapeRegex } from "./remote.ts";

const COMMAND_TIMEOUT_MS = 30_000;
const OPEN_TICKET_PRS_JQ = "[.[] | {number, head: {ref: .head.ref}}]";
const MERGED_SPEC_PRS_JQ = "[.[] | select(.merged_at != null) | {merged_at, head: {ref: .head.ref}}]";

export class TrackerError extends Error {
  constructor(
    message: string,
    readonly code: 1 | 2 = 1,
  ) {
    super(message);
    this.name = "TrackerError";
  }
}

export type ToolContext = {
  cwd: string;
  host: ExecHost;
  env: Record<string, string | undefined>;
};

export type BaseTicket = {
  number: number;
  slug: string;
  path: string;
  title: string;
  status: string;
  blockedBy: string[];
};

export type OpenTicketPr = {
  number: number;
  headRefName: string;
};

export type ClaimRecord = {
  schema: "superman.claim/1";
  number: number;
  ticket: string;
  brought: boolean;
  worktree: string;
  pid: number;
  hostname: string;
  claimedAt: string;
};

export function paddedTicket(number: number): string {
  return String(number).padStart(2, "0");
}

export function parseTicketId(value: string): number | undefined {
  const segment = value.slice(value.lastIndexOf("/") + 1);
  const match = /^(\d+)(?:-|$)/u.exec(segment);
  return match ? Number(match[1]) : undefined;
}

function ticketBranchPattern(template: string): RegExp {
  const escaped = escapeRegex(template);
  return new RegExp(
    `^${escaped.replace("\\{slug\\}", "(?<slug>[A-Za-z0-9._-]+)").replace("\\{nn\\}", "(?<nn>\\d+)")}$`,
    "u",
  );
}

function ticketBranchNumber(pattern: RegExp, branch: string): number | undefined {
  const match = pattern.exec(branch);
  return match?.groups?.nn ? Number(match.groups.nn) : undefined;
}

async function runTool(argv: readonly string[], context: ToolContext, message: string): Promise<string> {
  const result = await exec(argv, { cwd: context.cwd, env: context.env, timeoutMs: COMMAND_TIMEOUT_MS }, context.host);
  if (result.error || result.status !== 0) throw new TrackerError(message, 2);
  return result.stdout;
}

function parseBlockedBy(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed || /^none$/iu.test(trimmed)) return [];
  return trimmed
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function parseBaseTicket(path: string, slug: string, number: number, content: string): BaseTicket {
  const lines = content.split(/\r?\n/u);
  const heading = lines.find((line) => line.startsWith("# "));
  const statusLine = lines.find((line) => /^\*\*Status:\*\*/u.test(line));
  const blockedLine = lines.find((line) => /^\*\*Blocked by:\*\*/u.test(line));
  return {
    number,
    slug,
    path,
    title: heading ? heading.slice(2).trim() : `ticket ${paddedTicket(number)}`,
    status: statusLine ? statusLine.replace(/^\*\*Status:\*\*/u, "").trim() : "",
    blockedBy: blockedLine ? parseBlockedBy(blockedLine.replace(/^\*\*Blocked by:\*\*/u, "")) : [],
  };
}

function baseIssueLocation(path: string, trackerRoot: string): { slug: string; number: number } | undefined {
  const prefix = `${trackerRoot.replace(/\/+$/u, "")}/`;
  if (!path.startsWith(prefix) || !path.endsWith(".md")) return undefined;
  const rest = path.slice(prefix.length);
  const parts = rest.split("/");
  if (parts.length !== 3 || parts[1] !== "issues") return undefined;
  const match = /^(\d+)-/u.exec(parts[2] ?? "");
  if (!match || !parts[0]) return undefined;
  return { slug: parts[0], number: Number(match[1]) };
}

export async function readBaseTickets(context: ToolContext, config: SupermanConfig): Promise<BaseTicket[]> {
  const baseRef = `origin/${config.forge.baseBranch}`;
  await runTool(["git", "rev-parse", "--verify", baseRef], context, `base ${baseRef} is missing`);
  const trackerRoot = config.tracker?.root ?? ".scratch";
  const listed = (await runTool(["git", "ls-tree", "-r", "--name-only", baseRef], context, `cannot read ${baseRef}`))
    .split(/\r?\n/u)
    .filter(Boolean);
  const tickets: BaseTicket[] = [];
  for (const path of listed) {
    const location = baseIssueLocation(path, trackerRoot);
    if (!location) continue;
    const content = await runTool(["git", "show", `${baseRef}:${path}`], context, `cannot read ${baseRef}:${path}`);
    tickets.push(parseBaseTicket(path, location.slug, location.number, content));
  }
  return tickets.sort((left, right) => left.number - right.number || left.path.localeCompare(right.path));
}

function parsePaginatedArray(raw: string, message: string): unknown[] {
  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) throw new TrackerError(message, 2);
  const items: unknown[] = [];
  for (const line of lines) {
    let page: unknown;
    try {
      page = JSON.parse(line);
    } catch {
      throw new TrackerError(message, 2);
    }
    if (!Array.isArray(page)) throw new TrackerError(message, 2);
    for (const item of page) items.push(item);
  }
  return items;
}

export async function readOpenTicketPrs(
  context: ToolContext,
  config: SupermanConfig,
): Promise<Map<number, OpenTicketPr>> {
  const raw = await runTool(
    ["gh", "api", "--paginate", "--jq", OPEN_TICKET_PRS_JQ, `repos/${config.forge.repo}/pulls?state=open&per_page=100`],
    context,
    "cannot list open PRs",
  );
  const items = parsePaginatedArray(raw, "cannot read open PRs");
  const pattern = ticketBranchPattern(config.branches?.ticket ?? "ticket/{slug}-{nn}");
  const claimed = new Map<number, OpenTicketPr>();
  for (const item of items) {
    const entry = asObject(item);
    if (!entry || typeof entry.number !== "number") throw new TrackerError("cannot read open PRs", 2);
    const head = asObject(entry.head);
    const headRefName = text(head?.ref);
    if (!headRefName) throw new TrackerError("cannot read open PRs", 2);
    const ticketNo = ticketBranchNumber(pattern, headRefName);
    if (ticketNo !== undefined && !claimed.has(ticketNo)) {
      claimed.set(ticketNo, { number: entry.number, headRefName });
    }
  }
  return claimed;
}

export async function readMergedSpecBranches(context: ToolContext, config: SupermanConfig): Promise<Set<string>> {
  const raw = await runTool(
    [
      "gh",
      "api",
      "--paginate",
      "--jq",
      MERGED_SPEC_PRS_JQ,
      `repos/${config.forge.repo}/pulls?state=closed&base=${config.forge.baseBranch}&per_page=100`,
    ],
    context,
    "cannot list merged activation PRs",
  );
  const items = parsePaginatedArray(raw, "cannot read merged activation PRs");
  const merged = new Set<string>();
  for (const item of items) {
    const entry = asObject(item);
    if (!entry) throw new TrackerError("cannot read merged activation PRs", 2);
    const headRef = text(asObject(entry.head)?.ref);
    if (!headRef) throw new TrackerError("cannot read merged activation PRs", 2);
    if (!text(entry.merged_at)) continue;
    merged.add(headRef);
  }
  return merged;
}

export async function resolveClaimsDir(context: ToolContext): Promise<string> {
  const raw = (
    await runTool(["git", "rev-parse", "--git-common-dir"], context, "cannot resolve git common dir")
  ).trim();
  if (!raw) throw new TrackerError("cannot resolve git common dir", 2);
  const common = isAbsolute(raw) ? raw : resolve(context.cwd, raw);
  return join(common, "superman", "claims");
}

export function readClaimFile(path: string): ClaimRecord | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = asObject(JSON.parse(readFileSync(path, "utf8")));
    if (
      parsed?.schema !== "superman.claim/1" ||
      typeof parsed.number !== "number" ||
      typeof parsed.ticket !== "string" ||
      typeof parsed.brought !== "boolean" ||
      typeof parsed.worktree !== "string" ||
      typeof parsed.pid !== "number" ||
      typeof parsed.hostname !== "string" ||
      typeof parsed.claimedAt !== "string"
    ) {
      return undefined;
    }
    return parsed as ClaimRecord;
  } catch {
    return undefined;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function currentHost(env: Record<string, string | undefined> = process.env): string {
  try {
    return hostname();
  } catch {
    return env.HOSTNAME ?? env.COMPUTERNAME ?? "local";
  }
}

export function isClaimLive(claim: ClaimRecord, env: Record<string, string | undefined> = process.env): boolean {
  return claim.hostname === currentHost(env) && isPidAlive(claim.pid);
}
