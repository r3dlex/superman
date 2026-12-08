// `superman claim <ticket> [--release|--reclaim]` (spec §5.2). Atomically
// reserves one ticket in the clone's common Git metadata directory across
// worktrees without editing tracked Status lines.
import { randomBytes } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type ClaimRecord,
  claimLiveness,
  currentHost,
  parseClaimRecord,
  parseReclaimLock,
  type ReclaimLockRecord,
  readClaimFile,
} from "./claimRecord.ts";
import { loadConfigOrFail, type SupermanConfig } from "./config.ts";
import type { ExecHost } from "./exec.ts";
import type { Http } from "./identity.ts";
import {
  type BaseTicket,
  baseTicketLocation,
  claimFilename,
  OPEN_STATUSES,
  paddedTicket,
  parseClaimFilename,
  parseTicketId,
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

export type ClaimFs = {
  writeExclusive(path: string, content: string): void;
  link(existingPath: string, newPath: string): void;
  readUtf8(path: string): string;
  rename(oldPath: string, newPath: string): void;
  unlink(path: string): void;
};

export const DEFAULT_CLAIM_FS: ClaimFs = {
  writeExclusive: (path, content) => writeFileSync(path, content, { flag: "wx", mode: 0o600 }),
  link: (existingPath, newPath) => linkSync(existingPath, newPath),
  readUtf8: (path) => readFileSync(path, "utf8"),
  rename: (oldPath, newPath) => renameSync(oldPath, newPath),
  unlink: (path) => unlinkSync(path),
};

export type ClaimOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  http?: Http;
  now?: () => number;
  fs?: ClaimFs;
  ticket: string;
  release?: boolean;
  reclaim?: boolean;
};

export type ClaimResult = { code: 0 | 1 | 2; stdout: string; stderr: string };

type LockContext = {
  claimPath: string;
  number: number;
  nowMs: number;
  env: Record<string, string | undefined>;
  fs: ClaimFs;
};

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function unlinkQuiet(path: string, fs: ClaimFs): void {
  try {
    fs.unlink(path);
  } catch {
    // Cleanup of temporary lock or tombstone files is best-effort.
  }
}

function writeFileAtomically(path: string, payload: string, fs: ClaimFs, errorLabel: string): boolean {
  const tempPath = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    fs.writeExclusive(tempPath, payload);
    fs.link(tempPath, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw new TrackerError(`${errorLabel}: ${(error as Error).message}`, 2);
  } finally {
    unlinkQuiet(tempPath, fs);
  }
}

