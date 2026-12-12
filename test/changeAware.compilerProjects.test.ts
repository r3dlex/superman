import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { evaluateChangeModel } from "../src/affected/model.ts";
import type { AffectedReceiptBlock } from "../src/affected/types.ts";
import { affectedConfig, BUILD_TYPECHECK, memoryDiff, solutionTsconfig } from "./support/changeModel.ts";

const FULL_TYPECHECK = ["pnpm", "exec", "tsrs", "--noEmit"];
const GLOB_UNAVAILABLE = "glob provider does not supply a verified compiler project graph";

function tsrs(project: string): string[] {
  return ["pnpm", "exec", "tsrs", "--noEmit", "-p", `packages/${project}/tsconfig.json`];
}

function project(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, root: `packages/${id}`, match: [`packages/${id}/**`], command: tsrs(id), ...extra };
}

function packageTests(id: string): Record<string, unknown> {
  return {
    match: `packages/${id}/**`,
    target: `${id}-tests`,
    test: ["pnpm", "exec", "vitest", "run", `packages/${id}`],
  };
}

/** Three packages: `core` and `util` are independent; `app` references `core`. */
const PROJECTS = [project("core"), project("util"), project("app", { references: ["core"] })];
const GLOBS = [packageTests("core"), packageTests("util"), packageTests("app")];

const LEAF_TSCONFIG = `${JSON.stringify({ compilerOptions: { composite: true }, include: ["src/**/*.ts"] })}\n`;
const APP_TSCONFIG = `${JSON.stringify({
  compilerOptions: { composite: true },
  references: [{ path: "../core" }],
  include: ["src/**/*.ts"],
})}\n`;

const TREE: Record<string, string> = {
  "tsconfig.json": solutionTsconfig("packages/core", "packages/util", "packages/app"),
  "packages/core/tsconfig.json": LEAF_TSCONFIG,
  "packages/core/src/a.ts": "export const a = 1;\n",
  "packages/util/tsconfig.json": LEAF_TSCONFIG,
  "packages/util/src/u.ts": "export const u = 1;\n",
  "packages/app/tsconfig.json": APP_TSCONFIG,
  "packages/app/src/main.ts": "export const main = 1;\n",
};

async function modelFor(
  changedPath: string,
  overrides: Record<string, string> = {},
  projects: Record<string, unknown>[] = PROJECTS,
  typecheck: string[] = BUILD_TYPECHECK,
  root = "/repo",
): Promise<AffectedReceiptBlock> {
  const config = affectedConfig({ typecheck: { mode: "verified-projects", projects }, globs: GLOBS });
  config.gates.typecheck = typecheck;
  const diff = memoryDiff([{ path: changedPath, status: "M" }], { ...TREE, ...overrides });
  return evaluateChangeModel({ root, config, diff });
}

const workingTrees: string[] = [];
afterAll(() => {
  for (const dir of workingTrees) rmSync(dir, { recursive: true, force: true });
});

function typecheckArgvs(model: AffectedReceiptBlock): string[][] {
  return model.targets.flatMap((target) => (target.commands.typecheck ? [target.commands.typecheck] : []));
}

