import { mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { DiffCollection } from "../src/affected/gitDiff.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
import type { AffectedReceiptBlock, ChangedFile } from "../src/affected/types.ts";
import { run } from "../src/cli.ts";
import type { SupermanConfig } from "../src/config.ts";
import { configTemplate } from "../src/templates/config.ts";
import { RELEASE_VERSION } from "../src/version.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { nodeHost } from "./support/execHost.ts";

const dirs: string[] = [];
const BASE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeRepoFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function makeHaskellConfig(
  options: { affected?: Record<string, unknown>; gatesTypecheck?: string[]; gatesTest?: string[] } = {},
): SupermanConfig {
  const baseConfig = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/haskell-app",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  const gates = baseConfig.gates as Record<string, unknown>;
  if (options.gatesTypecheck) gates.typecheck = options.gatesTypecheck;
  if (options.gatesTest) gates.test = options.gatesTest;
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
    ...options.affected,
  };
  return baseConfig as unknown as SupermanConfig;
}

function createHaskellRepo(
  initialFiles: Record<string, string>,
  options: {
    affected?: Record<string, unknown>;
    gatesTypecheck?: string[];
    gatesTest?: string[];
  } = {},
): { cwd: string; baseSha: string } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-affected-haskell-"));
  dirs.push(cwd);
  gitIn(cwd, "init", "-b", "main");
  const baseConfig = makeHaskellConfig(options);
  writeRepoFile(cwd, "superman.config.json", `${JSON.stringify(baseConfig, null, 2)}\n`);
  for (const [rel, content] of Object.entries(initialFiles)) writeRepoFile(cwd, rel, content);
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "initial haskell workspace");
  const baseSha = gitIn(cwd, "rev-parse", "HEAD");
  gitIn(cwd, "checkout", "-b", "ticket/demo-20");
  return { cwd, baseSha };
}

