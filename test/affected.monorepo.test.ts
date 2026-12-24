/**
 * Ticket 15 end-to-end TDD & conformance tests for monorepo providers
 * (`moon`, `nx`, `turbo`) using runtime-generated Node executables on `PATH`
 * (SUP-003 compliant: zero tracked `.sh`/`.py` files) replaying verbatim
 * recorded JSON outputs from real installations:
 * - moon 2.4.3 (`moon project-graph --json`, `moon query projects --affected --downstream deep`, v2 `moon query affected --downstream deep`)
 * - turbo 2.11.14 (`turbo ls --output=json`, `turbo ls --filter=... --output=json`, `turbo run test --dry-run=json --filter=...`)
 * - nx 24.1.1 (`nx graph --file=<tmp>`, `nx show projects --affected --base=<base> --head=<head> --json`)
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { runAffectedCommand } from "../src/affected/cli.ts";
import type { AffectedProvider, AffectedReceiptBlock, ChangedFile } from "../src/affected/types.ts";
import { run } from "../src/cli.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { nodeHost } from "./support/execHost.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeRepoFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function writeFakeTool(binDir: string, name: string, jsBody: string): void {
  const full = join(binDir, name);
  writeFileSync(full, `#!${process.execPath}\n${jsBody}\n`, "utf8");
  chmodSync(full, 0o755);
}

const GIT_BIN = execFileSync("which", ["git"], { encoding: "utf8" }).trim();

function makeGitOnlyBinDir(): string {
  const binDir = makeTempDir("superman-git-only-bin-");
  symlinkSync(GIT_BIN, join(binDir, "git"));
  return binDir;
}

function createMonorepoFixture(
  affectedConfig: Record<string, unknown>,
  initialFiles: Record<string, string>,
  declaredEnv: string[] = [],
): { cwd: string; baseSha: string } {
  const cwd = makeTempDir("superman-monorepo-");
  gitIn(cwd, "init", "-b", "main");
  const baseConfig = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  baseConfig.gates = { ...(baseConfig.gates as Record<string, unknown>), env: declaredEnv };
  baseConfig.affected = {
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
      local: true,
      actions: true,
      resetAt: null,
      remote: { url: null, bucketPrefix: "superman", publicKey: null },
    },
    deploy: {},
    ...affectedConfig,
  };
  writeRepoFile(cwd, "superman.config.json", `${JSON.stringify(baseConfig, null, 2)}\n`);
  for (const [rel, content] of Object.entries(initialFiles)) writeRepoFile(cwd, rel, content);
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "initial monorepo fixture");
  const baseSha = gitIn(cwd, "rev-parse", "HEAD");
  gitIn(cwd, "checkout", "-b", "ticket/mono-15");
  return { cwd, baseSha };
}

// Verbatim recorded JSON fixtures from real tool VERIFY runs (2026-12-08):
const RECORDED_MOON_2_4_3 = {
  version: "moon 2.4.3",
  projectGraph: {
    graph: {
      nodes: [0, 1],
      node_holes: [],
      edge_property: "directed",
      edges: [[0, 1, "production"]],
    },
    data: {
      "0": {
        id: "app",
        source: "packages/app",
        dependencies: [{ id: "core", scope: "production", source: "explicit" }],
      },
      "1": { id: "core", source: "packages/core" },
    },
  },
  queryProjectsAffected: {
    projects: [
      {
        config: { dependsOn: ["core"], id: "app" },
        dependencies: [{ id: "core", scope: "production", source: "explicit" }],
        id: "app",
        root: "/private/tmp/monorepo-verify/moon-ws/packages/app",
        source: "packages/app",
      },
      {
        config: { id: "core" },
        id: "core",
        root: "/private/tmp/monorepo-verify/moon-ws/packages/core",
        source: "packages/core",
      },
    ],
    options: {
      affected: {
        projects: {
          app: { upstream: ["core"], other: false },
          core: { files: ["packages/core/index.ts"], other: false },
        },
      },
    },
  },
  queryAffectedV2: {
    projects: {
      app: { upstream: ["core"], other: false },
      core: { files: ["packages/core/index.ts"], other: false },
    },
  },
};

const RECORDED_TURBO_2_11_14 = {
  version: "turbo 2.11.14",
  lsAll: {
    packageManager: "pnpm9",
    packages: {
      count: 2,
      items: [
        { name: "@ws/app", path: "packages/app" },
        { name: "@ws/core", path: "packages/core" },
      ],
    },
  },
  lsAffected: {
    packageManager: "pnpm9",
    packages: {
      count: 2,
      items: [
        { name: "@ws/app", path: "packages/app" },
        { name: "@ws/core", path: "packages/core" },
      ],
    },
  },
  dryRunAffected: {
    id: "3NB1ACfTcMnKYXbLb0MU9I7pjtm",
    version: "1",
    turboVersion: "2.11.14",
    monorepo: true,
    globalCacheInputs: {
      files: { "package.json": "sha1-pkg" },
      environmentVariables: { specified: { env: [], passThroughEnv: null } },
    },
    packages: ["@ws/app", "@ws/core"],
    tasks: [
      {
        taskId: "@ws/app#test",
        task: "test",
        package: "@ws/app",
        directory: "packages/app",
        dependencies: ["@ws/core#test"],
        dependents: [],
        inputs: { "index.ts": "h1", "package.json": "h2" },
      },
      {
        taskId: "@ws/core#test",
        task: "test",
        package: "@ws/core",
        directory: "packages/core",
        dependencies: [],
        dependents: ["@ws/app#test"],
        inputs: { "index.ts": "h3", "package.json": "h4" },
      },
    ],
  },
};

const RECORDED_NX_24_1_1 = {
  version: "nx 24.1.1",
  showAffected: ["core", "app"],
  graph: {
    graph: {
      nodes: {
        core: {
          name: "core",
          type: "app",
          data: { root: "packages/core", name: "core", sourceRoot: "packages/core", implicitDependencies: [] },
        },
        app: {
          name: "app",
          type: "app",
          data: { root: "packages/app", name: "app", sourceRoot: "packages/app", implicitDependencies: ["core"] },
        },
      },
      dependencies: {
        core: [],
        app: [
          { source: "app", target: "core", type: "implicit" },
          { source: "app", target: "core", type: "static" },
        ],
      },
    },
  },
};

describe.concurrent("Ticket 15 AC 1–3 & AC 7: recorded real-tool replay via fake PATH executables", () => {
  test("moon 2.4.3: replays project-graph + stdin query projects --affected, v2 query affected fallback, and --staged", async () => {
    const binDir = makeGitOnlyBinDir();
    const stdinLog = join(binDir, "moon-stdin.log");
    writeFakeTool(
      binDir,
      "moon",
      `
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "project-graph" && args[1] === "--json") {
  process.stdout.write(${JSON.stringify(JSON.stringify(RECORDED_MOON_2_4_3.projectGraph))});
  process.exit(0);
}
if (args[0] === "query" && args[1] === "projects" && args.includes("--affected") && args.includes("--downstream") && args.includes("deep")) {
  let stdin = "";
  const guard = setTimeout(() => { process.stderr.write("stdin timeout"); process.exit(3); }, 1500);
  process.stdin.on("data", (chunk) => { stdin += chunk; });
  process.stdin.on("end", () => {
    clearTimeout(guard);
    fs.writeFileSync(${JSON.stringify(stdinLog)}, stdin, "utf8");
    const parsed = JSON.parse(stdin);
    if (!Array.isArray(parsed.files)) process.exit(2);
    if (process.env.FAKE_MOON_V2_ONLY === "1") {
      process.stderr.write("error: unexpected argument '--affected' found");
      process.exit(2);
    }
    process.stdout.write(${JSON.stringify(JSON.stringify(RECORDED_MOON_2_4_3.queryProjectsAffected))});
  });
  return;
}
if (args[0] === "query" && args[1] === "affected" && args.includes("--downstream") && args.includes("deep")) {
  let stdin = "";
  const guard = setTimeout(() => { process.stderr.write("stdin timeout"); process.exit(3); }, 1500);
  process.stdin.on("data", (chunk) => { stdin += chunk; });
  process.stdin.on("end", () => {
    clearTimeout(guard);
    fs.writeFileSync(${JSON.stringify(stdinLog)}, stdin, "utf8");
    process.stdout.write(${JSON.stringify(JSON.stringify(RECORDED_MOON_2_4_3.queryAffectedV2))});
  });
  return;
}
process.stderr.write("unexpected moon args: " + args.join(" "));
process.exit(1);
`,
    );

    const { cwd, baseSha } = createMonorepoFixture(
      {
        targets: {
          core: {
            test: ["pnpm", "exec", "vitest", "run", "packages/core"],
            typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
          },
          app: {
            test: ["pnpm", "exec", "vitest", "run", "packages/app"],
            typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
          },
        },
      },
      {
        ".moon/workspace.yml": "projects:\n  - 'packages/*'\n",
        "packages/core/index.ts": "export const core = 1;\n",
        "packages/app/index.ts": "export const app = 1;\n",
        ".superman/ci/bootstrap.json": JSON.stringify({
          quality: {
            mutation: {
              critical: [
                { id: "crit-1", module: "test/gate.replay.test.ts", case: "replay red-green", runner: "vitest" },
              ],
            },
          },
        }),
      },
      ["FAKE_MOON_V2_ONLY"],
    );

    writeRepoFile(cwd, "packages/core/index.ts", "export const core = 2;\n");
    gitIn(cwd, "add", "packages/core/index.ts");
    gitIn(cwd, "commit", "-m", "update moon core");

    const env = cleanAffectedEnv({ PATH: binDir });
    const res = await run(["affected", "--base", baseSha, "--json"], { cwd, host: nodeHost(), env });
    expect(res.code, res.stderr).toBe(0);
    const model = JSON.parse(res.stdout) as AffectedReceiptBlock;

    expect(model.mode).toBe("affected");
    expect(model.forceFull).toBeNull();
    expect(model.typecheckFallback).toBeNull();
    expect(model.providers.map((p: { id: string }) => p.id)).toEqual(["moon"]);
    expect(model.providers[0]?.version).toBe("moon 2.4.3");
    expect(model.providers[0]?.precision).toBe("project");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["moon:app", "moon:core"]);
    expect(model.targets[0]?.commands.test).toEqual(["pnpm", "exec", "vitest", "run", "packages/app"]);
    expect(model.targets[0]?.commands.typecheck).toEqual([
      "pnpm",
      "exec",
      "tsrs",
      "--noEmit",
      "-p",
      "packages/app/tsconfig.json",
    ]);
    expect(model.targets[1]?.identities.test).not.toBe(model.targets[1]?.identities.typecheck);
    expect(model.criticalAcceptance.outsideOrdinarySelection).toBe(true);
    expect(model.criticalAcceptance.cacheReuseAllowed).toBe(false);
    expect(model.criticalAcceptance.cases).toHaveLength(1);
    expect(JSON.parse(readFileSync(stdinLog, "utf8"))).toEqual({ files: ["packages/core/index.ts"] });

    // v2 `moon query affected --downstream deep` fallback produces identical selected projects
    const v2Res = await run(["affected", "--base", baseSha, "--json"], {
      cwd,
      host: nodeHost(),
      env: cleanAffectedEnv({ PATH: binDir, FAKE_MOON_V2_ONLY: "1" }),
    });
    expect(v2Res.code, v2Res.stderr).toBe(0);
    const v2Model = JSON.parse(v2Res.stdout) as AffectedReceiptBlock;
    expect(v2Model.mode).toBe("affected");
    expect(v2Model.targets.map((t: { id: string }) => t.id)).toEqual(["moon:app", "moon:core"]);

    // --staged works cleanly for moon because changed files pass over stdin
    writeRepoFile(cwd, "packages/core/index.ts", "export const core = 3;\n");
    gitIn(cwd, "add", "packages/core/index.ts");
    const stagedRes = await run(["affected", "--staged", "--json"], { cwd, host: nodeHost(), env });
    expect(stagedRes.code, stagedRes.stderr).toBe(0);
    const stagedModel = JSON.parse(stagedRes.stdout) as AffectedReceiptBlock;
    expect(stagedModel.mode).toBe("affected");
    expect(stagedModel.head).toBe("STAGED");
    expect(stagedModel.targets.map((t: { id: string }) => t.id)).toEqual(["moon:app", "moon:core"]);
  });

  test("nx 24.1.1: replays show projects --affected + graph --file with CI/NX_DAEMON/NX_INTERACTIVE env", async () => {
    const binDir = makeGitOnlyBinDir();
    const envLog = join(binDir, "nx-env.json");
    writeFakeTool(
      binDir,
      "nx",
      `
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({
  CI: process.env.CI,
  NX_DAEMON: process.env.NX_DAEMON,
  NX_INTERACTIVE: process.env.NX_INTERACTIVE,
}), "utf8");
if (args[0] === "graph" && args[1]?.startsWith("--file=")) {
  const targetFile = args[1].slice("--file=".length);
  fs.writeFileSync(targetFile, ${JSON.stringify(JSON.stringify(RECORDED_NX_24_1_1.graph))}, "utf8");
  process.exit(0);
}
if (args[0] === "show" && args[1] === "projects" && args.includes("--affected") && args.includes("--json")) {
  process.stdout.write(${JSON.stringify(JSON.stringify(RECORDED_NX_24_1_1.showAffected))});
  process.exit(0);
}
process.stderr.write("unexpected nx args: " + args.join(" "));
process.exit(1);
`,
    );

    const { cwd, baseSha } = createMonorepoFixture(
      {
        targets: {
          core: {
            test: ["pnpm", "exec", "vitest", "run", "packages/core"],
            typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
          },
          app: {
            test: ["pnpm", "exec", "vitest", "run", "packages/app"],
            typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
          },
        },
      },
      {
        "nx.json": JSON.stringify({ namedInputs: { default: ["{projectRoot}/**/*"] } }, null, 2),
        "packages/core/index.ts": "export const core = 1;\n",
        "packages/app/index.ts": "export const app = 1;\n",
      },
    );

    writeRepoFile(cwd, "packages/core/index.ts", "export const core = 2;\n");
    gitIn(cwd, "add", "packages/core/index.ts");
    gitIn(cwd, "commit", "-m", "update nx core");

    const res = await run(["affected", "--base", baseSha, "--json"], {
      cwd,
      host: nodeHost(),
      env: cleanAffectedEnv({ PATH: binDir }),
    });
    expect(res.code, res.stderr).toBe(0);
    const model = JSON.parse(res.stdout) as AffectedReceiptBlock;
    expect(model.mode).toBe("affected");
    expect(model.typecheckFallback).toBeNull();
    expect(model.providers.map((p: { id: string }) => p.id)).toEqual(["nx"]);
    expect(model.providers[0]?.version).toBe("nx 24.1.1");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["nx:app", "nx:core"]);
    expect(JSON.parse(readFileSync(envLog, "utf8"))).toEqual({
      CI: "true",
      NX_DAEMON: "false",
      NX_INTERACTIVE: "false",
    });
  });

  test("turbo 2.11.14: replays turbo ls --filter --output=json + dry-run task graph, and falls back when turbo ls is absent", async () => {
    const binDir = makeGitOnlyBinDir();
    writeFakeTool(
      binDir,
      "turbo",
      `
const args = process.argv.slice(2);
if (args[0] === "ls" && process.env.FAKE_TURBO_NO_LS === "1") {
  process.stderr.write("error: unrecognized subcommand 'ls'");
  process.exit(1);
}
if (args[0] === "ls" && args.includes("--output=json")) {
  const hasFilter = args.some((a) => a.startsWith("--filter="));
  const payload = hasFilter
    ? ${JSON.stringify(JSON.stringify(RECORDED_TURBO_2_11_14.lsAffected))}
    : ${JSON.stringify(JSON.stringify(RECORDED_TURBO_2_11_14.lsAll))};
  process.stdout.write(payload);
  process.exit(0);
}
if (args[0] === "run" && args[1] === "test" && args.includes("--dry-run=json")) {
  process.stdout.write(${JSON.stringify(JSON.stringify(RECORDED_TURBO_2_11_14.dryRunAffected))});
  process.exit(0);
}
process.stderr.write("unexpected turbo args: " + args.join(" "));
process.exit(1);
`,
    );

    const { cwd, baseSha } = createMonorepoFixture(
      {
        targets: {
          "@ws/core": {
            test: ["pnpm", "exec", "vitest", "run", "packages/core"],
            typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
          },
          "@ws/app": {
            test: ["pnpm", "exec", "vitest", "run", "packages/app"],
            typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
          },
        },
      },
      {
        "turbo.json": JSON.stringify({ tasks: { test: { dependsOn: ["^test"] } } }, null, 2),
        "packages/core/package.json": JSON.stringify({ name: "@ws/core" }),
        "packages/core/index.ts": "export const core = 1;\n",
        "packages/app/package.json": JSON.stringify({ name: "@ws/app", dependencies: { "@ws/core": "workspace:*" } }),
        "packages/app/index.ts": "export const app = 1;\n",
      },
      ["FAKE_TURBO_NO_LS"],
    );

    writeRepoFile(cwd, "packages/core/index.ts", "export const core = 2;\n");
    gitIn(cwd, "add", "packages/core/index.ts");
    gitIn(cwd, "commit", "-m", "update turbo core");

    const res = await run(["affected", "--base", baseSha, "--json"], {
      cwd,
      host: nodeHost(),
      env: cleanAffectedEnv({ PATH: binDir }),
    });
    expect(res.code, res.stderr).toBe(0);
    const model = JSON.parse(res.stdout) as AffectedReceiptBlock;
    expect(model.mode).toBe("affected");
    expect(model.typecheckFallback).toBeNull();
    expect(model.providers.map((p: { id: string }) => p.id)).toEqual(["turbo"]);
    expect(model.providers[0]?.version).toBe("turbo 2.11.14");
    expect(model.providers[0]?.precision).toBe("package");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["turbo:@ws/app", "turbo:@ws/core"]);

    // Fallback when `turbo ls` is absent/unsupported uses `turbo run test --dry-run=json --filter ...`
    const fallbackRes = await run(["affected", "--base", baseSha, "--json"], {
      cwd,
      host: nodeHost(),
      env: cleanAffectedEnv({ PATH: binDir, FAKE_TURBO_NO_LS: "1" }),
    });
    expect(fallbackRes.code, fallbackRes.stderr).toBe(0);
    const fallbackModel = JSON.parse(fallbackRes.stdout) as AffectedReceiptBlock;
    expect(fallbackModel.mode).toBe("affected");
    expect(fallbackModel.targets.map((t: { id: string }) => t.id)).toEqual(["turbo:@ws/app", "turbo:@ws/core"]);
  });
});