function removeStaleFile(path: string, rawBefore: string, fs: ClaimFs, errorLabel: string): "removed" | "replaced" {
  const tombstone = `${path}.tombstone-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    fs.rename(path, tombstone);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "removed";
    throw new TrackerError(`${errorLabel}: ${(error as Error).message}`, 2);
  }
  const rawAfter = fs.readUtf8(tombstone);
  if (rawAfter !== rawBefore) {
    try {
      fs.link(tombstone, path);
    } catch {
      // Another worker already placed a newer file at path.
    }
    unlinkQuiet(tombstone, fs);
    return "replaced";
  }
  unlinkQuiet(tombstone, fs);
  return "removed";
}

function formatHolder(existing: ClaimRecord | undefined): string {
  if (!existing) return "an unreadable claim record";
  return `pid ${existing.pid} on ${existing.hostname} (${existing.worktree}) since ${existing.claimedAt}`;
}

function formatLockHolder(existing: ReclaimLockRecord | undefined): string {
  if (!existing) return "an unreadable reclaim lock";
  return `pid ${existing.pid} on ${existing.hostname} since ${existing.createdAt}`;
}

function describeHolder(path: string, fs: ClaimFs): string {
  return formatHolder(readClaimFile(path, fs.readUtf8));
}

type StaleEntryCheck<T extends { pid: number; hostname: string }> = {
  path: string;
  env: Record<string, string | undefined>;
  fs: ClaimFs;
  parse: (raw: string) => T | undefined;
  unreadableMessage: string;
  liveMessage: (record: T) => string;
  unknownMessage: (record: T | undefined) => string;
  removeErrorLabel: string;
  replacedMessage: () => string;
};

function inspectAndRemoveStaleEntry<T extends { pid: number; hostname: string }>(spec: StaleEntryCheck<T>): void {
  let rawBefore: string;
  try {
    rawBefore = spec.fs.readUtf8(spec.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new TrackerError(spec.unreadableMessage);
  }
  const existing = spec.parse(rawBefore);
  const state = claimLiveness(existing, spec.env);
  if (state === "unknown" || !existing) throw new TrackerError(spec.unknownMessage(existing));
  if (state === "live") throw new TrackerError(spec.liveMessage(existing));
  const removed = removeStaleFile(spec.path, rawBefore, spec.fs, spec.removeErrorLabel);
  if (removed === "replaced") throw new TrackerError(spec.replacedMessage());
}

function inspectAndRemoveStaleLock(lockPath: string, input: LockContext): void {
  const nn = paddedTicket(input.number);
  inspectAndRemoveStaleEntry({
    path: lockPath,
    env: input.env,
    fs: input.fs,
    parse: parseReclaimLock,
    unreadableMessage: `ticket ${nn} reclaim lock is unreadable`,
    liveMessage: (record) =>
      `ticket ${nn} is already being reclaimed or released by another worker (pid ${record.pid} on ${record.hostname})`,
    unknownMessage: (record) => `ticket ${nn} reclaim lock cannot be proven stale (${formatLockHolder(record)})`,
    removeErrorLabel: `cannot lock reclaim for ticket ${nn}`,
    replacedMessage: () => `ticket ${nn} is already being reclaimed or released by another worker`,
  });
}

function withReclaimLock<T>(input: LockContext, action: () => T): T {
  const { claimPath, number, nowMs, env, fs } = input;
  const lockPath = `${claimPath}.reclaim.lock`;
  const record: ReclaimLockRecord = {
    pid: process.pid,
    hostname: currentHost(env),
    createdAt: new Date(nowMs).toISOString(),
  };
  const payload = `${JSON.stringify(record, null, 2)}\n`;
  const errorLabel = `cannot lock reclaim for ticket ${paddedTicket(number)}`;
  if (!writeFileAtomically(lockPath, payload, fs, errorLabel)) {
    inspectAndRemoveStaleLock(lockPath, input);
    if (!writeFileAtomically(lockPath, payload, fs, errorLabel)) {
      throw new TrackerError(`ticket ${paddedTicket(number)} is already being reclaimed or released by another worker`);
    }
  }
  try {
    return action();
  } finally {
    unlinkQuiet(lockPath, fs);
  }
}

function inspectAndRemoveStaleClaim(input: LockContext): void {
  const nn = paddedTicket(input.number);
  inspectAndRemoveStaleEntry({
    path: input.claimPath,
    env: input.env,
    fs: input.fs,
    parse: parseClaimRecord,
    unreadableMessage: `ticket ${nn} claim is unreadable; release it explicitly with --release`,
    liveMessage: (record) =>
      `ticket ${nn} holds a live claim (pid ${record.pid} on ${record.hostname}); release it first`,
    unknownMessage: (record) =>
      `ticket ${nn} claim cannot be proven stale (${formatHolder(record)}); release it explicitly with --release`,
    removeErrorLabel: `cannot reclaim ticket ${nn}`,
    replacedMessage: () => `ticket ${nn} is already claimed by ${describeHolder(input.claimPath, input.fs)}`,
  });
}

function releaseClaim(input: LockContext): string {
  const { claimPath, number, fs } = input;
  return withReclaimLock(input, () => {
    try {
      fs.unlink(claimPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new TrackerError(`ticket ${paddedTicket(number)} is not claimed`);
      }
      throw new TrackerError(`cannot release ticket ${paddedTicket(number)}: ${(error as Error).message}`, 2);
    }
    return `claim: released ticket ${paddedTicket(number)}\n`;
  });
}

type AcquireInput = {
  claimPath: string;
  record: ClaimRecord;
  reclaim: boolean;
  nowMs: number;
  env: ToolContext["env"];
  fs: ClaimFs;
};

function acquireClaim(input: AcquireInput): string {
  const { claimPath, record, reclaim, nowMs, env, fs } = input;
  const number = record.number;
  const payload = `${JSON.stringify(record, null, 2)}\n`;
  if (writeFileAtomically(claimPath, payload, fs, "cannot write claim file")) {
    return `claim: reserved ticket ${paddedTicket(number)} (${claimPath})\n`;
  }
  if (!reclaim) {
    throw new TrackerError(
      `ticket ${paddedTicket(number)} is already claimed by ${describeHolder(claimPath, fs)} (use --reclaim if stale)`,
    );
  }
  const lockInput: LockContext = { claimPath, number, nowMs, env, fs };
  return withReclaimLock(lockInput, () => {
    inspectAndRemoveStaleClaim(lockInput);
    if (!writeFileAtomically(claimPath, payload, fs, "cannot write claim file")) {
      throw new TrackerError(`ticket ${paddedTicket(number)} is already claimed by ${describeHolder(claimPath, fs)}`);
    }
    return `claim: reclaimed ticket ${paddedTicket(number)} (${claimPath})\n`;
  });
}

function matchBaseTicket(baseTickets: BaseTicket[], requested: string, number: number): BaseTicket | undefined {
  const normalized = requested.replace(/^\.\//u, "");
  const matches = baseTickets.filter((entry) => entry.number === number);
  if (!matches.length) return undefined;
  if (!/^\d+$/u.test(normalized)) {
    const exact = normalized.includes("/")
      ? matches.filter((entry) => entry.path === normalized)
      : matches.filter((entry) => basenameOf(entry.path) === normalized);
    if (exact.length === 0) {
      throw new TrackerError(
        `ticket ${paddedTicket(number)} already exists on base as ${matches.map((item) => item.path).join(", ")}`,
      );
    }
    if (exact.length > 1) {
      throw new TrackerError(
        `ticket ${paddedTicket(number)} is ambiguous across specs: ${exact.map((item) => item.path).join(", ")}`,
      );
    }
    return exact[0];
  }
  if (matches.length > 1) {
    throw new TrackerError(
      `ticket ${paddedTicket(number)} is ambiguous across specs: ${matches.map((item) => item.path).join(", ")}`,
    );
  }
  return matches[0];
}

type ReleaseTargetInput = {
  claimsDir: string;
  requested: string;
  number: number;
  trackerRoot: string;
  fs: ClaimFs;
};

function selectSingleReleaseCandidate(
  claimsDir: string,
  candidates: string[],
  number: number,
  emptyResult: () => string,
): string {
  if (candidates.length === 0) return emptyResult();
  if (candidates.length === 1) return join(claimsDir, candidates[0] as string);
  throw new TrackerError(
    `ticket ${paddedTicket(number)} has active claims across multiple specs; pass the full ticket path to --release`,
  );
}

function resolveReleaseClaimPath(input: ReleaseTargetInput): string {
  const { claimsDir, requested, number, trackerRoot, fs } = input;
  const normalized = requested.replace(/^\.\//u, "");
  const broughtPath = join(claimsDir, claimFilename(number));
  const location = baseTicketLocation(normalized, trackerRoot);
  if (location) {
    const scopedPath = join(claimsDir, claimFilename(number, location.slug));
    return existsSync(scopedPath) ? scopedPath : broughtPath;
  }
  const candidates = existsSync(claimsDir)
    ? readdirSync(claimsDir).filter((entry) => parseClaimFilename(entry)?.number === number)
    : [];
  if (/^\d+$/u.test(normalized)) {
    return selectSingleReleaseCandidate(claimsDir, candidates, number, () => broughtPath);
  }
  const isPath = normalized.includes("/");
  const matched = candidates.filter((entry) => {
    const record = readClaimFile(join(claimsDir, entry), fs.readUtf8);
    if (!record) return false;
    return isPath ? record.ticket === normalized : basenameOf(record.ticket) === normalized;
  });
  return selectSingleReleaseCandidate(claimsDir, matched, number, () => {
    throw new TrackerError(`ticket ${paddedTicket(number)} is not claimed`);
  });
}

export function resolveHolderPid(ppid: number, pid: number): number {
  return ppid > 1 ? ppid : pid;
}

async function assertBaseTicketClaimable(
  baseTicket: BaseTicket,
  baseTickets: readonly BaseTicket[],
  config: SupermanConfig,
  context: ToolContext,
): Promise<Record<string, string | undefined> | undefined> {
  const nn = paddedTicket(baseTicket.number);
  const baseRef = `origin/${config.forge.baseBranch}`;
  const status = baseTicket.status.toLowerCase();
  if (status === "resolved") throw new TrackerError(`ticket ${nn} is already resolved on ${baseRef}`);
  if (status === "post-v0") throw new TrackerError(`ticket ${nn} is post-v0 on ${baseRef}`);
  if (!OPEN_STATUSES.has(status)) {
    const display = baseTicket.status || "(missing)";
    throw new TrackerError(`ticket ${nn} has unknown status "${display}" on ${baseRef}`);
  }
  if (baseTicket.blockedBy === null) {
    throw new TrackerError(`ticket ${nn} is missing a valid Blocked by field on ${baseRef}`);
  }
  const slugResolved = resolvedNumbersBySlug(baseTickets).get(baseTicket.slug) ?? new Set<number>();
  let ghEnv: Record<string, string | undefined> | undefined;
  let mergedSpecs: ReadonlySet<string> = new Set<string>();
  if (baseTicket.blockedBy.some((blocker) => SPEC_BLOCKER.test(blocker))) {
    ghEnv = await resolveForgeEnv(context, config);
    mergedSpecs = await readMergedSpecBranches(context, config, ghEnv);
  }
  const unsatisfied = unsatisfiedBlockers(baseTicket.blockedBy, slugResolved, mergedSpecs);
  if (unsatisfied.length) {
    const list = unsatisfied.map((blocker) => blocker || "(empty)").join(", ");
    throw new TrackerError(`ticket ${nn} is blocked by: ${list}`);
  }
  return ghEnv;
}

async function executeClaim(config: SupermanConfig, options: ClaimOptions, context: ToolContext): Promise<string> {
  const fs = options.fs ?? DEFAULT_CLAIM_FS;
  const number = parseTicketId(options.ticket);
  if (number === undefined) throw new TrackerError(`ticket ${options.ticket} is not a ticket number`);
  const claimsDir = await resolveClaimsDir(context);
  const nowMs = (options.now ?? Date.now)();
  if (options.release) {
    const trackerRoot = config.tracker?.root ?? ".scratch";
    const releasePath = resolveReleaseClaimPath({ claimsDir, requested: options.ticket, number, trackerRoot, fs });
    mkdirSync(claimsDir, { recursive: true });
    return releaseClaim({ claimPath: releasePath, number, nowMs, env: context.env, fs });
  }

  const baseTickets = await readBaseTickets(context, config);
  const baseTicket = matchBaseTicket(baseTickets, options.ticket, number);
  const ghEnv = baseTicket ? await assertBaseTicketClaimable(baseTicket, baseTickets, config, context) : undefined;
  const openPr = (await readOpenTicketPrs(context, config, ghEnv)).find(
    (pr) => pr.ticketNumber === number && (!baseTicket || pr.slug === baseTicket.slug),
  );
  if (openPr) {
    throw new TrackerError(
      `ticket ${paddedTicket(number)} is already claimed by open PR #${openPr.number} (${openPr.headRefName})`,
    );
  }
  mkdirSync(claimsDir, { recursive: true });
  const claimPath = join(claimsDir, claimFilename(number, baseTicket?.slug));
  const record: ClaimRecord = {
    schema: "superman.claim/1",
    number,
    ticket: baseTicket?.path ?? paddedTicket(number),
    brought: baseTicket === undefined,
    worktree: realpathSync(options.cwd),
    pid: resolveHolderPid(process.ppid, process.pid),
    hostname: currentHost(context.env),
    claimedAt: new Date(nowMs).toISOString(),
  };
  return acquireClaim({ claimPath, record, reclaim: Boolean(options.reclaim), nowMs, env: context.env, fs });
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
    http: options.http,
    now: options.now,
  };
  try {
    return { code: 0, stdout: await executeClaim(loaded.config, options, context), stderr: "" };
  } catch (error) {
    if (error instanceof TrackerError) return { code: error.code, stdout: "", stderr: `claim: ${error.message}\n` };
    throw error;
  }
}
