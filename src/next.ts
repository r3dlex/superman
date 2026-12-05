// `superman next` (spec §5.2, §5.3, §5.4). Lists eligible tickets strictly
// from merged-base state, verifying numeric and named activation blockers per
// spec and excluding clone-wide claims, open ticket PRs, post-v0 and brought tickets.
import { existsSync, readdirSync } from "node:fs";
import { loadConfigOrFail, type SupermanConfig } from "./config.ts";
import type { ExecHost } from "./exec.ts";
import type { Http } from "./identity.ts";
import {
  type BaseTicket,
  paddedTicket,
  readBaseTickets,
  readMergedSpecBranches,
  readOpenTicketPrs,
  resolveClaimsDir,
  resolveForgeEnv,
  type ToolContext,
  TrackerError,
} from "./tickets.ts";

export type NextOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  http?: Http;
  now?: () => number;
};

export type NextResult = { code: 0 | 1 | 2; stdout: string; stderr: string };

const NUMERIC_BLOCKER = /^\d+$/u;
const SPEC_BLOCKER = /^spec\/[A-Za-z0-9._-]+$/u;
const OPEN_STATUSES = new Set(["blocked", "ready-for-agent"]);

function localClaimedNumbers(claimsDir: string): Set<number> {
  const claimed = new Set<number>();
  if (!existsSync(claimsDir)) return claimed;
  for (const entry of readdirSync(claimsDir)) {
    const match = /^(\d+)\.json$/u.exec(entry);
    if (match) claimed.add(Number(match[1]));
  }
  return claimed;
}

function resolvedNumbersBySlug(tickets: BaseTicket[]): Map<string, Set<number>> {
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

function blockerSatisfied(blocker: string, resolvedNumbers: Set<number>, mergedSpecs: Set<string>): boolean {
  if (NUMERIC_BLOCKER.test(blocker)) return resolvedNumbers.has(Number(blocker));
  if (SPEC_BLOCKER.test(blocker)) return mergedSpecs.has(blocker);
  // Unknown, blank, or ambiguous prerequisites remain ineligible (spec §5.2, §5.3).
  return false;
}

async function eligibleTickets(config: SupermanConfig, context: ToolContext): Promise<BaseTicket[]> {
  const claimsDir = await resolveClaimsDir(context);
  const tickets = await readBaseTickets(context, config);
  const ghEnv = await resolveForgeEnv(context, config);
  const openPrs = await readOpenTicketPrs(context, config, ghEnv);
  const openPrKeys = new Set(openPrs.map((pr) => `${pr.slug}:${pr.ticketNumber}`));
  const claimed = localClaimedNumbers(claimsDir);
  const resolvedBySlug = resolvedNumbersBySlug(tickets);
  const needsSpecCheck = tickets.some((ticket) => {
    if (!OPEN_STATUSES.has(ticket.status.toLowerCase()) || ticket.blockedBy === null) return false;
    return ticket.blockedBy.some((blocker) => SPEC_BLOCKER.test(blocker));
  });
  const mergedSpecs = needsSpecCheck ? await readMergedSpecBranches(context, config, ghEnv) : new Set<string>();
  return tickets.filter((ticket) => {
    if (!OPEN_STATUSES.has(ticket.status.toLowerCase())) return false;
    if (ticket.blockedBy === null) return false;
    if (claimed.has(ticket.number) || openPrKeys.has(`${ticket.slug}:${ticket.number}`)) return false;
    const slugResolved = resolvedBySlug.get(ticket.slug) ?? new Set<number>();
    return ticket.blockedBy.every((blocker) => blockerSatisfied(blocker, slugResolved, mergedSpecs));
  });
}

export async function runNext(options: NextOptions): Promise<NextResult> {
  const loaded = loadConfigOrFail(options.cwd);
  if (!loaded.ok) return loaded.failure;
  if (!options.host) return { code: 2, stdout: "", stderr: "next: no exec host\n" };
  const context: ToolContext = {
    cwd: options.cwd,
    host: options.host,
    env: options.env ?? process.env,
    http: options.http,
    now: options.now,
  };
  try {
    const eligible = await eligibleTickets(loaded.config, context);
    if (!eligible.length) return { code: 0, stdout: "next: no eligible tickets\n", stderr: "" };
    const lines = eligible.map((ticket) => `${paddedTicket(ticket.number)} ${ticket.path} — ${ticket.title}`);
    return { code: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
  } catch (error) {
    if (error instanceof TrackerError) return { code: error.code, stdout: "", stderr: `next: ${error.message}\n` };
    throw error;
  }
}
