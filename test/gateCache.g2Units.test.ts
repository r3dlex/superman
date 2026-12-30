import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AffectedReceiptBlock } from "../src/affected/types.ts";
import type { ExecHost } from "../src/exec.ts";
import { type DirectGateContext, runG2TypecheckAndTests } from "../src/gates/directGates.ts";
import { buildG2UnitsFromScopes, expandProjectTypecheckFiles, isTypecheckInputFile } from "../src/gates/g2Units.ts";
import { type G2Scopes, planGateScopes } from "../src/gates/gateScopes.ts";
import { executeStageG6 } from "../src/gates/stageMutation.ts";
import type { ReceiptResultInput } from "../src/receipt.ts";
import { responderHost } from "./support/execHost.ts";
import { healthyLedger, sha } from "./support/gateCacheFixtures.ts";

vi.setConfig({ testTimeout: 1_320_000, hookTimeout: 1_320_000 });

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeAffectedModel(overrides: Partial<AffectedReceiptBlock> = {}): AffectedReceiptBlock {
  return {
    mode: "affected",
    base: "1".repeat(40),
    head: "2".repeat(40),
    evaluatedSha: "2".repeat(40),
    snapshotHash: sha("a"),
    modelHash: sha("b"),
    changedFiles: [{ path: "src/a.ts", status: "M" }],
    providers: [{ id: "projects", version: "1", precision: "project", confidence: "exact" }],
    targets: [
      {
        id: "projects:core",
        provider: "projects",
        kind: "ordinary",
        files: ["src/a.ts"],
        reasons: ["changed"],
        commands: {
          typecheck: ["pnpm", "exec", "tsrs", "-p", "tsconfig.core.json", "--noEmit"],
          test: ["pnpm", "exec", "vitest", "run", "test/a.test.ts"],
        },
        runtimeAssets: ["schema/a.json"],
        nonImportInputs: ["docs/fixture.txt"],
        identities: {},
      },
    ],
    forceFull: null,
    typecheckFallback: null,
    safetyLedger: healthyLedger(),
    execution: {
      selectionMode: "affected",
      cacheReuseAllowed: true,
      uncachedFullRequired: false,
      completeScopeGates: ["G5"],
      freshOnlyGates: ["G6"],
    },
    runtimeIdentity: {
      engine: "deno",
      version: "2.9.9",
      channel: "stable",
      form: "source",
      inputHashes: {},
    },
    criticalAcceptance: {
      outsideOrdinarySelection: true,
      cacheReuseAllowed: false,
      policyProtected: true,
      cases: [],
    },
    ...overrides,
  };
}

function planScopesFor(model: AffectedReceiptBlock): G2Scopes {
  return planGateScopes(model, {
    fullTestArgv: ["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts"],
    fullTypecheckArgvs: [["pnpm", "exec", "tsrs", "--noEmit"]],
    criticalCases: [],
    duplicationCorpus: "src/**/*.ts",
  }).G2;
}

type CachedG2UnitCallback = (
  unit: {
    gate: "G2-typecheck" | "G2-test";
    target: string;
    argv: string[];
    files: string[];
    testFiles?: string[];
    runtimeAssets?: string[];
    nonImportInputs?: string[];
    extraTools?: string[];
    corpusScope: "target-scope" | "full-corpus";
    bypassCacheReason?: string;
    inputsIncompleteReason?: string;
  },
  executeFresh: () => Promise<ReceiptResultInput>,
) => Promise<ReceiptResultInput>;

function makeDirectCtx(overrides: Record<string, unknown> = {}): DirectGateContext {
  const dir = makeTempDir("superman-g2-direct-");
  const { host } = responderHost([[() => true, { status: 0, stdout: "", stderr: "" }]], dir);
  return {
    root: dir,
    scanRoot: dir,
    baseSha: "a".repeat(40),
    stage: "ci",
    leg: "linux-x64",
    host,
    env: {},
    now: () => new Date("2026-12-15T00:00:00Z"),
    tools: { tsrs: "7.1.0-rc.4", deno: "2.9.9", vitest: "5.1.2" },
    g11Delegations: [],
    gateDeclarations: [],
    sourceFiles: ["src/a.ts"],
    testFiles: ["test/a.test.ts"],
    denoCheckSources: [],
    ...overrides,
  } as unknown as DirectGateContext;
}

function overflowingZeroExitHost(cwd: string): ExecHost {
  const payload = new Uint8Array(16 * 1024 * 1024 + 1);
  payload.fill(65);
  class Command {
    spawn() {
      return {
        pid: 1,
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(payload);
            controller.close();
          },
        }),
        stderr: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
        status: Promise.resolve({ code: 0, signal: null }),
        kill() {},
      };
    }
  }
  return { Command: Command as unknown as ExecHost["Command"], kill() {}, cwd: () => cwd };
}

function makePassingVitestJson(): string {
  return JSON.stringify({
    numTotalTests: 1,
    numPassedTests: 1,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    success: true,
  });
}

describe("isTypecheckInputFile", () => {
  it("recognizes TypeScript, JavaScript, declaration, JSON module, and tsconfig paths case-insensitively", () => {
    for (const file of [
      "src/a.ts",
      "src/a.tsx",
      "src/a.mts",
      "src/a.cts",
      "src/a.js",
      "src/a.jsx",
      "src/a.mjs",
      "src/a.cjs",
      "types/global.d.ts",
      "types/mod.d.mts",
      "types/cjs.d.cts",
      "src/data/config.json",
      "tsconfig.json",
      "packages/app/tsconfig.build.json",
      "SRC/UPPER.TS",
    ]) {
      expect(isTypecheckInputFile(file), file).toBe(true);
    }
    for (const ignored of ["README.md", "docs/guide.txt", "scripts/build.sh"]) {
      expect(isTypecheckInputFile(ignored), ignored).toBe(false);
    }
  });
});

