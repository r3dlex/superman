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
import { evaluateChangeModel } from "../src/affected/model.ts";
import type { ChangedFile, RepoContext } from "../src/affected/types.ts";
import type { SupermanConfig } from "../src/config.ts";
import { configTemplate } from "../src/templates/config.ts";

const BASE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);

function makeConfig(
  options: { gatesTypecheck?: string[]; gatesTest?: string[]; affected?: Record<string, unknown> | null } = {},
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
  if (options.affected === null) {
    delete parsed.affected;
  } else {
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
  }
  return parsed as unknown as SupermanConfig;
}

function makeRepo(params: {
  baseBlobs: Record<string, string>;
  headBlobs: Record<string, string>;
  config?: SupermanConfig;
  staged?: boolean;
  missingBlobs?: readonly string[];
}): RepoContext {
  const missing = new Set(params.missingBlobs ?? []);
  return {
    root: "/virtual/haskell",
    config: params.config ?? makeConfig({ gatesTypecheck: ["cabal", "build", "all"] }),
    baseFiles: Object.keys(params.baseBlobs),
    candidateFiles: Object.keys(params.headBlobs),
    staged: params.staged ?? false,
    readBlob: async (revision: string, path: string) => {
      if (missing.has(`${revision}:${path}`)) return undefined;
      if (revision === "" || revision === HEAD_SHA) return params.headBlobs[path];
      if (revision === BASE_SHA) return params.baseBlobs[path];
      return undefined;
    },
  };
}

function simpleCabal(name: string, extra = ""): string {
  return [
    "cabal-version: 3.0",
    `name: ${name}`,
    "version: 0.1.0.0",
    "build-type: Simple",
    "",
    "library",
    "  hs-source-dirs: src",
    "  build-depends: base >= 4.18",
    extra,
  ].join("\n");
}

function testedCabal(name: string, extra = ""): string {
  return [
    simpleCabal(name, extra),
    "",
    `test-suite ${name}-test`,
    "  type: exitcode-stdio-1.0",
    "  hs-source-dirs: test",
    "  main-is: Spec.hs",
    `  build-depends: base, ${name}`,
    "",
  ].join("\n");
}

describe("haskellParsers — cabal.project parsing and fail-closed rules", () => {
  test("parses single-line, multiline, quoted, optional-packages, comments, workspace options, and ignores unrelated stanzas", () => {
    const parsed = parseCabalProject(
      [
        "-- full line comment",
        "with-compiler: ghc-9.8",
        "package motif extra",
        "  ghc-options: -Wall -optc,-XCPP -Wl,-Lfoo",
        "  cc-options: -O2 -Wl,-Ibar",
        "  ld-options: -s -Wl,-Lbar",
        "  constraints: mypkg -I",
        "my-source-repository-package",
        "importx",
        'packages : ./packages/a, "packages/b -- name"',
        "  ",
        "  -- indented comment",
        "  packages/c--plain/",
        "  packages/d\\sub",
        "optional-packages: extra/one",
        "  extra/two",
      ].join("\n"),
    );
    expect(parsed.packageEntries).toEqual(["packages/a", "packages/b -- name", "packages/c--plain", "packages/d/sub"]);
    expect(parsed.optionalEntries).toEqual(["extra/one", "extra/two"]);
    expect(parsed.unresolvedReasons).toEqual([]);

    const rootDot = parseCabalProject("packages: .\n");
    expect(rootDot.packageEntries).toEqual([""]);
    expect(rootDot.optionalEntries).toEqual([]);

    const emptyAllowed = parseCabalProject(
      "-- overrides only\npackage *\n  cpp-options: -DFOO=1,-Ibar\n  ghc-options: -cpp -F\n",
      {
        allowEmptyPackages: true,
      },
    );
    expect(emptyAllowed.packageEntries).toEqual([]);
    expect(emptyAllowed.unresolvedReasons).toEqual([
      "cabal.project ghc-options enables -F (unmodeled compile-time/generated inputs)",
      "cabal.project ghc-options enables -cpp (unmodeled compile-time/generated inputs)",
      "cabal.project sets cpp-options (unresolved preprocessor condition)",
    ]);

    const noInlineOptional = parseCabalProject("packages:\n\n  packages/core\noptional-packages:\n\n  extra/opt\n");
    expect(noInlineOptional.packageEntries).toEqual(["packages/core"]);
    expect(noInlineOptional.optionalEntries).toEqual(["extra/opt"]);
  });

  test("rejects source-repository-package, import, conditionals, malformed fields, external flags, tabs, unclosed quotes, empty packages, remote/archive/escaping paths", () => {
    expect(() => parseCabalProject("  source-repository-package\n  type: git\n")).toThrow(/source-repository-package/u);
    expect(() => parseCabalProject("packages: .\nSOURCE-REPOSITORY-PACKAGE extra\n")).toThrow(
      /source-repository-package/u,
    );
    expect(() => parseCabalProject("  import: other.project\npackages: .\n")).toThrow(/import/u);
    expect(() => parseCabalProject(":packages\npackages: .\n")).toThrow(/malformed cabal.project field/u);
    expect(() => parseCabalProject("packages: .\npackage *\n  cpp-options: -I../inc\n")).toThrow(
      /external include\/lib flag/u,
    );
    expect(() => parseCabalProject("packages: .\npackage *\n  cc-options: -I../inc\n")).toThrow(
      /external include\/lib flag/u,
    );
    expect(() => parseCabalProject("packages: .\npackage *\n  ld-options: -L../lib\n")).toThrow(
      /external include\/lib flag/u,
    );
    expect(() => parseCabalProject("packages: .\npackage *\n  cpp-options: -include ../h.h\n")).toThrow(
      /external include\/lib flag/u,
    );
    expect(() => parseCabalProject("packages: .\npackage *\n  cpp-options: -include../h.h\n")).toThrow(
      /external include\/lib flag/u,
    );
    expect(() => parseCabalProject("packages: .\npackage * {\n")).toThrow(/brace/u);
    expect(() => parseCabalProject("packages: .\n}\n")).toThrow(/brace/u);
    expect(() => parseCabalProject("if os(linux)\n  packages: .\n")).toThrow(/conditional/u);
    expect(() => parseCabalProject("elif os(darwin)\n  packages: .\n")).toThrow(/conditional/u);
    expect(() => parseCabalProject("else\n  packages: .\n")).toThrow(/conditional/u);
    expect(() => parseCabalProject("packages:\n\tpackages/core\n")).toThrow(/tab indentation/u);
    expect(() => parseCabalProject('packages: "unclosed\n')).toThrow(/unclosed quote/u);
    expect(() => parseCabalProject("with-compiler: ghc-9.8\n")).toThrow(/no local packages/u);
    expect(() => parseCabalProject("packages: https://example.com/pkg.git\n")).toThrow(/remote or archive/u);
    expect(() => parseCabalProject("packages: vendor/foo.tar.gz\n")).toThrow(/remote or archive/u);
    expect(() => parseCabalProject("packages: /abs/pkg\n")).toThrow(/absolute path/u);
    expect(() => parseCabalProject("packages: ..\n")).toThrow(/escaping path/u);
    expect(() => parseCabalProject("packages: ../outside\n")).toThrow(/escaping path/u);
    expect(() => parseCabalProject("packages: a/../../outside\n")).toThrow(/escaping path/u);
  });
});

