import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { DiffCollection } from "../src/affected/gitDiff.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
import { canReuseSelectionModel } from "../src/affected/runtimeIdentity.ts";
import type { AffectedProvider, AffectedReceiptBlock } from "../src/affected/types.ts";
import { run } from "../src/cli.ts";
import type { SupermanConfig } from "../src/config.ts";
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

function makeInMemoryDiff(
  changedPath: string,
  files: Record<string, string>,
  extraFiles: readonly string[] = [],
): DiffCollection {
  const all = [...new Set([changedPath, ...Object.keys(files), ...extraFiles])];
  return {
    base: "1".repeat(40),
    head: "2".repeat(40),
    testedMergeSha: "2".repeat(40),
    evaluatedSha: "2".repeat(40),
    branch: "ticket/demo-10",
    baseBranchPush: false,
    staged: false,
    changedFiles: [{ path: changedPath, status: "M" }],
    baseFiles: all,
    candidateFiles: all,
    evaluatedFiles: all,
    snapshotHash: `sha256-${"a".repeat(64)}`,
    readContent: async (p: string) => files[p],
    readBlob: async (_rev: string, p: string) => files[p],
  };
}

function createFixtureRepo(
  affectedConfig: Record<string, unknown>,
  initialFiles: Record<string, string>,
): { cwd: string; baseSha: string } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-affected-rt-"));
  dirs.push(cwd);
  gitIn(cwd, "init", "-b", "main");
  const baseConfig = makeAffectedConfig(affectedConfig);
  writeRepoFile(cwd, "superman.config.json", `${JSON.stringify(baseConfig, null, 2)}\n`);
  for (const [rel, content] of Object.entries(initialFiles)) writeRepoFile(cwd, rel, content);
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "initial");
  const baseSha = gitIn(cwd, "rev-parse", "HEAD");
  gitIn(cwd, "checkout", "-b", "ticket/demo-10");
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

