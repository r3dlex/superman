import { describe, expect, test } from "vitest";
import { createElixirProvider, parseElixirVersion, supportsXrefJson } from "../src/affected/elixir.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
import type { AffectedProvider, AffectedProviderInput, ChangedFile, RepoContext } from "../src/affected/types.ts";
import type { ConfiguredTypecheck, SupermanConfig } from "../src/config.ts";
import { configTemplate } from "../src/templates/config.ts";
import {
  RECORDED_ELIXIR_118_VERSION_STDOUT,
  RECORDED_ELIXIR_119_VERSION_STDOUT,
  RECORDED_ELIXIR_120_VERSION_STDOUT,
  RECORDED_SINGLE_APP_XREF_JSON,
  RECORDED_UMBRELLA_XREF_JSON,
  RECORDED_UNCOMPILED_UMBRELLA_XREF_STDOUT,
  UMBRELLA_FIXTURE_FILES,
} from "./fixtures/elixirXref.ts";
import { cleanAffectedEnv } from "./support/affectedEnv.ts";
import { type Row, responderHost } from "./support/execHost.ts";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);

function makeConfig(
  overrides: { test?: string[]; typecheck?: ConfiguredTypecheck; env?: string[] } = {},
): SupermanConfig {
  const raw = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/elixir",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as SupermanConfig;
  raw.gates.test = overrides.test ?? ["mix", "test"];
  raw.gates.typecheck = overrides.typecheck ?? ["mix", "compile", "--warnings-as-errors"];
  if (overrides.env) raw.gates.env = overrides.env;
  raw.affected = {
    enabled: true,
    providers: ["elixir"],
    typecheck: { mode: "verified-projects" },
  };
  return raw;
}

type BuildInputOptions = {
  changed: ChangedFile[];
  baseFiles?: Record<string, string>;
  candidateFiles?: Record<string, string>;
  base?: string;
  head?: string;
  staged?: boolean;
  testCmd?: string[];
  typecheckCmd?: ConfiguredTypecheck;
  declaredEnv?: string[];
  rows?: Row[];
  omitEnv?: boolean;
  extraEnv?: Record<string, string | undefined>;
  readBlobOverride?: RepoContext["readBlob"];
};

function buildInput(opts: BuildInputOptions): {
  input: AffectedProviderInput;
  calls: { program: string; args: string[]; cwd?: string; env?: Record<string, string> }[];
} {
  const candidateMap = opts.candidateFiles ?? { ...UMBRELLA_FIXTURE_FILES };
  const baseMap = opts.baseFiles ?? { ...candidateMap };
  const rows: Row[] = opts.rows ?? [
    [(c) => c.program === "elixir" && c.args[0] === "--version", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
    [(c) => c.program === "mix" && c.args[0] === "xref", { stdout: RECORDED_UMBRELLA_XREF_JSON }],
  ];
  const { host, calls } = responderHost(rows, "/repo");
  const baseRev = opts.base ?? BASE;
  const headRev = opts.head ?? HEAD;
  const readBlob: RepoContext["readBlob"] =
    opts.readBlobOverride ??
    (async (revision, path) => {
      if (revision === "" || revision === headRev) return candidateMap[path];
      if (revision === baseRev) return baseMap[path];
      return undefined;
    });
  const repo: RepoContext = {
    root: "/repo",
    config: makeConfig({ test: opts.testCmd, typecheck: opts.typecheckCmd, env: opts.declaredEnv }),
    baseFiles: Object.keys(baseMap),
    candidateFiles: Object.keys(candidateMap),
    staged: opts.staged,
    host,
    env: opts.omitEnv ? undefined : cleanAffectedEnv(opts.extraEnv),
    readBlob,
  };
  return {
    input: { changed: opts.changed, base: baseRev, head: headRev, repo },
    calls,
  };
}

describe("parseElixirVersion and supportsXrefJson", () => {
  test("parses Elixir versions including prerelease and enforces the >= 1.19 boundary", () => {
    expect(parseElixirVersion(RECORDED_ELIXIR_120_VERSION_STDOUT)).toEqual({
      raw: "1.20.5",
      major: 1,
      minor: 20,
      patch: 5,
    });
    expect(parseElixirVersion(RECORDED_ELIXIR_119_VERSION_STDOUT)).toEqual({
      raw: "1.19.0",
      major: 1,
      minor: 19,
      patch: 0,
    });
    expect(parseElixirVersion("Elixir 1.19.0-rc.1 (compiled with Erlang/OTP 28)\n")).toEqual({
      raw: "1.19.0-rc.1",
      major: 1,
      minor: 19,
      patch: 0,
    });
    expect(parseElixirVersion(RECORDED_ELIXIR_118_VERSION_STDOUT)).toEqual({
      raw: "1.18.4",
      major: 1,
      minor: 18,
      patch: 4,
    });
    expect(parseElixirVersion("Erlang/OTP 29\n")).toBeUndefined();
    expect(parseElixirVersion("NotElixir 1.20.5\n")).toBeUndefined();
    expect(parseElixirVersion("Elixir 1.20\n")).toBeUndefined();

    expect(supportsXrefJson({ major: 2, minor: 0 })).toBe(true);
    expect(supportsXrefJson({ major: 1, minor: 20 })).toBe(true);
    expect(supportsXrefJson({ major: 1, minor: 19 })).toBe(true);
    expect(supportsXrefJson({ major: 1, minor: 18 })).toBe(false);
    expect(supportsXrefJson({ major: 0, minor: 19 })).toBe(false);
    expect(supportsXrefJson({ major: 0, minor: 99 })).toBe(false);
  });
});

describe("Elixir provider detect, comments, mix.exs parsing, and workspace validation", () => {
  test("detect checks root mix.exs in candidateFiles or baseFiles", async () => {
    const provider: AffectedProvider = createElixirProvider();
    const { input: cand } = buildInput({ changed: [], baseFiles: {}, candidateFiles: { "mix.exs": "" } });
    const { input: baseOnly } = buildInput({ changed: [], baseFiles: { "mix.exs": "" }, candidateFiles: {} });
    const { input: none } = buildInput({ changed: [], baseFiles: { "a.ts": "" }, candidateFiles: { "a.ts": "" } });

    expect(await provider.detect(cand.repo)).toBe(true);
    expect(await provider.detect(baseOnly.repo)).toBe(true);
    expect(await provider.detect(none.repo)).toBe(false);
  });

  test("strips Elixir comments outside strings/escapes, parses quoted atoms, nested braces, and ignores in_umbrella: false", async () => {
    const provider: AffectedProvider = createElixirProvider();
    const files: Record<string, string> = {
      "mix.exs": [
        "# comment with apps_path: dynamic",
        "defmodule Umbrella.MixProject do",
        '  @note "# not a comment \\"still string\\""',
        "  @charlist '# also not a comment \\'still charlist\\''",
        '  def project, do: [apps_path: "services/"]',
        "end",
        "",
      ].join("\n"),
      "services/alpha/mix.exs": [
        "defmodule Alpha.MixProject do",
        '  def project, do: [app: :"alpha_app", test_paths: ["spec/", "test", "spec"], deps: []]',
        "end",
        "",
      ].join("\n"),
      "services/alpha/lib/alpha.ex": "defmodule Alpha, do: :ok\n",
      "services/alpha/spec/alpha_test.exs": "defmodule AlphaTest, do: :ok\n",
      "services/alpha/test/extra_test.exs": "defmodule AlphaExtraTest, do: :ok\n",
      "services/beta/mix.exs": [
        "defmodule Beta.MixProject do",
        "  def project do",
        "    [",
        "      app: :beta_app,",
        "      deps: [",
        "        # {:alpha_app, in_umbrella: true} commented out!",
        "        {:alpha_app, opts: %{nested: {1, 2}}, in_umbrella: true},",
        "        {:gamma_app, in_umbrella: false}",
        "      ]",
        "    ]",
        "  end",
        "end",
        "",
      ].join("\n"),
      "services/beta/lib/beta.ex": "defmodule Beta, do: :ok\n",
      "services/beta/test/beta_test.exs": "defmodule BetaTest, do: :ok\n",
      "services/gamma/mix.exs": "defmodule Gamma.MixProject do\n  def project, do: [app: :gamma_app, deps: []]\nend\n",
      "services/gamma/lib/gamma.ex": "defmodule Gamma, do: :ok\n",
      "services/gamma/test/gamma_test.exs": "defmodule GammaTest, do: :ok\n",
      "services/alpha/nested/mix.exs": "not an umbrella child manifest\n",
    };
    const { input } = buildInput({
      changed: [{ path: "services/alpha/lib/alpha.ex", status: "M" }],
      candidateFiles: files,
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: '{"lib/alpha.ex":{},"lib/beta.ex":{},"lib/gamma.ex":{}}' }],
      ],
    });
    const out = await provider.affected(input);
    expect(out.confidence).toBe("exact");
    expect(out.typecheckGraph.status).toBe("verified");
    expect(out.targets.map((t) => t.id)).toEqual(["elixir:alpha_app", "elixir:beta_app"]);
    expect(out.targets[0]?.commands.test).toEqual(["mix", "test", "services/alpha/spec", "services/alpha/test"]);
    expect(out.targets[0]?.reasons).toContain(
      "hint (informational only, full app selected): services/alpha/lib/alpha.ex → services/alpha/spec/alpha_test.exs",
    );
    expect(out.targets[1]?.commands.test).toEqual(["mix", "test", "services/beta/test"]);

    // Changing gamma does NOT pull beta because beta's dep on gamma has in_umbrella: false
    const { input: gammaIn } = buildInput({
      changed: [{ path: "services/gamma/lib/gamma.ex", status: "M" }],
      candidateFiles: files,
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: '{"lib/alpha.ex":{},"lib/beta.ex":{},"lib/gamma.ex":{}}' }],
      ],
    });
    const gammaOut = await provider.affected(gammaIn);
    expect(gammaOut.confidence).toBe("exact");
    expect(gammaOut.targets.map((t) => t.id)).toEqual(["elixir:gamma_app"]);
  });

  test("rejects malformed root/app mix.exs, dynamic options, duplicate apps, unknown deps, and missing blobs conservatively", async () => {
    const provider: AffectedProvider = createElixirProvider();
    const cases: {
      name: string;
      files: Record<string, string>;
      baseFiles?: Record<string, string>;
      changed?: ChangedFile[];
      readBlob?: RepoContext["readBlob"];
      expectedReason: string;
    }[] = [
      {
        name: "unreadable root mix.exs",
        files: { "mix.exs": "", "lib/a.ex": "" },
        changed: [{ path: "lib/a.ex", status: "M" }],
        readBlob: async () => undefined,
        expectedReason: "cannot read root mix.exs",
      },
      {
        name: "non-literal apps_path",
        files: { "mix.exs": "def project, do: [apps_path: @dir]\n", "apps/a/lib/a.ex": "" },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "non-literal apps_path",
      },
      {
        name: "invalid traversal apps_path",
        files: { "mix.exs": 'def project, do: [apps_path: "../outside"]\n', "apps/a/lib/a.ex": "" },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "invalid apps_path",
      },
      {
        name: "invalid root slash apps_path",
        files: { "mix.exs": 'def project, do: [apps_path: "/abs"]\n', "apps/a/lib/a.ex": "" },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "invalid apps_path",
      },
      {
        name: "empty dot apps_path",
        files: { "mix.exs": 'def project, do: [apps_path: "."]\n', "apps/a/lib/a.ex": "" },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "invalid apps_path",
      },
      {
        name: "umbrella with no candidate manifests",
        files: { "mix.exs": 'def project, do: [apps_path: "apps"]\n', "apps/a/lib/a.ex": "" },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "no umbrella app mix.exs",
      },
      {
        name: "missing app atom in umbrella child",
        files: {
          "mix.exs": 'def project, do: [apps_path: "apps"]\n',
          "apps/a/mix.exs": "def project, do: []\n",
          "apps/a/lib/a.ex": "",
        },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "static app atom",
      },
      {
        name: "unreadable umbrella child mix.exs",
        files: {
          "mix.exs": 'def project, do: [apps_path: "apps"]\n',
          "apps/a/mix.exs": "app: :a",
          "apps/a/lib/a.ex": "",
        },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        readBlob: async (_rev, path) => (path === "mix.exs" ? 'def project, do: [apps_path: "apps"]\n' : undefined),
        expectedReason: "cannot read apps/a/mix.exs",
      },
      {
        name: "duplicate umbrella app name",
        files: {
          "mix.exs": 'def project, do: [apps_path: "apps"]\n',
          "apps/a/mix.exs": "def project, do: [app: :dup, deps: []]\n",
          "apps/b/mix.exs": "def project, do: [app: :dup, deps: []]\n",
          "apps/a/lib/a.ex": "",
        },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "duplicate umbrella app name :dup",
      },
      {
        name: "unknown in_umbrella dependency",
        files: {
          "mix.exs": 'def project, do: [apps_path: "apps"]\n',
          "apps/a/mix.exs": "def project, do: [app: :a, deps: [{:ghost, in_umbrella: true}]]\n",
          "apps/a/lib/a.ex": "",
        },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "unknown umbrella dependency :ghost",
      },
      {
        name: "non-literal in_umbrella option",
        files: {
          "mix.exs": 'def project, do: [apps_path: "apps"]\n',
          "apps/a/mix.exs": "def project, do: [app: :a, deps: [{:b, in_umbrella: flag?}]]\n",
          "apps/a/lib/a.ex": "",
        },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "non-literal in_umbrella option",
      },
      {
        name: "in_umbrella outside tuple",
        files: {
          "mix.exs": 'def project, do: [apps_path: "apps"]\n',
          "apps/a/mix.exs": "def project, do: [app: :a, opts: [in_umbrella: true]]\n",
          "apps/a/lib/a.ex": "",
        },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "dynamic in_umbrella dependency",
      },
      {
        name: "dynamic dep atom in deps list",
        files: {
          "mix.exs": 'def project, do: [apps_path: "apps"]\n',
          "apps/a/mix.exs": "def project, do: [app: :a, deps: [{dep_var, in_umbrella: true}]]\n",
          "apps/a/lib/a.ex": "",
        },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "dynamic deps entry",
      },
      {
        name: "dynamic dep atom in standalone tuple",
        files: {
          "mix.exs": 'def project, do: [apps_path: "apps"]\n',
          "apps/a/mix.exs": "def project, do: [app: :a, extra: [{dep_var, in_umbrella: true}]]\n",
          "apps/a/lib/a.ex": "",
        },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "dynamic in_umbrella dependency",
      },
      {
        name: "non-literal test_paths",
        files: {
          "mix.exs": 'def project, do: [apps_path: "apps"]\n',
          "apps/a/mix.exs": "def project, do: [app: :a, test_paths: @paths]\n",
          "apps/a/lib/a.ex": "",
        },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "non-literal test_paths",
      },
      {
        name: "empty test_paths",
        files: {
          "mix.exs": 'def project, do: [apps_path: "apps"]\n',
          "apps/a/mix.exs": "def project, do: [app: :a, test_paths: []]\n",
          "apps/a/lib/a.ex": "",
        },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "empty test_paths",
      },
      {
        name: "non-literal item in test_paths",
        files: {
          "mix.exs": 'def project, do: [apps_path: "apps"]\n',
          "apps/a/mix.exs": "def project, do: [app: :a, test_paths: [my_dir]]\n",
          "apps/a/lib/a.ex": "",
        },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "non-literal test_paths",
      },
      {
        name: "unsafe test_paths entry",
        files: {
          "mix.exs": 'def project, do: [apps_path: "apps"]\n',
          "apps/a/mix.exs": 'def project, do: [app: :a, test_paths: ["../escape"]]\n',
          "apps/a/lib/a.ex": "",
        },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "unsafe test_paths entry",
      },
      {
        name: "single-app missing static app atom",
        files: { "mix.exs": 'def project, do: [version: "0.1.0"]\n', "lib/a.ex": "" },
        changed: [{ path: "lib/a.ex", status: "M" }],
        expectedReason: "mix.exs does not declare a static app atom",
      },
      {
        name: "invalid base manifest fails conservatively",
        files: {
          "mix.exs": 'def project, do: [apps_path: "apps"]\n',
          "apps/a/mix.exs": "def project, do: [app: :a, deps: []]\n",
          "apps/a/lib/a.ex": "",
        },
        baseFiles: {
          "mix.exs": 'def project, do: [apps_path: "apps"]\n',
          "apps/a/mix.exs": "def project, do: [app: :a, deps: [{dyn, in_umbrella: true}]]\n",
          "apps/a/lib/a.ex": "",
        },
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        expectedReason: "dynamic deps entry",
      },
    ];

    for (const tc of cases) {
      const { input } = buildInput({
        changed: tc.changed ?? [{ path: "apps/a/lib/a.ex", status: "M" }],
        candidateFiles: tc.files,
        baseFiles: tc.baseFiles,
        readBlobOverride: tc.readBlob,
      });
      const out = await provider.affected(input);
      expect(out.confidence, tc.name).toBe("heuristic");
      expect(out.precision, tc.name).toBe("project");
      expect(out.typecheckGraph.status, tc.name).toBe("unavailable");
      expect(out.typecheckGraph.reason, tc.name).toContain(tc.expectedReason);
      expect(out.targets[0]?.id, tc.name).toBe("elixir:all");
    }
  });
});