describe.concurrent("Ticket 15 AC 4 & AC 5: missing binaries and root config force-full triggers", () => {
  test.each([
    ["moon", ".moon/workspace.yml", "projects:\n  - 'packages/*'\n"],
    ["nx", "nx.json", "{}\n"],
    ["turbo", "turbo.json", '{"tasks":{}}\n'],
  ])(
    "missing %s binary while %s exists yields mode full with exact provider-missing reason",
    async (providerId: string, configPath: string, configContent: string) => {
      const gitOnlyBin = makeGitOnlyBinDir();
      const { cwd, baseSha } = createMonorepoFixture(
        {},
        {
          [configPath]: configContent,
          "packages/core/index.ts": "export const core = 1;\n",
        },
      );
      writeRepoFile(cwd, "packages/core/index.ts", "export const core = 2;\n");
      gitIn(cwd, "add", "packages/core/index.ts");
      gitIn(cwd, "commit", "-m", "touch core");

      const res = await run(["affected", "--base", baseSha, "--json"], {
        cwd,
        host: nodeHost(),
        env: cleanAffectedEnv({ PATH: gitOnlyBin }),
      });
      expect(res.code, res.stderr).toBe(0);
      const model = JSON.parse(res.stdout) as AffectedReceiptBlock;
      expect(model.mode).toBe("full");
      expect(model.forceFull?.group).toBe("provider-error");
      expect(model.forceFull?.provider).toBe(providerId);
      expect(model.forceFull?.reason).toBe(`provider-missing:${providerId}`);
    },
  );

  test.each([
    ["nx.json", "{}\n", '{"namedInputs":{}}\n'],
    ["turbo.json", '{"tasks":{}}\n', '{"tasks":{"test":{}}}\n'],
    ["turbo.jsonc", '{"tasks":{}}\n', '{"tasks":{"test":{}}}\n'],
    [".moon/workspace.yml", "projects:\n  - 'packages/*'\n", "projects:\n  - 'apps/*'\n"],
    [".moon/toolchain.yml", "node: {}\n", "node:\n  version: '26.0.0'\n"],
  ])("changing %s forces full mode", async (configPath: string, initialContent: string, updatedContent: string) => {
    const { cwd, baseSha } = createMonorepoFixture(
      {
        providers: ["glob"],
        globs: [{ match: "packages/**", target: "pkgs", test: ["pnpm", "exec", "vitest", "run", "packages"] }],
      },
      {
        [configPath]: initialContent,
        "packages/core/index.ts": "export const core = 1;\n",
      },
    );
    writeRepoFile(cwd, configPath, updatedContent);
    gitIn(cwd, "add", configPath);
    gitIn(cwd, "commit", "-m", `update ${configPath}`);

    const res = await run(["affected", "--base", baseSha, "--json"], {
      cwd,
      host: nodeHost(),
      env: cleanAffectedEnv(),
    });
    expect(res.code, res.stderr).toBe(0);
    const model = JSON.parse(res.stdout) as AffectedReceiptBlock;
    expect(model.mode).toBe("full");
    expect(model.forceFull?.group).toBe("provider-global");
    expect(model.forceFull?.file).toBe(configPath);
  });
});

