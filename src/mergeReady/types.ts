import { asObject, nonEmptyText } from "../core/json.ts";
import { SHA_PATTERN } from "../forge.ts";

export const SLOW_JOB = "g6-slow";

export type NativePlatformId = "macos-arm64" | "linux-x64" | "linux-arm64";
export type AssetPlatformId = "darwin-arm64" | "linux-x64" | "linux-arm64";

export type RequiredCheckSpec = { workflow: string; job: string; app: string };

export type ForgeRunSummary = {
  id: number;
  path: string;
  head_branch: string;
  run_number: number;
  run_attempt: number;
};

export type ForgeJob = {
  id: number;
  name: string;
  conclusion: string | null;
  started_at: string;
  completed_at: string | null;
  run_attempt?: number;
  labels?: string[];
  runner_id?: number | null;
  runner_name?: string | null;
  runner_group_id?: number | null;
  runner_group_name?: string | null;
};

export type PairedJobReceipt = {
  workflow: string;
  check: RequiredCheckSpec;
  run: ForgeRunSummary;
  job: ForgeJob;
  artifact: string;
  receipt: Record<string, unknown>;
};

export type ShardJobEvidence = {
  job: ForgeJob;
  checkRunApp?: string;
};

export type ShardWorkflowEvidence = {
  workflow: string;
  repository: string;
  run: ForgeRunSummary;
  slowJobs: readonly ForgeJob[];
  shardJobs: readonly ShardJobEvidence[];
};

export type ShardRuntimeCandidate = {
  jobName: string;
  evaluatedSha: unknown;
  runtimeIdentity: unknown;
  platform?: NativePlatformId;
};

export type ShardTreeBlob = { path: string; size: number };

export type ShardTreeEvidence =
  | { status: "absent" }
  | { status: "loaded"; blobs: readonly ShardTreeBlob[]; temporalFiles: readonly string[] }
  | { status: "invalid"; reasons: readonly string[] };

export function jobRunAttempt(job: ForgeJob, run: ForgeRunSummary): number {
  return job.run_attempt ?? run.run_attempt;
}

export function claimsSlowJob(item: PairedJobReceipt): boolean {
  return (
    item.check.job === SLOW_JOB ||
    item.job.name === SLOW_JOB ||
    asObject(item.receipt.executionIdentity)?.job === SLOW_JOB
  );
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

export function isCommitSha(value: unknown): value is string {
  return typeof value === "string" && SHA_PATTERN.test(value);
}

export function isValidIso(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

export function platformOsArch(platform: NativePlatformId): { os: "macos" | "linux"; arch: "arm64" | "x64" } {
  return {
    os: platform === "macos-arm64" ? "macos" : "linux",
    arch: platform === "linux-x64" ? "x64" : "arm64",
  };
}

export function isNativePlatform(value: unknown): value is NativePlatformId {
  return value === "macos-arm64" || value === "linux-x64" || value === "linux-arm64";
}

export function toAssetPlatform(platform: NativePlatformId): AssetPlatformId {
  return platform === "macos-arm64" ? "darwin-arm64" : platform;
}

export function isPositiveInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

export function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    const text = nonEmptyText(item);
    if (!text) return undefined;
    out.push(text);
  }
  return out;
}

export function versionMajor(version: string): string {
  const clean = version.startsWith("v") ? version.slice(1) : version;
  return clean.split(".")[0];
}
