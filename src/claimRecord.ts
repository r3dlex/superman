// Claim-record and reclaim-lock JSON validation plus POSIX PID liveness
// checks for `superman claim` (spec §5.2).
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { asObject } from "./json.ts";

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

export type ReclaimLockRecord = {
  pid: number;
  hostname: string;
  createdAt: string;
};

export type ClaimLiveness = "live" | "stale" | "unknown";

function isPositiveSafeInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Malformed JSON leaves `parsed` undefined and returns undefined below.
  }
  return asObject(parsed);
}

export function parseClaimRecord(raw: string): ClaimRecord | undefined {
  const parsed = parseJsonObject(raw);
  if (!parsed) return undefined;
  if (
    parsed.schema !== "superman.claim/1" ||
    !isPositiveSafeInt(parsed.number) ||
    typeof parsed.ticket !== "string" ||
    typeof parsed.brought !== "boolean" ||
    typeof parsed.worktree !== "string" ||
    !isPositiveSafeInt(parsed.pid) ||
    typeof parsed.hostname !== "string" ||
    !parsed.hostname ||
    typeof parsed.claimedAt !== "string"
  ) {
    return undefined;
  }
  return parsed as ClaimRecord;
}

export function parseReclaimLock(raw: string): ReclaimLockRecord | undefined {
  const parsed = parseJsonObject(raw);
  if (!parsed) return undefined;
  if (
    !isPositiveSafeInt(parsed.pid) ||
    typeof parsed.hostname !== "string" ||
    !parsed.hostname ||
    typeof parsed.createdAt !== "string" ||
    !parsed.createdAt
  ) {
    return undefined;
  }
  return { pid: parsed.pid, hostname: parsed.hostname, createdAt: parsed.createdAt };
}

export function readClaimFile(
  path: string,
  readUtf8: (target: string) => string = (target) => readFileSync(target, "utf8"),
): ClaimRecord | undefined {
  try {
    return parseClaimRecord(readUtf8(path));
  } catch {
    // Missing or unreadable claim files return undefined.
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
  record: { pid: number; hostname: string } | undefined,
  env: Record<string, string | undefined> = process.env,
  signal: (target: number) => void = (pid) => process.kill(pid, 0),
): ClaimLiveness {
  if (!record) return "unknown";
  if (record.hostname !== currentHost(env)) return "unknown";
  return isPidAlive(record.pid, signal) ? "live" : "stale";
}
