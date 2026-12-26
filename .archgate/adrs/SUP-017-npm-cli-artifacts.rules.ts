/// <reference path="../rules.d.ts" />

const STABLE_SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const EXPECTED_LAUNCHER_FILES = ["LICENSE", "README.md", "bin/superman.mjs"] as const;
const EXPECTED_LAUNCHER_ENTRIES = ["LICENSE", "README.md", "bin/superman.mjs", "package.json"] as const;
const EXPECTED_PLATFORM_PACKAGES = [
  "superman-ai-darwin-arm64",
  "superman-ai-linux-arm64",
  "superman-ai-linux-x64",
] as const;
const EXPECTED_DENO_EXCLUDED = ["package.json", "bin/superman.mjs"] as const;
const REQUIRED_DISTRIBUTION_CHANNELS = ["github-release-source", "github-release-binary", "npm-cli"] as const;

const EXPECTED_NPM_TOP_FLAGS = {
  schema: "superman.npm-packages/1",
  provenanceManifestTemplate: "superman-{version}-npm-packages.json",
  publicationAuthorityGranted: false,
  oidcTrustedPublishingRequired: true,
  forbidLifecycleScripts: true,
  forbidRuntimeDownloads: true,
  forbidRuntimeDependencies: true,
  denoBundleExcludedEntries: EXPECTED_DENO_EXCLUDED,
} as const;

