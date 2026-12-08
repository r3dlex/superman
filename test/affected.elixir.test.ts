import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { DiffCollection } from "../src/affected/gitDiff.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
import type { AffectedReceiptBlock, ChangedFile } from "../src/affected/types.ts";
import { run } from "../src/cli.ts";
import type { SupermanConfig } from "../src/config.ts";
import { configTemplate } from "../src/templates/config.ts";
import {
  RECORDED_ELIXIR_118_VERSION_STDOUT,
  RECORDED_ELIXIR_120_VERSION_STDOUT,
  RECORDED_ELIXIR_VERSION,
  RECORDED_SINGLE_APP_XREF_JSON,
  RECORDED_TWO_APP_XREF_EDGE_REMOVED_JSON,
  RECORDED_TWO_APP_XREF_JSON,
  RECORDED_UMBRELLA_XREF_JSON,
  RECORDED_UNCOMPILED_UMBRELLA_XREF_STDOUT,
  UMBRELLA_FIXTURE_FILES,
} from "./fixtures/elixirXref.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { type Call, nodeHost, type Row, responderHost } from "./support/execHost.ts";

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

type FakeElixirBinOptions = {
  elixirStdout?: string;
  elixirExit?: number;
  omitElixir?: boolean;
  mixStdout?: string;
  mixStderr?: string;
  mixExit?: number;
  omitMix?: boolean;
  logFile?: string;
};

function installFakeElixirTools(opts: FakeElixirBinOptions): { binDir: string; logFile: string } {
  const binDir = mkdtempSync(join(tmpdir(), "superman-elixir-bin-"));
  dirs.push(binDir);
  const logFile = opts.logFile ?? join(binDir, "invocations.log");

  if (!opts.omitElixir) {
    const script = [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(["elixir", ...process.argv.slice(2)]) + "\\n");`,
      `process.stdout.write(${JSON.stringify(opts.elixirStdout ?? RECORDED_ELIXIR_120_VERSION_STDOUT)});`,
      `process.exit(${String(opts.elixirExit ?? 0)});`,
      "",
    ].join("\n");
    const target = join(binDir, "elixir");
    writeFileSync(target, script, "utf8");
    chmodSync(target, 0o755);
  }

  if (!opts.omitMix) {
    const script = [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(["mix", ...process.argv.slice(2)]) + "\\n");`,
      opts.mixStderr ? `process.stderr.write(${JSON.stringify(opts.mixStderr)});` : "",
      `process.stdout.write(${JSON.stringify(opts.mixStdout ?? RECORDED_UMBRELLA_XREF_JSON)});`,
      `process.exit(${String(opts.mixExit ?? 0)});`,
      "",
    ].join("\n");
    const target = join(binDir, "mix");
    writeFileSync(target, script, "utf8");
    chmodSync(target, 0o755);
  }

  return { binDir, logFile };
}

function readLoggedInvocations(logFile: string): string[][] {
  try {
    return readFileSync(logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
  } catch {
    return [];
  }
}

type ElixirRepoOptions = {
  files?: Record<string, string>;
  testCmd?: string[];
  typecheckCmd?: string[];
  providers?: "auto" | string[];
  extraAffected?: Record<string, unknown>;
};

function makeElixirConfig(opts: ElixirRepoOptions = {}): SupermanConfig {
  const cfg = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/elixir-umbrella",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  const gates = cfg.gates as Record<string, unknown>;
  gates.test = opts.testCmd ?? ["mix", "test"];
  gates.typecheck = opts.typecheckCmd ?? ["mix", "compile", "--warnings-as-errors"];
  gates.lint = ["mix", "format", "--check-formatted"];
  cfg.affected = {
    enabled: true,
    providers: opts.providers ?? "auto",
    typecheck: { mode: "verified-projects" },
    ignore: ["docs/**", ".scratch/**"],
    ...opts.extraAffected,
  };
  return cfg as unknown as SupermanConfig;
}

function createElixirRepo(opts: ElixirRepoOptions = {}): { cwd: string; baseSha: string } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-elixir-repo-"));
  dirs.push(cwd);
  gitIn(cwd, "init", "-b", "main");
  const cfg = makeElixirConfig(opts);
  writeRepoFile(cwd, "superman.config.json", `${JSON.stringify(cfg, null, 2)}\n`);
  const files = opts.files ?? { ...UMBRELLA_FIXTURE_FILES };
  for (const [rel, content] of Object.entries(files)) writeRepoFile(cwd, rel, content);
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "initial elixir repo");
  const baseSha = gitIn(cwd, "rev-parse", "HEAD");
  gitIn(cwd, "checkout", "-b", "ticket/elixir-16");
  return { cwd, baseSha };
}