describe("haskellParsers — stack.yaml parsing and fail-closed rules", () => {
  test("parses block sequences (0-indent and indented), inline sequences, quotes, comments, and Hackage extra-deps", () => {
    const block = parseStackYaml(
      [
        "---",
        "# leading comment",
        "resolver: .yaml-lts-22.28 # comment",
        "work-dir: .stack-work/custom",
        "flags:",
        "  core:",
        "    debug: true",
        "packages :",
        "- 'packages/a #1' # quoted hash stays",
        '- "packages/b #2" # double-quoted hash stays',
        "  -   packages/c#3",
        '- packages/d"',
        "- packages/e'",
        "extra-deps:",
        "  - aeson-12.34.5",
        "  - text-2.1@rev:1",
        "  - foo-1.0@sha256:abc123,456",
        "ghc-options:",
        '  "$locals": -Wall -optc,-XCPP -Wl,-Lfoo',
        '  "pkg:a": -O1',
        "  'pkg:b':   '-O2'  ",
      ].join("\n"),
    );
    expect(block.packageDirs).toEqual(["packages/a #1", "packages/b #2", "packages/c#3", 'packages/d"', "packages/e'"]);
    expect(block.unresolvedReasons).toEqual([]);

    const stackSortedHazards = parseStackYaml(
      ["resolver: lts-22.28", "packages:", "  - packages/core", "ghc-options:", `  'pkg:b':   '-cpp -F'  `].join("\n"),
    );
    expect(stackSortedHazards.unresolvedReasons).toEqual([
      "stack.yaml ghc-options enables -F (unmodeled compile-time/generated inputs)",
      "stack.yaml ghc-options enables -cpp (unmodeled compile-time/generated inputs)",
    ]);

    const inline = parseStackYaml(
      "snapshot: nightly-2026-01-01\npackages: [ . , packages/web ]\nextra-deps: [ aeson-12.34 , text-2.1 ]\n",
    );
    expect(inline.packageDirs).toEqual(["", "packages/web"]);

    const emptyExtra = parseStackYaml("resolver: ghc-9.8.2\npackages: [packages/core]\nextra-deps: []\n");
    expect(emptyExtra.packageDirs).toEqual(["packages/core"]);
  });

  test("rejects multi-doc, malformed lines, custom snapshot/resolver, non-Hackage extra-deps, mappings, globs, and YAML anchors", () => {
    expect(() => parseStackYaml("---\n---\npackages:\n- .\n")).toThrow(/multi-document/u);
    expect(() => parseStackYaml("---\npackages:\n- .\n---\npackages:\n- .\n")).toThrow(/multi-document/u);
    expect(() => parseStackYaml("packages:\n- .\n---\n")).toThrow(/multi-document/u);
    expect(() => parseStackYaml("not-a-key-value\n")).toThrow(/malformed stack.yaml/u);
    expect(() => parseStackYaml(":leading-colon\n")).toThrow(/malformed stack.yaml/u);
    expect(() => parseStackYaml("packages:\n\t- .\n")).toThrow(/tab indentation/u);
    expect(() => parseStackYaml("packages: []\n")).toThrow(/no local packages/u);
    expect(() => parseStackYaml("packages: [   ]\n")).toThrow(/no local packages/u);
    expect(() => parseStackYaml("packages: [packages/core\n")).toThrow(/unclosed inline sequence/u);
    expect(() => parseStackYaml("packages: packages/core\n")).toThrow(/unsupported stack.yaml packages value/u);
    expect(() => parseStackYaml("packages:\n- .\nextra-deps: foo-1.0\n")).toThrow(/extra-deps value/u);
    expect(() => parseStackYaml("packages:\n- \n")).toThrow(/empty YAML item/u);
    expect(() => parseStackYaml('packages:\n- "unclosed\n')).toThrow(/unclosed YAML quote/u);
    expect(() => parseStackYaml("packages:\n- 'unclosed\n")).toThrow(/unclosed YAML quote/u);
    expect(() => parseStackYaml("packages:\n- { location: a }\n")).toThrow(/package mapping/u);
    expect(() => parseStackYaml("packages:\n- {foo\n")).toThrow(/unsupported YAML construct/u);
    expect(() => parseStackYaml("packages:\n- &anchor\n")).toThrow(/unsupported YAML construct/u);
    expect(() => parseStackYaml("packages:\n- *alias\n")).toThrow(/unsupported YAML construct/u);
    expect(() => parseStackYaml("packages:\n- location: ./foo\n")).toThrow(/package mapping/u);
    expect(() => parseStackYaml('packages:\n- a:b"\n')).toThrow(/package mapping/u);
    expect(() => parseStackYaml("packages:\n- a:b'\n")).toThrow(/package mapping/u);
    expect(() => parseStackYaml("packages:\n  location: ./foo\n")).toThrow(/nested stack.yaml packages mapping/u);
    expect(() => parseStackYaml("packages:\n- packages/*\n")).toThrow(/package path/u);
    expect(() => parseStackYaml("packages:\n- packages/?\n")).toThrow(/package path/u);
    expect(() => parseStackYaml("packages:\n- packages/core/core.cabal\n")).toThrow(/package path/u);
    expect(() => parseStackYaml("packages:\n- ../outside\n")).toThrow(/escaping path/u);
    expect(() => parseStackYaml("packages:\n- .\nextra-deps:\n- ./vendor/pkg\n")).toThrow(/non-Hackage/u);
    expect(() => parseStackYaml("packages:\n- .\nextra-deps:\n- ../vendor/pkg\n")).toThrow(/non-Hackage/u);
    expect(() => parseStackYaml("packages:\n- .\nextra-deps:\n- bad/foo-1.0\n")).toThrow(/non-Hackage/u);
    expect(() => parseStackYaml("packages:\n- .\nextra-deps:\n- foo-1.0/extra\n")).toThrow(/non-Hackage/u);
    expect(() => parseStackYaml("packages:\n- .\nextra-deps:\n- foo-1.0@a/b\n")).toThrow(/non-Hackage/u);
    expect(() => parseStackYaml("packages:\n- .\nextra-deps:\n- git: https://example.com/repo\n")).toThrow(
      /non-Hackage/u,
    );
    expect(() => parseStackYaml("packages:\n- .\nextra-deps:\n  git: https://example.com/repo\n")).toThrow(
      /nested stack.yaml extra-deps mapping/u,
    );
    expect(() => parseStackYaml("resolver:\n  url: https://example.com/s.yaml\npackages:\n- .\n")).toThrow(
      /custom stack.yaml resolver mapping/u,
    );
    expect(() => parseStackYaml("resolver: custom-snapshot.yaml\npackages:\n- .\n")).toThrow(
      /custom stack.yaml resolver/u,
    );
    expect(() => parseStackYaml("snapshot: custom.yml\npackages:\n- .\n")).toThrow(/custom stack.yaml snapshot/u);
    expect(() => parseStackYaml("resolver: https://example.com/lts.yaml\npackages:\n- .\n")).toThrow(
      /custom stack.yaml resolver/u,
    );
    expect(() => parseStackYaml("snapshot: dir/snap\npackages:\n- .\n")).toThrow(/custom stack.yaml snapshot/u);
    expect(() => parseStackYaml("packages:\n- .\nghc-options: { a: -Wall }\n")).toThrow(/ghc-options value/u);
    expect(() => parseStackYaml("packages:\n- .\nghc-options:\n  not-a-mapping\n")).toThrow(
      /malformed stack.yaml ghc-options/u,
    );
    expect(() => parseStackYaml("packages:\n- .\nghc-options:\n  : -Wall\n")).toThrow(
      /malformed stack.yaml ghc-options/u,
    );
    expect(() => parseStackYaml("packages:\n- .\nextra-include-dirs:\n- ../inc\n")).toThrow(/extra-include-dirs/u);
    expect(() => parseStackYaml("packages:\n- .\nextra-lib-dirs:\n- ../lib\n")).toThrow(/extra-lib-dirs/u);
  });
});

describe("haskellParsers — stack.yaml ghc-options entries", () => {
  test("a padded merge key is still rejected and the leading dashes are stripped from the key", () => {
    expect(() => parseStackYaml("resolver: lts-22.28\npackages:\n- .\nghc-options:\n  << : -Wall\n")).toThrow(
      /YAML merge key/u,
    );
    expect(
      parseStackYaml("resolver: lts-22.28\npackages:\n- .\nghc-options:\n  -Wall : -O2\n").unresolvedReasons,
    ).toEqual([]);
  });
});

