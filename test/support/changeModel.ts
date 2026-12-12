import type { DiffCollection } from "../../src/affected/gitDiff.ts";
import type { ChangedFile } from "../../src/affected/types.ts";
import type { SupermanConfig } from "../../src/config.ts";
import { configTemplate } from "../../src/templates/config.ts";

/** An enabled `affected` block with every other option at a fixed test value, then `overrides`. */
export function affectedBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    providers: "auto",
    typecheck: { mode: "verified-projects" },
    global: [],
    links: [],
    globs: [],
    ignore: ["docs/**", ".scratch/**"],
    forceFull: [],
    missWindowPrs: 50,
    missResetAt: null,
    safetyLedgerMaxAgeHours: 48,
    cache: {
      local: false,
      actions: false,
      resetAt: null,
      remote: { url: null, bucketPrefix: "superman", publicKey: null },
    },
    deploy: {},
    ...overrides,
  };
}

/** A full typecheck in build mode: it compiles each project the root solution reaches under that project's own config. */
export const BUILD_TYPECHECK = ["pnpm", "exec", "tsrs", "-b"];

/** A solution-style root `tsconfig.json`: no files of its own and one reference per project directory. */
export function solutionTsconfig(...paths: string[]): string {
  return `${JSON.stringify({ files: [], references: paths.map((path) => ({ path })) })}\n`;
}

/** A generated `superman.config.json` with `affectedBlock(overrides)` as its `affected` block. */
export function affectedConfig(overrides: Record<string, unknown>): SupermanConfig {
  const config = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  config.affected = affectedBlock(overrides);
  return config as unknown as SupermanConfig;
}

const BASE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);

/**
 * An in-memory branch diff whose candidate tree is `files`; `readBlob` serves
 * candidate contents only at the head revision, like `git show <head>:<path>`.
 */
export function memoryDiff(changedFiles: ChangedFile[], files: Record<string, string>): DiffCollection {
  const paths = Object.keys(files).sort();
  return {
    base: BASE_SHA,
    head: HEAD_SHA,
    testedMergeSha: HEAD_SHA,
    evaluatedSha: HEAD_SHA,
    branch: "ticket/demo-13",
    baseBranchPush: false,
    staged: false,
    changedFiles,
    baseFiles: paths,
    candidateFiles: paths,
    evaluatedFiles: paths,
    snapshotHash: `sha256-${"a".repeat(64)}`,
    readContent: async (path) => files[path],
    readBlob: async (revision, path) => (revision === HEAD_SHA ? files[path] : undefined),
  };
}