describe("CLI-process targets, packaged skill consumers, Deno §5.10 runtime identities, and conservative narrowing (AC 10–12)", () => {
  test("AC 10 real-git smoke: cli-process target is affected by any src change and retains unchanged src files", async () => {
    const { cwd, baseSha } = createFixtureRepo(
      {
        globs: [
          {
            match: "test/cli.process.test.ts",
            target: "cli-e2e",
            kind: "cli-process",
            test: ["pnpm", "exec", "vitest", "run", "test/cli.process.test.ts"],
          },
        ],
      },
      {
        "src/deep/helper.ts": "export const helper = 1;\n",
        "src/deep/other.ts": "export const other = 1;\n",
        "test/cli.process.test.ts": "export const ok = true;\n",
      },
    );

    writeRepoFile(cwd, "src/deep/helper.ts", "export const helper = 2;\n");
    gitIn(cwd, "add", "src/deep/helper.ts");
    gitIn(cwd, "commit", "-m", "modify deep src helper");

    const broadModel = await runAffectedJson(cwd, baseSha);
    expect(broadModel.mode).toBe("affected");
    expect(broadModel.targets).toHaveLength(1);
    expect(broadModel.targets[0]?.id).toBe("glob:cli-e2e");
    expect(broadModel.targets[0]?.kind).toBe("cli-process");
    expect(broadModel.targets[0]?.files).toContain("src/deep/other.ts");
    expect(broadModel.targets[0]?.reasons.some((r: string) => r.includes("src/deep/helper.ts"))).toBe(true);
  });

  test("AC 10: changing a packaged skill selects all declared consumers via runtimeAssets and affected.links", async () => {
    const skillConfig = makeAffectedConfig({
      links: [{ from: "skills/ship/**", to: ["glob:ship-workflow-tests", "external:catalog-verifier"] }],
      globs: [
        {
          match: "test/skills.test.ts",
          target: "skills-unit",
          runtimeAssets: ["skills/**/*.md"],
          test: ["pnpm", "exec", "vitest", "run", "test/skills.test.ts"],
        },
        {
          match: "test/ship.test.ts",
          target: "ship-workflow-tests",
          test: ["pnpm", "exec", "vitest", "run", "test/ship.test.ts"],
        },
      ],
    });
    const externalProvider: AffectedProvider = {
      id: "external",
      version: "1.0.0",
      async detect() {
        return true;
      },
      async affected(input: { changed: { path: string }[] }) {
        const files = input.changed.map((c: { path: string }) => c.path);
        return {
          targets: [
            {
              id: "catalog-verifier",
              files,
              commands: { test: ["pnpm", "exec", "vitest", "run", "test/catalog.test.ts"] },
              reasons: ["skills/ship/SKILL.md → external:catalog-verifier (provider)"],
            },
          ],
          claimed: files,
          precision: "package",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "external only runs skill tests" },
        };
      },
    };
    const skillModel = await evaluateChangeModel({
      root: "/repo",
      config: skillConfig,
      diff: makeInMemoryDiff("skills/ship/SKILL.md", {
        "skills/ship/SKILL.md": "# ship v2\n",
        "test/skills.test.ts": "export const s = 1;\n",
        "test/ship.test.ts": "export const w = 1;\n",
      }),
      providers: [externalProvider],
    });
    expect(skillModel.mode).toBe("affected");
    expect(skillModel.targets.map((t: { id: string }) => t.id)).toEqual([
      "external:catalog-verifier",
      "glob:ship-workflow-tests",
      "glob:skills-unit",
    ]);
    expect(skillModel.targets[0]?.provider).toBe("external");
    for (const target of skillModel.targets) {
      expect(target.reasons.some((r: string) => r.includes("skills/ship/SKILL.md"))).toBe(true);
    }
  });

  test("AC 10: explicit sourceDependencies narrows a CLI-process target and includes unchanged dependencies in files", async () => {
    const narrowConfig = makeAffectedConfig({
      globs: [
        {
          match: "test/cli.narrow.test.ts",
          target: "cli-narrow",
          kind: "cli-process",
          sourceDependencies: ["src/cli.ts", "src/affected/**"],
          test: ["pnpm", "exec", "vitest", "run", "test/cli.narrow.test.ts"],
        },
        {
          match: "src/unrelated/**",
          target: "unrelated-unit",
          test: ["pnpm", "exec", "vitest", "run", "test/unrelated.test.ts"],
        },
      ],
    });
    const narrowFiles = {
      "src/cli.ts": "export const cli = 2;\n",
      "src/affected/model.ts": "export const m = 1;\n",
      "src/unrelated/util.ts": "export const u = 2;\n",
      "test/cli.narrow.test.ts": "export const ok = true;\n",
    };

    const narrowUnrelated = await evaluateChangeModel({
      root: "/repo",
      config: narrowConfig,
      diff: makeInMemoryDiff("src/unrelated/util.ts", narrowFiles),
    });
    expect(narrowUnrelated.mode).toBe("affected");
    expect(narrowUnrelated.targets.map((t: { id: string }) => t.id)).toEqual(["glob:unrelated-unit"]);

    const narrowMatched = await evaluateChangeModel({
      root: "/repo",
      config: narrowConfig,
      diff: makeInMemoryDiff("src/cli.ts", narrowFiles),
    });
    expect(narrowMatched.mode).toBe("affected");
    expect(narrowMatched.targets.map((t: { id: string }) => t.id)).toEqual(["glob:cli-narrow"]);
    expect(narrowMatched.targets[0]?.files).toEqual(["src/affected/model.ts", "src/cli.ts", "test/cli.narrow.test.ts"]);
    expect(narrowMatched.targets[0]?.reasons[0]).toContain("source-dependency");
  });

  test.each([
    ["runtime version pin", ".deno-version"],
    ["Deno config", "deno.json"],
    ["Deno lock", "deno.lock"],
    ["import map", "import_map.json"],
    ["Deno declaration", "types/deno.d.ts"],
    ["launch runtime profile", ".superman/runtime.json"],
    ["capability policy", ".superman/permissions.json"],
    ["env policy", ".superman/env.json"],
    ["hook adapter", ".superman/hooks/pre-commit"],
    ["compile input", ".superman/compile.json"],
    ["denort manifest", ".superman/denort.json"],
    ["build manifest", "build-manifest.json"],
    ["release assets", "release-assets.json"],
    ["tool assets", ".superman/ci/tool-assets.json"],
  ])(
    "AC 11: Deno §5.10 input %s (%s) forces full under deno-runtime and participates in receipt runtimeIdentity",
    async (_label: string, file: string) => {
      const config = makeAffectedConfig({
        globs: [{ match: "apps/**", target: "apps", test: ["pnpm", "exec", "vitest", "run", "apps"] }],
      });
      const model = await evaluateChangeModel({
        root: "/repo",
        config,
        diff: makeInMemoryDiff(file, { [file]: "v2\n", "apps/a.ts": "export const a = 1;\n" }),
      });
      expect(model.mode).toBe("full");
      expect(model.forceFull?.group).toBe("deno-runtime");
      expect(model.forceFull?.file).toBe(file);
      expect(Object.keys(model.runtimeIdentity.inputHashes).length).toBeGreaterThan(0);
    },
  );

  test("AC 11: profile/runtime changes invalidate reuse and bootstrap/process targets retain declared non-import inputs", async () => {
    const config = makeAffectedConfig({
      globs: [
        {
          match: "apps/widget/**",
          target: "widget",
          test: ["pnpm", "exec", "vitest", "run", "apps/widget"],
        },
      ],
    });
    const diff = makeInMemoryDiff("apps/widget/index.ts", {
      "apps/widget/index.ts": "export const a = 2;\n",
      ".superman/runtime.json": '{"version":"2.9.8","channel":"stable"}\n',
    });
    const sourceModel = await evaluateChangeModel({
      root: "/repo",
      config,
      diff,
      runtimeOverrides: {
        engine: "deno",
        version: "2.9.8",
        channel: "stable",
        form: "source",
        executableHash: "sha256-aaa",
      },
    });
    const compiledModel = await evaluateChangeModel({
      root: "/repo",
      config,
      diff,
      runtimeOverrides: {
        engine: "deno",
        version: "2.9.8",
        channel: "stable",
        form: "compiled",
        executableHash: "sha256-bbb",
      },
    });
    const sameModel = await evaluateChangeModel({
      root: "/repo",
      config,
      diff,
      runtimeOverrides: {
        engine: "deno",
        version: "2.9.8",
        channel: "stable",
        form: "source",
        executableHash: "sha256-aaa",
      },
    });

    expect(sourceModel.modelHash).toBe(sameModel.modelHash);
    expect(canReuseSelectionModel(sourceModel, sameModel)).toEqual({ reusable: true, reasons: [] });
    expect(sourceModel.modelHash).not.toBe(compiledModel.modelHash);
    expect(sourceModel.targets[0]?.identities.test).not.toBe(compiledModel.targets[0]?.identities.test);
    const reuse = canReuseSelectionModel(sourceModel, compiledModel);
    expect(reuse.reusable).toBe(false);
    expect(reuse.reasons.some((r: string) => r.includes("runtime or deno profile identity"))).toBe(true);

    const bootstrapConfig = makeAffectedConfig({
      globs: [
        {
          match: "test/bootstrap.test.ts",
          target: "bootstrap-suite",
          kind: "bootstrap-process",
          nonImportInputs: ["schema/receipt.v1.json", "fixtures/bootstrap-runner.txt"],
          test: ["pnpm", "exec", "vitest", "run", "test/bootstrap.test.ts"],
        },
      ],
    });
    const bootstrapModel = await evaluateChangeModel({
      root: "/repo",
      config: bootstrapConfig,
      diff: makeInMemoryDiff("fixtures/bootstrap-runner.txt", {
        "test/bootstrap.test.ts": "export const ok = true;\n",
        "schema/receipt.v1.json": '{"version":1}\n',
        "fixtures/bootstrap-runner.txt": "payload-v2\n",
      }),
    });
    expect(bootstrapModel.mode).toBe("affected");
    expect(bootstrapModel.targets).toHaveLength(1);
    expect(bootstrapModel.targets[0]?.kind).toBe("bootstrap-process");
    expect(bootstrapModel.targets[0]?.nonImportInputs).toEqual([
      "fixtures/bootstrap-runner.txt",
      "schema/receipt.v1.json",
    ]);
    expect(bootstrapModel.targets[0]?.files).toContain("schema/receipt.v1.json");
    expect(bootstrapModel.targets[0]?.files).toContain("fixtures/bootstrap-runner.txt");
    expect(bootstrapModel.targets[0]?.reasons[0]).toContain("non-import-input");
  });

  test("AC 12: heuristic without conservative proof forces full; selection vs reuse, G5/coverage complete, critical acceptance protected", async () => {
    const heuristicProvider: AffectedProvider = {
      id: "elixir-hint",
      version: "0.1.0",
      async detect() {
        return true;
      },
      async affected(input: { changed: { path: string }[] }) {
        return {
          targets: [
            {
              id: "hint-only",
              files: input.changed.map((c: { path: string }) => c.path),
              commands: { test: ["mix", "test", "test/a_test.exs"] },
              reasons: ["apps/elixir/lib/a.ex → elixir-hint:hint-only (module-name-hint)"],
            },
          ],
          claimed: input.changed.map((c: { path: string }) => c.path),
          precision: "file",
          confidence: "heuristic",
          typecheckGraph: { status: "unavailable", reason: "heuristic hint only" },
        };
      },
    };
    const heurModel = await evaluateChangeModel({
      root: "/repo",
      config: makeAffectedConfig({ globs: [] }),
      diff: makeInMemoryDiff("apps/elixir/lib/a.ex", { "apps/elixir/lib/a.ex": "defmodule A, do: :changed\n" }),
      providers: [heuristicProvider],
    });
    expect(heurModel.mode).toBe("full");
    expect(heurModel.forceFull?.group).toBe("unknown-ownership");
    expect(heurModel.forceFull?.provider).toBe("elixir-hint");

    const bootstrapJson = JSON.stringify({
      quality: {
        mutation: {
          critical: [
            {
              id: "crit-path-policy",
              module: "src/gates/pathPolicy.ts",
              case: "test/gate.pathPolicy.test.ts",
              runner: "vitest",
            },
          ],
        },
      },
    });
    const config = makeAffectedConfig({
      globs: [{ match: "apps/**", target: "apps", test: ["pnpm", "exec", "vitest", "run", "apps"] }],
    });
    const docsDiff = makeInMemoryDiff("docs/readme.md", {
      "docs/readme.md": "# docs v2\n",
      ".superman/ci/bootstrap.json": bootstrapJson,
    });

    const docsOnly = await evaluateChangeModel({ root: "/repo", config, diff: docsDiff });
    expect(docsOnly.mode).toBe("affected");
    expect(docsOnly.targets).toEqual([]);
    expect(docsOnly.execution.selectionMode).toBe("affected");
    expect(docsOnly.execution.cacheReuseAllowed).toBe(true);
    expect(docsOnly.execution.uncachedFullRequired).toBe(false);
    expect(docsOnly.execution.completeScopeGates).toEqual(["G5", "G2-coverage"]);
    expect(docsOnly.execution.freshOnlyGates).toContain("critical-acceptance");
    expect(docsOnly.execution.freshOnlyGates).toContain("G6");
    expect(docsOnly.criticalAcceptance).toEqual({
      outsideOrdinarySelection: true,
      cacheReuseAllowed: false,
      policyProtected: true,
      cases: [
        {
          id: "crit-path-policy",
          module: "src/gates/pathPolicy.ts",
          case: "test/gate.pathPolicy.test.ts",
          runner: "vitest",
          reason: "owner-governed critical acceptance runs fresh outside ordinary selection",
        },
      ],
    });

    const untrustworthy = await evaluateChangeModel({
      root: "/repo",
      config,
      diff: docsDiff,
      safetyLedger: {
        state: "untrustworthy",
        selectionMissRate: null,
        cacheQuarantines: ["G2"],
        reason: "safety ledger signature expired (>48h)",
      },
    });
    expect(untrustworthy.mode).toBe("full");
    expect(untrustworthy.forceFull?.group).toBe("safety-ledger");
    expect(untrustworthy.execution.selectionMode).toBe("full");
    expect(untrustworthy.execution.cacheReuseAllowed).toBe(false);
    expect(untrustworthy.execution.uncachedFullRequired).toBe(true);
    expect(canReuseSelectionModel(docsOnly, untrustworthy).reusable).toBe(false);

    const policyEdit = await evaluateChangeModel({
      root: "/repo",
      config,
      diff: makeInMemoryDiff(".superman/ci/bootstrap.json", {
        "docs/readme.md": "# docs v2\n",
        ".superman/ci/bootstrap.json": JSON.stringify({ quality: { mutation: { critical: [] } } }),
      }),
    });
    expect(policyEdit.mode).toBe("full");
    expect(policyEdit.forceFull?.group).toBe("policy");
    expect(policyEdit.forceFull?.file).toBe(".superman/ci/bootstrap.json");
  });
});