async function runAffected(cwd: string, baseSha: string, binDir: string): Promise<AffectedReceiptBlock> {
  const pathEnv = `${binDir}:${process.env.PATH ?? ""}`;
  const res = await run(["affected", "--base", baseSha, "--json"], {
    cwd,
    host: nodeHost(),
    env: cleanAffectedEnv({ PATH: pathEnv }),
  });
  expect(res.code, res.stderr).toBe(0);
  return JSON.parse(res.stdout) as AffectedReceiptBlock;
}

type InMemoryElixirOptions = ElixirRepoOptions & {
  changed: ChangedFile[];
  baseFiles?: Record<string, string>;
  elixirStdout?: string;
  elixirExit?: number;
  mixStdout?: string;
  mixStderr?: string;
  mixExit?: number;
  staged?: boolean;
};

async function runElixirModel(opts: InMemoryElixirOptions): Promise<{ model: AffectedReceiptBlock; calls: Call[] }> {
  const candidateMap = { ...(opts.files ?? UMBRELLA_FIXTURE_FILES) };
  const baseMap = { ...(opts.baseFiles ?? candidateMap) };
  const rows: Row[] = [
    [
      (c) => c.program === "elixir" && c.args[0] === "--version",
      { stdout: opts.elixirStdout ?? RECORDED_ELIXIR_120_VERSION_STDOUT, status: opts.elixirExit ?? 0 },
    ],
    [
      (c) => c.program === "mix",
      {
        stdout: opts.mixStdout ?? RECORDED_UMBRELLA_XREF_JSON,
        stderr: opts.mixStderr ?? "",
        status: opts.mixExit ?? 0,
      },
    ],
  ];
  const { host, calls } = responderHost(rows, "/repo");
  const baseFiles = Object.keys(baseMap).sort();
  const candidateFiles = Object.keys(candidateMap).sort();
  const diff: DiffCollection = {
    base: BASE_SHA,
    head: opts.staged ? "STAGED" : HEAD_SHA,
    testedMergeSha: opts.staged ? undefined : HEAD_SHA,
    evaluatedSha: opts.staged ? undefined : HEAD_SHA,
    branch: "ticket/elixir-16",
    baseBranchPush: false,
    staged: opts.staged ?? false,
    changedFiles: opts.changed,
    baseFiles,
    candidateFiles,
    evaluatedFiles: candidateFiles,
    snapshotHash: `sha256-${"a".repeat(64)}`,
    readContent: async (path) => candidateMap[path],
    readBlob: async (revision, path) => {
      if (revision === "" || revision === HEAD_SHA || revision === "STAGED") return candidateMap[path];
      if (revision === BASE_SHA) return baseMap[path];
      return undefined;
    },
  };
  const model = await evaluateChangeModel({
    root: "/repo",
    config: makeElixirConfig(opts),
    diff,
    host,
    env: cleanAffectedEnv(),
  });
  return { model, calls };
}

