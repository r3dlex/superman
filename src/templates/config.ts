import type { AffectedProviderName } from "../config.ts";
import type { MutationEngineConfigEntry } from "../gates/mutationEngine.ts";
import { schemaUrl } from "../schema.ts";
import type { RequiredCheck } from "./ci.ts";
import { commentGateConfig } from "./comments.ts";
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

const PROTECTED_PATHS = [
  ".archgate/**",
  "docs/adr/**",
  ".claude/settings.json",
  "superman.lock.json",
  "superman.*.json",
  ".github/workflows/**",
  ".github/hooks/**",
  "CODEOWNERS",
  ".superman/**",
  ".superman/vault/vault.json",
  ".superman/vault/raw/**",
  "biome.json",
  "biome.jsonc",
  "lefthook*",
  ".lefthook*",
  ".config/lefthook*",
  ".config/lefthook/**",
  ".npmrc",
  "**/.pnpmfile.*",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  "**/.gitignore",
  ".mcp.json",
  ".codex/config.toml",
  "opencode.json",
  "opencode.jsonc",
  "**/tsconfig*.json",
  "**/vitest.config.*",
  "**/stryker.config.*",
  "**/knip.json",
  "**/knip.jsonc",
  "**/.jscpd.json",
  "**/deno.json",
  "**/deno.jsonc",
  "**/deno.lock",
  "**/import_map*.json",
  ".deno-version",
  ".claude-plugin/**",
  ".codex-plugin/**",
  ".agents/plugins/**",
] as const;

const LIFECYCLE_SCRIPTS = [
  "preinstall",
  "install",
  "postinstall",
  "preprepare",
  "prepare",
  "postprepare",
  "prepublish",
  "prepublishOnly",
  "publish",
  "postpublish",
  "prepack",
  "postpack",
  "dependencies",
] as const;

const GATE_TOOL_PACKAGES = [
  "archgate",
  "tsrs",
  "typescript",
  "@biomejs~1biome",
  "vitest",
  "c8",
  "@vitest~1coverage-v8",
  "knip",
  "jscpd",
  "@stryker-mutator~1core",
  "@stryker-mutator~1vitest-runner",
  "lefthook",
  "@types~1node",
] as const;

const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;

export const PROTECTED_PACKAGE_POINTERS = [
  "/packageManager",
  "/engines/node",
  "/engines/deno",
  "/bin",
  "/main",
  "/exports",
  "/imports",
  "/files",
  "/pnpm",
  "/overrides",
  "/resolutions",
  "/knip",
  "/scripts/coverage",
  ...LIFECYCLE_SCRIPTS.map((script) => `/scripts/${script}`),
  ...DEPENDENCY_SECTIONS.flatMap((section) => GATE_TOOL_PACKAGES.map((pkg) => `/${section}/${pkg}`)),
];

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

export function normalizeAdrsDir(whyAdrs?: string): string {
  return (whyAdrs ?? "docs/adr").replace(/\/+$/u, "") || "docs/adr";
}

export function protectedList(whyAdrs: string): string[] {
  const customAdrs = `${normalizeAdrsDir(whyAdrs)}/**`;
  return [...new Set([...PROTECTED_PATHS, customAdrs])];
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
