import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { evaluateChangeModel } from "../src/affected/model.ts";
import type { AffectedReceiptBlock } from "../src/affected/types.ts";
import { affectedConfig, memoryDiff } from "./support/changeModel.ts";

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

const PROJECTS = [project("core"), project("util"), project("app", { references: ["core"] })];
const GLOBS = [packageTests("core"), packageTests("util"), packageTests("app")];

const LIST = PROJECTS.map((declared) => declared.command as string[]);

const LEAF_TSCONFIG = `${JSON.stringify({ compilerOptions: { composite: true }, include: ["src/**/*.ts"] })}\n`;
const APP_TSCONFIG = `${JSON.stringify({
  compilerOptions: { composite: true },
  references: [{ path: "../core" }],
  include: ["src/**/*.ts"],
})}\n`;

const TREE: Record<string, string> = {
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
  typecheck: string[] | string[][] = projects.map((declared) => declared.command as string[]),
  root = "/repo",
): Promise<AffectedReceiptBlock> {
  const config = affectedConfig({ typecheck: { mode: "verified-projects", projects }, globs: GLOBS });
  (config.gates as { typecheck: unknown }).typecheck = typecheck;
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

describe("verified compiler-project typecheck scope", () => {
  test("a change to an independent project narrows to its own command; a changed project with a reference, a changed project another one references, or missing reference evidence runs the full typecheck", async () => {
    const independent = await modelFor("packages/util/src/u.ts");
    expect(independent.mode).toBe("affected");
    expect(independent.typecheckFallback).toBeNull();
    expect(typecheckArgvs(independent)).toEqual([tsrs("util")]);

    const reverseDependent = await modelFor("packages/core/src/a.ts");
    expect(reverseDependent.mode).toBe("affected");
    expect(typecheckArgvs(reverseDependent)).toEqual([]);
    expect(reverseDependent.typecheckFallback).toEqual({
      command: LIST,
      reason: `${GLOB_UNAVAILABLE}; compiler project app references changed compiler project core, so only the full typecheck compiles that edge`,
    });

    const referencing = await modelFor("packages/app/src/main.ts");
    expect(typecheckArgvs(referencing)).toEqual([]);
    expect(referencing.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; changed compiler project app references core, so only the full typecheck compiles that edge`,
    );

    const withoutEdgeEvidence = await modelFor("packages/core/src/a.ts", {
      "packages/app/tsconfig.json": `${JSON.stringify({ include: ["src/**/*.ts"] })}\n`,
    });
    expect(withoutEdgeEvidence.mode).toBe("affected");
    expect(typecheckArgvs(withoutEdgeEvidence)).toEqual([]);
    expect(withoutEdgeEvidence.typecheckFallback).toEqual({
      command: LIST,
      reason: `${GLOB_UNAVAILABLE}; compiler project app declares reference core, but packages/app/tsconfig.json does not reference it`,
    });
  });

  test("a project that is not composite may import another project's sources with no reference anywhere, so a change there runs the full typecheck", async () => {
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

  test("evaluateChangeModel narrows verified typecheck when gates.typecheck matches every declared project command", async () => {
    const narrowed = await modelFor("packages/util/src/u.ts", {}, PROJECTS, LIST);
    expect(narrowed.typecheckFallback).toBeNull();
    expect(typecheckArgvs(narrowed)).toEqual([tsrs("util")]);
  });

  test("evaluateChangeModel runs full typecheck when configured gates.typecheck adds, omits, or replaces a declared project command", async () => {
    const fullChecks: [string[] | string[][], string][] = [
      [FULL_TYPECHECK, "runs pnpm exec tsrs --noEmit, which is no declared compiler project's command"],
      [["pnpm", "exec", "tsrs", "-b"], "runs pnpm exec tsrs -b, which is no declared compiler project's command"],
      [
        [...LIST, tsrs("extra")],
        "runs pnpm exec tsrs --noEmit -p packages/extra/tsconfig.json, which is no declared compiler project's command",
      ],
      [
        [tsrs("core"), tsrs("util")],
        "never runs compiler project app's command pnpm exec tsrs --noEmit -p packages/app/tsconfig.json",
      ],
    ];
    for (const [typecheck, why] of fullChecks) {
      const model = await modelFor("packages/util/src/u.ts", {}, PROJECTS, typecheck);
      expect(typecheckArgvs(model)).toEqual([]);
      expect(model.typecheckFallback).toEqual({
        command: typecheck,
        reason: `${GLOB_UNAVAILABLE}; the configured typecheck ${why}`,
      });
    }
  });

  test("evaluateChangeModel accepts exact tsrs --noEmit -p/--project commands and rejects extra flags or non-tsrs launchers", async () => {
    const util = "packages/util/tsconfig.json";
    const shapedAs = (command: string[]) =>
      modelFor("packages/util/src/u.ts", {}, [
        project("core"),
        project("util", { command }),
        project("app", { references: ["core"] }),
      ]);
    for (const command of [
      ["tsrs", "--noEmit", "-p", util],
      ["pnpm", "exec", "tsrs", "--noEmit", "--project", util],
    ]) {
      expect(typecheckArgvs(await shapedAs(command)), command.join(" ")).toEqual([command]);
    }
    for (const command of [
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", util, "-b"],
      ["pnpm", "exec", "tsrs", "--noEmit", "--build", util],
      ["pnpm", "exec", "tsrs", "-p", util],
      ["tsrs", "--strict", "-p", util],
      ["pnpm", "exec", "tsc", "--noEmit", "-p", util],
      ["npx", "tsrs", "--noEmit", "-p", util],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json", "--project", util],
      ["pnpm", "exec", "tsrs", "--noEmit", "--composite", "false", "-p", util],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", util, "--outDir", "out"],
      ["pnpm", "exec", "tsrs", "--noEmit"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p"],
    ]) {
      const model = await shapedAs(command);
      expect(typecheckArgvs(model), command.join(" ")).toEqual([]);
      expect(model.typecheckFallback?.reason).toBe(
        `${GLOB_UNAVAILABLE}; compiler project util argv ${command.join(" ")} is not exactly tsrs --noEmit -p <config>, alone or after pnpm exec`,
      );
    }
  });

  test("a composite project still imports declaration and JSON files with no reference, so changing one runs the full typecheck", async () => {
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

  test("a project argv naming its tsconfig's directory narrows; an unreadable tsconfig, or one that is not strict JSON, falls back to the full typecheck", async () => {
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

  test("evaluateChangeModel requires external relative extends, include, files, and root tsconfig inputs to be declared inputs", async () => {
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

  test("evaluateChangeModel refuses narrowing for non-relative package extends even when listed in project inputs", async () => {
    const packageExtends = {
      "packages/util/tsconfig.json": `${JSON.stringify({ extends: ["./tsconfig.local.json", "@acme/tsconfig"] })}\n`,
      "packages/util/tsconfig.local.json": '{"compilerOptions":{"composite":true}}\n',
    };
    for (const inputs of [[], ["@acme/tsconfig"]]) {
      const model = await modelFor("packages/util/src/u.ts", packageExtends, [
        project("core"),
        project("util", { inputs }),
        project("app", { references: ["core"] }),
      ]);
      expect(typecheckArgvs(model)).toEqual([]);
      expect(model.typecheckFallback?.reason).toBe(
        `${GLOB_UNAVAILABLE}; packages/util/tsconfig.json extends @acme/tsconfig, which is not a relative path, so compiler project util's inherited options are not verified`,
      );
    }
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

  test("tracked outputs of any declared project, in its outDir, declarationDir, outFile or tsBuildInfoFile, are not proof, so the full typecheck runs", async () => {
    const coreWith = (compilerOptions: Record<string, unknown>) =>
      `${JSON.stringify({ compilerOptions: { composite: true, ...compilerOptions }, include: ["src/**/*.ts"] })}\n`;
    const untracked = await modelFor("packages/util/src/u.ts", {
      "packages/core/tsconfig.json": coreWith({
        outDir: "dist",
        declarationDir: "types",
        outFile: "out/bundle.js",
        tsBuildInfoFile: "cache/core.tsbuildinfo",
      }),
    });
    expect(untracked.typecheckFallback).toBeNull();
    expect(typecheckArgvs(untracked)).toEqual([tsrs("util")]);

    const outputs: [Record<string, unknown>, string, string][] = [
      [{ outDir: "dist" }, "packages/core/dist/a.d.ts", "outDir packages/core/dist"],
      [{ declarationDir: "types" }, "packages/core/types/a.d.ts", "declarationDir packages/core/types"],
      [{ outFile: "out/bundle.js" }, "packages/core/out/bundle.d.ts", "outFile packages/core/out/bundle.js"],
      [
        { tsBuildInfoFile: "cache/core.tsbuildinfo" },
        "packages/core/cache/core.tsbuildinfo",
        "tsBuildInfoFile packages/core/cache/core.tsbuildinfo",
      ],
      [{ tsBuildInfoFile: ".tsbuildinfo" }, "packages/core/.tsbuildinfo", "tsBuildInfoFile packages/core/.tsbuildinfo"],
    ];
    for (const [compilerOptions, output, where] of outputs) {
      const model = await modelFor("packages/util/src/u.ts", {
        "packages/core/tsconfig.json": coreWith(compilerOptions),
        [output]: "export declare const a: number;\n",
      });
      expect(typecheckArgvs(model), output).toEqual([]);
      expect(model.typecheckFallback?.reason).toBe(
        `${GLOB_UNAVAILABLE}; compiler project core has tracked output ${output} (${where}); generated outputs are not proof`,
      );
    }
  });

  test("evaluateChangeModel verifies relative-path extended tsconfigs for cyclic extends, outside inputs, composite override, missing files, and non-JSON syntax", async () => {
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
      [
        { compilerOptions: { composite: true }, include: [`\${configDir}/../shared/**/*.ts`] },
        "packages/shared/**/*.ts (include)",
      ],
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
  });

  test(`evaluateChangeModel resolves extended tsconfig output paths relative to the extended config unless prefixed with \${configDir}`, async () => {
    const json = (value: Record<string, unknown>) => `${JSON.stringify(value)}\n`;
    const sharedBase = (outDir: string) => ({
      "packages/core/tsconfig.json": json({ extends: "../../configs/tsconfig.base.json", include: ["src/**/*.ts"] }),
      "configs/tsconfig.base.json": json({ compilerOptions: { composite: true, outDir } }),
      "packages/core/dist/a.d.ts": "export declare const a: number;\n",
    });
    const sharedProjects = [
      project("core", { inputs: ["configs/**"] }),
      project("util"),
      project("app", { references: ["core"] }),
    ];
    const relativeOutDir = await modelFor("packages/util/src/u.ts", sharedBase("dist"), sharedProjects);
    expect(relativeOutDir.typecheckFallback).toBeNull();
    const ownDirOutDir = await modelFor("packages/util/src/u.ts", sharedBase(`\${configDir}/dist`), sharedProjects);
    expect(ownDirOutDir.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; compiler project core has tracked output packages/core/dist/a.d.ts (outDir packages/core/dist); generated outputs are not proof`,
    );
  });

  test("an output option in a config a project extends counts even where the project's own config overrides it, so tracked outputs there run the full typecheck", async () => {
    const json = (value: Record<string, unknown>) => `${JSON.stringify(value)}\n`;
    const model = await modelFor("packages/util/src/u.ts", {
      "packages/util/tsconfig.json": json({
        extends: "./tsconfig.base.json",
        compilerOptions: { outDir: "dist" },
        include: ["src/**/*.ts"],
      }),
      "packages/util/tsconfig.base.json": json({ compilerOptions: { composite: true, outDir: "lib" } }),
      "packages/util/lib/u.d.ts": "export declare const u: number;\n",
    });
    expect(typecheckArgvs(model)).toEqual([]);
    expect(model.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; compiler project util has tracked output packages/util/lib/u.d.ts (outDir packages/util/lib); generated outputs are not proof`,
    );
  });

  test("composite: true in a project's own config cannot hide composite: false in a config it extends, so the full typecheck runs", async () => {
    const json = (value: Record<string, unknown>) => `${JSON.stringify(value)}\n`;
    const model = await modelFor("packages/util/src/u.ts", {
      "packages/util/tsconfig.json": json({
        extends: "./tsconfig.base.json",
        compilerOptions: { composite: true },
        include: ["src/**/*.ts"],
      }),
      "packages/util/tsconfig.base.json": json({ compilerOptions: { composite: false } }),
    });
    expect(typecheckArgvs(model)).toEqual([]);
    expect(model.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; packages/util/tsconfig.json does not set compilerOptions.composite: true, so the compiler does not refuse an import outside compiler project util; an undeclared project edge is not proven absent`,
    );
  });

  test("declarations any declared project would emit beside its sources, and build info there, are outputs when tracked, so the full typecheck runs", async () => {
    const outputs: [string, string][] = [
      ["packages/core/src/a.ts", "packages/core/src/a.d.ts"],
      ["packages/core/src/view.tsx", "packages/core/src/view.d.ts"],
      ["packages/core/src/m.mts", "packages/core/src/m.d.mts"],
      ["packages/core/src/c.cts", "packages/core/src/c.d.cts"],
      ["packages/util/src/u.ts", "packages/util/src/u.d.ts"],
      ["packages/app/src/main.ts", "packages/app/tsconfig.tsbuildinfo"],
    ];
    for (const [source, output] of outputs) {
      const model = await modelFor("packages/util/src/u.ts", { [source]: "export const a = 1;\n", [output]: "x\n" });
      expect(typecheckArgvs(model), output).toEqual([]);
      const owner = output.split("/")[1];
      expect(model.typecheckFallback?.reason).toBe(
        `${GLOB_UNAVAILABLE}; compiler project ${owner} has tracked output ${output} (beside its sources); generated outputs are not proof`,
      );
    }

    const notOutputs = await modelFor("packages/util/src/u.ts", {
      "packages/core/src/a.json": "{}\n",
      "packages/util/src/env.d.ts": "declare const env: string;\n",
    });
    expect(notOutputs.typecheckFallback).toBeNull();
  });

  function createWorkingTreeOutputHelper() {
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
      return modelFor("packages/util/src/u.ts", coreOutDir, PROJECTS, LIST, root);
    };
    return { root, coreOutDir, withWorkingTree };
  }

  test("evaluateChangeModel falls back to full typecheck when untracked declarations or tsbuildinfo files exist in working-tree output directories", async () => {
    const { withWorkingTree } = createWorkingTreeOutputHelper();

    const noOutputs = await withWorkingTree([
      "packages/core/src/a.ts",
      "packages/core/src/env.d.ts",
      "packages/core/src/notes.md",
    ]);
    expect(noOutputs.typecheckFallback).toBeNull();

    const outputs: [string, string][] = [
      ["packages/core/dist/a.d.ts", "outDir packages/core/dist"],
      ["packages/core/src/a.d.ts", "beside its sources"],
      ["packages/core/tsconfig.tsbuildinfo", "beside its sources"],
      ["packages/util/tsconfig.tsbuildinfo", "beside its sources"],
    ];
    for (const [output, where] of outputs) {
      const model = await withWorkingTree([output]);
      expect(typecheckArgvs(model), output).toEqual([]);
      expect(model.typecheckFallback?.reason).toBe(
        `${GLOB_UNAVAILABLE}; compiler project ${output.split("/")[1]} has working-tree output ${output} (${where}); generated outputs are not proof`,
      );
    }
  });

  test("evaluateChangeModel finds no outputs in missing source directories (ENOENT) or behind a file at outDir (ENOTDIR), but fails closed on an unlistable symlink there (ELOOP)", async () => {
    const { root, coreOutDir, withWorkingTree } = createWorkingTreeOutputHelper();

    const fileAtOutDir = await withWorkingTree(["packages/core/dist"]);
    expect(fileAtOutDir.typecheckFallback).toBeNull();

    await withWorkingTree(["packages/core/src/a.ts"]);
    symlinkSync("dist", join(root, "packages/core/dist"));
    const unlistable = await modelFor("packages/util/src/u.ts", coreOutDir, PROJECTS, LIST, root);
    expect(typecheckArgvs(unlistable)).toEqual([]);
    expect(unlistable.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; cannot list packages/core/dist in the working tree (ELOOP), so compiler project core's outputs are not proven absent`,
    );
  });

  function createWorkspaceLinksHelper() {
    const root = mkdtempSync(join(tmpdir(), "superman-compiler-links-"));
    const outside = mkdtempSync(join(tmpdir(), "superman-compiler-outside-"));
    workingTrees.push(root, outside);
    const linked = async (links: [string, string][], dirs: string[] = []) => {
      rmSync(root, { recursive: true, force: true });
      for (const dir of ["packages/core/src", "packages/util/src", "packages/app/src", ...dirs]) {
        mkdirSync(join(root, dir), { recursive: true });
      }
      for (const [link, target] of links) {
        mkdirSync(dirname(join(root, link)), { recursive: true });
        symlinkSync(target, join(root, link));
      }
      return modelFor("packages/util/src/u.ts", {}, PROJECTS, LIST, root);
    };
    return { root, outside, linked };
  }

  test("evaluateChangeModel falls back to full typecheck when any resolved node_modules contains an in-repo workspace symlink or unlistable entry", async () => {
    const { linked } = createWorkspaceLinksHelper();
    const edge = (entry: string, target: string) =>
      `${GLOB_UNAVAILABLE}; ${entry} links to ${target}, inside the repository: a compiler project imports it by package name with no project reference and no TS6307, so an undeclared project edge is not proven absent`;

    for (const [link, target, reason] of [
      ["node_modules/@p/core", "../../packages/core", edge("node_modules/@p/core", "packages/core")],
      ["packages/app/node_modules/core", "../../core", edge("packages/app/node_modules/core", "packages/core")],
      ["packages/node_modules/@p/util", "../../util", edge("packages/node_modules/@p/util", "packages/util")],
      [
        "node_modules/gone",
        "../packages/missing",
        `${GLOB_UNAVAILABLE}; cannot resolve node_modules/gone in the working tree (ENOENT), so no workspace package link is proven absent`,
      ],
      [
        "node_modules",
        "node_modules",
        `${GLOB_UNAVAILABLE}; cannot list node_modules in the working tree (ELOOP), so no workspace package link is proven absent`,
      ],
      [
        "node_modules/@loop",
        "@loop",
        `${GLOB_UNAVAILABLE}; cannot list node_modules/@loop in the working tree (ELOOP), so no workspace package link is proven absent`,
      ],
    ]) {
      const model = await linked([[link, target]]);
      expect(typecheckArgvs(model), link).toEqual([]);
      expect(model.typecheckFallback?.reason, link).toBe(reason);
    }
  });

  test("evaluateChangeModel allows pnpm store links, external symlinks outside the repository, and stale links inside dot-cache directories", async () => {
    const { outside, linked } = createWorkspaceLinksHelper();
    const external = await linked(
      [
        ["node_modules/dep", ".pnpm/dep@1.0.0/node_modules/dep"],
        ["node_modules/ext", outside],
        ["node_modules/.cache/stale", "../gone"],
      ],
      ["node_modules/.pnpm/dep@1.0.0/node_modules/dep"],
    );
    expect(external.typecheckFallback).toBeNull();
    expect(typecheckArgvs(external)).toEqual([tsrs("util")]);
  });

  function createStorePeerLinkHelper() {
    const root = mkdtempSync(join(tmpdir(), "superman-compiler-store-"));
    workingTrees.push(root);
    for (const dir of ["packages/core/src", "packages/util/src", "packages/app/src"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    const store = "node_modules/.pnpm/ext@1.0.0/node_modules";
    mkdirSync(join(root, store, "ext"), { recursive: true });
    mkdirSync(join(root, store, "@p"), { recursive: true });
    symlinkSync("../../../../../packages/core", join(root, store, "@p/core"));
    mkdirSync(join(root, "packages/app/node_modules"), { recursive: true });
    symlinkSync(`../../../${store}/ext`, join(root, "packages/app/node_modules/ext"));
    return (files: Record<string, string>) => modelFor("packages/util/src/u.ts", files, PROJECTS, LIST, root);
  }

  test("evaluateChangeModel falls back to full typecheck when any lockfile or package.json declares a local package link or is unreadable", async () => {
    const declaring = createStorePeerLinkHelper();
    const local = (path: string, marker: string) =>
      `${GLOB_UNAVAILABLE}; ${path} declares a local package (${marker}): a compiler project can resolve it by package name through a link or copy at any depth of node_modules, with no project reference and no TS6307, so an undeclared project edge is not proven absent`;

    for (const [path, text, marker] of [
      [
        "pnpm-lock.yaml",
        "importers:\n  packages/app:\n    dependencies:\n      ext:\n        version: 1.0.0(@p/core@link:packages/core)\n",
        "link:",
      ],
      [
        "packages/app/pnpm-lock.yaml",
        "dependencies:\n  '@p/core':\n    specifier: workspace:*\n    version: link:../core\n",
        "link:",
      ],
      [
        "package-lock.json",
        '{"packages":{"node_modules/@p/core":{"resolved":"packages/core","link": true}}}\n',
        '"link": true',
      ],
      ["npm-shrinkwrap.json", '{"packages":{"node_modules/@p/core":{"link":true}}}\n', '"link":true'],
      ["yarn.lock", '"@p/core@workspace:packages/core":\n  version: 0.0.0-use.local\n', "workspace:"],
      ["bun.lock", '{"workspaces":{"packages/app":{"dependencies":{"@p/core":"workspace:*"}}}}\n', "workspace:"],
      ["packages/app/package.json", '{"dependencies":{"@p/core":"file:../core"}}\n', "file:"],
      ["packages/web/package.json", '{"dependenciesMeta":{"@p/core":{"injected":true}}}\n', "injected"],
    ]) {
      const model = await declaring({ [path]: text });
      expect(typecheckArgvs(model), path).toEqual([]);
      expect(model.typecheckFallback?.reason, path).toBe(local(path, marker));
    }

    const unreadable = await declaring({ "yarn.lock": undefined as unknown as string });
    expect(typecheckArgvs(unreadable)).toEqual([]);
    expect(unreadable.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; cannot read yarn.lock, so no local package dependency is proven absent`,
    );
  });

  test("evaluateChangeModel narrows cleanly when lockfiles and package.json declare only registry packages and non-manifest files mention workspace markers", async () => {
    const declaring = createStorePeerLinkHelper();
    const registryOnly = await declaring({
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "packages/util/package.json": '{"name":"@p/util","dependencies":{"left-pad":"^1.0.0"}}\n',
      "packages/util/src/u.ts": 'export const u = "workspace:*";\n',
      "packages/util/my-package.json": '{"dependencies":{"@p/core":"link:../core"}}\n',
    });
    expect(registryOnly.typecheckFallback).toBeNull();
    expect(typecheckArgvs(registryOnly)).toEqual([tsrs("util")]);
  });

  function createSourceSymlinkHelper() {
    const root = mkdtempSync(join(tmpdir(), "superman-compiler-symlinks-"));
    const outside = mkdtempSync(join(tmpdir(), "superman-compiler-outside-"));
    workingTrees.push(root, outside);
    const linkedTree = async (
      links: [string, string][],
      projects: Record<string, unknown>[] = PROJECTS,
      overrides: Record<string, string> = {},
    ) => {
      rmSync(root, { recursive: true, force: true });
      for (const dir of ["packages/core/src", "packages/util/src", "packages/app/src"]) {
        mkdirSync(join(root, dir), { recursive: true });
      }
      for (const [link, target] of links) {
        mkdirSync(dirname(join(root, link)), { recursive: true });
        symlinkSync(target, join(root, link));
      }
      const list = projects.map((declared) => declared.command as string[]);
      return modelFor("packages/util/src/u.ts", overrides, projects, list, root);
    };
    const followed = (link: string) =>
      `${GLOB_UNAVAILABLE}; ${link} is a symlink where a compiler project reads sources (its root, or a declared input outside it): the compiler reads what it links to with no project reference and no TS6307, so an undeclared project edge is not proven absent`;
    const sharing = (include: string, input: string): [Record<string, unknown>[], Record<string, string>] => [
      [project("core"), project("util", { inputs: [input] }), project("app", { references: ["core"] })],
      {
        "packages/util/tsconfig.json": `${JSON.stringify({ compilerOptions: { composite: true }, include: ["src/**/*.ts", include] })}\n`,
      },
    ];
    return { root, outside, linkedTree, followed, sharing };
  }

  test("evaluateChangeModel falls back to full typecheck when any symlink exists under a declared project root", async () => {
    const { outside, linkedTree, followed } = createSourceSymlinkHelper();
    for (const [link, target] of [
      ["packages/app/src/linked", "../../core/src"],
      ["packages/util/src/deep/er/u2.ts", "../../../../core/src/a.ts"],
      ["packages/core/notes", outside],
      ["packages/core/gone", "missing"],
      ["packages/app/src/node_modules/x", outside],
    ]) {
      const model = await linkedTree([[link, target]]);
      expect(typecheckArgvs(model), link).toEqual([]);
      expect(model.typecheckFallback?.reason, link).toBe(followed(link));
    }
  });

  test("evaluateChangeModel narrows despite symlinks in a project's top-level node_modules or .git, or a symlinked node_modules itself", async () => {
    const { outside, linkedTree } = createSourceSymlinkHelper();
    for (const links of [
      [
        ["packages/app/node_modules/ext", outside],
        ["packages/core/.git/hooks/pre-commit", outside],
      ],
      [["packages/app/node_modules", outside]],
    ] as [string, string][][]) {
      const unwalked = await linkedTree(links);
      expect(unwalked.typecheckFallback, links[0]?.[0]).toBeNull();
      expect(typecheckArgvs(unwalked)).toEqual([tsrs("util")]);
    }
  });

  test("evaluateChangeModel falls back to full typecheck when a symlink or workspace link sits under a declared external input", async () => {
    const { linkedTree, followed, sharing } = createSourceSymlinkHelper();
    const shared = sharing("../../shared/**/*.ts", "shared/**");
    for (const [link, target, reason] of [
      ["shared/linked", "../packages/core/src", followed("shared/linked")],
      [
        "shared/node_modules/@p/core",
        "../../../packages/core",
        `${GLOB_UNAVAILABLE}; shared/node_modules/@p/core links to packages/core, inside the repository: a compiler project imports it by package name with no project reference and no TS6307, so an undeclared project edge is not proven absent`,
      ],
      [
        "shared",
        "packages/core/src",
        `${GLOB_UNAVAILABLE}; shared resolves to packages/core/src through a symlink: the compiler reads what it links to with no project reference and no TS6307, so an undeclared project edge is not proven absent`,
      ],
    ]) {
      const model = await linkedTree([[link, target]], ...shared);
      expect(typecheckArgvs(model), link).toEqual([]);
      expect(model.typecheckFallback?.reason, link).toBe(reason);
    }
    const elsewhere = await linkedTree([["docs/linked", "../packages/core/src"]], ...shared);
    expect(elsewhere.typecheckFallback).toBeNull();
    expect(typecheckArgvs(elsewhere)).toEqual([tsrs("util")]);
  });

  test("evaluateChangeModel detects symlinks inside absolute declared inputs", async () => {
    const { root, outside, linkedTree, followed, sharing } = createSourceSymlinkHelper();
    mkdirSync(join(outside, "abs"));
    symlinkSync(root, join(outside, "abs/linked"));
    const absolute = await linkedTree([], ...sharing(`${outside}/abs/**/*.ts`, `${outside}/abs/**`));
    expect(typecheckArgvs(absolute)).toEqual([]);
    expect(absolute.typecheckFallback?.reason).toBe(followed(`${outside}/abs/linked`));
  });

  test("evaluateChangeModel falls back to full typecheck when a project root cannot be listed due to ENAMETOOLONG", async () => {
    const { linkedTree } = createSourceSymlinkHelper();
    const long = "d".repeat(300);
    const deep = {
      id: "deep",
      root: `packages/${long}`,
      match: [`packages/${long}/**`],
      command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/deep.json"],
    };
    const unlistable = await linkedTree([], [...PROJECTS, deep], {
      "packages/deep.json": `${JSON.stringify({ compilerOptions: { composite: true }, include: [`${long}/src/**/*.ts`] })}\n`,
    });
    expect(typecheckArgvs(unlistable)).toEqual([]);
    expect(unlistable.typecheckFallback?.reason).toBe(
      `${GLOB_UNAVAILABLE}; cannot list packages/${long} in the working tree (ENAMETOOLONG), so no symlink where a compiler project reads sources is proven absent`,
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

  const sharedUtilTestCommand = ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/util/tsconfig.test.json"];
  const sharedRootModel = (testConfig: Record<string, unknown>, testProject: Record<string, unknown> = {}) =>
    modelFor(
      "packages/util/src/u.ts",
      {
        "packages/util/tsconfig.test.json": `${JSON.stringify({ compilerOptions: { composite: true }, ...testConfig })}\n`,
      },
      [
        project("core"),
        project("util", { match: ["packages/util/src/**"] }),
        project("util-test", {
          root: "packages/util",
          match: ["packages/util/test/**"],
          command: sharedUtilTestCommand,
          ...testProject,
        }),
        project("app", { references: ["core"] }),
      ],
    );

  test("evaluateChangeModel falls back to full typecheck when another project's include or files covers a changed file outside its match and inputs", async () => {
    const skipped = `${GLOB_UNAVAILABLE}; compiler project util-test can compile changed packages/util/src/u.ts (include/files), which its match and inputs do not select, so a narrowed typecheck could skip it`;

    for (const testConfig of [
      { include: ["src/**/*.ts", "test/**/*.ts"] },
      { include: ["src", "test"] },
      { files: ["src/u.ts"] },
      {},
    ]) {
      const model = await sharedRootModel(testConfig);
      expect(typecheckArgvs(model), JSON.stringify(testConfig)).toEqual([]);
      expect(model.typecheckFallback?.reason, JSON.stringify(testConfig)).toBe(skipped);
    }
  });

  test("evaluateChangeModel narrows cleanly when another project only names rootDir or declares the shared source directory in inputs", async () => {
    const rootDirOnly = await sharedRootModel({
      include: ["test/**/*.ts"],
      compilerOptions: { composite: true, rootDir: "." },
    });
    expect(rootDirOnly.typecheckFallback).toBeNull();
    expect(typecheckArgvs(rootDirOnly)).toEqual([tsrs("util")]);
    const declaredInput = await sharedRootModel(
      { include: ["src/**/*.ts", "test/**/*.ts"] },
      { inputs: ["packages/util/src/**"] },
    );
    expect(declaredInput.typecheckFallback).toBeNull();
    expect(typecheckArgvs(declaredInput)).toEqual([tsrs("util"), sharedUtilTestCommand]);
  });

  test("edge cases of compiler evidence: a reference without a path, absolute inputs and root spelling", async () => {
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
    );
    expect(rootFilesOnly.typecheckFallback).toBeNull();
  });
});
