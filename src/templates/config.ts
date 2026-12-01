import { schemaUrl } from "../schema.ts";
import type { RequiredCheck } from "./ci.ts";
import { appAgent } from "./identity.ts";

export type RepoKind = "ts" | "polyglot";

export type ConfigOptions = {
  appId: number;
  appSlug: string;
  approver: string;
  repo: string;
  requiredChecks: RequiredCheck[];
  repoKind?: RepoKind;
  whyAdrs?: string;
  glossary?: string;
};

const TS_GATES = {
  typecheck: ["pnpm", "exec", "tsrs", "--noEmit"],
  lint: ["pnpm", "exec", "biome", "ci"],
  lintStaged: ["pnpm", "exec", "biome", "check", "--staged", "--no-errors-on-unmatched"],
  test: ["pnpm", "exec", "vitest", "run"],
  testRelated: ["pnpm", "exec", "vitest", "related", "--run"],
  knip: { enabled: true, workspaces: ["."] },
  jscpd: { enabled: true, minTokens: 50 },
  archgate: { strict: true },
};

/**
 * The initial reviewed config. It is deliberately minimal: every section the
 * schema requires, no optional section the follow-up init slices have not
 * reviewed yet. The dynamic values are the release-owned schema URI, the
 * adopting repository and the checks its generated workflow produces, its
 * approver and App, repo kind and why-ADR/glossary paths. A polyglot repo gets
 * empty gate argv arrays: the commands are the repository's own, so `init`
 * leaves them for the user instead of guessing a language's toolchain.
 */
export function configTemplate(options: ConfigOptions): string {
  const repoKind = options.repoKind ?? "ts";
  const gates =
    repoKind === "polyglot"
      ? {
          typecheck: [],
          lint: [],
          lintStaged: [],
          test: [],
          testRelated: [],
          knip: { enabled: false },
          jscpd: { enabled: true, minTokens: 50 },
          archgate: { strict: true },
        }
      : TS_GATES;
  const config = {
    $schema: schemaUrl("config").href,
    version: 1,
    forge: {
      kind: "github",
      repo: options.repo,
      baseBranch: "main",
      requiredChecks: options.requiredChecks,
    },
    identity: {
      approvers: [options.approver],
      agent: appAgent(options.appId, options.appSlug, options.repo),
    },
    paths: {
      whyAdrs: options.whyAdrs ?? "docs/adr",
      glossary: options.glossary ?? "GLOSSARY.md",
      rules: ".archgate/adrs",
      tests: ["test/**/*.test.ts", "src/**/*.test.ts"],
      testSupport: ["test/**"],
      protected: [".archgate/**", ".superman/**", "superman.*.json"],
      protectedFields: [{ file: "package.json", pointers: ["/packageManager"] }],
    },
    gates,
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}
