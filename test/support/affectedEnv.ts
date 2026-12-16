import { execFileSync } from "node:child_process";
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
] as const;

/**
 * Builds an isolated child environment scrubbed of host CI, GitHub Actions,
 * Git override, and `TSRS_FAST` variables so tests behave identically locally
 * and inside GitHub Actions.
 */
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

/** Runs git with a scrubbed environment and deterministic test commit identity. */
export function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: cleanAffectedEnv({
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
    }),
  }).trim();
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
