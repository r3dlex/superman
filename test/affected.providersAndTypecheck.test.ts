import { mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { DiffCollection } from "../src/affected/gitDiff.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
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
  return baseConfig as unknown as SupermanConfig;
}

function createFixtureRepo(
  affectedConfig: Record<string, unknown>,
  initialFiles: Record<string, string>,
): { cwd: string; baseSha: string } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-affected-prov-"));
  dirs.push(cwd);
  gitIn(cwd, "init", "-b", "main");
  const baseConfig = makeAffectedConfig(affectedConfig);
  writeRepoFile(cwd, "superman.config.json", `${JSON.stringify(baseConfig, null, 2)}\n`);
  for (const [rel, content] of Object.entries(initialFiles)) writeRepoFile(cwd, rel, content);
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "initial");
  const baseSha = gitIn(cwd, "rev-parse", "HEAD");
  gitIn(cwd, "checkout", "-b", "ticket/demo-05");
  return { cwd, baseSha };
}

describe("deletions and renames merge base and candidate ownership (AC 5)", () => {
  test("a deleted file and a renamed file appear with status D/R and select targets owning the old paths, including via --staged", async () => {
    const { cwd, baseSha } = createFixtureRepo(
      {
        providers: ["glob"],
        globs: [
          { match: "apps/alpha/**", target: "alpha", test: ["pnpm", "exec", "vitest", "run", "apps/alpha"] },
          { match: "apps/beta/**", target: "beta", test: ["pnpm", "exec", "vitest", "run", "apps/beta"] },
          { match: "apps/gamma/**", target: "gamma", test: ["pnpm", "exec", "vitest", "run", "apps/gamma"] },
          { match: "apps/old/**", target: "old", test: ["pnpm", "exec", "vitest", "run", "apps/old"] },
          { match: "apps/next/**", target: "next", test: ["pnpm", "exec", "vitest", "run", "apps/next"] },
        ],
      },
      {
        "apps/alpha/obsolete.ts": "export const obsolete = 'alpha-payload-1234567890';\n",
        "apps/beta/moveMe.ts": "export const moveMe = 'beta-payload-identical-for-rename-detection-1234567890';\n",
        "apps/gamma/keep.ts": "export const keep = true;\n",
        "apps/old/file.ts": "export const content = 'exact-staged-rename-content-0123456789';\n",
      },
    );

    unlinkSync(join(cwd, "apps/alpha/obsolete.ts"));
    mkdirSync(join(cwd, "apps/gamma"), { recursive: true });
    renameSync(join(cwd, "apps/beta/moveMe.ts"), join(cwd, "apps/gamma/moved.ts"));
    gitIn(cwd, "add", "-A");
    gitIn(cwd, "commit", "-m", "delete alpha file and rename beta file to gamma");

    const env = cleanAffectedEnv();
    const res = await run(["affected", "--base", baseSha, "--json"], { cwd, host: nodeHost(), env });
    expect(res.code, res.stderr).toBe(0);
    const model = JSON.parse(res.stdout) as AffectedReceiptBlock;

    expect(model.mode).toBe("affected");
    expect(model.changedFiles).toEqual([
      { path: "apps/alpha/obsolete.ts", status: "D" },
      { oldPath: "apps/beta/moveMe.ts", path: "apps/gamma/moved.ts", status: "R" },
    ]);
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["glob:alpha", "glob:beta", "glob:gamma"]);
    expect(
      model.targets[0]?.reasons.some((r: string) => r.includes("apps/alpha/obsolete.ts") && r.includes("deleted")),
    ).toBe(true);
    expect(
      model.targets[1]?.reasons.some((r: string) => r.includes("apps/beta/moveMe.ts") && r.includes("renamed-from")),
    ).toBe(true);
    expect(
      model.targets[2]?.reasons.some((r: string) => r.includes("apps/gamma/moved.ts") && r.includes("renamed-to")),
    ).toBe(true);

    // Staged rename on the same repo reports identically via --staged
    mkdirSync(join(cwd, "apps/next"), { recursive: true });
    renameSync(join(cwd, "apps/old/file.ts"), join(cwd, "apps/next/file.ts"));
    gitIn(cwd, "add", "-A");

    const stagedRes = await run(["affected", "--staged", "--json"], { cwd, host: nodeHost(), env });
    expect(stagedRes.code, stagedRes.stderr).toBe(0);
    const stagedModel = JSON.parse(stagedRes.stdout) as AffectedReceiptBlock;
    expect(stagedModel.head).toBe("STAGED");
    expect(stagedModel.changedFiles).toEqual([{ oldPath: "apps/old/file.ts", path: "apps/next/file.ts", status: "R" }]);
    expect(stagedModel.targets.map((t: { id: string }) => t.id)).toEqual(["glob:next", "glob:old"]);
  });
});

