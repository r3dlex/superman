import { describe, expect, test } from "vitest";
import { classifyForceFullPath } from "../src/affected/forceFull.ts";
import { createHaskellProvider } from "../src/affected/haskell.ts";
import {
  isTrivialDefaultSetup,
  parseCabalFile,
  parseCabalProject,
  parseHaskellPragmas,
  parseStackYaml,
} from "../src/affected/haskellParsers.ts";
import type { RepoContext } from "../src/affected/types.ts";
import type { SupermanConfig } from "../src/config.ts";
import { configTemplate } from "../src/templates/config.ts";

const BASE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);

function makeConfig(
  options: { gatesTypecheck?: string[]; gatesTest?: string[]; affected?: Record<string, unknown> } = {},
): SupermanConfig {
  const parsed = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/haskell",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  const gates = parsed.gates as Record<string, unknown>;
  if (options.gatesTypecheck) gates.typecheck = options.gatesTypecheck;
  if (options.gatesTest) gates.test = options.gatesTest;
  parsed.affected = {
    enabled: true,
    providers: "auto",
    typecheck: { mode: "verified-projects" },
    global: [],
    links: [],
    globs: [],
    ignore: ["docs/**", ".scratch/**"],
    forceFull: [],
    ...options.affected,
  };
  return parsed as unknown as SupermanConfig;
}

function makeRepo(
  blobs: Record<string, string>,
  config: SupermanConfig = makeConfig({ gatesTypecheck: ["cabal", "build", "all"] }),
): RepoContext {
  return {
    root: "/virtual/haskell",
    config,
    baseFiles: Object.keys(blobs),
    candidateFiles: Object.keys(blobs),
    staged: false,
    readBlob: async (_rev: string, path: string) => blobs[path],
  };
}

function libCabal(name: string, extra = ""): string {
  return [
    "cabal-version: 3.0",
    `name: ${name}`,
    "version: 0.1.0.0",
    "build-type: Simple",
    "library",
    "  hs-source-dirs: src",
    "  build-depends: base >= 4.18",
    extra,
  ].join("\n");
}

function testedCabal(name: string, extra = ""): string {
  return [
    libCabal(name, extra),
    `test-suite ${name}-test`,
    "  type: exitcode-stdio-1.0",
    "  hs-source-dirs: test",
    "  main-is: Spec.hs",
    `  build-depends: base, ${name}`,
  ].join("\n");
}

