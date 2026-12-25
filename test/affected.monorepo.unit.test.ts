import { existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, test } from "vitest";
import { classifyForceFullPath, isIgnorableDocumentation } from "../src/affected/forceFull.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
import {
  assertSupportedGlobPattern,
  evaluateMonorepoGraph,
  findRepoFiles,
  hasRepoFile,
  isForbiddenMonorepoRunnerArgv,
  isSafeGitRevision,
  isUnderProjectRoot,
  type MonorepoNativeGraph,
  parseJsonStrict,
  runMonorepoTool,
  uniqueChangedPaths,
} from "../src/affected/monorepoShared.ts";
import { createMoonProvider } from "../src/affected/moonProvider.ts";
import { createNxProvider } from "../src/affected/nxProvider.ts";
import { createTurboProvider } from "../src/affected/turboProvider.ts";
import type { AffectedProvider, AffectedProviderInput, ChangedFile, RepoContext } from "../src/affected/types.ts";
import type { SupermanConfig } from "../src/config.ts";
import { stripJsoncComments } from "../src/core/syntax/jsonc.ts";
import type { ExecHost } from "../src/exec.ts";
import { readSchema, validateSchema } from "../src/schema.ts";
import { configTemplate } from "../src/templates/config.ts";
import { type Call, responderHost } from "./support/execHost.ts";

const SHA_A = "1".repeat(40);
const SHA_B = "2".repeat(40);

function makeConfig(affectedPatch: Record<string, unknown> = {}): SupermanConfig {
  const base = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  base.affected = {
    enabled: true,
    providers: "auto",
    typecheck: { mode: "verified-projects" },
    global: [],
    links: [],
    globs: [],
    ignore: ["docs/**", ".scratch/**"],
    forceFull: [],
    ...affectedPatch,
  };
  return base as unknown as SupermanConfig;
}

async function compositeTsconfigReadBlob(_revision: string, path: string): Promise<string | undefined> {
  return path === "src/tsconfig.json" ? '{"compilerOptions":{"composite":true}}\n' : undefined;
}

function makeInput(params: {
  config: SupermanConfig;
  changed: ChangedFile[];
  baseFiles?: string[];
  candidateFiles?: string[];
  staged?: boolean;
  base?: string;
  head?: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  blobs?: Record<string, string>;
}): AffectedProviderInput {
  const blobs = params.blobs ?? {};
  const repo: RepoContext = {
    root: "/repo",
    config: params.config,
    baseFiles: params.baseFiles ?? [],
    candidateFiles: params.candidateFiles ?? [],
    staged: params.staged ?? false,
    host: params.host,
    env: params.env,
    readBlob: async (revision: string, path: string) => blobs[`${revision}:${path}`] ?? blobs[path],
  };
  return {
    changed: params.changed,
    base: params.base ?? SHA_A,
    head: params.head ?? (params.staged ? "STAGED" : SHA_B),
    repo,
  };
}

describe("config schema affected.targets and forceFull targets runtime asset protection", () => {
  test("config schema accepts valid affected.targets and rejects invalid target entries", () => {
    const schema = readSchema("config");
    const valid = makeConfig({
      targets: {
        core: {
          test: ["pnpm", "exec", "vitest", "run", "packages/core"],
          typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
          kind: "ordinary",
          runtimeAssets: ["packages/core/assets/**"],
          nonImportInputs: ["packages/core/fixtures/**"],
          sourceDependencies: ["src/core/**"],
        },
      },
    });
    expect(validateSchema(valid, schema)).toEqual([]);

    const bad = makeConfig({
      targets: {
        core: {
          test: "vitest run",
          sourceDependencies: [""],
          extra: true,
        },
      },
    });
    const errors = validateSchema(bad, schema) as { pointer: string; message: string }[];
    expect(errors.some((e: { pointer: string }) => e.pointer === "/affected/targets/core/test")).toBe(true);
    expect(errors.some((e: { pointer: string }) => e.pointer === "/affected/targets/core/sourceDependencies/0")).toBe(
      true,
    );
    expect(errors.some((e: { pointer: string }) => e.pointer === "/affected/targets/core/extra")).toBe(true);
  });

  test("classifyForceFullPath classifies turbo.jsonc and isIgnorableDocumentation protects target runtimeAssets and nonImportInputs", () => {
    const cfg = makeConfig({
      ignore: ["docs/**"],
      targets: {
        core: {
          test: ["pnpm", "exec", "vitest", "run", "packages/core"],
          runtimeAssets: ["docs/skills/**"],
          nonImportInputs: ["docs/schemas/**"],
        },
      },
    });
    expect(classifyForceFullPath("turbo.jsonc", cfg)).toMatchObject({
      group: "provider-global",
      file: "turbo.jsonc",
    });
    expect(classifyForceFullPath("TURBO.JSONC", cfg)).toMatchObject({
      group: "provider-global",
      file: "TURBO.JSONC",
    });
    expect(isIgnorableDocumentation("docs/skills/guide.md", cfg)).toBe(false);
    expect(isIgnorableDocumentation("docs/schemas/v1.md", cfg)).toBe(false);
    expect(isIgnorableDocumentation("docs/plain.md", cfg)).toBe(true);
  });
});

