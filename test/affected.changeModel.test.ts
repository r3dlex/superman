import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { DEFAULT_AFFECTED_IGNORE } from "../src/affected/forceFull.ts";
import type { DiffCollection } from "../src/affected/gitDiff.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
import type { AffectedProvider, AffectedReceiptBlock } from "../src/affected/types.ts";
import { run } from "../src/cli.ts";
import { loadConfig, type SupermanConfig } from "../src/config.ts";
import { type ExecHost, exec } from "../src/exec.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { nodeHost } from "./support/execHost.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeRepoFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function makeAffectedConfig(affectedConfig: Record<string, unknown>): SupermanConfig {
  const baseConfig = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  baseConfig.affected = {
    enabled: true,
    providers: ["glob"],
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
  return baseConfig as unknown as SupermanConfig;
}

function makeInMemoryDiff(changedFile: string, extraFiles: readonly string[] = []): DiffCollection {
  const all = [...new Set([changedFile, ...extraFiles])];
  return {
    base: "1".repeat(40),
    head: "2".repeat(40),
    testedMergeSha: "2".repeat(40),
    evaluatedSha: "2".repeat(40),
    branch: "ticket/demo-01",
    baseBranchPush: false,
    staged: false,
    changedFiles: [{ path: changedFile, status: "M" }],
    baseFiles: all,
    candidateFiles: all,
    evaluatedFiles: all,
    snapshotHash: `sha256-${"a".repeat(64)}`,
    readContent: async () => undefined,
    readBlob: async () => undefined,
  };
}

function createFixtureRepo(
  affectedConfig: Record<string, unknown>,
  initialFiles: Record<string, string>,
): {
  cwd: string;
  baseSha: string;
} {
  const cwd = mkdtempSync(join(tmpdir(), "superman-affected-"));
  dirs.push(cwd);
  gitIn(cwd, "init", "-b", "main");
  const baseConfig = makeAffectedConfig(affectedConfig);
  writeRepoFile(cwd, "superman.config.json", `${JSON.stringify(baseConfig, null, 2)}\n`);
  for (const [rel, content] of Object.entries(initialFiles)) writeRepoFile(cwd, rel, content);
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "initial");
  const baseSha = gitIn(cwd, "rev-parse", "HEAD");
  gitIn(cwd, "checkout", "-b", "ticket/demo-01");
  return { cwd, baseSha };
}

async function runAffectedJson(cwd: string, baseSha: string): Promise<AffectedReceiptBlock> {
  const res = await run(["affected", "--base", baseSha, "--json"], {
    cwd,
    host: nodeHost(),
    env: cleanAffectedEnv(),
  });
  expect(res.code, res.stderr).toBe(0);
  return JSON.parse(res.stdout) as AffectedReceiptBlock;
}

function createWidgetFixtureRepo(): { cwd: string; baseSha: string } {
  return createFixtureRepo(
    {
      ignore: ["docs/**", "skills/**", "notes/**/*.md"],
      globs: [
        {
          match: "apps/widget/**",
          target: "widget",
          test: ["pnpm", "exec", "vitest", "run", "apps/widget"],
        },
        {
          match: "test/skills.test.ts",
          target: "skills-consumer",
          runtimeAssets: ["skills/**/*.md"],
          test: ["pnpm", "exec", "vitest", "run", "test/skills.test.ts"],
        },
      ],
    },
    {
      "apps/widget/index.ts": "export const value = 1;\n",
      "apps/widget/index.test.ts": "export const ok = true;\n",
      ".archgate/adrs/SUP-001.md": "v1\n",
      "skills/ship/SKILL.md": "# ship v1\n",
      "test/skills.test.ts": "export const t = 1;\n",
    },
  );
}