describe("Adversarial review regressions — Blocking Findings 1–8 and polish", () => {
  test("Finding 1: unqualified build-tools, build-type Custom, custom Setup.hs, -I/-L flags, and Backpack signatures fail closed; workspace-wide TH/CPP conservatively selects hazardous packages and falls back typecheck", async () => {
    const provider = createHaskellProvider();

    expect(() => parseCabalFile(testedCabal("web", "  build-tools: mygen >= 0.1"), "packages/web/web.cabal")).toThrow(
      /build-tools/u,
    );

    expect(() =>
      parseCabalFile(
        testedCabal("core").replace("build-type: Simple", "build-type: Custom"),
        "packages/core/core.cabal",
      ),
    ).toThrow(/build-type/u);

    expect(() => parseCabalFile(testedCabal("web", "  cpp-options: -I../assets/include"), "web.cabal")).toThrow(
      /include\/lib|external/u,
    );
    expect(() => parseCabalFile(testedCabal("web", "  cc-options: -I../inc"), "web.cabal")).toThrow(
      /include\/lib|external/u,
    );
    expect(() => parseCabalFile(testedCabal("web", "  ld-options: -L../native"), "web.cabal")).toThrow(
      /include\/lib|external/u,
    );
    expect(() => parseCabalFile(testedCabal("web", "  ghc-options: -I../inc"), "web.cabal")).toThrow(
      /include\/lib|external/u,
    );
    expect(() => parseCabalFile(testedCabal("web", "  ghc-options: -optP-I../inc"), "web.cabal")).toThrow(
      /include\/lib|external/u,
    );

    expect(() => parseCabalFile(testedCabal("web", "  signatures: Str"), "web.cabal")).toThrow(/signatures/u);

    const customSetupBlobs = {
      "cabal.project": "packages: packages/*\n",
      "packages/core/core.cabal": testedCabal("core"),
      "packages/core/Setup.hs": "import Distribution.Simple\nmain = defaultMainWithHooks simpleUserHooks\n",
      "packages/core/src/Core.hs": "module Core where\n",
    };
    await expect(
      provider.affected({
        changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo(customSetupBlobs),
      }),
    ).rejects.toThrow(/Setup\.hs/u);

    const crossHazardBlobs = {
      "cabal.project": "packages: packages/*\n",
      "packages/assets/assets.cabal": testedCabal("assets"),
      "packages/assets/data/schema.txt": "v1\n",
      "packages/web/web.cabal": testedCabal("web", "  default-extensions: TemplateHaskell"),
      "packages/web/src/Web.hs": "module Web where\n",
      "packages/web-ui/web-ui.cabal": testedCabal("web-ui", "  build-depends: base, web"),
      "packages/web-ui/src/Ui.hs": "module Ui where\n",
      "packages/clean/clean.cabal": testedCabal("clean"),
      "packages/clean/src/Clean.hs": "module Clean where\n",
    };
    const crossOut = await provider.affected({
      changed: [{ path: "packages/assets/data/schema.txt", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo(crossHazardBlobs),
    });
    expect(crossOut.targets.map((t: { id: string }) => t.id)).toEqual([
      "haskell:assets",
      "haskell:web",
      "haskell:web-ui",
    ]);
    expect(crossOut.typecheckGraph.status).toBe("unavailable");
    expect(crossOut.typecheckGraph.reason).toContain("TemplateHaskell");
  });

  test("Finding 2: brace stanzas with colons, Cabal 1.x flat fields, mid-line -- options, and spaceless cabal.project directives", () => {
    expect(() => parseCabalFile("name: web\nlibrary { build-depends: base, core }\n", "web.cabal")).toThrow(/brace/u);
    expect(() =>
      parseCabalFile("name: web\nlibrary { hs-source-dirs: src\n  build-depends: base, core\n}\n", "web.cabal"),
    ).toThrow(/brace/u);
    expect(() => parseCabalFile("name: web\nlibrary\n  { build-depends: core }\n", "web.cabal")).toThrow(
      /brace|malformed/u,
    );
    expect(() =>
      parseCabalFile(
        "name: web\nlibrary\n  if flag(x)\n    build-depends: base\n  else{ build-depends: core }\n",
        "web.cabal",
      ),
    ).toThrow(/brace/u);

    const flat = parseCabalFile(
      "name: legacy\nversion: 0.1\nbuild-depends: base, core >= 0.1\nhs-source-dirs: src\n",
      "legacy.cabal",
    );
    expect(flat.buildDepends).toEqual(["base", "core"]);
    expect(flat.sourcePaths).toEqual(["src"]);
    expect(() => parseCabalFile("name: legacy\nhs-source-dirs: ../escape\n", "legacy.cabal")).toThrow(/escaping/u);

    const optParsed = parseCabalFile(
      [
        "name: opts",
        "library",
        "  ghc-options: -optl --as-needed -XTemplateHaskell",
        "  cpp-options: --traditional -DFOO",
        "  build-depends: base",
      ].join("\n"),
      "opts.cabal",
    );
    expect(optParsed.unresolvedReasons).toContain(
      "ghc-options enables -XTemplateHaskell (unmodeled compile-time/generated inputs)",
    );
    expect(optParsed.unresolvedReasons).toContain("sets cpp-options (unresolved preprocessor condition)");

    expect(() => parseCabalProject("if(os(linux))\n  packages: .\n")).toThrow(/conditional/u);
    expect(() => parseCabalProject("packages: .\nsource-repository-package{\n  type: git\n}\n")).toThrow(
      /source-repository-package|brace/u,
    );
  });

  test("Finding 3: cabal.project glob hpack-only packages, committed cabal.project.local, and workspace ghc-options", async () => {
    const provider = createHaskellProvider();

    const hpackSiblingBlobs = {
      "cabal.project": "packages:\n  packages/*\n",
      "packages/core/core.cabal": testedCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
      "packages/web/package.yaml": "name: web\ndependencies:\n  - core\n",
      "packages/web/src/Web.hs": "module Web where\n",
    };
    await expect(
      provider.affected({
        changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo(hpackSiblingBlobs),
      }),
    ).rejects.toThrow(/package\.yaml \(hpack\)/u);

    const localOverrideBlobs = {
      "cabal.project": "packages:\n  packages/core\n",
      "cabal.project.local": "packages:\n  packages/extra\npackage *\n  ghc-options: -fplugin=MyPlugin\n",
      "packages/core/core.cabal": testedCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
      "packages/extra/extra.cabal": testedCabal("extra", "  build-depends: base, core"),
      "packages/extra/src/Extra.hs": "module Extra where\n",
    };
    const localOut = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo(localOverrideBlobs),
    });
    expect(localOut.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:core", "haskell:extra"]);
    expect(localOut.typecheckGraph.status).toBe("unavailable");
    expect(localOut.typecheckGraph.reason).toContain("-fplugin=MyPlugin");

    const stackGhcBlobs = {
      "stack.yaml":
        'resolver: lts-22.28\npackages:\n  - packages/core\nghc-options:\n  "$locals": -Wall -XTemplateHaskell\n',
      "packages/core/core.cabal": testedCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
    };
    const stackOut = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo(stackGhcBlobs, makeConfig({ gatesTypecheck: ["stack", "build", "--test", "--no-run-tests"] })),
    });
    expect(stackOut.typecheckGraph.status).toBe("unavailable");
    expect(stackOut.typecheckGraph.reason).toContain("-XTemplateHaskell");
  });

  test("Finding 4: stack.yaml quoted top-level keys and empty/single-quote scalars fail closed", () => {
    expect(() => parseStackYaml('"packages":\n  - .\n"extra-deps":\n  - ../vendor/foo\n')).toThrow(/non-Hackage/u);
    expect(() => parseStackYaml("'resolver': custom.yaml\npackages:\n  - .\n")).toThrow(/custom stack\.yaml resolver/u);
    expect(() => parseStackYaml('"snapshot": custom.yml\npackages:\n  - .\n')).toThrow(/custom stack\.yaml snapshot/u);
    expect(() => parseStackYaml('packages:\n  - "\n')).toThrow(/unclosed YAML quote/u);
    expect(() => parseStackYaml("packages:\n  - '\n")).toThrow(/unclosed YAML quote/u);
    expect(() => parseStackYaml('packages:\n  - ""\n')).toThrow(/empty YAML item/u);
    expect(() => parseStackYaml("packages:\n  - ''\n")).toThrow(/empty YAML item/u);
  });

  test("Finding 5: Stack preserves --bench --no-run-benchmarks and polyglot root TS project cannot hijack Haskell typecheck", async () => {
    const provider = createHaskellProvider();
    const stackBlobs = {
      "stack.yaml": "resolver: lts-22.28\npackages:\n  - packages/core\n",
      "packages/core/core.cabal": testedCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
    };
    const benchOut = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo(
        stackBlobs,
        makeConfig({
          gatesTypecheck: ["stack", "build", "--test", "--no-run-tests", "--bench", "--no-run-benchmarks"],
        }),
      ),
    });
    expect(benchOut.typecheckGraph.status).toBe("verified");
    expect(benchOut.targets[0]?.commands.typecheck).toEqual([
      "stack",
      "build",
      "core",
      "--test",
      "--no-run-tests",
      "--bench",
      "--no-run-benchmarks",
    ]);

    const polyglotBlobs = {
      "solo.cabal": testedCabal("solo"),
      "src/Solo.hs": "module Solo where\n",
    };
    const polyglotCfg = makeConfig({
      gatesTypecheck: ["pnpm", "exec", "tsrs", "--noEmit"],
      affected: {
        typecheck: {
          mode: "verified-projects",
          projects: [
            { id: "ts-root", root: ".", match: ["src/**/*.ts"], command: ["pnpm", "exec", "tsrs", "--noEmit"] },
          ],
        },
      },
    });
    const polyOut = await provider.affected({
      changed: [{ path: "src/Solo.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo(polyglotBlobs, polyglotCfg),
    });
    expect(polyOut.typecheckGraph.status).toBe("unavailable");
    expect(polyOut.targets[0]?.commands.typecheck).toBeUndefined();
  });

  test("Finding 6: validateNoNestedSourceOverlap rejects wildcards and dot overlapping nested package, and extra-lib-dirs / main-is reject escaping paths", async () => {
    const provider = createHaskellProvider();
    expect(() => parseCabalFile(testedCabal("a", "  extra-lib-dirs: ../native"), "a.cabal")).toThrow(/escaping path/u);
    expect(() =>
      parseCabalFile("name: a\nexecutable a-exe\n  main-is: ../shared/Main.hs\n  build-depends: base\n", "a.cabal"),
    ).toThrow(/escaping path/u);

    const globOverlap = {
      "cabal.project": "packages:\n  packages/core\n  packages/core/subpkg\n",
      "packages/core/core.cabal": `extra-source-files: **/*.txt\n${testedCabal("core")}`,
      "packages/core/subpkg/subpkg.cabal": testedCabal("subpkg"),
    };
    await expect(
      provider.affected({
        changed: [],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo(globOverlap),
      }),
    ).rejects.toThrow(/overlapping nested package|nested package/u);

    const dotOverlap = {
      "cabal.project": "packages:\n  packages/core\n  packages/core/subpkg\n",
      "packages/core/core.cabal": testedCabal("core").replace("hs-source-dirs: src", "hs-source-dirs: ."),
      "packages/core/subpkg/subpkg.cabal": testedCabal("subpkg"),
    };
    await expect(
      provider.affected({
        changed: [],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo(dotOverlap),
      }),
    ).rejects.toThrow(/overlapping nested package|nested package/u);
  });

  test("Finding 7: library-only packages without test-suite omit commands.test while keeping verified typecheck and downstream test targets", async () => {
    const provider = createHaskellProvider();
    const blobs = {
      "cabal.project": "packages: packages/*\n",
      "packages/core/core.cabal": libCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
      "packages/web/web.cabal": testedCabal("web", "  build-depends: base, core"),
      "packages/web/src/Web.hs": "module Web where\n",
    };
    const out = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo(blobs),
    });
    expect(out.typecheckGraph.status).toBe("verified");
    const core = out.targets.find((t: { id: string }) => t.id === "haskell:core");
    const web = out.targets.find((t: { id: string }) => t.id === "haskell:web");
    expect(core?.commands.test).toBeUndefined();
    expect(core?.commands.typecheck).toEqual(["cabal", "build", "core", "--enable-tests", "--enable-benchmarks"]);
    expect(web?.commands.test).toEqual(["cabal", "test", "web"]);
    expect(web?.commands.typecheck).toEqual(["cabal", "build", "web", "--enable-tests", "--enable-benchmarks"]);
  });

  test("Finding 8: source-level LANGUAGE and OPTIONS_GHC pragmas in .hs/.lhs files trigger conservative selection / fallback / fail-closed", async () => {
    const provider = createHaskellProvider();

    const thHsBlobs = {
      "cabal.project": "packages: packages/*\n",
      "packages/core/core.cabal": testedCabal("core"),
      "packages/core/src/Core.hs": "{-# LANGUAGE TemplateHaskell #-}\nmodule Core where\n",
    };
    const thOut = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo(thHsBlobs),
    });
    expect(thOut.typecheckGraph.status).toBe("unavailable");
    expect(thOut.typecheckGraph.reason).toContain("TemplateHaskell");

    const lhsBlobs = {
      "cabal.project": "packages: packages/*\n",
      "packages/core/core.cabal": testedCabal("core"),
      "packages/core/test/Spec.lhs": "> {-# OPTIONS_GHC -F -pgmF hspec-discover #-}\n> module Main where\n",
    };
    const lhsOut = await provider.affected({
      changed: [{ path: "packages/core/test/Spec.lhs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo(lhsBlobs),
    });
    expect(lhsOut.typecheckGraph.status).toBe("unavailable");
    expect(lhsOut.typecheckGraph.reason).toContain("-pgmF");

    const incHsBlobs = {
      "cabal.project": "packages: packages/*\n",
      "packages/core/core.cabal": testedCabal("core"),
      "packages/core/src/Core.hs": "{-# OPTIONS_GHC -I../inc #-}\nmodule Core where\n",
    };
    await expect(
      provider.affected({
        changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo(incHsBlobs),
      }),
    ).rejects.toThrow(/include\/lib|external/u);
  });

  test("Polish: cabal.project-ci forces full as root-build and Setup.hs infix --> is not stripped as a comment", () => {
    const cfg = makeConfig();
    expect(classifyForceFullPath("cabal.project-ci", cfg)).toMatchObject({ group: "root-build" });
    expect(isTrivialDefaultSetup("import Distribution.Simple\nmain = defaultMain --> extra\n")).toBe(false);
    expect(isTrivialDefaultSetup("--> operator\nimport Distribution.Simple\nmain = defaultMain\n")).toBe(false);
  });
});

