// `superman claim <ticket> [--release|--reclaim]` (spec §5.2). Atomically
// reserves one ticket in the clone's common Git metadata directory across
// worktrees without editing tracked Status lines.
import { closeSync, existsSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { loadConfigOrFail, type SupermanConfig } from "./config.ts";
import type { ExecHost } from "./exec.ts";
import {
  type ClaimRecord,
  currentHost,
  isClaimLive,
  paddedTicket,
  parseTicketId,
  readBaseTickets,
  readClaimFile,
  readOpenTicketPrs,
  resolveClaimsDir,
  type ToolContext,
  TrackerError,
} from "./tickets.ts";

export type ClaimOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  now?: () => number;
  ticket: string;
  release?: boolean;
  reclaim?: boolean;
};

export type ClaimResult = { code: 0 | 1 | 2; stdout: string; stderr: string };

function writeExclusive(path: string, record: ClaimRecord): boolean {
  try {
    const fd = openSync(path, "wx", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(record, null, 2)}\n`, undefined, "utf8");
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw new TrackerError(`cannot write claim file: ${(error as Error).message}`, 2);
  }
}

function describeHolder(path: string): string {
  const existing = readClaimFile(path);
  if (!existing) return "an unreadable claim record";
  return `pid ${existing.pid} on ${existing.hostname} (${existing.worktree}) since ${existing.claimedAt}`;
}

function removeStaleClaim(path: string, number: number, nowMs: number, env: Record<string, string | undefined>): void {
  const existing = readClaimFile(path);
  if (existing && isClaimLive(existing, env)) {
    throw new TrackerError(
      `ticket ${paddedTicket(number)} holds a live claim (pid ${existing.pid} on ${existing.hostname}); release it first`,
    );
  }
  const tombstone = `${path}.reclaiming-${process.pid}-${nowMs}`;
  try {
    renameSync(path, tombstone);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new TrackerError(`ticket ${paddedTicket(number)} is already claimed by ${describeHolder(path)}`);
    }
    throw new TrackerError(`cannot reclaim ticket ${paddedTicket(number)}: ${(error as Error).message}`, 2);
  }
  try {
    unlinkSync(tombstone);
  } catch {
    // Tombstone cleanup is best-effort after atomic rename.
  }
}

function releaseClaim(claimPath: string, number: number): string {
  if (!existsSync(claimPath)) throw new TrackerError(`ticket ${paddedTicket(number)} is not claimed`);
  try {
    unlinkSync(claimPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new TrackerError(`ticket ${paddedTicket(number)} is not claimed`);
    }
    throw new TrackerError(`cannot release ticket ${paddedTicket(number)}: ${(error as Error).message}`, 2);
  }
  return `claim: released ticket ${paddedTicket(number)}\n`;
}

function acquireClaim(claimPath: string, record: ClaimRecord, reclaim: boolean, env: ToolContext["env"]): string {
  const number = record.number;
  if (writeExclusive(claimPath, record)) {
    return `claim: reserved ticket ${paddedTicket(number)} (${claimPath})\n`;
  }
  if (!reclaim) {
    throw new TrackerError(
      `ticket ${paddedTicket(number)} is already claimed by ${describeHolder(claimPath)} (use --reclaim if stale)`,
    );
  }
  removeStaleClaim(claimPath, number, Date.parse(record.claimedAt), env);
  if (!writeExclusive(claimPath, record)) {
    throw new TrackerError(`ticket ${paddedTicket(number)} is already claimed by ${describeHolder(claimPath)}`);
  }
  return `claim: reclaimed ticket ${paddedTicket(number)} (${claimPath})\n`;
}

async function executeClaim(config: SupermanConfig, options: ClaimOptions, context: ToolContext): Promise<string> {
  const number = parseTicketId(options.ticket);
  if (number === undefined) throw new TrackerError(`ticket ${options.ticket} is not a ticket number`);
  const claimsDir = await resolveClaimsDir(context);
  const claimPath = join(claimsDir, `${paddedTicket(number)}.json`);
  if (options.release) return releaseClaim(claimPath, number);

  const baseTickets = await readBaseTickets(context, config);
  const baseTicket = baseTickets.find((entry) => entry.number === number);
  if (baseTicket && baseTicket.status.toLowerCase() === "resolved") {
    throw new TrackerError(`ticket ${paddedTicket(number)} is already resolved on origin/${config.forge.baseBranch}`);
  }
  const openPr = (await readOpenTicketPrs(context, config)).get(number);
  if (openPr) {
    throw new TrackerError(
      `ticket ${paddedTicket(number)} is already claimed by open PR #${openPr.number} (${openPr.headRefName})`,
    );
  }
  mkdirSync(claimsDir, { recursive: true });
  const nowMs = (options.now ?? Date.now)();
  const record: ClaimRecord = {
    schema: "superman.claim/1",
    number,
    ticket: baseTicket?.path ?? paddedTicket(number),
    brought: baseTicket === undefined,
    worktree: realpathSync(options.cwd),
    pid: process.pid,
    hostname: currentHost(context.env),
    claimedAt: new Date(nowMs).toISOString(),
  };
  return acquireClaim(claimPath, record, Boolean(options.reclaim), context.env);
}

export async function runClaim(options: ClaimOptions): Promise<ClaimResult> {
  const loaded = loadConfigOrFail(options.cwd);
  if (!loaded.ok) return loaded.failure;
  if (!options.host) return { code: 2, stdout: "", stderr: "claim: no exec host\n" };
  if (options.release && options.reclaim) {
    return { code: 2, stdout: "", stderr: "claim: --release and --reclaim cannot be combined\n" };
  }
  const context: ToolContext = {
    cwd: options.cwd,
    host: options.host,
    env: options.env ?? process.env,
  };
  try {
    return { code: 0, stdout: await executeClaim(loaded.config, options, context), stderr: "" };
  } catch (error) {
    if (error instanceof TrackerError) return { code: error.code, stdout: "", stderr: `claim: ${error.message}\n` };
    throw error;
  }
}