describe("haskellParsers — .cabal and Setup.hs parsing", () => {
  test("parses all component types, transitive & diamond common imports, multiline build-depends, sublibs, conditionals, autogen-modules, extensions, and Setup.hs", () => {
    const cabal = [
      "cabal-version: 3.4",
      "name :   my-app",
      "version: 0.1.0.0",
      "build-type: Simple",
      "synopsis: -Item",
      "data-dir: mydata",
      "extra-source-files: README.md, data/a.txt",
      "description:",
      "  Multi-line description",
      "  .",
      "  continues safely.",
      "",
      "flag debug",
      "  description: Enable debug",
      "  default: False",
      "  build-depends: ignored-flag-dep",
      "  ignored-bare-line",
      "",
      "source-repository head",
      "  type: git",
      "  location: https://example.com/repo",
      "",
      "common  base-common",
      "  build-depends:",
      "    , z-dep:{sub-a, sub-b} >= 0.1",
      "    , base >= 4.18",
      "    , a-dep ( >= 1.0, < 2.0 ),",
      "",
      "common base-common",
      "  build-depends: dep-a2",
      "",
      "common mid-left",
      "  import: base-common",
      "  build-depends: dep-b",
      "",
      "common mid-right",
      "  import: base-common",
      "  build-depends: dep-c",
      "",
      "custom-setup",
      "  setup-depends: base, Cabal, dep-setup >= 0.1",
      "",
      "library",
      "  import: mid-left, mid-right",
      "  hs-source-dirs: src, lib",
      "  autogen-modules: Paths_my_app, PackageInfo_my_app",
      "  default-extensions: OverloadedStrings,NoCPP",
      "  ghc-options: -Wall -O2 -optc,-XCPP",
      "  cc-options: -O2 -Wl,-Ibar",
      "  ld-options: -s -Wl,-Lbar",
      "  build-tool-depends: codegen:gen >= 0.1",
      "  cpp-options:",
      "  build-tools:",
      "  if os(linux)",
      "    build-depends: dep-linux",
      "  elif os(darwin)",
      "    build-depends: dep-darwin",
      "  else",
      "    build-depends: dep-other",
      "",
      "library sub-lib",
      "  hs-source-dirs: sub",
      "  build-depends: base, dep-sub:inner",
      "",
      "benchmark app-bench",
      "  type: exitcode-stdio-1.0",
      "  hs-source-dirs: bench",
      "  build-depends: base, dep-bench",
      "",
      "foreign-library app-ffi",
      "  hs-source-dirs: ffi",
      "  build-depends: base, dep-ffi",
      "",
    ].join("\n");

    const parsed = parseCabalFile(cabal, "packages/my-app/my-app.cabal");
    expect(parsed.name).toBe("my-app");
    expect(parsed.buildDepends).toEqual([
      "Cabal",
      "a-dep",
      "base",
      "codegen",
      "dep-a2",
      "dep-b",
      "dep-bench",
      "dep-c",
      "dep-darwin",
      "dep-ffi",
      "dep-linux",
      "dep-other",
      "dep-setup",
      "dep-sub",
      "z-dep",
    ]);
    expect(parsed.sourcePaths).toEqual(["README.md", "bench", "data/a.txt", "ffi", "lib", "mydata", "src", "sub"]);
    expect(parsed.unresolvedReasons).toEqual([]);

    const unresolved = parseCabalFile(
      [
        "cabal-version: 3.0",
        "name: tricky",
        "build-type: Simple",
        "library",
        "  hs-source-dirs: src",
        "  default-extensions: OverloadedStrings,CPP",
        "  other-extensions: TemplateHaskell",
        "  extensions: QuasiQuotes",
        "  ghc-options: -XTemplateHaskellQuotes -cpp -F -pgmF=mypp -fplugin=My.Plug -fplugin Other.Plug -optP-DFOO -Wall",
        "  cpp-options: -DFOO=1,-Ibar",
        "  cc-options: -O2 -Wl,-Ibar",
        "  ld-options: -s -Wl,-Lbar",
        "  autogen-modules: Paths_tricky, CustomGenerated",
        "  build-depends: base",
      ].join("\n"),
      "tricky.cabal",
    );
    expect(unresolved.hasTestSuite).toBe(false);
    expect(unresolved.unresolvedReasons).toEqual([
      "declares unmodeled autogen-modules: CustomGenerated",
      "enables CPP (unmodeled compile-time/generated inputs)",
      "enables QuasiQuotes (unmodeled compile-time/generated inputs)",
      "enables TemplateHaskell (unmodeled compile-time/generated inputs)",
      "ghc-options enables -F (unmodeled compile-time/generated inputs)",
      "ghc-options enables -XTemplateHaskellQuotes (unmodeled compile-time/generated inputs)",
      "ghc-options enables -cpp (unmodeled compile-time/generated inputs)",
      "ghc-options enables -fplugin (unmodeled compile-time/generated inputs)",
      "ghc-options enables -fplugin=My.Plug (unmodeled compile-time/generated inputs)",
      "ghc-options enables -optP-DFOO (unmodeled compile-time/generated inputs)",
      "ghc-options enables -pgmF=mypp (unmodeled compile-time/generated inputs)",
      "sets cpp-options (unresolved preprocessor condition)",
    ]);

    const emptyBuildType = parseCabalFile("name: plain\nbuild-type:\nlibrary\n  build-depends: base\n", "plain.cabal");
    expect(emptyBuildType.unresolvedReasons).toEqual([]);

    expect(
      parseHaskellPragmas(
        [
          "-- comment with unclosed {-# LANGUAGE CPP",
          "{-# #-}",
          "{-# INLINE [1] foo #-}",
          `{-# RULES "r" foo '"' = bar #-}`,
          "{-# LANGUAGE Safe #-}",
          "CPP",
          "{-# LANGUAGE OverloadedStrings,TemplateHaskell #-}",
          "{-# OPTIONS_GHC -optc,-XCPP #-}",
          "{-# OPTIONS -XQuasiQuotes #-} -- trailing",
          "module M where",
        ].join("\n"),
        "src/M.hs",
      ),
    ).toEqual([
      "pragma OPTIONS_GHC enables -XQuasiQuotes (unmodeled compile-time/generated inputs)",
      "pragma enables TemplateHaskell (unmodeled compile-time/generated inputs)",
    ]);
    expect(parseHaskellPragmas("> -- {-# LANGUAGE TemplateHaskell\n> module Doc where\n", "src/Doc.lhs")).toEqual([]);
    expect(parseHaskellPragmas("\\begin{code}\n{-# OPTIONS_GHC -cpp #-}\n\\end{code}\n", "src/Doc.lhs")).toEqual([
      "pragma OPTIONS_GHC enables -cpp (unmodeled compile-time/generated inputs)",
    ]);
    expect(() => parseHaskellPragmas("{-# LANGUAGE CPP\nmodule Broken where\n", "src/Broken.hs")).toThrow(
      /unclosed Haskell pragma/u,
    );
    expect(() => parseHaskellPragmas("{-# OPTIONS_GHC -I../inc #-}\nmodule M where\n", "src/M.hs")).toThrow(
      /external include\/lib flag/u,
    );

    expect(isTrivialDefaultSetup("  import Distribution.Simple  \n  main = defaultMain  \n")).toBe(true);
    expect(
      isTrivialDefaultSetup(
        "--\n--- comment\n-- comment\nmodule Main (main) where\nimport Distribution.Simple\nmain :: IO ()\nmain = defaultMain\n",
      ),
    ).toBe(true);
    expect(isTrivialDefaultSetup("- 1\nimport Distribution.Simple\nmain = defaultMain\n")).toBe(false);
    expect(isTrivialDefaultSetup("import Distribution.Simple -- trailing\nmain = defaultMain\n")).toBe(false);
    expect(isTrivialDefaultSetup("module Main where\nimport Distribution.Simple\nmain = defaultMain\n")).toBe(true);
    expect(isTrivialDefaultSetup("import Distribution.Simple\n")).toBe(false);
    expect(isTrivialDefaultSetup("main = defaultMain\n")).toBe(false);
    expect(isTrivialDefaultSetup("import Distribution.Simple\nimport System.Process\nmain = defaultMain\n")).toBe(
      false,
    );
    expect(isTrivialDefaultSetup("{- block -}\nimport Distribution.Simple\nmain = defaultMain\n")).toBe(false);
    expect(isTrivialDefaultSetup("#include <x.h>\nimport Distribution.Simple\nmain = defaultMain\n")).toBe(false);
    expect(isTrivialDefaultSetup("import Distribution.Simple\nmain = defaultMainWithHooks simpleUserHooks\n")).toBe(
      false,
    );
  });

  test("rejects malformed .cabal files, bad names, brace syntax, unbalanced build-depends, unknown/cyclic common imports, and escaping paths", () => {
    expect(() => parseCabalFile("version: 0.1\n", "a.cabal")).toThrow(/missing package name/u);
    expect(() => parseCabalFile("name: bad name\n", "a.cabal")).toThrow(/invalid package name/u);
    expect(() => parseCabalFile("name: a\n:top-colon\n", "a.cabal")).toThrow(/unsupported cabal section/u);
    expect(() => parseCabalFile("name: a\ncommon\n  build-depends: base\n", "a.cabal")).toThrow(/unnamed common/u);
    expect(() => parseCabalFile("name: a\nunknown-section foo\n  build-depends: base\n", "a.cabal")).toThrow(
      /unsupported cabal section/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary {\n  build-depends: base\n}\n", "a.cabal")).toThrow(
      /brace-delimited cabal syntax/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary\n  if flag(x) {\n    build-depends: base\n  }\n", "a.cabal")).toThrow(
      /brace-delimited conditional/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary\n  else {\n    build-depends: base\n  }\n", "a.cabal")).toThrow(
      /brace-delimited conditional/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary\n  not-a-field\n", "a.cabal")).toThrow(/malformed cabal line/u);
    expect(() => parseCabalFile("name: a\nlibrary\n  other-if\n", "a.cabal")).toThrow(/malformed cabal line/u);
    expect(() => parseCabalFile("name: a\nlibrary\n  :leading-colon\n", "a.cabal")).toThrow(/malformed cabal line/u);
    expect(() => parseCabalFile("name: a\nlibrary\n\tbuild-depends: base\n", "a.cabal")).toThrow(/tab indentation/u);
    expect(() => parseCabalFile("name: a\nlibrary\n  build-depends: core:{a\n", "a.cabal")).toThrow(
      /unbalanced delimiter/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary\n  build-depends: core:a}\n", "a.cabal")).toThrow(
      /unbalanced delimiter/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary\n  build-depends: core:a}{b\n", "a.cabal")).toThrow(
      /unbalanced delimiter/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary\n  build-depends: core ( >= 1.0\n", "a.cabal")).toThrow(
      /unbalanced delimiter/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary\n  build-depends: core ) >= 1.0\n", "a.cabal")).toThrow(
      /unbalanced delimiter/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary\n  build-depends: core )( >= 1.0\n", "a.cabal")).toThrow(
      /unbalanced delimiter/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary\n  build-depends: >= 1.0\n", "a.cabal")).toThrow(
      /malformed build-depends entry/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary\n  import: nonexistent\n", "a.cabal")).toThrow(
      /unknown common stanza/u,
    );
    expect(() =>
      parseCabalFile("name: a\ncommon c1\n  import: c2\ncommon c2\n  import: c1\nlibrary\n  import: c1\n", "a.cabal"),
    ).toThrow(/cyclic common stanza import/u);
    expect(() => parseCabalFile("name: a\nextra-source-files: ../outside.txt\n", "a.cabal")).toThrow(/escaping path/u);
    expect(() => parseCabalFile("name: a\nlicense-file: ../LICENSE\n", "a.cabal")).toThrow(/escaping path/u);
    expect(() => parseCabalFile("name: a\nlibrary\n  { build-depends: core\n", "a.cabal")).toThrow(
      /brace-delimited cabal syntax/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary\n  }\n", "a.cabal")).toThrow(/brace-delimited cabal syntax/u);
    expect(() => parseCabalFile("name: a\nlibrary\n  include-dirs: ../inc\n", "a.cabal")).toThrow(/escaping path/u);
    expect(() => parseCabalFile("name: a\nlibrary\n  c-sources: /abs/file.c\n", "a.cabal")).toThrow(/absolute path/u);
    expect(() => parseCabalFile("name: a\nbuild-type: Configure\nlibrary\n  build-depends: base\n", "a.cabal")).toThrow(
      /unsupported build-type: Configure/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary\n  build-tools: happy\n", "a.cabal")).toThrow(
      /unqualified build-tools/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary\n  signatures: Foo.Sig\n", "a.cabal")).toThrow(
      /Backpack signatures/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary\n  cc-options: -I../inc\n", "a.cabal")).toThrow(
      /external include\/lib flag/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary\n  ld-options: -L../lib\n", "a.cabal")).toThrow(
      /external include\/lib flag/u,
    );
    expect(() => parseCabalFile("name: a\nlibrary\n  ghc-options: -optP-include\n", "a.cabal")).toThrow(
      /external include\/lib flag/u,
    );
  });
});

