// Shared merged-base ticket, open-PR and common-dir claim readers for
// `superman claim` and `superman next` (spec §5.2, §5.3, §5.4).
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { SupermanConfig } from "./config.ts";
import { type ExecHost, exec } from "./exec.ts";
import { createIdentity, type Http, IdentityError } from "./identity.ts";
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
  http?: Http;
  now?: () => number;
};

export type BaseTicket = {
  number: number;
  slug: string;
  path: string;
  title: string;
  status: string;
  /** `null` when the `Blocked by:` field is missing or blank (fail closed). */
  blockedBy: string[] | null;
};

export type OpenTicketPr = {
  number: number;
  slug: string;
  ticketNumber: number;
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

export type ClaimLiveness = "live" | "stale" | "unknown";

export function paddedTicket(number: number): string {
  return String(number).padStart(2, "0");
}

export function parseTicketId(value: string): number | undefined {
  const segment = value.slice(value.lastIndexOf("/") + 1);
  const match = /^(\d+)(?:-|$)/u.exec(segment);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return parsed >= 1 ? parsed : undefined;
}

function ticketBranchPattern(template: string): RegExp {
  const escaped = escapeRegex(template);
  return new RegExp(
    `^${escaped.replace("\\{slug\\}", "(?<slug>[A-Za-z0-9._-]+)").replace("\\{nn\\}", "(?<nn>\\d+)")}$`,
    "u",
  );
}

function parseTicketBranchRef(pattern: RegExp, branch: string): { slug: string; ticketNumber: number } | undefined {
  const match = pattern.exec(branch);
  const slug = match?.groups?.slug;
  const nn = match?.groups?.nn;
  if (!slug || !nn) return undefined;
  const ticketNumber = Number(nn);
  return ticketNumber >= 1 ? { slug, ticketNumber } : undefined;
}

async function runTool(argv: readonly string[], context: ToolContext, message: string): Promise<string> {
  const result = await exec(argv, { cwd: context.cwd, env: context.env, timeoutMs: COMMAND_TIMEOUT_MS }, context.host);
  if (result.error || result.status !== 0) throw new TrackerError(message, 2);
  return result.stdout;
}

export async function resolveForgeEnv(
  context: ToolContext,
  config: SupermanConfig,
): Promise<Record<string, string | undefined>> {
  const identity = createIdentity(config, {
    cwd: context.cwd,
    env: context.env,
    http: context.http,
    now: context.now,
  });
  let token: string | undefined;
  try {
    token = await identity.token();
  } catch (error) {
    if (!(error instanceof IdentityError)) throw error;
    throw new TrackerError(error.message, error.tool ? 2 : 1);
  }
  return token ? { ...context.env, GH_TOKEN: token } : context.env;
}

type GhCall = {
  args: readonly string[];
  config: SupermanConfig;
  message: string;
  env?: Record<string, string | undefined>;
};

async function runGh(context: ToolContext, call: GhCall): Promise<string> {
  const env = call.env ?? (await resolveForgeEnv(context, call.config));
  return runTool(["gh", ...call.args], { ...context, env }, call.message);
}

function fieldValue(line: string, label: string): string | undefined {
  const bold = `**${label}:**`;
  if (line.startsWith(bold)) return line.slice(bold.length).trim();
  const plain = `${label}:`;
  if (line.startsWith(plain)) return line.slice(plain.length).trim();
  return undefined;
}

function parseBlockedBy(trimmed: string): string[] | null {
  if (!trimmed) return null;
  if (/^none$/iu.test(trimmed)) return [];
  return trimmed.split(",").map((entry) => entry.trim());
}

function parseBaseTicket(path: string, slug: string, number: number, content: string): BaseTicket {
  const lines = content.split(/\r?\n/u);
  const heading = lines.find((line) => line.startsWith("# "));
  let status = "";
  let seenStatus = false;
  let seenBlocked = false;
  let blockedBy: string[] | null = null;
  for (const line of lines) {
    if (!seenStatus) {
      const nextStatus = fieldValue(line, "Status");
      if (nextStatus !== undefined) {
        seenStatus = true;
        status = nextStatus;
      }
    }
    if (!seenBlocked) {
      const nextBlocked = fieldValue(line, "Blocked by");
      if (nextBlocked !== undefined) {
        seenBlocked = true;
        blockedBy = parseBlockedBy(nextBlocked);
      }
    }
  }
  return {
    number,
    slug,
    path,
    title: heading ? heading.slice(2).trim() : `ticket ${paddedTicket(number)}`,
    status,
    blockedBy,
  };
}

function baseTicketLocation(path: string, trackerRoot: string): { slug: string; number: number } | undefined {
  const prefix = `${trackerRoot.replace(/\/+$/u, "")}/`;
  if (!path.startsWith(prefix) || !path.endsWith(".md")) return undefined;
  const rest = path.slice(prefix.length);
  const parts = rest.split("/");
  if (parts.length !== 3 || parts[1] !== "issues") return undefined;
  const match = /^(\d+)-/u.exec(parts[2] ?? "");
  const number = match ? Number(match[1]) : 0;
  if (!parts[0] || number < 1) return undefined;
  return { slug: parts[0], number };
}

export async function readBaseTickets(context: ToolContext, config: SupermanConfig): Promise<BaseTicket[]> {
  const baseRef = `origin/${config.forge.baseBranch}`;
  await runTool(["git", "rev-parse", "--verify", baseRef], context, `base ${baseRef} is missing`);
  const trackerRoot = config.tracker?.root ?? ".scratch";
  const listed = (
    await runTool(["git", "ls-tree", "-r", "--name-only", baseRef], context, `cannot read ${baseRef}`)
  ).split(/\r?\n/u);
  const tickets: BaseTicket[] = [];
  for (const path of listed) {
    const location = baseTicketLocation(path, trackerRoot);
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
      // Non-JSON pages leave `page` undefined and fail the array check below.
    }
    if (!Array.isArray(page)) throw new TrackerError(message, 2);
    for (const item of page) items.push(item);
  }
  return items;
}