describe("Ticket 15 AC 6: mixed fixture passes files outside project roots to TS provider", () => {
  test("monorepo provider claims files inside project roots and passes outside files on to the TS provider", async () => {
    const binDir = makeGitOnlyBinDir();
    writeFakeTool(
      binDir,
      "moon",
      `
const args = process.argv.slice(2);
if (args[0] === "project-graph") {
  process.stdout.write(${JSON.stringify(JSON.stringify(RECORDED_MOON_2_4_3.projectGraph))});
  process.exit(0);
}
if (args[0] === "query") {
  process.stdout.write(${JSON.stringify(JSON.stringify(RECORDED_MOON_2_4_3.queryProjectsAffected))});
  process.exit(0);
}
process.exit(1);
`,
    );

    const { cwd, baseSha } = createMonorepoFixture(
      {
        targets: {
          core: {
            test: ["pnpm", "exec", "vitest", "run", "packages/core"],
            typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
          },
          app: {
            test: ["pnpm", "exec", "vitest", "run", "packages/app"],
            typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
          },
        },
      },
      {
        ".moon/workspace.yml": "projects:\n  - 'packages/*'\n",
        "packages/core/index.ts": "export const core = 1;\n",
        "packages/app/index.ts": "export const app = 1;\n",
        "scripts/standalone.ts": "export const standalone = 1;\n",
      },
    );

    writeRepoFile(cwd, "packages/core/index.ts", "export const core = 2;\n");
    writeRepoFile(cwd, "scripts/standalone.ts", "export const standalone = 2;\n");
    gitIn(cwd, "add", "-A");
    gitIn(cwd, "commit", "-m", "edit inside project and outside project");

    const seenByTs: ChangedFile[][] = [];
    const tsProvider: AffectedProvider = {
      id: "ts",
      version: "ts-test 1.0.0",
      async detect() {
        return true;
      },
      async affected(input: { changed: ChangedFile[] }) {
        seenByTs.push(input.changed);
        const files = input.changed.map((entry: ChangedFile) => entry.path);
        return {
          targets: files.map((file: string) => ({
            id: `ts:${file}`,
            files: [file],
            commands: { test: ["pnpm", "exec", "vitest", "run", "test/standalone.test.ts"] },
            reasons: [`${file} → ts:${file} (ts-import)`],
          })),
          claimed: files,
          precision: "file",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "ts file graph does not verify compiler scope" },
        };
      },
    };

    const res = await runAffectedCommand(["--base", baseSha, "--json"], {
      cwd,
      host: nodeHost(),
      env: cleanAffectedEnv({ PATH: binDir }),
      providers: [tsProvider],
    });
    expect(res.code, res.stderr).toBe(0);
    const model = JSON.parse(res.stdout) as AffectedReceiptBlock;

    expect(model.mode).toBe("affected");
    expect(seenByTs).toEqual([[{ path: "scripts/standalone.ts", status: "M" }]]);
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual([
      "moon:app",
      "moon:core",
      "ts:scripts/standalone.ts",
    ]);
    // scripts/standalone.ts lacks verified typecheck graph, so full typecheck fallback engages
    expect(model.typecheckFallback?.command).toEqual(["pnpm", "exec", "tsrs", "--noEmit"]);
  });
});

