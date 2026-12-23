import type { AffectedProviderName } from "../config.ts";
import type { MutationEngineConfigEntry } from "../gates/mutationEngine.ts";
import { normalizeAdrsDir, PROTECTED_PACKAGE_POINTERS, protectedList } from "../policy/defaults.ts";
import { schemaUrl } from "../schema.ts";
import type { RequiredCheck } from "./ci.ts";
import { commentGateConfig } from "./comments.ts";
import { appAgent } from "./identity.ts";

export { protectedList };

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
  mutationEngines?: readonly MutationEngineConfigEntry[];
  affectedProviders?: "auto" | AffectedProviderName[];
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
  comments: commentGateConfig(),
};

export function hasControlChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export function isSafeRepoPath(value: string): boolean {
  if (!value || value.trim() !== value || hasControlChar(value) || /["\\]/u.test(value) || value.startsWith("/")) {
    return false;
  }
  return !value.split("/").some((segment) => segment === "..");
}

function defaultAffectedConfig(providers: ConfigOptions["affectedProviders"]): Record<string, unknown> {
  return {
    enabled: false,
    providers: Array.isArray(providers) && providers.length > 0 ? [...providers] : "auto",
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
  };
}

export function configTemplate(options: ConfigOptions): string {
  const repoKind = options.repoKind ?? "ts";
  const gates =
    repoKind === "polyglot"
      ? {
          typecheck: [],
          lint: [],
          test: [],
          knip: { enabled: false },
          jscpd: { enabled: true, minTokens: 50 },
          ...(options.mutationEngines?.length
            ? { mutation: { enabled: true, engines: [...options.mutationEngines] } }
            : {}),
          archgate: { strict: true },
          comments: commentGateConfig(),
        }
      : TS_GATES;
  const whyAdrs = normalizeAdrsDir(options.whyAdrs);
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
      whyAdrs,
      glossary: options.glossary ?? "GLOSSARY.md",
      rules: ".archgate/adrs",
      tests: ["test/**/*.test.ts", "src/**/*.test.ts"],
      testSupport: ["test/**"],
      protected: protectedList(whyAdrs),
      protectedFields: [
        {
          file: "package.json",
          pointers: PROTECTED_PACKAGE_POINTERS,
        },
      ],
    },
    gates,
    affected: defaultAffectedConfig(options.affectedProviders),
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}