export async function readOpenTicketPrs(
  context: ToolContext,
  config: SupermanConfig,
  env?: Record<string, string | undefined>,
): Promise<OpenTicketPr[]> {
  const raw = await runGh(context, {
    args: ["api", "--paginate", "--jq", OPEN_TICKET_PRS_JQ, `repos/${config.forge.repo}/pulls?state=open&per_page=100`],
    config,
    message: "cannot list open PRs",
    env,
  });
  const items = parsePaginatedArray(raw, "cannot read open PRs");
  const pattern = ticketBranchPattern(config.branches?.ticket ?? "ticket/{slug}-{nn}");
  const pulls: OpenTicketPr[] = [];
  for (const item of items) {
    const entry = asObject(item);
    if (!entry || typeof entry.number !== "number") throw new TrackerError("cannot read open PRs", 2);
    const headRefName = text(asObject(entry.head)?.ref);
    if (!headRefName) throw new TrackerError("cannot read open PRs", 2);
    const parsed = parseTicketBranchRef(pattern, headRefName);
    if (parsed) {
      pulls.push({ number: entry.number, slug: parsed.slug, ticketNumber: parsed.ticketNumber, headRefName });
    }
  }
  return pulls;
}

export async function readMergedSpecBranches(
  context: ToolContext,
  config: SupermanConfig,
  env?: Record<string, string | undefined>,
): Promise<Set<string>> {
  const raw = await runGh(context, {
    args: [
      "api",
      "--paginate",
      "--jq",
      MERGED_SPEC_PRS_JQ,
      `repos/${config.forge.repo}/pulls?state=closed&base=${config.forge.baseBranch}&per_page=100`,
    ],
    config,
    message: "cannot list merged activation PRs",
    env,
  });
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

export function parseClaimRecord(raw: string): ClaimRecord | undefined {
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(raw);
  } catch {
    // Malformed JSON is rejected as an unreadable claim record.
  }
  const parsed = asObject(rawJson);
  if (!parsed) return undefined;
  if (
    parsed.schema !== "superman.claim/1" ||
    !Number.isInteger(parsed.number) ||
    (parsed.number as number) < 1 ||
    typeof parsed.ticket !== "string" ||
    typeof parsed.brought !== "boolean" ||
    typeof parsed.worktree !== "string" ||
    !Number.isInteger(parsed.pid) ||
    (parsed.pid as number) < 1 ||
    typeof parsed.hostname !== "string" ||
    !parsed.hostname ||
    typeof parsed.claimedAt !== "string"
  ) {
    return undefined;
  }
  return parsed as ClaimRecord;
}

export function readClaimFile(
  path: string,
  readUtf8: (target: string) => string = (target) => readFileSync(target, "utf8"),
): ClaimRecord | undefined {
  try {
    return parseClaimRecord(readUtf8(path));
  } catch {
    // Missing or unreadable claim files are reported as absent/unreadable by callers.
  }
  return undefined;
}

function isPidAlive(pid: number, signal: (target: number) => void): boolean {
  try {
    signal(pid);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function currentHost(
  env: Record<string, string | undefined> = process.env,
  getHost: () => string = hostname,
): string {
  const fromEnv = env.HOSTNAME || env.COMPUTERNAME;
  if (fromEnv) return fromEnv;
  try {
    return getHost();
  } catch {
    return "local";
  }
}

export function claimLiveness(
  claim: ClaimRecord | undefined,
  env: Record<string, string | undefined> = process.env,
  signal: (target: number) => void = (pid) => process.kill(pid, 0),
): ClaimLiveness {
  if (!claim) return "unknown";
  if (claim.hostname !== currentHost(env)) return "unknown";
  return isPidAlive(claim.pid, signal) ? "live" : "stale";
}