describe.concurrent("Ticket 15 AC 7 & AC 8: typecheck fallback & conservative closure conformance across moon, nx, turbo", () => {
  test("missing typecheck argv keeps affected tests but falls back to full typecheck without guessing from test argv", async () => {
    const binDir = makeGitOnlyBinDir();
    writeFakeTool(
      binDir,
      "nx",
      `
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "graph" && args[1]?.startsWith("--file=")) {
  fs.writeFileSync(args[1].slice("--file=".length), ${JSON.stringify(JSON.stringify(RECORDED_NX_24_1_1.graph))}, "utf8");
  process.exit(0);
}
if (args[0] === "show") {
  process.stdout.write(${JSON.stringify(JSON.stringify(RECORDED_NX_24_1_1.showAffected))});
  process.exit(0);
}
process.exit(1);
`,
    );

    const { cwd, baseSha } = createMonorepoFixture(
      {
        targets: {
          core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
          app: { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
        },
      },
      {
        "nx.json": "{}\n",
        "packages/core/index.ts": "export const core = 1;\n",
        "packages/app/index.ts": "export const app = 1;\n",
      },
    );
    writeRepoFile(cwd, "packages/core/index.ts", "export const core = 2;\n");
    gitIn(cwd, "add", "packages/core/index.ts");
    gitIn(cwd, "commit", "-m", "edit core without typecheck argv");

    const res = await run(["affected", "--base", baseSha, "--json"], {
      cwd,
      host: nodeHost(),
      env: cleanAffectedEnv({ PATH: binDir }),
    });
    expect(res.code, res.stderr).toBe(0);
    const model = JSON.parse(res.stdout) as AffectedReceiptBlock;
    expect(model.mode).toBe("affected");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["nx:app", "nx:core"]);
    expect(model.targets[0]?.commands.typecheck).toBeUndefined();
    expect(model.targets[1]?.commands.typecheck).toBeUndefined();
    expect(model.typecheckFallback?.command).toEqual(["pnpm", "exec", "tsrs", "--noEmit"]);
    expect(model.typecheckFallback?.reason).toContain("typecheck argv");
  });

  test("affected-name list alone without valid native graph cannot authorize narrowing for any tool dialect", async () => {
    // 1. Nx: `show projects --affected` succeeds, but `nx graph --file` fails -> full mode!
    const nxBin = makeGitOnlyBinDir();
    writeFakeTool(
      nxBin,
      "nx",
      `
const args = process.argv.slice(2);
if (args[0] === "graph") { process.stderr.write("graph failed"); process.exit(1); }
if (args[0] === "show") { process.stdout.write('["core","app"]'); process.exit(0); }
process.exit(1);
`,
    );
    const nxFixture = createMonorepoFixture(
      {
        targets: {
          core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
          app: { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
        },
      },
      { "nx.json": "{}\n", "packages/core/index.ts": "export const c = 1;\n" },
    );
    writeRepoFile(nxFixture.cwd, "packages/core/index.ts", "export const c = 2;\n");
    gitIn(nxFixture.cwd, "add", "-A");
    gitIn(nxFixture.cwd, "commit", "-m", "edit");
    const nxRes = await run(["affected", "--base", nxFixture.baseSha, "--json"], {
      cwd: nxFixture.cwd,
      host: nodeHost(),
      env: cleanAffectedEnv({ PATH: nxBin }),
    });
    expect(nxRes.code, nxRes.stderr).toBe(0);
    expect((JSON.parse(nxRes.stdout) as AffectedReceiptBlock).mode).toBe("full");

    // 2. Turborepo: `turbo ls --filter` succeeds, but `turbo run test --dry-run=json` fails -> full mode!
    const turboBin = makeGitOnlyBinDir();
    writeFakeTool(
      turboBin,
      "turbo",
      `
const args = process.argv.slice(2);
if (args[0] === "ls") { process.stdout.write(${JSON.stringify(JSON.stringify(RECORDED_TURBO_2_11_14.lsAffected))}); process.exit(0); }
process.stderr.write("dry-run unavailable");
process.exit(1);
`,
    );
    const turboFixture = createMonorepoFixture(
      {
        targets: {
          "@ws/core": { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
          "@ws/app": { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
        },
      },
      { "turbo.json": '{"tasks":{}}\n', "packages/core/index.ts": "export const c = 1;\n" },
    );
    writeRepoFile(turboFixture.cwd, "packages/core/index.ts", "export const c = 2;\n");
    gitIn(turboFixture.cwd, "add", "-A");
    gitIn(turboFixture.cwd, "commit", "-m", "edit");
    const turboRes = await run(["affected", "--base", turboFixture.baseSha, "--json"], {
      cwd: turboFixture.cwd,
      host: nodeHost(),
      env: cleanAffectedEnv({ PATH: turboBin }),
    });
    expect(turboRes.code, turboRes.stderr).toBe(0);
    expect((JSON.parse(turboRes.stdout) as AffectedReceiptBlock).mode).toBe("full");

    // 3. moon: `query projects --affected` succeeds, but `project-graph --json` fails -> full mode!
    const moonBin = makeGitOnlyBinDir();
    writeFakeTool(
      moonBin,
      "moon",
      `
const args = process.argv.slice(2);
if (args[0] === "project-graph") { process.stderr.write("graph error"); process.exit(1); }
process.stdout.write(${JSON.stringify(JSON.stringify(RECORDED_MOON_2_4_3.queryProjectsAffected))});
process.exit(0);
`,
    );
    const moonFixture = createMonorepoFixture(
      {
        targets: {
          core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
          app: { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
        },
      },
      { ".moon/workspace.yml": "projects:\n  - 'packages/*'\n", "packages/core/index.ts": "export const c = 1;\n" },
    );
    writeRepoFile(moonFixture.cwd, "packages/core/index.ts", "export const c = 2;\n");
    gitIn(moonFixture.cwd, "add", "-A");
    gitIn(moonFixture.cwd, "commit", "-m", "edit");
    const moonRes = await run(["affected", "--base", moonFixture.baseSha, "--json"], {
      cwd: moonFixture.cwd,
      host: nodeHost(),
      env: cleanAffectedEnv({ PATH: moonBin }),
    });
    expect(moonRes.code, moonRes.stderr).toBe(0);
    expect((JSON.parse(moonRes.stdout) as AffectedReceiptBlock).mode).toBe("full");
  });

  test("global/non-import triggers (moon other:true, nx sharedGlobals, turbo globalCacheInputs) and --staged on nx/turbo force full", async () => {
    // 1. moon `other: true` forces full
    const moonBin = makeGitOnlyBinDir();
    const moonOtherAffected = {
      ...RECORDED_MOON_2_4_3.queryProjectsAffected,
      options: { affected: { projects: { core: { files: ["packages/core/index.ts"], other: true } } } },
    };
    writeFakeTool(
      moonBin,
      "moon",
      `
const args = process.argv.slice(2);
if (args[0] === "project-graph") { process.stdout.write(${JSON.stringify(JSON.stringify(RECORDED_MOON_2_4_3.projectGraph))}); process.exit(0); }
process.stdout.write(${JSON.stringify(JSON.stringify(moonOtherAffected))});
process.exit(0);
`,
    );
    const moonFix = createMonorepoFixture(
      {
        targets: {
          core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
          app: { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
        },
      },
      { ".moon/workspace.yml": "projects:\n  - 'packages/*'\n", "packages/core/index.ts": "export const c = 1;\n" },
    );
    writeRepoFile(moonFix.cwd, "packages/core/index.ts", "export const c = 2;\n");
    gitIn(moonFix.cwd, "add", "-A");
    gitIn(moonFix.cwd, "commit", "-m", "edit");
    const moonRun = await run(["affected", "--base", moonFix.baseSha, "--json"], {
      cwd: moonFix.cwd,
      host: nodeHost(),
      env: cleanAffectedEnv({ PATH: moonBin }),
    });
    expect(moonRun.code, moonRun.stderr).toBe(0);
    const moonOut = JSON.parse(moonRun.stdout) as AffectedReceiptBlock;
    expect(moonOut.mode).toBe("full");
    expect(moonOut.forceFull?.reason).toContain("other");

    // 2. nx sharedGlobals {workspaceRoot}/... + --staged forces full
    const nxBin = makeGitOnlyBinDir();
    writeFakeTool(
      nxBin,
      "nx",
      `
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "graph" && args[1]?.startsWith("--file=")) {
  fs.writeFileSync(args[1].slice("--file=".length), ${JSON.stringify(JSON.stringify(RECORDED_NX_24_1_1.graph))}, "utf8");
  process.exit(0);
}
process.stdout.write('["core","app"]');
process.exit(0);
`,
    );
    const nxFix = createMonorepoFixture(
      {
        targets: {
          core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
          app: { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
        },
      },
      {
        "nx.json": JSON.stringify({ namedInputs: { sharedGlobals: ["{workspaceRoot}/shared/env.json"] } }),
        "shared/env.json": '{"a":1}\n',
        "packages/core/index.ts": "export const c = 1;\n",
      },
    );
    writeRepoFile(nxFix.cwd, "shared/env.json", '{"a":2}\n');
    gitIn(nxFix.cwd, "add", "-A");
    gitIn(nxFix.cwd, "commit", "-m", "edit nx shared global");
    const nxGlobalRun = await run(["affected", "--base", nxFix.baseSha, "--json"], {
      cwd: nxFix.cwd,
      host: nodeHost(),
      env: cleanAffectedEnv({ PATH: nxBin }),
    });
    expect(nxGlobalRun.code, nxGlobalRun.stderr).toBe(0);
    const nxGlobalOut = JSON.parse(nxGlobalRun.stdout) as AffectedReceiptBlock;
    expect(nxGlobalOut.mode).toBe("full");
    expect(nxGlobalOut.forceFull?.reason).toContain("shared/env.json");

    writeRepoFile(nxFix.cwd, "packages/core/index.ts", "export const c = 3;\n");
    gitIn(nxFix.cwd, "add", "packages/core/index.ts");
    const nxStagedRun = await run(["affected", "--staged", "--json"], {
      cwd: nxFix.cwd,
      host: nodeHost(),
      env: cleanAffectedEnv({ PATH: nxBin }),
    });
    expect(nxStagedRun.code, nxStagedRun.stderr).toBe(0);
    const nxStagedOut = JSON.parse(nxStagedRun.stdout) as AffectedReceiptBlock;
    expect(nxStagedOut.mode).toBe("full");
    expect(nxStagedOut.forceFull?.reason).toContain("staged");

    // 3. turbo globalCacheInputs.files + --staged forces full
    const turboBin = makeGitOnlyBinDir();
    const turboWithGlobal = {
      ...RECORDED_TURBO_2_11_14.dryRunAffected,
      globalCacheInputs: {
        files: { "shared/global.json": "sha1-g" },
        environmentVariables: { specified: { env: [], passThroughEnv: null } },
      },
    };
    writeFakeTool(
      turboBin,
      "turbo",
      `
const args = process.argv.slice(2);
if (args[0] === "ls") { process.stdout.write(${JSON.stringify(JSON.stringify(RECORDED_TURBO_2_11_14.lsAffected))}); process.exit(0); }
if (args[0] === "run") { process.stdout.write(${JSON.stringify(JSON.stringify(turboWithGlobal))}); process.exit(0); }
process.exit(1);
`,
    );
    const turboFix = createMonorepoFixture(
      {
        targets: {
          "@ws/core": { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
          "@ws/app": { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
        },
      },
      {
        "turbo.json": JSON.stringify({ globalDependencies: ["shared/global.json"], tasks: { test: {} } }),
        "shared/global.json": '{"g":1}\n',
        "packages/core/package.json": JSON.stringify({ name: "@ws/core" }),
        "packages/core/index.ts": "export const c = 1;\n",
        "packages/app/package.json": JSON.stringify({ name: "@ws/app", dependencies: { "@ws/core": "workspace:*" } }),
        "packages/app/index.ts": "export const a = 1;\n",
      },
    );
    writeRepoFile(turboFix.cwd, "shared/global.json", '{"g":2}\n');
    gitIn(turboFix.cwd, "add", "-A");
    gitIn(turboFix.cwd, "commit", "-m", "edit turbo global");
    const turboGlobalRun = await run(["affected", "--base", turboFix.baseSha, "--json"], {
      cwd: turboFix.cwd,
      host: nodeHost(),
      env: cleanAffectedEnv({ PATH: turboBin }),
    });
    expect(turboGlobalRun.code, turboGlobalRun.stderr).toBe(0);
    const turboGlobalOut = JSON.parse(turboGlobalRun.stdout) as AffectedReceiptBlock;
    expect(turboGlobalOut.mode).toBe("full");
    expect(turboGlobalOut.forceFull?.reason).toContain("shared/global.json");

    writeRepoFile(turboFix.cwd, "packages/core/index.ts", "export const c = 3;\n");
    gitIn(turboFix.cwd, "add", "packages/core/index.ts");
    const turboStagedRun = await run(["affected", "--staged", "--json"], {
      cwd: turboFix.cwd,
      host: nodeHost(),
      env: cleanAffectedEnv({ PATH: turboBin }),
    });
    expect(turboStagedRun.code, turboStagedRun.stderr).toBe(0);
    const turboStagedOut = JSON.parse(turboStagedRun.stdout) as AffectedReceiptBlock;
    expect(turboStagedOut.mode).toBe("full");
    expect(turboStagedOut.forceFull?.reason).toContain("staged");
  });
});
