// `superman claim <ticket> [--release|--reclaim]` (spec §5.2). Atomically
// reserves one ticket in the clone's common Git metadata directory across
// worktrees without editing tracked Status lines.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { loadConfigOrFail, type SupermanConfig } from "./config.ts";
import type { ExecHost } from "./exec.ts";
import {
  type BaseTicket,
  type ClaimRecord,
  claimLiveness,
  currentHost,
  paddedTicket,
  parseClaimRecord,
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

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Cleanup of temporary lock or tombstone files is best-effort.
  }
}

function writeClaimAtomically(path: string, record: ClaimRecord): boolean {
  const payload = `${JSON.stringify(record, null, 2)}\n`;
  const tempPath = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    const fd = openSync(tempPath, "wx", 0o600);
    try {
      writeSync(fd, payload, undefined, "utf8");
    } finally {
      closeSync(fd);
    }
    linkSync(tempPath, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw new TrackerError(`cannot write claim file: ${(error as Error).message}`, 2);
  } finally {
    unlinkQuiet(tempPath);
  }
}

function describeHolder(path: string): string {
  const existing = readClaimFile(path);
  if (!existing) return "an unreadable claim record";
  return `pid ${existing.pid} on ${existing.hostname} (${existing.worktree}) since ${existing.claimedAt}`;
}

function withReclaimLock<T>(claimPath: string, number: number, action: () => T): T {
  const lockPath = `${claimPath}.reclaim.lock`;
  let fd: number;
  try {
    fd = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new TrackerError(`ticket ${paddedTicket(number)} is already being reclaimed by another worker`);
    }
    throw new TrackerError(`cannot lock reclaim for ticket ${paddedTicket(number)}: ${(error as Error).message}`, 2);
  }
  closeSync(fd);
  try {
    return action();
  } finally {
    unlinkQuiet(lockPath);
  }
}

function inspectAndRemoveStale(
  claimPath: string,
  number: number,
  nowMs: number,
  env: Record<string, string | undefined>,
): void {
  let rawBefore: string;
  try {
    rawBefore = readFileSync(claimPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new TrackerError(`ticket ${paddedTicket(number)} claim is unreadable; release it explicitly with --release`);
  }
  const existing = parseClaimRecord(rawBefore);
  const state = claimLiveness(existing, env);
  if (state === "live" && existing) {
    throw new TrackerError(
      `ticket ${paddedTicket(number)} holds a live claim (pid ${existing.pid} on ${existing.hostname}); release it first`,
    );
  }
  if (state === "unknown") {
    throw new TrackerError(
      `ticket ${paddedTicket(number)} claim cannot be proven stale (${describeHolder(claimPath)}); release it explicitly with --release`,
    );
  }
  const tombstone = `${claimPath}.tombstone-${process.pid}-${nowMs}`;
  try {
    renameSync(claimPath, tombstone);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new TrackerError(`cannot reclaim ticket ${paddedTicket(number)}: ${(error as Error).message}`, 2);
  }
  const rawAfter = readFileSync(tombstone, "utf8");
  if (rawAfter !== rawBefore) {
    try {
      linkSync(tombstone, claimPath);
    } catch {
      // Another worker already placed a claim at claimPath.
    }
    unlinkQuiet(tombstone);
    throw new TrackerError(`ticket ${paddedTicket(number)} is already claimed by ${describeHolder(claimPath)}`);
  }
  unlinkQuiet(tombstone);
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
  if (writeClaimAtomically(claimPath, record)) {
    return `claim: reserved ticket ${paddedTicket(number)} (${claimPath})\n`;
  }
  if (!reclaim) {
    throw new TrackerError(
      `ticket ${paddedTicket(number)} is already claimed by ${describeHolder(claimPath)} (use --reclaim if stale)`,
    );
  }
  return withReclaimLock(claimPath, number, () => {
    inspectAndRemoveStale(claimPath, number, Date.parse(record.claimedAt), env);
    if (!writeClaimAtomically(claimPath, record)) {
      throw new TrackerError(`ticket ${paddedTicket(number)} is already claimed by ${describeHolder(claimPath)}`);
    }
    return `claim: reclaimed ticket ${paddedTicket(number)} (${claimPath})\n`;
  });
}

function matchBaseTicket(baseTickets: BaseTicket[], requested: string, number: number): BaseTicket | undefined {
  const normalized = requested.replace(/^\.\//u, "");
  const isPath = normalized.includes("/");
  const matches = baseTickets.filter((entry) => entry.number === number);
  if (!matches.length) return undefined;
  if (isPath) {
    const exact = matches.find((entry) => entry.path === normalized);
    if (!exact) {
      throw new TrackerError(
        `ticket ${paddedTicket(number)} already exists on base as ${matches.map((item) => item.path).join(", ")}`,
      );
    }
    return exact;
  }
  if (matches.length > 1) {
    throw new TrackerError(
      `ticket ${paddedTicket(number)} is ambiguous across specs: ${matches.map((item) => item.path).join(", ")}`,
    );
  }
  return matches[0];
}

function holderPid(): number {
  return process.ppid > 1 ? process.ppid : process.pid;
}

async function executeClaim(config: SupermanConfig, options: ClaimOptions, context: ToolContext): Promise<string> {
  const number = parseTicketId(options.ticket);
  if (number === undefined) throw new TrackerError(`ticket ${options.ticket} is not a ticket number`);
  const claimsDir = await resolveClaimsDir(context);
  const claimPath = join(claimsDir, `${paddedTicket(number)}.json`);
  if (options.release) return releaseClaim(claimPath, number);

  const baseTickets = await readBaseTickets(context, config);
  const baseTicket = matchBaseTicket(baseTickets, options.ticket, number);
  if (baseTicket) {
    const status = baseTicket.status.toLowerCase();
    if (status === "resolved") {
      throw new TrackerError(`ticket ${paddedTicket(number)} is already resolved on origin/${config.forge.baseBranch}`);
    }
    if (status === "post-v0") {
      throw new TrackerError(`ticket ${paddedTicket(number)} is post-v0 on origin/${config.forge.baseBranch}`);
    }
  }
  const openPr = (await readOpenTicketPrs(context, config)).find((pr) => pr.ticketNumber === number);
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
    pid: holderPid(),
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
