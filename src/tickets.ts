// Shared merged-base ticket, open-PR, forge auth, and common-dir claim
// namespace helpers for `superman pr`, `superman claim`, and `superman next`
// (spec §5.2, §5.3, §5.4).
import { isAbsolute, join, resolve } from "node:path";
import type { SupermanConfig } from "./config.ts";
import { type ExecHost, exec } from "./exec.ts";
import { parseLsTreeZ } from "./git.ts";
import { compileTicketBranch, parseTicketBranch } from "./glob.ts";
import { createIdentity, type ForgeIdentity, type Http, IdentityError } from "./identity.ts";
import { asObject, text } from "./json.ts";

const COMMAND_TIMEOUT_MS = 30_000;
const OPEN_TICKET_PRS_JQ = "[.[] | {number, head: {ref: .head.ref}}]";
const MERGED_SPEC_PRS_JQ = "[.[] | select(.merged_at != null) | {merged_at, head: {ref: .head.ref}}]";
const SLUG_PATTERN = /^[A-Za-z0-9._-]+$/u;
const NUMERIC_BLOCKER = /^\d+$/u;

export const SPEC_BLOCKER = /^spec\/[A-Za-z0-9._-]+$/u;
export const OPEN_STATUSES: ReadonlySet<string> = new Set(["open", "blocked", "ready-for-agent"]);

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

export type ParsedClaimFilename = {
  number: number;
  slug?: string;
};

export function paddedTicket(number: number): string {
  return String(number).padStart(2, "0");
}

export function parseTicketId(value: string): number | undefined {
  const segment = value.slice(value.lastIndexOf("/") + 1);
  const match = /^(\d+)(?:-|$)/u.exec(segment);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

export function claimFilename(number: number, slug?: string): string {
  return slug ? `${slug}--${paddedTicket(number)}.json` : `${paddedTicket(number)}.json`;
}

export function parseClaimFilename(entry: string): ParsedClaimFilename | undefined {
  const scoped = /^([A-Za-z0-9._-]+)--(\d+)\.json$/u.exec(entry);
  if (scoped) {
    const number = Number(scoped[2]);
    return Number.isSafeInteger(number) && number >= 1 ? { slug: scoped[1], number } : undefined;
  }
  const bare = /^(\d+)\.json$/u.exec(entry);
  if (!bare) return undefined;
  const number = Number(bare[1]);
  return Number.isSafeInteger(number) && number >= 1 ? { number } : undefined;
}

export function parsePaginatedJsonArray(raw: string): unknown[] | undefined {
  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return undefined;
  const items: unknown[] = [];
  for (const line of lines) {
    let page: unknown;
    try {
      page = JSON.parse(line);
    } catch {
      // Non-JSON lines leave `page` undefined and fail the array check below.
    }
    if (!Array.isArray(page)) return undefined;
    for (const item of page) items.push(item);
  }
  return items;
}

export function withGhToken(
  env: Record<string, string | undefined>,
  token: string | undefined,
): Record<string, string | undefined> {
  return token ? { ...env, GH_TOKEN: token } : env;
}

export async function resolveIdentityToken(identity: ForgeIdentity): Promise<string | undefined> {
  try {
    return await identity.token();
  } catch (error) {
    if (!(error instanceof IdentityError)) throw error;
    throw new TrackerError(error.message, error.tool ? 2 : 1);
  }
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
  return withGhToken(context.env, await resolveIdentityToken(identity));
}

async function execTracker(argv: readonly string[], context: ToolContext, message: string): Promise<string> {
  const result = await exec(argv, { cwd: context.cwd, env: context.env, timeoutMs: COMMAND_TIMEOUT_MS }, context.host);
  if (result.error || result.status !== 0) throw new TrackerError(message, 2);
  return result.stdout;
}

type GhCall = {
  args: readonly string[];
  config: SupermanConfig;
  message: string;
  env?: Record<string, string | undefined>;
};

async function runGh(context: ToolContext, call: GhCall): Promise<string> {
  const env = call.env ?? (await resolveForgeEnv(context, call.config));
  return execTracker(["gh", ...call.args], { ...context, env }, call.message);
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

export function baseTicketLocation(path: string, trackerRoot: string): { slug: string; number: number } | undefined {
  const prefix = `${trackerRoot.replace(/\/+$/u, "")}/`;
  if (!path.startsWith(prefix) || !path.endsWith(".md")) return undefined;
  const rest = path.slice(prefix.length);
  const parts = rest.split("/");
  if (parts.length !== 3 || parts[1] !== "issues") return undefined;
  const slug = parts[0] as string;
  if (!SLUG_PATTERN.test(slug) || slug === "." || slug === "..") return undefined;
  const file = parts[2] as string;
  const number = parseTicketId(file);
  if (number === undefined) return undefined;
  return { slug, number };
}

export async function readBaseTickets(context: ToolContext, config: SupermanConfig): Promise<BaseTicket[]> {
  const baseRef = `origin/${config.forge.baseBranch}`;
  await execTracker(["git", "rev-parse", "--verify", baseRef], context, `base ${baseRef} is missing`);
  const trackerRoot = config.tracker?.root ?? ".scratch";
  const rawTree = await execTracker(["git", "ls-tree", "-r", "-z", baseRef], context, `cannot read ${baseRef}`);
  const entries = parseLsTreeZ(rawTree);
  if (!entries) throw new TrackerError(`cannot read ${baseRef}`, 2);
  const tickets: BaseTicket[] = [];
  for (const entry of entries) {
    if (entry.mode !== "100644") continue;
    const location = baseTicketLocation(entry.path, trackerRoot);
    if (!location) continue;
    const content = await execTracker(
      ["git", "show", `${baseRef}:${entry.path}`],
      context,
      `cannot read ${baseRef}:${entry.path}`,
    );
    tickets.push(parseBaseTicket(entry.path, location.slug, location.number, content));
  }
  return tickets.sort((left, right) => left.number - right.number || left.path.localeCompare(right.path));
}

export async function readOpenTicketPrs(
  context: ToolContext,
  config: SupermanConfig,
  env?: Record<string, string | undefined>,
): Promise<OpenTicketPr[]> {
  const template = compileTicketBranch(config.branches?.ticket ?? "ticket/{slug}-{nn}");
  if (!template) throw new TrackerError("invalid branches.ticket template", 2);
  const raw = await runGh(context, {
    args: ["api", "--paginate", "--jq", OPEN_TICKET_PRS_JQ, `repos/${config.forge.repo}/pulls?state=open&per_page=100`],
    config,
    message: "cannot list open PRs",
    env,
  });
  const items = parsePaginatedJsonArray(raw);
  if (!items) throw new TrackerError("cannot read open PRs", 2);
  const pulls: OpenTicketPr[] = [];
  for (const item of items) {
    const entry = asObject(item);
    if (!entry || typeof entry.number !== "number") throw new TrackerError("cannot read open PRs", 2);
    const headRefName = text(asObject(entry.head)?.ref);
    if (!headRefName) throw new TrackerError("cannot read open PRs", 2);
    const parsed = parseTicketBranch(template, headRefName);
    if (parsed) {
      pulls.push({ number: entry.number, slug: parsed.slug, ticketNumber: parsed.number, headRefName });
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
      `repos/${config.forge.repo}/pulls?state=closed&base=${encodeURIComponent(config.forge.baseBranch)}&per_page=100`,
    ],
    config,
    message: "cannot list merged activation PRs",
    env,
  });
  const items = parsePaginatedJsonArray(raw);
  if (!items) throw new TrackerError("cannot read merged activation PRs", 2);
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
    await execTracker(["git", "rev-parse", "--git-common-dir"], context, "cannot resolve git common dir")
  ).trim();
  if (!raw) throw new TrackerError("cannot resolve git common dir", 2);
  const common = isAbsolute(raw) ? raw : resolve(context.cwd, raw);
  return join(common, "superman", "claims");
}