describe("Haskell provider — discovery, ownership, closure, typecheck verification, and fail-closed errors", () => {
  test("detects cabal.project, stack.yaml, or single root *.cabal and ignores non-Haskell or multi-root repos", async () => {
    const provider = createHaskellProvider();
    expect(provider.id).toBe("haskell");
    expect(await provider.detect(makeRepo({ baseBlobs: {}, headBlobs: { "src/index.ts": "" } }))).toBe(false);
    expect(await provider.detect(makeRepo({ baseBlobs: {}, headBlobs: { "cabal.project": "" } }))).toBe(true);
    expect(await provider.detect(makeRepo({ baseBlobs: {}, headBlobs: { "stack.yaml": "" } }))).toBe(true);
    expect(await provider.detect(makeRepo({ baseBlobs: {}, headBlobs: { "app.cabal": "" } }))).toBe(true);
    expect(await provider.detect(makeRepo({ baseBlobs: { "app.cabal": "" }, headBlobs: {} }))).toBe(true);
    expect(await provider.detect(makeRepo({ baseBlobs: {}, headBlobs: { "a.cabal": "", "b.cabal": "" } }))).toBe(false);
  });

  test("supports single root *.cabal, 1-char dir, exact .cabal filters, optional-packages, root dot/glob patterns, dual manifests, and trivial Setup.hs", async () => {
    const provider = createHaskellProvider();

    const rootBlobs = {
      "solo.cabal": testedCabal("solo"),
      "Setup.hs": "import Distribution.Simple\nmain = defaultMain\n",
      "src/Solo.hs": "module Solo where\n",
    };
    const soloOut = await provider.affected({
      changed: [{ path: "src/Solo.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({
        baseBlobs: rootBlobs,
        headBlobs: rootBlobs,
        config: makeConfig({ gatesTypecheck: ["cabal", "v2-build", "--enable-tests"], affected: null }),
      }),
    });
    expect(soloOut.precision).toBe("package");
    expect(soloOut.confidence).toBe("exact");
    expect(soloOut.typecheckGraph.status).toBe("verified");
    expect(soloOut.claimed).toEqual(["src/Solo.hs"]);
    expect(soloOut.targets).toHaveLength(1);
    expect(soloOut.targets[0]?.id).toBe("haskell:solo");
    expect(soloOut.targets[0]?.nonImportInputs).toBeUndefined();
    expect(soloOut.targets[0]?.commands.test).toEqual(["cabal", "test", "solo"]);
    expect(soloOut.targets[0]?.commands.typecheck).toEqual([
      "cabal",
      "build",
      "solo",
      "--enable-tests",
      "--enable-benchmarks",
    ]);

    const filteredBlobs = {
      "cabal.project": "packages: a/a.cabal\n",
      "a/a.cabal": simpleCabal("alpha"),
      "a/src/A.hs": "module A where\n",
      "b/b.cabal": simpleCabal("beta"),
      "b/src/B.hs": "module B where\n",
    };
    const filteredOut = await provider.affected({
      changed: [
        { path: "b/src/B.hs", status: "M" },
        { path: "a/src/A.hs", status: "M" },
      ],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({ baseBlobs: filteredBlobs, headBlobs: filteredBlobs }),
    });
    expect(filteredOut.claimed).toEqual(["a/src/A.hs"]);
    expect(filteredOut.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:alpha"]);
    expect(filteredOut.targets[0]?.commands.test).toBeUndefined();

    const baseNestedBlobs = {
      "cabal.project": "packages:\n  packages/core\n",
      "packages/core/core.cabal": simpleCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
      "packages/core/subpkg/Legacy.hs": "module Legacy where\n",
    };
    const headNestedBlobs = {
      "cabal.project": "packages:\n  packages/core\noptional-packages:\n  packages/core/subpkg\n",
      "packages/core/core.cabal": simpleCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
      "packages/core/subpkg/subpkg.cabal": simpleCabal("subpkg", "  build-depends: base, core"),
      "packages/core/subpkg/Legacy.hs": "module Legacy where\n",
      "packages/core/subpkg/src/Sub.hs": "module Sub where\n",
    };
    const subOnly = await provider.affected({
      changed: [{ path: "packages/core/subpkg/src/Sub.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({ baseBlobs: headNestedBlobs, headBlobs: headNestedBlobs }),
    });
    expect(subOnly.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:subpkg"]);
    expect(subOnly.targets[0]?.nonImportInputs).toEqual(["cabal.project"]);
    expect(subOnly.targets[0]?.files).toEqual([
      "packages/core/core.cabal",
      "packages/core/src/Core.hs",
      "packages/core/subpkg/Legacy.hs",
      "packages/core/subpkg/src/Sub.hs",
      "packages/core/subpkg/subpkg.cabal",
    ]);

    const coreWithBaseSub = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({ baseBlobs: baseNestedBlobs, headBlobs: headNestedBlobs }),
    });
    const coreTarget = coreWithBaseSub.targets.find((t: { id: string }) => t.id === "haskell:core");
    expect(coreTarget?.files).toContain("packages/core/subpkg/Legacy.hs");

    const rootGlobBlobs = {
      "cabal.project": "packages: *.cabal\n",
      "rootpkg.cabal": simpleCabal("rootpkg"),
      "src/Root.hs": "module Root where\n",
      "nested/other.cabal": simpleCabal("other"),
    };
    const rootGlobOut = await provider.affected({
      changed: [{ path: "src/Root.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({ baseBlobs: rootGlobBlobs, headBlobs: rootGlobBlobs }),
    });
    expect(rootGlobOut.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:rootpkg"]);

    const rootDotBlobs = {
      "cabal.project": "packages: .\n",
      "rootpkg.cabal": simpleCabal("rootpkg").replace("hs-source-dirs: src", "hs-source-dirs: ."),
      "src/Root.hs": "module Root where\n",
    };
    const rootDotOut = await provider.affected({
      changed: [{ path: "src/Root.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({ baseBlobs: rootDotBlobs, headBlobs: rootDotBlobs }),
    });
    expect(rootDotOut.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:rootpkg"]);

    const dualBlobs = {
      "cabal.project": "packages: packages/core\n",
      "stack.yaml": "resolver: lts-22.28\npackages:\n  - packages/core\n",
      "packages/core/core.cabal": testedCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
    };
    const dualStack = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({
        baseBlobs: dualBlobs,
        headBlobs: dualBlobs,
        config: makeConfig({
          gatesTest: ["stack", "test"],
          gatesTypecheck: ["stack", "build", "--bench", "--no-run-benchmarks"],
        }),
      }),
    });
    expect(dualStack.targets[0]?.commands.test).toEqual(["stack", "test", "core"]);
    expect(dualStack.targets[0]?.commands.typecheck).toEqual([
      "stack",
      "build",
      "core",
      "--test",
      "--no-run-tests",
      "--bench",
      "--no-run-benchmarks",
    ]);

    const dualCabal = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({
        baseBlobs: dualBlobs,
        headBlobs: dualBlobs,
        config: makeConfig({
          gatesTest: ["cabal", "test", "all"],
          gatesTypecheck: ["cabal", "build", "--enable-benchmarks"],
        }),
      }),
    });
    expect(dualCabal.targets[0]?.commands.test).toEqual(["cabal", "test", "core"]);
    expect(dualCabal.targets[0]?.commands.typecheck).toEqual([
      "cabal",
      "build",
      "core",
      "--enable-tests",
      "--enable-benchmarks",
    ]);
  });

  test("handles diamond + cyclic reverse deps, deterministic sorting, tags, base-edge preservation, multi-hop forward-cone fallback, and typecheck argv checks", async () => {
    const provider = createHaskellProvider();

    const cyclicBlobs = {
      "cabal.project": "packages: packages/*\n",
      "packages/a/a.cabal": simpleCabal("a", "  build-depends: base, d"),
      "packages/a/src/Z.hs": "module Z where\n",
      "packages/a/src/A.hs": "module A where\n",
      "packages/z/z.cabal": simpleCabal("z", "  build-depends: base, a"),
      "packages/m/m.cabal": simpleCabal("m", "  build-depends: base, a"),
      "packages/d/d.cabal": simpleCabal("d", "  build-depends: base, z, m"),
    };
    const cyclicOut = await provider.affected({
      changed: [
        { path: "packages/a/src/Z.hs", status: "M" },
        { path: "packages/a/src/A.hs", status: "D" },
        { path: "packages/a/src/New.hs", oldPath: "packages/a/src/Old.hs", status: "R" },
        { path: "scripts/unclaimed.txt", status: "M" },
      ],
      base: BASE_SHA,
      head: "STAGED",
      repo: makeRepo({ baseBlobs: cyclicBlobs, headBlobs: cyclicBlobs, staged: true }),
    });
    expect(cyclicOut.claimed).toEqual([
      "packages/a/src/A.hs",
      "packages/a/src/New.hs",
      "packages/a/src/Old.hs",
      "packages/a/src/Z.hs",
    ]);
    expect(cyclicOut.targets.map((t: { id: string }) => t.id)).toEqual([
      "haskell:a",
      "haskell:d",
      "haskell:m",
      "haskell:z",
    ]);
    expect(cyclicOut.targets[0]?.reasons).toEqual([
      "packages/a/src/A.hs → haskell:a (package-file, deleted)",
      "packages/a/src/New.hs → haskell:a (package-file, renamed-to)",
      "packages/a/src/Old.hs → haskell:a (package-file, renamed-from)",
      "packages/a/src/Z.hs → haskell:a (package-file)",
    ]);

    expect(cyclicOut.targets[1]?.reasons.filter((r: string) => r.startsWith("packages/a/src/Z.hs"))).toEqual([
      "packages/a/src/Z.hs → haskell:a → haskell:m → haskell:d (build-depends)",
    ]);

    const baseBlobs = {
      "cabal.project": "packages: packages/*\n",
      "packages/core/core.cabal": simpleCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
      "packages/gone/gone.cabal": simpleCabal("gone", "  build-depends: base, core"),
      "packages/web/web.cabal": simpleCabal("web", "  build-depends: base, core, gone"),
    };
    const headBlobs = {
      "cabal.project": "packages: packages/*\n",
      "packages/core/core.cabal": simpleCabal("core"),
      "packages/core/src/Core.hs": "module Core where\nx = 2\n",
      "packages/web/web.cabal": simpleCabal("web"),
    };
    const preserved = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({ baseBlobs, headBlobs }),
    });
    expect(preserved.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:core", "haskell:web"]);

    const coneBlobs = {
      "cabal.project": "packages:\n  packages/zapp\n  packages/web\n  packages/core\n  packages/solo\n",
      "packages/core/core.cabal": testedCabal("core", "  default-extensions: TemplateHaskell"),
      "packages/web/web.cabal": testedCabal("web", "  build-depends: base, core"),
      "packages/zapp/zapp.cabal": testedCabal("zapp", "  build-depends: base, web\n  default-extensions: CPP"),
      "packages/zapp/src/App.hs": "module App where\n",
      "packages/solo/solo.cabal": testedCabal("solo"),
      "packages/solo/src/Solo.hs": "module Solo where\n",
    };
    const appCone = await provider.affected({
      changed: [{ path: "packages/zapp/src/App.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({ baseBlobs: coneBlobs, headBlobs: coneBlobs }),
    });
    expect(appCone.typecheckGraph.status).toBe("unavailable");
    expect(appCone.typecheckGraph.reason).toBe(
      [
        "package core enables TemplateHaskell (unmodeled compile-time/generated inputs)",
        "package zapp enables CPP (unmodeled compile-time/generated inputs)",
      ].join("; "),
    );
    expect(appCone.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:core", "haskell:web", "haskell:zapp"]);
    expect(appCone.targets[0]?.commands.typecheck).toBeUndefined();

    const unclaimedOnly = await provider.affected({
      changed: [{ path: "docs/guide.md", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({ baseBlobs: coneBlobs, headBlobs: coneBlobs }),
    });
    expect(unclaimedOnly.targets).toEqual([]);
    expect(unclaimedOnly.typecheckGraph.status).toBe("verified");

    const wsHazardBlobs = {
      "cabal.project": "packages: packages/*\npackage *\n  ghc-options: -XTemplateHaskell\n",
      "cabal.project.local": "-- comment only, no packages key\npackage *\n  ghc-options: -Wall\n",
      "packages/core/core.cabal": testedCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
      "packages/other/other.cabal": testedCabal("other"),
      "packages/other/src/Other.hs": "module Other where\n",
    };
    const wsHazardOut = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({ baseBlobs: wsHazardBlobs, headBlobs: wsHazardBlobs }),
    });
    expect(wsHazardOut.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:core", "haskell:other"]);
    expect(wsHazardOut.targets[1]?.reasons).toEqual(["haskell:other (workspace compile-time/preprocessor hazard)"]);
    expect(wsHazardOut.targets[0]?.nonImportInputs).toEqual(["cabal.project", "cabal.project.local"]);

    const soloHazard = await provider.affected({
      changed: [{ path: "packages/solo/src/Solo.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({ baseBlobs: coneBlobs, headBlobs: coneBlobs }),
    });
    expect(soloHazard.typecheckGraph.status).toBe("unavailable");
    expect(soloHazard.targets.map((t: { id: string }) => t.id)).toEqual([
      "haskell:core",
      "haskell:solo",
      "haskell:web",
      "haskell:zapp",
    ]);

    const customProjectConfig = makeConfig({
      gatesTypecheck: ["custom-checker", "--all"],
      affected: {
        typecheck: {
          mode: "verified-projects",
          projects: [
            {
              id: "ts-core",
              root: "packages/core",
              match: ["packages/core/**"],
              command: ["tsc", "-b", "packages/core"],
            },
            {
              id: "cabal-core",
              root: "other/a",
              match: ["packages/core/**"],
              command: ["cabal", "build", "core", "-Werror"],
            },
            {
              id: "haskell:web",
              root: "other/b",
              match: ["unrelated/**"],
              command: ["cabal", "build", "web", "-Werror"],
            },
            {
              id: "by-cabal",
              root: "other/c",
              match: ["solo.cabal"],
              command: ["cabal", "build", "solo", "-O0"],
            },
          ],
        },
      },
    });
    const cleanBlobs = {
      "cabal.project": "packages: packages/*\n",
      "packages/core/core.cabal": testedCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
      "packages/web/web.cabal": testedCabal("web", "  build-depends: base, core"),
      "packages/web/src/Web.hs": "module Web where\n",
      "packages/solo/solo.cabal": testedCabal("solo"),
      "packages/solo/src/Solo.hs": "module Solo where\n",
    };
    const configuredOut = await provider.affected({
      changed: [
        { path: "packages/core/src/Core.hs", status: "M" },
        { path: "packages/solo/src/Solo.hs", status: "M" },
      ],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({ baseBlobs: cleanBlobs, headBlobs: cleanBlobs, config: customProjectConfig }),
    });
    expect(configuredOut.typecheckGraph.status).toBe("verified");
    expect(configuredOut.targets.map((t: { commands: { typecheck?: string[] } }) => t.commands.typecheck)).toEqual([
      ["cabal", "build", "core", "-Werror"],
      ["cabal", "build", "solo", "-O0"],
      ["cabal", "build", "web", "-Werror"],
    ]);

    for (const badCabalCmd of [
      ["other", "build"],
      ["cabal", "test"],
      ["cabal", "build", "all", "--ghc-options=-Werror"],
    ]) {
      const res = await provider.affected({
        changed: [{ path: "packages/solo/src/Solo.hs", status: "M" }],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({
          baseBlobs: cleanBlobs,
          headBlobs: cleanBlobs,
          config: makeConfig({ gatesTypecheck: badCabalCmd }),
        }),
      });
      expect(res.typecheckGraph.status).toBe("unavailable");
      expect(res.targets[0]?.commands.typecheck).toBeUndefined();
    }

    const stackBlobs = {
      "stack.yaml": "resolver: lts-22.28\npackages:\n- packages/core\n",
      "packages/core/core.cabal": testedCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
    };
    for (const badStackCmd of [
      ["cabal", "build"],
      ["stack", "test"],
      ["stack", "build", "--test", "--pedantic"],
    ]) {
      const res = await provider.affected({
        changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({
          baseBlobs: stackBlobs,
          headBlobs: stackBlobs,
          config: makeConfig({ gatesTypecheck: badStackCmd }),
        }),
      });
      expect(res.typecheckGraph.status).toBe("unavailable");
      expect(res.targets[0]?.commands.typecheck).toBeUndefined();
    }

    const unbornBlobs = {
      "cabal.project": "packages:\n  .\n  sub/inner/deep\n",
      "root.cabal": testedCabal("root", "  extra-source-files: data/*.txt, sub/*"),
      "src/Root.hs": "module Root where\n",
      "sub/inner/deep/deep.cabal": testedCabal("deep"),
      "sub/inner/deep/src/Deep.hs": "module Deep where\n",
      "outside/Script.hs": "module Script where\n",
    };
    const unbornOut = await provider.affected({
      changed: [{ path: "src/Root.hs", status: "A" }],
      base: "UNBORN",
      head: HEAD_SHA,
      repo: makeRepo({ baseBlobs: {}, headBlobs: unbornBlobs }),
    });
    expect(unbornOut.typecheckGraph.status).toBe("verified");
    expect(unbornOut.targets[0]?.files).toContain("src/Root.hs");

    const nonOverlapSub = {
      "cabal.project": "packages:\n  packages/core\n  packages/core/sub\n  packages/sib\n",
      "packages/core/core.cabal": testedCabal("core", "  extra-source-files: data/*.txt"),
      "packages/core/src/Core.hs": "module Core where\n",
      "packages/core/README.md": "{-# LANGUAGE TemplateHaskell\n",
      "packages/core/sub/sub.cabal": testedCabal("sub"),
      "packages/sib/sib.cabal": testedCabal("sib").replace("hs-source-dirs: src", "hs-source-dirs: ."),
      "packages/sib/Sib.hs": "module Sib where\n",
      "scripts/Tool.hs": "{-# LANGUAGE TemplateHaskell #-}\nmodule Tool where\n",
    };
    const nonOverlapOut = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({ baseBlobs: nonOverlapSub, headBlobs: nonOverlapSub }),
    });
    expect(nonOverlapOut.typecheckGraph.status).toBe("verified");
    expect(nonOverlapOut.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:core"]);
  });

  test("fails closed on every incomplete/ambiguous workspace condition", async () => {
    const provider = createHaskellProvider();
    const runWith = (
      baseBlobs: Record<string, string>,
      headBlobs: Record<string, string>,
      changed: ChangedFile[],
      extra: { config?: SupermanConfig; missingBlobs?: readonly string[] } = {},
    ) =>
      provider.affected({
        changed,
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({ baseBlobs, headBlobs, ...extra }),
      });

    const dual = { "cabal.project": "packages: .\n", "stack.yaml": "packages:\n- .\n", "a.cabal": simpleCabal("a") };
    await expect(runWith(dual, dual, [{ path: "a.cabal", status: "M" }])).rejects.toThrow(
      /ambiguous Haskell workspace/u,
    );

    await expect(
      runWith({ "a.cabal": simpleCabal("a") }, { "a.cabal": simpleCabal("a"), "b.cabal": simpleCabal("b") }, [
        { path: "b.cabal", status: "A" },
      ]),
    ).rejects.toThrow(/multiple root .cabal files/u);

    await expect(runWith({ "a.cabal": simpleCabal("a") }, {}, [{ path: "a.cabal", status: "D" }])).rejects.toThrow(
      /workspace manifest removed/u,
    );

    const cp = { "cabal.project": "packages: .\n", "a.cabal": simpleCabal("a"), "src/A.hs": "module A where\n" };
    await expect(
      runWith(cp, cp, [{ path: "a.cabal", status: "M" }], { missingBlobs: [`${HEAD_SHA}:cabal.project`] }),
    ).rejects.toThrow(/unreadable cabal.project/u);
    const cpLocal = { ...cp, "cabal.project.local": "-- local\n" };
    await expect(
      runWith(cpLocal, cpLocal, [{ path: "a.cabal", status: "M" }], {
        missingBlobs: [`${HEAD_SHA}:cabal.project.local`],
      }),
    ).rejects.toThrow(/unreadable cabal.project.local/u);
    await expect(
      runWith(cp, cp, [{ path: "a.cabal", status: "M" }], { missingBlobs: [`${HEAD_SHA}:a.cabal`] }),
    ).rejects.toThrow(/unreadable .cabal file/u);
    await expect(
      runWith(cp, cp, [{ path: "src/A.hs", status: "M" }], { missingBlobs: [`${HEAD_SHA}:src/A.hs`] }),
    ).rejects.toThrow(/unreadable Haskell source file/u);
    const customSetupLhs = {
      "cabal.project": "packages: packages/core\n",
      "packages/core/core.cabal": simpleCabal("core"),
      "packages/core/Setup.lhs": "> import Distribution.Simple\n> main = defaultMainWithHooks simpleUserHooks\n",
    };
    await expect(runWith(customSetupLhs, customSetupLhs, [])).rejects.toThrow(/custom Setup.lhs/u);
    await expect(
      runWith(customSetupLhs, customSetupLhs, [], {
        missingBlobs: [`${HEAD_SHA}:packages/core/Setup.lhs`, `${BASE_SHA}:packages/core/Setup.lhs`],
      }),
    ).rejects.toThrow(/custom Setup.lhs/u);
    const sy = { "stack.yaml": "packages:\n- .\n", "a.cabal": simpleCabal("a") };
    await expect(
      runWith(sy, sy, [{ path: "a.cabal", status: "M" }], { missingBlobs: [`${HEAD_SHA}:stack.yaml`] }),
    ).rejects.toThrow(/unreadable stack.yaml/u);

    await expect(
      runWith({ "cabal.project": "packages: .\n" }, { "cabal.project": "packages: .\n" }, []),
    ).rejects.toThrow(/matches no local .cabal file: \./u);
    await expect(
      runWith(
        {
          "cabal.project": "packages: packages/a\noptional-packages: missing/*\n",
          "packages/a/a.cabal": simpleCabal("a"),
        },
        {
          "cabal.project": "packages: packages/a\noptional-packages: missing/*\n",
          "packages/a/a.cabal": simpleCabal("a"),
        },
        [],
      ),
    ).rejects.toThrow(/matches no local .cabal file: missing\/\*/u);
    await expect(
      runWith({ "stack.yaml": "packages:\n- .\n" }, { "stack.yaml": "packages:\n- .\n" }, []),
    ).rejects.toThrow(/has no .cabal file: \./u);
    await expect(
      runWith({ "stack.yaml": "packages:\n- packages/empty\n" }, { "stack.yaml": "packages:\n- packages/empty\n" }, []),
    ).rejects.toThrow(/has no .cabal file: packages\/empty/u);

    await expect(
      runWith(
        { "cabal.project": "packages: .\n", "package.yaml": "name: root\n" },
        { "cabal.project": "packages: .\n", "package.yaml": "name: root\n" },
        [],
      ),
    ).rejects.toThrow(/package.yaml \(hpack\) in \./u);
    await expect(
      runWith(
        { "a.cabal": simpleCabal("a"), "package.yaml": "name: a\n" },
        { "a.cabal": simpleCabal("a"), "package.yaml": "name: a\n" },
        [],
      ),
    ).rejects.toThrow(/package.yaml \(hpack\) in \./u);
    await expect(
      runWith(
        {
          "cabal.project": "packages: **/*.cabal\n",
          "package.yaml": "name: root\n",
          "packages/a/a.cabal": simpleCabal("a"),
        },
        {
          "cabal.project": "packages: **/*.cabal\n",
          "package.yaml": "name: root\n",
          "packages/a/a.cabal": simpleCabal("a"),
        },
        [],
      ),
    ).rejects.toThrow(/package.yaml \(hpack\) in \./u);
    await expect(
      runWith(
        { "cabal.project": "packages: .\n", "package.yaml": "name: root\n", "a.cabal": simpleCabal("a") },
        { "cabal.project": "packages: .\n", "package.yaml": "name: root\n", "a.cabal": simpleCabal("a") },
        [],
      ),
    ).rejects.toThrow(/package.yaml \(hpack\) in \./u);
    await expect(
      runWith(
        { "stack.yaml": "packages:\n- .\n", "package.yaml": "name: a\n" },
        { "stack.yaml": "packages:\n- .\n", "package.yaml": "name: a\n" },
        [],
      ),
    ).rejects.toThrow(/package.yaml \(hpack\) in \./u);
    await expect(
      runWith(
        {
          "cabal.project": "packages: packages/a\n",
          "packages/a/package.yaml": "name: a\n",
          "packages/a/a.cabal": simpleCabal("a"),
        },
        {
          "cabal.project": "packages: packages/a\n",
          "packages/a/package.yaml": "name: a\n",
          "packages/a/a.cabal": simpleCabal("a"),
        },
        [],
      ),
    ).rejects.toThrow(/package.yaml \(hpack\) in packages\/a/u);

    await expect(
      runWith(
        { "cabal.project": "packages: a.cabal\n", "a.cabal": simpleCabal("a"), "b.cabal": simpleCabal("b") },
        { "cabal.project": "packages: a.cabal\n", "a.cabal": simpleCabal("a"), "b.cabal": simpleCabal("b") },
        [],
      ),
    ).rejects.toThrow(/multiple .cabal files in package directory: \./u);
    await expect(
      runWith(
        {
          "stack.yaml": "packages:\n- packages/a\n",
          "packages/a/a.cabal": simpleCabal("a"),
          "packages/a/b.cabal": simpleCabal("b"),
        },
        {
          "stack.yaml": "packages:\n- packages/a\n",
          "packages/a/a.cabal": simpleCabal("a"),
          "packages/a/b.cabal": simpleCabal("b"),
        },
        [],
      ),
    ).rejects.toThrow(/multiple .cabal files in package directory: packages\/a/u);

    await expect(
      runWith(
        {
          "cabal.project": "packages: packages/*\n",
          "packages/one/one.cabal": simpleCabal("Core"),
          "packages/two/two.cabal": simpleCabal("core"),
        },
        {
          "cabal.project": "packages: packages/*\n",
          "packages/one/one.cabal": simpleCabal("Core"),
          "packages/two/two.cabal": simpleCabal("core"),
        },
        [],
      ),
    ).rejects.toThrow(/duplicate Haskell package name: core$/u);

    const nestedBad = {
      "cabal.project": "packages:\n  packages/core\n  packages/core/subpkg\n",
      "packages/core/core.cabal": simpleCabal("core", "  hs-source-dirs: subpkg"),
      "packages/core/subpkg/subpkg.cabal": simpleCabal("subpkg"),
    };
    await expect(runWith(nestedBad, nestedBad, [])).rejects.toThrow(/inside nested package subpkg/u);
    const ancestorBad = {
      "cabal.project": "packages:\n  .\n  packages/core\n",
      "root.cabal": simpleCabal("root", "  hs-source-dirs: packages"),
      "packages/core/core.cabal": simpleCabal("core"),
    };
    await expect(runWith(ancestorBad, ancestorBad, [])).rejects.toThrow(/containing nested package core/u);
    const sameDepthWildcardBad = {
      "cabal.project": "packages:\n  .\n  sub\n",
      "root.cabal": simpleCabal("root", "  extra-source-files: sub*"),
      "sub/sub.cabal": simpleCabal("sub"),
    };
    await expect(runWith(sameDepthWildcardBad, sameDepthWildcardBad, [])).rejects.toThrow(
      /wildcard path sub\* overlapping nested package sub/u,
    );
    const globstarTwoSegBad = {
      "cabal.project": "packages:\n  .\n  sub/inner\n",
      "root.cabal": simpleCabal("root", "  extra-source-files: **/*.txt"),
      "sub/inner/inner.cabal": simpleCabal("inner"),
    };
    await expect(runWith(globstarTwoSegBad, globstarTwoSegBad, [])).rejects.toThrow(
      /wildcard path \*\*\/\*\.txt overlapping nested package inner/u,
    );

    await expect(
      runWith(
        {
          "cabal.project": "packages: packages/*\n",
          "packages/core/core.cabal": simpleCabal("core"),
          "packages/gone/gone.cabal": simpleCabal("gone"),
          "packages/gone/src/Gone.hs": "module Gone where\n",
        },
        {
          "cabal.project": "packages: packages/*\n",
          "packages/core/core.cabal": simpleCabal("core"),
        },
        [{ path: "packages/gone/src/Gone.hs", status: "D" }],
      ),
    ).rejects.toThrow(/Haskell package gone owning packages\/gone\/src\/Gone.hs was removed/u);
  });

  test("integrates with evaluateChangeModel for ignored docs, critical acceptance freshness, and forceFull triggers", async () => {
    const cfg = makeConfig({ gatesTypecheck: ["cabal", "build", "all"] });
    expect(classifyForceFullPath("cabal.project.local", cfg)).toMatchObject({ group: "root-build" });
    expect(classifyForceFullPath("custom.freeze", cfg)).toMatchObject({ group: "lock-toolchain" });
    expect(classifyForceFullPath("hie.yaml", cfg)).toMatchObject({ group: "root-build" });

    const blobs: Record<string, string> = {
      "cabal.project": "packages: packages/*\n",
      "packages/core/core.cabal": simpleCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
      "docs/guide.md": "# Guide\n",
    };
    const model = await evaluateChangeModel({
      root: "/virtual/haskell",
      config: cfg,
      criticalCases: [
        { id: "critical-policy", module: "src/policy.ts", case: "test/policy.test.ts", runner: "vitest" },
      ],
      diff: {
        base: BASE_SHA,
        head: HEAD_SHA,
        testedMergeSha: HEAD_SHA,
        evaluatedSha: HEAD_SHA,
        branch: "ticket/demo-20",
        baseBranchPush: false,
        staged: false,
        changedFiles: [{ path: "docs/guide.md", status: "M" }],
        baseFiles: Object.keys(blobs),
        candidateFiles: Object.keys(blobs),
        evaluatedFiles: Object.keys(blobs),
        snapshotHash: `sha256-${"a".repeat(64)}`,
        readContent: async (path: string) => blobs[path],
        readBlob: async (_rev: string, path: string) => blobs[path],
      },
    });
    expect(model.mode).toBe("affected");
    expect(model.targets).toEqual([]);
    expect(model.typecheckFallback).toBeNull();
    expect(model.criticalAcceptance.outsideOrdinarySelection).toBe(true);
    expect(model.criticalAcceptance.cases).toHaveLength(1);

    const twoHopBlobs: Record<string, string> = {
      "cabal.project": "packages: packages/*\n",
      "packages/core/core.cabal": simpleCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
      "packages/mid/mid.cabal": simpleCabal("mid", "  build-depends: base, core"),
      "packages/mid/src/Mid.hs": "module Mid where\n",
      "packages/web/web.cabal": testedCabal("web", "  build-depends: base, mid"),
      "packages/web/src/Web.hs": "module Web where\n",
      "packages/orphan/orphan.cabal": simpleCabal("orphan"),
      "packages/orphan/src/Orphan.hs": "module Orphan where\n",
    };
    const makeModelDiff = (
      changedFiles: ChangedFile[],
      baseMap: Record<string, string> = twoHopBlobs,
      headMap: Record<string, string> = twoHopBlobs,
    ) => ({
      base: BASE_SHA,
      head: HEAD_SHA,
      testedMergeSha: HEAD_SHA,
      evaluatedSha: HEAD_SHA,
      branch: "ticket/demo-20",
      baseBranchPush: false,
      staged: false,
      changedFiles,
      baseFiles: Object.keys(baseMap),
      candidateFiles: Object.keys(headMap),
      evaluatedFiles: Object.keys(headMap),
      snapshotHash: `sha256-${"a".repeat(64)}`,
      readContent: async (path: string) => headMap[path],
      readBlob: async (rev: string, path: string) => (rev === BASE_SHA ? baseMap[path] : headMap[path]),
    });

    const twoHopVerified = await evaluateChangeModel({
      root: "/virtual/haskell",
      config: cfg,
      criticalCases: [],
      diff: makeModelDiff([{ path: "packages/core/src/Core.hs", status: "M" }]),
    });
    expect(twoHopVerified.mode).toBe("affected");
    expect(twoHopVerified.forceFull).toBeNull();
    expect(twoHopVerified.targets.map((t: { id: string }) => t.id)).toEqual([
      "haskell:core",
      "haskell:mid",
      "haskell:web",
    ]);
    const webTarget = twoHopVerified.targets.find((t: { id: string }) => t.id === "haskell:web");
    expect(webTarget?.files).toContain("packages/core/src/Core.hs");
    expect(webTarget?.files).toContain("packages/mid/src/Mid.hs");
    expect(webTarget?.files).not.toContain("packages/orphan/src/Orphan.hs");

    const unverifiedCfg = makeConfig({ gatesTypecheck: ["cabal", "build", "all", "--ghc-options=-Werror"] });
    const twoHopFallback = await evaluateChangeModel({
      root: "/virtual/haskell",
      config: unverifiedCfg,
      criticalCases: [],
      diff: makeModelDiff([{ path: "packages/core/src/Core.hs", status: "M" }]),
    });
    expect(twoHopFallback.mode).toBe("affected");
    expect(twoHopFallback.forceFull).toBeNull();
    expect(twoHopFallback.targets.map((t: { id: string }) => t.id)).toEqual(["haskell:web"]);
    expect(twoHopFallback.targets[0]?.commands.test).toEqual(["cabal", "test", "web"]);
    expect(twoHopFallback.typecheckFallback?.command).toEqual(["cabal", "build", "all", "--ghc-options=-Werror"]);

    const orphanOnly = await evaluateChangeModel({
      root: "/virtual/haskell",
      config: cfg,
      criticalCases: [],
      diff: makeModelDiff([{ path: "packages/orphan/src/Orphan.hs", status: "M" }]),
    });
    expect(orphanOnly.mode).toBe("full");
    expect(orphanOnly.forceFull?.group).toBe("unknown-ownership");
    expect(orphanOnly.forceFull?.file).toBe("packages/orphan/src/Orphan.hs");

    const mixedOrphan = await evaluateChangeModel({
      root: "/virtual/haskell",
      config: cfg,
      criticalCases: [],
      diff: makeModelDiff([
        { path: "packages/web/src/Web.hs", status: "M" },
        { path: "packages/orphan/src/Orphan.hs", status: "M" },
      ]),
    });
    expect(mixedOrphan.mode).toBe("full");
    expect(mixedOrphan.forceFull?.group).toBe("unknown-ownership");
    expect(mixedOrphan.forceFull?.file).toBe("packages/orphan/src/Orphan.hs");

    const droppedHead = { ...twoHopBlobs, "packages/mid/mid.cabal": simpleCabal("mid") };
    const droppedEdge = await evaluateChangeModel({
      root: "/virtual/haskell",
      config: cfg,
      criticalCases: [],
      diff: makeModelDiff([{ path: "packages/core/src/Core.hs", status: "M" }], twoHopBlobs, droppedHead),
    });
    expect(droppedEdge.mode).toBe("full");
    expect(droppedEdge.forceFull?.group).toBe("unknown-ownership");
    expect(droppedEdge.forceFull?.file).toBe("packages/core/src/Core.hs");
  });
});

describe("haskellParsers — lexer, include, and comment edge pins", () => {
  const cppReason = "pragma enables CPP (unmodeled compile-time/generated inputs)";
  const cppOptionReason = "pragma OPTIONS_GHC enables -cpp (unmodeled compile-time/generated inputs)";

  test("a line comment needs a dash run that no symbol character follows", () => {
    expect(parseHaskellPragmas("-- {-# LANGUAGE CPP #-}\nmodule M where\n", "src/M.hs")).toEqual([]);
    expect(parseHaskellPragmas("---{-# LANGUAGE CPP #-}\nmodule M where\n", "src/M.hs")).toEqual([]);
    expect(parseHaskellPragmas("x = a --> {-# LANGUAGE CPP #-}\n", "src/M.hs")).toEqual([cppReason]);
    expect(parseHaskellPragmas("x = 1 - {-# LANGUAGE CPP #-}\n", "src/M.hs")).toEqual([cppReason]);
  });

  test("char literals swallow their own quote and escape characters", () => {
    expect(parseHaskellPragmas("c = '\"' {-# LANGUAGE CPP #-}\n", "src/M.hs")).toEqual([cppReason]);
    expect(parseHaskellPragmas("c = '\\\"' {-# LANGUAGE CPP #-}\n", "src/M.hs")).toEqual([cppReason]);
    expect(parseHaskellPragmas("c = '\\\\' {-# LANGUAGE CPP #-}\n", "src/M.hs")).toEqual([cppReason]);
    expect(() => parseHaskellPragmas("xs'\\\"'\nmodule M where\n", "src/M.hs")).toThrow(
      /unclosed Haskell string literal/u,
    );
    expect(() => parseHaskellPragmas("x = ''\"'\nmodule M where\n", "src/M.hs")).toThrow(
      /unclosed Haskell string literal/u,
    );
  });

  test("block comments nest and never end early", () => {
    expect(parseHaskellPragmas("{- {- x -} {-# LANGUAGE CPP #-} -}\nmodule M where\n", "src/M.hs")).toEqual([]);
    expect(() => parseHaskellPragmas("{-}\nmodule M where\n", "src/M.hs")).toThrow(/unclosed Haskell block comment/u);
    expect(() => parseHaskellPragmas("{- {-} -}\nmodule M where\n", "src/M.hs")).toThrow(
      /unclosed Haskell block comment/u,
    );
  });

  test("pragma comments are skipped and only the exact terminator closes a pragma", () => {
    expect(parseHaskellPragmas("{-# OPTIONS_GHC {- -optP-DFOO -} -cpp #-}\n", "src/M.hs")).toEqual([cppOptionReason]);
    expect(parseHaskellPragmas("{-# {- note -} OPTIONS_GHC -cpp #-}\n", "src/M.hs")).toEqual([cppOptionReason]);
    expect(parseHaskellPragmas("{-# {-} -} OPTIONS_GHC -cpp #-}\n", "src/M.hs")).toEqual([cppOptionReason]);
    expect(() => parseHaskellPragmas("{-# {- {-} -} OPTIONS_GHC -cpp #-}\n", "src/M.hs")).toThrow(
      /unclosed Haskell pragma/u,
    );
    expect(() => parseHaskellPragmas("{-# OPTIONS_GHC -X-}\nmodule M where\n", "src/M.hs")).toThrow(
      /unclosed Haskell pragma/u,
    );
    expect(() => parseHaskellPragmas("{-# LANGUAGE CPP #a}\n", "src/M.hs")).toThrow(/unclosed Haskell pragma/u);
    expect(() => parseHaskellPragmas("{-# OPTIONS_GHC -cpp #-9\n", "src/M.hs")).toThrow(/unclosed Haskell pragma/u);
  });

  test("only an unindented include directive is inspected", () => {
    expect(() => parseHaskellPragmas('  #include "../escape.h"\n', "src/M.hs")).toThrow(/escaping path/u);
    expect(() => parseHaskellPragmas('# include "../escape.h"\n', "src/M.hs")).toThrow(/escaping path/u);
    expect(parseHaskellPragmas('x = 1 #include "../escape.h"\nmodule M where\n', "src/M.hs")).toEqual([]);
    expect(() => parseHaskellPragmas('  #include junk"quoted.h"\n', "src/M.hs")).toThrow(
      'src/M.hs: unsupported dynamic or malformed #include: #include junk"quoted.h"',
    );
    expect(() => parseHaskellPragmas("#include junk<x.h>\n", "src/M.hs")).toThrow(
      "src/M.hs: unsupported dynamic or malformed #include: #include junk<x.h>",
    );
  });

  test("literate blocks are recognised with padding and bird tracks lose their marker", () => {
    expect(parseHaskellPragmas("  \\begin{code}  \n{-# OPTIONS_GHC -cpp #-}\n  \\end{code}  \n", "src/L.lhs")).toEqual([
      cppOptionReason,
    ]);
    expect(() => parseHaskellPragmas('> #include "../escape.h"\n', "src/L.lhs")).toThrow(/escaping path/u);
  });

  test("a doublable Setup.hs comment is only stripped when the line is a comment", () => {
    expect(isTrivialDefaultSetup("import Distribution.Simple\nmain = defaultMain\nx = 1 -- note\n")).toBe(false);
  });
});

describe("haskellParsers — cabal component defaults", () => {
  test("a package-wide component path field does not replace the default source directory", () => {
    const mainOnly = parseCabalFile("name: m\n\nexecutable m\n  main-is: Main.hs\n", "m.cabal");
    expect(mainOnly.sourcePaths).toEqual(["", "Main.hs"]);
  });

  test("a conditional source directory leaves the default source directory required", () => {
    const conditionalDirs = parseCabalFile(
      "name: c\n\nlibrary\n  if flag(dev)\n    hs-source-dirs: cond\n  build-depends: base\n",
      "c.cabal",
    );
    expect(conditionalDirs.sourcePaths).toEqual(["", "cond"]);
  });

  test("a field after conditional lines is unconditional again at the same indent", () => {
    const afterBlock = parseCabalFile(
      "name: c\n\nlibrary\n  if flag(dev)\n    build-depends: dev-only\n  hs-source-dirs: src\n",
      "c.cabal",
    );
    expect(afterBlock.sourcePaths).toEqual(["src"]);
  });

  test("a field nested deeper than the conditional stays conditional", () => {
    const nested = parseCabalFile(
      "name: c\n\nlibrary\n  if flag(dev)\n    ghc-options: -Wall\n    hs-source-dirs: cond\n",
      "c.cabal",
    );
    expect(nested.sourcePaths).toEqual(["", "cond"]);
  });
});

describe("Haskell provider — discovery pins", () => {
  test("stack.yaml packages limit which sibling .cabal files join the workspace", async () => {
    const provider = createHaskellProvider();
    const blobs = {
      "stack.yaml": "resolver: lts-22.28\npackages:\n- packages/core\n",
      "packages/core/core.cabal": testedCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
      "packages/web/web.cabal": testedCabal("web", "  build-depends: base, core"),
      "packages/web/src/Web.hs": "module Web where\n",
    };
    const out = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({ baseBlobs: blobs, headBlobs: blobs }),
    });
    expect(out.targets.map((target: { id: string }) => target.id)).toEqual(["haskell:core"]);
  });

  test("case-colliding package directories fail closed", async () => {
    const provider = createHaskellProvider();
    const blobs = {
      "cabal.project": "packages: pkg/a\npackages: pkg/A\n",
      "pkg/a/a.cabal": simpleCabal("alpha"),
      "pkg/a/src/A.hs": "module A where\n",
      "pkg/A/A.cabal": simpleCabal("beta"),
      "pkg/A/src/B.hs": "module B where\n",
    };
    await expect(
      provider.affected({
        changed: [{ path: "pkg/a/src/A.hs", status: "M" }],
        base: BASE_SHA,
        head: HEAD_SHA,
        repo: makeRepo({ baseBlobs: blobs, headBlobs: blobs }),
      }),
    ).rejects.toThrow(/case-colliding Haskell package directory/u);
  });

  test("a custom Setup.hs in a sibling directory is not attributed to this package", async () => {
    const provider = createHaskellProvider();
    const blobs = {
      "cabal.project": "packages: packages/core\n",
      "packages/core/core.cabal": testedCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
      "packages/webx/Setup.hs": "import System.Process\nmain = customMain\n",
      "packages/webx/Web.hs": "module Web where\n",
    };
    const out = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({ baseBlobs: blobs, headBlobs: blobs }),
    });
    expect(out.targets.map((target: { id: string }) => target.id)).toEqual(["haskell:core"]);
  });

  test("cabal.project entries match local .cabal files case-insensitively", async () => {
    const provider = createHaskellProvider();
    const blobs = {
      "cabal.project": "packages: Packages/Core/core.cabal\n",
      "packages/core/core.cabal": testedCabal("core"),
      "packages/core/src/Core.hs": "module Core where\n",
    };
    const out = await provider.affected({
      changed: [{ path: "packages/core/src/Core.hs", status: "M" }],
      base: BASE_SHA,
      head: HEAD_SHA,
      repo: makeRepo({ baseBlobs: blobs, headBlobs: blobs }),
    });
    expect(out.targets.map((target: { id: string }) => target.id)).toEqual(["haskell:core"]);
  });
});