describe("monorepoShared helpers, SUP-008 guard, graph verification, and conservative closure", () => {
  test("uniqueChangedPaths, hasRepoFile, isSafeGitRevision, isUnderProjectRoot, and parseJsonStrict edge cases", () => {
    expect(
      uniqueChangedPaths([
        { path: "b.ts", status: "M" },
        { path: "a.ts", oldPath: "c.ts", status: "R" },
        { path: "a.ts", status: "M" },
      ]),
    ).toEqual(["a.ts", "b.ts", "c.ts"]);

    expect(hasRepoFile([".MOON/Workspace.YML"], [".moon/workspace.yml"])).toBe(true);
    expect(hasRepoFile(["src/a.ts"], ["nx.json"])).toBe(false);

    expect(isSafeGitRevision("")).toBe(false);
    expect(isSafeGitRevision("STAGED")).toBe(false);
    expect(isSafeGitRevision("UNBORN")).toBe(false);
    expect(isSafeGitRevision("--option")).toBe(false);
    expect(isSafeGitRevision("bad ref")).toBe(false);
    expect(isSafeGitRevision("HEAD~1")).toBe(true);
    expect(isSafeGitRevision(SHA_A)).toBe(true);

    expect(isUnderProjectRoot("packages/core", "packages/core")).toBe(true);
    expect(isUnderProjectRoot("packages/core/a.ts", "packages/core")).toBe(true);
    expect(isUnderProjectRoot("packages/core-extra/a.ts", "packages/core")).toBe(false);

    expect(() => parseJsonStrict("   ", "test-tool")).toThrow("test-tool returned empty JSON output");
    expect(() => parseJsonStrict("{broken", "test-tool")).toThrow("test-tool returned invalid JSON:");
    expect(parseJsonStrict('{"ok":true}', "test-tool")).toEqual({ ok: true });
  });

  test("isForbiddenMonorepoRunnerArgv rejects monorepo runner launchers, paths, flags, and Windows extensions", () => {
    expect(isForbiddenMonorepoRunnerArgv(["moon", "run", "core:test"])).toBe(true);
    expect(isForbiddenMonorepoRunnerArgv(["moon", "--quiet", "run", "core:test"])).toBe(true);
    expect(isForbiddenMonorepoRunnerArgv(["/usr/local/bin/moon", "ci"])).toBe(true);
    expect(isForbiddenMonorepoRunnerArgv(["C:\\tools\\moon.exe", "RUN", "core:test"])).toBe(true);
    expect(isForbiddenMonorepoRunnerArgv(["pnpm", "exec", "moon.cmd", "run", "core:test"])).toBe(true);
    expect(isForbiddenMonorepoRunnerArgv(["nx.bat", "run", "core:test"])).toBe(true);
    expect(isForbiddenMonorepoRunnerArgv(["npx", "nx", "affected", "-t", "test"])).toBe(true);
    expect(isForbiddenMonorepoRunnerArgv(["nx", "run-many", "-t", "test"])).toBe(true);
    expect(isForbiddenMonorepoRunnerArgv(["turbo", "run", "test"])).toBe(true);
    expect(isForbiddenMonorepoRunnerArgv(["pnpm", "exec", "turbo", "run", "typecheck"])).toBe(true);
    expect(isForbiddenMonorepoRunnerArgv(["moon", "query", "projects"])).toBe(true);
    expect(isForbiddenMonorepoRunnerArgv(["moon", "--version"])).toBe(true);
  });

  test("isForbiddenMonorepoRunnerArgv permits direct test/typecheck runners and non-launcher argument positions", () => {
    expect(isForbiddenMonorepoRunnerArgv(["vitest", "moon", "run"])).toBe(false);
    expect(isForbiddenMonorepoRunnerArgv(["pnpm", "exec", "vitest", "run", "packages/core"])).toBe(false);
    expect(
      isForbiddenMonorepoRunnerArgv(["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"]),
    ).toBe(false);
    expect(isForbiddenMonorepoRunnerArgv(["cargo", "test", "-p", "core"])).toBe(false);
  });

  test("runMonorepoTool merges extraEnv into env, reports ENOENT and exit 127 as provider-missing, reports other non-zero exits with stderr or the exit code, and returns them under allowNonZero", async () => {
    const missingHost = responderHost([[() => true, { throwNotFound: true }]]);
    await expect(
      runMonorepoTool({
        providerId: "moon",
        argv: ["moon", "project-graph", "--json"],
        cwd: "/repo",
        env: { PATH: "/custom/bin" },
        extraEnv: { EXTRA: "1" },
        host: missingHost.host,
      }),
    ).rejects.toThrow(/^provider-missing:moon$/u);
    expect(missingHost.calls[0]?.env).toEqual({
      PATH: "/repo/node_modules/.bin:/custom/bin",
      PNPM_CONFIG_IGNORE_PNPMFILE: "true",
      PNPM_CONFIG_IGNORE_SCRIPTS: "true",
      PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: "false",
      PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
      EXTRA: "1",
    });

    const exit127Host = responderHost([[() => true, { status: 127, stderr: "not found" }]]);
    await expect(
      runMonorepoTool({
        providerId: "nx",
        argv: ["nx", "show", "projects"],
        cwd: "/repo",
        host: exit127Host.host,
      }),
    ).rejects.toThrow(/^provider-missing:nx$/u);

    const nonZeroWithStderr = responderHost([[() => true, { status: 2, stderr: "bad flag\n" }]]);
    await expect(
      runMonorepoTool({
        providerId: "turbo",
        argv: ["turbo", "ls"],
        cwd: "/repo",
        host: nonZeroWithStderr.host,
      }),
    ).rejects.toThrow("turbo ls failed (2): bad flag");

    const nonZeroEmptyStderr = responderHost([[() => true, { status: 3, stderr: "   " }]]);
    await expect(
      runMonorepoTool({
        providerId: "turbo",
        argv: ["turbo", "ls"],
        cwd: "/repo",
        host: nonZeroEmptyStderr.host,
      }),
    ).rejects.toThrow("turbo ls failed (3): exit 3");

    const allowedNonZero = await runMonorepoTool({
      providerId: "turbo",
      argv: ["turbo", "ls"],
      cwd: "/repo",
      host: nonZeroWithStderr.host,
      allowNonZero: true,
    });
    expect(allowedNonZero).toEqual({ status: 2, stdout: "", stderr: "bad flag\n" });
  });

  test("runMonorepoTool maps signal-killed child status null under allowNonZero to status 1 and reports exec overflow", async () => {
    class SignalHost {
      constructor(private readonly program: string) {}
      spawn() {
        const program = this.program;
        return {
          pid: 1,
          stdout: new ReadableStream<Uint8Array>({
            start(controller: ReadableStreamDefaultController<Uint8Array>) {
              if (program === "overflow") {
                controller.enqueue(new Uint8Array(17 * 1024 * 1024));
              }
              controller.close();
            },
          }),
          stderr: new ReadableStream<Uint8Array>({
            start(controller: ReadableStreamDefaultController<Uint8Array>) {
              controller.close();
            },
          }),
          status: Promise.resolve({ code: 0, signal: "SIGKILL" }),
          kill() {},
        };
      }
    }
    const signalHost: ExecHost = {
      Command: SignalHost as unknown as ExecHost["Command"],
      kill() {},
      cwd: () => "/repo",
    };
    const sigRes = await runMonorepoTool({
      providerId: "moon",
      argv: ["moon", "query"],
      cwd: "/repo",
      host: signalHost,
      allowNonZero: true,
    });
    expect(sigRes.status).toBe(1);
    await expect(
      runMonorepoTool({
        providerId: "moon",
        argv: ["overflow"],
        cwd: "/repo",
        host: signalHost,
      }),
    ).rejects.toThrow("overflow failed: spawn overflow ENOBUFS");
  });

  function makeDiamondMonorepoGraphFixture(): { graph: MonorepoNativeGraph; cfgWithExtra: SupermanConfig } {
    const cfg = makeConfig({
      targets: {
        "moon:core": {
          test: ["pnpm", "exec", "vitest", "run", "packages/core"],
          typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
          kind: "cli-process",
          runtimeAssets: ["assets/core/**"],
          nonImportInputs: ["shared/core-schema.json"],
        },
        "packages/mid-b": {
          test: ["pnpm", "exec", "vitest", "run", "packages/mid-b"],
          typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/mid-b/tsconfig.json"],
        },
      },
      globs: [
        {
          match: "packages/mid-a/**",
          target: "mid-a",
          test: ["pnpm", "exec", "vitest", "run", "packages/mid-a"],
        },
        {
          match: "packages/app/**",
          target: "moon:app",
          test: ["pnpm", "exec", "vitest", "run", "packages/app"],
          typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
        },
      ],
      typecheck: {
        mode: "verified-projects",
        projects: [
          {
            id: "mid-a",
            root: "packages/mid-a/",
            match: ["packages/mid-a/**"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/mid-a/tsconfig.json"],
          },
        ],
      },
    });
    const graph: MonorepoNativeGraph = {
      providerId: "moon",
      precision: "project",
      projects: [
        { id: "app", root: "packages/app/", dependencies: ["mid-b", "mid-a"] },
        { id: "mid-b", root: "packages/mid-b", dependencies: ["core"] },
        { id: "mid-a", root: "packages/mid-a", dependencies: ["core"] },
        { id: "core", root: "packages/core", dependencies: ["app"], extraInputs: ["shared/native.txt"] },
        { id: "extra", root: "packages/extra", dependencies: [] },
      ],
      reportedAffected: ["app", "mid-b", "mid-a", "core", "extra"],
      compilerGraphVerified: true,
      compilerGraphReason: "verified moon native project graph",
      toolReasons: new Map([["app", ["moon:mid-a → moon:app (moon-upstream)"]]]),
    };
    const cfgWithExtra = makeConfig({
      targets: {
        ...(cfg.affected as unknown as { targets: Record<string, unknown> }).targets,
        extra: {
          test: ["pnpm", "exec", "vitest", "run", "packages/extra"],
          typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/extra/tsconfig.json"],
        },
      },
      globs: cfg.affected?.globs,
      typecheck: cfg.affected?.typecheck,
    });
    return { graph, cfgWithExtra };
  }

  test("evaluateMonorepoGraph closes diamond and cyclic graphs, handles deletes/renames, merges extra/runtime/non-import inputs, and tolerates conservative over-selection", () => {
    const { graph, cfgWithExtra } = makeDiamondMonorepoGraphFixture();
    const out = evaluateMonorepoGraph(
      graph,
      makeInput({
        config: cfgWithExtra,
        changed: [
          { path: "packages/core/old.ts", status: "D" },
          { path: "packages/mid-b/moved.ts", oldPath: "packages/mid-a/orig.ts", status: "R" },
          { path: "assets/core/skill.md", status: "M" },
          { path: "shared/core-schema.json", status: "M" },
          { path: "shared/native.txt", status: "M" },
          { path: "tools/outside.ts", status: "M" },
        ],
        baseFiles: [
          "packages/core/old.ts",
          "packages/mid-a/orig.ts",
          "assets/core/skill.md",
          "shared/core-schema.json",
          "shared/native.txt",
        ],
        candidateFiles: [
          "packages/app/index.ts",
          "packages/mid-b/moved.ts",
          "packages/extra/index.ts",
          "tools/outside.ts",
        ],
      }),
    );

    expect(out.claimed).toEqual([
      "assets/core/skill.md",
      "packages/core/old.ts",
      "packages/mid-a/orig.ts",
      "packages/mid-b/moved.ts",
      "shared/core-schema.json",
      "shared/native.txt",
    ]);
    expect(out.typecheckGraph).toEqual({ status: "verified", reason: "verified moon native project graph" });
    expect(out.targets.map((t: { id: string }) => t.id)).toEqual([
      "moon:app",
      "moon:core",
      "moon:extra",
      "moon:mid-a",
      "moon:mid-b",
    ]);
    expect(out.targets[0]?.reasons).toContain("moon:mid-a → moon:app (moon-dependent)");
    expect(out.targets[0]?.reasons).toContain("moon:mid-a → moon:app (moon-upstream)");
    expect(out.targets[1]?.kind).toBe("cli-process");
    expect(out.targets[1]?.runtimeAssets).toEqual(["assets/core/skill.md"]);
    expect(out.targets[1]?.nonImportInputs).toEqual(["shared/core-schema.json", "shared/native.txt"]);
    expect(out.targets[1]?.reasons).toEqual([
      "assets/core/skill.md → moon:core (runtime-asset)",
      "packages/core/old.ts → moon:core (moon-root, deleted)",
      "shared/core-schema.json → moon:core (non-import-input)",
      "shared/native.txt → moon:core (native-input)",
    ]);
    expect(out.targets[2]?.reasons).toEqual(["moon:extra (reported by moon affected query)"]);
    expect(out.targets[3]?.reasons).toEqual(["packages/mid-a/orig.ts → moon:mid-a (moon-root, renamed-from)"]);
    expect(out.targets[4]?.reasons).toEqual(["packages/mid-b/moved.ts → moon:mid-b (moon-root, renamed-to)"]);
  });

  test("evaluateMonorepoGraph disables target typecheck commands when compilerGraphVerified is false even if typecheck argv is configured", () => {
    const { graph, cfgWithExtra } = makeDiamondMonorepoGraphFixture();
    const unverifiedOut = evaluateMonorepoGraph(
      { ...graph, compilerGraphVerified: false, compilerGraphReason: "graph incomplete for compiler scope" },
      makeInput({
        config: cfgWithExtra,
        changed: [{ path: "packages/core/old.ts", status: "D" }],
        baseFiles: ["packages/core/old.ts"],
      }),
    );
    expect(unverifiedOut.typecheckGraph).toEqual({
      status: "unavailable",
      reason: "graph incomplete for compiler scope",
    });
    expect(unverifiedOut.targets.every((t: { commands: { typecheck?: string[] } }) => !t.commands.typecheck)).toBe(
      true,
    );
  });

  function makeInvalidGraphFixture(): { baseInput: AffectedProviderInput; baseGraph: MonorepoNativeGraph } {
    const cfg = makeConfig({
      targets: {
        core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
        app: { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
        extra: { test: ["pnpm", "exec", "vitest", "run", "packages/extra"] },
      },
    });
    const baseInput = makeInput({
      config: cfg,
      changed: [{ path: "packages/core/index.ts", status: "M" }],
      candidateFiles: ["packages/core/index.ts", "packages/app/index.ts"],
    });
    const baseGraph: MonorepoNativeGraph = {
      providerId: "nx",
      precision: "project",
      projects: [
        { id: "core", root: "packages/core", dependencies: [] },
        { id: "app", root: "packages/app", dependencies: ["core"] },
      ],
      reportedAffected: ["core", "app"],
      compilerGraphVerified: true,
      compilerGraphReason: "ok",
    };
    return { baseInput, baseGraph };
  }

  test("evaluateMonorepoGraph fails closed on a global trigger, an empty graph, empty or duplicate ids, invalid or overlapping roots, unknown dependencies or affected ids, and an omitted changed or dependent project", () => {
    const { baseInput, baseGraph } = makeInvalidGraphFixture();
    expect(() => evaluateMonorepoGraph({ ...baseGraph, globalTriggerReason: "shared global" }, baseInput)).toThrow(
      "nx global/workspace input trigger: shared global",
    );
    expect(() => evaluateMonorepoGraph({ ...baseGraph, projects: [] }, baseInput)).toThrow(
      "nx native graph contains no projects",
    );
    expect(() =>
      evaluateMonorepoGraph(
        { ...baseGraph, projects: [{ id: "  ", root: "packages/a", dependencies: [] }] },
        baseInput,
      ),
    ).toThrow("empty id");
    expect(() =>
      evaluateMonorepoGraph(
        {
          ...baseGraph,
          projects: [
            { id: "core", root: "packages/core", dependencies: [] },
            { id: "core", root: "packages/other", dependencies: [] },
          ],
        },
        baseInput,
      ),
    ).toThrow("duplicate project id: core");
    expect(() =>
      evaluateMonorepoGraph({ ...baseGraph, projects: [{ id: "core", root: "", dependencies: [] }] }, baseInput),
    ).toThrow("invalid root path");
    expect(() =>
      evaluateMonorepoGraph({ ...baseGraph, projects: [{ id: "core", root: "C:\\abs", dependencies: [] }] }, baseInput),
    ).toThrow("invalid root path");
    expect(() =>
      evaluateMonorepoGraph({ ...baseGraph, projects: [{ id: "core", root: ".", dependencies: [] }] }, baseInput),
    ).toThrow("invalid root path");
    expect(() =>
      evaluateMonorepoGraph({ ...baseGraph, projects: [{ id: "core", root: "..", dependencies: [] }] }, baseInput),
    ).toThrow("invalid root path");
    expect(() =>
      evaluateMonorepoGraph(
        { ...baseGraph, projects: [{ id: "core", root: "../escape", dependencies: [] }] },
        baseInput,
      ),
    ).toThrow("invalid root path");
    expect(() =>
      evaluateMonorepoGraph(
        { ...baseGraph, projects: [{ id: "core", root: "/abs/root", dependencies: [] }] },
        baseInput,
      ),
    ).toThrow("invalid root path");
    expect(() =>
      evaluateMonorepoGraph(
        {
          ...baseGraph,
          projects: [
            { id: "outer", root: "packages", dependencies: [] },
            { id: "sibling", root: "packages-extra", dependencies: [] },
            { id: "core", root: "packages/core", dependencies: [] },
          ],
          reportedAffected: ["outer", "core"],
        },
        baseInput,
      ),
    ).toThrow("overlapping project roots");
    expect(() =>
      evaluateMonorepoGraph(
        { ...baseGraph, projects: [{ id: "core", root: "packages/core", dependencies: ["missing"] }] },
        baseInput,
      ),
    ).toThrow("references unknown dependency missing");
    expect(() => evaluateMonorepoGraph({ ...baseGraph, reportedAffected: ["core", "ghost"] }, baseInput)).toThrow(
      "unknown affected project id not in native graph: ghost",
    );
    expect(() => evaluateMonorepoGraph({ ...baseGraph, reportedAffected: ["app"] }, baseInput)).toThrow(
      "omitted changed project core",
    );
    expect(() => evaluateMonorepoGraph({ ...baseGraph, reportedAffected: ["core"] }, baseInput)).toThrow(
      "omitted reverse dependent app present in native graph",
    );
  });

  test("evaluateMonorepoGraph fails closed when a tool over-selects an extra project without including that project's reverse dependent", () => {
    const { baseInput, baseGraph } = makeInvalidGraphFixture();
    expect(() =>
      evaluateMonorepoGraph(
        {
          ...baseGraph,
          projects: [
            { id: "core", root: "packages/core", dependencies: [] },
            { id: "app", root: "packages/app", dependencies: ["core"] },
            { id: "extra", root: "packages/extra", dependencies: [] },
            { id: "extra-dep", root: "packages/extra-dep", dependencies: ["extra"] },
          ],
          reportedAffected: ["core", "app", "extra"],
        },
        baseInput,
      ),
    ).toThrow("omitted reverse dependent extra-dep of reported project");
  });

  test("evaluateMonorepoGraph rejects forbidden monorepo runners on typecheck argv as well as test argv", () => {
    const { baseGraph } = makeInvalidGraphFixture();
    const badTcCfg = makeConfig({
      targets: {
        core: {
          test: ["pnpm", "exec", "vitest", "run", "packages/core"],
          typecheck: ["nx", "run", "core:typecheck"],
        },
        app: { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
      },
    });
    expect(() =>
      evaluateMonorepoGraph(
        baseGraph,
        makeInput({ config: badTcCfg, changed: [{ path: "packages/core/index.ts", status: "M" }] }),
      ),
    ).toThrow("SUP-008");

    const badTestCfg = makeConfig({
      targets: {
        core: { test: ["moon", "run", "core:test"] },
        app: { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
      },
    });
    expect(() =>
      evaluateMonorepoGraph(
        baseGraph,
        makeInput({ config: badTestCfg, changed: [{ path: "packages/core/index.ts", status: "M" }] }),
      ),
    ).toThrow("SUP-008");
  });

  test("evaluateMonorepoGraph fails closed on missing test argv without config.affected and names the alphabetically first project that lacks typecheck argv", () => {
    const { baseInput, baseGraph } = makeInvalidGraphFixture();
    const noAffectedCfg = { ...makeConfig() } as unknown as Record<string, unknown>;
    delete noAffectedCfg.affected;
    expect(() =>
      evaluateMonorepoGraph(
        baseGraph,
        makeInput({
          config: noAffectedCfg as unknown as SupermanConfig,
          changed: [{ path: "packages/core/index.ts", status: "M" }],
        }),
      ),
    ).toThrow("no configured test argv");

    const missingTcOut = evaluateMonorepoGraph(baseGraph, baseInput);
    expect(missingTcOut.typecheckGraph).toEqual({
      status: "unavailable",
      reason: "nx project app is missing explicit complete-project typecheck argv",
    });
  });
});

describe("moonProvider parser and dialect branches", () => {
  const moon = createMoonProvider();
  const cfg = makeConfig({
    targets: {
      core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
      app: { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
    },
  });
  const validGraph = JSON.stringify({
    graph: { nodes: [0, 1], edges: [[0, 1, "production"]], edge_property: "directed" },
    data: {
      "0": { id: "app", source: "packages/app", dependencies: [{ id: "core" }] },
      "1": { id: "core", source: "packages/core" },
    },
  });

  test("detects .moon/workspace.yml and .moon/workspace.yaml and handles empty diff", async () => {
    expect(
      await moon.detect(makeInput({ config: cfg, changed: [], candidateFiles: [".moon/workspace.yml"] }).repo),
    ).toBe(true);
    expect(
      await moon.detect(makeInput({ config: cfg, changed: [], candidateFiles: [".moon/workspace.yaml"] }).repo),
    ).toBe(true);
    expect(await moon.detect(makeInput({ config: cfg, changed: [], candidateFiles: ["src/a.ts"] }).repo)).toBe(false);

    const { host, calls } = responderHost([[() => true, { stdout: validGraph }]]);
    const emptyOut = await moon.affected(makeInput({ config: cfg, changed: [], host }));
    expect(emptyOut.targets).toEqual([]);
    expect(emptyOut.claimed).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  test("moonProvider rejects malformed project-graph, malformed affected responses, and project source mismatches", async () => {
    const badGraphs: [string, RegExp][] = [
      ["[]", /non-object JSON/u],
      [JSON.stringify({ graph: {}, data: {} }), /missing required graph\.nodes/u],
      [
        JSON.stringify({ graph: { nodes: [], edges: [], edge_property: "undirected" }, data: {} }),
        /unsupported edge_property/u,
      ],
      [JSON.stringify({ graph: { nodes: ["bad"], edges: [] }, data: {} }), /non-integer node index/u],
      [JSON.stringify({ graph: { nodes: [0], edges: [] }, data: { "0": null } }), /missing id or source/u],
      [JSON.stringify({ graph: { nodes: [0], edges: [] }, data: { "0": { id: "app" } } }), /missing id or source/u],
      [
        JSON.stringify({
          graph: { nodes: [0], edges: [] },
          data: { "0": { id: "app", source: "packages/app", dependencies: "bad" } },
        }),
        /malformed dependencies/u,
      ],
      [
        JSON.stringify({
          graph: { nodes: [0], edges: [] },
          data: { "0": { id: "app", source: "packages/app", dependencies: [null] } },
        }),
        /dependency without id/u,
      ],
      [
        JSON.stringify({
          graph: { nodes: [0], edges: [] },
          data: { "0": { id: "app", source: "packages/app", dependencies: [{}] } },
        }),
        /dependency without id/u,
      ],
      [
        JSON.stringify({ graph: { nodes: [0], edges: [[0]] }, data: { "0": { id: "app", source: "packages/app" } } }),
        /malformed edge tuple/u,
      ],
      [
        JSON.stringify({
          graph: { nodes: [0], edges: [[0, 9]] },
          data: { "0": { id: "app", source: "packages/app" } },
        }),
        /unknown node index/u,
      ],
    ];
    for (const [graphJson, pattern] of badGraphs) {
      const { host } = responderHost([[() => true, { stdout: graphJson }]]);
      await expect(
        moon.affected(makeInput({ config: cfg, changed: [{ path: "packages/core/a.ts", status: "M" }], host })),
      ).rejects.toThrow(pattern);
    }

    const badAffected: [string, RegExp][] = [
      ["[]", /non-object JSON/u],
      [JSON.stringify({ projects: [null] }), /missing id/u],
      [JSON.stringify({ projects: [{}] }), /missing id/u],
      [JSON.stringify({ projects: [{ id: "core", source: "packages/wrong" }] }), /disagrees with project-graph/u],
      [
        JSON.stringify({ projects: [], options: { affected: { projects: { core: "bad" } } } }),
        /metadata for project core is malformed/u,
      ],
      [JSON.stringify({ projects: { core: "bad" } }), /metadata for project core is malformed/u],
      [JSON.stringify({ projects: 123 }), /unrecognized JSON schema/u],
    ];
    for (const [affectedJson, pattern] of badAffected) {
      const { host } = responderHost([
        [(call: Call) => call.args[0] === "project-graph", { stdout: validGraph }],
        [() => true, { stdout: affectedJson }],
      ]);
      await expect(
        moon.affected(makeInput({ config: cfg, changed: [{ path: "packages/core/a.ts", status: "M" }], host })),
      ).rejects.toThrow(pattern);
    }
  });

  test("moonProvider forces full via globalTriggerReason on project-level moon.yml changes", async () => {
    const { host: cfgHost } = responderHost([
      [(call: Call) => call.args[0] === "project-graph", { stdout: validGraph }],
      [
        () => true,
        {
          stdout: JSON.stringify({
            projects: { app: { upstream: ["core", ""], other: false }, core: { other: false } },
          }),
        },
      ],
    ]);
    await expect(
      moon.affected(
        makeInput({ config: cfg, changed: [{ path: "packages/core/moon.yml", status: "M" }], host: cfgHost }),
      ),
    ).rejects.toThrow("moon project config changed: packages/core/moon.yml");
  });

  test("moonProvider parses v1 query responses cleanly when options.affected.projects is omitted", async () => {
    const { host: v1BareHost } = responderHost([
      [(call: Call) => call.args[0] === "project-graph", { stdout: validGraph }],
      [
        () => true,
        {
          stdout: JSON.stringify({
            projects: [
              { id: "app", source: "packages/app" },
              { id: "core", source: "packages/core/" },
            ],
          }),
        },
      ],
    ]);
    const v1BareOut = await moon.affected(
      makeInput({ config: cfg, changed: [{ path: "packages/core/index.ts", status: "M" }], host: v1BareHost }),
    );
    expect(v1BareOut.targets.map((t: { id: string }) => t.id)).toEqual(["moon:app", "moon:core"]);
  });
});

describe("nxProvider parser, global inputs, and error branches", () => {
  const nx = createNxProvider();
  const cfg = makeConfig({
    targets: {
      core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
      app: { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
    },
  });

  function nxHostForGraph(graphPayload: string | null, affectedPayload = '["core","app"]'): ExecHost {
    return responderHost([
      [
        (call: Call) => call.args[0] === "graph",
        (call: Call) => {
          const flag = call.args.find((arg: string) => arg.startsWith("--file="));
          if (flag && graphPayload !== null) writeFileSync(flag.slice("--file=".length), graphPayload, "utf8");
          return { stdout: "" };
        },
      ],
      [(call: Call) => call.args[0] === "show", { stdout: affectedPayload }],
    ]).host;
  }

  const richNxGraph = JSON.stringify({
    graph: {
      nodes: {
        core: { data: { root: "packages/core", implicitDependencies: ["core"] } },
        app: { data: { root: "packages/app", implicitDependencies: ["core"] } },
      },
      externalNodes: { "npm:vitest": { name: "npm:vitest" } },
      dependencies: {
        core: [
          { source: "core", target: "core" },
          { source: "core", target: "npm:vitest" },
        ],
        app: [{ source: "app", target: "core" }],
      },
    },
  });

  test("nxProvider detects nx.json, parses self-edges and implicitDependencies, and selects nothing for an empty diff even though nx show projects would report projects", async () => {
    expect(await nx.detect(makeInput({ config: cfg, changed: [], candidateFiles: ["nx.json"] }).repo)).toBe(true);
    expect(await nx.detect(makeInput({ config: cfg, changed: [], candidateFiles: ["src/a.ts"] }).repo)).toBe(false);

    const host = nxHostForGraph(richNxGraph);
    const emptyOut = await nx.affected(makeInput({ config: cfg, changed: [], host }));
    expect(emptyOut.targets).toEqual([]);
  });

  test("nxProvider tolerates externalNodes and non-matching object fileset namedInputs while triggering global full on matching namedInputs or project.json", async () => {
    const host = nxHostForGraph(richNxGraph);
    const okOut = await nx.affected(
      makeInput({
        config: cfg,
        changed: [{ path: "packages/core/index.ts", status: "M" }],
        host,
        blobs: {
          "nx.json": JSON.stringify({
            namedInputs: {
              ignored: "not-an-array",
              shared: [{ fileset: "{workspaceRoot}/shared/global.json" }, "{projectRoot}/**/*"],
            },
          }),
        },
      }),
    );
    expect(okOut.targets.map((t: { id: string }) => t.id)).toEqual(["nx:app", "nx:core"]);

    await expect(
      nx.affected(
        makeInput({
          config: cfg,
          changed: [{ path: "shared/global.json", status: "M" }],
          host,
          blobs: {
            "nx.json": JSON.stringify({
              namedInputs: { shared: [{ fileset: "{workspaceRoot}/shared/global.json" }] },
            }),
          },
        }),
      ),
    ).rejects.toThrow("nx workspace global input changed: shared/global.json");

    await expect(
      nx.affected(makeInput({ config: cfg, changed: [{ path: "packages/core/project.json", status: "M" }], host })),
    ).rejects.toThrow("nx project config changed: packages/core/project.json");
  });

  test("nxProvider fails closed on non-object or malformed nx.json", async () => {
    const host = nxHostForGraph(richNxGraph);
    await expect(
      nx.affected(
        makeInput({
          config: cfg,
          changed: [{ path: "packages/core/index.ts", status: "M" }],
          host,
          blobs: { "nx.json": "[]" },
        }),
      ),
    ).rejects.toThrow("nx.json returned non-object JSON");

    await expect(
      nx.affected(
        makeInput({
          config: cfg,
          changed: [{ path: "packages/core/index.ts", status: "M" }],
          host,
          blobs: { "nx.json": "{bad" },
        }),
      ),
    ).rejects.toThrow("nx.json returned invalid JSON");
  });

  test("rejects unsafe refs, unwritten graph file, malformed nx graph, and malformed affected list", async () => {
    await expect(nx.affected(makeInput({ config: cfg, changed: [], base: "--bad" }))).rejects.toThrow(
      "committed git base/head revisions",
    );
    await expect(nx.affected(makeInput({ config: cfg, changed: [], head: "--bad" }))).rejects.toThrow(
      "committed git base/head revisions",
    );

    await expect(nx.affected(makeInput({ config: cfg, changed: [], host: nxHostForGraph(null) }))).rejects.toThrow(
      "without writing graph JSON",
    );

    const badGraphs: [string, RegExp][] = [
      ["[]", /missing required graph\.nodes/u],
      [JSON.stringify({ graph: null }), /missing required graph\.nodes/u],
      [JSON.stringify({ graph: {} }), /missing required graph\.nodes/u],
      [JSON.stringify({ graph: { nodes: { core: null }, dependencies: { core: [] } } }), /missing data\.root/u],
      [
        JSON.stringify({ graph: { nodes: { core: { data: null } }, dependencies: { core: [] } } }),
        /missing data\.root/u,
      ],
      [JSON.stringify({ graph: { nodes: { core: { data: {} } }, dependencies: { core: [] } } }), /missing data\.root/u],
      [
        JSON.stringify({ graph: { nodes: { core: { data: { root: "packages/core" } } }, dependencies: {} } }),
        /missing dependency list/u,
      ],
      [
        JSON.stringify({
          graph: { nodes: { core: { data: { root: "packages/core" } } }, dependencies: { core: [null] } },
        }),
        /malformed dependency edge/u,
      ],
      [
        JSON.stringify({
          graph: {
            nodes: { core: { data: { root: "packages/core" } } },
            dependencies: { core: [{ source: "wrong", target: "core" }] },
          },
        }),
        /malformed dependency edge/u,
      ],
      [
        JSON.stringify({
          graph: {
            nodes: { core: { data: { root: "packages/core" } } },
            dependencies: { core: [{ source: "core", target: "unknown" }] },
          },
        }),
        /unknown target: unknown/u,
      ],
      [
        JSON.stringify({
          graph: {
            nodes: { core: { data: { root: "packages/core", implicitDependencies: "bad" } } },
            dependencies: { core: [] },
          },
        }),
        /malformed implicitDependencies/u,
      ],
      [
        JSON.stringify({
          graph: {
            nodes: { core: { data: { root: "packages/core", implicitDependencies: ["!app"] } } },
            dependencies: { core: [] },
          },
        }),
        /non-static implicitDependency/u,
      ],
      [
        JSON.stringify({
          graph: {
            nodes: { core: { data: { root: "packages/core", implicitDependencies: ["packages/*"] } } },
            dependencies: { core: [] },
          },
        }),
        /non-static implicitDependency/u,
      ],
      [
        JSON.stringify({
          graph: {
            nodes: { core: { data: { root: "packages/core", implicitDependencies: ["ghost"] } } },
            dependencies: { core: [] },
          },
        }),
        /unknown implicitDependency: ghost/u,
      ],
    ];
    for (const [graphJson, pattern] of badGraphs) {
      await expect(
        nx.affected(makeInput({ config: cfg, changed: [], host: nxHostForGraph(graphJson) })),
      ).rejects.toThrow(pattern);
    }

    const validGraph = JSON.stringify({
      graph: { nodes: { core: { data: { root: "packages/core" } } }, dependencies: { core: [] } },
    });
    await expect(
      nx.affected(
        makeInput({
          config: cfg,
          changed: [{ path: "packages/core/a.ts", status: "M" }],
          host: nxHostForGraph(validGraph, '{"not":"array"}'),
        }),
      ),
    ).rejects.toThrow("did not return a JSON array");
    await expect(
      nx.affected(
        makeInput({
          config: cfg,
          changed: [{ path: "packages/core/a.ts", status: "M" }],
          host: nxHostForGraph(validGraph, '[""]'),
        }),
      ),
    ).rejects.toThrow("non-string or empty project id");
  });
});

describe("turboProvider parser, package.json graph cross-check, and error branches", () => {
  const turbo = createTurboProvider();
  const cfg = makeConfig({
    targets: {
      "@ws/core": { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
      "@ws/app": { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
    },
  });
  const lsTwo = JSON.stringify({
    packages: {
      items: [
        { name: "@ws/core", path: "packages/core" },
        { name: "@ws/app", path: "packages/app" },
      ],
    },
  });

  const pkgTwoBlobs = {
    "packages/core/package.json": JSON.stringify({ name: "@ws/core" }),
    "packages/app/package.json": JSON.stringify({ name: "@ws/app" }),
  };
  const pkgThreeBlobs = {
    ...pkgTwoBlobs,
    "packages/idle/package.json": JSON.stringify({ name: "@ws/idle" }),
  };

  const dryWithExternalInput = JSON.stringify({
    globalCacheInputs: { files: { "package.json": "h" } },
    packages: ["@ws/core", "@ws/app"],
    tasks: [
      {
        package: "@ws/core",
        directory: "packages/core",
        dependencies: ["@ws/core#build"],
        dependents: ["@ws/core#lint"],
        inputs: { "index.ts": "h1", "../../shared/extra.json": "h2" },
      },
      {
        package: "@ws/app",
        directory: "packages/app",
        dependencies: [],
        dependents: [],
        inputs: { "index.ts": "h3" },
      },
    ],
  });

  test("turboProvider detects turbo.json and turbo.jsonc and selects both packages for an external task input when @ws/app has its package.json only at the base revision", async () => {
    expect(await turbo.detect(makeInput({ config: cfg, changed: [], candidateFiles: ["turbo.json"] }).repo)).toBe(true);
    expect(await turbo.detect(makeInput({ config: cfg, changed: [], candidateFiles: ["turbo.jsonc"] }).repo)).toBe(
      true,
    );
    expect(await turbo.detect(makeInput({ config: cfg, changed: [], candidateFiles: ["src/a.ts"] }).repo)).toBe(false);

    const { host } = responderHost([
      [(call: Call) => call.args[0] === "ls", { stdout: lsTwo }],
      [(call: Call) => call.args[0] === "run", { stdout: dryWithExternalInput }],
    ]);

    const out = await turbo.affected(
      makeInput({
        config: cfg,
        changed: [{ path: "shared/extra.json", status: "M" }],
        host,
        blobs: {
          "packages/core/package.json": JSON.stringify({ name: "@ws/core" }),
          [`${SHA_A}:packages/app/package.json`]: JSON.stringify({
            name: "@ws/app",
            devDependencies: { "@ws/core": "workspace:*", "@ws/app": "workspace:*", external: "1.0.0" },
          }),
          "turbo.jsonc": JSON.stringify({ globalDependencies: ["global-only/**"] }),
        },
      }),
    );
    expect(out.claimed).toEqual(["shared/extra.json"]);
    expect(out.targets.map((t: { id: string }) => t.id)).toEqual(["turbo:@ws/app", "turbo:@ws/core"]);
  });

  test("turboProvider triggers full on matching globalDependencies and on a package-level turbo.jsonc change", async () => {
    const { host } = responderHost([
      [(call: Call) => call.args[0] === "ls", { stdout: lsTwo }],
      [(call: Call) => call.args[0] === "run", { stdout: dryWithExternalInput }],
    ]);
    await expect(
      turbo.affected(
        makeInput({
          config: cfg,
          changed: [{ path: "global-only/a.txt", status: "M" }],
          host,
          blobs: { ...pkgTwoBlobs, "turbo.json": JSON.stringify({ globalDependencies: ["global-only/**"] }) },
        }),
      ),
    ).rejects.toThrow("turbo globalDependencies input changed: global-only/a.txt");

    await expect(
      turbo.affected(
        makeInput({
          config: cfg,
          changed: [{ path: "packages/core/turbo.jsonc", status: "M" }],
          host,
          blobs: pkgTwoBlobs,
        }),
      ),
    ).rejects.toThrow("turbo package config changed: packages/core/turbo.jsonc");
  });

  test("turboProvider allows an unaffected workspace package without tasks and an empty or non-object turbo.jsonc and fails closed on an unparseable turbo.json", async () => {
    const lsThree = JSON.stringify({
      packages: {
        items: [
          { name: "@ws/core", path: "packages/core" },
          { name: "@ws/app", path: "packages/app" },
          { name: "@ws/idle", path: "packages/idle" },
        ],
      },
    });
    const { host: idleHost } = responderHost([
      [
        (call: Call) => call.args[0] === "ls" && call.args.some((a: string) => a.startsWith("--filter=")),
        { stdout: lsTwo },
      ],
      [(call: Call) => call.args[0] === "ls", { stdout: lsThree }],
      [(call: Call) => call.args[0] === "run", { stdout: dryWithExternalInput }],
    ]);
    const noGlobalDepsOut = await turbo.affected(
      makeInput({
        config: cfg,
        changed: [{ path: "packages/core/index.ts", status: "M" }],
        host: idleHost,
        blobs: { ...pkgThreeBlobs, "turbo.jsonc": "{}" },
      }),
    );
    expect(noGlobalDepsOut.targets.map((t: { id: string }) => t.id)).toEqual(["turbo:@ws/app", "turbo:@ws/core"]);

    const nonObjTurboOut = await turbo.affected(
      makeInput({
        config: cfg,
        changed: [{ path: "packages/core/index.ts", status: "M" }],
        host: idleHost,
        blobs: { ...pkgThreeBlobs, "turbo.jsonc": "[]" },
      }),
    );
    expect(nonObjTurboOut.targets.map((t: { id: string }) => t.id)).toEqual(["turbo:@ws/app", "turbo:@ws/core"]);

    await expect(
      turbo.affected(
        makeInput({
          config: cfg,
          changed: [{ path: "packages/core/index.ts", status: "M" }],
          host: idleHost,
          blobs: { ...pkgThreeBlobs, "turbo.json": "{bad" },
        }),
      ),
    ).rejects.toThrow("turbo.json returned invalid JSON");
  });

  test("turboProvider rejects unsafe git refs, malformed turbo ls output, and ls vs dry-run path mismatches", async () => {
    await expect(turbo.affected(makeInput({ config: cfg, changed: [], base: "--bad" }))).rejects.toThrow(
      "committed git base/head revisions",
    );

    for (const [lsJson, pattern] of [
      ["[]", /missing packages\.items/u],
      ["{}", /missing packages\.items/u],
      [JSON.stringify({ packages: { items: [null] } }), /missing name or path/u],
      [JSON.stringify({ packages: { items: [{ name: "@ws/core" }] } }), /missing name or path/u],
    ] as [string, RegExp][]) {
      const { host } = responderHost([[() => true, { stdout: lsJson }]]);
      await expect(
        turbo.affected(
          makeInput({
            config: cfg,
            changed: [{ path: "packages/core/a.ts", status: "M" }],
            host,
            blobs: pkgTwoBlobs,
          }),
        ),
      ).rejects.toThrow(pattern);
    }

    const mismatchDry = JSON.stringify({
      globalCacheInputs: { files: {} },
      packages: ["@ws/core"],
      tasks: [{ package: "@ws/core", directory: "packages/other", dependencies: [], dependents: [], inputs: {} }],
    });
    const { host: mismatchHost } = responderHost([
      [(call: Call) => call.args[0] === "ls", { stdout: lsTwo }],
      [(call: Call) => call.args[0] === "run", { stdout: mismatchDry }],
    ]);
    await expect(
      turbo.affected(
        makeInput({ config: cfg, changed: [{ path: "packages/core/a.ts", status: "M" }], host: mismatchHost }),
      ),
    ).rejects.toThrow("path mismatch");
  });

  test("turboProvider rejects malformed dry-run payloads, empty tasks, unknown dependent packages, and invalid package.json", async () => {
    const badDryPayloads: [string, RegExp][] = [
      ["[]", /missing required globalCacheInputs\.files/u],
      [JSON.stringify({ globalCacheInputs: null }), /missing required globalCacheInputs\.files/u],
      ["{}", /missing required globalCacheInputs\.files/u],
      [JSON.stringify({ globalCacheInputs: { files: {} }, packages: [""], tasks: [] }), /invalid package name/u],
      [
        JSON.stringify({ globalCacheInputs: { files: {} }, packages: ["@ws/core"], tasks: [] }),
        /no task graph evidence/u,
      ],
      [
        JSON.stringify({ globalCacheInputs: { files: {} }, packages: ["@ws/core"], tasks: [null] }),
        /missing package, directory/u,
      ],
      [
        JSON.stringify({ globalCacheInputs: { files: {} }, packages: ["@ws/core"], tasks: [{}] }),
        /missing package, directory/u,
      ],
      [
        JSON.stringify({
          globalCacheInputs: { files: {} },
          packages: ["@ws/core"],
          tasks: [{ package: "@ws/core", directory: "packages/core", dependencies: [123], dependents: [], inputs: {} }],
        }),
        /malformed dependency id/u,
      ],
      [
        JSON.stringify({
          globalCacheInputs: { files: {} },
          packages: ["@ws/core"],
          tasks: [
            { package: "@ws/core", directory: "packages/core", dependencies: ["badid"], dependents: [], inputs: {} },
          ],
        }),
        /malformed dependency id/u,
      ],
      [
        JSON.stringify({
          globalCacheInputs: { files: {} },
          packages: ["@ws/core"],
          tasks: [{ package: "@ws/core", directory: "packages/core", dependencies: [], dependents: [123], inputs: {} }],
        }),
        /malformed dependent id/u,
      ],
      [
        JSON.stringify({
          globalCacheInputs: { files: {} },
          packages: ["@ws/core"],
          tasks: [
            { package: "@ws/core", directory: "packages/core", dependencies: [], dependents: ["#test"], inputs: {} },
          ],
        }),
        /malformed dependent id/u,
      ],
      [
        JSON.stringify({
          globalCacheInputs: { files: {} },
          packages: ["@ws/core"],
          tasks: [
            {
              package: "@ws/core",
              directory: "packages/core",
              dependencies: [],
              dependents: ["@ws/ghost#test"],
              inputs: {},
            },
          ],
        }),
        /missing from workspace packages/u,
      ],
    ];
    for (const [dryJson, pattern] of badDryPayloads) {
      const { host } = responderHost([
        [(call: Call) => call.args[0] === "ls", { stdout: lsTwo }],
        [(call: Call) => call.args[0] === "run", { stdout: dryJson }],
      ]);
      await expect(
        turbo.affected(
          makeInput({
            config: cfg,
            changed: [{ path: "packages/core/a.ts", status: "M" }],
            host,
            blobs: pkgTwoBlobs,
          }),
        ),
      ).rejects.toThrow(pattern);
    }

    const validDry = JSON.stringify({
      globalCacheInputs: { files: {} },
      packages: ["@ws/core", "@ws/app"],
      tasks: [
        { package: "@ws/core", directory: "packages/core", dependencies: [], dependents: ["@ws/app#test"], inputs: {} },
        { package: "@ws/app", directory: "packages/app", dependencies: ["@ws/core#test"], dependents: [], inputs: {} },
      ],
    });
    const { host: badPkgHost } = responderHost([
      [(call: Call) => call.args[0] === "ls", { stdout: lsTwo }],
      [(call: Call) => call.args[0] === "run", { stdout: validDry }],
    ]);
    await expect(
      turbo.affected(
        makeInput({
          config: cfg,
          changed: [{ path: "packages/core/a.ts", status: "M" }],
          host: badPkgHost,
          blobs: { "packages/core/package.json": "{invalid" },
        }),
      ),
    ).rejects.toThrow("packages/core/package.json returned invalid JSON");
  });
});

describe("model.ts monorepo-to-language precedence and fallthrough branches", () => {
  function makeDiff(changedFiles: ChangedFile[], files: string[]) {
    return {
      base: SHA_A,
      head: SHA_B,
      evaluatedSha: SHA_B,
      branch: "ticket/mono-15",
      baseBranchPush: false,
      staged: false,
      changedFiles,
      baseFiles: files,
      candidateFiles: files,
      evaluatedFiles: files,
      snapshotHash: `sha256-${"0".repeat(64)}`,
      readContent: async () => undefined,
      readBlob: async () => undefined,
    };
  }

  function makeMoonAndTsStubs(): {
    stubMoon: AffectedProvider;
    stubTs: AffectedProvider;
    getTsCalls: () => number;
    seenByTs: ChangedFile[][];
  } {
    let tsCalls = 0;
    const seenByTs: ChangedFile[][] = [];
    const stubMoon: AffectedProvider = {
      id: "moon",
      async detect() {
        return true;
      },
      async affected(input: AffectedProviderInput) {
        const claimed = input.changed
          .flatMap((c: ChangedFile) => (c.oldPath ? [c.oldPath, c.path] : [c.path]))
          .filter((p: string) => p.startsWith("packages/core/"));
        return {
          targets: [
            {
              id: "core",
              files: ["packages/core/new.ts"],
              commands: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
              reasons: ["moon-root"],
            },
          ],
          claimed,
          precision: "project",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "test-only" },
        };
      },
    };
    const stubTs: AffectedProvider = {
      id: "ts",
      async detect() {
        return true;
      },
      async affected(input: AffectedProviderInput) {
        tsCalls += 1;
        seenByTs.push(input.changed);
        const files = input.changed.flatMap((c: ChangedFile) => (c.oldPath ? [c.oldPath, c.path] : [c.path]));
        return {
          targets: [
            {
              id: "unit",
              files,
              commands: { test: ["pnpm", "exec", "vitest", "run", "test/unit.test.ts"] },
              reasons: ["ts-import"],
            },
          ],
          claimed: files,
          precision: "file",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "test-only" },
        };
      },
    };
    return { stubMoon, stubTs, getTsCalls: () => tsCalls, seenByTs };
  }

  test("evaluateChangeModel skips downstream TS provider when moon claims 100% of changed files and forwards cross-boundary renames", async () => {
    const cfg = makeConfig({ providers: ["moon", "ts"] });
    const { stubMoon, stubTs, getTsCalls, seenByTs } = makeMoonAndTsStubs();

    const fullClaimed = await evaluateChangeModel({
      root: "/repo",
      config: cfg,
      diff: makeDiff([{ path: "packages/core/new.ts", status: "M" }], ["packages/core/new.ts"]),
      providers: [stubMoon, stubTs],
      criticalCases: [],
    });
    expect(fullClaimed.mode).toBe("affected");
    expect(getTsCalls()).toBe(0);
    expect(fullClaimed.providers.map((p: { id: string }) => p.id)).toEqual(["moon"]);

    const crossRename = await evaluateChangeModel({
      root: "/repo",
      config: cfg,
      diff: makeDiff(
        [{ path: "packages/core/new.ts", oldPath: "scripts/old.ts", status: "R" }],
        ["packages/core/new.ts", "scripts/old.ts"],
      ),
      providers: [stubMoon, stubTs],
      criticalCases: [],
    });
    expect(crossRename.mode).toBe("affected");
    expect(getTsCalls()).toBe(1);
    expect(seenByTs[0]).toEqual([{ path: "packages/core/new.ts", oldPath: "scripts/old.ts", status: "R" }]);
  });

  test("evaluateChangeModel forces full mode and still runs the ts provider when moon is missing", async () => {
    const cfg = makeConfig({ providers: ["moon", "ts"] });
    const { stubTs, getTsCalls } = makeMoonAndTsStubs();

    const failingMoon: AffectedProvider = {
      id: "moon",
      async detect() {
        return true;
      },
      async affected() {
        throw new Error("provider-missing:moon");
      },
    };
    const failedModel = await evaluateChangeModel({
      root: "/repo",
      config: cfg,
      diff: makeDiff([{ path: "packages/core/new.ts", status: "M" }], ["packages/core/new.ts"]),
      providers: [failingMoon, stubTs],
      criticalCases: [],
    });
    expect(failedModel.mode).toBe("full");
    expect(failedModel.forceFull?.reason).toBe("provider-missing:moon");
    expect(getTsCalls()).toBe(1);
  });

  test("evaluateChangeModel keeps a detailed provider-missing message without a second prefix", async () => {
    const detailedMissingCsharp: AffectedProvider = {
      id: "csharp",
      async detect() {
        return true;
      },
      async affected() {
        throw new Error("provider-missing:csharp: dotnet executable not found on PATH");
      },
    };
    const detailedMissingModel = await evaluateChangeModel({
      root: "/repo",
      config: makeConfig({ providers: ["csharp"] }),
      diff: makeDiff([{ path: "src/App.cs", status: "M" }], ["src/App.cs"]),
      providers: [detailedMissingCsharp],
      criticalCases: [],
    });
    expect(detailedMissingModel.mode).toBe("full");
    expect(detailedMissingModel.forceFull?.reason).toBe("provider-missing:csharp: dotnet executable not found on PATH");
    expect(detailedMissingModel.typecheckFallback?.reason).toBe(
      "provider-missing:csharp: dotnet executable not found on PATH",
    );
  });

  test("evaluateChangeModel names the provider in the reason of a generic provider failure", async () => {
    const genericFailMoon: AffectedProvider = {
      id: "moon",
      async detect() {
        return true;
      },
      async affected() {
        throw new Error("boom");
      },
    };
    const genericFailModel = await evaluateChangeModel({
      root: "/repo",
      config: makeConfig({ providers: ["moon", "ts"] }),
      diff: makeDiff([{ path: "packages/core/new.ts", status: "M" }], ["packages/core/new.ts"]),
      providers: [genericFailMoon],
      criticalCases: [],
    });
    expect(genericFailModel.forceFull?.reason).toBe("provider moon failed: boom");
  });

  test("evaluateChangeModel invokes a language provider on an empty diff", async () => {
    const { stubTs, getTsCalls } = makeMoonAndTsStubs();
    const emptyDiffModel = await evaluateChangeModel({
      root: "/repo",
      config: makeConfig({ providers: ["ts"] }),
      diff: makeDiff([], []),
      providers: [stubTs],
      criticalCases: [],
    });
    expect(emptyDiffModel.providers.map((p: { id: string }) => p.id)).toEqual(["ts"]);
    expect(getTsCalls()).toBe(1);
  });

  test("evaluateChangeModel fires affected.links but no ordinary glob rule for moon-claimed files and does not call the ts provider for them", async () => {
    const { stubMoon, stubTs, getTsCalls } = makeMoonAndTsStubs();
    const cfgWithGlob = makeConfig({
      providers: ["moon", "ts", "glob"],
      globs: [
        {
          match: "packages/core/**",
          target: "dup-core",
          test: ["pnpm", "exec", "vitest", "run", "packages/core"],
        },
        {
          match: "docs/**",
          target: "cli",
          test: ["pnpm", "exec", "vitest", "run", "test/cli.test.ts"],
        },
      ],
      links: [{ from: "packages/core/**", to: ["cli"] }],
    });
    const withGlobModel = await evaluateChangeModel({
      root: "/repo",
      config: cfgWithGlob,
      diff: makeDiff([{ path: "packages/core/new.ts", status: "M" }], ["packages/core/new.ts"]),
      providers: [stubMoon, stubTs],
      criticalCases: [],
    });
    expect(withGlobModel.mode).toBe("affected");
    expect(withGlobModel.targets.map((t: { id: string }) => t.id)).toEqual(["glob:cli", "moon:core"]);
    expect(getTsCalls()).toBe(0);
  });
});

describe("monorepoShared, moonProvider, nxProvider, and turboProvider boundary behavior", () => {
  const sharedBoundaryCfg = makeConfig({
    targets: {
      p1: { test: ["pnpm", "exec", "vitest", "run", "packages/p1"] },
      p2: { test: ["pnpm", "exec", "vitest", "run", "packages/p2"] },
      p3: { test: ["pnpm", "exec", "vitest", "run", "packages/p3"] },
      midA: { test: ["pnpm", "exec", "vitest", "run", "packages/midA"] },
      midZ: { test: ["pnpm", "exec", "vitest", "run", "packages/midZ"] },
      top: { test: ["pnpm", "exec", "vitest", "run", "packages/top"] },
      "c:root": {
        test: ["pnpm", "exec", "vitest", "run", "packages/a:b"],
        runtimeAssets: ["rt/**"],
        nonImportInputs: ["ni/**"],
      },
    },
    typecheck: {
      mode: "verified-projects",
      projects: [
        { id: "unrelated", root: "packages/unrelated", match: ["packages/unrelated/**"], command: ["tsrs", "wrong"] },
        { id: "moon:p1", root: "packages/other1", match: ["packages/p1/**"], command: ["tsrs", "p1"] },
        { id: "p2", root: "packages/other2", match: ["packages/p2/**"], command: ["tsrs", "p2"] },
        { id: "alias-p3", root: "packages/p3/", match: ["packages/p3/**"], command: ["tsrs", "p3"] },
      ],
    },
  });

  test("isForbiddenMonorepoRunnerArgv does not strip .exe from the middle of a launcher name", () => {
    expect(isForbiddenMonorepoRunnerArgv(["mo.exeon", "run"])).toBe(false);
  });

  test("evaluateMonorepoGraph matches typecheck.projects by namespaced id, bare id, or trailing-slash root and leaves absent runtimeAssets and nonImportInputs undefined", () => {
    const tcOut = evaluateMonorepoGraph(
      {
        providerId: "moon",
        precision: "project",
        projects: [
          { id: "p3", root: "packages/p3", dependencies: [] },
          { id: "p1", root: "packages/p1", dependencies: [] },
          { id: "p2", root: "packages/p2", dependencies: [] },
        ],
        reportedAffected: ["p1", "p2", "p3"],
        compilerGraphVerified: true,
        compilerGraphReason: "ok",
      },
      makeInput({
        config: sharedBoundaryCfg,
        changed: [
          { path: "packages/p1/a.ts", status: "M" },
          { path: "packages/p2/a.ts", status: "M" },
          { path: "packages/p3/a.ts", status: "M" },
        ],
        candidateFiles: ["packages/p1/z.ts", "packages/p1/a.ts", "packages/p2/a.ts", "packages/p3/a.ts", "outside.ts"],
      }),
    );
    expect(tcOut.typecheckGraph.status).toBe("verified");
    expect(tcOut.targets[0]?.commands.typecheck).toEqual(["tsrs", "p1"]);
    expect(tcOut.targets[0]?.files).toEqual(["packages/p1/a.ts", "packages/p1/z.ts"]);
    expect(tcOut.targets[0]?.runtimeAssets).toBeUndefined();
    expect(tcOut.targets[0]?.nonImportInputs).toBeUndefined();
    expect(tcOut.targets[1]?.commands.typecheck).toEqual(["tsrs", "p2"]);
    expect(tcOut.targets[2]?.commands.typecheck).toEqual(["tsrs", "p3"]);
  });

  test("evaluateMonorepoGraph accepts a root with a colon in the middle, follows a two-hop chain, and names the alphabetically first path to a dependent whatever the input order", () => {
    const hopOut = evaluateMonorepoGraph(
      {
        providerId: "moon",
        precision: "project",
        projects: [
          { id: "top", root: "packages/top", dependencies: ["midZ", "midA"] },
          { id: "midZ", root: "packages/midZ", dependencies: ["c:root"] },
          { id: "midA", root: "packages/midA", dependencies: ["c:root"] },
          { id: "c:root", root: "packages/a:b", dependencies: [] },
        ],
        reportedAffected: ["top", "midZ", "midA", "c:root"],
        compilerGraphVerified: false,
        compilerGraphReason: "test-only",
      },
      makeInput({
        config: sharedBoundaryCfg,
        changed: [{ path: "packages/a:b/index.ts", status: "M" }],
        candidateFiles: ["packages/a:b/index.ts", "rt/z.md", "rt/a.md", "ni/z.txt", "ni/a.txt"],
      }),
    );
    expect(hopOut.targets.map((t: { id: string }) => t.id)).toEqual([
      "moon:c:root",
      "moon:midA",
      "moon:midZ",
      "moon:top",
    ]);
    expect(hopOut.targets[0]?.runtimeAssets).toEqual(["rt/a.md", "rt/z.md"]);
    expect(hopOut.targets[0]?.nonImportInputs).toEqual(["ni/a.txt", "ni/z.txt"]);
    expect(hopOut.targets[3]?.reasons).toEqual(["moon:c:root → moon:midA → moon:top (moon-dependent)"]);

    const startSortOut = evaluateMonorepoGraph(
      {
        providerId: "moon",
        precision: "project",
        projects: [
          { id: "top", root: "packages/top", dependencies: ["p2", "p1"] },
          { id: "p2", root: "packages/p2", dependencies: [] },
          { id: "p1", root: "packages/p1", dependencies: [] },
        ],
        reportedAffected: ["top", "p2", "p1"],
        compilerGraphVerified: false,
        compilerGraphReason: "test-only",
      },
      makeInput({
        config: sharedBoundaryCfg,
        changed: [
          { path: "packages/p2/a.ts", status: "M" },
          { path: "packages/p1/a.ts", status: "M" },
        ],
      }),
    );
    expect(startSortOut.targets.find((t: { id: string }) => t.id === "moon:top")?.reasons).toEqual([
      "moon:p1 → moon:top (moon-dependent)",
    ]);
  });

  test("evaluateMonorepoGraph names the alphabetically first project in unknown-dependency, omitted-changed, and omitted-reverse-dependent errors", () => {
    expect(() =>
      evaluateMonorepoGraph(
        {
          providerId: "moon",
          precision: "project",
          projects: [
            { id: "z-proj", root: "packages/z", dependencies: ["missing-z"] },
            { id: "a-proj", root: "packages/a", dependencies: ["missing-a"] },
          ],
          reportedAffected: [],
          compilerGraphVerified: true,
          compilerGraphReason: "ok",
        },
        makeInput({ config: sharedBoundaryCfg, changed: [] }),
      ),
    ).toThrow("a-proj references unknown dependency missing-a");

    expect(() =>
      evaluateMonorepoGraph(
        {
          providerId: "moon",
          precision: "project",
          projects: [
            { id: "z-proj", root: "packages/z", dependencies: [] },
            { id: "a-proj", root: "packages/a", dependencies: [] },
          ],
          reportedAffected: [],
          compilerGraphVerified: true,
          compilerGraphReason: "ok",
        },
        makeInput({
          config: sharedBoundaryCfg,
          changed: [
            { path: "packages/z/a.ts", status: "M" },
            { path: "packages/a/a.ts", status: "M" },
          ],
        }),
      ),
    ).toThrow("omitted changed project a-proj");

    expect(() =>
      evaluateMonorepoGraph(
        {
          providerId: "moon",
          precision: "project",
          projects: [
            { id: "base", root: "packages/base", dependencies: [] },
            { id: "z-mid", root: "packages/z", dependencies: ["base"] },
            { id: "a-top", root: "packages/a", dependencies: ["z-mid"] },
          ],
          reportedAffected: ["base"],
          compilerGraphVerified: true,
          compilerGraphReason: "ok",
        },
        makeInput({ config: sharedBoundaryCfg, changed: [] }),
      ),
    ).toThrow("omitted reverse dependent a-top of reported project");
  });

  const moonBoundaryCfg = makeConfig({
    targets: {
      core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
      depOnly: { test: ["pnpm", "exec", "vitest", "run", "packages/depOnly"] },
      edgeOnly: { test: ["pnpm", "exec", "vitest", "run", "packages/edgeOnly"] },
    },
  });
  const splitMoonEdgeGraph = JSON.stringify({
    graph: { nodes: [0, 1, 2], edges: [[2, 0]], edge_property: "directed" },
    data: {
      "0": { id: "core", source: "packages/core" },
      "1": { id: "depOnly", source: "packages/depOnly", dependencies: [{ id: "core" }] },
      "2": { id: "edgeOnly", source: "packages/edgeOnly" },
    },
  });

  test("moonProvider rejects missing graph, data, nodes, and edges fields individually and rejects a non-integer node index", async () => {
    const moon = createMoonProvider();
    for (const [bad, expected] of [
      [JSON.stringify({ data: {} }), /missing required graph\.nodes, graph\.edges, or data/u],
      [JSON.stringify({ graph: { nodes: [], edges: [] } }), /missing required graph\.nodes, graph\.edges, or data/u],
      [JSON.stringify({ graph: { edges: [] }, data: {} }), /missing required graph\.nodes, graph\.edges, or data/u],
      [JSON.stringify({ graph: { nodes: [] }, data: {} }), /missing required graph\.nodes, graph\.edges, or data/u],
      [JSON.stringify({ graph: { nodes: [1.5], edges: [] }, data: {} }), /non-integer node index/u],
    ] as [string, RegExp][]) {
      const { host } = responderHost([[() => true, { stdout: bad }]]);
      await expect(moon.affected(makeInput({ config: moonBoundaryCfg, changed: [], host }))).rejects.toThrow(expected);
    }
  });

  test("moonProvider enforces node.dependencies edges and graph.edges edges independently", async () => {
    const moon = createMoonProvider();
    const omitDepHost = responderHost([
      [(call: Call) => call.args[0] === "project-graph", { stdout: splitMoonEdgeGraph }],
      [
        (call: Call) => call.args[1] === "projects",
        { stdout: JSON.stringify({ projects: [{ id: "core" }, { id: "edgeOnly" }] }) },
      ],
      [(call: Call) => call.args[1] === "affected", { status: 1, stderr: "should not call v2" }],
    ]).host;
    await expect(
      moon.affected(
        makeInput({
          config: moonBoundaryCfg,
          changed: [{ path: "packages/core/a.ts", status: "M" }],
          host: omitDepHost,
        }),
      ),
    ).rejects.toThrow("omitted reverse dependent depOnly");

    const omitEdgeHost = responderHost([
      [(call: Call) => call.args[0] === "project-graph", { stdout: splitMoonEdgeGraph }],
      [
        (call: Call) => call.args[1] === "projects",
        { stdout: JSON.stringify({ projects: [{ id: "core" }, { id: "depOnly" }] }) },
      ],
      [(call: Call) => call.args[1] === "affected", { status: 1, stderr: "should not call v2" }],
    ]).host;
    await expect(
      moon.affected(
        makeInput({
          config: moonBoundaryCfg,
          changed: [{ path: "packages/core/a.ts", status: "M" }],
          host: omitEdgeHost,
        }),
      ),
    ).rejects.toThrow("omitted reverse dependent edgeOnly");
  });

  test("moonProvider succeeds on v1 without invoking v2 and keeps upstream reasons while ignoring empty or non-string entries", async () => {
    const moon = createMoonProvider();
    const v1UpstreamHost = responderHost([
      [(call: Call) => call.args[0] === "project-graph", { stdout: splitMoonEdgeGraph }],
      [
        (call: Call) => call.args[1] === "projects",
        {
          stdout: JSON.stringify({
            projects: [{ id: "core" }, { id: "depOnly", source: "packages/depOnly" }, { id: "edgeOnly" }],
            options: {
              affected: {
                projects: {
                  core: { other: false },
                  depOnly: { upstream: ["core", "", 42], other: false },
                  edgeOnly: { upstream: [], other: false },
                },
              },
            },
          }),
        },
      ],
      [(call: Call) => call.args[1] === "affected", { status: 1, stderr: "v2 must not be called when v1 exits 0" }],
    ]).host;
    const v1Out = await moon.affected(
      makeInput({
        config: moonBoundaryCfg,
        changed: [{ path: "packages/core/a.ts", status: "M" }],
        host: v1UpstreamHost,
      }),
    );
    expect(v1Out.targets.find((t: { id: string }) => t.id === "moon:depOnly")?.reasons).toEqual([
      "moon:core → moon:depOnly (moon-dependent)",
      "moon:core → moon:depOnly (moon-upstream)",
    ]);
    expect(v1Out.targets.find((t: { id: string }) => t.id === "moon:edgeOnly")?.reasons).toEqual([
      "moon:core → moon:edgeOnly (moon-dependent)",
    ]);
  });

  test("moonProvider rejects an affected project id that the native graph does not know even when it has a source", async () => {
    const moon = createMoonProvider();
    const unknownWithSourceHost = responderHost([
      [(call: Call) => call.args[0] === "project-graph", { stdout: splitMoonEdgeGraph }],
      [() => true, { stdout: JSON.stringify({ projects: [{ id: "ghost", source: "packages/ghost" }] }) }],
    ]).host;
    await expect(
      moon.affected(
        makeInput({
          config: moonBoundaryCfg,
          changed: [{ path: "packages/core/a.ts", status: "M" }],
          host: unknownWithSourceHost,
        }),
      ),
    ).rejects.toThrow("unknown affected project id not in native graph: ghost");
  });

  test("moonProvider names the first other=true project when several projects report it", async () => {
    const moon = createMoonProvider();
    const twoOtherHost = responderHost([
      [(call: Call) => call.args[0] === "project-graph", { stdout: splitMoonEdgeGraph }],
      [
        () => true,
        {
          stdout: JSON.stringify({
            projects: {
              first: { other: true },
              second: { other: true },
            },
          }),
        },
      ],
    ]).host;
    await expect(
      moon.affected(
        makeInput({
          config: moonBoundaryCfg,
          changed: [{ path: "packages/core/a.ts", status: "M" }],
          host: twoOtherHost,
        }),
      ),
    ).rejects.toThrow("other=true) for project first");
  });

  const nxBoundaryCfg = makeConfig({
    targets: {
      core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
      depOnly: { test: ["pnpm", "exec", "vitest", "run", "packages/depOnly"] },
      implOnly: { test: ["pnpm", "exec", "vitest", "run", "packages/implOnly"] },
    },
  });
  const splitNxEdgeGraph = JSON.stringify({
    graph: {
      nodes: {
        core: { data: { root: "packages/core" } },
        depOnly: { data: { root: "packages/depOnly" } },
        implOnly: { data: { root: "packages/implOnly", implicitDependencies: ["core"] } },
      },
      dependencies: {
        core: [],
        depOnly: [{ source: "depOnly", target: "core" }],
        implOnly: [],
      },
    },
  });

  function makeTrackedNxHost(graphJson: string, affectedJson: string, createdTempDirs: string[]): ExecHost {
    return responderHost([
      [
        (call: Call) => call.args[0] === "graph",
        (call: Call) => {
          const flag = call.args.find((a: string) => a.startsWith("--file=")) as string;
          const file = flag.slice("--file=".length);
          createdTempDirs.push(dirname(file));
          writeFileSync(file, graphJson, "utf8");
          return { stdout: "" };
        },
      ],
      [(call: Call) => call.args[0] === "show", { stdout: affectedJson }],
    ]).host;
  }

  function expectTempDirsRemoved(createdTempDirs: readonly string[], runs: number): void {
    expect(createdTempDirs).toHaveLength(runs);
    for (const dir of createdTempDirs) expect(existsSync(dir)).toBe(false);
  }

  test("nxProvider rejects missing graph.nodes and missing graph.dependencies individually and removes the temp graph directory of each rejected run", async () => {
    const nx = createNxProvider();
    const createdTempDirs: string[] = [];
    await expect(
      nx.affected(
        makeInput({
          config: nxBoundaryCfg,
          changed: [],
          host: makeTrackedNxHost(JSON.stringify({ graph: { nodes: {} } }), "[]", createdTempDirs),
        }),
      ),
    ).rejects.toThrow("missing required graph.nodes or graph.dependencies");
    await expect(
      nx.affected(
        makeInput({
          config: nxBoundaryCfg,
          changed: [],
          host: makeTrackedNxHost(JSON.stringify({ graph: { dependencies: {} } }), "[]", createdTempDirs),
        }),
      ),
    ).rejects.toThrow("missing required graph.nodes or graph.dependencies");

    expectTempDirsRemoved(createdTempDirs, 2);
  });

  test("nxProvider enforces graph.dependencies and implicitDependencies edges independently and removes the temp graph directory of each run", async () => {
    const nx = createNxProvider();
    const createdTempDirs: string[] = [];
    await expect(
      nx.affected(
        makeInput({
          config: nxBoundaryCfg,
          changed: [{ path: "packages/core/a.ts", status: "M" }],
          host: makeTrackedNxHost(splitNxEdgeGraph, '["core","implOnly"]', createdTempDirs),
        }),
      ),
    ).rejects.toThrow("omitted reverse dependent depOnly");

    await expect(
      nx.affected(
        makeInput({
          config: nxBoundaryCfg,
          changed: [{ path: "packages/core/a.ts", status: "M" }],
          host: makeTrackedNxHost(splitNxEdgeGraph, '["core","depOnly"]', createdTempDirs),
        }),
      ),
    ).rejects.toThrow("omitted reverse dependent implOnly");

    expectTempDirsRemoved(createdTempDirs, 2);
  });

  test("nxProvider triggers full on a string {workspaceRoot} namedInput, ignores malformed namedInputs entries, and removes the temp graph directory", async () => {
    const nx = createNxProvider();
    const createdTempDirs: string[] = [];
    await expect(
      nx.affected(
        makeInput({
          config: nxBoundaryCfg,
          changed: [{ path: "shared/str.json", status: "M" }],
          host: makeTrackedNxHost(splitNxEdgeGraph, '["core","depOnly","implOnly"]', createdTempDirs),
          blobs: {
            "nx.json": JSON.stringify({
              namedInputs: {
                badNumber: 42,
                shared: [null, { fileset: "" }, "{projectRoot}/**/*", "{workspaceRoot}/shared/str.json"],
              },
            }),
          },
        }),
      ),
    ).rejects.toThrow("nx workspace global input changed: shared/str.json");

    expectTempDirsRemoved(createdTempDirs, 1);
  });

  const turboBoundaryCfg = makeConfig({
    targets: {
      "@ws/core": { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
      "@ws/app": { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
      "@ws/idle": { test: ["pnpm", "exec", "vitest", "run", "packages/idle"] },
    },
  });
  const turboBoundaryLsTwo = JSON.stringify({
    packages: {
      items: [
        { name: "@ws/core", path: "packages/core/" },
        { name: "@ws/app", path: "packages/app" },
      ],
    },
  });
  const turboBoundaryPkgTwo = {
    "packages/core/package.json": JSON.stringify({ name: "@ws/core" }),
    "packages/app/package.json": JSON.stringify({ name: "@ws/app" }),
  };

  test("turboProvider rejects missing task or dry-run fields, a non-zero exit of the unfiltered turbo ls, and a path mismatch between unfiltered and filtered turbo ls", async () => {
    const turbo = createTurboProvider();
    for (const badTask of [
      { directory: "packages/core", dependencies: [], dependents: [], inputs: {} },
      { package: "@ws/core", dependencies: [], dependents: [], inputs: {} },
      { package: "@ws/core", directory: "packages/core", dependencies: [], dependents: [] },
      { package: "@ws/core", directory: "packages/core", dependents: [], inputs: {} },
      { package: "@ws/core", directory: "packages/core", dependencies: [], inputs: {} },
    ]) {
      const { host } = responderHost([
        [(call: Call) => call.args[0] === "ls", { stdout: turboBoundaryLsTwo }],
        [
          (call: Call) => call.args[0] === "run",
          { stdout: JSON.stringify({ globalCacheInputs: { files: {} }, packages: ["@ws/core"], tasks: [badTask] }) },
        ],
      ]);
      await expect(
        turbo.affected(
          makeInput({ config: turboBoundaryCfg, changed: [{ path: "packages/core/a.ts", status: "M" }], host }),
        ),
      ).rejects.toThrow("missing package, directory, dependencies, dependents, or inputs");
    }

    for (const badDry of [
      { globalCacheInputs: { files: {} }, tasks: [] },
      { globalCacheInputs: { files: {} }, packages: [] },
    ]) {
      const { host } = responderHost([
        [(call: Call) => call.args[0] === "ls", { stdout: turboBoundaryLsTwo }],
        [(call: Call) => call.args[0] === "run", { stdout: JSON.stringify(badDry) }],
      ]);
      await expect(
        turbo.affected(
          makeInput({ config: turboBoundaryCfg, changed: [{ path: "packages/core/a.ts", status: "M" }], host }),
        ),
      ).rejects.toThrow("missing required globalCacheInputs.files, packages, or tasks");
    }

    const { host: lsAllFailHost } = responderHost([
      [
        (call: Call) => call.args[0] === "ls" && call.args.some((a: string) => a.startsWith("--filter=")),
        { stdout: turboBoundaryLsTwo },
      ],
      [(call: Call) => call.args[0] === "ls", { status: 1, stderr: "ls all broke" }],
    ]);
    await expect(
      turbo.affected(
        makeInput({
          config: turboBoundaryCfg,
          changed: [{ path: "packages/core/a.ts", status: "M" }],
          host: lsAllFailHost,
        }),
      ),
    ).rejects.toThrow("turbo ls --output=json failed (1): ls all broke");

    const { host: lsConflictHost } = responderHost([
      [
        (call: Call) => call.args[0] === "ls" && call.args.some((a: string) => a.startsWith("--filter=")),
        { stdout: JSON.stringify({ packages: { items: [{ name: "@ws/core", path: "packages/wrong" }] } }) },
      ],
      [(call: Call) => call.args[0] === "ls", { stdout: turboBoundaryLsTwo }],
    ]);
    await expect(
      turbo.affected(
        makeInput({
          config: turboBoundaryCfg,
          changed: [{ path: "packages/core/a.ts", status: "M" }],
          host: lsConflictHost,
        }),
      ),
    ).rejects.toThrow("path mismatch");
  });

  test("turboProvider fails closed on empty fullDry.tasks for changed files, accepts empty diffs and valid outside-file fallthrough, and enforces lsAll package coverage", async () => {
    const turbo = createTurboProvider();
    const lsEmpty = JSON.stringify({ packages: { items: [] } });
    const dryEmpty = JSON.stringify({
      globalCacheInputs: { files: { "shared/only-cache.json": "h" } },
      packages: [],
      tasks: [],
    });
    const dryNonEmptyGlobal = JSON.stringify({
      globalCacheInputs: { files: { "shared/only-cache.json": "h" } },
      packages: ["@ws/app"],
      tasks: [{ package: "@ws/app", directory: "packages/app", dependencies: [], dependents: [], inputs: {} }],
    });
    const { host: emptyTasksHost } = responderHost([
      [
        (call: Call) => call.args[0] === "ls" && call.args.some((a: string) => a.startsWith("--filter=")),
        { stdout: lsEmpty },
      ],
      [(call: Call) => call.args[0] === "ls", { stdout: turboBoundaryLsTwo }],
      [(call: Call) => call.args[0] === "run", { stdout: dryEmpty }],
    ]);
    const { host: emptyAffectedHost } = responderHost([
      [
        (call: Call) => call.args[0] === "ls" && call.args.some((a: string) => a.startsWith("--filter=")),
        { stdout: lsEmpty },
      ],
      [(call: Call) => call.args[0] === "ls", { stdout: turboBoundaryLsTwo }],
      [(call: Call) => call.args[0] === "run", { stdout: dryNonEmptyGlobal }],
    ]);

    await expect(
      turbo.affected(
        makeInput({
          config: turboBoundaryCfg,
          changed: [{ path: "outside/a.ts", status: "M" }],
          host: emptyTasksHost,
          blobs: turboBoundaryPkgTwo,
        }),
      ),
    ).rejects.toThrow("no task graph evidence");

    const noChangeOut = await turbo.affected(
      makeInput({
        config: turboBoundaryCfg,
        changed: [],
        host: emptyTasksHost,
        blobs: turboBoundaryPkgTwo,
      }),
    );
    expect(noChangeOut.targets).toEqual([]);
    expect(noChangeOut.claimed).toEqual([]);

    const outsideOut = await turbo.affected(
      makeInput({
        config: turboBoundaryCfg,
        changed: [{ path: "outside/a.ts", status: "M" }],
        host: emptyAffectedHost,
        blobs: turboBoundaryPkgTwo,
      }),
    );
    expect(outsideOut.targets).toEqual([]);
    expect(outsideOut.claimed).toEqual([]);

    await expect(
      turbo.affected(
        makeInput({
          config: turboBoundaryCfg,
          changed: [{ path: "packages/core/a.ts", status: "M" }],
          host: emptyAffectedHost,
          blobs: turboBoundaryPkgTwo,
        }),
      ),
    ).rejects.toThrow("omitted changed project @ws/core");
  });

  test("turboProvider triggers full on globalCacheInputs.files alone and on a package-level turbo.json", async () => {
    const turbo = createTurboProvider();
    const lsEmpty = JSON.stringify({ packages: { items: [] } });
    const dryNonEmptyGlobal = JSON.stringify({
      globalCacheInputs: { files: { "shared/only-cache.json": "h" } },
      packages: ["@ws/app"],
      tasks: [{ package: "@ws/app", directory: "packages/app", dependencies: [], dependents: [], inputs: {} }],
    });
    const { host: emptyAffectedHost } = responderHost([
      [
        (call: Call) => call.args[0] === "ls" && call.args.some((a: string) => a.startsWith("--filter=")),
        { stdout: lsEmpty },
      ],
      [(call: Call) => call.args[0] === "ls", { stdout: turboBoundaryLsTwo }],
      [(call: Call) => call.args[0] === "run", { stdout: dryNonEmptyGlobal }],
    ]);

    await expect(
      turbo.affected(
        makeInput({
          config: turboBoundaryCfg,
          changed: [{ path: "shared/only-cache.json", status: "M" }],
          host: emptyAffectedHost,
          blobs: turboBoundaryPkgTwo,
        }),
      ),
    ).rejects.toThrow("turbo globalCacheInputs file changed: shared/only-cache.json");

    await expect(
      turbo.affected(
        makeInput({
          config: turboBoundaryCfg,
          changed: [{ path: "packages/core/turbo.json", status: "M" }],
          host: emptyAffectedHost,
          blobs: turboBoundaryPkgTwo,
        }),
      ),
    ).rejects.toThrow("turbo package config changed: packages/core/turbo.json");
  });

  test("turboProvider enforces reverse dependents from task.dependencies, task.dependents, and a head-only package.json independently", async () => {
    const turbo = createTurboProvider();
    const lsOnlyCoreAffected = JSON.stringify({ packages: { items: [{ name: "@ws/core", path: "packages/core" }] } });
    const dryDepEdgeOnly = JSON.stringify({
      globalCacheInputs: { files: {} },
      packages: ["@ws/core"],
      tasks: [
        {
          package: "@ws/core",
          directory: "packages/core",
          dependencies: [],
          dependents: [],
          inputs: { "index.ts": "h1" },
        },
        { package: "@ws/app", directory: "packages/app", dependencies: ["@ws/core#test"], dependents: [], inputs: {} },
      ],
    });
    const { host: depEdgeHost } = responderHost([
      [
        (call: Call) => call.args[0] === "ls" && call.args.some((a: string) => a.startsWith("--filter=")),
        { stdout: lsOnlyCoreAffected },
      ],
      [(call: Call) => call.args[0] === "ls", { stdout: turboBoundaryLsTwo }],
      [(call: Call) => call.args[0] === "run", { stdout: dryDepEdgeOnly }],
    ]);
    await expect(
      turbo.affected(
        makeInput({
          config: turboBoundaryCfg,
          changed: [{ path: "packages/core/a.ts", status: "M" }],
          host: depEdgeHost,
          blobs: turboBoundaryPkgTwo,
        }),
      ),
    ).rejects.toThrow("omitted reverse dependent @ws/app");

    const dryRevEdgeOnly = JSON.stringify({
      globalCacheInputs: { files: {} },
      packages: ["@ws/core"],
      tasks: [
        {
          package: "@ws/core",
          directory: "packages/core",
          dependencies: [],
          dependents: ["@ws/app#test"],
          inputs: { "index.ts": "h1" },
        },
      ],
    });
    const { host: revEdgeHost } = responderHost([
      [
        (call: Call) => call.args[0] === "ls" && call.args.some((a: string) => a.startsWith("--filter=")),
        { stdout: lsOnlyCoreAffected },
      ],
      [(call: Call) => call.args[0] === "ls", { stdout: turboBoundaryLsTwo }],
      [(call: Call) => call.args[0] === "run", { stdout: dryRevEdgeOnly }],
    ]);
    await expect(
      turbo.affected(
        makeInput({
          config: turboBoundaryCfg,
          changed: [{ path: "packages/core/a.ts", status: "M" }],
          host: revEdgeHost,
          blobs: turboBoundaryPkgTwo,
        }),
      ),
    ).rejects.toThrow("omitted reverse dependent @ws/app");

    const dryNoEdges = JSON.stringify({
      globalCacheInputs: { files: {} },
      packages: ["@ws/core"],
      tasks: [
        {
          package: "@ws/core",
          directory: "packages/core",
          dependencies: [],
          dependents: [],
          inputs: { "index.ts": "h1" },
        },
      ],
    });
    const { host: pkgEdgeHost } = responderHost([
      [
        (call: Call) => call.args[0] === "ls" && call.args.some((a: string) => a.startsWith("--filter=")),
        { stdout: lsOnlyCoreAffected },
      ],
      [(call: Call) => call.args[0] === "ls", { stdout: turboBoundaryLsTwo }],
      [(call: Call) => call.args[0] === "run", { stdout: dryNoEdges }],
    ]);
    await expect(
      turbo.affected(
        makeInput({
          config: turboBoundaryCfg,
          changed: [{ path: "packages/core/a.ts", status: "M" }],
          host: pkgEdgeHost,
          blobs: {
            [`${SHA_B}:packages/core/package.json`]: JSON.stringify({ name: "@ws/core" }),
            [`${SHA_B}:packages/app/package.json`]: JSON.stringify({
              dependencies: { "@ws/core": "workspace:*", "non-workspace": "1.0.0" },
            }),
          },
        }),
      ),
    ).rejects.toThrow("omitted reverse dependent @ws/app");
  });

  test("turboProvider does not trigger full when a globalDependencies pattern matches no changed file", async () => {
    const turbo = createTurboProvider();
    const dryBoth = JSON.stringify({
      globalCacheInputs: { files: {} },
      packages: ["@ws/core", "@ws/app"],
      tasks: [
        {
          package: "@ws/core",
          directory: "packages/core",
          dependencies: [],
          dependents: [],
          inputs: { "index.ts": "h1" },
        },
        { package: "@ws/app", directory: "packages/app", dependencies: [], dependents: [], inputs: {} },
      ],
    });
    const { host: gdHost } = responderHost([
      [(call: Call) => call.args[0] === "ls", { stdout: turboBoundaryLsTwo }],
      [(call: Call) => call.args[0] === "run", { stdout: dryBoth }],
    ]);
    const gdOut = await turbo.affected(
      makeInput({
        config: turboBoundaryCfg,
        changed: [{ path: "packages/core/a.ts", status: "M" }],
        host: gdHost,
        blobs: {
          ...turboBoundaryPkgTwo,
          "turbo.json": JSON.stringify({ globalDependencies: ["non-matching/**"] }),
        },
      }),
    );
    expect(gdOut.targets.map((t: { id: string }) => t.id)).toEqual(["turbo:@ws/app", "turbo:@ws/core"]);
  });
});

describe("monorepo typecheck fallback, runner guard, graph extraction, and process targets", () => {
  test("evaluateChangeModel keeps the full typecheck fallback when moon marks typecheck unavailable even if typecheck.projects and a custom verifier cover the changed file", async () => {
    const cfg = makeConfig({
      providers: "auto",
      targets: {
        core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
        app: { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
      },
      typecheck: {
        mode: "verified-projects",
        projects: [
          {
            id: "core",
            root: "packages/core",
            match: ["packages/core/**"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
          },
        ],
      },
    });
    const moonStub: AffectedProvider = {
      id: "moon",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [
            {
              id: "core",
              files: ["packages/core/index.ts"],
              commands: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
              reasons: ["packages/core/index.ts → moon:core (moon-root)"],
            },
            {
              id: "app",
              files: ["packages/app/index.ts", "packages/core/index.ts"],
              commands: { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
              reasons: ["moon:core → moon:app (moon-dependent)"],
            },
          ],
          claimed: ["packages/core/index.ts"],
          precision: "project",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "moon project app is missing explicit typecheck argv" },
        };
      },
    };
    const customVerifier: AffectedProvider = {
      id: "custom-tc",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [
            {
              id: "core-tc",
              files: ["packages/core/index.ts"],
              commands: { typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"] },
              reasons: ["custom"],
            },
          ],
          claimed: ["packages/core/index.ts"],
          precision: "project",
          confidence: "exact",
          typecheckGraph: { status: "verified", reason: "custom verified only core" },
        };
      },
    };
    const diff = {
      base: SHA_A,
      head: SHA_B,
      evaluatedSha: SHA_B,
      branch: "ticket/mono-15",
      baseBranchPush: false,
      staged: false,
      changedFiles: [{ path: "packages/core/index.ts", status: "M" as const }],
      baseFiles: ["packages/core/index.ts", "packages/app/index.ts"],
      candidateFiles: ["packages/core/index.ts", "packages/app/index.ts"],
      evaluatedFiles: ["packages/core/index.ts", "packages/app/index.ts"],
      snapshotHash: `sha256-${"0".repeat(64)}`,
      readContent: async () => undefined,
      readBlob: async () => undefined,
    };

    const model = await evaluateChangeModel({
      root: "/repo",
      config: cfg,
      diff,
      providers: [moonStub, customVerifier],
      criticalCases: [],
    });
    expect(model.mode).toBe("affected");
    expect(model.providers.map((p: { id: string }) => p.id)).not.toContain("projects");
    expect(model.typecheckFallback).not.toBeNull();
    expect(model.typecheckFallback?.command).toEqual(["pnpm", "exec", "tsrs", "--noEmit"]);
    expect(model.typecheckFallback?.reason).toContain("moon project app is missing explicit typecheck argv");
  });

  test("isForbiddenMonorepoRunnerArgv blocks monorepo runner wrapper bypasses while permitting non-monorepo tools", () => {
    const forbiddenCases: string[][] = [
      ["turbo", "test"],
      ["turbo", "typecheck"],
      ["nx", "test", "app"],
      ["nx", "affected:test"],
      ["moon", "check"],
      ["moon", "app:test"],
      ["moon", ":test"],
      ["npx", "-y", "nx", "run", "app:test"],
      ["npx", "--no-install", "turbo", "run", "test"],
      ["pnpm", "exec", "--", "turbo", "run", "test"],
      ["npm", "exec", "--", "moon", "run", "app:test"],
      ["env", "CI=true", "nx", "affected"],
      ["node", "./node_modules/.bin/turbo", "run", "test"],
      ["turbo", "--cwd", "packages/app", "run", "test"],
      ["moon", "--log", "debug", "run", "app:test"],
      ["nx", "--cwd", ".", "affected"],
      ["env", "-u", "NODE_ENV", "pnpm", "--dir", "packages/app", "exec", "node", "./node_modules/.bin/nx.mjs", "test"],
      ["yarn", "nx", "test", "app"],
      ["pnpm", "turbo", "test"],
    ];
    for (const argv of forbiddenCases) {
      expect(isForbiddenMonorepoRunnerArgv(argv), argv.join(" ")).toBe(true);
    }

    const allowedCases: string[][] = [
      ["pnpm", "exec", "vitest", "run", "packages/moon/index.test.ts"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/nx/tsconfig.json"],
      ["env", "CI=true", "pnpm", "exec", "--", "vitest", "run", "packages/turbo"],
      ["node", "./scripts/run-tests.mjs", "nx", "run"],
      ["npx", "-p", "vitest", "vitest", "run"],
      ["env", "--", "cargo", "test", "-p", "moon"],
      [],
    ];
    for (const argv of allowedCases) {
      expect(isForbiddenMonorepoRunnerArgv(argv), argv.join(" ")).toBe(false);
    }
  });

  test("evaluateMonorepoGraph includes transitive dependency project files and workspace configs in dependent target files and nonImportInputs", () => {
    const cfg = makeConfig({
      targets: {
        base: {
          test: ["pnpm", "exec", "vitest", "run", "packages/base"],
          runtimeAssets: ["assets/base/**"],
          nonImportInputs: ["shared/base.json"],
        },
        mid: { test: ["pnpm", "exec", "vitest", "run", "packages/mid"] },
        app: { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
      },
    });
    const out = evaluateMonorepoGraph(
      {
        providerId: "moon",
        precision: "project",
        projects: [
          { id: "base", root: "packages/base", dependencies: [], extraInputs: ["shared/native-base.txt"] },
          { id: "mid", root: "packages/mid", dependencies: ["base"] },
          { id: "app", root: "packages/app", dependencies: ["mid"] },
        ],
        reportedAffected: ["base", "mid", "app"],
        compilerGraphVerified: false,
        compilerGraphReason: "test-only",
      },
      makeInput({
        config: cfg,
        changed: [{ path: "packages/base/index.ts", status: "M" }],
        candidateFiles: [
          ".moon/workspace.yml",
          "package.json",
          "packages/base/index.ts",
          "packages/mid/index.ts",
          "packages/app/index.ts",
          "assets/base/prompt.md",
          "shared/base.json",
          "shared/native-base.txt",
          "unrelated.txt",
        ],
      }),
    );
    const appTarget = out.targets.find((t: { id: string }) => t.id === "moon:app");
    expect(appTarget?.files).toEqual([
      ".moon/workspace.yml",
      "assets/base/prompt.md",
      "package.json",
      "packages/app/index.ts",
      "packages/base/index.ts",
      "packages/mid/index.ts",
      "shared/base.json",
      "shared/native-base.txt",
    ]);
    expect(appTarget?.runtimeAssets).toEqual(["assets/base/prompt.md"]);
    expect(appTarget?.nonImportInputs).toEqual([
      ".moon/workspace.yml",
      "package.json",
      "shared/base.json",
      "shared/native-base.txt",
    ]);
  });

  const turboDryFixtureCfg = makeConfig({
    targets: {
      "@ws/core": { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
      "@ws/app": { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
    },
  });
  const turboDryFixtureLsAll = JSON.stringify({
    packages: {
      items: [
        { name: "@ws/core", path: "packages/core" },
        { name: "@ws/app", path: "packages/app" },
      ],
    },
  });
  const turboDryFixtureFullDry = JSON.stringify({
    globalCacheInputs: { files: {} },
    packages: ["@ws/core", "@ws/app"],
    tasks: [
      {
        package: "@ws/core",
        directory: "packages/core",
        dependencies: [],
        dependents: ["@ws/app#test"],
        inputs: { "index.ts": "h1", "../../docs/spec-fixture.md": "h2" },
      },
      {
        package: "@ws/app",
        directory: "packages/app",
        dependencies: ["@ws/core#test"],
        dependents: [],
        inputs: { "index.ts": "h3" },
      },
    ],
  });
  const turboDryFixturePkgBlobs = {
    "packages/core/package.json": JSON.stringify({ name: "@ws/core" }),
    "packages/app/package.json": JSON.stringify({ name: "@ws/app", dependencies: { "@ws/core": "workspace:*" } }),
  };

  test("turboProvider runs unfiltered dry-run to catch external task inputs even when turbo ls --filter returns empty and checks omitted changed projects", async () => {
    const turbo = createTurboProvider();
    const lsEmpty = JSON.stringify({ packages: { items: [] } });
    const unfilteredCalls: Call[] = [];
    const { host: unfilteredHost, calls } = responderHost([
      [
        (call: Call) => call.args[0] === "ls" && call.args.some((a: string) => a.startsWith("--filter=")),
        { stdout: lsEmpty },
      ],
      [(call: Call) => call.args[0] === "ls", { stdout: turboDryFixtureLsAll }],
      [
        (call: Call) => call.args[0] === "run" && !call.args.some((a: string) => a.startsWith("--filter=")),
        { stdout: turboDryFixtureFullDry },
      ],
    ]);
    await expect(
      turbo.affected(
        makeInput({
          config: turboDryFixtureCfg,
          changed: [{ path: "docs/spec-fixture.md", status: "M" }],
          host: unfilteredHost,
          blobs: turboDryFixturePkgBlobs,
        }),
      ),
    ).rejects.toThrow("omitted reverse dependent @ws/app");
    unfilteredCalls.push(...calls.filter((c: Call) => c.args[0] === "run"));
    expect(unfilteredCalls[0]?.args).toEqual(["run", "test", "--dry-run=json"]);

    const { host: onlyAppHost } = responderHost([
      [
        (call: Call) => call.args[0] === "ls" && call.args.some((a: string) => a.startsWith("--filter=")),
        { stdout: JSON.stringify({ packages: { items: [{ name: "@ws/app", path: "packages/app" }] } }) },
      ],
      [(call: Call) => call.args[0] === "ls", { stdout: turboDryFixtureLsAll }],
      [
        (call: Call) => call.args[0] === "run" && !call.args.some((a: string) => a.startsWith("--filter=")),
        { stdout: turboDryFixtureFullDry },
      ],
    ]);
    await expect(
      turbo.affected(
        makeInput({
          config: turboDryFixtureCfg,
          changed: [{ path: "docs/spec-fixture.md", status: "M" }],
          host: onlyAppHost,
          blobs: turboDryFixturePkgBlobs,
        }),
      ),
    ).rejects.toThrow("omitted changed project @ws/core");
  });

  test("turboProvider normalizes $TURBO_ROOT$ and ./ globalDependencies in JSONC turbo.jsonc and rejects negations, unsupported $ tokens, and missing or non-object package.json", async () => {
    const turbo = createTurboProvider();
    for (const [turboJsonc, changedPath, expected] of [
      [
        '// comment\n{"globalDependencies":["$TURBO_ROOT$/docs/global.md"]}',
        "docs/global.md",
        /globalDependencies input changed: docs\/global\.md/u,
      ],
      [
        '{/* block */\n"globalDependencies":["./docs/local-global.md"]}',
        "docs/local-global.md",
        /globalDependencies input changed: docs\/local-global\.md/u,
      ],
      ['{"globalDependencies":["!docs/excluded.md"]}', "packages/core/index.ts", /unsupported negation/u],
      ['{"globalDependencies":["$TURBO_DEFAULT$"]}', "packages/core/index.ts", /unsupported token/u],
    ] as [string, string, RegExp][]) {
      const { host } = responderHost([
        [(call: Call) => call.args[0] === "ls", { stdout: turboDryFixtureLsAll }],
        [(call: Call) => call.args[0] === "run", { stdout: turboDryFixtureFullDry }],
      ]);
      await expect(
        turbo.affected(
          makeInput({
            config: turboDryFixtureCfg,
            changed: [{ path: changedPath, status: "M" }],
            host,
            blobs: { ...turboDryFixturePkgBlobs, "turbo.jsonc": turboJsonc },
          }),
        ),
      ).rejects.toThrow(expected);
    }

    const { host: missingPkgHost } = responderHost([
      [(call: Call) => call.args[0] === "ls", { stdout: turboDryFixtureLsAll }],
      [(call: Call) => call.args[0] === "run", { stdout: turboDryFixtureFullDry }],
    ]);
    await expect(
      turbo.affected(
        makeInput({
          config: turboDryFixtureCfg,
          changed: [{ path: "packages/core/index.ts", status: "M" }],
          host: missingPkgHost,
          blobs: { "packages/core/package.json": JSON.stringify({ name: "@ws/core" }) },
        }),
      ),
    ).rejects.toThrow("missing readable packages/app/package.json");
    await expect(
      turbo.affected(
        makeInput({
          config: turboDryFixtureCfg,
          changed: [{ path: "packages/core/index.ts", status: "M" }],
          host: missingPkgHost,
          blobs: {
            "packages/core/package.json": "[]",
            "packages/app/package.json": JSON.stringify({ name: "@ws/app" }),
          },
        }),
      ),
    ).rejects.toThrow("non-object packages/core/package.json");
  });

  const nxNodeScopedCfg = makeConfig({
    targets: {
      core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
      app: { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
    },
  });
  const nxNodeScopedGraph = JSON.stringify({
    graph: {
      nodes: {
        core: {
          data: {
            root: "packages/core",
            namedInputs: { extra: ["{workspaceRoot}/shared/node-named.json"] },
            targets: { test: { inputs: ["{projectRoot}/**/*", "{workspaceRoot}/shared/target-input/**"] } },
          },
        },
        app: { data: { root: "packages/app" } },
      },
      dependencies: {
        core: [],
        app: [{ source: "app", target: "core" }],
      },
    },
  });

  function makeNxGraphHost(graphJson: string, affectedJson: string, deleteTempDir = false): ExecHost {
    return responderHost([
      [
        (call: Call) => call.args[0] === "graph",
        (call: Call) => {
          const flag = call.args.find((a: string) => a.startsWith("--file=")) as string;
          const file = flag.slice("--file=".length);
          if (deleteTempDir) {
            rmSync(dirname(file), { recursive: true, force: true });
            return { stdout: "" };
          }
          writeFileSync(file, graphJson, "utf8");
          return { stdout: "" };
        },
      ],
      [(call: Call) => call.args[0] === "show", { stdout: affectedJson }],
    ]).host;
  }

  test("nxProvider triggers global full on targetDefaults and top-level wildcard implicitDependencies and maps project-targeted implicitDependencies to extraInputs", async () => {
    const nx = createNxProvider();
    await expect(
      nx.affected(
        makeInput({
          config: nxNodeScopedCfg,
          changed: [{ path: "shared/defaults-global.json", status: "M" }],
          host: makeNxGraphHost(nxNodeScopedGraph, '["core","app"]'),
          blobs: {
            "nx.json": JSON.stringify({
              targetDefaults: { test: { inputs: ["{workspaceRoot}/shared/defaults-global.json"] } },
            }),
          },
        }),
      ),
    ).rejects.toThrow("nx workspace");

    await expect(
      nx.affected(
        makeInput({
          config: nxNodeScopedCfg,
          changed: [{ path: "docs/global-impl.md", status: "M" }],
          host: makeNxGraphHost(nxNodeScopedGraph, '["core","app"]'),
          blobs: {
            "nx.json": JSON.stringify({ implicitDependencies: { "docs/global-impl.md": "*" } }),
          },
        }),
      ),
    ).rejects.toThrow("nx workspace global input changed: docs/global-impl.md");
    const nonMatchingStar = await nx.affected(
      makeInput({
        config: nxNodeScopedCfg,
        changed: [{ path: "packages/core/index.ts", status: "M" }],
        host: makeNxGraphHost(nxNodeScopedGraph, '["core","app"]'),
        blobs: {
          "nx.json": JSON.stringify({ implicitDependencies: { "docs/global-impl.md": "*" } }),
        },
      }),
    );
    expect(nonMatchingStar.targets.map((t: { id: string }) => t.id)).toEqual(["nx:app", "nx:core"]);

    await expect(
      nx.affected(
        makeInput({
          config: nxNodeScopedCfg,
          changed: [{ path: "docs/core-impl.md", status: "M" }],
          host: makeNxGraphHost(nxNodeScopedGraph, '["core"]'),
          blobs: {
            "nx.json": JSON.stringify({ implicitDependencies: { "docs/core-impl.md": ["core"] } }),
          },
        }),
      ),
    ).rejects.toThrow("omitted reverse dependent app");
  });

  test("nxProvider maps project-level namedInputs and target inputs to extraInputs and fails closed on negated or dynamic {workspaceRoot} patterns", async () => {
    const nx = createNxProvider();
    await expect(
      nx.affected(
        makeInput({
          config: nxNodeScopedCfg,
          changed: [{ path: "shared/node-named.json", status: "M" }],
          host: makeNxGraphHost(nxNodeScopedGraph, "[]"),
        }),
      ),
    ).rejects.toThrow("omitted reverse dependent app");
    await expect(
      nx.affected(
        makeInput({
          config: nxNodeScopedCfg,
          changed: [{ path: "shared/node-named.json", status: "M" }],
          host: makeNxGraphHost(nxNodeScopedGraph, '["app"]'),
        }),
      ),
    ).rejects.toThrow("omitted changed project core");

    await expect(
      nx.affected(
        makeInput({
          config: nxNodeScopedCfg,
          changed: [{ path: "shared/target-input/a.json", status: "M" }],
          host: makeNxGraphHost(nxNodeScopedGraph, '["core"]'),
        }),
      ),
    ).rejects.toThrow("omitted reverse dependent app");

    await expect(
      nx.affected(
        makeInput({
          config: nxNodeScopedCfg,
          changed: [{ path: "packages/core/index.ts", status: "M" }],
          host: makeNxGraphHost(nxNodeScopedGraph, '["core","app"]'),
          blobs: { "nx.json": JSON.stringify({ namedInputs: { bad: ["!{workspaceRoot}/shared/**"] } }) },
        }),
      ),
    ).rejects.toThrow("unsupported negated");
    await expect(
      nx.affected(
        makeInput({
          config: nxNodeScopedCfg,
          changed: [{ path: "packages/core/index.ts", status: "M" }],
          host: makeNxGraphHost(nxNodeScopedGraph, '["core","app"]'),
          blobs: { "nx.json": JSON.stringify({ namedInputs: { bad: ["{workspaceRoot}/{projectName}/a.json"] } }) },
        }),
      ),
    ).rejects.toThrow("unsupported dynamic");
  });

  test("nxProvider reports the unwritten graph file and not a cleanup error when nx deletes the temp graph directory itself", async () => {
    const nx = createNxProvider();
    await expect(
      nx.affected(
        makeInput({ config: nxNodeScopedCfg, changed: [], host: makeNxGraphHost(nxNodeScopedGraph, "[]", true) }),
      ),
    ).rejects.toThrow("without writing graph JSON");
  });

  test("moon and turbo providers fail closed on duplicate node indices or ids, unindexed data keys, and duplicate package names", async () => {
    const moon = createMoonProvider();
    const turbo = createTurboProvider();
    const cfg = makeConfig({ targets: { core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] } } });

    const dupIndexGraph = JSON.stringify({
      graph: { nodes: [0, 0], edges: [] },
      data: { "0": { id: "core", source: "packages/core" } },
    });
    const dupIdGraph = JSON.stringify({
      graph: { nodes: [0, 1], edges: [] },
      data: {
        "0": { id: "core", source: "packages/core" },
        "1": { id: "core", source: "packages/other" },
      },
    });
    const unindexedDataGraph = JSON.stringify({
      graph: { nodes: [0], edges: [] },
      data: {
        "0": { id: "core", source: "packages/core" },
        "1": { id: "hidden", source: "packages/hidden" },
      },
    });

    for (const [graphJson, expected] of [
      [dupIndexGraph, /duplicate node index/u],
      [dupIdGraph, /duplicate project id/u],
      [unindexedDataGraph, /unindexed node key/u],
    ] as [string, RegExp][]) {
      const { host } = responderHost([[() => true, { stdout: graphJson }]]);
      await expect(moon.affected(makeInput({ config: cfg, changed: [], host }))).rejects.toThrow(expected);
    }

    const dupTurboLs = JSON.stringify({
      packages: {
        items: [
          { name: "@ws/core", path: "packages/core" },
          { name: "@ws/core", path: "packages/other" },
        ],
      },
    });
    const { host: turboHost } = responderHost([[() => true, { stdout: dupTurboLs }]]);
    await expect(turbo.affected(makeInput({ config: cfg, changed: [], host: turboHost }))).rejects.toThrow(
      "duplicate package name: @ws/core",
    );
  });

  test("isSafeGitRevision rejects WORKTREE", () => {
    expect(isSafeGitRevision("WORKTREE")).toBe(false);
  });

  test("evaluateMonorepoGraph marks cli-process targets affected on non-test src/** changes, fails closed if omitted, and honors bootstrap-process sourceDependencies", () => {
    const cfg = makeConfig({
      targets: {
        cli: {
          kind: "cli-process",
          test: ["pnpm", "exec", "vitest", "run", "packages/cli"],
        },
        boot: {
          kind: "bootstrap-process",
          test: ["pnpm", "exec", "vitest", "run", "packages/boot"],
          sourceDependencies: ["scripts/boot/**"],
        },
      },
    });
    const graph: MonorepoNativeGraph = {
      providerId: "moon",
      precision: "project",
      projects: [
        { id: "cli", root: "packages/cli", dependencies: [] },
        { id: "boot", root: "packages/boot", dependencies: [] },
      ],
      reportedAffected: ["cli"],
      compilerGraphVerified: false,
      compilerGraphReason: "test-only",
    };

    const cliOut = evaluateMonorepoGraph(
      graph,
      makeInput({
        config: cfg,
        changed: [
          { path: "src/app.ts", status: "M" },
          { path: "test/unit.test.ts", status: "M" },
        ],
        candidateFiles: ["src/app.ts", "test/unit.test.ts", "packages/cli/index.ts"],
      }),
    );
    expect(cliOut.claimed).toEqual(["src/app.ts"]);
    expect(cliOut.targets[0]?.id).toBe("moon:cli");
    expect(cliOut.targets[0]?.files).toContain("src/app.ts");
    expect(cliOut.targets[0]?.reasons).toContain("src/app.ts → moon:cli (cli-process: source change)");

    expect(() =>
      evaluateMonorepoGraph(
        { ...graph, reportedAffected: [] },
        makeInput({ config: cfg, changed: [{ path: "src/app.ts", status: "M" }] }),
      ),
    ).toThrow("omitted changed project cli");

    const bootOut = evaluateMonorepoGraph(
      { ...graph, reportedAffected: ["boot"] },
      makeInput({
        config: cfg,
        changed: [{ path: "scripts/boot/init.ts", status: "M" }],
        candidateFiles: ["scripts/boot/init.ts", "packages/boot/index.ts"],
      }),
    );
    expect(bootOut.claimed).toEqual(["scripts/boot/init.ts"]);
    expect(bootOut.targets[0]?.id).toBe("moon:boot");
    expect(bootOut.targets[0]?.reasons).toContain(
      "scripts/boot/init.ts → moon:boot (bootstrap-process: source-dependency)",
    );
  });

  test("evaluateChangeModel avoids duplicating monorepo-claimed files in ordinary glob rules while keeping affected.links active", async () => {
    const moonStub: AffectedProvider = {
      id: "moon",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [
            {
              id: "core",
              files: ["packages/core/index.ts"],
              commands: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
              reasons: ["moon-root"],
            },
          ],
          claimed: ["packages/core/index.ts"],
          precision: "project",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "test-only" },
        };
      },
    };
    const dedupCfg = makeConfig({
      providers: ["moon", "glob"],
      globs: [
        { match: "packages/core/**", target: "core", test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
        { match: "docs/**", target: "linked-check", test: ["pnpm", "exec", "vitest", "run", "test/linked.test.ts"] },
      ],
      links: [{ from: "packages/core/**", to: ["linked-check"] }],
    });
    const dedupModel = await evaluateChangeModel({
      root: "/repo",
      config: dedupCfg,
      diff: {
        base: SHA_A,
        head: SHA_B,
        evaluatedSha: SHA_B,
        branch: "ticket/mono-15",
        baseBranchPush: false,
        staged: false,
        changedFiles: [{ path: "packages/core/index.ts", status: "M" }],
        baseFiles: ["packages/core/index.ts"],
        candidateFiles: ["packages/core/index.ts"],
        evaluatedFiles: ["packages/core/index.ts"],
        snapshotHash: `sha256-${"0".repeat(64)}`,
        readContent: async () => undefined,
        readBlob: async () => undefined,
      },
      providers: [moonStub],
      criticalCases: [],
    });
    expect(dedupModel.targets.map((t: { id: string }) => t.id)).toEqual(["glob:linked-check", "moon:core"]);
  });

  test("isForbiddenMonorepoRunnerArgv resets launcher state across flags, subcommands, and extensions", () => {
    for (const argv of [
      ["env", "-u", "A", "turbo"],
      ["env", "-C", "/tmp", "turbo"],
      ["pnpm", "--dir", "a", "turbo"],
      ["pnpm", "--cwd", "a", "turbo"],
      ["npm", "--prefix", "a", "turbo"],
      ["npx", "-p", "pkg", "turbo"],
      ["pnpx", "--package", "pkg", "turbo"],
      ["bunx", "turbo"],
      ["node", "-r", "hook.js", "./node_modules/.bin/turbo.js"],
      ["node", "--require", "hook.js", "./node_modules/.bin/turbo.cjs"],
      ["node", "--import", "hook.mjs", "./node_modules/.bin/nx.mjs"],
      ["node", "--experimental-vm-modules", "./node_modules/.bin/moon"],
      ["bun", "x", "nx"],
      ["pnpm", "dlx", "nx"],
      ["pnpm", "EXEC", "nx"],
      ["npm", "run", "turbo"],
    ]) {
      expect(isForbiddenMonorepoRunnerArgv(argv), argv.join(" ")).toBe(true);
    }
    for (const argv of [
      ["-flag", "turbo"],
      ["CI=1", "turbo"],
      ["exec", "turbo"],
      ["env", "--", "CI=1", "turbo"],
      ["pnpm", "--", "exec", "turbo"],
      ["pnpm", "exec", "--", "-y", "turbo"],
      ["env", "pnpm", "CI=1", "turbo"],
      ["env", "node", "CI=1", "turbo"],
      ["pnpm", "env", "exec", "turbo"],
      ["pnpm", "node", "exec", "turbo"],
      ["pnpm", "exec", "run", "turbo"],
      ["./scripts/turbo.mjs.bin", "run"],
    ]) {
      expect(isForbiddenMonorepoRunnerArgv(argv), argv.join(" ")).toBe(false);
    }
  });

  test("evaluateMonorepoGraph adds .moon, nx, turbo, package.json, and pnpm-workspace files to nonImportInputs and passes only non-test src changes of a process target on to its dependent", () => {
    const baseProcCfg = makeConfig({
      targets: {
        boot: { kind: "bootstrap-process", test: ["pnpm", "exec", "vitest", "run", "packages/boot"] },
        app: { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
        idle: { test: ["pnpm", "exec", "vitest", "run", "packages/idle"] },
        scoped: {
          kind: "cli-process",
          test: ["pnpm", "exec", "vitest", "run", "packages/scoped"],
          sourceDependencies: ["scripts/scoped/**"],
        },
      },
    });
    const procCfg = {
      ...baseProcCfg,
      paths: {
        ...baseProcCfg.paths,
        tests: ["src/**/*.test.ts"],
        testSupport: ["src/test-helpers/**"],
      },
    };
    const procOut = evaluateMonorepoGraph(
      {
        providerId: "moon",
        precision: "project",
        projects: [
          { id: "boot", root: "packages/boot", dependencies: [] },
          { id: "app", root: "packages/app", dependencies: ["boot"] },
          { id: "idle", root: "packages/idle", dependencies: [] },
          { id: "scoped", root: "packages/scoped", dependencies: [] },
        ],
        reportedAffected: ["boot", "app"],
        compilerGraphVerified: false,
        compilerGraphReason: "test-only",
      },
      makeInput({
        config: procCfg,
        changed: [
          { path: "src/main.ts", status: "M" },
          { path: "src/foo.test.ts", status: "M" },
          { path: "src/test-helpers/stub.ts", status: "M" },
          { path: "other/not-src.ts", status: "M" },
        ],
        candidateFiles: [
          ".moon/workspace.yml",
          "nx.json",
          "turbo.json",
          "turbo.jsonc",
          "package.json",
          "pnpm-workspace.yaml",
          "src/main.ts",
          "src/foo.test.ts",
          "src/test-helpers/stub.ts",
          "other/not-src.ts",
          "packages/boot/index.ts",
          "packages/app/index.ts",
          "packages/idle/index.ts",
          "packages/scoped/index.ts",
        ],
      }),
    );
    expect(procOut.claimed).toEqual(["src/main.ts"]);
    const appProc = procOut.targets.find((t: { id: string }) => t.id === "moon:app");
    expect(appProc?.nonImportInputs).toEqual([
      ".moon/workspace.yml",
      "nx.json",
      "package.json",
      "pnpm-workspace.yaml",
      "turbo.json",
      "turbo.jsonc",
    ]);
    expect(appProc?.files).toContain("src/main.ts");
    expect(appProc?.files).not.toContain("src/foo.test.ts");
    expect(appProc?.files).not.toContain("src/test-helpers/stub.ts");
    expect(appProc?.files).not.toContain("other/not-src.ts");
  });

  test("evaluateChangeModel enforces multi-monorepo precedence across full claim, partial claim, and empty diff", async () => {
    let nxSeen: ChangedFile[][] = [];
    const moonMulti: AffectedProvider = {
      id: "moon",
      async detect() {
        return true;
      },
      async affected(input: AffectedProviderInput) {
        const claimed = input.changed
          .map((c: ChangedFile) => c.path)
          .filter((p: string) => p.startsWith("packages/moon/"));
        return {
          targets: claimed.length
            ? [
                {
                  id: "m",
                  files: claimed,
                  commands: { test: ["pnpm", "exec", "vitest", "run", "packages/moon"] },
                  reasons: ["moon"],
                },
              ]
            : [],
          claimed,
          precision: "project",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "test-only" },
        };
      },
    };
    const nxMulti: AffectedProvider = {
      id: "nx",
      async detect() {
        return true;
      },
      async affected(input: AffectedProviderInput) {
        nxSeen.push(input.changed);
        const claimed = input.changed.map((c: ChangedFile) => c.path);
        return {
          targets: claimed.length
            ? [
                {
                  id: "n",
                  files: claimed,
                  commands: { test: ["pnpm", "exec", "vitest", "run", "packages/nx"] },
                  reasons: ["nx"],
                },
              ]
            : [],
          claimed,
          precision: "project",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "test-only" },
        };
      },
    };
    const multiCfg = makeConfig({ providers: ["moon", "nx"] });
    const mkDiff = (changedFiles: ChangedFile[]) => ({
      base: SHA_A,
      head: SHA_B,
      evaluatedSha: SHA_B,
      branch: "ticket/mono-15",
      baseBranchPush: false,
      staged: false,
      changedFiles,
      baseFiles: changedFiles.map((c: ChangedFile) => c.path),
      candidateFiles: changedFiles.map((c: ChangedFile) => c.path),
      evaluatedFiles: changedFiles.map((c: ChangedFile) => c.path),
      snapshotHash: `sha256-${"0".repeat(64)}`,
      readContent: async () => undefined,
      readBlob: async () => undefined,
    });

    nxSeen = [];
    const multiFull = await evaluateChangeModel({
      root: "/repo",
      config: multiCfg,
      diff: mkDiff([{ path: "packages/moon/a.ts", status: "M" }]),
      providers: [moonMulti, nxMulti],
      criticalCases: [],
    });
    expect(nxSeen).toEqual([]);
    expect(multiFull.providers.map((p: { id: string }) => p.id)).toEqual(["moon"]);

    nxSeen = [];
    const multiPartial = await evaluateChangeModel({
      root: "/repo",
      config: multiCfg,
      diff: mkDiff([
        { path: "packages/moon/a.ts", status: "M" },
        { path: "packages/nx/b.ts", status: "M" },
      ]),
      providers: [moonMulti, nxMulti],
      criticalCases: [],
    });
    expect(nxSeen).toEqual([[{ path: "packages/nx/b.ts", status: "M" }]]);
    expect(multiPartial.providers.map((p: { id: string }) => p.id)).toEqual(["moon", "nx"]);

    nxSeen = [];
    await evaluateChangeModel({
      root: "/repo",
      config: multiCfg,
      diff: mkDiff([]),
      providers: [moonMulti, nxMulti],
      criticalCases: [],
    });
    expect(nxSeen).toEqual([[]]);
  });

  test("nxProvider adds multi-pattern implicitDependencies and candidate-file inputs to nonImportInputs, ignores null targets and targetDefaults, and rejects invalid {workspaceRoot} patterns and malformed implicitDependencies", async () => {
    const nx = createNxProvider();
    const nxCfg = makeConfig({
      targets: {
        core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
      },
    });
    const singleNxGraph = JSON.stringify({
      graph: {
        nodes: {
          core: {
            data: {
              root: "packages/core",
              targets: { bad: null, test: { inputs: [{ fileset: "{workspaceRoot}/shared/from-candidate.txt" }] } },
            },
          },
        },
        dependencies: { core: [] },
      },
    });
    const mkNxHost = (affectedJson: string): ExecHost =>
      responderHost([
        [
          (call: Call) => call.args[0] === "graph",
          (call: Call) => {
            const flag = call.args.find((a: string) => a.startsWith("--file=")) as string;
            writeFileSync(flag.slice("--file=".length), singleNxGraph, "utf8");
            return { stdout: "" };
          },
        ],
        [(call: Call) => call.args[0] === "show", { stdout: affectedJson }],
      ]).host;

    const nxMultiPatOut = await nx.affected(
      makeInput({
        config: nxCfg,
        changed: [{ path: "docs/b.md", status: "M" }],
        candidateFiles: ["shared/from-candidate.txt", "docs/a.md", "docs/b.md", "packages/core/index.ts"],
        host: mkNxHost('["core"]'),
        blobs: {
          "nx.json": JSON.stringify({
            targetDefaults: { broken: null, test: { inputs: ["{projectRoot}/**/*"] } },
            implicitDependencies: { "docs/a.md": ["core"], "docs/b.md": ["core"] },
          }),
        },
      }),
    );
    expect(nxMultiPatOut.targets[0]?.nonImportInputs).toEqual(["docs/a.md", "docs/b.md", "shared/from-candidate.txt"]);

    for (const [nxJson, expected] of [
      [JSON.stringify({ namedInputs: { bad: ["{workspaceRoot}/"] } }), /invalid workspaceRoot pattern/u],
      [JSON.stringify({ namedInputs: { bad: ["{workspaceRoot}/../escape"] } }), /invalid workspaceRoot pattern/u],
      [JSON.stringify({ namedInputs: { bad: ["{workspaceRoot}/a}b"] } }), /unsupported dynamic/u],
      [JSON.stringify({ implicitDependencies: { "!docs/a.md": "*" } }), /unsupported negated pattern/u],
      [JSON.stringify({ implicitDependencies: { "docs/a.md": "not-star" } }), /unsupported target specification/u],
      [JSON.stringify({ implicitDependencies: { "docs/a.md": ["ghost"] } }), /references unknown project/u],
      [JSON.stringify({ implicitDependencies: { "docs/a.md": [""] } }), /references unknown project/u],
    ] as [string, RegExp][]) {
      await expect(
        nx.affected(
          makeInput({
            config: nxCfg,
            changed: [],
            host: mkNxHost("[]"),
            blobs: { "nx.json": nxJson },
          }),
        ),
      ).rejects.toThrow(expected);
    }
  });

  test("turboProvider preserves comment markers inside JSONC strings and rejects malformed globalDependencies", async () => {
    const turbo = createTurboProvider();
    const turboCfg = makeConfig({
      targets: { "@ws/core": { test: ["pnpm", "exec", "vitest", "run", "packages/core"] } },
    });
    const lsOne = JSON.stringify({ packages: { items: [{ name: "@ws/core", path: "packages/core" }] } });
    const dryOne = JSON.stringify({
      globalCacheInputs: { files: {} },
      packages: ["@ws/core"],
      tasks: [{ package: "@ws/core", directory: "packages/core", dependencies: [], dependents: [], inputs: {} }],
    });
    const pkgOne = { "packages/core/package.json": JSON.stringify({ name: "@ws/core" }) };
    const { host: turboOneHost } = responderHost([
      [(call: Call) => call.args[0] === "ls", { stdout: lsOne }],
      [(call: Call) => call.args[0] === "run", { stdout: dryOne }],
    ]);

    const jsoncWithUrl =
      '// top comment ending with quote "\n{\n  "$schema": "https://turbo.build/schema.json",\n  "note": "a\\"//b /*c*/",\n  /* block */ "globalDependencies": ["docs/g.md"]\n}';
    const turboUrlOk = await turbo.affected(
      makeInput({
        config: turboCfg,
        changed: [{ path: "packages/core/index.ts", status: "M" }],
        host: turboOneHost,
        blobs: { ...pkgOne, "turbo.jsonc": jsoncWithUrl },
      }),
    );
    expect(turboUrlOk.targets.map((t: { id: string }) => t.id)).toEqual(["turbo:@ws/core"]);

    for (const [turboJson, expected] of [
      ['{"globalDependencies":"bad"}', /must be an array/u],
      ['{"globalDependencies":[""]}', /empty or non-string/u],
      ['{"globalDependencies":[123]}', /empty or non-string/u],
      ['{"globalDependencies":["$TURBO_ROOT$/../escape.md"]}', /invalid path/u],
    ] as [string, RegExp][]) {
      await expect(
        turbo.affected(
          makeInput({
            config: turboCfg,
            changed: [{ path: "packages/core/index.ts", status: "M" }],
            host: turboOneHost,
            blobs: { ...pkgOne, "turbo.json": turboJson },
          }),
        ),
      ).rejects.toThrow(expected);
    }
  });
});

describe("monorepo non-root claim fallthrough, verified pairing, and turbo fallback", () => {
  const nonRootCliCfg = makeConfig({
    providers: ["moon", "ts"],
    targets: {
      "cli-e2e": {
        kind: "cli-process",
        test: ["pnpm", "exec", "vitest", "run", "packages/cli-e2e"],
        typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/cli-e2e/tsconfig.json"],
      },
      zpkg: {
        test: ["pnpm", "exec", "vitest", "run", "packages/zpkg"],
        typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/zpkg/tsconfig.json"],
      },
      apkg: {
        test: ["pnpm", "exec", "vitest", "run", "packages/apkg"],
        typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/apkg/tsconfig.json"],
      },
    },
  });

  const nonRootMoonCliProvider: AffectedProvider = {
    id: "moon",
    async detect() {
      return true;
    },
    async affected(input: AffectedProviderInput) {
      return evaluateMonorepoGraph(
        {
          providerId: "moon",
          precision: "project",
          projects: [{ id: "cli-e2e", root: "packages/cli-e2e", dependencies: [] }],
          reportedAffected: ["cli-e2e"],
          compilerGraphVerified: true,
          compilerGraphReason: "verified moon cli-e2e",
        },
        input,
      );
    },
  };

  function makeTrackingTsUnitProvider(): { tsProvider: AffectedProvider; seenByTs: ChangedFile[][] } {
    const seenByTs: ChangedFile[][] = [];
    const tsProvider: AffectedProvider = {
      id: "ts",
      async detect() {
        return true;
      },
      async affected(input: AffectedProviderInput) {
        seenByTs.push(input.changed);
        const files = input.changed.map((c: ChangedFile) => c.path);
        return {
          targets: [
            {
              id: "cli-unit",
              files,
              commands: { test: ["pnpm", "exec", "vitest", "run", "test/cli.unit.test.ts"] },
              reasons: ["src/cli.ts → ts:cli-unit"],
            },
          ],
          claimed: files,
          precision: "file",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "ts unit tests only" },
        };
      },
    };
    return { tsProvider, seenByTs };
  }

  const nonRootCliDiff = {
    base: SHA_A,
    head: SHA_B,
    evaluatedSha: SHA_B,
    branch: "ticket/mono-15",
    baseBranchPush: false,
    staged: false,
    changedFiles: [{ path: "src/cli.ts", status: "M" as const }],
    baseFiles: ["packages/cli-e2e/index.ts", "src/cli.ts"],
    candidateFiles: ["packages/cli-e2e/index.ts", "src/cli.ts"],
    evaluatedFiles: ["packages/cli-e2e/index.ts", "src/cli.ts"],
    snapshotHash: `sha256-${"0".repeat(64)}`,
    readContent: async () => undefined,
    readBlob: async () => undefined,
  };

  test("evaluateMonorepoGraph keeps rootClaimed restricted to root-owned files while retaining non-root claims in claimed", () => {
    const mixedEval = evaluateMonorepoGraph(
      {
        providerId: "moon",
        precision: "project",
        projects: [
          { id: "cli-e2e", root: "packages/cli-e2e", dependencies: [] },
          { id: "zpkg", root: "packages/zpkg", dependencies: [] },
          { id: "apkg", root: "packages/apkg", dependencies: [] },
        ],
        reportedAffected: ["cli-e2e", "zpkg", "apkg"],
        compilerGraphVerified: true,
        compilerGraphReason: "verified",
      },
      makeInput({
        config: nonRootCliCfg,
        changed: [
          { path: "packages/zpkg/z.ts", status: "M" },
          { path: "packages/apkg/a.ts", status: "M" },
          { path: "src/cli.ts", status: "M" },
        ],
        candidateFiles: ["packages/zpkg/z.ts", "packages/apkg/a.ts", "packages/cli-e2e/index.ts", "src/cli.ts"],
      }),
    );
    expect(mixedEval.claimed).toEqual(["packages/apkg/a.ts", "packages/zpkg/z.ts", "src/cli.ts"]);
    expect((mixedEval as { rootClaimed?: string[] }).rootClaimed).toEqual(["packages/apkg/a.ts", "packages/zpkg/z.ts"]);
  });

  test("evaluateChangeModel falls through non-root cli-process claims to downstream ts and triggers typecheckFallback when outside moon roots", async () => {
    const { tsProvider, seenByTs } = makeTrackingTsUnitProvider();
    const cliModel = await evaluateChangeModel({
      root: "/repo",
      config: nonRootCliCfg,
      diff: nonRootCliDiff,
      providers: [nonRootMoonCliProvider, tsProvider],
      criticalCases: [],
    });
    expect(cliModel.mode).toBe("affected");
    expect(seenByTs).toEqual([[{ path: "src/cli.ts", status: "M" }]]);
    expect(cliModel.targets.map((t: { id: string }) => t.id)).toEqual(["moon:cli-e2e", "ts:cli-unit"]);
    expect(cliModel.typecheckFallback).not.toBeNull();
    expect(cliModel.typecheckFallback?.command).toEqual(["pnpm", "exec", "tsrs", "--noEmit"]);
  });

  test("evaluateChangeModel allows projects provider to verify non-root files when moon has empty rootClaimed and unavailable typecheck", async () => {
    const { tsProvider } = makeTrackingTsUnitProvider();
    const cliWithProjectsCfg = makeConfig({
      providers: ["moon", "ts"],
      targets: {
        "cli-e2e": {
          kind: "cli-process",
          test: ["pnpm", "exec", "vitest", "run", "packages/cli-e2e"],
        },
      },
      typecheck: {
        mode: "verified-projects",
        projects: [
          {
            id: "root-src",
            root: "src",
            match: ["src/**"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "src/tsconfig.json"],
          },
        ],
      },
    });
    (cliWithProjectsCfg.gates as { typecheck: unknown }).typecheck = [
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "src/tsconfig.json"],
    ];
    const cliVerifiedByProjects = await evaluateChangeModel({
      root: "/repo",
      config: cliWithProjectsCfg,
      diff: { ...nonRootCliDiff, readBlob: compositeTsconfigReadBlob },
      providers: [nonRootMoonCliProvider, tsProvider],
      criticalCases: [],
    });
    expect(cliVerifiedByProjects.mode).toBe("affected");
    expect(cliVerifiedByProjects.typecheckFallback).toBeNull();
    expect(cliVerifiedByProjects.targets.map((t: { id: string }) => t.id)).toEqual([
      "moon:cli-e2e",
      "projects:root-src",
      "ts:cli-unit",
    ]);
  });

  test("evaluateChangeModel falls through Nx extraInputs outside project roots to downstream ts", async () => {
    const { tsProvider, seenByTs } = makeTrackingTsUnitProvider();
    const nxExtraProvider: AffectedProvider = {
      id: "nx",
      async detect() {
        return true;
      },
      async affected(input: AffectedProviderInput) {
        return evaluateMonorepoGraph(
          {
            providerId: "nx",
            precision: "project",
            projects: [{ id: "app", root: "packages/app", dependencies: [], extraInputs: ["scripts/standalone.ts"] }],
            reportedAffected: ["app"],
            compilerGraphVerified: true,
            compilerGraphReason: "verified",
          },
          input,
        );
      },
    };
    const nxExtraCfg = makeConfig({
      providers: ["nx", "ts"],
      targets: {
        app: {
          test: ["pnpm", "exec", "vitest", "run", "packages/app"],
          typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
        },
      },
    });
    const nxExtraModel = await evaluateChangeModel({
      root: "/repo",
      config: nxExtraCfg,
      diff: {
        ...nonRootCliDiff,
        changedFiles: [{ path: "scripts/standalone.ts", status: "M" }],
        baseFiles: ["packages/app/index.ts", "scripts/standalone.ts"],
        candidateFiles: ["packages/app/index.ts", "scripts/standalone.ts"],
        evaluatedFiles: ["packages/app/index.ts", "scripts/standalone.ts"],
      },
      providers: [nxExtraProvider, tsProvider],
      criticalCases: [],
    });
    expect(seenByTs).toEqual([[{ path: "scripts/standalone.ts", status: "M" }]]);
    expect(nxExtraModel.targets.map((t: { id: string }) => t.id)).toEqual(["nx:app", "ts:cli-unit"]);
    expect(nxExtraModel.typecheckFallback).not.toBeNull();
  });

  test("evaluateChangeModel preserves verified typecheck pairing for non-monorepo ts and python providers with projects", async () => {
    const cfg = makeConfig({
      providers: ["ts", "python"],
      typecheck: {
        mode: "verified-projects",
        projects: [
          {
            id: "core",
            root: "src",
            match: ["src/**"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "src/tsconfig.json"],
          },
        ],
      },
    });
    (cfg.gates as { typecheck: unknown }).typecheck = [["pnpm", "exec", "tsrs", "--noEmit", "-p", "src/tsconfig.json"]];
    const tsProvider: AffectedProvider = {
      id: "ts",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [
            {
              id: "unit",
              files: ["src/foo.ts"],
              commands: { test: ["pnpm", "exec", "vitest", "run", "test/foo.test.ts"] },
              reasons: ["ts import graph"],
            },
          ],
          claimed: ["src/foo.ts"],
          precision: "file",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "ts delegates compiler graph to projects" },
        };
      },
    };
    const pyProvider: AffectedProvider = {
      id: "python",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [
            {
              id: "py",
              files: ["src/foo.ts"],
              commands: { test: ["pytest", "tests/test_foo.py"] },
              reasons: ["python bridge"],
            },
          ],
          claimed: ["src/foo.ts"],
          precision: "file",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "python has no ts compiler graph" },
        };
      },
    };
    const model = await evaluateChangeModel({
      root: "/repo",
      config: cfg,
      diff: {
        base: SHA_A,
        head: SHA_B,
        evaluatedSha: SHA_B,
        branch: "ticket/mono-15",
        baseBranchPush: false,
        staged: false,
        changedFiles: [{ path: "src/foo.ts", status: "M" }],
        baseFiles: ["src/foo.ts"],
        candidateFiles: ["src/foo.ts"],
        evaluatedFiles: ["src/foo.ts"],
        snapshotHash: `sha256-${"0".repeat(64)}`,
        readContent: async () => undefined,
        readBlob: compositeTsconfigReadBlob,
      },
      providers: [tsProvider, pyProvider],
      criticalCases: [],
    });
    expect(model.mode).toBe("affected");
    expect(model.typecheckFallback).toBeNull();
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["projects:core", "python:py", "ts:unit"]);
  });

  test("turboProvider fails closed when a package in fullDry.packages or filteredDry.packages lacks any task directory entry", async () => {
    const turbo = createTurboProvider();
    const cfg = makeConfig({
      targets: {
        "@ws/core": { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
        "@ws/app": { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
      },
    });
    const pkgBlobs = {
      "packages/core/package.json": JSON.stringify({ name: "@ws/core" }),
      "packages/app/package.json": JSON.stringify({ name: "@ws/app" }),
    };

    const fullDryMissingCoreTask = JSON.stringify({
      globalCacheInputs: { files: {} },
      packages: ["@ws/core", "@ws/app"],
      tasks: [{ package: "@ws/app", directory: "packages/app", dependencies: [], dependents: [], inputs: {} }],
    });
    const filteredDryAppOnly = JSON.stringify({
      globalCacheInputs: { files: {} },
      packages: ["@ws/app"],
      tasks: [{ package: "@ws/app", directory: "packages/app", dependencies: [], dependents: [], inputs: {} }],
    });
    const { host: missingFullPkgHost } = responderHost([
      [(call: Call) => call.args[0] === "ls", { status: 1, stderr: "unknown subcommand ls" }],
      [
        (call: Call) => call.args[0] === "run" && !call.args.some((a: string) => a.startsWith("--filter=")),
        { stdout: fullDryMissingCoreTask },
      ],
      [(call: Call) => call.args[0] === "run", { stdout: filteredDryAppOnly }],
    ]);
    await expect(
      turbo.affected(
        makeInput({
          config: cfg,
          changed: [{ path: "packages/core/index.ts", status: "M" }],
          host: missingFullPkgHost,
          blobs: pkgBlobs,
        }),
      ),
    ).rejects.toThrow("turbo dry-run package @ws/core has no task directory in native graph");

    const fullDryAppOnly = JSON.stringify({
      globalCacheInputs: { files: {} },
      packages: ["@ws/app"],
      tasks: [{ package: "@ws/app", directory: "packages/app", dependencies: [], dependents: [], inputs: {} }],
    });
    const filteredDryMissingGhostTask = JSON.stringify({
      globalCacheInputs: { files: {} },
      packages: ["@ws/ghost"],
      tasks: [],
    });
    const { host: missingFilteredPkgHost } = responderHost([
      [(call: Call) => call.args[0] === "ls", { status: 1, stderr: "unknown subcommand ls" }],
      [
        (call: Call) => call.args[0] === "run" && !call.args.some((a: string) => a.startsWith("--filter=")),
        { stdout: fullDryAppOnly },
      ],
      [(call: Call) => call.args[0] === "run", { stdout: filteredDryMissingGhostTask }],
    ]);
    await expect(
      turbo.affected(
        makeInput({
          config: cfg,
          changed: [{ path: "packages/app/index.ts", status: "M" }],
          host: missingFilteredPkgHost,
          blobs: pkgBlobs,
        }),
      ),
    ).rejects.toThrow("turbo dry-run package @ws/ghost has no task directory in native graph");
  });

  test("stripJsoncComments replaces comments with spaces so adjacent tokens do not paste into valid JSON", async () => {
    const turbo = createTurboProvider();
    const cfg = makeConfig({
      targets: {
        "@ws/core": { test: ["pnpm", "exec", "vitest", "run", "packages/core"] },
        "@ws/app": { test: ["pnpm", "exec", "vitest", "run", "packages/app"] },
      },
    });
    const fullDryAppOnly = JSON.stringify({
      globalCacheInputs: { files: {} },
      packages: ["@ws/app"],
      tasks: [{ package: "@ws/app", directory: "packages/app", dependencies: [], dependents: [], inputs: {} }],
    });
    const lsOne = JSON.stringify({ packages: { items: [{ name: "@ws/app", path: "packages/app" }] } });
    const { host: pasteHost } = responderHost([
      [(call: Call) => call.args[0] === "ls", { stdout: lsOne }],
      [(call: Call) => call.args[0] === "run", { stdout: fullDryAppOnly }],
    ]);
    await expect(
      turbo.affected(
        makeInput({
          config: cfg,
          changed: [{ path: "packages/app/index.ts", status: "M" }],
          host: pasteHost,
          blobs: {
            "packages/app/package.json": JSON.stringify({ name: "@ws/app" }),
            "turbo.jsonc": '{"num": 1/*comment*/2}',
          },
        }),
      ),
    ).rejects.toThrow("turbo.json returned invalid JSON");
  });
});

describe("monorepo case-variant configs, glob guards, runner flags, and config formats", () => {
  test("findRepoFiles matches config names case-insensitively, strips a leading ./, and returns each file once", () => {
    expect(
      findRepoFiles(["./Turbo.json", "turbo.jsonc", "Turbo.json", "src/a.ts"], ["turbo.json", "turbo.jsonc"]),
    ).toEqual(["Turbo.json", "turbo.jsonc"]);
  });

  test("assertSupportedGlobPattern accepts ** and literal parentheses and rejects character classes", () => {
    expect(() => assertSupportedGlobPattern("shared/**/*.json", "test")).not.toThrow();
    expect(() => assertSupportedGlobPattern("shared/foo(1).json", "test")).not.toThrow();
    expect(() => assertSupportedGlobPattern("shared/[ab].json", "test")).toThrow(
      "test uses unsupported dynamic/glob syntax",
    );
  });

  test("nxProvider reads exact case-variant Nx.json blobs and fails closed on unreadable, empty, or case-colliding nx.json files", async () => {
    const nx = createNxProvider();
    const nxCfg = makeConfig({
      targets: { core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] } },
    });
    const nxGraph = JSON.stringify({
      graph: {
        nodes: { core: { data: { root: "packages/core" } } },
        dependencies: { core: [] },
      },
    });
    const makeNxHost = (affectedJson: string): ExecHost =>
      responderHost([
        [
          (call: Call) => call.args[0] === "graph",
          (call: Call) => {
            const flag = call.args.find((a: string) => a.startsWith("--file=")) as string;
            writeFileSync(flag.slice("--file=".length), nxGraph, "utf8");
            return { stdout: "" };
          },
        ],
        [(call: Call) => call.args[0] === "show", { stdout: affectedJson }],
      ]).host;

    await expect(
      nx.affected(
        makeInput({
          config: nxCfg,
          changed: [{ path: "shared/env.json", status: "M" }],
          candidateFiles: ["Nx.json", "packages/core/index.ts", "shared/env.json"],
          host: makeNxHost('["core"]'),
          blobs: {
            "Nx.json": JSON.stringify({ namedInputs: { sharedGlobals: ["{workspaceRoot}/shared/env.json"] } }),
          },
        }),
      ),
    ).rejects.toThrow("nx workspace global input changed: shared/env.json");

    await expect(
      nx.affected(
        makeInput({
          config: nxCfg,
          changed: [{ path: "packages/core/index.ts", status: "M" }],
          candidateFiles: ["Nx.json", "packages/core/index.ts"],
          host: makeNxHost('["core"]'),
          blobs: {},
        }),
      ),
    ).rejects.toThrow("nx workspace is missing readable Nx.json");

    await expect(
      nx.affected(
        makeInput({
          config: nxCfg,
          changed: [{ path: "packages/core/index.ts", status: "M" }],
          candidateFiles: ["nx.json", "NX.JSON", "packages/core/index.ts"],
          host: makeNxHost('["core"]'),
          blobs: { "nx.json": "{}", "NX.JSON": "{}" },
        }),
      ),
    ).rejects.toThrow("nx workspace has conflicting config files: NX.JSON, nx.json");

    const nxFullModel = await evaluateChangeModel({
      root: "/repo",
      config: makeConfig({
        providers: ["nx"],
        targets: { core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] } },
      }),
      diff: {
        base: SHA_A,
        head: SHA_B,
        evaluatedSha: SHA_B,
        branch: "ticket/mono-15",
        baseBranchPush: false,
        staged: false,
        changedFiles: [{ path: "packages/core/index.ts", status: "M" }],
        baseFiles: ["Nx.json", "packages/core/index.ts"],
        candidateFiles: ["Nx.json", "packages/core/index.ts"],
        evaluatedFiles: ["Nx.json", "packages/core/index.ts"],
        snapshotHash: `sha256-${"0".repeat(64)}`,
        readContent: async () => undefined,
        readBlob: async () => undefined,
      },
      host: makeNxHost('["core"]'),
      criticalCases: [],
    });
    expect(nxFullModel.mode).toBe("full");
    expect(nxFullModel.forceFull?.group).toBe("provider-error");
    expect(nxFullModel.forceFull?.reason).toContain("missing readable Nx.json");

    await expect(
      nx.affected(
        makeInput({
          config: nxCfg,
          changed: [{ path: "packages/core/index.ts", status: "M" }],
          candidateFiles: ["nx.json", "packages/core/index.ts"],
          host: makeNxHost('["core"]'),
          blobs: { "nx.json": "" },
        }),
      ),
    ).rejects.toThrow("nx.json returned empty JSON output");
  });

  test("turboProvider reads exact case-variant Turbo.json blobs and fails closed on unreadable, empty, or simultaneous turbo.json and turbo.jsonc files", async () => {
    const turbo = createTurboProvider();
    const turboCfg = makeConfig({
      targets: { "@ws/core": { test: ["pnpm", "exec", "vitest", "run", "packages/core"] } },
    });
    const lsOne = JSON.stringify({ packages: { items: [{ name: "@ws/core", path: "packages/core" }] } });
    const dryOne = JSON.stringify({
      globalCacheInputs: { files: {} },
      packages: ["@ws/core"],
      tasks: [{ package: "@ws/core", directory: "packages/core", dependencies: [], dependents: [], inputs: {} }],
    });
    const makeTurboHost = (): ExecHost =>
      responderHost([
        [(call: Call) => call.args[0] === "ls", { stdout: lsOne }],
        [(call: Call) => call.args[0] === "run", { stdout: dryOne }],
      ]).host;
    const corePkgBlob = { "packages/core/package.json": JSON.stringify({ name: "@ws/core" }) };

    await expect(
      turbo.affected(
        makeInput({
          config: turboCfg,
          changed: [{ path: "shared/global.json", status: "M" }],
          candidateFiles: ["Turbo.json", "packages/core/index.ts", "shared/global.json"],
          host: makeTurboHost(),
          blobs: {
            ...corePkgBlob,
            "Turbo.json": JSON.stringify({ globalDependencies: ["shared/global.json"] }),
          },
        }),
      ),
    ).rejects.toThrow("turbo globalDependencies input changed: shared/global.json");

    await expect(
      turbo.affected(
        makeInput({
          config: turboCfg,
          changed: [{ path: "packages/core/index.ts", status: "M" }],
          candidateFiles: ["Turbo.json", "packages/core/index.ts"],
          host: makeTurboHost(),
          blobs: corePkgBlob,
        }),
      ),
    ).rejects.toThrow("turbo workspace is missing readable Turbo.json");

    await expect(
      turbo.affected(
        makeInput({
          config: turboCfg,
          changed: [{ path: "packages/core/index.ts", status: "M" }],
          candidateFiles: ["turbo.json", "packages/core/index.ts"],
          host: makeTurboHost(),
          blobs: { ...corePkgBlob, "turbo.json": "" },
        }),
      ),
    ).rejects.toThrow("turbo.json returned empty JSON output");

    const turboConflictModel = await evaluateChangeModel({
      root: "/repo",
      config: makeConfig({
        providers: ["turbo"],
        targets: { "@ws/core": { test: ["pnpm", "exec", "vitest", "run", "packages/core"] } },
      }),
      diff: {
        base: SHA_A,
        head: SHA_B,
        evaluatedSha: SHA_B,
        branch: "ticket/mono-15",
        baseBranchPush: false,
        staged: false,
        changedFiles: [{ path: "packages/core/index.ts", status: "M" }],
        baseFiles: ["turbo.json", "turbo.jsonc", "packages/core/index.ts"],
        candidateFiles: ["turbo.json", "turbo.jsonc", "packages/core/index.ts"],
        evaluatedFiles: ["turbo.json", "turbo.jsonc", "packages/core/index.ts"],
        snapshotHash: `sha256-${"0".repeat(64)}`,
        readContent: async () => undefined,
        readBlob: async (_rev: string, p: string) =>
          p === "packages/core/package.json" ? JSON.stringify({ name: "@ws/core" }) : "{}",
      },
      host: makeTurboHost(),
      criticalCases: [],
    });
    expect(turboConflictModel.mode).toBe("full");
    expect(turboConflictModel.forceFull?.group).toBe("provider-error");
    expect(turboConflictModel.forceFull?.reason).toContain("conflicting config files: turbo.json, turbo.jsonc");
  });

  test("nxProvider rejects unsupported glob syntax, bare {workspaceRoot}, {projectRoot}/.. traversal, and nx.json extends while accepting double-dot filenames and literal parentheses", async () => {
    const nx = createNxProvider();
    const nxCfg = makeConfig({
      targets: { core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] } },
    });
    const nxGraph = JSON.stringify({
      graph: {
        nodes: { core: { data: { root: "packages/core" } } },
        dependencies: { core: [] },
      },
    });
    const makeNxHost = (): ExecHost =>
      responderHost([
        [
          (call: Call) => call.args[0] === "graph",
          (call: Call) => {
            const flag = call.args.find((a: string) => a.startsWith("--file=")) as string;
            writeFileSync(flag.slice("--file=".length), nxGraph, "utf8");
            return { stdout: "" };
          },
        ],
        [(call: Call) => call.args[0] === "show", { stdout: '["core"]' }],
      ]).host;

    const badNxConfigs: readonly [Record<string, unknown>, RegExp][] = [
      [{ namedInputs: { g: ["{workspaceRoot}/shared/{a,b}.json"] } }, /unsupported.*glob/u],
      [{ namedInputs: { g: ["{workspaceRoot}/shared/[ab].json"] } }, /unsupported.*glob/u],
      [{ namedInputs: { g: ["{workspaceRoot}/shared/a]b.json"] } }, /unsupported.*glob/u],
      [{ namedInputs: { g: ["{workspaceRoot}/shared/@(a|b).json"] } }, /unsupported.*glob/u],
      [{ namedInputs: { g: ["{workspaceRoot}/shared/+(a|b).json"] } }, /unsupported.*glob/u],
      [{ namedInputs: { g: ["{workspaceRoot}/shared/!(a|b).json"] } }, /unsupported.*glob/u],
      [{ namedInputs: { g: ["{workspaceRoot}/shared/*(a|b).json"] } }, /unsupported.*glob/u],
      [{ namedInputs: { g: ["{workspaceRoot}/shared/?(a|b).json"] } }, /unsupported.*glob/u],
      [{ namedInputs: { g: ["{workspaceRoot}"] } }, /unsupported workspaceRoot pattern/u],
      [{ namedInputs: { g: ["!{workspaceRoot}"] } }, /unsupported workspaceRoot pattern/u],
      [{ namedInputs: { g: ["prefix/{workspaceRoot}/x.json"] } }, /unsupported workspaceRoot pattern/u],
      [{ namedInputs: { g: ["{projectRoot}/../shared.json"] } }, /parent-traversal projectRoot/u],
      [{ namedInputs: { g: ["{projectRoot}/.."] } }, /parent-traversal projectRoot/u],
      [{ namedInputs: { g: ["{projectRoot}\\..\\shared.json"] } }, /parent-traversal projectRoot/u],
      [{ namedInputs: { g: ["../{projectRoot}"] } }, /parent-traversal projectRoot/u],
      [{ implicitDependencies: { "shared/{a,b}.json": "*" } }, /unsupported.*glob/u],
      [{ implicitDependencies: { "shared/[0-9].json": ["core"] } }, /unsupported.*glob/u],
      [{ implicitDependencies: { "shared/@(a|b).json": ["core"] } }, /unsupported.*glob/u],
      [{ extends: "nx/presets/npm.json" }, /nx\.json extends is unsupported/u],
      [{ extends: null }, /nx\.json extends is unsupported/u],
    ];
    for (const [obj, expected] of badNxConfigs) {
      await expect(
        nx.affected(
          makeInput({
            config: nxCfg,
            changed: [{ path: "packages/core/index.ts", status: "M" }],
            candidateFiles: ["nx.json", "packages/core/index.ts"],
            host: makeNxHost(),
            blobs: { "nx.json": JSON.stringify(obj) },
          }),
        ),
        JSON.stringify(obj),
      ).rejects.toThrow(expected);
    }

    const okNxOut = await nx.affected(
      makeInput({
        config: nxCfg,
        changed: [{ path: "packages/core/index.ts", status: "M" }],
        candidateFiles: ["nx.json", "packages/core/index.ts", "shared/foo(1).json"],
        host: makeNxHost(),
        blobs: {
          "nx.json": JSON.stringify({
            namedInputs: { default: ["{projectRoot}/foo..bar.ts", "{workspaceRoot}/shared/foo(1).json"] },
          }),
        },
      }),
    );
    expect(okNxOut.targets.map((t: { id: string }) => t.id)).toEqual(["nx:core"]);
  });

  test("turboProvider rejects unsupported glob syntax in globalDependencies", async () => {
    const turbo = createTurboProvider();
    const lsOne = JSON.stringify({ packages: { items: [{ name: "@ws/core", path: "packages/core" }] } });
    const dryOne = JSON.stringify({
      globalCacheInputs: { files: {} },
      packages: ["@ws/core"],
      tasks: [{ package: "@ws/core", directory: "packages/core", dependencies: [], dependents: [], inputs: {} }],
    });
    const makeTurboHost = (): ExecHost =>
      responderHost([
        [(call: Call) => call.args[0] === "ls", { stdout: lsOne }],
        [(call: Call) => call.args[0] === "run", { stdout: dryOne }],
      ]).host;
    for (const badGlob of ["shared/{a,b}.json", "shared/[ab].json", "shared/+(a|b).json"]) {
      await expect(
        turbo.affected(
          makeInput({
            config: makeConfig({
              targets: { "@ws/core": { test: ["pnpm", "exec", "vitest", "run", "packages/core"] } },
            }),
            changed: [{ path: "packages/core/index.ts", status: "M" }],
            candidateFiles: ["turbo.json", "packages/core/index.ts"],
            host: makeTurboHost(),
            blobs: {
              "packages/core/package.json": JSON.stringify({ name: "@ws/core" }),
              "turbo.json": JSON.stringify({ globalDependencies: [badGlob] }),
            },
          }),
        ),
        badGlob,
      ).rejects.toThrow(/unsupported.*glob/u);
    }
  });

  test("isForbiddenMonorepoRunnerArgv blocks filter, workspace, unset, chdir, corepack, yarn workspace, env -S, and versioned or scoped CLI runner invocations", () => {
    const blocked: readonly string[][] = [
      ["pnpm", "--filter", "@ws/app", "exec", "turbo", "run", "test"],
      ["pnpm", "-F", "@ws/app", "exec", "nx", "test"],
      ["npm", "-w", "packages/app", "exec", "moon", "run", ":test"],
      ["npm", "--workspace", "packages/app", "run", "turbo"],
      ["env", "--unset", "CI", "turbo", "run", "test"],
      ["env", "--chdir", "/tmp", "nx", "test"],
      ["corepack", "pnpm", "exec", "turbo", "run", "test"],
      ["corepack", "pnpm@12.16.1", "dlx", "nx@24.1.1", "test"],
      ["corepack", "yarn", "workspace", "@ws/app", "moon"],
      ["yarn", "workspace", "@ws/app", "turbo", "run", "test"],
      ["yarn", "workspace", "@ws/app", "exec", "nx", "test"],
      ["yarn", "workspace", "@ws/app", "run", "moon"],
      ["yarn", "WORKSPACE", "@ws/app", "dlx", "turbo"],
      ["env", "-S", "FOO=1 turbo run test"],
      ["env", "-S", "  FOO=1   turbo  "],
      ["env", "-S", "FOO=1 ", "turbo"],
      ["env", "-S", "FOO='a b' BAR=\"c d\" pnpm exec nx test"],
      ["env", "--split-string", "npx @moonrepo/cli@2.4.3 run :test"],
      ["env", "--split-string=CI=1 moon run :test"],
      ["env", "-SCI=1 turbo run test"],
      ["env", "-S", "CI=1", "turbo", "run", "test"],
      ["env", "-S", "-S vitest"],
      ["env", "-S", "-S turbo"],
      ["env", "-S", "FOO='unterminated turbo"],
      ["npx", "turbo@2.11.14", "run", "test"],
      ["pnpx", "nx@24.1.1", "test"],
      ["bunx", "moon@2.4.3", "run", ":test"],
      ["npx", "@moonrepo/cli@2.4.3", "run", ":test"],
      ["npx", "@moonrepo/cli", "run", ":test"],
      ["pnpm", "dlx", "@nrwl/cli@latest", "test"],
      ["yarn", "dlx", "@nrwl/cli", "test"],
      ["npx", "-p", "turbo@2.11.14", "sh", "-c", "echo hi"],
      ["npx", "--package", "@moonrepo/cli@2.4.3", "node", "-e", "1"],
      ["npx", "--package=@moonrepo/cli@2.4.3", "node", "-e", "1"],
      ["npx", "-p=@nrwl/cli@24", "node", "-e", "1"],
      ["env", "-S", "FOO=a\\ b turbo"],
      ["env", "-S", `${"$"}{TOOL} test`],
      ["env", "-iS", "turbo run test"],
      ["env", "-ivS", "FOO=1 turbo run test"],
      ["env", "-iSFOO=1 turbo run test"],
      ["env", "-iu", "FOO", "turbo", "run", "test"],
      ["env", "-ivu", "FOO", "turbo", "run", "test"],
      ["env", "-iC", "/tmp", "nx", "test"],
      ["env", "-iuFOO", "turbo"],
      ["env", "-iv", "turbo"],
      ["env", "--foo-iu", "turbo"],
      ["npx", "-c", "turbo run test"],
      ["npm", "exec", "--call", "nx run app:test"],
      ["npm", "exec", "--call=nx test"],
    ];
    for (const argv of blocked) {
      expect(isForbiddenMonorepoRunnerArgv(argv), argv.join(" ")).toBe(true);
    }

    const allowed: readonly string[][] = [
      ["pnpm", "--filter", "@ws/app", "exec", "vitest", "run"],
      ["npm", "-w", "packages/app", "exec", "vitest", "run"],
      ["corepack", "pnpm", "exec", "vitest", "run"],
      ["yarn", "workspace", "@ws/app", "vitest", "run"],
      ["pnpm", "exec", "workspace", "turbo"],
      ["env", "-S", "FOO='a b' vitest run"],
      ["env", "-S", "  FOO=1   vitest run  "],
      ["env", "-iS", "vitest run"],
      ["env", "-iS"],
      ["env", "-S"],
      ["env", "--split-string"],
      ["env", "--split-string", "CI=1", "vitest", "turbo"],
      ["env", "--x-S", "FOO=1 turbo"],
      ["env", "-c", "vitest"],
      ["env", "--split-string=CI=1 vitest run"],
      ["env", "--split-string=CI=1", "vitest", "run"],
      ["env", "-SCI=1 vitest run"],
      ["env", "-SCI=1", "vitest", "run"],
      ["npx", "vitest@5.0.5", "run"],
      ["pnpm", "dlx", "@vitest/ui@5.0.5"],
      ["npx", "--package=vitest@5.0.5", "vitest", "run"],
      ["npx", "-p=vitest@5.0.5", "vitest", "run"],
      ["npx", "-p", "pkg", "vitest", "turbo"],
      ["pnpm", "-S", "FOO=1 turbo"],
      ["@moonrepo/cli", "run"],
      ["npx", "env", "@moonrepo/cli"],
      ["npx", "pnpm", "@moonrepo/cli"],
    ];
    for (const argv of allowed) {
      expect(isForbiddenMonorepoRunnerArgv(argv), argv.join(" ")).toBe(false);
    }
  });

  test("isSafeGitRevision rejects .. ranges and braces and accepts a remote branch name", () => {
    expect(isSafeGitRevision("main..HEAD")).toBe(false);
    expect(isSafeGitRevision("a...b")).toBe(false);
    expect(isSafeGitRevision("HEAD@{0}")).toBe(false);
    expect(isSafeGitRevision("{foo}")).toBe(false);
    expect(isSafeGitRevision("foo{")).toBe(false);
    expect(isSafeGitRevision("foo}")).toBe(false);
    expect(isSafeGitRevision("origin/main")).toBe(true);
  });

  test("turboProvider rejects empty, absolute, repository-root, and escaping task input paths", async () => {
    const turbo = createTurboProvider();
    const cfg = makeConfig({
      targets: { "@ws/core": { test: ["pnpm", "exec", "vitest", "run", "packages/core"] } },
    });
    const lsOne = JSON.stringify({ packages: { items: [{ name: "@ws/core", path: "packages/core" }] } });
    const corePkgBlob = { "packages/core/package.json": JSON.stringify({ name: "@ws/core" }) };

    for (const [badKey, expected] of [
      ["", /invalid input path/u],
      ["/etc/passwd", /invalid input path/u],
      ["\\etc\\passwd", /invalid input path/u],
      ["C:/abs/file.ts", /invalid input path/u],
      ["../..", /escapes repository or targets root/u],
      ["../../..", /escapes repository or targets root/u],
      ["../../../outside.ts", /escapes repository or targets root/u],
      ["..\\..\\..\\outside.ts", /escapes repository or targets root/u],
    ] as [string, RegExp][]) {
      const badDry = JSON.stringify({
        globalCacheInputs: { files: {} },
        packages: ["@ws/core"],
        tasks: [
          {
            package: "@ws/core",
            directory: "packages/core",
            dependencies: [],
            dependents: [],
            inputs: { [badKey]: "h1" },
          },
        ],
      });
      const { host } = responderHost([
        [(call: Call) => call.args[0] === "ls", { stdout: lsOne }],
        [(call: Call) => call.args[0] === "run", { stdout: badDry }],
      ]);
      await expect(
        turbo.affected(
          makeInput({
            config: cfg,
            changed: [{ path: "packages/core/index.ts", status: "M" }],
            host,
            blobs: corePkgBlob,
          }),
        ),
        JSON.stringify(badKey),
      ).rejects.toThrow(expected);
    }
  });

  test("turboProvider keeps intra-project colon-in-middle task inputs out of extraInputs while recording external ../../shared inputs", async () => {
    const turbo = createTurboProvider();
    const cfg = makeConfig({
      targets: { "@ws/core": { test: ["pnpm", "exec", "vitest", "run", "packages/core"] } },
    });
    const lsOne = JSON.stringify({ packages: { items: [{ name: "@ws/core", path: "packages/core" }] } });
    const corePkgBlob = { "packages/core/package.json": JSON.stringify({ name: "@ws/core" }) };
    const validDry = JSON.stringify({
      globalCacheInputs: { files: {} },
      packages: ["@ws/core"],
      tasks: [
        {
          package: "@ws/core",
          directory: "packages/core",
          dependencies: [],
          dependents: [],
          inputs: { "index.ts": "h1", "sub/a:b.ts": "h2", "../../shared/env.txt": "h3" },
        },
      ],
    });
    const { host: validHost } = responderHost([
      [(call: Call) => call.args[0] === "ls", { stdout: lsOne }],
      [(call: Call) => call.args[0] === "run", { stdout: validDry }],
    ]);
    const validOut = await turbo.affected(
      makeInput({
        config: cfg,
        changed: [{ path: "packages/core/index.ts", status: "M" }],
        host: validHost,
        blobs: corePkgBlob,
      }),
    );
    expect(validOut.targets[0]?.nonImportInputs).toEqual(["shared/env.txt"]);
  });

  test("moonProvider triggers full on moon v2 config formats and non-empty meta.env while ignoring empty meta.env arrays or objects", async () => {
    const moon = createMoonProvider();
    const moonCfg = makeConfig({
      targets: { core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] } },
    });
    const moonGraph = JSON.stringify({
      graph: { nodes: [0], edge_property: "directed", edges: [] },
      data: { "0": { id: "core", source: "packages/core" } },
    });
    const moonOkAffected = JSON.stringify({ projects: { core: { files: ["packages/core/index.ts"], env: [] } } });
    for (const cfgFile of [
      "packages/core/moon.toml",
      "packages/core/moon.json",
      "packages/core/moon.jsonc",
      "packages/core/moon.hcl",
    ]) {
      const { host } = responderHost([
        [(call: Call) => call.args[0] === "project-graph", { stdout: moonGraph }],
        [(call: Call) => call.args[0] === "query", { stdout: moonOkAffected }],
      ]);
      await expect(
        moon.affected(makeInput({ config: moonCfg, changed: [{ path: cfgFile, status: "M" }], host })),
        cfgFile,
      ).rejects.toThrow(`moon project config changed: ${cfgFile}`);
    }

    for (const envPayload of [["NODE_ENV"], { NODE_ENV: "test" }]) {
      const { host } = responderHost([
        [(call: Call) => call.args[0] === "project-graph", { stdout: moonGraph }],
        [
          (call: Call) => call.args[0] === "query",
          { stdout: JSON.stringify({ projects: { core: { env: envPayload } } }) },
        ],
      ]);
      await expect(
        moon.affected(makeInput({ config: moonCfg, changed: [{ path: "packages/core/index.ts", status: "M" }], host })),
        JSON.stringify(envPayload),
      ).rejects.toThrow("moon reported env-var affected trigger");
    }
    for (const emptyEnv of [[], {}]) {
      const { host } = responderHost([
        [(call: Call) => call.args[0] === "project-graph", { stdout: moonGraph }],
        [
          (call: Call) => call.args[0] === "query",
          {
            stdout: JSON.stringify({
              projects: { core: { files: ["packages/core/index.ts"], env: emptyEnv } },
            }),
          },
        ],
      ]);
      const out = await moon.affected(
        makeInput({ config: moonCfg, changed: [{ path: "packages/core/index.ts", status: "M" }], host }),
      );
      expect(out.targets.map((t: { id: string }) => t.id)).toEqual(["moon:core"]);
    }
  });

  test("turboProvider strips trailing commas in turbo.jsonc while preserving comma-brace strings", async () => {
    const turbo = createTurboProvider();
    const turboCfg = makeConfig({
      targets: { "@ws/core": { test: ["pnpm", "exec", "vitest", "run", "packages/core"] } },
    });
    const lsOne = JSON.stringify({ packages: { items: [{ name: "@ws/core", path: "packages/core" }] } });
    const dryOne = JSON.stringify({
      globalCacheInputs: { files: {} },
      packages: ["@ws/core"],
      tasks: [{ package: "@ws/core", directory: "packages/core", dependencies: [], dependents: [], inputs: {} }],
    });
    const makeTurboHost = (): ExecHost =>
      responderHost([
        [(call: Call) => call.args[0] === "ls", { stdout: lsOne }],
        [(call: Call) => call.args[0] === "run", { stdout: dryOne }],
      ]).host;
    expect(stripJsoncComments('{"note":"keep,},]inside","a":[1,],}')).toBe('{"note":"keep,},]inside","a":[1]}');
    const trailingCommaJsonc = [
      "{",
      "  // line comment",
      '  "note": "keep,},]inside",',
      '  "globalDependencies": ["shared/a.json",],',
      '  "tasks": {',
      '    "test": { /* block */ },',
      "  },",
      "}",
    ].join("\n");
    await expect(
      turbo.affected(
        makeInput({
          config: turboCfg,
          changed: [{ path: "shared/a.json", status: "M" }],
          candidateFiles: ["turbo.jsonc", "packages/core/index.ts", "shared/a.json"],
          host: makeTurboHost(),
          blobs: {
            "packages/core/package.json": JSON.stringify({ name: "@ws/core" }),
            "turbo.jsonc": trailingCommaJsonc,
          },
        }),
      ),
    ).rejects.toThrow("turbo globalDependencies input changed: shared/a.json");
  });

  test("evaluateMonorepoGraph includes root tsconfig*.json files in target nonImportInputs while excluding unrelated nested configs", () => {
    const moonCfg = makeConfig({
      targets: { core: { test: ["pnpm", "exec", "vitest", "run", "packages/core"] } },
    });
    const rootConfigOut = evaluateMonorepoGraph(
      {
        providerId: "moon",
        precision: "project",
        projects: [
          { id: "core", root: "packages/core", dependencies: [] },
          { id: "unrelated", root: "packages/unrelated", dependencies: [] },
        ],
        reportedAffected: ["core"],
        compilerGraphVerified: false,
        compilerGraphReason: "test-only",
      },
      makeInput({
        config: moonCfg,
        changed: [{ path: "packages/core/index.ts", status: "M" }],
        candidateFiles: [
          ".MOON/workspace.yml",
          "TsConfig.JSON",
          "tsconfig.base.json",
          "packages/core/index.ts",
          "packages/unrelated/tsconfig.json",
          "packages/unrelated/package.json",
        ],
      }),
    );
    expect(rootConfigOut.targets[0]?.nonImportInputs).toEqual([
      ".MOON/workspace.yml",
      "TsConfig.JSON",
      "tsconfig.base.json",
    ]);
  });
});