export function resolvedNumbersBySlug(tickets: readonly BaseTicket[]): Map<string, Set<number>> {
  const openOrUnknown = new Set<string>();
  const resolved = new Map<string, Set<number>>();
  for (const ticket of tickets) {
    if (ticket.status.toLowerCase() !== "resolved") {
      openOrUnknown.add(`${ticket.slug}:${ticket.number}`);
    }
  }
  for (const ticket of tickets) {
    if (openOrUnknown.has(`${ticket.slug}:${ticket.number}`)) continue;
    const set = resolved.get(ticket.slug) ?? new Set<number>();
    set.add(ticket.number);
    resolved.set(ticket.slug, set);
  }
  return resolved;
}

function blockerSatisfied(
  blocker: string,
  resolvedNumbers: ReadonlySet<number>,
  mergedSpecs: ReadonlySet<string>,
): boolean {
  if (NUMERIC_BLOCKER.test(blocker)) return resolvedNumbers.has(Number(blocker));
  if (SPEC_BLOCKER.test(blocker)) return mergedSpecs.has(blocker);
  // Unknown, blank, or ambiguous prerequisites remain ineligible (spec §5.2, §5.3).
  return false;
}

export function unsatisfiedBlockers(
  blockers: readonly string[],
  resolvedNumbers: ReadonlySet<number>,
  mergedSpecs: ReadonlySet<string>,
): string[] {
  return blockers.filter((blocker) => !blockerSatisfied(blocker, resolvedNumbers, mergedSpecs));
}