const FORBIDDEN_NPM_SCRIPTS = [
  "preinstall",
  "install",
  "postinstall",
  "preuninstall",
  "uninstall",
  "postuninstall",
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

function npmTargetSpec(platform: string, os: string, cpu: string, libc?: string): Record<string, unknown> {
  const packageName = `superman-ai-${platform}`;
  return {
    platform,
    packageName,
    tarballNameTemplate: `${packageName}-{version}.tgz`,
    os: [os],
    cpu: [cpu],
    ...(libc ? { libc: [libc] } : {}),
  };
}

const EXPECTED_NPM_TARGETS = [
  npmTargetSpec("darwin-arm64", "darwin", "arm64"),
  npmTargetSpec("linux-x64", "linux", "x64", "glibc"),
  npmTargetSpec("linux-arm64", "linux", "arm64", "glibc"),
];

const NPM_MODULE_FILES = new Set(["src/templates/npmLauncher.ts", "src/release/npmPackages.ts"]);
const NETWORK_API_PATTERN =
  /(?:["'](?:node:)?(?:https?|net|tls|dns|dgram)["']|\b(?:fetch|XMLHttpRequest|WebSocket)\s*\()/u;
const SHELL_SPAWN_PATTERN =
  /(?:(?:\bchild_process\s*\.\s*|(?<![.\w]))(?:exec|execSync|execFile|execFileSync|fork)\s*\(|\bspawn(?:Sync)?\s*\(\s*["'`](?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash|ksh|cmd(?:\.exe)?)\b)/u;
const AUTHORITY_OR_SCRIPT_PATTERN =
  /(?:\b(?:preinstall|postinstall|prepublish|prepublishOnly|postpublish|prepack|postpack)\s*:|\bpublicationAuthorityGranted\s*:\s*true\b|\boidcTrustedPublishingRequired\s*:\s*false\b)/u;

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function sameJson(actual: unknown, expected: unknown): boolean {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function report(ctx: RuleContext, file: string, message: string, line?: number): void {
  ctx.report.violation({
    message,
    file,
    ...(line !== undefined ? { line } : {}),
    fix: "Align npm CLI package metadata, allowlist and launcher artifacts with ADR 0027",
  });
}

async function readOptionalPluginVersion(ctx: RuleContext): Promise<string | undefined> {
  try {
    const parsed = asObject(JSON.parse(await ctx.readFile("plugin.json")));
    return typeof parsed?.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

function checkLauncherIdentityAndExports(ctx: RuleContext, pkg: Record<string, unknown>): void {
  if (pkg.name !== "superman-ai") report(ctx, "package.json", 'package.json name must be "superman-ai"');
  if (Object.hasOwn(pkg, "private")) {
    report(ctx, "package.json", "package.json must omit private on the publishable superman-ai launcher manifest");
  }
  if (pkg.license !== "MIT") report(ctx, "package.json", 'package.json license must be "MIT"');
  if (pkg.type !== "module") report(ctx, "package.json", 'package.json type must be "module"');
  if (!sameJson(pkg.author, { name: "r3dlex" })) {
    report(ctx, "package.json", 'package.json author must be { "name": "r3dlex" }');
  }
  if (asObject(pkg.engines)?.node !== ">=26") {
    report(ctx, "package.json", 'package.json engines.node must be ">=26"');
  }
  if (!sameJson(pkg.bin, { superman: "bin/superman.mjs" })) {
    report(ctx, "package.json", 'package.json bin must be { "superman": "bin/superman.mjs" }');
  }
  if (!sameJson(pkg.exports, { "./package.json": "./package.json" })) {
    report(ctx, "package.json", 'package.json exports must be { "./package.json": "./package.json" }');
  }
  if (!sameJson(pkg.files, EXPECTED_LAUNCHER_FILES)) {
    report(ctx, "package.json", 'package.json files must be ["LICENSE", "README.md", "bin/superman.mjs"]');
  }
  if (Object.hasOwn(pkg, "main") || Object.hasOwn(pkg, "imports")) {
    report(ctx, "package.json", "package.json must not declare main or imports on the CLI-only npm launcher");
  }
  if (!sameJson(pkg.publishConfig, { access: "public", provenance: true })) {
    report(ctx, "package.json", 'package.json publishConfig must be { "access": "public", "provenance": true }');
  }
}

function checkLauncherDependencyFields(ctx: RuleContext, pkg: Record<string, unknown>): void {
  if (Object.hasOwn(pkg, "optionalDependencies")) {
    report(
      ctx,
      "package.json",
      "package.json must omit optionalDependencies on the repository manifest (platform optionalDependencies are generated only in assembled npm release manifests)",
    );
  }
  if (Object.hasOwn(pkg, "peerDependencies")) {
    report(ctx, "package.json", "package.json must omit peerDependencies on the repository manifest");
  }
  if (pkg.dependencies !== undefined && !sameJson(pkg.dependencies, {})) {
    report(ctx, "package.json", "package.json dependencies must be omitted or empty {}");
  }
}

function checkLauncherVersionAndScripts(
  ctx: RuleContext,
  pkg: Record<string, unknown>,
  canonicalVersion: string | undefined,
): void {
  const version = typeof pkg.version === "string" && STABLE_SEMVER.test(pkg.version) ? pkg.version : undefined;
  if (!version) {
    report(ctx, "package.json", "package.json version must be a stable X.Y.Z SemVer string");
  } else if (canonicalVersion !== undefined && version !== canonicalVersion) {
    report(
      ctx,
      "package.json",
      `package.json version "${version}" disagrees with canonical plugin.json version "${canonicalVersion}"`,
    );
  }
  if (pkg.scripts === undefined) return;
  const scriptsObj = asObject(pkg.scripts);
  if (!scriptsObj) {
    report(ctx, "package.json", "package.json scripts must be a JSON object when present");
    return;
  }
  for (const script of FORBIDDEN_NPM_SCRIPTS) {
    if (Object.hasOwn(scriptsObj, script)) {
      report(ctx, "package.json", `package.json scripts.${script} is forbidden (no install or lifecycle hooks)`);
    }
  }
}

function checkReleaseDistributionAndExclusions(ctx: RuleContext, manifest: Record<string, unknown>): void {
  const dist = asObject(manifest.distribution);
  const channels = Array.isArray(dist?.channels) ? dist.channels : [];
  const channelsValid = REQUIRED_DISTRIBUTION_CHANNELS.every((channel) => channels.includes(channel));
  if (!channelsValid || dist?.jsrDistribution !== false || dist?.nodeFallback !== false) {
    report(
      ctx,
      ".superman/release/manifest.json",
      "distribution must include github-release-source, github-release-binary and npm-cli with jsrDistribution: false and nodeFallback: false",
    );
  }
  const forbidden = asObject(manifest.allowlist)?.forbiddenExclusions;
  if (!Array.isArray(forbidden) || !forbidden.includes("package.json")) {
    report(ctx, ".superman/release/manifest.json", "allowlist.forbiddenExclusions must exclude package.json");
  }
}

function checkReleaseNpmPackagesBlock(ctx: RuleContext, npmPackages: Record<string, unknown> | undefined): void {
  if (!npmPackages) {
    report(ctx, ".superman/release/manifest.json", "release manifest must declare top-level npmPackages policy");
    return;
  }
  const actualTopFlags = Object.fromEntries(Object.keys(EXPECTED_NPM_TOP_FLAGS).map((key) => [key, npmPackages[key]]));
  if (!sameJson(actualTopFlags, EXPECTED_NPM_TOP_FLAGS)) {
    report(
      ctx,
      ".superman/release/manifest.json",
      "npmPackages top-level schema, provenance, OIDC/no-authority flags, or denoBundleExcludedEntries are invalid",
    );
  }
  const expectedLauncher = {
    packageName: "superman-ai",
    tarballNameTemplate: "superman-ai-{version}.tgz",
    bin: { superman: "bin/superman.mjs" },
    exports: { "./package.json": "./package.json" },
    files: EXPECTED_LAUNCHER_FILES,
    exactEntries: EXPECTED_LAUNCHER_ENTRIES,
    minNodeMajor: 26,
    publishConfig: { access: "public", provenance: true },
    optionalDependencies: EXPECTED_PLATFORM_PACKAGES,
  };
  if (!sameJson(npmPackages.launcher, expectedLauncher)) {
    report(
      ctx,
      ".superman/release/manifest.json",
      "npmPackages.launcher does not match the reviewed superman-ai launcher allowlist",
    );
  }
  const expectedPlatforms = {
    binaryPath: "superman",
    inheritsPlatformArchiveAllowlist: true,
    exports: { "./package.json": "./package.json" },
    publishConfig: { access: "public", provenance: true },
    targets: EXPECTED_NPM_TARGETS,
  };
  if (!sameJson(npmPackages.platformPackages, expectedPlatforms)) {
    report(
      ctx,
      ".superman/release/manifest.json",
      "npmPackages.platformPackages does not match the reviewed three-platform binary allowlist",
    );
  }
}

export default {
  rules: {
    "publishable-launcher-manifest": {
      description:
        "package.json declares the reviewed publishable superman-ai CLI launcher metadata without runtime or optional dependencies",
      async check(ctx) {
        if (!ctx.scopedFiles.includes("package.json")) return;
        const pkg = asObject(await ctx.readJSON("package.json"));
        if (!pkg) {
          report(ctx, "package.json", "package.json must be a JSON object");
          return;
        }
        const canonicalVersion = await readOptionalPluginVersion(ctx);
        checkLauncherIdentityAndExports(ctx, pkg);
        checkLauncherDependencyFields(ctx, pkg);
        checkLauncherVersionAndScripts(ctx, pkg, canonicalVersion);
      },
    },
    "npm-launcher-safety": {
      description: "npm launcher template and package assembly contain no network downloads, shell spawns or scripts",
      async check(ctx) {
        for (const file of ctx.scopedFiles) {
          if (!NPM_MODULE_FILES.has(file)) continue;
          for (const hit of await ctx.grep(file, NETWORK_API_PATTERN)) {
            report(ctx, hit.file, "Runtime download or network API is forbidden in npm CLI modules", hit.line);
          }
          for (const hit of await ctx.grep(file, SHELL_SPAWN_PATTERN)) {
            report(
              ctx,
              hit.file,
              "Shell-spawning child_process API or shell interpreter is forbidden in npm CLI modules",
              hit.line,
            );
          }
          for (const hit of await ctx.grep(file, AUTHORITY_OR_SCRIPT_PATTERN)) {
            report(
              ctx,
              hit.file,
              "Lifecycle script or publication-authority escalation is forbidden in npm CLI modules",
              hit.line,
            );
          }
        }
      },
    },
    "npm-release-allowlist": {
      description: ".superman/release/manifest.json registers the reviewed npm-cli channel and npmPackages allowlist",
      async check(ctx) {
        if (!ctx.scopedFiles.includes(".superman/release/manifest.json")) return;
        const manifest = asObject(await ctx.readJSON(".superman/release/manifest.json"));
        if (!manifest) {
          report(ctx, ".superman/release/manifest.json", "release manifest must be a JSON object");
          return;
        }
        checkReleaseDistributionAndExclusions(ctx, manifest);
        checkReleaseNpmPackagesBlock(ctx, asObject(manifest.npmPackages));
      },
    },
  },
} satisfies RuleSet;
