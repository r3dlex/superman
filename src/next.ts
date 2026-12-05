// `superman next` (spec §5.2, §5.3, §5.4). Lists eligible tickets strictly
// from merged-base state, verifying numeric and named activation blockers and
// excluding clone-wide claims, open ticket PRs and brought tickets.
import { existsSync, readdirSync } from "node:fs";
import { loadConfigOrFail, type SupermanConfig } from "./config.ts";
import type { ExecHost } from "./exec.ts";
import {
  type BaseTicket,
  paddedTicket,
  readBaseTickets,
  readMergedSpecBranches,
  readOpenTicketPrs,
  resolveClaimsDir,
  type ToolContext,
  TrackerError,
} from "./tickets.ts";

export type NextOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
};

export type NextResult = { code: 0 | 1 | 2; stdout: string; stderr: string };

const NUMERIC_BLOCKER = /^\d+$/u;
const SPEC_BLOCKER = /^spec\/[A-Za-z0-9._-]+$/u;

function localClaimedNumbers(claimsDir: string): Set<number> {
  const claimed = new Set<number>();
  if (!existsSync(claimsDir)) return claimed;
  for (const entry of readdirSync(claimsDir)) {
    const match = /^(\d+)\.json$/u.exec(entry);
    if (match) claimed.add(Number(match[1]));
  }
  return claimed;
}

function blockerSatisfied(blocker: string, resolvedNumbers: Set<number>, mergedSpecs: Set<string>): boolean {
  if (NUMERIC_BLOCKER.test(blocker)) return resolvedNumbers.has(Number(blocker));
  if (SPEC_BLOCKER.test(blocker)) return mergedSpecs.has(blocker);
  // Unknown or ambiguous prerequisites remain ineligible (spec §5.2, §5.3).
  return false;
}

async function eligibleTickets(config: SupermanConfig, context: ToolContext): Promise<BaseTicket[]> {
  const claimsDir = await resolveClaimsDir(context);
  const tickets = await readBaseTickets(context, config);
  const openPrs = await readOpenTicketPrs(context, config);
  const claimed = localClaimedNumbers(claimsDir);
  const resolvedNumbers = new Set(
    tickets.filter((ticket) => ticket.status.toLowerCase() === "resolved").map((ticket) => ticket.number),
  );
  const needsSpecCheck = tickets.some((ticket) => {
    const status = ticket.status.toLowerCase();
    return status !== "resolved" && status !== "post-v0" && ticket.blockedBy.some((b) => SPEC_BLOCKER.test(b));
  });
  const mergedSpecs = needsSpecCheck ? await readMergedSpecBranches(context, config) : new Set<string>();
  return tickets.filter((ticket) => {
    const status = ticket.status.toLowerCase();
    if (status === "resolved" || status === "post-v0") return false;
    if (claimed.has(ticket.number) || openPrs.has(ticket.number)) return false;
    return ticket.blockedBy.every((blocker) => blockerSatisfied(blocker, resolvedNumbers, mergedSpecs));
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