describe("multi-provider merging and byte stability (AC 6)", () => {
  test("two providers claiming the same file both contribute targets; merged output is sorted and byte-stable", async () => {
    const config = makeAffectedConfig({
      providers: ["glob"],
      globs: [{ match: "packages/shared/**", target: "shared-e2e", test: ["pnpm", "exec", "vitest", "run", "e2e"] }],
    });
    const diff: DiffCollection = {
      base: "1".repeat(40),
      head: "2".repeat(40),
      testedMergeSha: "2".repeat(40),
      evaluatedSha: "2".repeat(40),
      branch: "ticket/demo-06",
      baseBranchPush: false,
      staged: false,
      changedFiles: [{ path: "packages/shared/math.ts", status: "M" }],
      baseFiles: ["packages/shared/math.ts"],
      candidateFiles: ["packages/shared/math.ts"],
      evaluatedFiles: ["packages/shared/math.ts"],
      snapshotHash: `sha256-${"a".repeat(64)}`,
      readContent: async () => undefined,
      readBlob: async () => undefined,
    };

    const providerZ: AffectedProvider = {
      id: "zeta",
      version: "2.0.0",
      async detect() {
        return true;
      },
      async affected(input: { changed: { path: string }[] }) {
        const files = input.changed.map((c: { path: string }) => c.path);
        return {
          targets: [
            {
              id: "unit-z",
              files,
              commands: { test: ["pnpm", "exec", "vitest", "run", "test/zeta.test.ts"] },
              reasons: ["packages/shared/math.ts → zeta:unit-z (import)"],
            },
          ],
          claimed: files,
          precision: "file",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "zeta only maps tests" },
        };
      },
    };

    const providerA: AffectedProvider = {
      id: "alpha",
      version: "1.0.0",
      async detect() {
        return true;
      },
      async affected(input: { changed: { path: string }[] }) {
        const files = input.changed.map((c: { path: string }) => c.path);
        return {
          targets: [
            {
              id: "unit-a",
              files,
              commands: { test: ["pnpm", "exec", "vitest", "run", "test/alpha.test.ts"] },
              reasons: ["packages/shared/math.ts → alpha:unit-a (graph)"],
            },
          ],
          claimed: files,
          precision: "package",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "alpha only maps tests" },
        };
      },
    };

    const model1 = await evaluateChangeModel({ root: "/repo", config, diff, providers: [providerZ, providerA] });
    const model2 = await evaluateChangeModel({ root: "/repo", config, diff, providers: [providerA, providerZ] });

    expect(JSON.stringify(model1)).toBe(JSON.stringify(model2));
    expect(model1.mode).toBe("affected");
    expect(model1.providers.map((p: { id: string }) => p.id)).toEqual(["alpha", "glob", "zeta"]);
    expect(model1.targets.map((t: { id: string }) => t.id)).toEqual(["alpha:unit-a", "glob:shared-e2e", "zeta:unit-z"]);
  });
});