describe("Round-2 adversarial review regressions — Blocking Findings B1–B4", () => {
  test("B1: source lexer, literate code blocks, INCLUDE/#include, extended source/preprocessor exts, and GHC flags", async () => {
    const provider = createHaskellProvider();

    for (const ppFile of [
      "packages/core/src/Bind.hsc",
      "packages/core/src/Bind.HSC",
      "packages/core/src/FFI.chs",
      "packages/core/src/Lexer.x",
      "packages/core/src/Parser.y",
      "packages/core/src/Parser.ly",
      "packages/core/src/Pre.cpphs",
    ]) {
      const ppBlobs = {
        "cabal.project": "packages: packages/*\n",
        "packages/core/core.cabal": testedCabal("core"),
        [ppFile]: "-- preprocessor input\n",
      };
      await expect(
        provider.affected({
          changed: [{ path: ppFile, status: "M" }],
          base: BASE_SHA,
          head: HEAD_SHA,
          repo: makeRepo(ppBlobs),
        }),
      ).rejects.toThrow(/preprocessor/u);
    }

    for (const [extFile, body] of [
      ["packages/core/src/A.hs-boot", "{-# LANGUAGE TemplateHaskell #-}\nmodule A where\n"],
      ["packages/core/src/B.lhs-boot", "> {-# LANGUAGE CPP #-}\n> module B where\n"],
      ["packages/core/src/C.hsig", "{-# OPTIONS_GHC -pgmP mypp #-}\nsignature C where\n"],
      ["packages/core/src/D.lhsig", "\\begin{code}\n{-# OPTIONS_GHC -optF -foo #-}\n\\end{code}\n"],
      ["packages/core/src/Upper.HS", "{-# LANGUAGE QuasiQuotes #-}\nmodule Upper where\n"],
      ["packages/core/src/UpperLit.LHS", "> {-# OPTIONS_GHC -plugin-package myplug #-}\n> module UpperLit where\n"],
    ] as const) {
      const extBlobs = {
        "cabal.project": "packages: packages/*\n",
        "packages/core/core.cabal": testedCabal("core"),
        [extFile]: body,
      };
      const out = await provider.affected({
        changed: [{ path: extFile, status: "M" }],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo(extBlobs),
      });
      expect(out.typecheckGraph.status).toBe("unavailable");
    }

    const lexClean = [
      "'a'",
      's1 = "{-# LANGUAGE CPP #-}"',
      's2 = "escaped \\" {-# LANGUAGE TemplateHaskell #-}"',
      "c1 = '\"'",
      "c2 = '\\''",
      "c3 = '{'",
      "c4 = '\\n'",
      "-- inline {-# LANGUAGE CPP #-}",
      "{- outer {- inner -} {-# LANGUAGE TemplateHaskell #-} -}",
      "{-{--}-}",
      "module Clean where",
      '  # include "local.h"',
      "#include <MachDeps.h>",
      "trailing = 1 --",
    ].join("\n");
    const cleanOut = await provider.affected({
      changed: [{ path: "packages/core/src/Clean.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({
        "cabal.project": "packages: packages/*\n",
        "packages/core/core.cabal": testedCabal("core"),
        "packages/core/src/Clean.hs": lexClean,
        "packages/core/src/Prose.lhs": "Prose mentions {-# LANGUAGE CPP #-} safely.\n> module Prose where\n",
        "outside/Unclaimed.hsc": "-- unclaimed preprocessor outside packages\n",
      }),
    });
    expect(cleanOut.typecheckGraph.status).toBe("verified");

    const lexTricky = [
      's = "ok\\\\"',
      "foo' = 1",
      "bar = 'True",
      "baz = ''Int",
      "x = a --> {-#LANGUAGE{-nested{-deep-}comment-}TemplateHaskell#-} -- trailing comment",
      "{-{--}-}{-#{-c-}LANGUAGE{-d-}CPP#-}",
      "module Tricky where",
    ].join("\n");
    const trickyOut = await provider.affected({
      changed: [{ path: "packages/core/src/Tricky.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({
        "cabal.project": "packages: packages/*\n",
        "packages/core/core.cabal": testedCabal("core"),
        "packages/core/src/Tricky.hs": lexTricky,
      }),
    });
    expect(trickyOut.typecheckGraph.status).toBe("unavailable");
    expect(trickyOut.typecheckGraph.reason).toContain("TemplateHaskell");
    expect(trickyOut.typecheckGraph.reason).toContain("CPP");

    for (const [badFile, badSrc, pattern] of [
      ["packages/core/src/Inc.hs", '{-# INCLUDE "ext.h" #-}\nmodule Inc where\n', /INCLUDE/u],
      ["packages/core/src/Esc.hs", '#include "../outside.h"\nmodule Esc where\n', /escaping/u],
      ["packages/core/src/Abs.hs", '#include "/etc/foo.h"\nmodule Abs where\n', /absolute/u],
      ["packages/core/src/Ang.hs", "#include <../outside.h>\nmodule Ang where\n", /escaping/u],
      ["packages/core/src/AngAbs.hs", "#include </abs/foo.h>\nmodule AngAbs where\n", /absolute/u],
      ["packages/core/src/Dyn.hs", "#include DYNAMIC_HEADER\nmodule Dyn where\n", /#include/u],
      ["packages/core/src/Unclosed.hs", "{- unclosed comment\nmodule U where\n", /unclosed Haskell block comment/u],
      ["packages/core/src/Unclosed.lhs", "\\begin{code}\nmodule U where\n", /unclosed \\begin\{code\}/u],
    ] as const) {
      await expect(
        provider.affected({
          changed: [{ path: badFile, status: "M" }],
          base: BASE_SHA,
          head: HEAD_SHA,
          repo: makeRepo({
            "cabal.project": "packages: packages/*\n",
            "packages/core/core.cabal": testedCabal("core"),
            [badFile]: badSrc,
          }),
        }),
      ).rejects.toThrow(pattern);
    }

    expect(parseCabalFile(testedCabal("ok", "  ghc-options: -i -Wall"), "ok.cabal").unresolvedReasons).toEqual([]);
    expect(() => parseCabalFile(testedCabal("bad", "  ghc-options: -i../shared"), "bad.cabal")).toThrow(
      /external include\/lib/u,
    );
    expect(() => parseCabalFile(testedCabal("bad", "  ghc-options: -isrc"), "bad.cabal")).toThrow(
      /external include\/lib/u,
    );
    expect(() => parseCabalFile(testedCabal("bad", "  ghc-options: -optc-include"), "bad.cabal")).toThrow(
      /external include\/lib/u,
    );
    const allNewHazards = parseCabalFile(
      testedCabal(
        "haz",
        "  ghc-options: -pgmP myp -pgmL myl -pgmc myc -pgml myld -optF -a -plugin-package p1 -plugin-package=p2 -fplugin-library=lib:Mod",
      ),
      "haz.cabal",
    );
    for (const tok of [
      "-pgmP",
      "-pgmL",
      "-pgmc",
      "-pgml",
      "-optF",
      "-plugin-package",
      "-plugin-package=p2",
      "-fplugin-library=lib:Mod",
    ]) {
      expect(allNewHazards.unresolvedReasons.some((r: string) => r.includes(tok))).toBe(true);
    }
  });

  test("B2: default hs-source-dirs '.', external option fields in cabal.project & .cabal, and Backpack mixins", async () => {
    const provider = createHaskellProvider();

    const unsetParentCabal = [
      "cabal-version: 3.0",
      "name: core",
      "version: 0.1.0.0",
      "build-type: Simple",
      "library",
      "  build-depends: base",
    ].join("\n");
    await expect(
      provider.affected({
        changed: [],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({
          "cabal.project": "packages:\n  packages/core\n  packages/core/subpkg\n",
          "packages/core/core.cabal": unsetParentCabal,
          "packages/core/subpkg/subpkg.cabal": testedCabal("subpkg"),
        }),
      }),
    ).rejects.toThrow(/overlapping nested package/u);

    const condParentCabal = [
      "cabal-version: 3.0",
      "name: core",
      "version: 0.1.0.0",
      "build-type: Simple",
      "library",
      "  if os(linux)",
      "    if flag(x)",
      "      hs-source-dirs: src",
      "    hs-source-dirs: alt",
      "  else",
      "    hs-source-dirs: other",
      "  hs-source-dirs:",
      "  build-depends: base",
    ].join("\n");
    await expect(
      provider.affected({
        changed: [],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({
          "cabal.project": "packages:\n  packages/core\n  packages/core/subpkg\n",
          "packages/core/core.cabal": condParentCabal,
          "packages/core/subpkg/subpkg.cabal": testedCabal("subpkg"),
        }),
      }),
    ).rejects.toThrow(/overlapping nested package/u);

    const condImportCabal = [
      "cabal-version: 3.0",
      "name: core",
      "version: 0.1.0.0",
      "build-type: Simple",
      "common leaf",
      "  hs-source-dirs: src",
      "common dirs",
      "  if flag(y)",
      "    import: leaf",
      "library",
      "  import: dirs",
      "  build-depends: base",
    ].join("\n");
    await expect(
      provider.affected({
        changed: [],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({
          "cabal.project": "packages:\n  packages/core\n  packages/core/subpkg\n",
          "packages/core/core.cabal": condImportCabal,
          "packages/core/subpkg/subpkg.cabal": testedCabal("subpkg"),
        }),
      }),
    ).rejects.toThrow(/overlapping nested package/u);

    const afterCondCabal = [
      "cabal-version: 3.0",
      "name: core",
      "version: 0.1.0.0",
      "build-type: Simple",
      "library",
      "  if flag(x)",
      "    build-depends: base",
      "  hs-source-dirs: src",
      "  build-depends: base",
    ].join("\n");
    const afterCondOut = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({
        "cabal.project": "packages:\n  packages/core\n  packages/core/subpkg\n",
        "packages/core/core.cabal": afterCondCabal,
        "packages/core/src/Core.hs": "module Core where\n",
        "packages/core/subpkg/subpkg.cabal": testedCabal("subpkg"),
      }),
    });
    expect(afterCondOut.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:core"]);

    const okCommonCabal = [
      "cabal-version: 3.0",
      "name: core",
      "version: 0.1.0.0",
      "build-type: Simple",
      "common base-dirs",
      "  hs-source-dirs: src",
      "common mid-dirs",
      "  import: base-dirs",
      "custom-setup",
      "  setup-depends: base, Cabal",
      "library",
      "  import: mid-dirs",
      "  build-depends: base",
    ].join("\n");
    const okNested = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({
        "cabal.project": "packages:\n  packages/core\n  packages/core/subpkg\n",
        "packages/core/core.cabal": okCommonCabal,
        "packages/core/src/Core.hs": "module Core where\n",
        "packages/core/subpkg/subpkg.cabal": testedCabal("subpkg"),
      }),
    });
    expect(okNested.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:core"]);

    await expect(
      provider.affected({
        changed: [],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({
          "cabal.project": "packages:\n  packages/core\n  packages/core/subpkg\n",
          "packages/core/core.cabal": "name: core\nversion: 0.1\nbuild-depends: base\n",
          "packages/core/subpkg/subpkg.cabal": testedCabal("subpkg"),
        }),
      }),
    ).rejects.toThrow(/overlapping nested package/u);

    expect(
      parseCabalProject("packages: .\npackage *\n  extra-include-dirs:\n  extra-lib-dirs:\n").packageEntries,
    ).toEqual([""]);
    expect(() => parseCabalProject("packages: .\npackage *\n  extra-include-dirs: ../inc\n")).toThrow(
      /extra-include-dirs/u,
    );
    expect(() => parseCabalProject("packages: .\npackage *\n  extra-lib-dirs: ../lib\n")).toThrow(/extra-lib-dirs/u);

    for (const opt of ["ghc-prof-options", "ghc-shared-options"]) {
      expect(parseCabalProject(`packages: .\npackage *\n  ${opt}: -XTemplateHaskell\n`).unresolvedReasons[0]).toContain(
        "-XTemplateHaskell",
      );
      expect(() => parseCabalProject(`packages: .\npackage *\n  ${opt}: -I../inc\n`)).toThrow(/external include\/lib/u);
      expect(parseCabalFile(testedCabal("p", `  ${opt}: -XTemplateHaskell`), "p.cabal").unresolvedReasons[0]).toContain(
        "-XTemplateHaskell",
      );
      expect(() => parseCabalFile(testedCabal("p", `  ${opt}: -i../inc`), "p.cabal")).toThrow(/external include\/lib/u);
    }
    for (const opt of ["cxx-options", "asm-options", "cmm-options"]) {
      expect(() => parseCabalProject(`packages: .\npackage *\n  ${opt}: -I../inc\n`)).toThrow(/external include\/lib/u);
      expect(() => parseCabalFile(testedCabal("p", `  ${opt}: -L../lib`), "p.cabal")).toThrow(/external include\/lib/u);
    }
    for (const opt of ["hsc2hs-options", "cpphs-options", "c2hs-options", "alex-options", "happy-options"]) {
      expect(parseCabalProject(`packages: .\npackage *\n  ${opt}:\n`).unresolvedReasons).toEqual([]);
      expect(parseCabalProject(`packages: .\npackage *\n  ${opt}: --flag\n`).unresolvedReasons).toContain(
        `cabal.project sets ${opt} (unresolved preprocessor condition)`,
      );
      expect(() => parseCabalProject(`packages: .\npackage *\n  ${opt}: -I../inc\n`)).toThrow(/external include\/lib/u);
      expect(parseCabalFile(testedCabal("p", `  ${opt}:`), "p.cabal").unresolvedReasons).toEqual([]);
      expect(parseCabalFile(testedCabal("p", `  ${opt}: --flag`), "p.cabal").unresolvedReasons).toContain(
        `sets ${opt} (unresolved preprocessor condition)`,
      );
      expect(() => parseCabalFile(testedCabal("p", `  ${opt}: -I../inc`), "p.cabal")).toThrow(/external include\/lib/u);
    }

    expect(parseCabalFile(testedCabal("m", "  mixins:"), "m.cabal").unresolvedReasons).toEqual([]);
    expect(() => parseCabalFile(testedCabal("m", "  mixins: base hiding (Prelude)"), "m.cabal")).toThrow(/mixins/u);
  });

  test("B3: parseStackYaml rejects merge keys, anchors/aliases, configure-options/extra-package-dbs, block scalars, and empty/multiline ghc-options", () => {
    expect(() => parseStackYaml("<<: *defaults\npackages:\n  - .\n")).toThrow(/merge key/u);
    expect(() => parseStackYaml("packages: &pkgs\n  - .\n")).toThrow(/anchor|alias/u);
    expect(() => parseStackYaml("packages: *pkgs\n")).toThrow(/anchor|alias/u);
    expect(() => parseStackYaml("flags: &f\npackages:\n  - .\n")).toThrow(/anchor|alias/u);
    expect(() => parseStackYaml("packages:\n  - .\nconfigure-options:\n  core:\n    - --flag\n")).toThrow(
      /configure-options/u,
    );
    expect(() => parseStackYaml("packages:\n  - .\nextra-package-dbs:\n  - ./db\n")).toThrow(/extra-package-dbs/u);
    for (const indicator of ["|", ">", "|-", ">+", "|2", ">-2"]) {
      expect(() =>
        parseStackYaml(`packages:\n  - .\nghc-options:\n  "$locals": ${indicator}\n    -XTemplateHaskell\n`),
      ).toThrow(/block scalar/u);
      expect(() => parseStackYaml(`resolver: ${indicator}\npackages:\n  - .\n`)).toThrow(/block scalar/u);
    }
    expect(() => parseStackYaml('packages:\n  - .\nghc-options:\n  "$locals":\n')).toThrow(/empty or multiline/u);
    expect(() => parseStackYaml('packages:\n  - .\nghc-options:\n  "$locals": -Wall\n    -fplugin=Foo:Bar\n')).toThrow(
      /multiline/u,
    );
    expect(() => parseStackYaml('packages:\n  - .\nghc-options:\n  <<: "-Wall"\n')).toThrow(/merge key/u);
    expect(() => parseStackYaml("packages:\n  - packages/core/CORE.CABAL\n")).toThrow(/package path/u);
    expect(() => parseStackYaml("resolver: custom.YAML\npackages:\n  - .\n")).toThrow(/custom stack.yaml resolver/u);
    expect(() => parseStackYaml("snapshot: custom.YML\npackages:\n  - .\n")).toThrow(/custom stack.yaml snapshot/u);

    const twoGhc = parseStackYaml(
      'packages:\n  - .\nghc-options:\n  "$locals": -Wall\nflags:\n  core:\n    dev: true\nghc-options:\n    "pkg:b": "-DX=1>0"\n',
    );
    expect(twoGhc.packageDirs).toEqual([""]);
    expect(twoGhc.unresolvedReasons).toEqual([]);
  });

  test("B4: Windows drive paths, case-colliding package dirs/manifests, and case-insensitive sentinels/extensions", async () => {
    const provider = createHaskellProvider();

    expect(parseCabalProject("packages: packages/a:b\n").packageEntries).toEqual(["packages/a:b"]);
    expect(() => parseCabalProject("packages: C:\\repo\\pkg\n")).toThrow(/absolute path outside repository/u);
    expect(() => parseCabalProject("packages: D:/repo/pkg\n")).toThrow(/absolute path outside repository/u);
    expect(() => parseStackYaml('packages:\n  - "C:rel\\\\pkg"\n')).toThrow(/absolute path outside repository/u);
    expect(() => parseCabalFile(testedCabal("w", "  hs-source-dirs: C:/src"), "w.cabal")).toThrow(
      /absolute path outside repository/u,
    );

    await expect(
      provider.affected({
        changed: [],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({
          "cabal.project": "packages:\n  packages/Core\n  packages/core\n",
          "packages/Core/a.cabal": testedCabal("alpha"),
          "packages/core/b.cabal": testedCabal("beta"),
        }),
      }),
    ).rejects.toThrow(/case-colliding Haskell package directory/u);

    await expect(
      provider.affected({
        changed: [],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({
          "cabal.project": "packages: .\n",
          "Cabal.Project": "packages: .\n",
          "a.cabal": testedCabal("a"),
        }),
      }),
    ).rejects.toThrow(/case-colliding Haskell manifest/u);

    await expect(
      provider.affected({
        changed: [],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({
          "cabal.project": "packages: .\n",
          "cabal.project.local": "-- a\n",
          "Cabal.Project.Local": "-- b\n",
          "a.cabal": testedCabal("a"),
        }),
      }),
    ).rejects.toThrow(/case-colliding Haskell manifest/u);

    await expect(
      provider.affected({
        changed: [],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({
          "cabal.project": "packages: packages/*\n",
          "packages/core/core.cabal": testedCabal("core"),
          "packages/web/Package.yaml": "name: web\n",
        }),
      }),
    ).rejects.toThrow(/package\.yaml \(hpack\)/u);

    await expect(
      provider.affected({
        changed: [],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({
          "cabal.project": "packages: .\n",
          "root.cabal": testedCabal("root"),
          "setup.hs": "import Distribution.Simple\nmain = defaultMainWithHooks simpleUserHooks\n",
        }),
      }),
    ).rejects.toThrow(/setup\.hs/u);

    await expect(
      provider.affected({
        changed: [],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({
          "cabal.project": "packages: packages/core\n",
          "packages/core/core.CABAL": testedCabal("core"),
          "packages/core/SETUP.LHS": "> custom\n",
          "packages/other/setup.hs": "custom in unrelated dir\n",
        }),
      }),
    ).rejects.toThrow(/SETUP\.LHS/u);

    await expect(
      provider.affected({
        changed: [],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({
          "cabal.project": "packages:\n  .\n  sub\n",
          "root.cabal": testedCabal("root", "  extra-source-files: SUB*"),
          "sub/sub.cabal": testedCabal("sub"),
        }),
      }),
    ).rejects.toThrow(/overlapping nested package/u);

    await expect(
      provider.affected({
        changed: [],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({
          "cabal.project": "packages:\n  .\n  packages/core\n",
          "root.cabal": testedCabal("root", "  hs-source-dirs: PACKAGES"),
          "packages/core/core.cabal": testedCabal("core"),
        }),
      }),
    ).rejects.toThrow(/containing nested package/u);

    const stackCaseOut = await provider.affected({
      changed: [{ path: "packages/CORE/src/Core.HS", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo(
        {
          "Stack.Yaml": "resolver: lts-22.28\npackages:\n  - packages/core\n",
          "packages/Core/core.CABAL": testedCabal("core"),
          "packages/CORE/src/Core.HS": "module Core where\n",
        },
        makeConfig({ gatesTypecheck: ["stack", "build", "--test", "--no-run-tests"] }),
      ),
    });
    expect(stackCaseOut.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:core"]);
    expect(stackCaseOut.targets[0]?.nonImportInputs).toEqual(["Stack.Yaml"]);
    expect(stackCaseOut.targets[0]?.commands.test).toEqual(["stack", "test", "core"]);

    const localCaseOut = await provider.affected({
      changed: [{ path: "packages/core/src/Core.HS", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({
        "Cabal.Project": "packages: packages/core\n",
        "Cabal.Project.Local": "packages: packages/extra\n",
        "packages/core/core.CABAL": testedCabal("core"),
        "packages/core/src/Core.HS": "module Core where\n",
        "packages/extra/extra.CABAL": testedCabal("extra", "  build-depends: base, core"),
        "packages/extra/src/Extra.hs": "module Extra where\n",
      }),
    });
    expect(localCaseOut.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:core", "haskell:extra"]);
    expect(localCaseOut.targets[0]?.nonImportInputs).toEqual(["Cabal.Project", "Cabal.Project.Local"]);
  });
});

describe("Wave-1 cross-review regressions — forceFull patterns, UTF-16 lexer indexing, string gaps, and unclosed strings", () => {
  test("forceFull classifies cabal.project*, *.freeze, stack.yaml(.lock), and hie.yaml without redundant patterns", () => {
    const cfg = makeConfig();
    expect(classifyForceFullPath("cabal.project", cfg)).toMatchObject({ group: "root-build" });
    expect(classifyForceFullPath("cabal.project.local", cfg)).toMatchObject({ group: "root-build" });
    expect(classifyForceFullPath("cabal.project-ci", cfg)).toMatchObject({ group: "root-build" });
    expect(classifyForceFullPath("cabal.project.freeze", cfg)).toMatchObject({ group: "lock-toolchain" });
    expect(classifyForceFullPath("custom.freeze", cfg)).toMatchObject({ group: "lock-toolchain" });
    expect(classifyForceFullPath("stack.yaml", cfg)).toMatchObject({ group: "root-build" });
    expect(classifyForceFullPath("stack.yaml.lock", cfg)).toMatchObject({ group: "lock-toolchain" });
    expect(classifyForceFullPath("hie.yaml", cfg)).toMatchObject({ group: "root-build" });
  });

  test("lexHaskellPragmas and findYamlColon stay UTF-16 synchronized after astral Unicode characters", async () => {
    expect(
      parseHaskellPragmas(
        ['s = "🚀"', "c = '\"'", "{-# LANGUAGE TemplateHaskell #-}", "module AstralStr where"].join("\n"),
        "src/AstralStr.hs",
      ),
    ).toEqual(["pragma enables TemplateHaskell (unmodeled compile-time/generated inputs)"]);

    expect(
      parseHaskellPragmas(
        ["-- 🚀 math 𝕏", "x = a --> {-# LANGUAGE TemplateHaskell #-}", "module AstralOp where"].join("\n"),
        "src/AstralOp.hs",
      ),
    ).toEqual(["pragma enables TemplateHaskell (unmodeled compile-time/generated inputs)"]);

    expect(
      parseHaskellPragmas(
        ["c = '🚀'{-# LANGUAGE TemplateHaskell #-}", "module AstralChar where"].join("\n"),
        "src/AstralChar.hs",
      ),
    ).toEqual(["pragma enables TemplateHaskell (unmodeled compile-time/generated inputs)"]);

    expect(
      parseHaskellPragmas(
        ["-- 🚀", 's = "🚀"', "c = '\"'", "d = '🚀'", "module CleanAstral where"].join("\n"),
        "src/CleanAstral.hs",
      ),
    ).toEqual([]);

    expect(parseStackYaml('packages:\n  - .\nghc-options:\n  "🚀": -XTemplateHaskell\n').unresolvedReasons).toEqual([
      "stack.yaml ghc-options enables -XTemplateHaskell (unmodeled compile-time/generated inputs)",
    ]);

    const provider = createHaskellProvider();
    const out = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({
        "cabal.project": "packages: packages/*\n",
        "packages/core/core.cabal": testedCabal("core"),
        "packages/core/src/Core.hs":
          '-- 🚀 comment\ns = "🚀"\nc = \'"\'\n{-# LANGUAGE TemplateHaskell #-}\nmodule Core where\n',
      }),
    });
    expect(out.typecheckGraph.status).toBe("unavailable");
    expect(out.typecheckGraph.reason).toContain("TemplateHaskell");
  });

  test("lexHaskellPragmas handles Haskell multi-line string gaps terminating before quote and fails closed on unclosed strings", async () => {
    expect(
      parseHaskellPragmas(
        ['s = "foo \\', '  \\"', "{-# LANGUAGE TemplateHaskell #-}", "module GapEnd where"].join("\n"),
        "src/GapEnd.hs",
      ),
    ).toEqual(["pragma enables TemplateHaskell (unmodeled compile-time/generated inputs)"]);

    expect(
      parseHaskellPragmas(
        ['s = "foo\\', '  \\"', "{-# LANGUAGE TemplateHaskell #-}", "module GapNoSpace where"].join("\n"),
        "src/GapNoSpace.hs",
      ),
    ).toEqual(["pragma enables TemplateHaskell (unmodeled compile-time/generated inputs)"]);

    expect(
      parseHaskellPragmas(
        ['s1 = "foo \\  \\"', 's2 = "a \\', "  \\\\", '  \\"', "{-# LANGUAGE CPP #-}", "module MultiGap where"].join(
          "\n",
        ),
        "src/MultiGap.hs",
      ),
    ).toEqual(["pragma enables CPP (unmodeled compile-time/generated inputs)"]);

    expect(
      parseHaskellPragmas(
        [
          's1 = "foo \\',
          '  \\bar {-# LANGUAGE TemplateHaskell #-}"',
          's2 = "foo \\',
          '  \\\\" {-# LANGUAGE CPP #-}"',
          "module CleanGap where",
        ].join("\n"),
        "src/CleanGap.hs",
      ),
    ).toEqual([]);

    expect(() => parseHaskellPragmas('s = "unclosed\nmodule Bad where\n', "src/UnclosedStr.hs")).toThrow(
      /unclosed Haskell string literal/u,
    );
    expect(() => parseHaskellPragmas('s = "unclosed\\', "src/UnclosedEsc.hs")).toThrow(
      /unclosed Haskell string literal/u,
    );
    expect(() => parseHaskellPragmas('s = "unclosed \\\n  ', "src/UnclosedGap.hs")).toThrow(
      /unclosed Haskell string literal/u,
    );
    expect(() => parseHaskellPragmas('s = "bad \\\n  x"\nmodule BadGap where\n', "src/BadGap.hs")).toThrow(
      /malformed Haskell string gap/u,
    );

    const provider = createHaskellProvider();
    const gapOut = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({
        "cabal.project": "packages: packages/*\n",
        "packages/core/core.cabal": testedCabal("core"),
        "packages/core/src/Core.hs": 's = "foo \\\n  \\"\n{-# LANGUAGE TemplateHaskell #-}\nmodule Core where\n',
      }),
    });
    expect(gapOut.typecheckGraph.status).toBe("unavailable");
    expect(gapOut.typecheckGraph.reason).toContain("TemplateHaskell");

    await expect(
      provider.affected({
        changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({
          "cabal.project": "packages: packages/*\n",
          "packages/core/core.cabal": testedCabal("core"),
          "packages/core/src/Core.hs": 's = "unclosed\nmodule Core where\n',
        }),
      }),
    ).rejects.toThrow(/unclosed Haskell string literal/u);
  });
});
