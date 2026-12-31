import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DiffCollection } from "../../src/affected/gitDiff.ts";
import { sha256Prefixed } from "../../src/affected/runtimeIdentity.ts";
import type { ChangedFile } from "../../src/affected/types.ts";
import { canonicalJson } from "../../src/canonicalJson.ts";
import type { SupermanConfig } from "../../src/config.ts";
import { configTemplate } from "../../src/templates/config.ts";

const SAFE_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "SystemRoot",
  "COMSPEC",
  "SUPERMAN_DENO_BIN",
  "SUPERMAN_NODE_BIN",
  "DENO_DIR",
] as const;

const AMBIENT_CI_ENV_PATTERN = /^(?:GIT_|GITHUB_|GH_|RUNNER_|SUPERMAN_)/u;
const AMBIENT_CI_ENV_KEYS = new Set(["HEAD_SHA", "BASE_SHA", "HEAD_REF", "BASE_REF", "CI", "TSRS_FAST"]);
const AMBIENT_PRESERVED_KEYS = new Set(["SUPERMAN_DENO_BIN", "SUPERMAN_NODE_BIN"]);

export const POISONED_AMBIENT_ENV: Readonly<Record<string, string>> = {
  HEAD_REF: "ticket/superman-v0-99",
  BASE_REF: "main",
  HEAD_SHA: "1".repeat(40),
  BASE_SHA: "0".repeat(40),
  GITHUB_HEAD_REF: "ticket/superman-v0-99",
  GITHUB_BASE_REF: "main",
  GITHUB_ACTIONS: "true",
  GITHUB_EVENT_NAME: "pull_request",
  GITHUB_EVENT_PATH: "/nonexistent/ambient-event.json",
  GITHUB_REF: "refs/pull/999/merge",
  GIT_DIR: "/nonexistent/ambient-git-dir",
  GIT_WORK_TREE: "/nonexistent/ambient-work-tree",
  GIT_INDEX_FILE: "/nonexistent/ambient-index",
  GIT_CONFIG_GLOBAL: "/nonexistent/ambient-gitconfig",
  CI: "true",
};

export async function withAmbientProcessEnv<T>(
  overrides: Readonly<Record<string, string | undefined>>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  try {
    for (const [key, value] of Object.entries(overrides)) {
      saved.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export async function withCleanAmbientProcessEnv<T>(fn: () => Promise<T> | T): Promise<T> {
  const saved = new Map<string, string | undefined>();
  try {
    for (const key of Object.keys(process.env)) {
      if (!AMBIENT_PRESERVED_KEYS.has(key) && (AMBIENT_CI_ENV_PATTERN.test(key) || AMBIENT_CI_ENV_KEYS.has(key))) {
        saved.set(key, process.env[key]);
        delete process.env[key];
      }
    }
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export function cleanAffectedEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const key of SAFE_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

export function writeValidSafetyLedger(root: string, config: SupermanConfig, updatedAt: string): void {
  mkdirSync(join(root, ".superman-ci"), { recursive: true });
  writeFileSync(
    join(root, ".superman-ci", "safety-ledger.json"),
    JSON.stringify({
      version: 1,
      repo: config.forge.repo,
      state: "on",
      updatedAt,
      selectionMissRate: 0,
      cacheQuarantines: [],
      ...(config.affected
        ? {
            policyHash: sha256Prefixed(canonicalJson(config.affected)),
            missResetAt: config.affected.missResetAt ?? null,
            cacheResetAt: config.affected.cache?.resetAt ?? null,
          }
        : {}),
    }),
  );
}

export const SYNC_GIT_TIMEOUT_MS = 300_000;
export const SYNC_GIT_KILL_SIGNAL: NodeJS.Signals = "SIGKILL";

export type SyncGitOptions = {
  timeoutMs?: number;
  killSignal?: NodeJS.Signals;
  env?: Record<string, string | undefined>;
  stdio?: "ignore" | "pipe" | ["ignore", "pipe", "pipe"];
};

export function runGitSync(cwd: string, args: readonly string[], options: SyncGitOptions = {}): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
    timeout: options.timeoutMs ?? SYNC_GIT_TIMEOUT_MS,
    killSignal: options.killSignal ?? SYNC_GIT_KILL_SIGNAL,
    env:
      options.env ??
      cleanAffectedEnv({
        GIT_AUTHOR_NAME: "Test Author",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test Author",
        GIT_COMMITTER_EMAIL: "test@example.com",
      }),
  });
}

export function spawnGitSync(cwd: string, args: readonly string[], options: SyncGitOptions = {}) {
  return spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
    timeout: options.timeoutMs ?? SYNC_GIT_TIMEOUT_MS,
    killSignal: options.killSignal ?? SYNC_GIT_KILL_SIGNAL,
    ...(options.env ? { env: options.env } : {}),
  });
}

export function gitIn(cwd: string, ...args: string[]): string;
export function gitIn(cwd: string, options: SyncGitOptions, ...args: string[]): string;
export function gitIn(cwd: string, first: string | SyncGitOptions, ...rest: string[]): string {
  const options = typeof first === "string" ? {} : first;
  const args = typeof first === "string" ? [first, ...rest] : rest;
  return runGitSync(cwd, args, options).trim();
}

const TEMPLATE_APP_IDENTITY = {
  appId: 42,
  appSlug: "acme-agent",
  approver: "octo",
  repo: "acme/widgets",
  requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
};

export function affectedTestConfig(overrides: Record<string, unknown> = {}): SupermanConfig {
  const config = JSON.parse(configTemplate(TEMPLATE_APP_IDENTITY)) as Record<string, unknown>;
  const affected = {
    enabled: true,
    providers: "auto",
    typecheck: { mode: "verified-projects" },
    global: [],
    links: [],
    globs: [],
    ignore: ["docs/**", ".scratch/**"],
    forceFull: [],
  };
  return { ...config, affected: { ...affected, ...overrides } } as unknown as SupermanConfig;
}

export function inMemoryDiff(changedFiles: ChangedFile[], files: readonly string[]): DiffCollection {
  const head = "2".repeat(40);
  return {
    base: "1".repeat(40),
    head,
    testedMergeSha: head,
    evaluatedSha: head,
    branch: "ticket/demo-01",
    baseBranchPush: false,
    staged: false,
    changedFiles,
    baseFiles: [...files],
    candidateFiles: [...files],
    evaluatedFiles: [...files],
    snapshotHash: `sha256-${"a".repeat(64)}`,
    readContent: async () => undefined,
    readBlob: async () => undefined,
  };
}