describe("Elixir provider xref parsing, graph validation, and base/candidate merges", () => {
  test("handles malformed, non-object, bad-label, ambiguous, empty, and uncompiled xref outputs", async () => {
    const provider: AffectedProvider = createElixirProvider();
    const badXrefCases: { name: string; stdout: string; expectedReason: string }[] = [
      { name: "empty stdout", stdout: "   \n", expectedReason: "not valid JSON" },
      { name: "bad prelude before JSON", stdout: "unexpected banner\n{}", expectedReason: "not valid JSON" },
      { name: "malformed JSON", stdout: "{bad json", expectedReason: "malformed JSON" },
      { name: "array JSON root", stdout: "[]", expectedReason: "root must be an object" },
      { name: "non-object sink map", stdout: '{"lib/core/calc.ex": []}', expectedReason: "must be an object" },
      {
        name: "unsupported edge label",
        stdout: '{"lib/web/handler.ex": {"lib/core/calc.ex": "dynamic"}}',
        expectedReason: "unsupported edge label",
      },
      {
        name: "empty graph despite lib .ex files",
        stdout: "{}",
        expectedReason: "empty despite Elixir lib source files",
      },
    ];
    for (const tc of badXrefCases) {
      const { input } = buildInput({
        changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
        rows: [
          [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
          [(c) => c.program === "mix", { stdout: tc.stdout }],
        ],
      });
      const out = await provider.affected(input);
      expect(out.confidence, tc.name).toBe("heuristic");
      expect(out.precision, tc.name).toBe("package");
      expect(out.typecheckGraph.status, tc.name).toBe("unavailable");
      expect(out.typecheckGraph.reason, tc.name).toContain(tc.expectedReason);
      expect(
        out.targets.map((t) => t.id),
        tc.name,
      ).toEqual(["elixir:billing", "elixir:core", "elixir:web"]);
    }

    // Ambiguous source and ambiguous sink paths in umbrella fail conservatively
    const collidingFiles: Record<string, string> = {
      ...UMBRELLA_FIXTURE_FILES,
      "apps/core/lib/shared.ex": "defmodule Core.Shared, do: :ok\n",
      "apps/web/lib/shared.ex": "defmodule Web.Shared, do: :ok\n",
    };
    for (const xrefJson of [
      '{"lib/shared.ex":{},"lib/core/calc.ex":{}}',
      '{"lib/core/calc.ex":{"lib/shared.ex":"runtime"}}',
    ]) {
      const { input } = buildInput({
        changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
        candidateFiles: collidingFiles,
        rows: [
          [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
          [(c) => c.program === "mix", { stdout: xrefJson }],
        ],
      });
      const out = await provider.affected(input);
      expect(out.confidence).toBe("heuristic");
      expect(out.typecheckGraph.reason).toContain("ambiguous");
    }

    // Already-prefixed umbrella xref path + unresolved external path + uncompiled Mix banner all succeed cleanly
    const { input: prefixedIn } = buildInput({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [
          (c) => c.program === "mix",
          {
            stdout: [
              "==> core",
              "Compiling 1 file (.ex)",
              "Generated core app",
              '{"apps/core/lib/core/calc.ex":{"deps/ext/lib/ext.ex":"runtime"},"apps/core/lib/core/formatter.ex":{},"apps/core/lib/core/macros.ex":{},"apps/core/lib/core/struct_def.ex":{},"apps/web/lib/web/handler.ex":{},"deps/ext/lib/ext.ex":{},"apps/billing/lib/billing/invoice.ex":{"apps/core/lib/core/calc.ex":"compile"}}',
            ].join("\n"),
          },
        ],
      ],
    });
    const prefixedOut = await provider.affected(prefixedIn);
    expect(prefixedOut.confidence).toBe("exact");
    expect(prefixedOut.targets.map((t) => t.id)).toEqual(["elixir:billing", "elixir:core", "elixir:web"]);
    expect(prefixedOut.targets[0]?.reasons.some((r) => r.includes("xref-compile"))).toBe(true);

    // Uncompiled fixture with real recorded banners works too
    const { input: uncompIn } = buildInput({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: RECORDED_UNCOMPILED_UMBRELLA_XREF_STDOUT }],
      ],
    });
    const uncompOut = await provider.affected(uncompIn);
    expect(uncompOut.confidence).toBe("exact");
    expect(uncompOut.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);
  });

  test("handles deletions, renames, base-only in_umbrella edges, deleted umbrella apps, cycles, and plain *_test.exs non-propagation", async () => {
    const provider: AffectedProvider = createElixirProvider();

    // 1. Base had web -> core, candidate removed in_umbrella dep; changing core still selects web via base edge!
    const baseFiles = { ...UMBRELLA_FIXTURE_FILES };
    const candFiles = {
      ...UMBRELLA_FIXTURE_FILES,
      "apps/web/mix.exs": "defmodule Web.MixProject do\n  def project, do: [app: :web, deps: []]\nend\n",
    };
    const { input: baseEdgeIn } = buildInput({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      baseFiles,
      candidateFiles: candFiles,
      rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
    });
    const baseEdgeOut = await provider.affected(baseEdgeIn);
    expect(baseEdgeOut.confidence).toBe("exact");
    expect(baseEdgeOut.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);

    // 2. Deleted lib/.ex and renamed lib/.ex across apps do not require old paths in candidate xref graph
    const { input: delRenIn } = buildInput({
      changed: [
        { path: "apps/core/lib/core/removed.ex", status: "D" },
        { path: "apps/billing/lib/billing/invoice.ex", oldPath: "apps/core/lib/core/moved.ex", status: "R" },
      ],
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: RECORDED_UMBRELLA_XREF_JSON }],
      ],
    });
    const delRenOut = await provider.affected(delRenIn);
    expect(delRenOut.confidence).toBe("exact");
    expect(delRenOut.targets.map((t) => t.id)).toEqual(["elixir:billing", "elixir:core", "elixir:web"]);
    expect(delRenOut.targets[1]?.reasons.some((r) => r.includes("deleted"))).toBe(true);
    expect(delRenOut.targets[1]?.reasons.some((r) => r.includes("renamed-from"))).toBe(true);
    expect(delRenOut.targets[0]?.reasons.some((r) => r.includes("renamed-to"))).toBe(true);

    // 3. Deleted entire umbrella app touched -> conservative fallback
    const candWithoutBilling = Object.fromEntries(
      Object.entries(UMBRELLA_FIXTURE_FILES).filter(([path]) => !path.startsWith("apps/billing/")),
    );
    const { input: delAppIn } = buildInput({
      changed: [{ path: "apps/billing/lib/billing/invoice.ex", status: "D" }],
      baseFiles: UMBRELLA_FIXTURE_FILES,
      candidateFiles: candWithoutBilling,
    });
    const delAppOut = await provider.affected(delAppIn);
    expect(delAppOut.confidence).toBe("heuristic");
    expect(delAppOut.typecheckGraph.reason).toContain("deleted umbrella app");
    expect(delAppOut.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);

    // 4. Plain *_test.exs change selects owning app ONLY (does NOT propagate to reverse dependent web)
    const { input: plainTestIn } = buildInput({
      changed: [{ path: "apps/core/test/core/calc_test.exs", status: "M" }],
    });
    const plainTestOut = await provider.affected(plainTestIn);
    expect(plainTestOut.targets.map((t) => t.id)).toEqual(["elixir:core"]);
    expect(plainTestOut.targets[0]?.reasons).toContain(
      "apps/core/test/core/calc_test.exs → elixir:core (app-test, Elixir 1.20.5)",
    );

    // 5. test_helper.exs change IS test-support and DOES propagate to reverse dependent web
    const { input: helperIn } = buildInput({
      changed: [{ path: "apps/core/test/test_helper.exs", status: "M" }],
    });
    const helperOut = await provider.affected(helperIn);
    expect(helperOut.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);
    expect(helperOut.targets[0]?.reasons.some((r) => r.includes("test-support"))).toBe(true);

    // 6. Cyclic + transitive reverse dependency graph terminates deterministically without infinite loops
    const cycleFiles: Record<string, string> = {
      "mix.exs": 'def project, do: [apps_path: "apps"]\n',
      "apps/a/mix.exs": "def project, do: [app: :a, deps: [{:c, in_umbrella: true}]]\n",
      "apps/a/lib/a.ex": "defmodule A, do: :ok\n",
      "apps/b/mix.exs": "def project, do: [app: :b, deps: [{:a, in_umbrella: true}]]\n",
      "apps/b/lib/b.ex": "defmodule B, do: :ok\n",
      "apps/c/mix.exs": "def project, do: [app: :c, deps: [{:b, in_umbrella: true}]]\n",
      "apps/c/lib/c.ex": "defmodule C, do: :ok\n",
    };
    const { input: cycleIn } = buildInput({
      changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
      candidateFiles: cycleFiles,
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [
          (c) => c.program === "mix",
          {
            stdout:
              '{"lib/a.ex":{"lib/c.ex":"runtime"},"lib/b.ex":{"lib/a.ex":"runtime"},"lib/c.ex":{"lib/b.ex":"runtime"}}',
          },
        ],
      ],
    });
    const cycleOut = await provider.affected(cycleIn);
    expect(cycleOut.targets.map((t) => t.id)).toEqual(["elixir:a", "elixir:b", "elixir:c"]);
  });

  test("handles tool failures, argv validation edge cases, non-Elixir touches, UNBORN base, staged fallback, and single-app edge cases", async () => {
    const provider: AffectedProvider = createElixirProvider();

    // 1. Non-Elixir touches (docs / TS) return empty verified output without spawning elixir or mix
    const { input: docIn, calls: docCalls } = buildInput({
      changed: [{ path: "docs/readme.md", status: "M" }],
    });
    const docOut = await provider.affected(docIn);
    expect(docOut).toEqual({
      targets: [],
      claimed: [],
      precision: "package",
      confidence: "exact",
      typecheckGraph: { status: "verified", reason: "no Elixir inputs changed" },
    });
    expect(docCalls).toEqual([]);

    // 2. Polyglot change (both Elixir app file and non-Elixir file) claims only the Elixir app file
    const { input: polyIn } = buildInput({
      changed: [
        { path: "apps/billing/lib/billing/invoice.ex", status: "M" },
        { path: "packages/ui/button.ts", status: "M" },
      ],
    });
    const polyOut = await provider.affected(polyIn);
    expect(polyOut.claimed).toEqual(["apps/billing/lib/billing/invoice.ex"]);
    expect(polyOut.targets.map((t) => t.id)).toEqual(["elixir:billing"]);

    // 3. Broken workspace + non-Elixir doc change returns empty; broken workspace + .heex triggers conservative fallback
    const brokenFiles = { "mix.exs": "def project, do: [apps_path: @dyn]\n", "docs/a.md": "", "lib/view.heex": "" };
    const { input: brokenDoc } = buildInput({
      changed: [{ path: "docs/a.md", status: "M" }],
      candidateFiles: brokenFiles,
    });
    expect((await provider.affected(brokenDoc)).targets).toEqual([]);
    const { input: brokenHeex } = buildInput({
      changed: [{ path: "lib/view.heex", status: "M" }],
      candidateFiles: brokenFiles,
    });
    expect((await provider.affected(brokenHeex)).confidence).toBe("heuristic");

    // 4. Root mix.exs / mix.lock / config/* trigger all required targets with heuristic confidence (guarantees mode=full even for nested config/<subdir>/*.exs)
    for (const rootPath of ["mix.exs", "mix.lock", "config/runtime.exs"]) {
      const { input } = buildInput({ changed: [{ path: rootPath, status: "M" }] });
      const out = await provider.affected(input);
      expect(out.claimed).toEqual([]);
      expect(out.confidence).toBe("heuristic");
      expect(out.typecheckGraph.status).toBe("unavailable");
      expect(out.targets.map((t) => t.id)).toEqual(["elixir:billing", "elixir:core", "elixir:web"]);
    }

    // 5. gates.test validation: flags with values, missing flag value, positional arg, -- separator, non-mix test, --stale only
    const { input: flagOk } = buildInput({
      changed: [{ path: "apps/billing/lib/billing/invoice.ex", status: "M" }],
      testCmd: ["mix", "test", "--exclude", "slow", "--warnings-as-errors"],
    });
    const flagOkOut = await provider.affected(flagOk);
    expect(flagOkOut.confidence).toBe("exact");
    expect(flagOkOut.targets[0]?.commands.test).toEqual([
      "mix",
      "test",
      "--exclude",
      "slow",
      "--warnings-as-errors",
      "apps/billing/test",
    ]);

    for (const [testCmd, expectedReason, expectedFallback] of [
      [["mix", "test", "--exclude"], "missing its value", ["mix", "test", "--exclude"]],
      [
        ["mix", "test", "apps/core/test/one_test.exs"],
        "positional arguments",
        ["mix", "test", "apps/core/test/one_test.exs"],
      ],
      [["mix", "test", "--", "foo"], "positional arguments", ["mix", "test", "--", "foo"]],
      [["./bin/test"], "not a verifiable complete-app mix test", ["./bin/test"]],
      [["--stale"], "--stale", ["mix", "test"]],
    ] as const) {
      const { input } = buildInput({
        changed: [{ path: "apps/billing/lib/billing/invoice.ex", status: "M" }],
        testCmd: [...testCmd],
      });
      const out = await provider.affected(input);
      expect(out.confidence).toBe("heuristic");
      expect(out.typecheckGraph.reason).toContain(expectedReason);
      expect(out.targets[0]?.commands.test).toEqual([...expectedFallback]);
    }

    // 6. gates.typecheck validation: positional arg on mix compile or non-mix command yields unavailable typecheckGraph
    for (const tcCmd of [
      ["mix", "compile", "elixir"],
      ["pnpm", "typecheck"],
    ]) {
      const { input } = buildInput({
        changed: [{ path: "apps/billing/lib/billing/invoice.ex", status: "M" }],
        typecheckCmd: tcCmd,
      });
      const out = await provider.affected(input);
      expect(out.confidence).toBe("exact");
      expect(out.typecheckGraph.status).toBe("unavailable");
      expect(out.targets[0]?.commands.typecheck).toBeUndefined();
    }

    // 6b. several typecheck argvs (one per compiler project) cannot be rewritten per Elixir app: full fallback
    {
      const { input } = buildInput({
        changed: [{ path: "apps/billing/lib/billing/invoice.ex", status: "M" }],
        typecheckCmd: [
          ["mix", "compile", "--warnings-as-errors"],
          ["mix", "compile", "--warnings-as-errors", "--force"],
        ],
      });
      const out = await provider.affected(input);
      expect(out.confidence).toBe("exact");
      expect(out.typecheckGraph.status).toBe("unavailable");
      expect(out.typecheckGraph.reason).toContain("not a verifiable complete-app mix compile argv");
      expect(out.targets[0]?.commands.typecheck).toBeUndefined();
      expect(out.targets[0]?.commands.test).toEqual(["mix", "test", "apps/billing/test"]);
    }

    // 7. elixir tool errors: ENOENT, non-zero empty stderr, unparseable version, omitEnv
    for (const [rows, expectedReason] of [
      [[[(c: { program: string }) => c.program === "elixir", { throwNotFound: true }]] as Row[], "ENOENT"],
      [[[(c: { program: string }) => c.program === "elixir", { status: 2, stderr: "" }]] as Row[], "exit 2"],
      [
        [[(c: { program: string }) => c.program === "elixir", { stdout: "unknown" }]] as Row[],
        "cannot parse Elixir version",
      ],
    ] as const) {
      const { input } = buildInput({
        changed: [{ path: "apps/billing/lib/billing/invoice.ex", status: "M" }],
        rows,
        omitEnv: true,
      });
      const out = await provider.affected(input);
      expect(out.confidence).toBe("heuristic");
      expect(out.typecheckGraph.reason).toContain(expectedReason);
    }

    // 8. UNBORN base + staged fallback to revision key + root mix.exs only in base + single-app edge cases
    const singleFiles: Record<string, string> = {
      "mix.exs": "def project, do: [app: :solo, deps: []]\n",
      "lib/solo/calc.ex": "defmodule Solo.Calc, do: :ok\n",
      "lib/solo/worker.ex": "defmodule Solo.Worker, do: :ok\n",
      "priv/data.txt": "hello\n",
      "test/solo/calc_test.exs": "defmodule Solo.CalcTest, do: :ok\n",
    };
    const { input: unbornIn } = buildInput({
      changed: [{ path: "lib/solo/calc.ex", status: "A" }],
      base: "UNBORN",
      head: "STAGED",
      staged: true,
      baseFiles: {},
      candidateFiles: singleFiles,
      readBlobOverride: async (rev, path) => (rev === "STAGED" ? singleFiles[path] : undefined),
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: RECORDED_SINGLE_APP_XREF_JSON }],
      ],
    });
    const unbornOut = await provider.affected(unbornIn);
    expect(unbornOut.confidence).toBe("exact");
    expect(unbornOut.targets[0]?.id).toBe("elixir:solo");
    expect(unbornOut.targets[0]?.nonImportInputs).toEqual(["mix.exs", "priv/data.txt"]);
    expect(unbornOut.targets[0]?.reasons).toContain(
      "hint (informational only, full app selected): lib/solo/calc.ex → test/solo/calc_test.exs",
    );

    // Single-app with --stale in gates.test refuses narrowing
    const { input: singleStale } = buildInput({
      changed: [{ path: "lib/solo/calc.ex", status: "M" }],
      candidateFiles: singleFiles,
      testCmd: ["mix", "test", "--stale"],
    });
    const singleStaleOut = await provider.affected(singleStale);
    expect(singleStaleOut.confidence).toBe("heuristic");
    expect(singleStaleOut.targets[0]?.commands.test).toEqual(["mix", "test"]);

    // Single-app with empty lib (only test file) accepts empty xref graph `{}`
    const noLibSingle: Record<string, string> = {
      "mix.exs": "def project, do: [app: :empty_lib, deps: []]\n",
      "test/empty_test.exs": "defmodule EmptyTest, do: :ok\n",
    };
    const { input: emptyLibIn } = buildInput({
      changed: [{ path: "test/empty_test.exs", status: "M" }],
      candidateFiles: noLibSingle,
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: "{}" }],
      ],
    });
    const emptyLibOut = await provider.affected(emptyLibIn);
    expect(emptyLibOut.confidence).toBe("exact");
    expect(emptyLibOut.targets[0]?.id).toBe("elixir:empty_lib");
    expect(emptyLibOut.targets[0]?.nonImportInputs).toEqual(["mix.exs"]);

    // Umbrella app with no nonImportInputs omits nonImportInputs field cleanly (e.g. only lib/ file in allFiles)
    const minimalUmbrella: Record<string, string> = {
      "mix.exs": 'def project, do: [apps_path: "apps"]\n',
      "apps/a/mix.exs": "def project, do: [app: :a, deps: []]\n",
      "apps/a/lib/a.ex": "defmodule A, do: :ok\n",
    };
    const { input: minIn } = buildInput({
      changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
      candidateFiles: minimalUmbrella,
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: '{"lib/a.ex":{}}' }],
      ],
    });
    // Include umbrella app config/ and priv/ in nonImportInputs check
    const withConfigPriv: Record<string, string> = {
      ...minimalUmbrella,
      "apps/a/config/dev.exs": "import Config\n",
      "apps/a/priv/seed.sql": "select 1;\n",
    };
    const { input: cfgPrivIn } = buildInput({
      changed: [{ path: "apps/a/config/dev.exs", status: "M" }],
      candidateFiles: withConfigPriv,
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: '{"lib/a.ex":{}}' }],
      ],
    });
    expect((await provider.affected(minIn)).targets[0]?.nonImportInputs).toEqual(["apps/a/mix.exs"]);
    expect((await provider.affected(cfgPrivIn)).targets[0]?.nonImportInputs).toEqual([
      "apps/a/config/dev.exs",
      "apps/a/mix.exs",
      "apps/a/priv/seed.sql",
    ]);

    // Umbrella detected solely by apps/*/mix.exs even when root mix.exs omits explicit apps_path
    const implicitUmbrella: Record<string, string> = {
      "mix.exs": "defmodule Implicit.MixProject, do: :ok\n",
      "apps/a/mix.exs": "def project, do: [app: :a, deps: []]\n",
      "apps/a/lib/a.ex": "defmodule A, do: :ok\n",
    };
    const { input: implIn } = buildInput({
      changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
      candidateFiles: implicitUmbrella,
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: '{"lib/a.ex":{}}' }],
      ],
    });
    expect((await provider.affected(implIn)).targets.map((t) => t.id)).toEqual(["elixir:a"]);

    // Root mix.exs deleted in head (read from base) still detects root global change cleanly
    const { input: delRootMix } = buildInput({
      changed: [{ path: "mix.exs", status: "D" }],
      baseFiles: singleFiles,
      candidateFiles: { "lib/solo/calc.ex": singleFiles["lib/solo/calc.ex"] as string },
    });
    const delRootOut = await provider.affected(delRootMix);
    expect(delRootOut.typecheckGraph.reason).toContain("mix.exs");
  });

  test("kills remaining regex, comment-stripper, parser, graph, propagation, and deterministic-sort mutants", async () => {
    const provider: AffectedProvider = createElixirProvider();

    // 1. Version parser multi-space and multi-digit major/patch
    expect(parseElixirVersion("Elixir  10.20.12\n")).toEqual({
      raw: "10.20.12",
      major: 10,
      minor: 20,
      patch: 12,
    });

    // 2. Comment stripping with real comments vs escaped quotes + '#' inside strings & charlists + double spaces + trailing slash
    const commentFiles: Record<string, string> = {
      "mix.exs": [
        "# apps_path: @broken_comment",
        '  @s "# not a comment \\"escaped\\" # still string"',
        "  @c '# charlist \\'escaped\\' # still charlist'",
        '  def project, do: [apps_path:  "services/"] # apps_path: @trailing',
      ].join("\n"),
      "services/a/mix.exs": [
        '  @empty "", @str "# \\" #", app:  :a_app # {:phantom_after_str, in_umbrella: true}',
        '  @chr \'# \\\' #\'; test_paths:  ["z_tests/", "a_tests"], # {:phantom_after_char, in_umbrella: true}',
        "  # {:phantom_commented_out, in_umbrella: true}",
        "  deps: [] # {:phantom_trailing, in_umbrella: true}",
      ].join("\n"),
      "services/a/lib/a.ex": "defmodule A, do: :ok\n",
      "services/a/a_tests/support/case.ex": "defmodule A.Case, do: :ok\n",
      "services/a/a_tests/a_test.exs": "defmodule ATest, do: :ok\n",
      "services/a/z_tests/z_test.exs": "defmodule ZTest, do: :ok\n",
      // Leading tuple at index 0 of file + quoted dep with spaces + second tuple after fromIndex
      "services/b/mix.exs": '{ :"a_app" , in_umbrella:  true }, {:ignored, opts: {}}\napp:  :b_app\n',
      "services/b/lib/b.ex": "defmodule B, do: :ok\n",
      "other/stray/mix.exs": "not under services/\n",
    };
    const { input: commentIn, calls: commentCalls } = buildInput({
      changed: [{ path: "services/a/lib/a.ex", status: "M" }],
      candidateFiles: commentFiles,
      declaredEnv: ["ELIXIR_TEST_SENTINEL"],
      extraEnv: { ELIXIR_TEST_SENTINEL: "from-repo-env" },
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [
          (c) => c.program === "mix",
          {
            stdout:
              '  \n  ==> a_app  \n  Compiling 1 file (.ex)  \n  Compiling 12 files (.ex)  \n  Generated a_app app  \n  {"lib/a.ex":{},"lib/b.ex":{}}  \n\n',
          },
        ],
      ],
    });
    const commentOut = await provider.affected(commentIn);
    expect(commentCalls[0]?.env?.ELIXIR_TEST_SENTINEL).toBe("from-repo-env");
    expect(commentOut.confidence).toBe("exact");
    expect(commentOut.typecheckGraph).toEqual({
      status: "verified",
      reason: "verified Elixir 1.20.5 app graph and explicit mix compile argv",
    });
    expect(commentOut.targets.map((t) => t.id)).toEqual(["elixir:a_app", "elixir:b_app"]);
    expect(commentOut.targets[0]?.commands.test).toEqual(["mix", "test", "services/a/a_tests", "services/a/z_tests"]);
    expect(commentOut.targets[0]?.commands.typecheck).toEqual([
      "mix",
      "do",
      "--app",
      "a_app",
      "compile",
      "--warnings-as-errors",
    ]);
    expect(commentOut.targets[0]?.files).toEqual([
      "services/a/a_tests/a_test.exs",
      "services/a/a_tests/support/case.ex",
      "services/a/lib/a.ex",
      "services/a/mix.exs",
      "services/a/z_tests/z_test.exs",
    ]);

    // 3. Multi-testPaths: spec/support/* is test-support and spec/foo_test.exs is plain app-test (kills some->every)
    const { input: multiSupport } = buildInput({
      changed: [{ path: "services/a/a_tests/support/case.ex", status: "M" }],
      candidateFiles: commentFiles,
      rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
    });
    const multiSupportOut = await provider.affected(multiSupport);
    expect(multiSupportOut.targets.map((t) => t.id)).toEqual(["elixir:a_app", "elixir:b_app"]);
    expect(multiSupportOut.targets[0]?.reasons[0]).toContain("test-support");
    expect(multiSupportOut.typecheckGraph).toEqual({
      status: "verified",
      reason: "verified Elixir 1.18.4 (< 1.19) umbrella app graph and explicit mix compile argv",
    });

    const { input: multiPlainTest } = buildInput({
      changed: [{ path: "services/a/a_tests/a_test.exs", status: "M" }],
      candidateFiles: commentFiles,
      rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
    });
    expect((await provider.affected(multiPlainTest)).targets.map((t) => t.id)).toEqual(["elixir:a_app"]);

    // 4. Parser negative killers: bad test_paths anchors, x{:fake} outside tuple, bad quoted dep, inner tuple, sorted unknown deps
    const parserNegatives: { files: Record<string, string>; expectedReason: string }[] = [
      {
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": 'app: :a, test_paths: [foo"spec"]',
          "apps/a/lib/a.ex": "",
        },
        expectedReason: "non-literal test_paths",
      },
      {
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": 'app: :a, test_paths: ["spec"bar]',
          "apps/a/lib/a.ex": "",
        },
        expectedReason: "non-literal test_paths",
      },
      {
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "x{:fake, :y} app: :a, in_umbrella: true",
          "apps/a/lib/a.ex": "",
        },
        expectedReason: "dynamic in_umbrella dependency",
      },
      {
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": 'app: :a, deps: [{:"bad-dep", in_umbrella: true}]',
          "apps/a/lib/a.ex": "",
        },
        expectedReason: "dynamic deps entry",
      },
      {
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, extra: [{bad, {:inner, :x}, in_umbrella: true}]",
          "apps/a/lib/a.ex": "",
        },
        expectedReason: "dynamic in_umbrella dependency",
      },
      {
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: [{:z_ghost, in_umbrella: true}, {:a_ghost, in_umbrella: true}]",
          "apps/a/lib/a.ex": "",
        },
        expectedReason: "unknown umbrella dependency :a_ghost",
      },
      {
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/z/mix.exs": "def project, do: []",
          "apps/a/mix.exs": "def project, do: []",
          "apps/a/lib/a.ex": "",
        },
        expectedReason: "apps/a/mix.exs does not declare a static app atom",
      },
    ];
    for (const tc of parserNegatives) {
      const { input } = buildInput({
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        candidateFiles: tc.files,
      });
      const out = await provider.affected(input);
      expect(out.confidence).toBe("heuristic");
      expect(out.typecheckGraph.reason).toContain(tc.expectedReason);
      expect(out.targets[0]?.commands.typecheck).toBeUndefined();
    }

    // 5. Banner negative killers: bad prefix before ==>, non-digit count, whitespace app name, second line invalid
    for (const badStdout of [
      'prefix ==> core\n{"lib/core/calc.ex":{}}',
      'Compiling ab files (.ex)\n{"lib/core/calc.ex":{}}',
      'Generated  app\n{"lib/core/calc.ex":{}}',
      '==> core\nNOT A BANNER\n{"lib/core/calc.ex":{}}',
    ]) {
      const { input } = buildInput({
        changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
        rows: [
          [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
          [(c) => c.program === "mix", { stdout: badStdout }],
        ],
      });
      const out = await provider.affected(input);
      expect(out.confidence).toBe("heuristic");
      expect(out.typecheckGraph.reason).toContain("not valid JSON");
      expect(out.targets[0]?.commands.typecheck).toBeUndefined();
    }

    // 6. readRevisionFile UNBORN skip & staged head vs real base isolation
    const unbornCalledWithUnborn: string[] = [];
    const { input: unbornCheck } = buildInput({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "A" }],
      base: "UNBORN",
      baseFiles: { "apps/core/mix.exs": "broken" },
      readBlobOverride: async (rev, path) => {
        if (rev === "UNBORN") {
          unbornCalledWithUnborn.push(path);
          return "broken";
        }
        return UMBRELLA_FIXTURE_FILES[path];
      },
    });
    expect((await provider.affected(unbornCheck)).confidence).toBe("exact");
    expect(unbornCalledWithUnborn).toEqual([]);

    const stagedCand: Record<string, string> = {
      ...UMBRELLA_FIXTURE_FILES,
      "apps/web/mix.exs": "def project, do: [app: :web, deps: []]\n",
    };
    const { input: stagedWithBase } = buildInput({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      staged: true,
      head: "STAGED",
      base: BASE,
      baseFiles: UMBRELLA_FIXTURE_FILES,
      candidateFiles: stagedCand,
      readBlobOverride: async (rev, path) =>
        rev === "" ? stagedCand[path] : rev === BASE ? UMBRELLA_FIXTURE_FILES[path] : undefined,
      rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
    });
    // Base had web -> core even though staged removed it; must still select web!
    expect((await provider.affected(stagedWithBase)).targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);

    // 7. Base edge filtering (renamed base app atom, unreadable base blob fails closed) + candidate-only new in_umbrella edge + reversed dir/app sort
    const baseEdgeFiles: Record<string, string> = {
      "mix.exs": 'apps_path: "apps"',
      "apps/dir_a/mix.exs": "app: :z_name, deps: []",
      "apps/dir_a/lib/z.ex": "defmodule Z, do: :ok\n",
      "apps/dir_a/test/z_test.exs": "defmodule ZTest, do: :ok\n",
      "apps/dir_z/mix.exs": "app: :a_name, deps: [{:z_name, in_umbrella: true}]",
      "apps/dir_z/lib/a.ex": "defmodule A, do: :ok\n",
      "apps/dir_z/test/a_test.exs": "defmodule ATest, do: :ok\n",
    };
    const baseOld: Record<string, string> = {
      "mix.exs": 'apps_path: "apps"',
      "apps/dir_a/mix.exs": "app: :old_renamed, deps: [{:z_name, in_umbrella: true}]",
      "apps/dir_z/mix.exs": "app: :a_name, deps: []",
    };
    const { input: candNewDep } = buildInput({
      changed: [{ path: "apps/dir_a/lib/z.ex", status: "M" }],
      baseFiles: baseOld,
      candidateFiles: baseEdgeFiles,
      rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
    });
    const candNewDepOut = await provider.affected(candNewDep);
    expect(candNewDepOut.confidence).toBe("exact");
    expect(candNewDepOut.targets.map((t) => t.id)).toEqual(["elixir:a_name", "elixir:z_name"]);

    // Unreadable base child manifest in baseFiles fails closed (never silently skips)
    const { input: unreadableBaseChild } = buildInput({
      changed: [{ path: "apps/dir_a/lib/z.ex", status: "M" }],
      baseFiles: baseOld,
      candidateFiles: baseEdgeFiles,
      readBlobOverride: async (rev, path) => {
        if (rev === HEAD) return baseEdgeFiles[path];
        if (rev === BASE && path === "apps/dir_z/mix.exs") return undefined;
        return baseOld[path];
      },
      rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
    });
    const unreadableBaseChildOut = await provider.affected(unreadableBaseChild);
    expect(unreadableBaseChildOut.confidence).toBe("heuristic");
    expect(unreadableBaseChildOut.typecheckGraph.reason).toContain("cannot read base apps/dir_z/mix.exs");
    expect(unreadableBaseChildOut.targets.map((t) => t.id)).toEqual(["elixir:all"]);

    // Reversed dir/app names in fallback sort strictly by app name ["elixir:a_name", "elixir:z_name"]
    const { input: unsortedFallback } = buildInput({
      changed: [{ path: "apps/dir_a/lib/z.ex", status: "M" }],
      candidateFiles: baseEdgeFiles,
      rows: [[(c) => c.program === "elixir", { status: 1, stderr: "   \n" }]],
    });
    const unsortedOut = await provider.affected(unsortedFallback);
    expect(unsortedOut.targets.map((t) => t.id)).toEqual(["elixir:a_name", "elixir:z_name"]);
    expect(unsortedOut.targets[0]?.commands.test).toEqual(["mix", "test", "apps/dir_z/test"]);
    expect(unsortedOut.targets[0]?.commands.typecheck).toBeUndefined();
    expect(unsortedOut.typecheckGraph.reason).toContain("exit 1");

    // Implicit umbrella with manifests ONLY in candidate vs ONLY in base
    const { input: candOnlyUmbrella } = buildInput({
      changed: [{ path: "apps/a/lib/a.ex", status: "A" }],
      baseFiles: { "mix.exs": "defmodule Root, do: :ok\n" },
      candidateFiles: {
        "mix.exs": "defmodule Root, do: :ok\n",
        "apps/a/mix.exs": "app: :a, deps: []",
        "apps/a/lib/a.ex": "",
      },
      rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
    });
    expect((await provider.affected(candOnlyUmbrella)).targets.map((t) => t.id)).toEqual(["elixir:a"]);

    const { input: baseOnlyUmbrella } = buildInput({
      changed: [{ path: "apps/a/lib/a.ex", status: "D" }],
      baseFiles: {
        "mix.exs": "defmodule Root, do: :ok\n",
        "apps/a/mix.exs": "app: :a, deps: []",
        "apps/a/lib/a.ex": "",
      },
      candidateFiles: { "mix.exs": "defmodule Root, do: :ok\n" },
    });
    const baseOnlyOut = await provider.affected(baseOnlyUmbrella);
    expect(baseOnlyOut.confidence).toBe("heuristic");
    expect(baseOnlyOut.typecheckGraph.reason).toContain("no umbrella app mix.exs");

    // 8. Xref node/edge edge cases: sink-only node, incomplete graph, mix failure, xref-only reverse edge, unresolved-only graph
    const { input: sinkOnlyIn } = buildInput({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [
          (c) => c.program === "mix",
          {
            stdout:
              '{"lib/billing/invoice.ex":{},"lib/core/macros.ex":{},"lib/core/struct_def.ex":{},"lib/web/handler.ex":{"lib/core/calc.ex":"runtime"},"lib/core/formatter.ex":{"lib/core/calc.ex":"runtime","deps/ext/b.ex":"runtime"},"deps/ext/a.ex":{"lib/core/calc.ex":"runtime"}}',
          },
        ],
      ],
    });
    const sinkOnlyOut = await provider.affected(sinkOnlyIn);
    expect(sinkOnlyOut.confidence).toBe("exact");
    expect(sinkOnlyOut.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);
    expect(sinkOnlyOut.targets[0]?.reasons.some((r) => r.includes("xref-runtime"))).toBe(false);

    // Incomplete xref graph (changed apps/core/lib/core/calc.ex missing from graph) -> conservative fallback
    const { input: incompleteIn } = buildInput({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: '{"lib/billing/invoice.ex":{},"lib/web/handler.ex":{}}' }],
      ],
    });
    const incompleteOut = await provider.affected(incompleteIn);
    expect(incompleteOut.confidence).toBe("heuristic");
    expect(incompleteOut.typecheckGraph.reason).toContain("incomplete: missing apps/core/lib/core/calc.ex");

    // Failing mix command -> conservative fallback
    const { input: mixFailIn } = buildInput({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { status: 1, stderr: "mix crashed" }],
      ],
    });
    const mixFailOut = await provider.affected(mixFailIn);
    expect(mixFailOut.confidence).toBe("heuristic");
    expect(mixFailOut.typecheckGraph.reason).toContain("mix crashed");

    // Xref-only reverse edge (no in_umbrella in mix.exs) merges into reverseGraph
    const xrefOnlyFiles: Record<string, string> = {
      ...UMBRELLA_FIXTURE_FILES,
      "apps/web/mix.exs": "def project, do: [app: :web, deps: []]\n",
    };
    const { input: xrefOnlyIn } = buildInput({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      candidateFiles: xrefOnlyFiles,
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [
          (c) => c.program === "mix",
          {
            stdout:
              '{"lib/billing/invoice.ex":{},"lib/core/calc.ex":{},"lib/core/formatter.ex":{},"lib/core/macros.ex":{},"lib/core/struct_def.ex":{},"lib/web/handler.ex":{"lib/core/calc.ex":"runtime"}}',
          },
        ],
      ],
    });
    const xrefOnlyOut = await provider.affected(xrefOnlyIn);
    expect(xrefOnlyOut.confidence).toBe("exact");
    expect(xrefOnlyOut.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);

    const { input: onlyUnresolved } = buildInput({
      changed: [{ path: "apps/core/test/core/calc_test.exs", status: "M" }],
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: '{"deps/ext/a.ex":{"deps/ext/b.ex":"runtime"}}' }],
      ],
    });
    expect((await provider.affected(onlyUnresolved)).typecheckGraph.reason).toContain("empty despite Elixir lib");

    // 9. isPlainAppTestFile / isTestSupportPath / conventionalTestHint exact boundaries
    const boundaryFiles: Record<string, string> = {
      ...UMBRELLA_FIXTURE_FILES,
      "apps/core/test/support/helper_test.exs": "defmodule HelperTest, do: :ok\n",
      "apps/core/lib/core/fake_test.exs": "defmodule FakeTest, do: :ok\n",
      "apps/core/test/fixtures/data.json": "{}\n",
      "apps/core/src/core/calc.ex": "not lib (same 3-char prefix length)\n",
      "apps/core/priv/schema.sql": "select 1;\n",
    };
    for (const [path, expectedTag] of [
      ["apps/core/test/support/helper_test.exs", "test-support"],
      ["apps/core/lib/core/fake_test.exs", "app-source"],
      ["apps/core/test/fixtures/data.json", "app-source"],
      ["apps/core/src/core/calc.ex", "app-source"],
      ["apps/core/priv/schema.sql", "app-source"],
    ] as const) {
      const { input } = buildInput({
        changed: [{ path, status: "M" }],
        candidateFiles: boundaryFiles,
      });
      const out = await provider.affected(input);
      expect(
        out.targets.map((t) => t.id),
        path,
      ).toEqual(["elixir:core", "elixir:web"]);
      expect(
        out.targets[0]?.reasons.some((r) => r.includes(expectedTag)),
        path,
      ).toBe(true);
      expect(
        out.targets[0]?.reasons.some((r) => r.includes("hint")),
        path,
      ).toBe(false);
    }

    // Changed lib file without conventional test file emits NO hint
    const { input: noHintIn } = buildInput({
      changed: [{ path: "apps/core/lib/core/macros.ex", status: "M" }],
    });
    const noHintOut = await provider.affected(noHintIn);
    expect(noHintOut.targets[0]?.reasons.some((r) => r.includes("hint"))).toBe(false);

    // 10. Argv killers: mix check, other test, mix test --, other compile, mix compile --flag positional, single-app custom test
    for (const testCmd of [
      ["mix", "check"],
      ["other", "test"],
      ["mix", "test", "--"],
    ]) {
      const { input } = buildInput({
        changed: [{ path: "apps/billing/lib/billing/invoice.ex", status: "M" }],
        testCmd,
      });
      expect((await provider.affected(input)).confidence).toBe("heuristic");
    }
    for (const typecheckCmd of [
      ["other", "compile"],
      ["mix", "dialyzer"],
      ["mix", "compile", "--warnings-as-errors", "elixir"],
    ]) {
      const { input } = buildInput({
        changed: [{ path: "apps/billing/lib/billing/invoice.ex", status: "M" }],
        typecheckCmd,
      });
      const tcOut = await provider.affected(input);
      expect(tcOut.typecheckGraph.status).toBe("unavailable");
      expect(tcOut.targets.map((t) => t.id)).toEqual(["elixir:billing"]);
    }

    const singleUnsorted: Record<string, string> = {
      "docs/readme.md": "# doc\n",
      "test/solo/calc_test.exs": "defmodule Solo.CalcTest, do: :ok\n",
      "lib/solo/calc.ex": "defmodule Solo.Calc, do: :ok\n",
      "mix.exs": "def project, do: [app: :solo, deps: []]\n",
    };
    const { input: singleCustomTest } = buildInput({
      changed: [{ path: "lib/solo/calc.ex", status: "M" }],
      candidateFiles: singleUnsorted,
      testCmd: ["./custom-test-runner"],
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: '{"lib/solo/calc.ex":{}}' }],
      ],
    });
    const singleCustomOut = await provider.affected(singleCustomTest);
    expect(singleCustomOut.confidence).toBe("exact");
    expect(singleCustomOut.targets[0]?.commands.test).toEqual(["./custom-test-runner"]);
    expect(singleCustomOut.targets[0]?.commands.typecheck).toEqual(["mix", "compile", "--warnings-as-errors"]);
    expect(singleCustomOut.targets[0]?.files).toEqual(["lib/solo/calc.ex", "mix.exs", "test/solo/calc_test.exs"]);

    // 11. Unsorted allFiles in elixir:all fallback + broken workspace .ex.md non-match
    const { input: allFallbackSort } = buildInput({
      changed: [{ path: "lib/view.ex", status: "M" }],
      candidateFiles: { "z.txt": "", "mix.exs": "apps_path: @dyn", "a.txt": "", "lib/view.ex": "" },
    });
    expect((await provider.affected(allFallbackSort)).targets[0]?.files).toEqual([
      "a.txt",
      "lib/view.ex",
      "mix.exs",
      "z.txt",
    ]);
    const { input: exMdNotElixir } = buildInput({
      changed: [{ path: "docs/guide.ex.md", status: "M" }],
      candidateFiles: { "mix.exs": "apps_path: @dyn", "docs/guide.ex.md": "" },
    });
    expect((await provider.affected(exMdNotElixir)).targets).toEqual([]);

    // 12. Diamond + non-start cycle (b_mid <-> c) with dir_1 (:z_mid) before dir_2 (:b_mid) kills visited.add and edges.sort
    const diamondCycle: Record<string, string> = {
      "mix.exs": 'apps_path: "apps"',
      "apps/a/mix.exs": "app: :a, deps: []",
      "apps/a/lib/a.ex": "",
      "apps/dir_1/mix.exs": "app: :z_mid, deps: [{:a, in_umbrella: true}]",
      "apps/dir_1/lib/z.ex": "",
      "apps/dir_2/mix.exs": "app: :b_mid, deps: [{:a, in_umbrella: true}, {:c, in_umbrella: true}]",
      "apps/dir_2/lib/b.ex": "",
      "apps/c/mix.exs": "app: :c, deps: [{:b_mid, in_umbrella: true}]",
      "apps/c/lib/c.ex": "",
      "apps/top/mix.exs": "app: :top, deps: [{:z_mid, in_umbrella: true}, {:b_mid, in_umbrella: true}]",
      "apps/top/lib/top.ex": "",
      "apps/leaf/mix.exs": "app: :leaf, deps: [{:top, in_umbrella: true}]",
      "apps/leaf/lib/leaf.ex": "",
    };
    const { input: dcIn } = buildInput({
      changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
      candidateFiles: diamondCycle,
      rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
    });
    const dcOut = await provider.affected(dcIn);
    expect(dcOut.targets.map((t) => t.id)).toEqual([
      "elixir:a",
      "elixir:b_mid",
      "elixir:c",
      "elixir:leaf",
      "elixir:top",
      "elixir:z_mid",
    ]);
    // Because edges from `a` sort `b_mid` before `z_mid`, `top` is first reached through `b_mid`, so `leaf` records `a → b_mid → top → leaf`
    expect(dcOut.targets.find((t) => t.id === "elixir:leaf")?.reasons).toEqual([
      "apps/a/lib/a.ex → elixir:a → elixir:b_mid → elixir:top → elixir:leaf (in_umbrella, Elixir 1.18.4 < 1.19 app-level)",
    ]);

    // 13. Unsorted claimed, reasons, and rootGlobals sort deterministically
    const { input: sortIn } = buildInput({
      changed: [
        { path: "apps/web/lib/web/handler.ex", status: "M" },
        { path: "apps/core/lib/core/struct_def.ex", status: "M" },
        { path: "apps/core/lib/core/calc.ex", status: "M" },
      ],
    });
    const sortOut = await provider.affected(sortIn);
    expect(sortOut.claimed).toEqual([
      "apps/core/lib/core/calc.ex",
      "apps/core/lib/core/struct_def.ex",
      "apps/web/lib/web/handler.ex",
    ]);
    expect(sortOut.targets[0]?.reasons).toEqual([
      "apps/core/lib/core/calc.ex → elixir:core (app-source, Elixir 1.20.5)",
      "apps/core/lib/core/struct_def.ex → elixir:core (app-source, Elixir 1.20.5)",
      "hint (informational only, full app selected): apps/core/lib/core/calc.ex → apps/core/test/core/calc_test.exs",
    ]);

    const { input: rootSortIn } = buildInput({
      changed: [
        { path: "mix.lock", status: "M" },
        { path: "config/config.exs", status: "M" },
      ],
    });
    const rootSortOut = await provider.affected(rootSortIn);
    expect(rootSortOut.typecheckGraph.reason).toBe("root Elixir input changed: config/config.exs, mix.lock");
  });

  test("review findings: lexical masking, strict mix.exs validation, fail-closed base/xref, rootGlobals heuristic, and nits", async () => {
    const provider: AffectedProvider = createElixirProvider();

    // Finding 1a: heredocs, string literals, and ? char literals must NOT hijack app:, in_umbrella:, or comments
    const lexFiles: Record<string, string> = {
      "mix.exs": [
        "defmodule Lex.MixProject do",
        '  @moduledoc """',
        '  Example: apps_path: "wrong"',
        "  app: :wrong_root",
        "  {:evil, in_umbrella: true}",
        '  """',
        "  @char_doc '''",
        "  {:evil_single, in_umbrella: true}",
        "  '''",
        '  @description "helper app: :other, {:fake, in_umbrella: true}"',
        "  @chars [?#, ?\", ?', ?\\, ?{]",
        '  def project, do: [apps_path: "apps", description: @description]',
        "end",
        "",
      ].join("\n"),
      "apps/core/mix.exs": [
        "defmodule Core.MixProject do",
        '  def project, do: [app: :core, description: "app: :wrong", elixirc_paths: ["lib"], deps: deps()]',
        "  defp deps do",
        "    []",
        "  end",
        "end",
        "",
      ].join("\n"),
      "apps/core/lib/core.ex": "defmodule Core, do: :ok\n",
      "apps/core/test/core_test.exs": "defmodule CoreTest, do: :ok\n",
      "apps/web/mix.exs": [
        "defmodule Web.MixProject do",
        "  def project, do: [app: :web, deps: deps()]",
        '  defp deps, do: [{:core, path: "../core"}]',
        "end",
        "",
      ].join("\n"),
      "apps/web/lib/web.ex": "defmodule Web, do: :ok\n",
      "apps/web/test/web_test.exs": "defmodule WebTest, do: :ok\n",
      // Library app with NO test/ directory omits commands.test when test_paths is omitted
      "apps/proto/mix.exs": "defmodule Proto.MixProject do\n  def project, do: [app: :proto, deps: []]\nend\n",
      "apps/proto/lib/proto.ex": "defmodule Proto, do: :ok\n",
    };
    const { input: lexIn } = buildInput({
      changed: [{ path: "apps/core/lib/core.ex", status: "M" }],
      candidateFiles: lexFiles,
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: '{"lib/core.ex":{},"lib/web.ex":{},"lib/proto.ex":{}}' }],
      ],
    });
    const lexOut = await provider.affected(lexIn);
    expect(lexOut.confidence).toBe("exact");
    expect(lexOut.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);

    // Proto app without test/ omits commands.test while retaining verified compile command
    const { input: protoIn } = buildInput({
      changed: [{ path: "apps/proto/lib/proto.ex", status: "M" }],
      candidateFiles: lexFiles,
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: '{"lib/core.ex":{},"lib/web.ex":{},"lib/proto.ex":{}}' }],
      ],
    });
    const protoOut = await provider.affected(protoIn);
    expect(protoOut.confidence).toBe("exact");
    expect(protoOut.targets[0]?.commands.test).toBeUndefined();
    expect(protoOut.targets[0]?.commands.typecheck).toEqual([
      "mix",
      "do",
      "--app",
      "proto",
      "compile",
      "--warnings-as-errors",
    ]);

    // Finding 1b: fail closed on dynamic in_umbrella, :in_umbrella tuple, dynamic deps, external path:, dynamic elixirc_paths, ++ / <> / |> suffixes
    const failClosedManifests: { name: string; files: Record<string, string>; expected: string }[] = [
      {
        name: "module attr @use_umbrella",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: [{:b, in_umbrella: @use_umbrella}]",
          "apps/a/lib/a.ex": "",
        },
        expected: "non-literal in_umbrella",
      },
      {
        name: "parenthesized expression in_umbrella",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: [{:b, in_umbrella: (Mix.env() != :prod)}]",
          "apps/a/lib/a.ex": "",
        },
        expected: "non-literal in_umbrella",
      },
      {
        name: "tuple keyword :in_umbrella",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: [{:b, [{:in_umbrella, true}]}]",
          "apps/a/lib/a.ex": "",
        },
        expected: ":in_umbrella",
      },
      {
        name: "in_umbrella: true followed by operator",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: [{:b, in_umbrella: true and false}]",
          "apps/a/lib/a.ex": "",
        },
        expected: "non-literal in_umbrella",
      },
      {
        name: "deps ++ dynamic concat",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: [] ++ extra()",
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic deps",
      },
      {
        name: "deps Enum.map",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: Enum.map([:b], &{&1, in_umbrella: true})",
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic deps",
      },
      {
        name: "defp deps with ++",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: deps()\ndefp deps do\n  [] ++ more()\nend\n",
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic deps",
      },
      {
        name: "dynamic path: dep",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: [{:b, path: @p}]",
          "apps/a/lib/a.ex": "",
        },
        expected: "path dependency",
      },
      {
        name: "outside umbrella path: dep",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": 'app: :a, deps: [{:ext, path: "../../vendor/ext"}]',
          "apps/a/lib/a.ex": "",
        },
        expected: "path dependency",
      },
      {
        name: "dynamic elixirc_paths",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": 'app: :a, elixirc_paths: ["lib"] ++ extra()',
          "apps/a/lib/a.ex": "",
        },
        expected: "elixirc_paths",
      },
      {
        name: "out-of-app elixirc_paths",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": 'app: :a, elixirc_paths: ["../shared"]',
          "apps/a/lib/a.ex": "",
        },
        expected: "elixirc_paths",
      },
      {
        name: "apps_path string concat <>",
        files: {
          "mix.exs": 'apps_path: "apps" <> "_extra"',
          "apps/a/mix.exs": "app: :a, deps: []",
          "apps/a/lib/a.ex": "",
        },
        expected: "apps_path",
      },
      {
        name: "test_paths list concat ++",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": 'app: :a, test_paths: ["test"] ++ extra',
          "apps/a/lib/a.ex": "",
        },
        expected: "test_paths",
      },
      {
        name: "interpolated apps_path",
        files: { "mix.exs": 'apps_path: "#{@dir}"', "apps/a/mix.exs": "app: :a, deps: []", "apps/a/lib/a.ex": "" },
        expected: "apps_path",
      },
      {
        name: "unterminated string literal",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": 'app: :a, desc: "unterminated',
          "apps/a/lib/a.ex": "",
        },
        expected: "unterminated",
      },
    ];
    for (const tc of failClosedManifests) {
      const { input } = buildInput({
        changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
        candidateFiles: tc.files,
      });
      const out = await provider.affected(input);
      expect(out.confidence, tc.name).toBe("heuristic");
      expect(out.typecheckGraph.status, tc.name).toBe("unavailable");
      expect(out.typecheckGraph.reason, tc.name).toContain(tc.expected);
    }

    // Finding 2: unreadable base umbrella child manifest must FAIL CLOSED (never silently continue)
    const { input: unreadableBase } = buildInput({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      readBlobOverride: async (rev, path) => {
        if (rev === BASE && path === "apps/web/mix.exs") return undefined;
        return UMBRELLA_FIXTURE_FILES[path];
      },
    });
    const unreadableBaseOut = await provider.affected(unreadableBase);
    expect(unreadableBaseOut.confidence).toBe("heuristic");
    expect(unreadableBaseOut.typecheckGraph.reason).toContain("cannot read base apps/web/mix.exs");

    // Finding 3a: partial xref graph omitting ANOTHER app's lib/*.ex (even when only core changed!) fails closed
    const { input: partialXref } = buildInput({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [
          (c) => c.program === "mix",
          {
            stdout:
              '{"lib/core/calc.ex":{},"lib/core/formatter.ex":{},"lib/core/macros.ex":{},"lib/core/struct_def.ex":{},"lib/billing/invoice.ex":{}}',
          },
        ],
      ],
    });
    const partialXrefOut = await provider.affected(partialXref);
    expect(partialXrefOut.confidence).toBe("heuristic");
    expect(partialXrefOut.typecheckGraph.reason).toContain("incomplete: missing apps/web/lib/web/handler.ex");

    // Finding 3b: unresolved local source path (e.g. lib/ghost.ex, not deps/) fails closed
    const { input: unresolvedLocal } = buildInput({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [
          (c) => c.program === "mix",
          {
            stdout:
              '{"lib/ghost/orphan.ex":{},"lib/billing/invoice.ex":{},"lib/core/calc.ex":{},"lib/core/formatter.ex":{},"lib/core/macros.ex":{},"lib/core/struct_def.ex":{},"lib/web/handler.ex":{}}',
          },
        ],
      ],
    });
    const unresolvedLocalOut = await provider.affected(unresolvedLocal);
    expect(unresolvedLocalOut.confidence).toBe("heuristic");
    expect(unresolvedLocalOut.typecheckGraph.reason).toContain("unresolved local path lib/ghost/orphan.ex");

    // Finding 3c: umbrella app-prefixed missing xref path AND single-app missing xref path both fail closed
    const { input: missingPrefixed } = buildInput({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [
          (c) => c.program === "mix",
          {
            stdout:
              '{"apps/core/lib/core/missing.ex":{},"lib/billing/invoice.ex":{},"lib/core/calc.ex":{},"lib/core/formatter.ex":{},"lib/core/macros.ex":{},"lib/core/struct_def.ex":{},"lib/web/handler.ex":{}}',
          },
        ],
      ],
    });
    const missingPrefixedOut = await provider.affected(missingPrefixed);
    expect(missingPrefixedOut.confidence).toBe("heuristic");
    expect(missingPrefixedOut.typecheckGraph.reason).toContain("unresolved local path apps/core/lib/core/missing.ex");

    const { input: singleMissingXref } = buildInput({
      changed: [{ path: "lib/solo/calc.ex", status: "M" }],
      candidateFiles: {
        "mix.exs": "defmodule Solo.MixProject do\n  def project, do: [app: :solo, deps: []]\nend\n",
        "lib/solo/calc.ex": "defmodule Solo.Calc, do: :ok\n",
        "test/solo/calc_test.exs": "defmodule Solo.CalcTest, do: :ok\n",
      },
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: '{"lib/solo/calc.ex":{},"lib/solo/ghost.ex":{}}' }],
      ],
    });
    const singleMissingOut = await provider.affected(singleMissingXref);
    expect(singleMissingOut.confidence).toBe("heuristic");
    expect(singleMissingOut.typecheckGraph.reason).toContain("unresolved local path lib/solo/ghost.ex");

    // Finding 4: rootGlobals returns heuristic confidence (never "exact")
    const { input: rootCfgIn } = buildInput({
      changed: [{ path: "config/releases/prod.exs", status: "M" }],
    });
    const rootCfgOut = await provider.affected(rootCfgIn);
    expect(rootCfgOut.confidence).toBe("heuristic");

    // Nit 1: --failed and --dry-run are refused alongside --stale (both umbrella and single-app)
    for (const forbidden of ["--failed", "--dry-run"]) {
      const { input } = buildInput({
        changed: [{ path: "apps/billing/lib/billing/invoice.ex", status: "M" }],
        testCmd: ["mix", "test", forbidden],
      });
      const out = await provider.affected(input);
      expect(out.confidence, forbidden).toBe("heuristic");
      expect(out.targets[0]?.commands.test, forbidden).toEqual(["mix", "test"]);
      expect(out.targets[0]?.commands.test, forbidden).not.toContain(forbidden);
    }

    // Nit 2: single-app repo declaring `app: :solo` with a test fixture at `apps/demo/mix.exs` stays single-app
    const singleWithFixtureDir: Record<string, string> = {
      "mix.exs": "defmodule Solo.MixProject do\n  def project, do: [app: :solo, deps: []]\nend\n",
      "lib/solo/calc.ex": "defmodule Solo.Calc, do: :ok\n",
      "test/solo/calc_test.exs": "defmodule Solo.CalcTest, do: :ok\n",
      "apps/demo/mix.exs": "fixture file inside single-app repo\n",
    };
    const { input: singleFixIn } = buildInput({
      changed: [{ path: "lib/solo/calc.ex", status: "M" }],
      candidateFiles: singleWithFixtureDir,
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: '{"lib/solo/calc.ex":{}}' }],
      ],
    });
    const singleFixOut = await provider.affected(singleFixIn);
    expect(singleFixOut.confidence).toBe("exact");
    expect(singleFixOut.targets.map((t) => t.id)).toEqual(["elixir:solo"]);
    expect(singleFixOut.targets[0]?.commands.test).toEqual(["mix", "test"]);
  });

  test("kills elixirMix lexer/parser and elixir provider edge-case mutants", async () => {
    const provider: AffectedProvider = createElixirProvider();

    // 1. UNBORN guard: readRevisionFile never invokes readBlob("UNBORN", ...)
    const seenRevs: string[] = [];
    const { input: unbornNoRead } = buildInput({
      changed: [{ path: "lib/a.ex", status: "M" }],
      base: "UNBORN",
      head: HEAD,
      baseFiles: {},
      candidateFiles: { "mix.exs": "app: :a", "lib/a.ex": "" },
      readBlobOverride: async (rev) => {
        seenRevs.push(rev);
        return rev === "UNBORN" ? "app: :from_unborn" : undefined;
      },
    });
    const unbornNoReadOut = await provider.affected(unbornNoRead);
    expect(unbornNoReadOut.typecheckGraph.reason).toContain("cannot read root mix.exs");
    expect(seenRevs).not.toContain("UNBORN");

    // 2. Candidate-only sibling path: dep on Elixir < 1.19 (trailing slash + double space + 2-digit __S10__ placeholders!)
    // Also exercises: char literals at index 0 (?" and ?\"), unescaped ?a before }, prevIdent (ok?: true),
    // valid escapes in string (`\\` and `\"`), '#' and '{' separately in strings, interpolated string before static string,
    // single-quoted heredoc containing ' and """ and #{}, double-quoted heredoc containing " and ''' and #{},
    // nested [...] and (...) in deps, trailing comma, empty whitespace deps:  [   ] (double space).
    const tenDummyStrings = Array.from({ length: 10 }, (_, idx) => `@d${String(idx)} "s${String(idx)}"`).join("\n");
    const richLexFiles: Record<string, string> = {
      "mix.exs": ['?"', tenDummyStrings, 'def project, do: [apps_path:  "apps"]', ""].join("\n"),
      "apps/core/mix.exs": [
        '?"',
        '@interp "#{@x}"',
        "@sgl '''",
        "lead #{@x} {:fake_sgl, in_umbrella: @dyn}",
        'don\'t """ {:fake_sgl2, in_umbrella: @dyn}',
        "'''",
        '@dbl """',
        'lead " #{@x} {:fake_dbl, in_umbrella: @dyn}',
        "''' {:fake_dbl2, in_umbrella: @dyn}",
        '"""',
        tenDummyStrings,
        'def project, do: [ok?: true, app:  :"core", test_paths: ["sub\\\\spec", "q\\"dir", "a#b", "c{d"], deps:  [   ]]',
        "",
      ].join("\n"),
      "apps/core/lib/core.ex": "defmodule Core, do: :ok\n",
      "apps/core/sub/spec/core_test.exs": "defmodule CoreTest, do: :ok\n",
      'apps/core/q"dir/q_test.exs': "defmodule QTest, do: :ok\n",
      "apps/core/a#b/ab_test.exs": "defmodule ABTest, do: :ok\n",
      "apps/core/c{d/cd_test.exs": "defmodule CDTest, do: :ok\n",
      "apps/web/mix.exs": [
        tenDummyStrings,
        "def project, do: [app: :web, deps:  deps(  )]",
        'def  deps(  ),  do:  [  {:jason, "~> 1.4", only: [:dev, :test], opts: (:a, :b), ch: ?a},  { :"core" , path:  "../core/" },   ]',
        "",
      ].join("\n"),
      "apps/web/lib/web.ex": "defmodule Web, do: :ok\n",
      "apps/web/test/web_test.exs": "defmodule WebTest, do: :ok\n",
      "apps/char_esc/mix.exs": '@bs ?\\"\napp: :char_esc, deps: []\n',
      "apps/char_esc/lib/char_esc.ex": "defmodule CharEsc, do: :ok\n",
      "apps/char_esc/test/char_esc_test.exs": "defmodule CharEscTest, do: :ok\n",
    };
    const { input: richLexIn } = buildInput({
      changed: [{ path: "apps/core/lib/core.ex", status: "M" }],
      baseFiles: { ...richLexFiles, "apps/web/mix.exs": "app: :web, deps: []\n" },
      candidateFiles: richLexFiles,
      rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
    });
    const richLexOut = await provider.affected(richLexIn);
    expect(richLexOut.confidence).toBe("exact");
    expect(richLexOut.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);
    expect(richLexOut.targets[0]?.commands.test).toEqual([
      "mix",
      "test",
      "apps/core/a#b",
      "apps/core/c{d",
      'apps/core/q"dir',
      "apps/core/sub/spec",
    ]);

    // 2b. Quoted 2-digit __S10__ dep atom in in_umbrella: true (exercises parseInUmbrellaDeps __S\d+__)
    const tenStrUmbrella: Record<string, string> = {
      "mix.exs": 'apps_path: "apps"',
      "apps/core/mix.exs": "app: :core, deps: []",
      "apps/core/lib/core.ex": "defmodule Core, do: :ok\n",
      "apps/core/test/core_test.exs": "defmodule CoreTest, do: :ok\n",
      "apps/web/mix.exs": `${tenDummyStrings}\napp: :web, deps: [ { :"core" , in_umbrella: true } ]\n`,
      "apps/web/lib/web.ex": "defmodule Web, do: :ok\n",
      "apps/web/test/web_test.exs": "defmodule WebTest, do: :ok\n",
    };
    const { input: tenUmbrellaIn } = buildInput({
      changed: [{ path: "apps/core/lib/core.ex", status: "M" }],
      candidateFiles: tenStrUmbrella,
      rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
    });
    const tenUmbrellaOut = await provider.affected(tenUmbrellaIn);
    expect(tenUmbrellaOut.confidence).toBe("exact");
    expect(tenUmbrellaOut.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);

    // 3. Base-only sibling path: dep (plus unresolvable base path: dep ../gone) still pulls dependent on Elixir < 1.19
    const basePathCand: Record<string, string> = {
      "mix.exs": 'apps_path: "apps"',
      "apps/core/mix.exs": "app: :core, deps: []",
      "apps/core/lib/core.ex": "defmodule Core, do: :ok\n",
      "apps/core/test/core_test.exs": "defmodule CoreTest, do: :ok\n",
      "apps/web/mix.exs": "app: :web, deps: []",
      "apps/web/lib/web.ex": "defmodule Web, do: :ok\n",
      "apps/web/test/web_test.exs": "defmodule WebTest, do: :ok\n",
    };
    const basePathOld: Record<string, string> = {
      ...basePathCand,
      "apps/web/mix.exs": 'app: :web, deps: [{:core, path: "../core"}, {:gone, path: "../gone"}]',
    };
    const { input: basePathIn } = buildInput({
      changed: [{ path: "apps/core/lib/core.ex", status: "M" }],
      baseFiles: basePathOld,
      candidateFiles: basePathCand,
      rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
    });
    const basePathOut = await provider.affected(basePathIn);
    expect(basePathOut.confidence).toBe("exact");
    expect(basePathOut.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);

    // 4. Phoenix elixirc_paths(Mix.env()) (both LF/CRLF, def/defp, 0 and >0 spaces, inline double-space) +
    //    isNonTestElixircDir excluding both exact test_path ("test") and nested ("spec/support"), while requiring "extra"
    const phoenixFiles: Record<string, string> = {
      "mix.exs": 'apps_path: "apps"',
      "apps/phx/mix.exs": [
        "defmodule Phx.MixProject do",
        '  def project, do: [app: :phx, test_paths: ["test", "spec"], elixirc_paths:  elixirc_paths(  Mix.env(  )  ), deps: []]',
        '  defp  elixirc_paths( :test ),  do:  ["lib", "spec/support", "test"]\r',
        "  def  elixirc_paths( _ )  do",
        '    ["lib", "extra"]',
        "  end",
        "end",
        "",
      ].join("\n"),
      "apps/phx/lib/phx.ex": "defmodule Phx, do: :ok\n",
      "apps/phx/extra/helper.ex": "defmodule Phx.Helper, do: :ok\n",
      "apps/phx/spec/support/case.ex": "defmodule Phx.Case, do: :ok\n",
      "apps/phx/test/test_helper.ex": "defmodule Phx.TestHelper, do: :ok\n",
      "apps/phx/test/phx_test.exs": "defmodule PhxTest, do: :ok\n",
      "apps/inline_ep/mix.exs": ['def project, do: [app: :inline_ep, elixirc_paths:  ["lib"], deps: []]', ""].join(
        "\n",
      ),
      "apps/inline_ep/lib/inline.ex": "defmodule InlineEp, do: :ok\n",
      "apps/inline_ep/test/inline_test.exs": "defmodule InlineEpTest, do: :ok\n",
      "apps/compact_ep/mix.exs": [
        "def project, do: [app: :compact_ep, elixirc_paths: elixirc_paths(Mix.env()), deps: []]",
        'defp elixirc_paths(:test), do: ["lib", "test/support"]',
        'defp elixirc_paths(_), do: ["lib"]',
        "",
      ].join("\n"),
      "apps/compact_ep/lib/compact.ex": "defmodule CompactEp, do: :ok\n",
      "apps/compact_ep/test/support/h.ex": "defmodule CompactEp.H, do: :ok\n",
      "apps/compact_ep/test/compact_test.exs": "defmodule CompactEpTest, do: :ok\n",
      "scripts/unowned_seed.ex": "defmodule UnownedSeed, do: :ok\n",
    };
    const { input: phxOkIn } = buildInput({
      changed: [{ path: "apps/phx/lib/phx.ex", status: "M" }],
      candidateFiles: phoenixFiles,
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [
          (c) => c.program === "mix",
          {
            stdout:
              '{"lib/phx.ex":{},"extra/helper.ex":{},"lib/inline.ex":{},"lib/compact.ex":{},"_build/dev/lib/dep.ex":{}}',
          },
        ],
      ],
    });
    const phxOkOut = await provider.affected(phxOkIn);
    expect(phxOkOut.confidence).toBe("exact");
    expect(phxOkOut.targets.map((t) => t.id)).toEqual(["elixir:phx"]);

    // Missing apps/phx/extra/helper.ex fails completeness (proves custom elixirc_paths "extra" is checked!)
    const { input: phxMissExtra } = buildInput({
      changed: [{ path: "apps/phx/lib/phx.ex", status: "M" }],
      candidateFiles: phoenixFiles,
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: '{"lib/phx.ex":{},"lib/inline.ex":{},"lib/compact.ex":{}}' }],
      ],
    });
    const phxMissOut = await provider.affected(phxMissExtra);
    expect(phxMissOut.confidence).toBe("heuristic");
    expect(phxMissOut.typecheckGraph.reason).toContain("incomplete: missing apps/phx/extra/helper.ex");

    // Path ending with "_build/" (not starting with "_build/") fails closed as unresolved local path
    const { input: fakeBuildSuffix } = buildInput({
      changed: [{ path: "apps/phx/lib/phx.ex", status: "M" }],
      candidateFiles: phoenixFiles,
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [
          (c) => c.program === "mix",
          {
            stdout: '{"local/_build/":{},"lib/phx.ex":{},"extra/helper.ex":{},"lib/inline.ex":{},"lib/compact.ex":{}}',
          },
        ],
      ],
    });
    expect((await provider.affected(fakeBuildSuffix)).typecheckGraph.reason).toContain(
      "unresolved local path local/_build/",
    );

    // Unsorted candidateFiles in validateXrefCompleteness reports lexicographically first missing file (both web & core missing!)
    const { input: unsortedMissing } = buildInput({
      changed: [{ path: "apps/core/lib/core.ex", status: "M" }],
      candidateFiles: {
        "mix.exs": 'apps_path: "apps"',
        "apps/web/mix.exs": "app: :web, deps: []",
        "apps/web/lib/web.ex": "defmodule Web, do: :ok\n",
        "apps/core/mix.exs": "app: :core, deps: []",
        "apps/core/lib/core.ex": "defmodule Core, do: :ok\n",
        "apps/keep/mix.exs": "app: :keep, deps: []",
        "apps/keep/lib/keep.ex": "defmodule Keep, do: :ok\n",
      },
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: '{"lib/keep.ex":{}}' }],
      ],
    });
    expect((await provider.affected(unsortedMissing)).typecheckGraph.reason).toContain("missing apps/core/lib/core.ex");

    // 5. Fallback when ONE app has test/ and ANOTHER lacks test/ -> falls back to elixir:all;
    //    verified mode when testless app changes with unverified typecheckCmd (mix dialyzer) -> omits commandless target
    const mixedTestFiles: Record<string, string> = {
      "mix.exs": 'apps_path: "apps"',
      "apps/core/mix.exs": "app: :core, deps: []",
      "apps/core/lib/core.ex": "defmodule Core, do: :ok\n",
      "apps/core/test/core_test.exs": "defmodule CoreTest, do: :ok\n",
      "apps/proto/mix.exs": "app: :proto, deps: []",
      "apps/proto/lib/proto.ex": "defmodule Proto, do: :ok\n",
    };
    const { input: mixedFallback } = buildInput({
      changed: [{ path: "apps/core/lib/core.ex", status: "M" }],
      candidateFiles: mixedTestFiles,
      rows: [[(c) => c.program === "elixir", { status: 1, stderr: "boom" }]],
    });
    expect((await provider.affected(mixedFallback)).targets.map((t) => t.id)).toEqual(["elixir:all"]);

    const { input: testlessDialyzer } = buildInput({
      changed: [{ path: "apps/proto/lib/proto.ex", status: "M" }],
      candidateFiles: mixedTestFiles,
      typecheckCmd: ["mix", "dialyzer"],
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix", { stdout: '{"lib/core.ex":{},"lib/proto.ex":{}}' }],
      ],
    });
    const testlessDialyzerOut = await provider.affected(testlessDialyzer);
    expect(testlessDialyzerOut.confidence).toBe("exact");
    expect(testlessDialyzerOut.targets).toEqual([]);

    // 6. 2-cycle a <-> b -> c inside 4-app umbrella kills visited initial-set [startApp] -> []
    const twoCycleFiles: Record<string, string> = {
      "mix.exs": 'apps_path: "apps"',
      "apps/a/mix.exs": "app: :a, deps: [{:b, in_umbrella: true}]",
      "apps/a/lib/a.ex": "",
      "apps/b/mix.exs": "app: :b, deps: [{:a, in_umbrella: true}]",
      "apps/b/lib/b.ex": "",
      "apps/c/mix.exs": "app: :c, deps: [{:b, in_umbrella: true}]",
      "apps/c/lib/c.ex": "",
      "apps/d/mix.exs": "app: :d, deps: []",
      "apps/d/lib/d.ex": "",
    };
    const { input: twoCycleIn } = buildInput({
      changed: [{ path: "apps/a/lib/a.ex", status: "M" }],
      candidateFiles: twoCycleFiles,
      rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
    });
    const twoCycleOut = await provider.affected(twoCycleIn);
    expect(twoCycleOut.targets.find((t) => t.id === "elixir:b")?.reasons).toEqual([
      "apps/a/lib/a.ex → elixir:a → elixir:b (in_umbrella, Elixir 1.18.4 < 1.19 app-level)",
    ]);

    // 7. Remaining negative parser/lexer cases (root unterminated, single-app sorted path deps,
    //    elixirc_paths dynamic variants, multiple deps:, deps: deps() variants, :path, absolute path:, wrapper/pipe deps, in_umbrella non-leading true)
    const extraNegatives: { name: string; files: Record<string, string>; changed?: string; expected: string }[] = [
      {
        name: "unterminated string in root mix.exs",
        files: { "mix.exs": 'apps_path: "apps', "apps/a/lib/a.ex": "" },
        expected: "mix.exs: unterminated",
      },
      {
        name: "single-app external path deps sorted deterministically",
        files: {
          "mix.exs": 'app: :solo, deps: [{:z, path: "../z_ext"}, {:a, path: "../a_ext"}]',
          "lib/a.ex": "",
        },
        changed: "lib/a.ex",
        expected: "external path dependency ../a_ext",
      },
      {
        name: "elixirc_paths(Mix.env()) with ++ suffix",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs":
            'app: :a, elixirc_paths: elixirc_paths(Mix.env()) ++ ["x"]\ndefp elixirc_paths(_), do: ["lib"]',
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic elixirc_paths",
      },
      {
        name: "elixirc_paths custom function",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, elixirc_paths: custom_paths()",
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic elixirc_paths",
      },
      {
        name: "elixirc_paths(Mix.env()) missing defs",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, elixirc_paths: elixirc_paths(Mix.env())",
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic elixirc_paths",
      },
      {
        name: "elixirc_paths(Mix.env()) mixed static and dynamic clause",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs":
            'app: :a, elixirc_paths: elixirc_paths(Mix.env())\ndefp elixirc_paths(:test), do: ["lib"]\ndefp elixirc_paths(_), do: @paths',
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic elixirc_paths",
      },
      {
        name: "elixirc_paths clause with tight ++ concat before next defp",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs":
            'app: :a, elixirc_paths: elixirc_paths(Mix.env())\ndefp elixirc_paths(:test), do: ["lib"]++extra\ndefp elixirc_paths(_), do: ["lib"]',
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic elixirc_paths",
      },
      {
        name: "interpolated quoted app atom fails closed",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": 'app: :"#{@name}", deps: []',
          "apps/a/lib/a.ex": "",
        },
        expected: "static app atom",
      },
      {
        name: "deps assigned tuple element (non-leading {)",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: [x = {:b, in_umbrella: true}]",
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic deps entry",
      },
      {
        name: "in_umbrella non-leading true after short call before )",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: [{:b, in_umbrella: foo(), x: true}]",
          "apps/a/lib/a.ex": "",
        },
        expected: "non-literal in_umbrella option",
      },
      {
        name: "elixirc_paths clause with unsafe traversal",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs":
            'app: :a, elixirc_paths: elixirc_paths(Mix.env())\ndefp elixirc_paths(_), do: ["../escape"]',
          "apps/a/lib/a.ex": "",
        },
        expected: "unsafe elixirc_paths",
      },
      {
        name: "multiple deps: keys",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: [], extra: [deps: []]",
          "apps/a/lib/a.ex": "",
        },
        expected: "multiple deps",
      },
      {
        name: "deps: deps() with ++ suffix",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: deps() ++ extra()\ndefp deps, do: []",
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic deps",
      },
      {
        name: "deps: deps() missing defp deps",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: deps()",
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic deps",
      },
      {
        name: "deps: deps() with two defp deps clauses",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: deps()\ndefp deps, do: []\ndefp deps, do: []",
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic deps",
      },
      {
        name: "deps: deps() with non-list body",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: deps()\ndefp deps, do: extra()",
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic deps",
      },
      {
        name: "deps wrapped tuple element",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: [wrap({:b, in_umbrella: true})]",
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic deps entry",
      },
      {
        name: "deps piped tuple element",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: [{:b, in_umbrella: true} |> tap()]",
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic deps entry",
      },
      {
        name: "deps :path tuple syntax",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": 'app: :a, deps: [{:b, [{:path, "../b"}]}]',
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic path dependency",
      },
      {
        name: "deps absolute path:",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": 'app: :a, deps: [{:b, path: "/abs/b"}]',
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic path dependency",
      },
      {
        name: "deps path: concat suffix",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": 'app: :a, deps: [{:b, path: "../b" <> "/sub"}]',
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic path dependency",
      },
      {
        name: "in_umbrella non-leading true inside call",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: [{:b, in_umbrella: check( true)}]",
          "apps/a/lib/a.ex": "",
        },
        expected: "non-literal in_umbrella option",
      },
      {
        name: "unclosed deps list bracket",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: [{:b, in_umbrella: true}",
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic deps",
      },
      {
        name: "empty slot between commas in deps",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, deps: [ , {:b, in_umbrella: true}]",
          "apps/a/lib/a.ex": "",
        },
        expected: "dynamic deps entry",
      },
      {
        name: "double-quoted heredoc containing single quote does not prematurely close on single quote",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": 'app: :a, doc: """\n\' {:bad, in_umbrella: @dyn}\n""", deps: []',
          "apps/a/lib/a.ex": "",
        },
        expected: "",
      },
      {
        name: "isolated double-quoted heredoc containing one double quote masks body",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": 'app: :a, doc: """\nsay " {:bad, in_umbrella: @dyn}\n""", deps: []',
          "apps/a/lib/a.ex": "",
        },
        expected: "",
      },
      {
        name: "isolated single-quoted heredoc containing one single quote masks body",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/a/mix.exs": "app: :a, doc: '''\ndon't {:bad, in_umbrella: @dyn}\n''', deps: []",
          "apps/a/lib/a.ex": "",
        },
        expected: "",
      },
    ];
    for (const tc of extraNegatives) {
      const { input } = buildInput({
        changed: [{ path: tc.changed ?? "apps/a/lib/a.ex", status: "M" }],
        candidateFiles: tc.files,
        rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
      });
      const out = await provider.affected(input);
      if (tc.expected === "") {
        expect(out.confidence, tc.name).toBe("exact");
      } else {
        expect(out.confidence, tc.name).toBe("heuristic");
        expect(out.typecheckGraph.reason, tc.name).toContain(tc.expected);
      }
    }
  });

  test("preserves B2 invariant: testless umbrella app without runnable tests forces full mode in evaluateChangeModel", async () => {
    const files: Record<string, string> = {
      "mix.exs": 'apps_path: "apps"',
      "apps/core/mix.exs": "app: :core, deps: [{:proto, in_umbrella: true}]",
      "apps/core/lib/core.ex": "defmodule Core, do: :ok\n",
      "apps/core/test/core_test.exs": "defmodule CoreTest, do: :ok\n",
      "apps/proto/mix.exs": "app: :proto, deps: []",
      "apps/proto/lib/proto.ex": "defmodule Proto, do: :ok\n",
    };
    const fileList = Object.keys(files).sort();
    const { host } = responderHost(
      [
        [(c) => c.program === "elixir" && c.args[0] === "--version", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [(c) => c.program === "mix" && c.args[0] === "xref", { stdout: '{"lib/core.ex":{},"lib/proto.ex":{}}' }],
      ],
      "/repo",
    );
    const model = await evaluateChangeModel({
      root: "/repo",
      config: makeConfig(),
      host,
      env: cleanAffectedEnv(),
      diff: {
        base: BASE,
        head: HEAD,
        testedMergeSha: HEAD,
        evaluatedSha: HEAD,
        branch: "ticket/superman-v0-16",
        baseBranchPush: false,
        staged: false,
        changedFiles: [{ path: "apps/proto/lib/proto.ex", status: "M" }],
        baseFiles: fileList,
        candidateFiles: fileList,
        evaluatedFiles: fileList,
        snapshotHash: `sha256-${"c".repeat(64)}`,
        readContent: async (path) => files[path],
        readBlob: async (_rev, path) => files[path],
      },
    });
    expect(model.mode).toBe("full");
    expect(model.forceFull?.group).toBe("unknown-ownership");
    expect(model.forceFull?.file).toBe("apps/proto/lib/proto.ex");
    expect(model.forceFull?.reason).toContain("no test target covers changed input: apps/proto/lib/proto.ex");
  });

  test("round-2 hardening (B1–B5, NB1–NB3): UTF-16 indexing, sigils/interp, argv/path injection, atom/dup/escape, case/path guards, proto/tuple/single-app", async () => {
    const provider: AffectedProvider = createElixirProvider();

    // B1: astral Unicode (`# 🚀`) before `"""`, `?\"`, `"#{@dir}"`, `[...]`, and `in_umbrella` tuple
    const astralFiles: Record<string, string> = {
      "mix.exs": ["# 🚀", '@doc """', 'apps_path: "wrong"', '"""', 'def project, do: [apps_path: "apps"]', ""].join(
        "\n",
      ),
      "apps/core/mix.exs": ["# 🚀", '@q ?\\"', "def project, do: [app: :core, deps: []]", ""].join("\n"),
      "apps/core/lib/core.ex": "defmodule Core, do: :ok\n",
      "apps/core/test/core_test.exs": "defmodule CoreTest, do: :ok\n",
      "apps/web/mix.exs": [
        "# 🚀🚀",
        '@doc """',
        "{:fake, in_umbrella: @dyn}",
        '"""',
        "def project, do: [app: :web, deps: [{:core, in_umbrella: true}]]",
        "",
      ].join("\n"),
      "apps/web/lib/web.ex": "defmodule Web, do: :ok\n",
      "apps/web/test/web_test.exs": "defmodule WebTest, do: :ok\n",
    };
    const { input: astralOkIn } = buildInput({
      changed: [{ path: "apps/core/lib/core.ex", status: "M" }],
      candidateFiles: astralFiles,
      rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
    });
    const astralOkOut = await provider.affected(astralOkIn);
    expect(astralOkOut.confidence).toBe("exact");
    expect(astralOkOut.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);

    // B1b: astral Unicode before interpolated `"apps/#{@dir}"` in root apps_path still marks non-literal and fails closed
    const { input: astralInterpIn } = buildInput({
      changed: [{ path: "apps/core/lib/core.ex", status: "M" }],
      candidateFiles: {
        ...astralFiles,
        "mix.exs": '# 🚀\ndef project, do: [apps_path: "apps/#{@dir}"]\n',
      },
      rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
    });
    const astralInterpOut = await provider.affected(astralInterpIn);
    expect(astralInterpOut.confidence).toBe("heuristic");
    expect(astralInterpOut.typecheckGraph.reason).toContain("non-literal apps_path");

    // B2: Elixir sigils (~s(don't panic), ~S"...", ~HTML<...>, ~V2/...) and nested quotes inside #{...} fail closed so deps can NEVER be silently dropped
    const sigilAndInterpCases: { name: string; webMix: string; expected: string }[] = [
      {
        name: "lowercase ~s sigil with apostrophe around deps",
        webMix: [
          "@a ~s(don't panic)",
          "def project, do: [app: :web, deps: [{:core, in_umbrella: true}]]",
          "@b ~s(don't care)",
        ].join("\n"),
        expected: "sigil",
      },
      {
        name: "single uppercase ~S sigil",
        webMix: '@a ~S"don\'t"\ndef project, do: [app: :web, deps: []]\n',
        expected: "sigil",
      },
      {
        name: "multi-letter uppercase ~HTML sigil",
        webMix: "@a ~HTML<p>hi</p>\ndef project, do: [app: :web, deps: []]\n",
        expected: "sigil",
      },
      {
        name: "uppercase+digit ~V2 sigil",
        webMix: "@a ~V2/abc/\ndef project, do: [app: :web, deps: []]\n",
        expected: "sigil",
      },
      {
        name: "nested quotes inside #{} string interpolation around deps",
        webMix: [
          '@a "hello #{"world"} there"',
          "def project, do: [app: :web, deps: [{:core, in_umbrella: true}]]",
          '@b "bye #{"now"}"',
        ].join("\n"),
        expected: "interpolation",
      },
      {
        name: "nested quotes inside #{} heredoc interpolation",
        webMix: ['@a """', 'hello #{"world"}', '"""', "def project, do: [app: :web, deps: []]"].join("\n"),
        expected: "interpolation",
      },
      {
        name: "nested quotes inside #{} charlist interpolation",
        webMix: "@a 'hello #{'world'}'\ndef project, do: [app: :web, deps: []]\n",
        expected: "interpolation",
      },
      {
        name: "comment with closing brace inside #{} interpolation",
        webMix: '@a "hello #{x # }\n}"\ndef project, do: [app: :web, deps: []]\n',
        expected: "interpolation",
      },
      {
        name: "char literal inside #{} interpolation",
        webMix: '@a "hello #{?}}"\ndef project, do: [app: :web, deps: []]\n',
        expected: "interpolation",
      },
      {
        name: "sigil inside #{} interpolation",
        webMix: '@a "hello #{~s(})}"\ndef project, do: [app: :web, deps: []]\n',
        expected: "interpolation",
      },
      {
        name: "nested quote AFTER inner brace block inside #{} interpolation",
        webMix: '@a "#{foo(%{a: 1}, "boom")}"\ndef project, do: [app: :web, deps: []]\n',
        expected: "interpolation",
      },
    ];
    for (const tc of sigilAndInterpCases) {
      const { input } = buildInput({
        changed: [{ path: "apps/core/lib/core.ex", status: "M" }],
        candidateFiles: { ...astralFiles, "apps/web/mix.exs": tc.webMix },
        rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
      });
      const out = await provider.affected(input);
      expect(out.confidence, tc.name).toBe("heuristic");
      expect(out.typecheckGraph.reason, tc.name).toContain(tc.expected);
    }

    // B2 positive: balanced braces inside #{}, non-interp `{...}` with quote in heredoc, single-quoted heredoc without apostrophe, and non-sigil `~~~1` / `~~~(1)` stay valid
    const { input: validInterpIn } = buildInput({
      changed: [{ path: "apps/core/lib/core.ex", status: "M" }],
      candidateFiles: {
        ...astralFiles,
        "apps/core/mix.exs": [
          "@n ~~~1",
          "@m ~~~(1)",
          '@x "#{foo(%{a: 1})}"',
          '@hd """',
          'not interp {"ok"}',
          '"""',
          "@hs '''",
          "{:not_code, in_umbrella: @dyn}",
          "'''",
          "def project, do: [app: :core, deps: []]",
          "",
        ].join("\n"),
      },
      rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
    });
    expect((await provider.affected(validInterpIn)).confidence).toBe("exact");

    // B3: ExUnit `:line` filter injection, `-flag` injection, explicit test_paths pointing to file/missing dir,
    //     `--stale=true`, `--profile-require`, `--listen-on-stdin`, and `mix compile` `--` / trailing `,`
    const b3PathCases: { name: string; files: Record<string, string>; expected: string }[] = [
      {
        name: "test_paths with :line filter injection",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": 'app: :core, test_paths: ["test/core_test.exs:1"], deps: []',
          "apps/core/lib/core.ex": "",
          "apps/core/test/core_test.exs": "",
        },
        expected: "unsafe test_paths",
      },
      {
        name: "test_paths with leading dash flag injection",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": 'app: :core, test_paths: ["--stale"], deps: []',
          "apps/core/lib/core.ex": "",
        },
        expected: "unsafe test_paths",
      },
      {
        name: "test_paths with nested leading-dash segment",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": 'app: :core, test_paths: ["sub/-flag"], deps: []',
          "apps/core/lib/core.ex": "",
        },
        expected: "unsafe test_paths",
      },
      {
        name: "test_paths with empty segment (double slash)",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": 'app: :core, test_paths: ["test//sub"], deps: []',
          "apps/core/lib/core.ex": "",
        },
        expected: "unsafe test_paths",
      },
      {
        name: "test_paths with dot segment",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": 'app: :core, test_paths: ["./test"], deps: []',
          "apps/core/lib/core.ex": "",
        },
        expected: "unsafe test_paths",
      },
      {
        name: "test_paths with inner .. segment",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": 'app: :core, test_paths: ["test/../test"], deps: []',
          "apps/core/lib/core.ex": "",
        },
        expected: "unsafe test_paths",
      },
      {
        name: "apps_path with colon injection",
        files: {
          "mix.exs": 'apps_path: "apps:1"',
          "apps:1/core/mix.exs": "app: :core, deps: []",
          "apps:1/core/lib/core.ex": "",
        },
        expected: "invalid apps_path",
      },
      {
        name: "umbrella app directory with leading dash",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/-evil/mix.exs": "app: :evil, deps: []",
          "apps/-evil/lib/evil.ex": "",
          "apps/core/mix.exs": "app: :core, deps: []",
          "apps/core/lib/core.ex": "",
        },
        expected: "unsafe umbrella app directory",
      },
      {
        name: "umbrella app directory with colon",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/foo:1/mix.exs": "app: :foo, deps: []",
          "apps/foo:1/lib/foo.ex": "",
          "apps/core/mix.exs": "app: :core, deps: []",
          "apps/core/lib/core.ex": "",
        },
        expected: "unsafe umbrella app directory",
      },
      {
        name: "explicit test_paths pointing to a single file instead of a directory",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": 'app: :core, test_paths: ["test/core_test.exs"], deps: []',
          "apps/core/lib/core.ex": "",
          "apps/core/test/core_test.exs": "",
        },
        expected: "test_paths",
      },
      {
        name: "explicit test_paths pointing to nonexistent directory",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": 'app: :core, test_paths: ["missing_dir"], deps: []',
          "apps/core/lib/core.ex": "",
        },
        expected: "test_paths",
      },
      {
        name: "explicit test_paths mixing existing and missing directories",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": 'app: :core, test_paths: ["test", "missing_dir"], deps: []',
          "apps/core/lib/core.ex": "",
          "apps/core/test/core_test.exs": "",
        },
        expected: "test_paths",
      },
      {
        name: "single-app explicit test_paths pointing to a single file",
        files: {
          "mix.exs": 'app: :solo, test_paths: ["test/solo_test.exs"], deps: []',
          "lib/solo.ex": "",
          "test/solo_test.exs": "",
        },
        expected: "test_paths",
      },
    ];
    for (const tc of b3PathCases) {
      const changedPath = tc.files["lib/solo.ex"] !== undefined ? "lib/solo.ex" : "apps/core/lib/core.ex";
      const { input } = buildInput({
        changed: [{ path: changedPath, status: "M" }],
        candidateFiles: tc.files,
        rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
      });
      const out = await provider.affected(input);
      expect(out.confidence, tc.name).toBe("heuristic");
      expect(out.typecheckGraph.reason, tc.name).toContain(tc.expected);
      expect(
        out.targets.map((t) => t.id),
        tc.name,
      ).toEqual(tc.files["lib/solo.ex"] !== undefined ? ["elixir:solo"] : ["elixir:all"]);
    }

    // B3 forbidden mix test flag variants (=value, --profile-require, --listen-on-stdin) fall back to bare ["mix", "test"]
    for (const testCmd of [
      ["mix", "test", "--stale=true"],
      ["mix", "test", "--failed=true"],
      ["mix", "test", "--dry-run=true"],
      ["mix", "test", "--profile-require", "time"],
      ["mix", "test", "--profile-require=time"],
      ["mix", "test", "--listen-on-stdin"],
    ]) {
      const { input } = buildInput({
        changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
        testCmd,
      });
      const out = await provider.affected(input);
      expect(out.confidence, testCmd.join(" ")).toBe("heuristic");
      expect(
        out.targets.map((t) => t.id),
        testCmd.join(" "),
      ).toEqual(["elixir:all"]);
      expect(out.targets[0]?.commands.test, testCmd.join(" ")).toEqual(["mix", "test"]);
    }

    // B3 mix compile rejects `--` and tokens ending with `,` (mix do task separator injection)
    for (const tcCmd of [
      ["mix", "compile", "--"],
      ["mix", "compile", "--warnings-as-errors,"],
    ]) {
      const { input } = buildInput({
        changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
        typecheckCmd: tcCmd,
      });
      const out = await provider.affected(input);
      expect(out.typecheckGraph.status, tcCmd.join(" ")).toBe("unavailable");
      expect(out.targets[0]?.commands.typecheck, tcCmd.join(" ")).toBeUndefined();
    }

    // B4: atom-tuple keywords (:deps, :test_paths, :elixirc_paths, :apps_path), duplicate keys, and non-trivial escapes (\x2e, \e)
    const b4Cases: { name: string; files: Record<string, string>; expected: string }[] = [
      {
        name: "atom-keyword :apps_path",
        files: { "mix.exs": '[{:apps_path, "apps"}]', "apps/core/mix.exs": "app: :core", "apps/core/lib/core.ex": "" },
        expected: ":apps_path",
      },
      {
        name: "atom-keyword :deps",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": "app: :core, x: [{:deps, []}]",
          "apps/core/lib/core.ex": "",
        },
        expected: ":deps",
      },
      {
        name: "atom-keyword :test_paths",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": 'app: :core, x: [{:test_paths, ["test"]}]',
          "apps/core/lib/core.ex": "",
        },
        expected: ":test_paths",
      },
      {
        name: "atom-keyword :elixirc_paths",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": 'app: :core, x: [{:elixirc_paths, ["lib"]}]',
          "apps/core/lib/core.ex": "",
        },
        expected: ":elixirc_paths",
      },
      {
        name: "duplicate apps_path:",
        files: {
          "mix.exs": 'apps_path: "apps", extra: [apps_path: "other"]',
          "apps/core/mix.exs": "app: :core",
          "apps/core/lib/core.ex": "",
        },
        expected: "multiple apps_path",
      },
      {
        name: "duplicate test_paths:",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": 'app: :core, test_paths: ["test"], extra: [test_paths: ["spec"]]',
          "apps/core/lib/core.ex": "",
        },
        expected: "multiple test_paths",
      },
      {
        name: "duplicate elixirc_paths:",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": 'app: :core, elixirc_paths: ["lib"], extra: [elixirc_paths: ["src"]]',
          "apps/core/lib/core.ex": "",
        },
        expected: "multiple elixirc_paths",
      },
      {
        name: "duplicate app: :<atom> in child",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": "app: :core, extra: [app: :other]",
          "apps/core/lib/core.ex": "",
        },
        expected: "multiple app",
      },
      {
        name: "duplicate app: :<atom> in root",
        files: {
          "mix.exs": "app: :one, extra: [app: :two]",
          "apps/core/mix.exs": "app: :core",
          "apps/core/lib/core.ex": "",
        },
        expected: "multiple app",
      },
      {
        name: "interpolated app atom in root alongside apps/ subdir fails closed instead of falling into umbrella",
        files: {
          "mix.exs": 'app: :"#{@name}", deps: []',
          "apps/core/mix.exs": "app: :core, deps: []",
          "apps/core/lib/core.ex": "",
        },
        expected: "static app atom",
      },
      {
        name: "hex escape \\x2e\\x2e/escape in apps_path",
        files: {
          "mix.exs": 'apps_path: "\\x2e\\x2e/escape"',
          "apps/core/mix.exs": "app: :core",
          "apps/core/lib/core.ex": "",
        },
        expected: "non-literal apps_path",
      },
      {
        name: "escape \\e in test_paths",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": 'app: :core, test_paths: ["sp\\ec"], deps: []',
          "apps/core/lib/core.ex": "",
        },
        expected: "non-literal test_paths",
      },
      // NB2: brace-depth check in parseDepElementPath
      {
        name: "boolean OR of two dep tuples in deps list",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": 'app: :core, deps: [{:a, path: "../a"} || {:b, path: "../b"}]',
          "apps/core/lib/core.ex": "",
        },
        expected: "dynamic deps entry",
      },
      {
        name: "unbalanced nested brace in dep tuple",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": "app: :core, deps: [{:a, {1}]",
          "apps/core/lib/core.ex": "",
        },
        expected: "dynamic deps entry",
      },
      {
        name: "nested list wrapping a dep tuple in deps list",
        files: {
          "mix.exs": 'apps_path: "apps"',
          "apps/core/mix.exs": "app: :core, deps: [[{:a, in_umbrella: true}]]",
          "apps/core/lib/core.ex": "",
        },
        expected: "dynamic deps entry",
      },
      // NB3: stray in_umbrella dep in single-app mix.exs
      {
        name: "stray in_umbrella: true dep in single-app mix.exs",
        files: {
          "mix.exs": "app: :solo, deps: [{:core, in_umbrella: true}]",
          "lib/solo.ex": "",
        },
        expected: "in_umbrella",
      },
    ];
    for (const tc of b4Cases) {
      const changedPath = tc.files["lib/solo.ex"] !== undefined ? "lib/solo.ex" : "apps/core/lib/core.ex";
      const { input } = buildInput({
        changed: [{ path: changedPath, status: "M" }],
        candidateFiles: tc.files,
        rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
      });
      const out = await provider.affected(input);
      expect(out.confidence, tc.name).toBe("heuristic");
      expect(out.typecheckGraph.reason, tc.name).toContain(tc.expected);
    }

    // B4 positive: `{:dep, "~> 1.0", app: false}` does NOT collide with `app: :solo`
    const { input: depAppFalseIn } = buildInput({
      changed: [{ path: "lib/solo.ex", status: "M" }],
      candidateFiles: {
        "mix.exs": 'app: :solo, deps: [{:dep, "~> 1.0", app: false}]',
        "lib/solo.ex": "defmodule Solo, do: :ok\n",
        "test/solo_test.exs": "defmodule SoloTest, do: :ok\n",
      },
      rows: [[(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_118_VERSION_STDOUT }]],
    });
    expect((await provider.affected(depAppFalseIn)).confidence).toBe("exact");

    // B5: case-insensitive root globals (MIX.EXS, Mix.Lock, Config/runtime.exs) AND expanded !workspace.ok path guard
    for (const rootAlias of ["MIX.EXS", "Mix.Lock", "Config/runtime.exs"]) {
      const { input } = buildInput({ changed: [{ path: rootAlias, status: "M" }] });
      const out = await provider.affected(input);
      expect(out.confidence, rootAlias).toBe("heuristic");
      expect(out.typecheckGraph.reason, rootAlias).toContain(rootAlias);
    }
    const brokenWs = { "mix.exs": "apps_path: @dyn", "docs/readme.md": "" };
    for (const relevantPath of [
      "lib/Mod.EX",
      "ui/comp.sface",
      "src/mod.erl",
      "include/mod.hrl",
      "src/lex.xrl",
      "src/parse.yrl",
      "apps/core/README.md",
      "priv/repo/seeds.sql",
      "rel/env.sh",
      "test/fixtures/data.json",
    ]) {
      const { input } = buildInput({
        changed: [{ path: relevantPath, status: "M" }],
        candidateFiles: { ...brokenWs, [relevantPath]: "" },
      });
      const out = await provider.affected(input);
      expect(out.confidence, relevantPath).toBe("heuristic");
      expect(out.typecheckGraph.status, relevantPath).toBe("unavailable");
    }
    // Non-root `lib/` path in broken workspace stays irrelevant (kills `^` anchor removal),
    // and unowned `rel/` path in a VALID umbrella workspace stays irrelevant (kills `if (!workspace.ok)` -> `if (true)`).
    const { input: nestedNonRootIn } = buildInput({
      changed: [{ path: "docs/lib/guide.md", status: "M" }],
      candidateFiles: { ...brokenWs, "docs/lib/guide.md": "" },
    });
    expect((await provider.affected(nestedNonRootIn)).targets).toEqual([]);
    const { input: validRelUnownedIn, calls: validRelCalls } = buildInput({
      changed: [{ path: "rel/overlays/migrate.sh", status: "M" }],
      candidateFiles: { ...UMBRELLA_FIXTURE_FILES, "rel/overlays/migrate.sh": "" },
    });
    const validRelOut = await provider.affected(validRelUnownedIn);
    expect(validRelOut.confidence).toBe("exact");
    expect(validRelOut.targets).toEqual([]);
    expect(validRelCalls).toEqual([]);

    // NB1: "__proto__" key in xref JSON does not get swallowed or pollute prototype; fails closed as unresolved local path
    const { input: protoXrefIn } = buildInput({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      rows: [
        [(c) => c.program === "elixir", { stdout: RECORDED_ELIXIR_120_VERSION_STDOUT }],
        [
          (c) => c.program === "mix",
          {
            stdout:
              '{"__proto__":{"lib/core/calc.ex":"runtime"},"lib/billing/invoice.ex":{},"lib/core/calc.ex":{},"lib/core/formatter.ex":{},"lib/core/macros.ex":{},"lib/core/struct_def.ex":{},"lib/web/handler.ex":{}}',
          },
        ],
      ],
    });
    const protoXrefOut = await provider.affected(protoXrefIn);
    expect(protoXrefOut.confidence).toBe("heuristic");
    expect(protoXrefOut.typecheckGraph.reason).toContain("unresolved local path __proto__");
  });
});