function evaluateInMemoryHaskell(
  blobs: Record<string, string>,
  changedFiles: ChangedFile[],
  options: {
    baseBlobs?: Record<string, string>;
    affected?: Record<string, unknown>;
    gatesTypecheck?: string[];
    gatesTest?: string[];
  } = {},
): Promise<AffectedReceiptBlock> {
  const baseMap = options.baseBlobs ?? blobs;
  const diff: DiffCollection = {
    base: BASE_SHA,
    head: HEAD_SHA,
    testedMergeSha: HEAD_SHA,
    evaluatedSha: HEAD_SHA,
    branch: "ticket/demo-20",
    baseBranchPush: false,
    staged: false,
    changedFiles,
    baseFiles: Object.keys(baseMap),
    candidateFiles: Object.keys(blobs),
    evaluatedFiles: Object.keys(blobs),
    snapshotHash: `sha256-${"a".repeat(64)}`,
    readContent: async (path: string) => blobs[path],
    readBlob: async (rev: string, path: string) => (rev === BASE_SHA ? baseMap[path] : blobs[path]),
  };
  return evaluateChangeModel({
    root: "/virtual/haskell",
    config: makeHaskellConfig(options),
    criticalCases: [],
    diff,
  });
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

const CORE_CABAL = [
  "cabal-version: 3.0",
  "name: core",
  "version: 0.1.0.0",
  "build-type: Simple",
  "",
  "library",
  "  hs-source-dirs: src",
  "  exposed-modules: Core",
  "  build-depends: base >= 4.18 && < 5",
  "",
  "test-suite core-test",
  "  type: exitcode-stdio-1.0",
  "  hs-source-dirs: test",
  "  main-is: Spec.hs",
  "  build-depends: base, core",
  "",
].join("\n");

const WEB_CABAL = [
  "cabal-version: 3.0",
  "name: web",
  "version: 0.1.0.0",
  "build-type: Simple",
  "",
  "library",
  "  hs-source-dirs: src",
  "  exposed-modules: Web",
  "  build-depends:",
  "    base >= 4.18 && < 5,",
  "    core >= 0.1 && < 0.2",
  "",
  "test-suite web-test",
  "  type: exitcode-stdio-1.0",
  "  hs-source-dirs: test",
  "  main-is: Spec.hs",
  "  build-depends: base, web",
  "",
].join("\n");

const WEB_NO_CORE_CABAL = [
  "cabal-version: 3.0",
  "name: web",
  "version: 0.1.0.0",
  "build-type: Simple",
  "",
  "library",
  "  hs-source-dirs: src",
  "  exposed-modules: Web",
  "  build-depends:",
  "    base >= 4.18 && < 5",
  "",
  "test-suite web-test",
  "  type: exitcode-stdio-1.0",
  "  hs-source-dirs: test",
  "  main-is: Spec.hs",
  "  build-depends: base, web",
  "",
].join("\n");

describe("Haskell provider — package selection, Cabal/Stack argv, and miss fixture (AC 1)", () => {
  test("cabal.project real-git CLI fixture: core <- web selects both for core change, only web for web change, merges deletes/renames, and forces full on cabal.project change", async () => {
    const { cwd, baseSha } = createHaskellRepo(
      {
        "cabal.project": "packages:\n  packages/*\n",
        "packages/core/core.cabal": CORE_CABAL,
        "packages/core/src/Core.hs": "module Core where\ncoreVal :: Int\ncoreVal = 1\n",
        "packages/core/src/Old.hs": "module Old where\noldPayload = 'core-delete-payload-1234567890'\n",
        "packages/core/src/MoveMe.hs": "module MoveMe where\nmovePayload = 'identical-rename-payload-1234567890'\n",
        "packages/web/web.cabal": WEB_CABAL,
        "packages/web/src/Web.hs": "module Web where\nwebVal :: Int\nwebVal = 1\n",
      },
      { gatesTypecheck: ["cabal", "build", "all", "--enable-tests", "--enable-benchmarks"] },
    );

    writeRepoFile(cwd, "packages/core/src/Core.hs", "module Core where\ncoreVal :: Int\ncoreVal = 2\n");
    gitIn(cwd, "add", "packages/core/src/Core.hs");
    gitIn(cwd, "commit", "-m", "modify core");

    const coreModel = await runAffectedJson(cwd, baseSha);
    expect(coreModel.mode).toBe("affected");
    expect(coreModel.forceFull).toBeNull();
    expect(coreModel.typecheckFallback).toBeNull();
    expect(coreModel.providers).toContainEqual({
      id: "haskell",
      version: `superman ${RELEASE_VERSION}`,
      precision: "package",
      confidence: "exact",
      status: "ok",
    });
    expect(coreModel.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:core", "haskell:web"]);

    const coreTarget = coreModel.targets.find((t: { id: string }) => t.id === "haskell:core");
    const webTarget = coreModel.targets.find((t: { id: string }) => t.id === "haskell:web");
    expect(coreTarget?.commands.test).toEqual(["cabal", "test", "core"]);
    expect(coreTarget?.commands.typecheck).toEqual(["cabal", "build", "core", "--enable-tests", "--enable-benchmarks"]);
    expect(coreTarget?.identities.test).toMatch(/^sha256-[a-f0-9]{64}$/u);
    expect(coreTarget?.identities.typecheck).toMatch(/^sha256-[a-f0-9]{64}$/u);
    expect(coreTarget?.identities.test).not.toBe(coreTarget?.identities.typecheck);

    expect(webTarget?.commands.test).toEqual(["cabal", "test", "web"]);
    expect(webTarget?.commands.typecheck).toEqual(["cabal", "build", "web", "--enable-tests", "--enable-benchmarks"]);
    expect(webTarget?.reasons.some((r: string) => r.includes("haskell:core → haskell:web"))).toBe(true);

    const afterCoreSha = gitIn(cwd, "rev-parse", "HEAD");
    writeRepoFile(cwd, "packages/web/src/Web.hs", "module Web where\nwebVal :: Int\nwebVal = 2\n");
    gitIn(cwd, "add", "packages/web/src/Web.hs");
    gitIn(cwd, "commit", "-m", "modify web");

    const webModel = await runAffectedJson(cwd, afterCoreSha);
    expect(webModel.mode).toBe("affected");
    expect(webModel.typecheckFallback).toBeNull();
    expect(webModel.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:web"]);
    expect(webModel.targets[0]?.commands.test).toEqual(["cabal", "test", "web"]);
    expect(webModel.targets[0]?.commands.typecheck).toEqual([
      "cabal",
      "build",
      "web",
      "--enable-tests",
      "--enable-benchmarks",
    ]);

    const beforeMoveSha = gitIn(cwd, "rev-parse", "HEAD");
    unlinkSync(join(cwd, "packages/core/src/Old.hs"));
    renameSync(join(cwd, "packages/core/src/MoveMe.hs"), join(cwd, "packages/web/src/Moved.hs"));
    gitIn(cwd, "add", "-A");
    gitIn(cwd, "commit", "-m", "delete and rename across haskell packages");

    const moveModel = await runAffectedJson(cwd, beforeMoveSha);
    expect(moveModel.mode).toBe("affected");
    expect(moveModel.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:core", "haskell:web"]);
    expect(
      moveModel.targets[0]?.reasons.some(
        (r: string) => r.includes("packages/core/src/Old.hs") && r.includes("deleted"),
      ),
    ).toBe(true);
    expect(
      moveModel.targets[1]?.reasons.some(
        (r: string) => r.includes("packages/web/src/Moved.hs") && r.includes("renamed-to"),
      ),
    ).toBe(true);

    const beforeProjSha = gitIn(cwd, "rev-parse", "HEAD");
    writeRepoFile(cwd, "cabal.project", "packages:\n  packages/*\n-- updated\n");
    gitIn(cwd, "add", "cabal.project");
    gitIn(cwd, "commit", "-m", "change cabal.project");

    const projModel = await runAffectedJson(cwd, beforeProjSha);
    expect(projModel.mode).toBe("full");
    expect(projModel.forceFull?.group).toBe("root-build");
    expect(projModel.forceFull?.file).toBe("cabal.project");
  });

  test("stack.yaml fixture with core <- web yields stack test and stack build argv", async () => {
    const { cwd, baseSha } = createHaskellRepo(
      {
        "stack.yaml": "resolver: lts-22.28\npackages:\n  - packages/core\n  - packages/web\n",
        "packages/core/core.cabal": CORE_CABAL,
        "packages/core/src/Core.hs": "module Core where\ncoreVal :: Int\ncoreVal = 1\n",
        "packages/web/web.cabal": WEB_CABAL,
        "packages/web/src/Web.hs": "module Web where\nwebVal :: Int\nwebVal = 1\n",
      },
      { gatesTypecheck: ["stack", "build", "--test", "--no-run-tests"] },
    );

    writeRepoFile(cwd, "packages/core/src/Core.hs", "module Core where\ncoreVal :: Int\ncoreVal = 3\n");
    gitIn(cwd, "add", "packages/core/src/Core.hs");
    gitIn(cwd, "commit", "-m", "modify core in stack");

    const model = await runAffectedJson(cwd, baseSha);
    expect(model.mode).toBe("affected");
    expect(model.typecheckFallback).toBeNull();
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:core", "haskell:web"]);
    expect(model.targets[0]?.commands.test).toEqual(["stack", "test", "core"]);
    expect(model.targets[0]?.commands.typecheck).toEqual(["stack", "build", "core", "--test", "--no-run-tests"]);
    expect(model.targets[1]?.commands.test).toEqual(["stack", "test", "web"]);
    expect(model.targets[1]?.commands.typecheck).toEqual(["stack", "build", "web", "--test", "--no-run-tests"]);
  });

  test("miss fixture: removing the build-depends edge from web.cabal changes selection for a core change", async () => {
    const withEdgeBlobs = {
      "cabal.project": "packages:\n  packages/core\n  packages/web\n",
      "packages/core/core.cabal": CORE_CABAL,
      "packages/core/src/Core.hs": "module Core where\ncoreVal = 2\n",
      "packages/web/web.cabal": WEB_CABAL,
      "packages/web/src/Web.hs": "module Web where\nwebVal = 1\n",
    };
    const withoutEdgeBlobs = {
      ...withEdgeBlobs,
      "packages/web/web.cabal": WEB_NO_CORE_CABAL,
    };

    const modelWithEdge = await evaluateInMemoryHaskell(
      withEdgeBlobs,
      [{ path: "packages/core/src/Core.hs", status: "M" }],
      { gatesTypecheck: ["cabal", "build", "all"] },
    );
    const modelWithoutEdge = await evaluateInMemoryHaskell(
      withoutEdgeBlobs,
      [{ path: "packages/core/src/Core.hs", status: "M" }],
      { gatesTypecheck: ["cabal", "build", "all"] },
    );

    expect(modelWithEdge.mode).toBe("affected");
    expect(modelWithoutEdge.mode).toBe("affected");
    expect(modelWithEdge.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:core", "haskell:web"]);
    expect(modelWithoutEdge.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:core"]);
  });
});

describe("Haskell provider — multiline build-depends, version bounds, sublibs, common stanzas, and conditionals (AC 2)", () => {
  test("parses multiline build-depends with comments, bounds, sublibraries, common imports, and if/else branches across components", async () => {
    const complexWebCabal = [
      "cabal-version: 3.4",
      "name: web",
      "version: 0.1.0.0",
      "build-type: Simple",
      "",
      "common shared-deps",
      "  -- comment inside common",
      "  build-depends:",
      "    base >= 4.18 && < 5,",
      "    -- sublibrary dependency",
      "    core:{sub-a, sub-b} ^>= 0.1.0",
      "",
      "library",
      "  import: shared-deps",
      "  hs-source-dirs: src",
      "  if flag(fast)",
      "    build-depends:",
      "      fast-lib ( >= 1.0 && < 2.0 )",
      "  else",
      "    build-depends:",
      "      , fallback-lib == 0.*",
      "",
      "executable web-cli",
      "  hs-source-dirs: app",
      "  main-is: Main.hs",
      "  build-depends: base, cli-helper:internal >= 0.2",
      "",
      "test-suite web-spec",
      "  type: exitcode-stdio-1.0",
      "  hs-source-dirs: test",
      "  main-is: Spec.hs",
      "  build-depends: base, test-kit >= 0.1 && < 1.0 || >= 2.0",
      "",
    ].join("\n");

    const mkPkg = (name: string) =>
      `cabal-version: 3.0\nname: ${name}\nversion: 0.1.0.0\nbuild-type: Simple\nlibrary\n  hs-source-dirs: src\n  build-depends: base\n`;

    const blobs: Record<string, string> = {
      "cabal.project": "packages:\n  ./packages/*/*.cabal\n",
      "packages/core/core.cabal": mkPkg("core"),
      "packages/core/src/Core.hs": "module Core where\n",
      "packages/fast-lib/fast-lib.cabal": mkPkg("fast-lib"),
      "packages/fast-lib/src/Fast.hs": "module Fast where\n",
      "packages/fallback-lib/fallback-lib.cabal": mkPkg("fallback-lib"),
      "packages/fallback-lib/src/Fallback.hs": "module Fallback where\n",
      "packages/cli-helper/cli-helper.cabal": mkPkg("cli-helper"),
      "packages/cli-helper/src/Cli.hs": "module Cli where\n",
      "packages/test-kit/test-kit.cabal": mkPkg("test-kit"),
      "packages/test-kit/src/Kit.hs": "module Kit where\n",
      "packages/web/web.cabal": complexWebCabal,
      "packages/web/src/Web.hs": "module Web where\n",
    };

    for (const [pkg, file] of [
      ["core", "packages/core/src/Core.hs"],
      ["fast-lib", "packages/fast-lib/src/Fast.hs"],
      ["fallback-lib", "packages/fallback-lib/src/Fallback.hs"],
      ["cli-helper", "packages/cli-helper/src/Cli.hs"],
      ["test-kit", "packages/test-kit/src/Kit.hs"],
    ] as const) {
      const model = await evaluateInMemoryHaskell(blobs, [{ path: file, status: "M" }], {
        gatesTypecheck: ["cabal", "build", "all"],
      });
      expect(model.mode).toBe("affected");
      expect(model.targets.map((t: { id: string }) => t.id)).toEqual([`haskell:${pkg}`, "haskell:web"].sort());
    }
  });
});

describe("Haskell provider — force-full triggers (AC 3)", () => {
  test("cabal.project, cabal.project.local, cabal.project-ci, cabal.project.freeze, custom.freeze, stack.yaml, stack.yaml.lock, and hie.yaml all force full", async () => {
    const cabalBlobs: Record<string, string> = {
      "cabal.project": "packages:\n  packages/*\n",
      "packages/core/core.cabal": CORE_CABAL,
      "packages/core/src/Core.hs": "module Core where\n",
    };

    const cabalCases: readonly [string, string, string][] = [
      ["cabal.project", "packages:\n  packages/*\n-- updated\n", "root-build"],
      ["cabal.project.local", "-- local overrides\n", "root-build"],
      ["cabal.project-ci", "-- ci profile project\n", "root-build"],
      ["cabal.project.freeze", "-- frozen plan\n", "lock-toolchain"],
      ["ghc-9.8.freeze", "-- custom freeze\n", "lock-toolchain"],
      ["hie.yaml", "cradle:\n  cabal:\n", "root-build"],
    ];

    for (const [file, content, expectedGroup] of cabalCases) {
      const model = await evaluateInMemoryHaskell({ ...cabalBlobs, [file]: content }, [{ path: file, status: "M" }], {
        baseBlobs: cabalBlobs,
        gatesTypecheck: ["cabal", "build", "all"],
      });
      expect(model.mode).toBe("full");
      expect(model.forceFull?.group).toBe(expectedGroup);
      expect(model.forceFull?.file).toBe(file);
    }

    const stackBlobs: Record<string, string> = {
      "stack.yaml": "resolver: lts-22.28\npackages:\n  - packages/core\n",
      "packages/core/core.cabal": CORE_CABAL,
      "packages/core/src/Core.hs": "module Core where\n",
    };

    const stackCases: readonly [string, string, string][] = [
      ["stack.yaml", "resolver: lts-22.28\npackages:\n  - packages/core\n# updated\n", "root-build"],
      ["stack.yaml.lock", "# updated lock\n", "lock-toolchain"],
    ];

    for (const [file, content, expectedGroup] of stackCases) {
      const model = await evaluateInMemoryHaskell({ ...stackBlobs, [file]: content }, [{ path: file, status: "M" }], {
        baseBlobs: stackBlobs,
        gatesTypecheck: ["stack", "build"],
      });
      expect(model.mode).toBe("full");
      expect(model.forceFull?.group).toBe(expectedGroup);
      expect(model.forceFull?.file).toBe(file);
    }
  });
});

describe("Haskell provider — verified typechecks vs unresolved build-condition fallback (AC 4)", () => {
  test("build-type: Custom fails closed, while TemplateHaskell/CPP and unverified gates.typecheck argv fall back cleanly to full-check with narrowed test targets", async () => {
    const customCore = CORE_CABAL.replace("build-type: Simple", "build-type: Custom");
    const customModel = await evaluateInMemoryHaskell(
      {
        "cabal.project": "packages:\n  packages/*\n",
        "packages/core/core.cabal": customCore,
        "packages/core/Setup.hs": "import Distribution.Simple\nmain = defaultMainWithHooks simpleUserHooks\n",
        "packages/core/src/Core.hs": "module Core where\nx = 1\n",
        "packages/web/web.cabal": WEB_CABAL,
        "packages/web/src/Web.hs": "module Web where\n",
      },
      [{ path: "packages/core/src/Core.hs", status: "M" }],
      { gatesTypecheck: ["cabal", "build", "all", "--enable-tests", "--enable-benchmarks"] },
    );
    expect(customModel.mode).toBe("full");
    expect(customModel.forceFull?.group).toBe("provider-error");
    expect(customModel.forceFull?.reason).toContain("Custom");

    const thModel = await evaluateInMemoryHaskell(
      {
        "cabal.project": "packages:\n  packages/*\n",
        "packages/core/core.cabal": CORE_CABAL,
        "packages/core/src/Core.hs": "{-# LANGUAGE TemplateHaskell #-}\nmodule Core where\nx = 1\n",
        "packages/web/web.cabal": WEB_CABAL,
        "packages/web/src/Web.hs": "module Web where\n",
      },
      [{ path: "packages/core/src/Core.hs", status: "M" }],
      { gatesTypecheck: ["cabal", "build", "all", "--enable-tests", "--enable-benchmarks"] },
    );
    expect(thModel.mode).toBe("affected");
    expect(thModel.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:core", "haskell:web"]);
    expect(thModel.targets[0]?.commands.test).toEqual(["cabal", "test", "core"]);
    expect(thModel.targets[0]?.commands.typecheck).toBeUndefined();
    expect(thModel.typecheckFallback).not.toBeNull();
    expect(thModel.typecheckFallback?.command).toEqual([
      "cabal",
      "build",
      "all",
      "--enable-tests",
      "--enable-benchmarks",
    ]);
    expect(thModel.typecheckFallback?.reason).toContain("TemplateHaskell");

    const unverifiedModel = await evaluateInMemoryHaskell(
      {
        "cabal.project": "packages:\n  packages/*\n",
        "packages/core/core.cabal": CORE_CABAL,
        "packages/core/src/Core.hs": "module Core where\n",
        "packages/web/web.cabal": WEB_CABAL,
        "packages/web/src/Web.hs": "module Web where\nx = 2\n",
      },
      [{ path: "packages/web/src/Web.hs", status: "M" }],
      { gatesTypecheck: ["cabal", "build", "all", "--ghc-options=-Werror"] },
    );
    expect(unverifiedModel.mode).toBe("affected");
    expect(unverifiedModel.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:web"]);
    expect(unverifiedModel.targets[0]?.commands.test).toEqual(["cabal", "test", "web"]);
    expect(unverifiedModel.targets[0]?.commands.typecheck).toBeUndefined();
    expect(unverifiedModel.typecheckFallback?.command).toEqual(["cabal", "build", "all", "--ghc-options=-Werror"]);
  });
});

describe("Haskell provider — conservative scope, fail-closed completeness, and fresh critical acceptance (AC 5)", () => {
  test("generated-input build-tool-depends and in-package data files conservatively select reverse dependents; critical acceptance stays fresh", async () => {
    const codegenCabal =
      "cabal-version: 3.0\nname: codegen\nversion: 0.1.0.0\nbuild-type: Simple\nexecutable gen\n  hs-source-dirs: app\n  main-is: Main.hs\n  build-depends: base\n";
    const appCabal = [
      "cabal-version: 3.0",
      "name: app",
      "version: 0.1.0.0",
      "build-type: Simple",
      "library",
      "  hs-source-dirs: src",
      "  build-depends: base",
      "  build-tool-depends: codegen:gen >= 0.1",
      "test-suite app-test",
      "  type: exitcode-stdio-1.0",
      "  hs-source-dirs: test",
      "  main-is: Spec.hs",
      "  build-depends: base, app",
      "",
    ].join("\n");

    const model = await evaluateInMemoryHaskell(
      {
        "cabal.project": "packages:\n  packages/*\n",
        "packages/codegen/codegen.cabal": codegenCabal,
        "packages/codegen/app/Main.hs": "module Main where\nmain = pure ()\n",
        "packages/codegen/templates/schema.txt": "v2\n",
        "packages/app/app.cabal": appCabal,
        "packages/app/src/App.hs": "module App where\n",
      },
      [{ path: "packages/codegen/templates/schema.txt", status: "M" }],
      { gatesTypecheck: ["cabal", "build", "all"] },
    );
    expect(model.mode).toBe("affected");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:app", "haskell:codegen"]);
    expect(model.targets[0]?.commands.test).toEqual(["cabal", "test", "app"]);
    expect(model.targets[1]?.commands.test).toBeUndefined();
    expect(model.targets[1]?.commands.typecheck).toEqual([
      "cabal",
      "build",
      "codegen",
      "--enable-tests",
      "--enable-benchmarks",
    ]);
    expect(model.criticalAcceptance.outsideOrdinarySelection).toBe(true);
    expect(model.criticalAcceptance.cacheReuseAllowed).toBe(false);
    expect(model.criticalAcceptance.policyProtected).toBe(true);
    expect(model.execution.freshOnlyGates).toContain("critical-acceptance");
  });

  test("unclaimed files outside packages and escaping hs-source-dirs force full rather than guessing", async () => {
    const unclaimedModel = await evaluateInMemoryHaskell(
      {
        "cabal.project": "packages:\n  packages/*\n",
        "packages/core/core.cabal": CORE_CABAL,
        "packages/core/src/Core.hs": "module Core where\n",
        "scripts/gen.txt": "v2\n",
      },
      [{ path: "scripts/gen.txt", status: "M" }],
    );
    expect(unclaimedModel.mode).toBe("full");
    expect(unclaimedModel.forceFull?.group).toBe("unclaimed");

    const escapingCabal = CORE_CABAL.replace("hs-source-dirs: src", "hs-source-dirs: src ../shared");
    const escapingModel = await evaluateInMemoryHaskell(
      {
        "cabal.project": "packages:\n  packages/*\n",
        "packages/core/core.cabal": escapingCabal,
        "packages/core/src/Core.hs": "module Core where\nx = 1\n",
        "packages/shared/Shared.hs": "module Shared where\n",
      },
      [{ path: "packages/core/src/Core.hs", status: "M" }],
    );
    expect(escapingModel.mode).toBe("full");
    expect(escapingModel.forceFull?.group).toBe("provider-error");
  });

  test("single root *.cabal and --staged mode select affected Haskell targets end-to-end", async () => {
    const { cwd } = createHaskellRepo(
      {
        "solo.cabal": CORE_CABAL.replace("name: core", "name: solo").replace("core-test", "solo-test"),
        "src/Solo.hs": "module Solo where\nsoloVal = 1\n",
      },
      { gatesTypecheck: ["cabal", "build", "all", "--enable-tests", "--enable-benchmarks"] },
    );
    writeRepoFile(cwd, "src/Solo.hs", "module Solo where\nsoloVal = 2\n");
    gitIn(cwd, "add", "src/Solo.hs");

    const res = await run(["affected", "--staged", "--json"], {
      cwd,
      host: nodeHost(),
      env: cleanAffectedEnv(),
    });
    expect(res.code, res.stderr).toBe(0);
    const model = JSON.parse(res.stdout) as AffectedReceiptBlock;
    expect(model.mode).toBe("affected");
    expect(model.head).toBe("STAGED");
    expect(model.typecheckFallback).toBeNull();
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:solo"]);
    expect(model.targets[0]?.commands.test).toEqual(["cabal", "test", "solo"]);
    expect(model.targets[0]?.commands.typecheck).toEqual([
      "cabal",
      "build",
      "solo",
      "--enable-tests",
      "--enable-benchmarks",
    ]);
  });
});