describe("expandProjectTypecheckFiles", () => {
  it("expands transitive project references, cycles, non-JSON inputs, JSON modules, tsconfig, and declarations while ignoring unknown targets", () => {
    const projects = [
      {
        id: "app",
        root: "packages/app",
        command: ["pnpm", "exec", "tsrs", "-p", "tsconfig.app.json", "--noEmit"],
        match: ["packages/app/**/*.ts"],
        inputs: ["packages/app/extra.txt"],
        references: ["lib", "missing-ref"],
      },
      {
        id: "lib",
        root: "packages/lib",
        command: ["pnpm", "exec", "tsrs", "-p", "tsconfig.lib.json", "--noEmit"],
        match: ["packages/lib/**/*.ts"],
        references: ["core", "app"],
      },
      {
        id: "core",
        root: "packages/core",
        command: ["pnpm", "exec", "tsrs", "-p", "tsconfig.core.json", "--noEmit"],
        match: ["packages/core/**/*.ts"],
      },
    ];
    const candidates = [
      "packages/core/z.ts",
      "packages/lib/b.ts",
      "packages/app/a.ts",
      "packages/app/extra.txt",
      "packages/app/data.json",
      "packages/other/unused.ts",
      "tsconfig.base.json",
      "types/env.d.ts",
      "types/esm.d.mts",
      "types/cjs.d.cts",
    ];
    expect(expandProjectTypecheckFiles("pkg:app", projects, candidates)).toEqual([]);
    expect(expandProjectTypecheckFiles("123456789app", projects, candidates)).toEqual([]);
    expect(expandProjectTypecheckFiles("projects:unknown", projects, candidates)).toEqual([]);
    expect(
      expandProjectTypecheckFiles("projects:core", projects, ["packages/core/z.ts", "PACKAGES/CORE/UPPER.TS"]),
    ).toEqual(["PACKAGES/CORE/UPPER.TS", "packages/core/z.ts"]);
    expect(expandProjectTypecheckFiles("projects:app", projects, candidates)).toEqual([
      "packages/app/a.ts",
      "packages/app/data.json",
      "packages/app/extra.txt",
      "packages/core/z.ts",
      "packages/lib/b.ts",
      "tsconfig.base.json",
      "types/cjs.d.cts",
      "types/env.d.ts",
      "types/esm.d.mts",
    ]);
    expect(expandProjectTypecheckFiles("projects:core", projects, candidates)).toEqual([
      "packages/app/data.json",
      "packages/core/z.ts",
      "tsconfig.base.json",
      "types/cjs.d.cts",
      "types/env.d.ts",
      "types/esm.d.mts",
    ]);
  });
});