describe("verified compiler-project typecheck scope (ticket 13 AC 8)", () => {
  test("two independent projects select only the changed project and its reverse dependents; removing app's reference evidence falls back to the full typecheck", async () => {
    const verified = await modelFor("packages/core/src/a.ts");
    expect(verified.mode).toBe("affected");
    expect(verified.typecheckFallback).toBeNull();
    expect(typecheckArgvs(verified)).toEqual([tsrs("app"), tsrs("core")]);

    const independent = await modelFor("packages/util/src/u.ts");
    expect(independent.typecheckFallback).toBeNull();
    expect(typecheckArgvs(independent)).toEqual([tsrs("util")]);

    const withoutEdgeEvidence = await modelFor("packages/core/src/a.ts", {
      "packages/app/tsconfig.json": `${JSON.stringify({ include: ["src/**/*.ts"] })}\n`,
    });
    expect(withoutEdgeEvidence.mode).toBe("affected");
    expect(typecheckArgvs(withoutEdgeEvidence)).toEqual([]);
    expect(withoutEdgeEvidence.typecheckFallback).toEqual({
      command: BUILD_TYPECHECK,
      reason: `${GLOB_UNAVAILABLE}; compiler project app declares reference core, but packages/app/tsconfig.json does not reference it`,
    });
  });

  test("a project that is not composite may import another project's sources with no reference anywhere, so a change there runs the full typecheck", async () => {
    // tsrs 0.20.1 (TypeScript 7.1.0-beta) reports TS6307 for that import only when the importer is composite
    const importsCore = 'import { a } from "../../core/src/a.ts";\nexport const main = a;\n';
    const unreferenced = [project("core"), project("util"), project("app")];
    const looseApp = await modelFor(
      "packages/core/src/a.ts",
      {
        "packages/app/tsconfig.json": `${JSON.stringify({ include: ["src/**/*.ts"] })}\n`,
        "packages/app/src/main.ts": importsCore,
      },
      unreferenced,
    );
    expect(typecheckArgvs(looseApp)).toEqual([]);
    expect(looseApp.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; packages/app/tsconfig.json does not set compilerOptions.composite: true, so the compiler does not refuse an import outside compiler project app; an undeclared project edge is not proven absent`,
    );

    const compositeApp = await modelFor(
      "packages/core/src/a.ts",
      { "packages/app/tsconfig.json": LEAF_TSCONFIG, "packages/app/src/main.ts": importsCore },
      unreferenced,
    );
    expect(compositeApp.typecheckFallback).toBeNull();
    expect(typecheckArgvs(compositeApp)).toEqual([tsrs("core")]);
  });

  test("composite refuses an undeclared project edge only where a project is compiled under its own config, so the configured typecheck must build every declared project or the full typecheck runs", async () => {
    // tsrs 0.20.1: `tsrs --noEmit` over the root config compiles app's import of core's source without TS6307
    const unreferenced = [project("core"), project("util"), project("app")];
    const compositeApp = {
      "packages/app/tsconfig.json": LEAF_TSCONFIG,
      "packages/app/src/main.ts": 'import { a } from "../../core/src/a.ts";\nexport const main = a;\n',
    };
    const rootCompile = await modelFor("packages/core/src/a.ts", compositeApp, unreferenced, FULL_TYPECHECK);
    expect(typecheckArgvs(rootCompile)).toEqual([]);
    expect(rootCompile.typecheckFallback).toEqual({
      command: FULL_TYPECHECK,
      reason: `${GLOB_UNAVAILABLE}; the configured typecheck pnpm exec tsrs --noEmit does not build (-b/--build), so it compiles no compiler project under its own config and composite does not prove an undeclared project edge absent`,
    });

    const build = ["pnpm", "exec", "tsrs", "--build", "--verbose"];
    const missesApp = await modelFor(
      "packages/core/src/a.ts",
      { ...compositeApp, "tsconfig.json": solutionTsconfig("packages/core", "packages/util") },
      unreferenced,
      build,
    );
    expect(typecheckArgvs(missesApp)).toEqual([]);
    expect(missesApp.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; the configured typecheck pnpm exec tsrs --build --verbose never builds compiler project app (packages/app/tsconfig.json), so composite does not prove an undeclared project edge absent`,
    );

    const throughReferences = await modelFor(
      "packages/core/src/a.ts",
      { "tsconfig.json": solutionTsconfig("packages/app", "packages/util") },
      PROJECTS,
      build,
    );
    expect(throughReferences.typecheckFallback).toBeNull();
    expect(typecheckArgvs(throughReferences)).toEqual([tsrs("app"), tsrs("core")]);

    const pathless = await modelFor("packages/core/src/a.ts", {
      "tsconfig.json": `${JSON.stringify({ files: [], references: ["packages/core"] })}\n`,
    });
    expect(pathless.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; tsconfig.json has a reference without a path`,
    );

    const unreadableRoot = await modelFor("packages/core/src/a.ts", {}, PROJECTS, [
      ...BUILD_TYPECHECK,
      "tsconfig.build.json",
    ]);
    expect(unreadableRoot.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; the configured typecheck pnpm exec tsrs -b tsconfig.build.json never builds compiler project core (packages/core/tsconfig.json), so composite does not prove an undeclared project edge absent`,
    );
  });

  test("a composite project still imports declaration and JSON files with no reference, so changing one runs the full typecheck", async () => {
    // tsrs 0.20.1 accepts both imports across composite projects without TS6307
    for (const changed of ["packages/util/src/types.d.ts", "packages/util/data.json"]) {
      const model = await modelFor(changed, { [changed]: changed.endsWith(".json") ? "{}\n" : "export type T = 1;\n" });
      expect(typecheckArgvs(model), changed).toEqual([]);
      expect(model.typecheckFallback?.reason).toBe(
        `${GLOB_UNAVAILABLE}; ${changed} is a declaration or JSON file, which any compiler project may import without a project reference`,
      );
    }
  });

  test("a compiler reference the config does not declare, or one naming no declared project, falls back to the full typecheck", async () => {
    const undeclaredEdge = await modelFor("packages/core/src/a.ts", {
      "packages/util/tsconfig.json": `${JSON.stringify({ references: [{ path: "../core/tsconfig.json" }] })}\n`,
    });
    expect(typecheckArgvs(undeclaredEdge)).toEqual([]);
    expect(undeclaredEdge.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; packages/util/tsconfig.json references compiler project core, which util does not declare`,
    );

    const unknownProject = await modelFor("packages/util/src/u.ts", {
      "packages/util/tsconfig.json": `${JSON.stringify({ references: [{ path: "../shared" }] })}\n`,
    });
    expect(typecheckArgvs(unknownProject)).toEqual([]);
    expect(unknownProject.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; packages/util/tsconfig.json references packages/shared/tsconfig.json, which is not a declared compiler project`,
    );
  });

  test("an argv without its tsconfig, an unreadable tsconfig, or one that is not strict JSON falls back to the full typecheck", async () => {
    const noProjectFlag = await modelFor("packages/util/src/u.ts", {}, [
      project("core"),
      project("util", { command: ["pnpm", "exec", "tsrs", "--noEmit"] }),
      project("app", { references: ["core"] }),
    ]);
    expect(typecheckArgvs(noProjectFlag)).toEqual([]);
    expect(noProjectFlag.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; compiler project util argv does not name its tsconfig (-p/--project)`,
    );

    const directoryFlag = await modelFor("packages/util/src/u.ts", {}, [
      project("core"),
      project("util", { command: ["pnpm", "exec", "tsrs", "--noEmit", "--project", "packages/util"] }),
      project("app", { references: ["core"] }),
    ]);
    expect(directoryFlag.typecheckFallback).toBeNull();
    expect(typecheckArgvs(directoryFlag)).toEqual([["pnpm", "exec", "tsrs", "--noEmit", "--project", "packages/util"]]);

    const unreadable = await modelFor("packages/util/src/u.ts", {}, [
      project("core"),
      project("util", { command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/util/tsconfig.build.json"] }),
      project("app", { references: ["core"] }),
    ]);
    expect(typecheckArgvs(unreadable)).toEqual([]);
    expect(unreadable.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; cannot read packages/util/tsconfig.build.json for compiler project util`,
    );

    const commented = await modelFor("packages/util/src/u.ts", {
      "packages/util/tsconfig.json": '// comment\n{ "include": ["src/**/*.ts"] }\n',
    });
    expect(typecheckArgvs(commented)).toEqual([]);
    expect(commented.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; packages/util/tsconfig.json for compiler project util is not a strict JSON object`,
    );

    const arrayConfig = await modelFor("packages/util/src/u.ts", { "packages/util/tsconfig.json": "[]\n" });
    expect(arrayConfig.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; packages/util/tsconfig.json for compiler project util is not a strict JSON object`,
    );
  });

  test("an ambient compiler input outside the project root must be a declared input, or the full typecheck runs", async () => {
    const extendsBase = `${JSON.stringify({
      extends: "../../tsconfig.base.json",
      compilerOptions: { composite: true },
      include: ["src/**/*.ts"],
    })}\n`;
    const base = { "tsconfig.base.json": '{"compilerOptions":{"strict":true}}\n' };
    const undeclared = await modelFor("packages/util/src/u.ts", {
      "packages/util/tsconfig.json": extendsBase,
      ...base,
    });
    expect(typecheckArgvs(undeclared)).toEqual([]);
    expect(undeclared.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; packages/util/tsconfig.json reaches tsconfig.base.json (extends) outside compiler project util without a declared input`,
    );

    const declared = await modelFor("packages/util/src/u.ts", { "packages/util/tsconfig.json": extendsBase, ...base }, [
      project("core"),
      project("util", { inputs: ["tsconfig.base.json"] }),
      project("app", { references: ["core"] }),
    ]);
    expect(declared.typecheckFallback).toBeNull();
    expect(typecheckArgvs(declared)).toEqual([tsrs("util")]);

    const packageExtends = await modelFor("packages/util/src/u.ts", {
      "packages/util/tsconfig.json": `${JSON.stringify({ extends: ["./tsconfig.local.json", "@acme/tsconfig"] })}\n`,
      "packages/util/tsconfig.local.json": '{"compilerOptions":{"composite":true}}\n',
    });
    expect(packageExtends.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; packages/util/tsconfig.json reaches @acme/tsconfig (extends) outside compiler project util without a declared input`,
    );

    const sharedInclude = await modelFor("packages/util/src/u.ts", {
      "packages/util/tsconfig.json": `${JSON.stringify({ include: ["src/**/*.ts", "../shared/**/*.ts"] })}\n`,
    });
    expect(sharedInclude.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; packages/util/tsconfig.json reaches packages/shared/**/*.ts (include) outside compiler project util without a declared input`,
    );

    const sharedFile = await modelFor("packages/util/src/u.ts", {
      "packages/util/tsconfig.json": `${JSON.stringify({ files: ["src/u.ts", "../../global.d.ts"] })}\n`,
    });
    expect(sharedFile.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; packages/util/tsconfig.json reaches global.d.ts (files) outside compiler project util without a declared input`,
    );

    const rootConfig = await modelFor("packages/util/src/u.ts", { "tsconfig.json": "{}\n" }, [
      project("core"),
      project("util", { command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "tsconfig.json"] }),
      project("app", { references: ["core"] }),
    ]);
    expect(rootConfig.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; tsconfig.json reaches **/* (include) outside compiler project util without a declared input`,
    );
  });

  test("compiler path options reaching outside the project root fall back to the full typecheck", async () => {
    const withOptions = (compilerOptions: Record<string, unknown>) =>
      modelFor("packages/util/src/u.ts", {
        "packages/util/tsconfig.json": `${JSON.stringify({
          compilerOptions: { composite: true, ...compilerOptions },
          include: ["src/**/*.ts"],
        })}\n`,
      });
    const inside = await withOptions({
      baseUrl: ".",
      rootDir: "src",
      rootDirs: ["src", "generated"],
      typeRoots: ["./types"],
      paths: { "#u/*": ["./src/*"] },
    });
    expect(inside.typecheckFallback).toBeNull();

    const cases: [Record<string, unknown>, string][] = [
      [{ baseUrl: ".." }, "packages (compilerOptions.baseUrl)"],
      [{ rootDir: "../.." }, ". (compilerOptions.rootDir)"],
      [{ rootDirs: ["src", "../core/src"] }, "packages/core/src (compilerOptions.rootDirs)"],
      [{ typeRoots: ["../../node_modules/@types"] }, "node_modules/@types (compilerOptions.typeRoots)"],
      [{ paths: { "#core/*": ["../core/src/*"] } }, "packages/core/src/* (compilerOptions.paths)"],
    ];
    for (const [compilerOptions, reached] of cases) {
      const model = await withOptions(compilerOptions);
      expect(typecheckArgvs(model)).toEqual([]);
      expect(model.typecheckFallback?.reason).toBe(
        `${GLOB_UNAVAILABLE}; packages/util/tsconfig.json reaches ${reached} outside compiler project util without a declared input`,
      );
    }
  });

  test("tracked outputs of a referenced project are stale declarations, not proof, so the full typecheck runs", async () => {
    const coreWith = (compilerOptions: Record<string, unknown>) =>
      `${JSON.stringify({ compilerOptions: { composite: true, ...compilerOptions }, include: ["src/**/*.ts"] })}\n`;
    const untracked = await modelFor("packages/core/src/a.ts", {
      "packages/core/tsconfig.json": coreWith({ outDir: "dist" }),
    });
    expect(untracked.typecheckFallback).toBeNull();

    const unreferenced = await modelFor("packages/util/src/u.ts", {
      "packages/util/tsconfig.json": coreWith({ outDir: "dist" }),
      "packages/util/dist/u.d.ts": "export declare const u: number;\n",
    });
    expect(unreferenced.typecheckFallback).toBeNull();

    for (const [option, dir] of [
      ["outDir", "dist"],
      ["declarationDir", "types"],
    ] as const) {
      const model = await modelFor("packages/core/src/a.ts", {
        "packages/core/tsconfig.json": coreWith({ [option]: dir }),
        [`packages/core/${dir}/a.d.ts`]: "export declare const a: number;\n",
      });
      expect(typecheckArgvs(model)).toEqual([]);
      expect(model.typecheckFallback?.reason).toBe(
        `${GLOB_UNAVAILABLE}; compiler project app references core, whose ${option} packages/core/${dir} holds tracked outputs; stale generated declarations are not proof`,
      );
    }
  });

  test("a tsconfig a project extends by relative path is verified as the project's own: its path inputs, its outputs and its composite setting", async () => {
    const json = (value: Record<string, unknown>) => `${JSON.stringify(value)}\n`;
    const UTIL = "packages/util/tsconfig.json";
    const UTIL_BASE = "packages/util/tsconfig.base.json";
    const extendsBase = json({ extends: "./tsconfig.base.json", include: ["src/**/*.ts"] });
    const withBase = (base: string, child = extendsBase) =>
      modelFor("packages/util/src/u.ts", { [UTIL]: child, [UTIL_BASE]: base });

    const inherited = await withBase(json({ compilerOptions: { composite: true } }));
    expect(inherited.typecheckFallback).toBeNull();
    expect(typecheckArgvs(inherited)).toEqual([tsrs("util")]);

    const cyclic = await withBase(json({ extends: "./tsconfig.json", compilerOptions: { composite: true } }));
    expect(cyclic.typecheckFallback).toBeNull();

    const reaching: [Record<string, unknown>, string][] = [
      [
        { compilerOptions: { composite: true, paths: { "#core/*": ["../core/src/*"] } } },
        "packages/core/src/* (compilerOptions.paths)",
      ],
      [{ compilerOptions: { composite: true }, include: ["../shared/**/*.ts"] }, "packages/shared/**/*.ts (include)"],
    ];
    for (const [base, reached] of reaching) {
      const model = await withBase(json(base));
      expect(typecheckArgvs(model)).toEqual([]);
      expect(model.typecheckFallback?.reason).toBe(
        `${GLOB_UNAVAILABLE}; ${UTIL_BASE} reaches ${reached} outside compiler project util without a declared input`,
      );
    }

    const overridden = await withBase(
      json({ compilerOptions: { composite: true } }),
      json({ extends: "./tsconfig.base.json", compilerOptions: { composite: false }, include: ["src/**/*.ts"] }),
    );
    expect(overridden.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; ${UTIL} does not set compilerOptions.composite: true, so the compiler does not refuse an import outside compiler project util; an undeclared project edge is not proven absent`,
    );

    const missing = await modelFor("packages/util/src/u.ts", { [UTIL]: extendsBase });
    expect(missing.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; cannot read ${UTIL_BASE} for compiler project util`,
    );

    const commented = await withBase("// base\n{}\n");
    expect(commented.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; ${UTIL_BASE} for compiler project util is not a strict JSON object`,
    );

    const inheritedOutDir = await modelFor("packages/core/src/a.ts", {
      "packages/core/tsconfig.json": json({ extends: "./tsconfig.base.json", include: ["src/**/*.ts"] }),
      "packages/core/tsconfig.base.json": json({ compilerOptions: { composite: true, outDir: "dist" } }),
      "packages/core/dist/a.d.ts": "export declare const a: number;\n",
    });
    expect(inheritedOutDir.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; compiler project app references core, whose outDir packages/core/dist holds tracked outputs; stale generated declarations are not proof`,
    );
  });

  test("declarations a referenced project would emit beside its sources are stale outputs when tracked, so the full typecheck runs", async () => {
    for (const source of ["packages/core/src/a.ts", "packages/core/src/view.tsx"]) {
      const declaration = source.replace(/\.tsx?$/u, ".d.ts");
      const model = await modelFor("packages/core/src/a.ts", {
        [source]: "export const a = 1;\n",
        [declaration]: "export declare const a: number;\n",
      });
      expect(typecheckArgvs(model), source).toEqual([]);
      expect(model.typecheckFallback?.reason).toBe(
        `${GLOB_UNAVAILABLE}; compiler project app references core, whose outputs beside its sources include tracked ${declaration}; stale generated declarations are not proof`,
      );
    }

    const jsonBesideSource = await modelFor("packages/core/src/a.ts", { "packages/core/src/a.json": "{}\n" });
    expect(jsonBesideSource.typecheckFallback).toBeNull();

    const unreferenced = await modelFor("packages/util/src/u.ts", {
      "packages/util/src/u.d.ts": "export declare const u: number;\n",
    });
    expect(unreferenced.typecheckFallback).toBeNull();
  });

  test("outputs an earlier build of a referenced project left in the working tree, untracked or ignored, are stale declarations a narrowed compile reads, so the full typecheck runs", async () => {
    // tsrs 0.20.1: `tsrs --noEmit -p packages/app/tsconfig.json` reads core's emitted dist/a.d.ts in place of
    // core's source (TS6305 when it is missing), and passes against a stale one after core's API changed
    const root = mkdtempSync(join(tmpdir(), "superman-compiler-outputs-"));
    workingTrees.push(root);
    const coreOutDir = {
      "packages/core/tsconfig.json": `${JSON.stringify({ compilerOptions: { composite: true, outDir: "dist" }, include: ["src/**/*.ts"] })}\n`,
    };
    const withWorkingTree = async (present: string[]) => {
      rmSync(root, { recursive: true, force: true });
      for (const path of present) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), "x\n");
      }
      return modelFor("packages/core/src/a.ts", coreOutDir, PROJECTS, BUILD_TYPECHECK, root);
    };

    const noOutputs = await withWorkingTree([
      "packages/core/src/a.ts",
      "packages/core/src/env.d.ts",
      "packages/core/src/notes.md",
      "packages/util/src/u.d.ts",
      "packages/util/tsconfig.tsbuildinfo",
    ]);
    expect(noOutputs.typecheckFallback).toBeNull();

    const outputs: [string, string][] = [
      ["packages/core/dist/a.d.ts", "whose outDir packages/core/dist holds working-tree outputs"],
      ["packages/core/src/a.d.ts", "whose outputs beside its sources include working-tree packages/core/src/a.d.ts"],
      [
        "packages/core/tsconfig.tsbuildinfo",
        "whose outputs beside its sources include working-tree packages/core/tsconfig.tsbuildinfo",
      ],
    ];
    for (const [output, why] of outputs) {
      const model = await withWorkingTree([output]);
      expect(typecheckArgvs(model), output).toEqual([]);
      expect(model.typecheckFallback?.reason).toBe(
        `${GLOB_UNAVAILABLE}; compiler project app references core, ${why}; stale generated declarations are not proof`,
      );
    }

    // Only a missing directory (ENOENT) or a file on its path (ENOTDIR) lists no outputs; any other error is no proof
    const fileAtOutDir = await withWorkingTree(["packages/core/dist"]);
    expect(fileAtOutDir.typecheckFallback).toBeNull();

    await withWorkingTree(["packages/core/dist/a.d.ts"]);
    chmodSync(join(root, "packages/core/dist"), 0o000);
    const unlistable = await modelFor("packages/core/src/a.ts", coreOutDir, PROJECTS, BUILD_TYPECHECK, root);
    chmodSync(join(root, "packages/core/dist"), 0o755);
    expect(typecheckArgvs(unlistable)).toEqual([]);
    expect(unlistable.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; compiler project app references core, but cannot list packages/core/dist in the working tree (EACCES), so its outputs are not proven absent`,
    );
  });

  test("two projects naming the same tsconfig make its references ambiguous, so the full typecheck runs", async () => {
    const model = await modelFor("packages/util/src/u.ts", {}, [
      ...PROJECTS,
      { id: "util-lib", root: "packages/util", match: ["packages/util/src/**"], command: tsrs("util") },
    ]);
    expect(typecheckArgvs(model)).toEqual([]);
    expect(model.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; compiler projects util and util-lib both name packages/util/tsconfig.json`,
    );
  });

  test("edge cases of compiler evidence: a dangling -p, a reference without a path, absolute inputs and root spelling", async () => {
    const dangling = await modelFor("packages/util/src/u.ts", {}, [
      project("core"),
      project("util", { command: ["pnpm", "exec", "tsrs", "--noEmit", "-p"] }),
      project("app", { references: ["core"] }),
    ]);
    expect(dangling.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; compiler project util argv does not name its tsconfig (-p/--project)`,
    );

    const pathless = await modelFor("packages/core/src/a.ts", {
      "packages/app/tsconfig.json": `${JSON.stringify({ references: ["../core"], include: ["src/**/*.ts"] })}\n`,
    });
    expect(pathless.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; packages/app/tsconfig.json has a reference without a path`,
    );

    const absolute = await modelFor("packages/util/src/u.ts", {
      "packages/util/tsconfig.json": `${JSON.stringify({ include: ["src/**/*.ts", "/opt/shared/**/*.ts"] })}\n`,
    });
    expect(absolute.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; packages/util/tsconfig.json reaches /opt/shared/**/*.ts (include) outside compiler project util without a declared input`,
    );

    const spelledRoot = await modelFor("packages/util/src/u.ts", {}, [
      project("core"),
      project("util", { root: "./packages/util/" }),
      project("app", { references: ["core"] }),
    ]);
    expect(spelledRoot.typecheckFallback).toBeNull();
    expect(typecheckArgvs(spelledRoot)).toEqual([tsrs("util")]);

    const rootFilesOnly = await modelFor(
      "packages/util/src/u.ts",
      { "tsconfig.json": '{"compilerOptions":{"composite":true},"files":["packages/util/src/u.ts"]}\n' },
      [
        project("core"),
        project("util", { command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "tsconfig.json"] }),
        project("app", { references: ["core"] }),
      ],
      ["pnpm", "exec", "tsrs", "-b", "tsconfig.json", "packages/core", "packages/app"],
    );
    expect(rootFilesOnly.typecheckFallback).toBeNull();
  });
});