describe("Ticket 16: Elixir provider — umbrella graph, reverse dependents, conservative selection", () => {
  test("fake mix replaying recorded Elixir 1.20.5 graph selects complete affected app + in_umbrella reverse dependent and runs process-mediated tests (including --staged)", async () => {
    const { cwd, baseSha } = createElixirRepo();
    writeRepoFile(cwd, "apps/core/lib/core/calc.ex", "defmodule Core.Calc do\n  def add(a, b), do: a + b + 1\nend\n");
    gitIn(cwd, "add", "apps/core/lib/core/calc.ex");

    const { binDir, logFile } = installFakeElixirTools({
      elixirStdout: RECORDED_ELIXIR_120_VERSION_STDOUT,
      mixStdout: RECORDED_UMBRELLA_XREF_JSON,
    });

    // Real git --staged diff through CLI with fake elixir/mix executables on PATH
    const pathEnv = `${binDir}:${process.env.PATH ?? ""}`;
    const stagedRes = await run(["affected", "--staged", "--json"], {
      cwd,
      host: nodeHost(),
      env: cleanAffectedEnv({ PATH: pathEnv }),
    });
    expect(stagedRes.code, stagedRes.stderr).toBe(0);
    const stagedModel = JSON.parse(stagedRes.stdout) as AffectedReceiptBlock;
    expect(stagedModel.head).toBe("STAGED");
    expect(stagedModel.mode).toBe("affected");
    expect(stagedModel.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);

    gitIn(cwd, "commit", "-m", "update core calc");
    const model = await runAffected(cwd, baseSha, binDir);

    expect(model.mode).toBe("affected");
    expect(model.forceFull).toBeNull();
    expect(model.typecheckFallback).toBeNull();
    expect(model.providers).toEqual([
      {
        id: "elixir",
        version: expect.stringContaining(RECORDED_ELIXIR_VERSION),
        precision: "package",
        confidence: "exact",
        status: "ok",
      },
    ]);

    // Complete apps `core` and reverse dependent `web` are selected; independent `billing` is NOT.
    expect(model.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);

    const coreTarget = model.targets.find((t) => t.id === "elixir:core");
    const webTarget = model.targets.find((t) => t.id === "elixir:web");

    // Complete-app `mix test` commands (NEVER `--stale`, NEVER narrowed to a single *_test.exs file!)
    expect(coreTarget?.commands.test).toEqual(["mix", "test", "apps/core/test"]);
    expect(webTarget?.commands.test).toEqual(["mix", "test", "apps/web/test"]);
    expect(coreTarget?.commands.test).not.toContain("--stale");
    expect(webTarget?.commands.test).not.toContain("--stale");

    // Complete-app compile/typecheck targets include reverse dependents with distinct identities
    expect(coreTarget?.commands.typecheck).toEqual(["mix", "do", "--app", "core", "compile", "--warnings-as-errors"]);
    expect(webTarget?.commands.typecheck).toEqual(["mix", "do", "--app", "web", "compile", "--warnings-as-errors"]);
    expect(coreTarget?.identities.test).not.toBe(coreTarget?.identities.typecheck);
    expect(webTarget?.identities.test).not.toBe(webTarget?.identities.typecheck);

    // Helper/process-mediated tests NOT named by module hints are still owned and run through complete-app selection!
    expect(coreTarget?.files).toContain("apps/core/test/core/process_pipeline_test.exs");
    expect(webTarget?.files).toContain("apps/web/test/web/process_workflow_test.exs");

    // Conventional module-name hint is informational in reasons ONLY, never narrows commands.test
    expect(coreTarget?.reasons.some((r) => r.includes("hint") && r.includes("apps/core/test/core/calc_test.exs"))).toBe(
      true,
    );
    expect(webTarget?.reasons.some((r) => r.includes("in_umbrella") || r.includes("xref"))).toBe(true);

    // Verify exact argv invoked through src/exec.ts (SUP-002)
    const calls = readLoggedInvocations(logFile);
    expect(calls).toContainEqual(["elixir", "--version"]);
    expect(calls).toContainEqual(["mix", "xref", "graph", "--format", "json", "--output", "-"]);
  });

  test("uncompiled mix xref output with Mix compilation banners parses cleanly", async () => {
    const { model } = await runElixirModel({
      changed: [{ path: "apps/billing/lib/billing/invoice.ex", status: "M" }],
      mixStdout: RECORDED_UNCOMPILED_UMBRELLA_XREF_STDOUT,
    });

    expect(model.mode).toBe("affected");
    expect(model.targets.map((t) => t.id)).toEqual(["elixir:billing"]);
    expect(model.targets[0]?.commands.test).toEqual(["mix", "test", "apps/billing/test"]);
    expect(model.targets[0]?.commands.typecheck).toEqual([
      "mix",
      "do",
      "--app",
      "billing",
      "compile",
      "--warnings-as-errors",
    ]);
  });

  test("miss fixture: removing the recorded xref dependency edge changes selection", async () => {
    // Two apps without `in_umbrella` in mix.exs where the ONLY link is the recorded xref edge:
    // with the edge present both `core` and `web` are selected; removing the edge selects only `core`.
    const twoAppFiles: Record<string, string> = {
      "mix.exs": UMBRELLA_FIXTURE_FILES["mix.exs"] as string,
      "config/config.exs": "import Config\n",
      "apps/core/mix.exs": UMBRELLA_FIXTURE_FILES["apps/core/mix.exs"] as string,
      "apps/core/lib/core/calc.ex": UMBRELLA_FIXTURE_FILES["apps/core/lib/core/calc.ex"] as string,
      "apps/core/test/test_helper.exs": "ExUnit.start()\n",
      "apps/core/test/core/calc_test.exs": "defmodule Core.CalcTest do\n  use ExUnit.Case\nend\n",
      "apps/web/mix.exs": [
        "defmodule Web.MixProject do",
        "  use Mix.Project",
        '  def project, do: [app: :web, version: "0.1.0", deps: []]',
        "end",
        "",
      ].join("\n"),
      "apps/web/lib/web/handler.ex": "defmodule Web.Handler do\n  def handle(a, b), do: Core.Calc.add(a, b)\nend\n",
      "apps/web/test/test_helper.exs": "ExUnit.start()\n",
      "apps/web/test/web/handler_test.exs": "defmodule Web.HandlerTest do\n  use ExUnit.Case\nend\n",
    };

    const { model: withEdge } = await runElixirModel({
      files: twoAppFiles,
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      mixStdout: RECORDED_TWO_APP_XREF_JSON,
    });
    const { model: withoutEdge } = await runElixirModel({
      files: twoAppFiles,
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      mixStdout: RECORDED_TWO_APP_XREF_EDGE_REMOVED_JSON,
    });

    expect(withEdge.mode).toBe("affected");
    expect(withEdge.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);
    expect(withoutEdge.mode).toBe("affected");
    expect(withoutEdge.targets.map((t) => t.id)).toEqual(["elixir:core"]);
  });

  test("test/support/ change selects the whole app; root config/config.exs forces full", async () => {
    const { model: supportModel } = await runElixirModel({
      changed: [{ path: "apps/web/test/support/conn_case.ex", status: "M" }],
    });

    expect(supportModel.mode).toBe("affected");
    expect(supportModel.targets.map((t) => t.id)).toEqual(["elixir:web"]);
    expect(supportModel.targets[0]?.commands.test).toEqual(["mix", "test", "apps/web/test"]);
    expect(supportModel.targets[0]?.reasons.some((r) => r.includes("test-support"))).toBe(true);

    // Root config/config.exs forces full
    const { model: cfgModel } = await runElixirModel({
      changed: [{ path: "config/config.exs", status: "M" }],
    });
    expect(cfgModel.mode).toBe("full");
    expect(cfgModel.forceFull?.group).toBe("root-build");
    expect(cfgModel.forceFull?.file).toBe("config/config.exs");
    expect(cfgModel.typecheckFallback?.command).toEqual(["mix", "compile", "--warnings-as-errors"]);
    expect(cfgModel.targets.map((t) => t.id)).toEqual(["elixir:billing", "elixir:core", "elixir:web"]);
  });

  test("missing, unsupported, or incomplete graph evidence selects all required targets and never conventional-name test files", async () => {
    // 1. mix exits non-zero (missing/failed graph)
    const { model: failedModel } = await runElixirModel({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      mixExit: 1,
      mixStderr: "** (Mix) failed",
      mixStdout: "",
    });
    expect(failedModel.mode).toBe("full");
    expect(failedModel.forceFull?.group).toBe("unknown-ownership");
    expect(failedModel.targets.map((t) => t.id)).toEqual(["elixir:billing", "elixir:core", "elixir:web"]);
    for (const target of failedModel.targets) {
      expect(target.commands.test?.[target.commands.test.length - 1]).not.toMatch(/_test\.exs$/u);
      expect(target.commands.typecheck).toBeUndefined();
    }
    expect(failedModel.typecheckFallback?.command).toEqual(["mix", "compile", "--warnings-as-errors"]);

    // 2. Incomplete graph (changed file apps/core/lib/core/calc.ex omitted from xref JSON!)
    const { model: incompleteModel } = await runElixirModel({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      mixStdout: '{"lib/billing/invoice.ex":{},"lib/web/handler.ex":{}}',
    });
    expect(incompleteModel.mode).toBe("full");
    expect(incompleteModel.targets.map((t) => t.id)).toEqual(["elixir:billing", "elixir:core", "elixir:web"]);
    expect(incompleteModel.typecheckFallback?.command).toEqual(["mix", "compile", "--warnings-as-errors"]);
  });

  test("unverified typecheck argv (e.g. mix dialyzer) keeps verified test selection and falls back to whole-repo typecheck command", async () => {
    const { model } = await runElixirModel({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      typecheckCmd: ["mix", "dialyzer"],
    });

    expect(model.mode).toBe("affected");
    expect(model.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);
    expect(model.targets[0]?.commands.test).toEqual(["mix", "test", "apps/core/test"]);
    expect(model.targets[0]?.commands.typecheck).toBeUndefined();
    expect(model.typecheckFallback).not.toBeNull();
    expect(model.typecheckFallback?.command).toEqual(["mix", "dialyzer"]);
  });

  test("Elixir < 1.19 degrades to app-level selection with precision: 'package' without invoking mix xref graph", async () => {
    const { model, calls } = await runElixirModel({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      elixirStdout: RECORDED_ELIXIR_118_VERSION_STDOUT,
      mixExit: 1,
      mixStderr: "mix must not be invoked on Elixir < 1.19",
    });

    expect(model.mode).toBe("affected");
    expect(model.providers).toEqual([
      {
        id: "elixir",
        version: expect.stringContaining(RECORDED_ELIXIR_VERSION),
        precision: "package",
        confidence: "exact",
        status: "ok",
      },
    ]);
    expect(model.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);
    expect(model.targets[0]?.reasons.some((r) => r.includes("1.18.4") && r.includes("< 1.19"))).toBe(true);
    expect(model.targets[1]?.reasons.some((r) => r.includes("in_umbrella"))).toBe(true);

    // Must NOT invoke `mix xref graph --format json` on Elixir < 1.19!
    expect(calls.map((c) => [c.program, ...c.args])).toEqual([["elixir", "--version"]]);
  });

  test("single-app (non-umbrella) Elixir repo selects complete app with configured mix test and compile commands", async () => {
    const singleAppFiles: Record<string, string> = {
      "mix.exs": [
        "defmodule Solo.MixProject do",
        "  use Mix.Project",
        '  def project, do: [app: :solo, version: "0.1.0", elixir: "~> 1.19", deps: []]',
        "end",
        "",
      ].join("\n"),
      "config/config.exs": "import Config\n",
      "lib/solo/calc.ex": "defmodule Solo.Calc do\n  def add(a, b), do: a + b\nend\n",
      "lib/solo/worker.ex": "defmodule Solo.Worker do\n  def run(a, b), do: Solo.Calc.add(a, b)\nend\n",
      "test/test_helper.exs": "ExUnit.start()\n",
      "test/solo/calc_test.exs": "defmodule Solo.CalcTest do\n  use ExUnit.Case\nend\n",
      "test/solo/process_test.exs": "defmodule Solo.ProcessTest do\n  use ExUnit.Case\nend\n",
    };
    const { model } = await runElixirModel({
      files: singleAppFiles,
      changed: [{ path: "lib/solo/calc.ex", status: "M" }],
      mixStdout: RECORDED_SINGLE_APP_XREF_JSON,
    });

    expect(model.mode).toBe("affected");
    expect(model.typecheckFallback).toBeNull();
    expect(model.targets.map((t) => t.id)).toEqual(["elixir:solo"]);
    expect(model.targets[0]?.commands.test).toEqual(["mix", "test"]);
    expect(model.targets[0]?.commands.typecheck).toEqual(["mix", "compile", "--warnings-as-errors"]);
    expect(model.targets[0]?.files).toContain("test/solo/process_test.exs");
  });

  test("miss fixture (in_umbrella): removing in_umbrella dep on Elixir < 1.19 changes selection", async () => {
    const { model: mWith, calls: cWith } = await runElixirModel({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      elixirStdout: RECORDED_ELIXIR_118_VERSION_STDOUT,
      mixExit: 1,
      mixStderr: "mix must not be invoked on Elixir < 1.19",
    });

    const withoutDepFiles: Record<string, string> = {
      ...UMBRELLA_FIXTURE_FILES,
      "apps/web/mix.exs": [
        "defmodule Web.MixProject do",
        "  use Mix.Project",
        '  def project, do: [app: :web, version: "0.1.0", deps: []]',
        "end",
        "",
      ].join("\n"),
    };
    const { model: mWithout, calls: cWithout } = await runElixirModel({
      files: withoutDepFiles,
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      elixirStdout: RECORDED_ELIXIR_118_VERSION_STDOUT,
      mixExit: 1,
      mixStderr: "mix must not be invoked on Elixir < 1.19",
    });

    expect(mWith.targets.map((t) => t.id)).toEqual(["elixir:core", "elixir:web"]);
    expect(mWithout.targets.map((t) => t.id)).toEqual(["elixir:core"]);
    expect([...cWith, ...cWithout].some((call) => call.program === "mix")).toBe(false);
  });

  test("unknown root file and --stale refusal behave conservatively", async () => {
    // Unknown root input forces full
    const { model: unknownModel } = await runElixirModel({
      files: { ...UMBRELLA_FIXTURE_FILES, "rel/overlays/migrate.exs": "IO.puts(:migrate)\n" },
      changed: [{ path: "rel/overlays/migrate.exs", status: "A" }],
    });
    expect(unknownModel.mode).toBe("full");
    expect(unknownModel.forceFull?.group).toBe("unclaimed");
    expect(unknownModel.forceFull?.file).toBe("rel/overlays/migrate.exs");

    // --stale in gates.test is refused and never emitted
    const { model: staleModel } = await runElixirModel({
      changed: [{ path: "apps/core/lib/core/calc.ex", status: "M" }],
      testCmd: ["mix", "test", "--stale"],
    });
    expect(staleModel.mode).toBe("full");
    expect(staleModel.targets.map((t) => t.id)).toEqual(["elixir:all"]);
    expect(staleModel.targets[0]?.commands.test).toEqual(["mix", "test"]);
    expect(staleModel.targets[0]?.commands.test).not.toContain("--stale");
  });

  test("nested root config/<subdir>/*.exs forces mode full even when claimed by another provider in a polyglot repo", async () => {
    const { model } = await runElixirModel({
      files: {
        ...UMBRELLA_FIXTURE_FILES,
        "config/releases/prod.exs": "import Config\n",
      },
      changed: [{ path: "config/releases/prod.exs", status: "M" }],
      providers: ["elixir", "glob"],
      extraAffected: {
        globs: [{ match: "config/**", target: "cfg", test: ["pnpm", "exec", "vitest", "run", "config"] }],
      },
    });
    expect(model.mode).toBe("full");
    expect(model.forceFull?.group).toBe("unknown-ownership");
    expect(model.forceFull?.provider).toBe("elixir");
    expect(model.typecheckFallback?.command).toEqual(["mix", "compile", "--warnings-as-errors"]);
  });
});