describe("affected change model: glob baseline, force-full triggers, doc ignores, and provider failure fallbacks", () => {
  test("superman affected selects glob-mapped targets, renders human summary, and validates CLI flags on a real git repository", async () => {
    const { cwd, baseSha } = createWidgetFixtureRepo();

    writeRepoFile(cwd, "apps/widget/index.ts", "export const value = 2;\n");
    gitIn(cwd, "add", "apps/widget/index.ts");
    gitIn(cwd, "commit", "-m", "update widget");

    const model = await runAffectedJson(cwd, baseSha);
    expect(model.mode).toBe("affected");
    expect(model.base).toBe(baseSha);
    expect(model.forceFull).toBeNull();
    expect(model.changedFiles).toEqual([{ path: "apps/widget/index.ts", status: "M" }]);
    expect(model.targets).toHaveLength(1);
    expect(model.targets[0]?.provider).toBe("glob");
    expect(model.targets[0]?.id).toBe("glob:widget");
    expect(model.targets[0]?.commands.test).toEqual(["pnpm", "exec", "vitest", "run", "apps/widget"]);
    expect(model.targets[0]?.reasons.some((r: string) => r.includes("apps/widget/index.ts"))).toBe(true);
    expect(model.typecheckFallback).not.toBeNull();
    expect(model.typecheckFallback?.command).toEqual(["pnpm", "exec", "tsrs", "--noEmit"]);

    const env = cleanAffectedEnv();
    const statusBefore = gitIn(cwd, "status", "--porcelain");
    const human = await run(["affected", "--base", baseSha], { cwd, host: nodeHost(), env });
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout).toContain("affected: mode=affected");
    expect(human.stdout).toContain("glob:widget [glob]");
    expect(human.stdout).toContain("apps/widget/index.ts");
    expect(gitIn(cwd, "status", "--porcelain")).toBe(statusBefore);

    for (const badArgs of [
      ["affected", "--staged", "--base", baseSha],
      ["affected", "--base"],
      ["affected", "--base", "--json"],
      ["affected", "--base", baseSha, "--base", baseSha],
      ["affected", "--staged", "--staged"],
      ["affected", "--json", "--json"],
      ["affected", "--unknown"],
    ]) {
      const bad = await run(badArgs, { cwd, host: nodeHost(), env });
      expect(bad.code, badArgs.join(" ")).toBe(2);
      expect(bad.stderr, badArgs.join(" ")).toContain("usage: superman affected");
    }

    const missingBase = await run(["affected", "--base", "refs/heads/does-not-exist", "--json"], {
      cwd,
      host: nodeHost(),
      env,
    });
    expect(missingBase.code).toBe(2);
    expect(missingBase.stderr).toContain("cannot resolve base");
  });

  test("evaluateChangeModel falls back to full mode with provider-error when a provider fails during affected or detect", async () => {
    const { cwd } = createWidgetFixtureRepo();
    const env = cleanAffectedEnv();
    const loaded = loadConfig(cwd);
    expect(loaded.config).toBeDefined();
    if (!loaded.config) return;
    const failingSubprocessProvider: AffectedProvider = {
      id: "broken-tool",
      version: "1.0.0",
      async detect() {
        return true;
      },
      async affected(input: { repo: { root: string; host?: ExecHost } }) {
        const res = await exec(
          ["git", "rev-parse", "--verify", "no-such-ref-xyz"],
          { cwd: input.repo.root, env },
          input.repo.host,
        );
        if (res.status !== 0) {
          throw new Error(`external graph command exited ${String(res.status)}`);
        }
        return {
          targets: [],
          claimed: [],
          precision: "project",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "unreachable" },
        };
      },
    };
    const errModel = await evaluateChangeModel({
      root: cwd,
      config: loaded.config,
      diff: makeInMemoryDiff("apps/widget/index.ts"),
      providers: [failingSubprocessProvider],
      host: nodeHost(),
      env,
    });
    expect(errModel.mode).toBe("full");
    expect(errModel.forceFull?.group).toBe("provider-error");
    expect(errModel.forceFull?.provider).toBe("broken-tool");
    expect(errModel.forceFull?.reason).toContain("exited");
    expect(errModel.providers.find((p: { id: string }) => p.id === "broken-tool")).toMatchObject({
      id: "broken-tool",
      status: "error",
    });

    const throwingDetectProvider: AffectedProvider = {
      id: "broken-detect",
      async detect() {
        throw new Error("detect exit 127");
      },
      async affected() {
        return {
          targets: [],
          claimed: [],
          precision: "file",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "n/a" },
        };
      },
    };
    const detectErrModel = await evaluateChangeModel({
      root: cwd,
      config: loaded.config,
      diff: makeInMemoryDiff("apps/widget/index.ts"),
      providers: [throwingDetectProvider],
    });
    expect(detectErrModel.mode).toBe("full");
    expect(detectErrModel.forceFull?.group).toBe("provider-error");
    expect(detectErrModel.forceFull?.provider).toBe("broken-detect");
  });

  test("superman affected falls back to full mode when an orphan branch has no merge-base against main", async () => {
    const { cwd, baseSha } = createWidgetFixtureRepo();
    gitIn(cwd, "checkout", "--orphan", "shallow-head");
    writeRepoFile(cwd, "apps/widget/index.ts", "export const value = 3;\n");
    gitIn(cwd, "add", "-A");
    gitIn(cwd, "commit", "-m", "shallow tip without merge-base");
    const shallowModel = await runAffectedJson(cwd, baseSha);
    expect(shallowModel.mode).toBe("full");
    expect(shallowModel.forceFull?.group).toBe("shallow-clone");
    expect(shallowModel.forceFull?.reason).toContain("merge-base");
    expect(shallowModel.typecheckFallback?.command).toEqual(["pnpm", "exec", "tsrs", "--noEmit"]);
  });

  test.each([
    ["protected path", ".archgate/adrs/SUP-001.md", "policy"],
    ["protected biome config", "biome.json", "policy"],
    ["pnpm lockfile", "pnpm-lock.yaml", "lock-toolchain"],
    ["npm lockfile", "package-lock.json", "lock-toolchain"],
    ["Cargo lockfile", "Cargo.lock", "lock-toolchain"],
    ["Elixir lockfile", "mix.lock", "lock-toolchain"],
    ["tsconfig.json", "tsconfig.json", "root-build"],
    ["moon workspace config", ".moon/workspace.yml", "provider-global"],
    ["configured affected.global path", "shared/env-schema.json", "provider-global"],
    ["configured affected.forceFull path", "scripts/custom-trigger.txt", "configured-force-full"],
  ])(
    "changing %s (%s) yields mode full with forceFull group %s naming the file",
    async (_label: string, file: string, expectedGroup: string) => {
      const config = makeAffectedConfig({
        global: ["shared/env-schema.json"],
        forceFull: ["scripts/custom-trigger.txt"],
        globs: [{ match: "apps/**", target: "apps", test: ["pnpm", "exec", "vitest", "run", "apps"] }],
      });
      const model = await evaluateChangeModel({
        root: "/repo",
        config,
        diff: makeInMemoryDiff(file, ["apps/a.ts"]),
      });
      expect(model.mode).toBe("full");
      expect(model.forceFull).not.toBeNull();
      expect(model.forceFull?.group).toBe(expectedGroup);
      expect(model.forceFull?.file).toBe(file);
      expect(model.forceFull?.reason).toContain(file);
      expect(
        model.forceFull?.triggers.some(
          (t: { group: string; file?: string }) => t.group === expectedGroup && t.file === file,
        ),
      ).toBe(true);
    },
  );

  test("evaluateChangeModel lets protected, global, and unclaimed skill files override doc ignores while ignoring plain docs", async () => {
    expect(DEFAULT_AFFECTED_IGNORE).not.toContain("**/*.md");
    const repoConfig = JSON.parse(readFileSync(join(process.cwd(), "superman.config.json"), "utf8")) as {
      affected?: { ignore?: string[] };
    };
    expect(repoConfig.affected?.ignore ?? []).not.toContain("**/*.md");
    expect(
      configTemplate({
        appId: 1,
        appSlug: "bot",
        approver: "octo",
        repo: "acme/app",
        requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
      }),
    ).not.toContain("**/*.md");

    const unclaimedModel = await evaluateChangeModel({
      root: "/repo",
      config: makeAffectedConfig({
        globs: [{ match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "apps/widget"] }],
      }),
      diff: makeInMemoryDiff("unowned/module.ts", ["apps/widget/index.ts"]),
    });
    expect(unclaimedModel.mode).toBe("full");
    expect(unclaimedModel.forceFull?.group).toBe("unclaimed");
    expect(unclaimedModel.forceFull?.file).toBe("unowned/module.ts");

    const runtimeMdModel = await evaluateChangeModel({
      root: "/repo",
      config: makeAffectedConfig({
        ignore: ["docs/**", "skills/**", "notes/**/*.md"],
        globs: [
          {
            match: "test/skills.test.ts",
            target: "skills-consumer",
            runtimeAssets: ["skills/**/*.md"],
            test: ["pnpm", "exec", "vitest", "run", "test/skills.test.ts"],
          },
        ],
      }),
      diff: makeInMemoryDiff("skills/ship/SKILL.md", ["test/skills.test.ts"]),
    });
    expect(runtimeMdModel.mode).toBe("affected");
    expect(runtimeMdModel.forceFull).toBeNull();
    expect(runtimeMdModel.targets).toHaveLength(1);
    expect(runtimeMdModel.targets[0]?.id).toBe("glob:skills-consumer");
    expect(runtimeMdModel.targets[0]?.reasons.some((r: string) => r.includes("skills/ship/SKILL.md"))).toBe(true);

    const protectedModel = await evaluateChangeModel({
      root: "/repo",
      config: makeAffectedConfig({
        ignore: ["docs/**", "skills/**", "notes/**/*.md"],
        globs: [{ match: "apps/**", target: "apps", test: ["pnpm", "exec", "vitest", "run", "apps"] }],
      }),
      diff: makeInMemoryDiff("docs/adr/0001-choice.md"),
    });
    expect(protectedModel.mode).toBe("full");
    expect(protectedModel.forceFull?.group).toBe("policy");
    expect(protectedModel.forceFull?.file).toBe("docs/adr/0001-choice.md");

    const globalModel = await evaluateChangeModel({
      root: "/repo",
      config: makeAffectedConfig({
        ignore: ["docs/**", "skills/**", "notes/**/*.md"],
        global: ["docs/contract.md"],
        globs: [{ match: "apps/**", target: "apps", test: ["pnpm", "exec", "vitest", "run", "apps"] }],
      }),
      diff: makeInMemoryDiff("docs/contract.md"),
    });
    expect(globalModel.mode).toBe("full");
    expect(globalModel.forceFull?.group).toBe("provider-global");
    expect(globalModel.forceFull?.file).toBe("docs/contract.md");

    const unclaimedSkillModel = await evaluateChangeModel({
      root: "/repo",
      config: makeAffectedConfig({
        ignore: ["docs/**", "skills/**", "notes/**/*.md"],
        globs: [{ match: "apps/**", target: "apps", test: ["pnpm", "exec", "vitest", "run", "apps"] }],
      }),
      diff: makeInMemoryDiff("skills/ship/SKILL.md"),
    });
    expect(unclaimedSkillModel.mode).toBe("full");
    expect(unclaimedSkillModel.forceFull?.group).toBe("unclaimed");
    expect(unclaimedSkillModel.forceFull?.file).toBe("skills/ship/SKILL.md");

    const plainDocModel = await evaluateChangeModel({
      root: "/repo",
      config: makeAffectedConfig({
        ignore: ["docs/**", ".scratch/**", "notes/**/*.md"],
        globs: [{ match: "apps/**", target: "apps", test: ["pnpm", "exec", "vitest", "run", "apps"] }],
      }),
      diff: makeInMemoryDiff("notes/sub/guide.md"),
    });
    expect(plainDocModel.mode).toBe("affected");
    expect(plainDocModel.targets).toEqual([]);
    expect(plainDocModel.forceFull).toBeNull();
  });

  test("evaluateChangeModel prevents case-alias runtime assets and packaged skills from bypassing precedence under doc ignores", async () => {
    const caseAliasRuntimeModel = await evaluateChangeModel({
      root: "/repo",
      config: makeAffectedConfig({
        ignore: ["docs/**"],
        globs: [
          {
            match: "test/runtime.test.ts",
            target: "runtime-consumer",
            runtimeAssets: ["docs/runtime-asset.md"],
            test: ["pnpm", "exec", "vitest", "run", "test/runtime.test.ts"],
          },
        ],
      }),
      diff: makeInMemoryDiff("docs/Runtime-Asset.md", ["test/runtime.test.ts"]),
    });
    expect(caseAliasRuntimeModel.mode).toBe("full");
    expect(caseAliasRuntimeModel.forceFull?.group).toBe("unclaimed");
    expect(caseAliasRuntimeModel.forceFull?.file).toBe("docs/Runtime-Asset.md");

    const caseAliasSkillModel = await evaluateChangeModel({
      root: "/repo",
      config: makeAffectedConfig({
        ignore: ["Skills/**"],
        globs: [{ match: "apps/**", target: "apps", test: ["pnpm", "exec", "vitest", "run", "apps"] }],
      }),
      diff: makeInMemoryDiff("Skills/ship/SKILL.md"),
    });
    expect(caseAliasSkillModel.mode).toBe("full");
    expect(caseAliasSkillModel.forceFull?.group).toBe("unclaimed");
    expect(caseAliasSkillModel.forceFull?.file).toBe("Skills/ship/SKILL.md");
  });

  test("evaluateChangeModel refuses programmatic blanket Markdown ignores even when passed directly", async () => {
    const blanketProgModel = await evaluateChangeModel({
      root: "/repo",
      config: makeAffectedConfig({
        ignore: ["**/*.md", "*.md", "/**.md", "**/*.MD", "docs/**"],
        globs: [{ match: "apps/**", target: "apps", test: ["pnpm", "exec", "vitest", "run", "apps"] }],
      }),
      diff: makeInMemoryDiff("README.md"),
    });
    expect(blanketProgModel.mode).toBe("full");
    expect(blanketProgModel.forceFull?.group).toBe("unclaimed");
    expect(blanketProgModel.forceFull?.file).toBe("README.md");
  });

  test("superman config validation and CLI reject blanket Markdown ignores with exit 2", async () => {
    for (const badIgnore of ["**/*.md", "*.md", "/**.md", "/**/*.md", "./**/*.md", ".//**//*.md", "**/*.MD"]) {
      const { cwd: badCwd, baseSha: badBase } = createFixtureRepo(
        {
          ignore: ["docs/**", badIgnore],
          globs: [{ match: "apps/**", target: "apps", test: ["pnpm", "exec", "vitest", "run", "apps"] }],
        },
        { "apps/a.ts": "export const a = 1;\n" },
      );
      const res = await run(["affected", "--base", badBase, "--json"], {
        cwd: badCwd,
        host: nodeHost(),
        env: cleanAffectedEnv(),
      });
      expect(res.code, badIgnore).toBe(2);
      expect(res.stderr, badIgnore).toContain("/affected/ignore/1");
      expect(res.stderr, badIgnore).toContain("blanket Markdown ignore");
    }
  });
});