describe("buildG2UnitsFromScopes", () => {
  it("builds full-corpus typecheck and test units with all sorted candidate files and runtime assets when affected is absent", () => {
    const plan = buildG2UnitsFromScopes({
      candidateFiles: [
        "src/z.ts",
        "./src/a.ts",
        "crates/app/src/lib.rs",
        "schema/b.json",
        "pkg/schema/a.json",
        "SCHEMA/UPPER.JSON",
        "skills/c.md",
        "README.md",
      ],
      fullTypecheckArgvs: [["pnpm", "exec", "tsrs", "--noEmit"]],
      fullTestArgv: ["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts"],
    });
    const expectedAllFiles = [
      "README.md",
      "SCHEMA/UPPER.JSON",
      "crates/app/src/lib.rs",
      "pkg/schema/a.json",
      "schema/b.json",
      "skills/c.md",
      "src/a.ts",
      "src/z.ts",
    ];
    expect(plan.typecheckMode).toBe("full");
    expect(plan.testMode).toBe("full");
    expect(plan.bypassCacheReason).toBeUndefined();
    expect(plan.typecheckArgvs).toEqual([["pnpm", "exec", "tsrs", "--noEmit"]]);
    expect(plan.typecheckUnits).toEqual([
      {
        target: "repo:typecheck",
        argv: ["pnpm", "exec", "tsrs", "--noEmit"],
        files: expectedAllFiles,
        runtimeAssets: [],
        nonImportInputs: [],
      },
    ]);
    expect(plan.testArgvs).toEqual([["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts"]]);
    expect(plan.testUnits).toEqual([
      {
        target: "repo:test",
        argv: ["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts"],
        files: expectedAllFiles,
        runtimeAssets: ["SCHEMA/UPPER.JSON", "pkg/schema/a.json", "schema/b.json", "skills/c.md"],
        nonImportInputs: [],
      },
    ]);
  });

  it("deduplicates affected target units sharing an argv and expands configured project references", () => {
    const model = makeAffectedModel({
      targets: [
        {
          id: "projects:core",
          provider: "projects",
          kind: "ordinary",
          files: ["src/z.ts", "src/a.ts"],
          reasons: ["changed"],
          commands: {
            typecheck: ["pnpm", "exec", "tsrs", "-p", "tsconfig.core.json", "--noEmit"],
            test: ["pnpm", "exec", "vitest", "run", "test/shared.test.ts"],
          },
          runtimeAssets: ["schema/z.json"],
          nonImportInputs: ["fixtures/b.txt"],
          identities: {},
        },
        {
          id: "projects:extra",
          provider: "projects",
          kind: "ordinary",
          files: ["src/b.ts"],
          reasons: ["changed"],
          commands: {
            typecheck: ["pnpm", "exec", "tsrs", "-p", "tsconfig.core.json", "--noEmit"],
            test: ["pnpm", "exec", "vitest", "run", "test/shared.test.ts"],
          },
          runtimeAssets: ["schema/a.json"],
          nonImportInputs: ["fixtures/a.txt"],
          identities: {},
        },
        {
          id: "projects:no-cmd",
          provider: "projects",
          kind: "ordinary",
          files: ["src/c.ts"],
          reasons: ["changed"],
          commands: {},
          identities: {},
        },
      ],
    });
    const scopes = planScopesFor(model);
    const affectedScopes: G2Scopes = {
      ...scopes,
      typecheck: {
        mode: "affected",
        cache: "eligible",
        reason: "affected projects",
        targets: ["projects:core", "projects:extra"],
        argvs: [["pnpm", "exec", "tsrs", "-p", "tsconfig.core.json", "--noEmit"]],
      },
      tests: {
        mode: "affected",
        cache: "eligible",
        reason: "affected tests",
        targets: ["projects:core", "projects:extra"],
        argvs: [["pnpm", "exec", "vitest", "run", "test/shared.test.ts"]],
      },
    };
    const plan = buildG2UnitsFromScopes({
      affected: { model, scopes: affectedScopes },
      candidateFiles: ["src/a.ts", "src/shared.ts", "tsconfig.json"],
      fullTypecheckArgvs: [["pnpm", "exec", "tsrs", "--noEmit"]],
      fullTestArgv: ["pnpm", "exec", "vitest", "run"],
      projects: [
        {
          id: "core",
          root: "src",
          command: ["pnpm", "exec", "tsrs", "-p", "tsconfig.core.json", "--noEmit"],
          match: ["src/a.ts"],
          references: ["shared"],
        },
        {
          id: "shared",
          root: "src",
          command: ["pnpm", "exec", "tsrs", "-p", "tsconfig.shared.json", "--noEmit"],
          match: ["src/shared.ts"],
        },
      ],
    });
    expect(plan.typecheckMode).toBe("affected");
    expect(plan.testMode).toBe("affected");
    expect(plan.typecheckUnits).toEqual([
      {
        target: "projects:core",
        argv: ["pnpm", "exec", "tsrs", "-p", "tsconfig.core.json", "--noEmit"],
        files: ["src/a.ts", "src/b.ts", "src/shared.ts", "src/z.ts", "tsconfig.json"],
        runtimeAssets: ["schema/a.json", "schema/z.json"],
        nonImportInputs: ["fixtures/a.txt", "fixtures/b.txt"],
      },
    ]);
    expect(plan.testUnits).toEqual([
      {
        target: "projects:core",
        argv: ["pnpm", "exec", "vitest", "run", "test/shared.test.ts"],
        files: ["src/a.ts", "src/b.ts", "src/z.ts"],
        runtimeAssets: ["schema/a.json", "schema/z.json"],
        nonImportInputs: ["fixtures/a.txt", "fixtures/b.txt"],
      },
    ]);
  });

  it("forces full uncached units and appends Vitest --no-cache when uncachedFullReason is set", () => {
    const model = makeAffectedModel();
    const scopes = planScopesFor(model);
    const forced = buildG2UnitsFromScopes({
      affected: { model, scopes },
      candidateFiles: ["src/a.ts"],
      fullTypecheckArgvs: [["pnpm", "exec", "tsrs", "--noEmit"]],
      fullTestArgv: ["pnpm", "exec", "vitest", "run"],
      uncachedFullReason: "identity incomplete",
    });
    expect(forced.typecheckMode).toBe("full");
    expect(forced.testMode).toBe("full");
    expect(forced.testArgvs).toEqual([["pnpm", "exec", "vitest", "run", "--no-cache"]]);
    expect(forced.bypassCacheReason).toBe("identity incomplete");
  });

  it("appends Vitest --no-cache without duplication under coverage policy and leaves non-Vitest commands unchanged", () => {
    const alreadyNoCache = buildG2UnitsFromScopes({
      candidateFiles: ["src/a.ts"],
      fullTypecheckArgvs: [["pnpm", "exec", "tsrs", "--noEmit"]],
      fullTestArgv: ["pnpm", "exec", "vitest", "run", "--no-cache"],
      hasCoveragePolicy: true,
    });
    expect(alreadyNoCache.testArgvs).toEqual([["pnpm", "exec", "vitest", "run", "--no-cache"]]);
    expect(alreadyNoCache.bypassCacheReason).toBe(
      "coverage policy requires uncached full G2 execution without verified incremental coverage",
    );

    const nonVitest = buildG2UnitsFromScopes({
      candidateFiles: ["src/a.ts"],
      fullTypecheckArgvs: [["pnpm", "exec", "tsrs", "--noEmit"]],
      fullTestArgv: ["node", "--test"],
      hasCoveragePolicy: true,
    });
    expect(nonVitest.testArgvs).toEqual([["node", "--test"]]);
  });

  it("propagates execution reason or default bypassCacheReason when test scope disallows cache reuse", () => {
    const model = makeAffectedModel();
    const scopes = planScopesFor(model);

    const neverWithReason = buildG2UnitsFromScopes({
      affected: {
        model: makeAffectedModel({
          execution: {
            selectionMode: "full",
            cacheReuseAllowed: false,
            uncachedFullRequired: true,
            completeScopeGates: ["G5"],
            freshOnlyGates: ["G6"],
            reason: "ledger off",
          },
        }),
        scopes: { ...scopes, tests: { ...scopes.tests, cache: "never" } },
      },
      candidateFiles: ["src/a.ts"],
      fullTypecheckArgvs: [["pnpm", "exec", "tsrs", "--noEmit"]],
      fullTestArgv: ["pnpm", "exec", "vitest", "run"],
    });
    expect(neverWithReason.bypassCacheReason).toBe("ledger off");

    const neverDefault = buildG2UnitsFromScopes({
      affected: {
        model,
        scopes: { ...scopes, tests: { ...scopes.tests, cache: "never" } },
      },
      candidateFiles: ["src/a.ts"],
      fullTypecheckArgvs: [["pnpm", "exec", "tsrs", "--noEmit"]],
      fullTestArgv: ["pnpm", "exec", "vitest", "run"],
    });
    expect(neverDefault.bypassCacheReason).toBe("G2 scope disallows cache reuse");
  });

  it("uses affected fallback typecheck command and honors full test scope mode", () => {
    const model = makeAffectedModel();
    const scopes = planScopesFor(model);
    const fallbackTc = buildG2UnitsFromScopes({
      affected: {
        model: makeAffectedModel({
          typecheckFallback: {
            command: ["pnpm", "exec", "tsrs", "-p", "tsconfig.all.json", "--noEmit"],
            reason: "root tsconfig",
          },
        }),
        scopes: {
          ...scopes,
          typecheck: {
            mode: "full",
            cache: "eligible",
            reason: "root tsconfig",
            argvs: [["pnpm", "exec", "tsrs", "-p", "tsconfig.all.json", "--noEmit"]],
          },
        },
      },
      candidateFiles: ["src/a.ts"],
      fullTypecheckArgvs: [["pnpm", "exec", "tsrs", "--noEmit"]],
      fullTestArgv: ["pnpm", "exec", "vitest", "run"],
    });
    expect(fallbackTc.typecheckMode).toBe("full");
    expect(fallbackTc.typecheckArgvs).toEqual([["pnpm", "exec", "tsrs", "-p", "tsconfig.all.json", "--noEmit"]]);

    const fullTestScope = buildG2UnitsFromScopes({
      affected: {
        model,
        scopes: {
          ...scopes,
          tests: { mode: "full", cache: "eligible", reason: "untested change", argvs: [["vitest"]] },
        },
      },
      candidateFiles: ["src/a.ts"],
      fullTypecheckArgvs: [["pnpm", "exec", "tsrs", "--noEmit"]],
      fullTestArgv: ["pnpm", "exec", "vitest", "run"],
    });
    expect(fullTestScope.testMode).toBe("full");
  });

  it("sorts affected target unit files deterministically", () => {
    const singleUnsortedModel = makeAffectedModel({
      targets: [
        {
          id: "projects:solo",
          provider: "projects",
          kind: "ordinary",
          files: ["src/z.ts", "src/a.ts"],
          reasons: ["changed"],
          commands: {
            typecheck: ["pnpm", "exec", "tsrs", "-p", "tsconfig.solo.json", "--noEmit"],
            test: ["pnpm", "exec", "vitest", "run", "test/solo.test.ts"],
          },
          identities: {},
        },
      ],
    });
    const soloScopes = planScopesFor(singleUnsortedModel);
    const soloPlan = buildG2UnitsFromScopes({
      affected: {
        model: singleUnsortedModel,
        scopes: {
          ...soloScopes,
          typecheck: {
            mode: "affected",
            cache: "eligible",
            reason: "solo",
            targets: ["projects:solo"],
            argvs: [["pnpm", "exec", "tsrs", "-p", "tsconfig.solo.json", "--noEmit"]],
          },
          tests: {
            mode: "affected",
            cache: "eligible",
            reason: "solo",
            targets: ["projects:solo"],
            argvs: [["pnpm", "exec", "vitest", "run", "test/solo.test.ts"]],
          },
        },
      },
      candidateFiles: ["src/z.ts", "src/a.ts", "README.md"],
      fullTypecheckArgvs: [["pnpm", "exec", "tsrs", "--noEmit"]],
      fullTestArgv: ["pnpm", "exec", "vitest", "run"],
    });
    expect(soloPlan.typecheckUnits[0]?.files).toEqual(["README.md", "src/a.ts", "src/z.ts"]);
    expect(soloPlan.testUnits[0]?.files).toEqual(["src/a.ts", "src/z.ts"]);
  });

  it("binds full candidate closure for affected rust and elixir test units while keeping project-scoped test units narrow", () => {
    const polyglotModel = makeAffectedModel({
      targets: [
        {
          id: "rust:app",
          provider: "rust",
          kind: "ordinary",
          files: ["crates/app/src/lib.rs"],
          reasons: ["changed"],
          commands: { test: ["cargo", "test", "-p", "app"] },
          identities: {},
        },
        {
          id: "elixir:web",
          provider: "elixir",
          kind: "ordinary",
          files: ["apps/web/lib/web.ex"],
          reasons: ["changed"],
          commands: { test: ["mix", "test", "apps/web/test"] },
          identities: {},
        },
        {
          id: "projects:widget",
          provider: "projects",
          kind: "ordinary",
          files: ["apps/widget/src/index.ts"],
          reasons: ["changed"],
          commands: { test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"] },
          identities: {},
        },
      ],
    });
    const plan = buildG2UnitsFromScopes({
      affected: { model: polyglotModel, scopes: planScopesFor(polyglotModel) },
      candidateFiles: [
        "crates/app/src/lib.rs",
        "crates/core/src/lib.rs",
        "apps/web/lib/web.ex",
        "apps/core/lib/core.ex",
        "apps/widget/src/index.ts",
      ],
      fullTypecheckArgvs: [["pnpm", "exec", "tsrs", "--noEmit"]],
      fullTestArgv: ["pnpm", "exec", "vitest", "run"],
    });
    const expectedAllSorted = [
      "apps/core/lib/core.ex",
      "apps/web/lib/web.ex",
      "apps/widget/src/index.ts",
      "crates/app/src/lib.rs",
      "crates/core/src/lib.rs",
    ];
    expect(plan.testUnits.find((u: { target: string }) => u.target === "rust:app")?.files).toEqual(expectedAllSorted);
    expect(plan.testUnits.find((u: { target: string }) => u.target === "elixir:web")?.files).toEqual(expectedAllSorted);
    expect(plan.testUnits.find((u: { target: string }) => u.target === "projects:widget")?.files).toEqual([
      "apps/widget/src/index.ts",
    ]);
  });

  it("binds full typecheck closure for ts:project targets and full candidate closure for non-configured targets", () => {
    const tsModel = makeAffectedModel({
      targets: [
        {
          id: "ts:project:app",
          provider: "ts",
          kind: "ordinary",
          files: ["packages/app/src/index.ts"],
          reasons: ["changed"],
          commands: { typecheck: ["pnpm", "exec", "tsrs", "-p", "packages/app/tsconfig.json", "--noEmit"] },
          identities: {},
        },
        {
          id: "rust:crate:app",
          provider: "rust",
          kind: "ordinary",
          files: ["crates/app/src/lib.rs"],
          reasons: ["changed"],
          commands: { typecheck: ["cargo", "check", "-p", "app"] },
          identities: {},
        },
      ],
    });
    const plan = buildG2UnitsFromScopes({
      affected: { model: tsModel, scopes: planScopesFor(tsModel) },
      candidateFiles: [
        "packages/app/src/index.ts",
        "packages/lib/src/types.ts",
        "packages/lib/src/mod.d.mts",
        "packages/lib/src/cjs.d.cts",
        "crates/app/src/lib.rs",
        "crates/lib/src/lib.rs",
        "README.md",
      ],
      fullTypecheckArgvs: [["pnpm", "exec", "tsrs", "--noEmit"]],
      fullTestArgv: ["pnpm", "exec", "vitest", "run"],
    });
    expect(plan.typecheckUnits[0]?.target).toBe("ts:project:app");
    expect(plan.typecheckUnits[0]?.files).toEqual([
      "packages/app/src/index.ts",
      "packages/lib/src/cjs.d.cts",
      "packages/lib/src/mod.d.mts",
      "packages/lib/src/types.ts",
    ]);
    expect(plan.typecheckUnits[1]?.target).toBe("rust:crate:app");
    expect(plan.typecheckUnits[1]?.files).toContain("crates/lib/src/lib.rs");
    expect(plan.typecheckUnits[1]?.files).toContain("README.md");

    const configuredModel = makeAffectedModel({
      targets: [
        {
          id: "projects:app",
          provider: "projects",
          kind: "ordinary",
          files: ["packages/app/src/index.ts"],
          reasons: ["changed"],
          commands: { typecheck: ["pnpm", "exec", "tsrs", "-p", "packages/app/tsconfig.json", "--noEmit"] },
          identities: {},
        },
      ],
    });
    const configuredPlan = buildG2UnitsFromScopes({
      affected: { model: configuredModel, scopes: planScopesFor(configuredModel) },
      candidateFiles: ["packages/app/src/index.ts", "README.md"],
      fullTypecheckArgvs: [["pnpm", "exec", "tsrs", "--noEmit"]],
      fullTestArgv: ["pnpm", "exec", "vitest", "run"],
      projects: [
        {
          id: "app",
          root: "packages/app",
          command: ["pnpm", "exec", "tsrs", "-p", "packages/app/tsconfig.json", "--noEmit"],
          match: ["packages/app/**"],
        },
      ],
    });
    expect(configuredPlan.typecheckUnits[0]?.files).toEqual(["packages/app/src/index.ts"]);
  });

  it("disambiguates multi-command full repo:typecheck targets with indices while keeping single command as repo:typecheck", () => {
    const singlePlan = buildG2UnitsFromScopes({
      candidateFiles: ["src/a.ts"],
      fullTypecheckArgvs: [["pnpm", "exec", "tsrs", "--noEmit"]],
      fullTestArgv: ["pnpm", "exec", "vitest", "run"],
    });
    expect(singlePlan.typecheckUnits.map((u: { target: string }) => u.target)).toEqual(["repo:typecheck"]);

    const multiPlan = buildG2UnitsFromScopes({
      candidateFiles: ["src/a.ts", "packages/app/src/b.ts"],
      fullTypecheckArgvs: [
        ["pnpm", "exec", "tsrs", "-p", "tsconfig.json", "--noEmit"],
        ["pnpm", "exec", "tsrs", "-p", "packages/app/tsconfig.json", "--noEmit"],
      ],
      fullTestArgv: ["pnpm", "exec", "vitest", "run"],
    });
    expect(multiPlan.typecheckUnits.map((u: { target: string }) => u.target)).toEqual([
      "repo:typecheck:0",
      "repo:typecheck:1",
    ]);
  });
});

describe("runG2TypecheckAndTests cached unit execution", () => {
  it("fails closed when cacheRunG2Unit is set and neither typecheckUnits nor typecheckCommands are provided", async () => {
    const called: string[] = [];
    const cacheRunG2Unit: CachedG2UnitCallback = async (unit, executeFresh) => {
      called.push(unit.target);
      return executeFresh();
    };
    const ctx = makeDirectCtx({ cacheRunG2Unit });
    const res = await runG2TypecheckAndTests(ctx);
    expect(res).toEqual({
      gate: "G2",
      status: "fail",
      kind: "policy-refusal",
      reason: "G2: no typecheck command to run",
    });
    expect(called).toEqual([]);

    const emptyBoth = await runG2TypecheckAndTests(
      makeDirectCtx({
        cacheRunG2Unit,
        typecheckUnits: [],
        typecheckCommands: [],
      }),
    );
    expect(emptyBoth).toEqual({
      gate: "G2",
      status: "fail",
      kind: "policy-refusal",
      reason: "G2: no typecheck command to run",
    });
  });

  it("refuses tsrs --fast before cache lookup even when a cached pass would be returned", async () => {
    let cacheLookups = 0;
    const res = await runG2TypecheckAndTests(
      makeDirectCtx({
        typecheckUnits: [
          { target: "pkg:ok", argv: ["pnpm", "exec", "tsrs", "--noEmit"] },
          { target: "pkg:fast", argv: ["pnpm", "exec", "tsrs", "--fast"] },
        ],
        cacheRunG2Unit: async () => {
          cacheLookups += 1;
          return {
            gate: "G2-typecheck",
            status: "pass",
            cached: { key: sha("a"), tier: "local", producerSha: "1".repeat(40) },
          };
        },
      }),
    );
    expect(res).toEqual({
      gate: "G2",
      status: "fail",
      kind: "policy-refusal",
      reason: "G2: tsrs --fast is forbidden (SUP-006)",
    });
    expect(cacheLookups).toBe(0);
  });

  it("runs cached typecheck units with deno check attached only to the last unit and passes corpusScope", async () => {
    const invocations: Array<{
      gate: string;
      target: string;
      argv: readonly string[];
      files: readonly string[];
      extraTools?: readonly string[];
      corpusScope?: string;
    }> = [];
    const { host, calls } = responderHost([
      [(c) => c.args.includes("--version"), { status: 0, stdout: "deno 2.9.9\n" }],
      [(c) => c.program === "vitest" || c.args.includes("vitest"), { status: 0, stdout: makePassingVitestJson() }],
      [() => true, { status: 0 }],
    ]);
    const res = await runG2TypecheckAndTests(
      makeDirectCtx({
        host,
        env: { SUPERMAN_DENO_BIN: "/bin/deno" },
        denoCheckSources: ["src/deno.ts"],
        denoCheckFlags: ["--no-lock"],
        typecheckUnits: [
          { target: "projects:first", argv: ["tsrs", "-p", "a.json"], files: ["src/a.ts"] },
          { target: "projects:second", argv: ["tsrs", "-p", "b.json"] },
        ],
        testUnits: [{ target: "projects:first", argv: ["vitest", "run", "test/a.test.ts"] }],
        cacheRunG2Unit: (async (unit, executeFresh) => {
          invocations.push({
            gate: unit.gate,
            target: unit.target,
            argv: unit.argv,
            files: unit.files,
            extraTools: unit.extraTools,
            corpusScope: unit.corpusScope,
          });
          return executeFresh();
        }) satisfies CachedG2UnitCallback,
      }),
    );
    expect(res.status).toBe("pass");
    expect(res.metrics).toEqual({ tests: 1 });
    expect(invocations[0]).toEqual({
      gate: "G2-typecheck",
      target: "projects:first",
      argv: ["tsrs", "-p", "a.json"],
      files: ["src/a.ts"],
      extraTools: undefined,
      corpusScope: "target-scope",
    });
    expect(invocations[1]).toEqual({
      gate: "G2-typecheck",
      target: "projects:second",
      argv: ["tsrs", "-p", "b.json", "--", "deno", "check", "--no-lock", "src/deno.ts"],
      files: ["src/a.ts", "src/deno.ts"],
      extraTools: ["deno"],
      corpusScope: "target-scope",
    });
    expect(invocations[2]).toEqual({
      gate: "G2-test",
      target: "projects:first",
      argv: ["vitest", "run", "test/a.test.ts", "--reporter=json"],
      files: ["src/a.ts"],
      extraTools: undefined,
      corpusScope: "target-scope",
    });
    expect(calls.filter((c) => c.args[0] === "check")).toHaveLength(1);
    const targetResults = (res.evidence as { targetResults: ReceiptResultInput[] }).targetResults;
    expect(targetResults.map((r) => `${r.gate}:${r.target}:${r.status}`)).toEqual([
      "G2-typecheck:projects:first:pass",
      "G2-typecheck:projects:second:pass",
      "G2-test:projects:first:pass",
    ]);
  });

  it("reports missing-tool when a cached typecheck command exits with ENOENT", async () => {
    const cacheRun: CachedG2UnitCallback = async (_unit, executeFresh) => executeFresh();
    const enoent = await runG2TypecheckAndTests(
      makeDirectCtx({
        host: responderHost([[() => true, { throwNotFound: true }]]).host,
        typecheckCommands: [["missing-tsrs", "--noEmit"]],
        cacheRunG2Unit: cacheRun,
      }),
    );
    expect(enoent.kind).toBe("missing-tool");
    expect(enoent.reason).toBe("G2: missing typecheck tool missing-tsrs");
  });

  it("reports failed-command with combined output when a cached typecheck exits non-zero", async () => {
    const cacheRun: CachedG2UnitCallback = async (_unit, executeFresh) => executeFresh();
    const nonZero = await runG2TypecheckAndTests(
      makeDirectCtx({
        host: responderHost([[() => true, { status: 2, stdout: "bad type\n", stderr: "err\n" }]]).host,
        typecheckCommands: [["tsrs", "--noEmit"]],
        cacheRunG2Unit: cacheRun,
      }),
    );
    expect(nonZero.kind).toBe("failed-command");
    expect(nonZero.reason).toBe("G2: typecheck failed\nbad type\nerr");
  });

  it("reports failed-command when a cached typecheck overflows stdout despite zero exit status", async () => {
    const cacheRun: CachedG2UnitCallback = async (_unit, executeFresh) => executeFresh();
    const overflow = await runG2TypecheckAndTests(
      makeDirectCtx({
        host: overflowingZeroExitHost(process.cwd()),
        typecheckCommands: [["tsrs", "--noEmit"]],
        cacheRunG2Unit: cacheRun,
      }),
    );
    expect(overflow.kind).toBe("failed-command");
    expect(overflow.reason?.startsWith("G2: typecheck failed")).toBe(true);
  });

  it("reports failed-command when supplemental deno check fails inside a cached typecheck unit", async () => {
    const cacheRun: CachedG2UnitCallback = async (_unit, executeFresh) => executeFresh();
    const denoFail = await runG2TypecheckAndTests(
      makeDirectCtx({
        env: { SUPERMAN_DENO_BIN: "/bin/deno" },
        denoCheckSources: ["src/a.ts"],
        host: responderHost([
          [(c) => c.args.includes("--version"), { status: 0, stdout: "deno 2.9.9\n" }],
          [(c) => c.args.includes("check"), { status: 1, stderr: "deno error" }],
          [() => true, { status: 0 }],
        ]).host,
        typecheckCommands: [["tsrs", "--noEmit"]],
        cacheRunG2Unit: cacheRun,
      }),
    );
    expect(denoFail.kind).toBe("failed-command");
    expect(denoFail.reason).toBe("G2: deno check failed\ndeno error");
  });

  it("handles zero tests with source refusal or n/a declaration while keeping typecheck targetResults", async () => {
    const cacheRun: CachedG2UnitCallback = async (_unit, executeFresh) => executeFresh();
    const sourceWithoutTests = await runG2TypecheckAndTests(
      makeDirectCtx({
        sourceFiles: ["src/a.ts"],
        testFiles: [],
        typecheckCommands: [["tsrs", "--noEmit"]],
        cacheRunG2Unit: cacheRun,
      }),
    );
    expect(sourceWithoutTests.status).toBe("fail");
    expect(sourceWithoutTests.reason).toBe("G2: product source exists without tests");
    expect((sourceWithoutTests.evidence as { targetResults: ReceiptResultInput[] }).targetResults).toHaveLength(1);

    const declaredNa = await runG2TypecheckAndTests(
      makeDirectCtx({
        sourceFiles: [],
        testFiles: [],
        gateDeclarations: [{ gate: "G2", stage: "ci", leg: "linux-x64", status: "n/a", reason: "docs only" }],
        typecheckCommands: [["tsrs", "--noEmit"]],
        cacheRunG2Unit: cacheRun,
      }),
    );
    expect(declaredNa.status).toBe("n/a");
    expect((declaredNa.evidence as { targetResults: ReceiptResultInput[] }).targetResults).toHaveLength(1);

    const undeclaredNa = await runG2TypecheckAndTests(
      makeDirectCtx({
        sourceFiles: [],
        testFiles: [],
        gateDeclarations: [],
        typecheckCommands: [["tsrs", "--noEmit"]],
        cacheRunG2Unit: cacheRun,
      }),
    );
    expect(undeclaredNa.status).toBe("fail");
    expect(undeclaredNa.kind).toBe("policy-refusal");
  });

  it("runs critical test cases fresh with SUPERMAN_CRITICAL_CASE_CHILD=1, writes vitest outputFile, and removes temporary report directory", async () => {
    const seenCacheUnits: string[] = [];
    const seenCriticalEnvs: Array<string | undefined> = [];
    let capturedReportDir: string | undefined;
    const { host } = responderHost([
      [
        (c) => c.program === "node" || c.program === "vitest",
        (c) => {
          seenCriticalEnvs.push(c.env?.SUPERMAN_CRITICAL_CASE_CHILD);
          const outIdx = c.args.indexOf("--outputFile");
          if (outIdx !== -1 && c.args[outIdx + 1]) {
            capturedReportDir = dirname(c.args[outIdx + 1]);
            writeFileSync(c.args[outIdx + 1], makePassingVitestJson());
            return { status: 0, stdout: "non-json-stdout" };
          }
          return { status: 0, stdout: makePassingVitestJson() };
        },
      ],
      [() => true, { status: 0 }],
    ]);
    const res = await runG2TypecheckAndTests(
      makeDirectCtx({
        host,
        typecheckCommands: [["tsrs", "--noEmit"]],
        testUnits: [
          { target: "repo:test", argv: ["vitest", "run", "--reporter=verbose", "test/a.test.ts"] },
          { target: "repo:split-rep", argv: ["vitest", "run", "--reporter", "dot", "test/r.test.ts"] },
          { target: "custom:node", argv: ["node", "--test", "test/b.test.ts"] },
        ],
        criticalTestArgvs: [["vitest", "run", "test/critical.test.ts"]],
        cacheRunG2Unit: (async (unit, executeFresh) => {
          seenCacheUnits.push(`${unit.gate}:${unit.target}:${unit.corpusScope}:${unit.argv.join(" ")}`);
          return executeFresh();
        }) satisfies CachedG2UnitCallback,
      }),
    );
    expect(res.status).toBe("pass");
    expect(capturedReportDir).toBeDefined();
    if (capturedReportDir) expect(existsSync(capturedReportDir)).toBe(false);
    expect(seenCacheUnits).toEqual([
      "G2-typecheck:repo:typecheck:full-corpus:tsrs --noEmit",
      "G2-test:repo:test:full-corpus:vitest run --reporter=verbose test/a.test.ts",
      "G2-test:repo:split-rep:target-scope:vitest run --reporter dot test/r.test.ts",
      "G2-test:custom:node:target-scope:node --test test/b.test.ts",
    ]);
    expect(seenCriticalEnvs).toEqual([undefined, undefined, undefined, "1"]);
    const targetResults = (res.evidence as { targetResults: ReceiptResultInput[] }).targetResults;
    const criticalResult = targetResults.find((r) => r.gate === "G2-critical");
    expect(criticalResult).toMatchObject({
      gate: "G2-critical",
      target: "test/critical.test.ts",
      status: "pass",
      evidence: { freshOnly: true, cacheReuseAllowed: false },
    });
  });

  it("reports missing-tool when a critical test runner executable cannot be spawned", async () => {
    const missingRunner = await runG2TypecheckAndTests(
      makeDirectCtx({
        typecheckCommands: [["tsrs", "--noEmit"]],
        testUnits: [],
        criticalTestArgvs: [["missing-runner", "test/critical.test.ts"]],
        host: responderHost([
          [(c) => c.program === "missing-runner", { throwNotFound: true }],
          [() => true, { status: 0 }],
        ]).host,
        cacheRunG2Unit: (async (_unit, executeFresh) => executeFresh()) satisfies CachedG2UnitCallback,
      }),
    );
    expect(missingRunner.status).toBe("fail");
    expect(missingRunner.kind).toBe("missing-tool");
    expect(missingRunner.reason).toBe("G2: missing test runner missing-runner");
  });

  it("fails closed when uncached typecheckCommands are missing or empty", async () => {
    const uncachedMissingTc = await runG2TypecheckAndTests(makeDirectCtx());
    expect(uncachedMissingTc).toEqual({
      gate: "G2",
      status: "fail",
      kind: "policy-refusal",
      reason: "G2: no typecheck command to run",
    });

    const uncachedEmptyTc = await runG2TypecheckAndTests(makeDirectCtx({ typecheckCommands: [] }));
    expect(uncachedEmptyTc).toEqual({
      gate: "G2",
      status: "fail",
      kind: "policy-refusal",
      reason: "G2: no typecheck command to run",
    });
  });

  it("falls back to testArgv as repo:test when testUnits is empty", async () => {
    const seenEmptyUnitsEnv: Array<string | undefined> = [];
    const seenEmptyUnitsCache: string[] = [];
    const emptyUnitsRes = await runG2TypecheckAndTests(
      makeDirectCtx({
        host: responderHost([
          [
            (c) => c.program === "node",
            (c) => {
              seenEmptyUnitsEnv.push(c.env?.SUPERMAN_CRITICAL_CASE_CHILD);
              return { status: 0 };
            },
          ],
          [() => true, { status: 0 }],
        ]).host,
        typecheckCommands: [["tsrs", "--noEmit"]],
        testUnits: [],
        criticalTestArgvs: [],
        testArgv: ["node", "--test", "default.test.ts"],
        cacheRunG2Unit: (async (unit, executeFresh) => {
          seenEmptyUnitsCache.push(`${unit.gate}:${unit.target}:${unit.argv.join(" ")}`);
          return executeFresh();
        }) satisfies CachedG2UnitCallback,
      }),
    );
    expect(emptyUnitsRes.status).toBe("pass");
    expect(seenEmptyUnitsEnv).toEqual([undefined]);
    expect(seenEmptyUnitsCache).toEqual([
      "G2-typecheck:repo:typecheck:tsrs --noEmit",
      "G2-test:repo:test:node --test default.test.ts",
    ]);
  });

  it("disambiguates multi-command cached typecheckCommands and assigns full-corpus scope to indexed repo:typecheck units", async () => {
    const seen: string[] = [];
    const res = await runG2TypecheckAndTests(
      makeDirectCtx({
        host: responderHost([[() => true, { status: 0 }]]).host,
        typecheckCommands: [
          ["tsrs", "-p", "tsconfig.a.json", "--noEmit"],
          ["tsrs", "-p", "tsconfig.b.json", "--noEmit"],
        ],
        testUnits: [],
        criticalTestArgvs: [],
        testArgv: ["node", "--test", "default.test.ts"],
        cacheRunG2Unit: (async (unit, executeFresh) => {
          seen.push(`${unit.gate}:${unit.target}:${unit.corpusScope}`);
          return executeFresh();
        }) satisfies CachedG2UnitCallback,
      }),
    );
    expect(res.status).toBe("pass");
    expect(seen).toEqual([
      "G2-typecheck:repo:typecheck:0:full-corpus",
      "G2-typecheck:repo:typecheck:1:full-corpus",
      "G2-test:repo:test:full-corpus",
    ]);
    const targetResults = (res.evidence as { targetResults: ReceiptResultInput[] }).targetResults;
    expect(
      targetResults.filter((r) => r.gate === "G2-typecheck").map((r) => (r as { target?: string }).target),
    ).toEqual(["repo:typecheck:0", "repo:typecheck:1"]);
  });

  it("prefers testArgvs over fallback testArgv when testUnits is omitted", async () => {
    const seenArgvsEnv: Array<string | undefined> = [];
    const argvsHost = responderHost([
      [
        (c) => c.program === "node",
        (c) => {
          seenArgvsEnv.push(c.env?.SUPERMAN_CRITICAL_CASE_CHILD);
          return { status: 0 };
        },
      ],
      [() => true, { status: 0 }],
    ]);
    const fromArgvs = await runG2TypecheckAndTests(
      makeDirectCtx({
        host: argvsHost.host,
        typecheckCommands: [["tsrs", "--noEmit"]],
        testArgvs: [["node", "--test", "from-argvs.test.ts"]],
        testArgv: ["node", "--test", "unused-default.test.ts"],
        cacheRunG2Unit: (async (_unit, executeFresh) => executeFresh()) satisfies CachedG2UnitCallback,
      }),
    );
    expect(fromArgvs.status).toBe("pass");
    expect(seenArgvsEnv).toEqual([undefined]);
    expect(argvsHost.calls.some((c) => c.args.includes("from-argvs.test.ts"))).toBe(true);
    expect(argvsHost.calls.some((c) => c.args.includes("unused-default.test.ts"))).toBe(false);
  });

  it("executes uncached critical test cases without running fallback testArgv when testArgvs is empty", async () => {
    const critOnlyHost = responderHost([[() => true, { status: 0 }]]);
    const critOnly = await runG2TypecheckAndTests(
      makeDirectCtx({
        host: critOnlyHost.host,
        typecheckCommands: [["tsrs", "--noEmit"]],
        testArgvs: [],
        testArgv: ["node", "--test", "should-not-run.test.ts"],
        criticalTestArgvs: [["node", "--test", "only-crit.test.ts"]],
      }),
    );
    expect(critOnly.status).toBe("pass");
    expect(critOnly.evidence).toBeUndefined();
    expect(critOnlyHost.calls.some((c) => c.args.includes("only-crit.test.ts"))).toBe(true);
    expect(critOnlyHost.calls.some((c) => c.args.includes("should-not-run.test.ts"))).toBe(false);
  });

  it("fails closed with incomplete-report when default vitest emits invalid JSON", async () => {
    const { host, calls } = responderHost([
      [(c) => c.program === "pnpm" && c.args.includes("vitest"), { status: 0, stdout: "not-json" }],
      [() => true, { status: 0 }],
    ]);
    const badReport = await runG2TypecheckAndTests(
      makeDirectCtx({
        host,
        typecheckCommands: [["tsrs", "--noEmit"]],
        testArgvs: [],
      }),
    );
    expect(badReport.status).toBe("fail");
    expect(badReport.kind).toBe("incomplete-report");
    expect(badReport.evidence).toBeUndefined();
    expect([calls[1]?.program, ...(calls[1]?.args ?? [])].slice(0, 6)).toEqual([
      "pnpm",
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.config.ts",
    ]);
  });
});

describe("executeStageG6 plantedCacheRejected reporting", () => {
  it("distinguishes absent cache, unrelated plantedCache with clean cacheDirs, and planted G6 entries", async () => {
    const dir = makeTempDir("superman-g6-planted-");
    const emptyCache = makeTempDir("superman-g6-empty-cache-");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/a.ts"), "export const add = (a: number, b: number) => a + b;\n");
    writeFileSync(
      join(dir, "stryker.config.json"),
      JSON.stringify({
        testRunner: "vitest",
        incremental: false,
        mutator: { excludedMutations: ["StringLiteral"] },
      }),
    );
    const runWith = async (extra: {
      plantedCache?: Record<string, { key: string; tier: "local"; producerSha: string }>;
      cacheDirs?: { localDir?: string };
    }) => {
      const { host } = responderHost(
        [
          [
            (c) => c.args.includes("--dryRunOnly"),
            { status: 0, stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" },
          ],
          [
            (c) => c.args.includes("stryker"),
            (c) => {
              const snap = c.cwd ?? dir;
              mkdirSync(join(snap, ".superman-ci"), { recursive: true });
              writeFileSync(
                join(snap, ".superman-ci", "mutation.json"),
                JSON.stringify({
                  schemaVersion: "1.0",
                  framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
                  projectRoot: realpathSync(snap),
                  thresholds: { high: 80, low: 60, break: null },
                  config: {
                    inPlace: true,
                    force: true,
                    incremental: false,
                    dryRunOnly: false,
                    testRunner: "vitest",
                    mutate: ["src/a.ts"],
                    mutator: { excludedMutations: ["StringLiteral"] },
                  },
                  testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "add" }] } },
                  files: {
                    "src/a.ts": {
                      language: "typescript",
                      source: "export const add = (a: number, b: number) => a + b;\n",
                      mutants: [
                        {
                          id: "m1",
                          mutatorName: "ArithmeticOperator",
                          replacement: "a - b",
                          location: { start: { line: 1, column: 46 }, end: { line: 1, column: 51 } },
                          status: "Killed",
                          killedBy: ["t1"],
                          testsCompleted: 1,
                        },
                      ],
                    },
                  },
                }),
              );
              return { status: 0, stdout: "" };
            },
          ],
          [() => true, { status: 0 }],
        ],
        dir,
      );
      return executeStageG6({
        root: dir,
        scanRoot: dir,
        stage: "pre-pr",
        leg: "linux-x64",
        baseSha: "a".repeat(40),
        headSha: "b".repeat(40),
        testedMergeSha: "c".repeat(40),
        evaluatedSha: "c".repeat(40),
        baseFiles: ["stryker.config.json"],
        candidateFiles: ["src/a.ts", "stryker.config.json"],
        changedFiles: ["src/a.ts"],
        policyInputs: ["stryker.config.json"],
        tools: { stryker: "10.1.1", typescript: "5.9.3" },
        mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], budget: 300, critical: [] },
        gateDeclarations: [],
        host,
        env: {},
        now: () => new Date("2026-12-08T12:00:00Z"),
        readGitBlob: async (_sha: string, path: string) =>
          path === "stryker.config.json"
            ? '{"testRunner":"vitest","incremental":false,"mutator":{"excludedMutations":["StringLiteral"]}}'
            : undefined,
        readUnifiedDiff: async () => undefined,
        ...extra,
      });
    };

    const cleanNone = await runWith({});
    expect(cleanNone.result).toMatchObject({ gate: "G6", status: "pass" });
    expect(cleanNone.quality?.plantedCacheRejected).toBe(false);
    expect(cleanNone.quality?.freshExecutionRequired).toBe(true);
    expect(cleanNone.quality?.cacheReuseAllowed).toBe(false);

    const unrelatedAndEmpty = await runWith({
      plantedCache: { G2: { key: sha("1"), tier: "local", producerSha: "a".repeat(40) } },
      cacheDirs: { localDir: emptyCache },
    });
    expect(unrelatedAndEmpty.result).toMatchObject({ gate: "G6", status: "pass" });
    expect(unrelatedAndEmpty.quality?.plantedCacheRejected).toBe(false);

    const plantedMapG6 = await runWith({
      plantedCache: { G6: { key: sha("2"), tier: "local", producerSha: "a".repeat(40) } },
    });
    expect(plantedMapG6.result).toMatchObject({ gate: "G6", status: "pass" });
    expect(plantedMapG6.quality?.plantedCacheRejected).toBe(true);

    const plantedCacheDir = makeTempDir("superman-g6-planted-cache-");
    mkdirSync(join(plantedCacheDir, "entries", "G6"), { recursive: true });
    writeFileSync(
      join(plantedCacheDir, "entries", "G6", `${sha("3")}.json`),
      JSON.stringify({ gate: "G6", status: "pass" }),
    );
    const plantedDiskG6 = await runWith({
      cacheDirs: { localDir: plantedCacheDir },
    });
    expect(plantedDiskG6.result).toMatchObject({ gate: "G6", status: "pass" });
    expect(plantedDiskG6.quality?.plantedCacheRejected).toBe(true);
  });
});