describe("verified compiler-project typechecks, fallback, and distinct test/typecheck identities (AC 9)", () => {
  test("a target exposes both test and typecheck argv with distinct result/cache identities; verified projects compute reverse dependents", async () => {
    const config = makeAffectedConfig({
      providers: "auto",
      typecheck: {
        mode: "verified-projects",
        projects: [
          {
            id: "core",
            root: "packages/core",
            match: ["packages/core/**"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
          },
          {
            id: "app",
            root: "packages/app",
            match: ["packages/app/**"],
            references: ["core"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
          },
        ],
      },
      globs: [
        {
          match: "packages/core/**",
          target: "core-tests",
          test: ["pnpm", "exec", "vitest", "run", "packages/core"],
        },
      ],
    });
    const coreDiff: DiffCollection = {
      base: "1".repeat(40),
      head: "2".repeat(40),
      testedMergeSha: "2".repeat(40),
      evaluatedSha: "2".repeat(40),
      branch: "ticket/demo-05",
      baseBranchPush: false,
      staged: false,
      changedFiles: [{ path: "packages/core/index.ts", status: "M" }],
      baseFiles: ["packages/core/index.ts", "packages/app/index.ts"],
      candidateFiles: ["packages/core/index.ts", "packages/app/index.ts"],
      evaluatedFiles: ["packages/core/index.ts", "packages/app/index.ts"],
      snapshotHash: `sha256-${"a".repeat(64)}`,
      readContent: async () => undefined,
      readBlob: async (_revision: string, path: string) =>
        ({
          "packages/core/tsconfig.json": '{"compilerOptions":{"composite":true}}\n',
          "packages/app/tsconfig.json": '{"compilerOptions":{"composite":true},"references":[{"path":"../core"}]}\n',
        })[path],
    };
    const model = await evaluateChangeModel({ root: "/repo", config, diff: coreDiff });
    expect(model.mode).toBe("affected");
    expect(model.typecheckFallback).toBeNull();
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual([
      "glob:core-tests",
      "projects:app",
      "projects:core",
    ]);
    expect(model.targets.find((t: { id: string }) => t.id === "projects:app")?.reasons[0]).toContain(
      "project-reference",
    );
    expect(model.targets.find((t: { id: string }) => t.id === "projects:core")?.commands.typecheck).toEqual([
      "pnpm",
      "exec",
      "tsrs",
      "--noEmit",
      "-p",
      "packages/core/tsconfig.json",
    ]);

    const dualProvider: AffectedProvider = {
      id: "dual",
      version: "1.0.0",
      async detect() {
        return true;
      },
      async affected(input: { changed: { path: string }[] }) {
        const files = input.changed.map((c: { path: string }) => c.path);
        return {
          targets: [
            {
              id: "core-pkg",
              files,
              commands: {
                test: ["pnpm", "exec", "vitest", "run", "packages/core"],
                typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
              },
              reasons: ["packages/core/index.ts → dual:core-pkg (verified-project)"],
            },
          ],
          claimed: files,
          precision: "project",
          confidence: "exact",
          typecheckGraph: { status: "verified", reason: "verified project graph" },
        };
      },
    };
    const dualModel = await evaluateChangeModel({
      root: "/repo",
      config: makeAffectedConfig({
        providers: ["glob"],
        globs: [],
        typecheck: { mode: "verified-projects" },
      }),
      diff: coreDiff,
      providers: [dualProvider],
    });
    expect(dualModel.typecheckFallback).toBeNull();
    const target = dualModel.targets.find((t: { id: string }) => t.id === "dual:core-pkg");
    expect(target?.commands.test).toEqual(["pnpm", "exec", "vitest", "run", "packages/core"]);
    expect(target?.commands.typecheck).toEqual([
      "pnpm",
      "exec",
      "tsrs",
      "--noEmit",
      "-p",
      "packages/core/tsconfig.json",
    ]);
    expect(target?.identities.test).toMatch(/^sha256-[a-f0-9]{64}$/u);
    expect(target?.identities.typecheck).toMatch(/^sha256-[a-f0-9]{64}$/u);
    expect(target?.identities.test).not.toBe(target?.identities.typecheck);
  });

  test("unavailable compiler graph or missing typecheck argv produces full-typecheck fallback and never guessed file args", async () => {
    const config = makeAffectedConfig({
      providers: "auto",
      typecheck: {
        mode: "verified-projects",
        projects: [
          {
            id: "broken",
            root: "packages/broken",
            match: ["packages/broken/**"],
            references: ["missing-ref"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/broken/tsconfig.json"],
          },
        ],
      },
      globs: [
        {
          match: "packages/broken/**",
          target: "broken-tests",
          test: ["pnpm", "exec", "vitest", "run", "packages/broken"],
          typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "packages/broken/index.ts"],
        },
      ],
    });
    const diff: DiffCollection = {
      base: "1".repeat(40),
      head: "2".repeat(40),
      testedMergeSha: "2".repeat(40),
      evaluatedSha: "2".repeat(40),
      branch: "ticket/demo-05",
      baseBranchPush: false,
      staged: false,
      changedFiles: [{ path: "packages/broken/index.ts", status: "M" }],
      baseFiles: ["packages/broken/index.ts"],
      candidateFiles: ["packages/broken/index.ts"],
      evaluatedFiles: ["packages/broken/index.ts"],
      snapshotHash: `sha256-${"a".repeat(64)}`,
      readContent: async () => undefined,
      readBlob: async () => undefined,
    };
    const model = await evaluateChangeModel({ root: "/repo", config, diff });

    expect(model.mode).toBe("affected");
    const globTarget = model.targets.find((t: { id: string }) => t.id === "glob:broken-tests");
    expect(globTarget?.commands.test).toEqual(["pnpm", "exec", "vitest", "run", "packages/broken"]);
    expect(globTarget?.commands.typecheck).toBeUndefined();
    expect(globTarget?.identities.typecheck).toBeUndefined();
    expect(model.typecheckFallback).not.toBeNull();
    expect(model.typecheckFallback?.command).toEqual(["pnpm", "exec", "tsrs", "--noEmit"]);
    expect(model.typecheckFallback?.command).not.toContain("packages/broken/index.ts");
    expect(model.typecheckFallback?.reason).toContain("missing-ref");
  });
});
