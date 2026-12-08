// `superman next` (spec §5.2, §5.3, §5.4). Lists eligible tickets strictly
// from merged-base state, verifying numeric and named activation blockers per
// spec and excluding clone-wide claims, open ticket PRs, post-v0 and brought tickets.
import { existsSync, readdirSync } from "node:fs";
import { loadConfigOrFail, type SupermanConfig } from "./config.ts";
import type { ExecHost } from "./exec.ts";
import type { Http } from "./identity.ts";
import {
  type BaseTicket,
  OPEN_STATUSES,
  paddedTicket,
  parseClaimFilename,
  readBaseTickets,
  readMergedSpecBranches,
  readOpenTicketPrs,
  resolveClaimsDir,
  resolvedNumbersBySlug,
  resolveForgeEnv,
  SPEC_BLOCKER,
  type ToolContext,
  TrackerError,
  unsatisfiedBlockers,
} from "./tickets.ts";

export type NextOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  http?: Http;
  now?: () => number;
};

export type NextResult = { code: 0 | 1 | 2; stdout: string; stderr: string };

function localClaims(claimsDir: string): { scoped: Set<string>; unscoped: Set<number> } {
  const scoped = new Set<string>();
  const unscoped = new Set<number>();
  if (!existsSync(claimsDir)) return { scoped, unscoped };
  for (const entry of readdirSync(claimsDir)) {
    const parsed = parseClaimFilename(entry);
    if (!parsed) continue;
    if (parsed.slug) scoped.add(`${parsed.slug}:${parsed.number}`);
    else unscoped.add(parsed.number);
  }
  return { scoped, unscoped };
}

async function eligibleTickets(config: SupermanConfig, context: ToolContext): Promise<BaseTicket[]> {
  const claimsDir = await resolveClaimsDir(context);
  const tickets = await readBaseTickets(context, config);
  const ghEnv = await resolveForgeEnv(context, config);
  const openPrs = await readOpenTicketPrs(context, config, ghEnv);
  const openPrKeys = new Set(openPrs.map((pr) => `${pr.slug}:${pr.ticketNumber}`));
  const claimed = localClaims(claimsDir);
  const resolvedBySlug = resolvedNumbersBySlug(tickets);
  const needsSpecCheck = tickets.some((ticket) => {
    if (!OPEN_STATUSES.has(ticket.status.toLowerCase()) || ticket.blockedBy === null) return false;
    return ticket.blockedBy.some((blocker) => SPEC_BLOCKER.test(blocker));
  });
  const mergedSpecs = needsSpecCheck ? await readMergedSpecBranches(context, config, ghEnv) : new Set<string>();
  return tickets.filter((ticket) => {
    if (!OPEN_STATUSES.has(ticket.status.toLowerCase())) return false;
    if (ticket.blockedBy === null) return false;
    const key = `${ticket.slug}:${ticket.number}`;
    if (claimed.scoped.has(key) || claimed.unscoped.has(ticket.number) || openPrKeys.has(key)) return false;
    const slugResolved = resolvedBySlug.get(ticket.slug) ?? new Set<number>();
    return !unsatisfiedBlockers(ticket.blockedBy, slugResolved, mergedSpecs).length;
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
