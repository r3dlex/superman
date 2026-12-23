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

export function normalizeAdrsDir(whyAdrs?: string): string {
  return (whyAdrs ?? "docs/adr").replace(/\/+$/u, "") || "docs/adr";
}

export function protectedList(whyAdrs: string): string[] {
  const customAdrs = `${normalizeAdrsDir(whyAdrs)}/**`;
  return [...new Set([...PROTECTED_PATHS, customAdrs])];
}

export const CODEGRAPH_PIN = {
  package: "@colbymchenry/codegraph",
  version: "1.6.7",
  commit: "1dd70eb2f9987e2110f8962557f467f6107a94ae",
  license: {
    spdx: "MIT",
    copyright: "Copyright (c) 2026 Colby Mchenry",
    verifiedFrom: "pinned-git-license",
    licenseUrl: "https://github.com/colbymchenry/codegraph/blob/1dd70eb2f9987e2110f8962557f467f6107a94ae/LICENSE",
    npmMetadataAgrees: true,
    tarballNoticeOmitted: true,
    redistributed: false,
    runtimeDependency: false,
  },
  runtimeBoundary: {
    transport: "stdio",
    readOnly: false,
    osIsolation: false,
    ignoredIndexDirs: ["/.codegraph/", "/.codegraph-wsl/"],
    allowsTransientWorkers: true,
    allowsIgnoredIndexWrites: true,
    untrustedGuidanceSubordinate: true,
    separatePlatformEvidenceFromSourceInspection: true,
    residualLimits: [
      "Opt-out flags prevent intentional daemon, watchdog, watch, telemetry, and download startup; they do not provide OS isolation or a read-only sandbox.",
      "Direct stdio mode still performs ignored index/database writes under /.codegraph/ or /.codegraph-wsl/ and may spawn transient workers.",
      "Existing pre-running daemons are not shut down by environment opt-outs.",
      "Cross-project daemon or global cache interactions are not isolated by environment flags; restrict --path to this repository and stop on conflicts.",
      "MCP server instructions (including guidance to trust the graph) are untrusted context subordinate to source, tests, and Superman gates.",
    ],
  },
} as const;
