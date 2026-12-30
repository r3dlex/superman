import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import type { ExecHost } from "../src/exec.ts";
import {
  buildCargoMutantsFlags,
  CARGO_MUTANTS_BUILT_IN_OMISSIONS,
  CARGO_MUTANTS_ENGINE_NAME,
  CARGO_MUTANTS_SELECTION_RULE,
  createCargoMutantsAdapter,
  resolveCargoWorkspace,
} from "../src/gates/cargoMutantsEngine.ts";
import { executeMutationEngineSeam } from "../src/gates/mutationEngineRunner.ts";
import { executeStageG6 } from "../src/gates/stageMutation.ts";
import { evaluateFullStageQuality } from "../src/gates/stageQuality.ts";
import { configTemplate } from "../src/templates/config.ts";
import { CARGO_MUTANTS_FIXTURES, CARGO_MUTANTS_RECORDED_VERSION } from "./fixtures/cargo-mutants-27.1.0/index.ts";
import {
  createTempTracker,
  extractArgValue,
  makeSeamContext as makeBaseSeamContext,
  makeCargoMutantsHost,
  makeRustEngineEntry,
  SHA_BASE,
  SHA_EVAL,
  writeCargoMutantsOutput,
  writeFixtureFile,
  writeSingleCrate,
} from "./support/cargoMutants.ts";
import { nodeHost, type Row, responderHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

vi.setConfig({ testTimeout: 3_660_000, hookTimeout: 3_660_000 });

const makeSeamContext = (
  root: string,
  host: Parameters<typeof makeBaseSeamContext>[1],
  overrides: Record<string, unknown> = {},
) => makeBaseSeamContext(root, host, [createCargoMutantsAdapter()], overrides);

const tracker = createTempTracker();

afterEach(() => {
  tracker.cleanup();
});

const TOUCHED_BASE_SRC = [
  "pub fn touched(n: i32) -> i32 {",
  "    let base = n;",
  "    let delta = 1;",
  "    base + delta",
  "}",
  "",
  "pub fn untouched(n: i32) -> i32 {",
  "    n",
  "}",
  "",
].join("\n");

const TOUCHED_CAND_SRC = TOUCHED_BASE_SRC.replace("let delta = 1;", "let delta = 2;");

const ADDED_NEW_SRC = ["pub fn added(x: i32) -> i32 {", "    x + 1", "}", ""].join("\n");

function makeSingleCaughtOutcomes(file: string, replacement = "0", summary = "CaughtMutant"): string {
  return JSON.stringify({
    outcomes: [
      { scenario: "Baseline", summary: "Success", log_path: "log/baseline.log", diff_path: null, phase_results: [] },
      {
        scenario: {
          Mutant: {
            name: `${file}:2:5: replace added -> i32 with ${replacement}`,
            package: "sample-core",
            file,
            span: { start: { line: 2, column: 5 }, end: { line: 2, column: 10 } },
            genre: "FnValue",
            replacement,
          },
        },
        summary,
        log_path: "log/m.log",
        diff_path: "diff/m.diff",
        phase_results: [],
      },
    ],
    total_mutants: 1,
    missed: summary === "MissedMutant" ? 1 : 0,
    caught: summary === "CaughtMutant" ? 1 : 0,
    timeout: summary === "Timeout" ? 1 : 0,
    unviable: summary === "Unviable" ? 1 : 0,
    success: 0,
    start_time: "2026-12-17T04:53:38.515389Z",
    end_time: "2026-12-17T04:53:40.257522Z",
    cargo_mutants_version: CARGO_MUTANTS_RECORDED_VERSION,
  });
}

function makeSingleListEntry(file: string, replacement = "0"): string {
  return JSON.stringify([
    {
      name: `${file}:2:5: replace added -> i32 with ${replacement}`,
      package: "sample-core",
      file,
      span: { start: { line: 2, column: 5 }, end: { line: 2, column: 10 } },
      genre: "FnValue",
      replacement,
    },
  ]);
}

function makeMultiOutcomes(summaries: readonly string[]): string {
  return JSON.stringify({
    outcomes: [
      { scenario: "Baseline", summary: "Success", log_path: "log/b.log", diff_path: null, phase_results: [] },
      ...summaries.map((summary, i) => ({
        scenario: {
          Mutant: {
            name: `src/lib.rs:2:5: replace added with ${i}`,
            package: "sample-core",
            file: "src/lib.rs",
            span: { start: { line: 2, column: 5 }, end: { line: 2, column: 10 } },
            genre: "FnValue",
            replacement: String(i),
          },
        },
        summary,
        log_path: "log/m.log",
        diff_path: "diff/m.diff",
        phase_results: [],
      })),
    ],
    total_mutants: summaries.length,
    missed: summaries.filter((s) => s === "MissedMutant").length,
    caught: summaries.filter((s) => s === "CaughtMutant").length,
    timeout: 0,
    unviable: 0,
    success: 0,
    start_time: "2026-12-17T04:53:38.515389Z",
    end_time: "2026-12-17T04:53:40.257522Z",
    cargo_mutants_version: CARGO_MUTANTS_RECORDED_VERSION,
  });
}

function makeMultiList(count: number): string {
  return JSON.stringify(
    Array.from({ length: count }, (_, i) => ({
      name: `src/lib.rs:2:5: replace added with ${i}`,
      package: "sample-core",
      file: "src/lib.rs",
      span: { start: { line: 2, column: 5 }, end: { line: 2, column: 10 } },
      genre: "FnValue",
      replacement: String(i),
    })),
  );
}

function hybridGitHost(cargoRules: readonly Row[]): {
  host: ExecHost;
  calls: { program: string; args: string[]; cwd?: string }[];
} {
  const real = nodeHost();
  const fake = responderHost(cargoRules);
  const calls: { program: string; args: string[]; cwd?: string }[] = [];
  class Command {
    private readonly inner: InstanceType<ExecHost["Command"]>;
    constructor(program: string, options: ConstructorParameters<ExecHost["Command"]>[1]) {
      calls.push({ program, args: options.args, cwd: options.cwd });
      this.inner = program === "git" ? new real.Command(program, options) : new fake.host.Command(program, options);
    }
    spawn() {
      return this.inner.spawn();
    }
  }
  return { host: { Command: Command as unknown as ExecHost["Command"], kill() {}, cwd: real.cwd }, calls };
}

function setupMultiPackageWorkspace(root: string): void {
  writeFixtureFile(
    root,
    "Cargo.toml",
    [
      "[ workspace ] # root workspace",
      'default-members = ["crates/alpha"]',
      "members = [",
      '  "crates/x#1", "./crates/alpha//", # member after quoted hash',
      '  "./crates/beta/",',
      '  "./crates/ignored/",',
      "]",
      "exclude = [",
      "  'crates/y#1', 'crates/ignored/',",
      "] # trailing comment",
      "",
    ].join("\n"),
  );
  writeFixtureFile(
    root,
    "crates/alpha/Cargo.toml",
    [
      "[ package ]",
      'rename = "ignored"',
      'exclude = ["crates/alpha"]',
      'name = "alpha-pkg" # primary name',
      "name = aba",
      "name = invalid_unquoted",
      'name = "unterminated',
      "name = 'unterminated",
      'name = broken"',
      "name = broken'",
      'version = "0.1.0"',
      "[[bin]]",
      'name = "not-package-name"',
      "[package.metadata]",
      'name = "also-ignored"',
      "",
    ].join("\n"),
  );
  writeFixtureFile(root, "crates/beta/Cargo.toml", "[package]\nname = 'beta-pkg'\n");
  writeFixtureFile(root, "crates/ignored/Cargo.toml", "[package]\nname = 'ignored-pkg'\n");
  writeFixtureFile(root, "crates/orphan/Cargo.toml", "[package]\nname = 'orphan-pkg'\n");
  writeFixtureFile(root, "crates/alpha/src/lib.rs", "pub fn a() {}\n");
  writeFixtureFile(root, "crates/beta/src/lib.rs", "pub fn b() {}\n");
  writeFixtureFile(root, "crates/ignored/src/lib.rs", "pub fn i() {}\n");
  writeFixtureFile(root, "crates/orphan/src/lib.rs", "pub fn o() {}\n");
}

function setupPathCargoRepo(): {
  root: string;
  baseSha: string;
  headSha: string;
  env: Record<string, string>;
} {
  const root = tracker.track(initRepo("superman-cm-e2e-"));
  const binDir = tracker.makeDir("superman-cm-bin-");
  const fakeCargo = join(binDir, "cargo");
  writeFileSync(
    fakeCargo,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "const args = process.argv.slice(2);",
      'if (args[0] === "mutants" && args.includes("--version")) {',
      `  process.stdout.write(${JSON.stringify(CARGO_MUTANTS_FIXTURES.versionText)});`,
      "  process.exit(0);",
      "}",
      'if (args[0] === "mutants" && args.includes("--list")) {',
      `  process.stdout.write(${JSON.stringify(CARGO_MUTANTS_FIXTURES.inDiffFnBody.listJson)});`,
      "  process.exit(0);",
      "}",
      'const outIdx = args.indexOf("--output");',
      "if (outIdx !== -1) {",
      '  const outDir = path.join(args[outIdx + 1], "mutants.out");',
      "  fs.mkdirSync(outDir, { recursive: true });",
      `  fs.writeFileSync(path.join(outDir, "outcomes.json"), ${JSON.stringify(CARGO_MUTANTS_FIXTURES.inDiffFnBody.outcomesJson)});`,
      "  process.exit(0);",
      "}",
      "process.exit(1);",
      "",
    ].join("\n"),
    "utf8",
  );
  chmodSync(fakeCargo, 0o755);

  const cfg = JSON.parse(
    configTemplate({
      repo: "acme/rust-app",
      approver: "alice",
      appId: 123456,
      appSlug: "acme-bot",
      repoKind: "polyglot",
      requiredChecks: [
        { workflow: ".github/workflows/superman.yml", job: "gates (ubuntu-24.04-arm)", app: "github-actions" },
      ],
      mutationEngines: [makeRustEngineEntry({ scope: ["crates/core/src/**/*.rs"] })],
    }),
  ) as { gates: Record<string, unknown> };
  cfg.gates.typecheck = ["true"];
  cfg.gates.lint = ["true"];
  cfg.gates.test = ["true"];
  writeFixtureFile(root, "superman.config.json", `${JSON.stringify(cfg, null, 2)}\n`);
  writeFixtureFile(
    root,
    "superman.lock.json",
    JSON.stringify({
      version: 1,
      pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
      overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
      tools: { [CARGO_MUTANTS_ENGINE_NAME]: CARGO_MUTANTS_RECORDED_VERSION },
    }),
  );
  writeFixtureFile(
    root,
    ".superman/ci/bootstrap.json",
    JSON.stringify({
      version: 1,
      tools: {},
      declarations: [],
      stages: {
        "pre-pr": ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
        ci: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
        nightly: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
      },
    }),
  );
  writeFixtureFile(
    root,
    ".superman/ci/tool-assets.json",
    JSON.stringify({
      deno: {
        version: "2.9.9",
        "linux-arm64": {
          url: "https://github.com/denoland/deno/releases/download/v2.9.9/deno-aarch64-unknown-linux-gnu.zip",
          sha256: "a".repeat(64),
          status: "accepted",
          approval: "gate1.md#1",
        },
      },
    }),
  );
  writeFixtureFile(root, "Cargo.toml", '[workspace]\nmembers = ["crates/core"]\n');
  writeFixtureFile(root, "crates/core/Cargo.toml", '[package]\nname = "sample-core"\nversion = "0.1.0"\n');
  writeFixtureFile(root, "crates/core/src/lib.rs", TOUCHED_BASE_SRC);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const baseSha = git(root, "rev-parse", "HEAD");
  writeFixtureFile(root, "crates/core/src/lib.rs", TOUCHED_CAND_SRC);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "head");
  const headSha = git(root, "rev-parse", "HEAD");
  return { root, baseSha, headSha, env: { PATH: `${binDir}:${process.env.PATH ?? ""}` } };
}

describe("cargo-mutants pull-request line and new-file selection", () => {
  test("writes workspace-relative diff naming only existing changed file and passes new file via --file", async () => {
    const root = tracker.track(initRepo("superman-cm-pr-"));
    writeFixtureFile(root, "Cargo.toml", '[workspace]\nmembers = ["crates/core"]\n');
    writeFixtureFile(root, "crates/core/Cargo.toml", '[package]\nname = "sample-core"\nversion = "0.1.0"\n');
    writeFixtureFile(root, "crates/core/src/lib.rs", TOUCHED_BASE_SRC);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    const baseSha = git(root, "rev-parse", "HEAD");
    writeFixtureFile(root, "crates/core/src/lib.rs", TOUCHED_CAND_SRC);
    writeFixtureFile(root, "crates/core/src/added.rs", ADDED_NEW_SRC);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "candidate");
    const headSha = git(root, "rev-parse", "HEAD");

    const capturedDiffs: string[] = [];
    const { host, calls } = hybridGitHost([
      [
        ({ program, args }) => program === "cargo" && args[0] === "mutants" && args.includes("--version"),
        { status: 0, stdout: CARGO_MUTANTS_FIXTURES.versionText },
      ],
      [
        ({ program, args }) =>
          program === "cargo" && args[0] === "mutants" && args.includes("--list") && args.includes("--in-diff"),
        (call) => {
          capturedDiffs.push(readFileSync(extractArgValue(call.args, "--in-diff") as string, "utf8"));
          return { status: 0, stdout: CARGO_MUTANTS_FIXTURES.inDiffFnBody.listJson };
        },
      ],
      [
        ({ program, args }) =>
          program === "cargo" && args[0] === "mutants" && args.includes("--list") && args.includes("--file"),
        { status: 0, stdout: makeSingleListEntry("crates/core/src/added.rs") },
      ],
      [
        ({ program, args }) =>
          program === "cargo" && args[0] === "mutants" && args.includes("--output") && args.includes("--in-diff"),
        (call) => {
          capturedDiffs.push(readFileSync(extractArgValue(call.args, "--in-diff") as string, "utf8"));
          writeCargoMutantsOutput(
            extractArgValue(call.args, "--output") as string,
            CARGO_MUTANTS_FIXTURES.inDiffFnBody.outcomesJson,
          );
          return { status: 0 };
        },
      ],
      [
        ({ program, args }) =>
          program === "cargo" && args[0] === "mutants" && args.includes("--output") && args.includes("--file"),
        (call) => {
          writeCargoMutantsOutput(
            extractArgValue(call.args, "--output") as string,
            makeSingleCaughtOutcomes("crates/core/src/added.rs"),
          );
          return { status: 0 };
        },
      ],
    ]);

    const out = await executeMutationEngineSeam(
      makeSeamContext(root, host, {
        baseSha,
        evaluatedSha: headSha,
        mutationEngines: [makeRustEngineEntry({ scope: ["crates/core/src/**/*.rs"] })],
        baseFiles: ["Cargo.toml", "crates/core/Cargo.toml", "crates/core/src/lib.rs"],
        candidateFiles: ["Cargo.toml", "crates/core/Cargo.toml", "crates/core/src/lib.rs", "crates/core/src/added.rs"],
        changedFiles: ["crates/core/src/lib.rs", "crates/core/src/added.rs"],
      }),
    );

    expect(out.result.status).toBe("pass");
    expect(out.result.score).toBe(100);
    expect(out.result.rawCounts).toEqual({ CaughtMutant: 4 });
    const inDiffListed = JSON.parse(CARGO_MUTANTS_FIXTURES.inDiffFnBody.listJson) as {
      name: string;
      genre: string;
      replacement: string;
    }[];
    expect(inDiffListed.every((m) => m.genre === "FnValue" && m.name.includes("touched"))).toBe(true);
    expect(inDiffListed.some((m) => m.name.includes("untouched"))).toBe(false);
    expect(inDiffListed.map((m) => m.replacement)).toEqual(["0", "1", "-1"]);
    expect(capturedDiffs).toHaveLength(2);
    for (const diff of capturedDiffs) {
      expect(diff).toContain("--- a/crates/core/src/lib.rs");
      expect(diff).toContain("+++ b/crates/core/src/lib.rs");
      expect(diff).toContain("-    let delta = 1;");
      expect(diff).toContain("+    let delta = 2;");
      expect(diff).not.toContain("added.rs");
    }
    const newFileCalls = calls.filter((c) => c.program === "cargo" && c.args.includes("--file"));
    expect(newFileCalls).toHaveLength(2);
    for (const call of newFileCalls) {
      expect(call.args).toContain("--file");
      expect(call.args).toContain("crates/core/src/added.rs");
      expect(call.args).not.toContain("--in-diff");
      expect(call.args).toContain("--no-config");
    }
  });

  test("nested cargo crate runs inside workspace root with crate-relative diff and maps mutant paths back to repo root", async () => {
    const root = tracker.track(initRepo("superman-cm-nested-"));
    writeFixtureFile(root, "apps/sarif-core/Cargo.toml", '[package]\nname = "sarif-core"\nversion = "0.1.0"\n');
    writeFixtureFile(root, "apps/sarif-core/src/lib.rs", TOUCHED_BASE_SRC);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    const baseSha = git(root, "rev-parse", "HEAD");
    writeFixtureFile(root, "apps/sarif-core/src/lib.rs", TOUCHED_CAND_SRC);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "candidate");
    const headSha = git(root, "rev-parse", "HEAD");

    const capturedDiffs: string[] = [];
    const { host, calls } = hybridGitHost([
      [
        ({ program, args }) => program === "cargo" && args[0] === "mutants" && args.includes("--version"),
        { status: 0, stdout: CARGO_MUTANTS_FIXTURES.versionText },
      ],
      [
        ({ program, args }) => program === "cargo" && args[0] === "mutants" && args.includes("--list"),
        (call) => {
          capturedDiffs.push(readFileSync(extractArgValue(call.args, "--in-diff") as string, "utf8"));
          return { status: 0, stdout: makeSingleListEntry("src/lib.rs") };
        },
      ],
      [
        ({ program, args }) => program === "cargo" && args[0] === "mutants" && args.includes("--output"),
        (call) => {
          writeCargoMutantsOutput(
            extractArgValue(call.args, "--output") as string,
            makeSingleCaughtOutcomes("src/lib.rs"),
          );
          return { status: 0 };
        },
      ],
    ]);

    const out = await executeMutationEngineSeam(
      makeSeamContext(root, host, {
        baseSha,
        evaluatedSha: headSha,
        mutationEngines: [makeRustEngineEntry({ scope: ["apps/sarif-core/src/**/*.rs"] })],
        baseFiles: ["apps/sarif-core/Cargo.toml", "apps/sarif-core/src/lib.rs"],
        candidateFiles: ["apps/sarif-core/Cargo.toml", "apps/sarif-core/src/lib.rs"],
        changedFiles: ["apps/sarif-core/src/lib.rs"],
      }),
    );

    expect(out.result.status).toBe("pass");
    expect(capturedDiffs[0]).toContain("--- a/src/lib.rs");
    expect(capturedDiffs[0]).toContain("+++ b/src/lib.rs");
    expect(capturedDiffs[0]).not.toContain("apps/sarif-core");
    const cargoRunCalls = calls.filter((c) => c.program === "cargo" && !c.args.includes("--version"));
    expect(cargoRunCalls.every((c) => c.cwd?.endsWith("/apps/sarif-core"))).toBe(true);
  });

  test("uses git merge-base SHA with literal pathspecs and unquoted paths when merge-base succeeds", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", TOUCHED_CAND_SRC);
    const mergeSha = "9".repeat(40);
    const diffArgsSeen: string[][] = [];
    const { host } = makeCargoMutantsHost({
      mergeBaseReply: { status: 0, stdout: `${mergeSha}\n` },
      diffReply: (call) => {
        diffArgsSeen.push(call.args);
        return { status: 0, stdout: "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1,1 +1,1 @@\n-a\n+b\n" };
      },
      listReply: { status: 0, stdout: makeSingleListEntry("src/lib.rs") },
      measureReply: (call) => {
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes("src/lib.rs"),
        );
        return { status: 0 };
      },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host));
    expect(out.result.status).toBe("pass");
    expect(diffArgsSeen[0]?.slice(0, 4)).toEqual(["-c", "core.quotePath=false", "--literal-pathspecs", "diff"]);
    expect(diffArgsSeen[0]).toContain(mergeSha);
    expect(diffArgsSeen[0]).toContain(SHA_EVAL);
    expect(diffArgsSeen[0]?.some((arg) => arg.startsWith("--relative="))).toBe(false);
  });

  test.each([
    { label: "non-zero exit", reply: { status: 1, stdout: `${"9".repeat(40)}\n` } },
    { label: "blank stdout", reply: { status: 0, stdout: "   \n" } },
    { label: "missing git binary ENOENT", reply: { throwNotFound: true } },
  ])("falls back to baseSha when git merge-base returns $label", async ({ reply }) => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", TOUCHED_CAND_SRC);
    const diffArgsSeen: string[][] = [];
    const { host } = makeCargoMutantsHost({
      mergeBaseReply: reply,
      diffReply: (call) => {
        diffArgsSeen.push(call.args);
        return { status: 0, stdout: "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1,1 +1,1 @@\n-a\n+b\n" };
      },
      listReply: { status: 0, stdout: makeSingleListEntry("src/lib.rs") },
      measureReply: (call) => {
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes("src/lib.rs"),
        );
        return { status: 0 };
      },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host));
    expect(out.result.status).toBe("pass");
    expect(diffArgsSeen[0]).toContain(SHA_BASE);
    expect(diffArgsSeen[0]).toContain(SHA_EVAL);
  });

  test("fails with failed-command when git diff exits non-zero during pre-run count", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", TOUCHED_CAND_SRC);
    const { host } = makeCargoMutantsHost({ diffReply: { status: 128, stderr: "fatal: bad object" } });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host));
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("failed-command");
    expect(out.result.reason).toContain("failed to build unified diff");
  });

  test("fails with failed-command when git diff exits non-zero during measured preparation", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", TOUCHED_CAND_SRC);
    let diffCount = 0;
    const { host } = makeCargoMutantsHost({
      diffReply: () => {
        diffCount += 1;
        return diffCount === 1
          ? { status: 0, stdout: "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1,1 +1,1 @@\n-a\n+b\n" }
          : { status: 128, stderr: "fatal: measure diff failed" };
      },
      listReply: { status: 0, stdout: makeSingleListEntry("src/lib.rs") },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host));
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("failed-command");
    expect(out.result.reason).toContain("failed to build unified diff");
  });

  function makeHangingGitHost(root: string, hangCommand: "merge-base" | "diff"): ExecHost {
    return {
      Command: class {
        private readonly args: string[];
        constructor(_program: string, options: { args: string[] }) {
          this.args = options.args;
        }
        spawn() {
          if (hangCommand === "diff" && this.args[0] === "merge-base") {
            return {
              pid: 1,
              stdout: new ReadableStream({
                start(c) {
                  c.enqueue(new TextEncoder().encode(`${SHA_BASE}\n`));
                  c.close();
                },
              }),
              stderr: new ReadableStream({
                start(c) {
                  c.close();
                },
              }),
              status: Promise.resolve({ code: 0, signal: null }),
              kill() {},
            };
          }
          let resolveStatus!: (v: { code: number; signal: string | null }) => void;
          const status = new Promise<{ code: number; signal: string | null }>((r) => {
            resolveStatus = r;
          });
          return {
            pid: 2,
            stdout: new ReadableStream({
              start(c) {
                c.close();
              },
            }),
            stderr: new ReadableStream({
              start(c) {
                c.close();
              },
            }),
            status,
            kill(sig: string) {
              resolveStatus({ code: 0, signal: sig });
            },
          };
        }
      },
      kill() {},
      cwd: () => root,
    } as unknown as ExecHost;
  }

  test.each([
    { label: "git diff", hangCommand: "diff" as const, expectedReason: "G6: cargo-mutants git diff timed out" },
    {
      label: "git merge-base",
      hangCommand: "merge-base" as const,
      expectedReason: "G6: cargo-mutants git merge-base timed out",
    },
  ])("fails with deadline-exceeded when $label exceeds timeout", async ({ hangCommand, expectedReason }) => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", TOUCHED_CAND_SRC);
    const adapter = createCargoMutantsAdapter();
    const res = await adapter.prepareRun?.({
      mode: "count",
      run: { id: "changed-lines", mode: "changed-lines", files: ["src/lib.rs"] },
      root,
      cwd: root,
      runDir: root,
      outputPath: join(root, "mutants.out/outcomes.json"),
      selection: {
        selectionRule: CARGO_MUTANTS_SELECTION_RULE,
        changedFiles: ["src/lib.rs"],
        changedLineFiles: ["src/lib.rs"],
        newFiles: [],
        measuredNewFiles: [],
        notMeasured: [],
        wholeFiles: [],
      },
      lane: "normal",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_EVAL,
      env: {},
      host: makeHangingGitHost(root, hangCommand),
      timeoutMs: 15,
    });
    expect(res).toEqual({
      ok: false,
      kind: "deadline-exceeded",
      reason: expectedReason,
    });
  });
});

describe("cargo-mutants base-vs-candidate whole-file comparison", () => {
  test("runs cargo-mutants at both base and candidate revisions over whole files with --file and without --in-diff", async () => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", TOUCHED_BASE_SRC);
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    const seenCwds: string[] = [];
    const { host, calls } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeSingleListEntry("src/lib.rs") },
      measureReply: (call) => {
        seenCwds.push(call.cwd ?? "");
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes("src/lib.rs"),
        );
        return { status: 0 };
      },
    });

    const out = await executeMutationEngineSeam(
      makeSeamContext(candDir, host, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );

    expect(out.result).toMatchObject({ status: "pass", score: 100 });
    expect(seenCwds).toEqual([baseDir, candDir]);
    const fileCalls = calls.filter((c) => c.program === "cargo" && !c.args.includes("--version"));
    expect(fileCalls).toHaveLength(4);
    for (const call of fileCalls) {
      expect(call.args).toContain("--file");
      expect(call.args).toContain("src/lib.rs");
      expect(call.args).not.toContain("--in-diff");
      expect(call.args).toContain("--no-config");
    }
  });

  test("passes compare lane when base and candidate match score with equal missed mutants", async () => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", TOUCHED_BASE_SRC);
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeMultiList(2) },
      measureReply: (call) => {
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeMultiOutcomes(["CaughtMutant", "MissedMutant"]),
        );
        return { status: 2 };
      },
    });
    const out = await executeMutationEngineSeam(
      makeSeamContext(candDir, host, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(out.result.status).toBe("pass");
    expect(out.result.score).toBe(50);
  });

  test("fails compare lane with policy-refusal when candidate mutation score regresses below base", async () => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", TOUCHED_BASE_SRC);
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    const { host } = makeCargoMutantsHost({
      listReply: (call) => ({ status: 0, stdout: makeMultiList(call.cwd === baseDir ? 2 : 3) }),
      measureReply: (call) => {
        const summaries =
          call.cwd === baseDir ? ["CaughtMutant", "MissedMutant"] : ["CaughtMutant", "MissedMutant", "MissedMutant"];
        writeCargoMutantsOutput(extractArgValue(call.args, "--output") as string, makeMultiOutcomes(summaries));
        return { status: 2 };
      },
    });
    const out = await executeMutationEngineSeam(
      makeSeamContext(candDir, host, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("policy-refusal");
    expect(out.result.reason).toContain("regressed against base");
  });

  test("fails compare lane when candidate drops to zero denominator against non-empty base", async () => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", TOUCHED_BASE_SRC);
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeSingleListEntry("src/lib.rs") },
      measureReply: (call) => {
        const summary = call.cwd === baseDir ? "CaughtMutant" : "Unviable";
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes("src/lib.rs", "0", summary),
        );
        return { status: 0 };
      },
    });
    const out = await executeMutationEngineSeam(
      makeSeamContext(candDir, host, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("policy-refusal");
    expect(out.result.reason).toContain("zero denominator mutants against non-empty base");
  });

  test.each([
    { label: "is omitted", materializeBaseSnapshot: undefined },
    { label: "returns undefined", materializeBaseSnapshot: async () => undefined },
  ])(
    "fails compare lane with incomplete-report when base snapshot callback $label",
    async ({ materializeBaseSnapshot }) => {
      const candDir = tracker.makeDir("superman-cm-cand-");
      writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
      const { host } = makeCargoMutantsHost({});
      const out = await executeMutationEngineSeam(
        makeSeamContext(candDir, host, {
          lane: "compare",
          mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
          materializeBaseSnapshot,
        }),
      );
      expect(out.result.status).toBe("fail");
      expect(out.result.kind).toBe("incomplete-report");
      expect(out.result.reason).toContain("failed to materialize base snapshot");
    },
  );

  test("compare lane passes when base report evaluatedSha matches baseSha rather than candidate evaluatedSha", async () => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", TOUCHED_BASE_SRC);
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    const shaAdapter = {
      name: "sha-rust",
      languages: ["rust"] as const,
      canonicalLeg: "linux-arm64" as const,
      selectionRule: "whole-file",
      builtInOmissions: [],
      optionsAllowlist: [],
      outcomeTable: { CaughtMutant: "killed" as const },
      readPin: ({ lockTools }: { lockTools: Readonly<Record<string, string>> }) => lockTools["sha-rust"],
      readInstalledVersion: async () => ({ ok: true as const, version: "1.0.0" }),
      runControl: async () => ({ ok: true as const }),
      buildRequiredFlags: ({ outputPath }: { outputPath: string }) => ["--out", outputPath],
      runPreRunCount: async () => ({
        ok: true as const,
        mode: "measured" as const,
        expectedCount: 1,
        testableCount: 1,
        equivalentCount: 0,
        budgetCount: 1,
      }),
      runMeasured: async ({ outputPath, run }: { outputPath: string; run: { revision?: string; files: string[] } }) => {
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            evaluatedSha: run.revision === "base" ? SHA_BASE : SHA_EVAL,
            mutants: [
              {
                id: "m1",
                file: run.files[0],
                line: 1,
                span: { startLine: 1, endLine: 1 },
                rawOutcome: "CaughtMutant",
                mutation: { genre: "FnValue", replacement: "0" },
              },
            ],
          }),
        );
        return { ok: true as const };
      },
      parseReport: ({ outputPath }: { outputPath: string }) => ({
        ok: true as const,
        ...JSON.parse(readFileSync(outputPath, "utf8")),
      }),
    };
    const { host } = makeCargoMutantsHost({});
    const out = await executeMutationEngineSeam(
      makeSeamContext(candDir, host, {
        lane: "compare",
        adapters: [shaAdapter],
        mutationEngines: [
          { language: "rust", tool: "sha-rust", scope: ["src/**/*.rs"], options: [], leg: "linux-arm64" },
        ],
        lockTools: { "sha-rust": "1.0.0" },
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(out.result.status).toBe("pass");
  });

  test("fails compare lane with policy-refusal when base revision contains mutants::skip", async () => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", "#[mutants::skip]\npub fn f() {}\n");
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    const { host } = makeCargoMutantsHost({});
    const out = await executeMutationEngineSeam(
      makeSeamContext(candDir, host, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("policy-refusal");
    expect(out.result.reason).toContain("mutants::skip at src/lib.rs:1");
  });

  test("fails compare lane with mutation-survivor when base revision has a timeout mutant", async () => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", TOUCHED_BASE_SRC);
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeSingleListEntry("src/lib.rs") },
      measureReply: (call) => {
        const summary = call.cwd === baseDir ? "Timeout" : "CaughtMutant";
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes("src/lib.rs", "0", summary),
        );
        return { status: summary === "Timeout" ? 3 : 0 };
      },
    });
    const out = await executeMutationEngineSeam(
      makeSeamContext(candDir, host, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("mutation-survivor");
    expect(out.result.reason).toContain("base blocking mutant");
  });

  test("fails compare lane with mutation-survivor when candidate whole-file run has a timeout mutant", async () => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", TOUCHED_BASE_SRC);
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeSingleListEntry("src/lib.rs") },
      measureReply: (call) => {
        const summary = call.cwd === baseDir ? "CaughtMutant" : "Timeout";
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes("src/lib.rs", "0", summary),
        );
        return { status: summary === "Timeout" ? 3 : 0 };
      },
    });
    const out = await executeMutationEngineSeam(
      makeSeamContext(candDir, host, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("mutation-survivor");
  });

  test("fails compare lane with mutation-survivor when candidate new-file run has a MissedMutant", async () => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", TOUCHED_BASE_SRC);
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    writeFixtureFile(candDir, "src/new_mod.rs", ADDED_NEW_SRC);
    const { host } = makeCargoMutantsHost({
      listReply: (call) => ({
        status: 0,
        stdout: makeSingleListEntry(call.args.includes("src/new_mod.rs") ? "src/new_mod.rs" : "src/lib.rs"),
      }),
      measureReply: (call) => {
        const isNew = call.args.includes("src/new_mod.rs");
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes(
            isNew ? "src/new_mod.rs" : "src/lib.rs",
            "0",
            isNew ? "MissedMutant" : "CaughtMutant",
          ),
        );
        return { status: isNew ? 2 : 0 };
      },
    });
    const out = await executeMutationEngineSeam(
      makeSeamContext(candDir, host, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        baseFiles: ["Cargo.toml", "src/lib.rs"],
        candidateFiles: ["Cargo.toml", "src/lib.rs", "src/new_mod.rs"],
        changedFiles: ["src/lib.rs", "src/new_mod.rs"],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("mutation-survivor");
    expect(out.result.reason).toContain("new-file blocking mutant");
  });

  test("compare lane passes with only new files and skips base snapshot materialization", async () => {
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(candDir, "sample-core", TOUCHED_BASE_SRC);
    writeFixtureFile(candDir, "src/new_mod.rs", ADDED_NEW_SRC);
    let materialized = false;
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeSingleListEntry("src/new_mod.rs") },
      measureReply: (call) => {
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes("src/new_mod.rs"),
        );
        return { status: 0 };
      },
    });
    const out = await executeMutationEngineSeam(
      makeSeamContext(candDir, host, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        baseFiles: ["Cargo.toml", "src/lib.rs"],
        candidateFiles: ["Cargo.toml", "src/lib.rs", "src/new_mod.rs"],
        changedFiles: ["src/new_mod.rs"],
        materializeBaseSnapshot: async () => {
          materialized = true;
          return candDir;
        },
      }),
    );
    expect(out.result.status).toBe("pass");
    expect(materialized).toBe(false);
  });

  test.each([
    { label: "base whole-files", badTarget: "base" as const },
    { label: "candidate whole-files", badTarget: "cand" as const },
    { label: "candidate new-files", badTarget: "new" as const },
  ])("fails compare lane with incomplete-report on invalid Failure outcome in $label", async ({ badTarget }) => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", TOUCHED_BASE_SRC);
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    writeFixtureFile(candDir, "src/new_mod.rs", ADDED_NEW_SRC);
    const { host } = makeCargoMutantsHost({
      listReply: (call) => ({
        status: 0,
        stdout: makeSingleListEntry(call.args.includes("src/new_mod.rs") ? "src/new_mod.rs" : "src/lib.rs"),
      }),
      measureReply: (call) => {
        const isNew = call.args.includes("src/new_mod.rs");
        const isBase = call.cwd === baseDir;
        const bad =
          (badTarget === "base" && isBase) ||
          (badTarget === "cand" && !isBase && !isNew) ||
          (badTarget === "new" && isNew);
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes(isNew ? "src/new_mod.rs" : "src/lib.rs", "0", bad ? "Failure" : "CaughtMutant"),
        );
        return { status: 0 };
      },
    });
    const res = await executeMutationEngineSeam(
      makeSeamContext(candDir, host, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        baseFiles: ["Cargo.toml", "src/lib.rs"],
        candidateFiles: ["Cargo.toml", "src/lib.rs", "src/new_mod.rs"],
        changedFiles: ["src/lib.rs", "src/new_mod.rs"],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(res.result.status).toBe("fail");
    expect(res.result.kind).toBe("incomplete-report");
  });
});

describe("cargo-mutants whole-scope package resolution", () => {
  test("resolves multi-package workspace with multi-line members, comments, quoted hashes, single quotes, and ignores [[bin]] name", () => {
    const root = tracker.makeDir();
    setupMultiPackageWorkspace(root);
    const resolved = resolveCargoWorkspace(root, ["crates/beta/src/lib.rs", "crates/alpha/src/lib.rs"]);
    expect(resolved).toEqual({
      ok: true,
      workspace: {
        wsRelDir: "",
        wsCwd: root,
        isWorkspace: true,
        packages: ["alpha-pkg", "beta-pkg"],
        wsRelFiles: ["crates/alpha/src/lib.rs", "crates/beta/src/lib.rs"],
      },
    });
  });

  test("rejects workspace member listed in single-quoted multi-line exclude", () => {
    const root = tracker.makeDir();
    setupMultiPackageWorkspace(root);
    const ignoredRes = resolveCargoWorkspace(root, ["crates/ignored/src/lib.rs"]);
    expect(ignoredRes.ok).toBe(false);
    if (!ignoredRes.ok) expect(ignoredRes.reason).toContain("excluded from Cargo workspace");
  });

  test("rejects stray root source file in virtual workspace without [package]", () => {
    const root = tracker.makeDir();
    setupMultiPackageWorkspace(root);
    const strayRes = resolveCargoWorkspace(root, ["stray.rs"]);
    expect(strayRes.ok).toBe(false);
    if (!strayRes.ok) expect(strayRes.reason).toContain("could not resolve a Cargo.toml package");
  });

  test("whole-scope run passes declared packages via --package without --in-diff or --file", async () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", '[workspace]\nmembers = ["crates/alpha", "crates/beta"]\n');
    writeFixtureFile(root, "crates/alpha/Cargo.toml", '[package]\nname = "alpha-pkg"\n');
    writeFixtureFile(root, "crates/beta/Cargo.toml", '[package]\nname = "beta-pkg"\n');
    writeFixtureFile(root, "crates/alpha/src/lib.rs", ADDED_NEW_SRC);
    writeFixtureFile(root, "crates/beta/src/lib.rs", ADDED_NEW_SRC);

    const { host, calls } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeSingleListEntry("crates/alpha/src/lib.rs") },
      measureReply: (call) => {
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes("crates/alpha/src/lib.rs"),
        );
        return { status: 0 };
      },
    });
    const out = await executeMutationEngineSeam(
      makeSeamContext(root, host, {
        lane: "corpus",
        mutationEngines: [makeRustEngineEntry({ scope: ["crates/*/src/**/*.rs"], normalLane: undefined })],
        baseFiles: [
          "Cargo.toml",
          "crates/alpha/Cargo.toml",
          "crates/beta/Cargo.toml",
          "crates/alpha/src/lib.rs",
          "crates/beta/src/lib.rs",
        ],
        candidateFiles: [
          "Cargo.toml",
          "crates/alpha/Cargo.toml",
          "crates/beta/Cargo.toml",
          "crates/alpha/src/lib.rs",
          "crates/beta/src/lib.rs",
        ],
        changedFiles: [],
      }),
    );
    expect(out.result.status).toBe("pass");
    const countCall = calls.find((c) => c.program === "cargo" && c.args.includes("--list"));
    const measureCall = calls.find((c) => c.program === "cargo" && c.args.includes("--output"));
    expect(countCall?.args).toEqual([
      "mutants",
      "--list",
      "--json",
      "--package",
      "alpha-pkg",
      "--package",
      "beta-pkg",
      "--no-config",
    ]);
    expect(measureCall?.args.slice(0, 6)).toEqual([
      "mutants",
      "--package",
      "alpha-pkg",
      "--package",
      "beta-pkg",
      "--no-config",
    ]);
    expect(measureCall?.args).not.toContain("--in-diff");
    expect(measureCall?.args).not.toContain("--file");
  });

  test("resolves single-character crate name and root-level lib.rs as non-workspace crate", () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", '[package]\nname = "a"\n');
    writeFixtureFile(root, "lib.rs", "pub fn f() {}\n");
    expect(resolveCargoWorkspace(root, ["lib.rs"])).toEqual({
      ok: true,
      workspace: {
        wsRelDir: "",
        wsCwd: root,
        isWorkspace: false,
        packages: ["a"],
        wsRelFiles: ["lib.rs"],
      },
    });
  });

  test("refuses Rust file with no enclosing Cargo.toml", () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "src/lib.rs", "pub fn f() {}\n");
    expect(resolveCargoWorkspace(root, ["src/lib.rs"]).ok).toBe(false);
  });

  test.each([
    { label: "leading digits", name: "123-bad" },
    { label: "trailing punctuation", name: "bad;pkg" },
  ])("refuses invalid Cargo package name with $label", ({ name }) => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", `[package]\nname = "${name}"\n`);
    writeFixtureFile(root, "src/lib.rs", "pub fn f() {}\n");
    expect(resolveCargoWorkspace(root, ["src/lib.rs"]).ok).toBe(false);
  });

  test("refuses workspace member matched by exclude pattern", () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/skip"]\n');
    writeFixtureFile(root, "crates/skip/Cargo.toml", '[package]\nname = "skip-pkg"\n');
    writeFixtureFile(root, "crates/skip/src/lib.rs", "pub fn f() {}\n");
    const res = resolveCargoWorkspace(root, ["crates/skip/src/lib.rs"]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("excluded from Cargo workspace");
  });

  test("refuses crate omitted from workspace members list", () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", '[workspace]\nmembers = ["crates/core"]\n');
    writeFixtureFile(root, "crates/orphan/Cargo.toml", '[package]\nname = "orphan-pkg"\n');
    writeFixtureFile(root, "crates/orphan/src/lib.rs", "pub fn f() {}\n");
    const res = resolveCargoWorkspace(root, ["crates/orphan/src/lib.rs"]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("not a Cargo workspace member");
  });

  test("refuses scope spanning multiple Cargo workspaces with sorted workspace paths", () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "a/Cargo.toml", '[package]\nname = "pkg-a"\n');
    writeFixtureFile(root, "a/src/lib.rs", "pub fn a() {}\n");
    writeFixtureFile(root, "b/Cargo.toml", '[package]\nname = "pkg-b"\n');
    writeFixtureFile(root, "b/src/lib.rs", "pub fn b() {}\n");
    const res = resolveCargoWorkspace(root, ["b/src/lib.rs", "a/src/lib.rs"]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("multiple Cargo workspaces: a, b");
  });

  test("single-segment workspace members entry accepts top-level crate", () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", '[workspace]\nmembers = ["core"]\n');
    writeFixtureFile(root, "core/Cargo.toml", '[package]\nname = "top-core"\n');
    writeFixtureFile(root, "core/src/lib.rs", "pub fn top() {}\n");
    const topRes = resolveCargoWorkspace(root, ["core/src/lib.rs"]);
    expect(topRes.ok).toBe(true);
    if (topRes.ok) expect(topRes.workspace.packages).toEqual(["top-core"]);
  });

  test("single-segment workspace members entry rejects nested crate with same basename", () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", '[workspace]\nmembers = ["core"]\n');
    writeFixtureFile(root, "crates/core/Cargo.toml", '[package]\nname = "nested-core"\n');
    writeFixtureFile(root, "crates/core/src/lib.rs", "pub fn nested() {}\n");
    const nestedRes = resolveCargoWorkspace(root, ["crates/core/src/lib.rs"]);
    expect(nestedRes.ok).toBe(false);
    if (!nestedRes.ok) expect(nestedRes.reason).toContain("not a Cargo workspace member");
  });

  test("single-segment workspace exclude entry rejects top-level crate", () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", '[workspace]\nmembers = ["crates/*", "examples"]\nexclude = ["examples"]\n');
    writeFixtureFile(root, "examples/Cargo.toml", '[package]\nname = "top-examples"\n');
    writeFixtureFile(root, "examples/src/lib.rs", "pub fn top() {}\n");
    const topRes = resolveCargoWorkspace(root, ["examples/src/lib.rs"]);
    expect(topRes.ok).toBe(false);
    if (!topRes.ok) expect(topRes.reason).toContain("excluded from Cargo workspace");
  });

  test("single-segment workspace exclude entry accepts nested crate with same basename", () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", '[workspace]\nmembers = ["crates/*", "examples"]\nexclude = ["examples"]\n');
    writeFixtureFile(root, "crates/examples/Cargo.toml", '[package]\nname = "nested-examples"\n');
    writeFixtureFile(root, "crates/examples/src/lib.rs", "pub fn nested() {}\n");
    const nestedRes = resolveCargoWorkspace(root, ["crates/examples/src/lib.rs"]);
    expect(nestedRes.ok).toBe(true);
    if (nestedRes.ok) expect(nestedRes.workspace.packages).toEqual(["nested-examples"]);
  });

  test.each([
    { label: "repeated leading ./ prefix", member: "././core", dir: "core", pkg: "core-pkg" },
    { label: "internal ./ segment", member: "a./b", dir: "a./b", pkg: "dot-pkg" },
  ])("resolves workspace member pattern with $label", ({ member, dir, pkg }) => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", `[workspace]\nmembers = ["${member}"]\n`);
    writeFixtureFile(root, `${dir}/Cargo.toml`, `[package]\nname = "${pkg}"\n`);
    writeFixtureFile(root, `${dir}/src/lib.rs`, "pub fn f() {}\n");
    const res = resolveCargoWorkspace(root, [`${dir}/src/lib.rs`]);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.workspace.packages).toEqual([pkg]);
  });

  test("workspace exclude rejects descendant crate nested under excluded directory", () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", '[workspace]\nmembers = ["tools/*"]\nexclude = ["tools"]\n');
    writeFixtureFile(root, "tools/helper/Cargo.toml", '[package]\nname = "tool-helper"\n');
    writeFixtureFile(root, "tools/helper/src/lib.rs", "pub fn h() {}\n");
    const res = resolveCargoWorkspace(root, ["tools/helper/src/lib.rs"]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("excluded from Cargo workspace");
  });

  test.each([
    {
      label: "triple double-quoted",
      pkg: "real-double",
      manifest: [
        "[package]",
        'summary = """short"""',
        'description = """""',
        '\\"\\"\\" still inside multiline string',
        "[workspace]",
        'members = ["fake"]',
        '"""',
        'extra = """open \\"""',
        "[workspace]",
        '"""',
        'name = "real-double"',
        "",
      ].join("\n"),
    },
    {
      label: "triple single-quoted",
      pkg: "real-single",
      manifest: [
        "[package]",
        "description = '''start of literal",
        "[workspace]",
        "'''",
        'name = "real-single"',
        "",
      ].join("\n"),
    },
  ])("ignores fake [workspace] headers inside $label multiline strings", ({ pkg, manifest }) => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", manifest);
    writeFixtureFile(root, "src/lib.rs", "pub fn f() {}\n");
    expect(resolveCargoWorkspace(root, ["src/lib.rs"])).toEqual({
      ok: true,
      workspace: {
        wsRelDir: "",
        wsCwd: root,
        isWorkspace: false,
        packages: [pkg],
        wsRelFiles: ["src/lib.rs"],
      },
    });
  });

  test.each([
    {
      label: "triple double-quote with quote and hash",
      manifest: '[package]\ndescription = """a " # """\nname = "real-pkg"\n',
    },
    {
      label: "triple single-quote with quote and hash",
      manifest: "[package]\ndescription = '''a ' # '''\nname = \"real-pkg\"\n",
    },
    {
      label: "triple double-quote with escaped quote",
      manifest: '[package]\ndescription = """escaped \\" # """\nname = "real-pkg"\n',
    },
    {
      label: "triple single-quote ending in backslash",
      manifest: "[package]\ndescription = '''c:\\'''\nname = \"real-pkg\"\n",
    },
    {
      label: "single double-quote with escaped quote",
      manifest: '[package]\ndescription = "a \\" """\nname = "real-pkg"\n',
    },
    {
      label: "empty triple-quoted value before hash",
      manifest: '[package]\ndescription = """"""#comment\nname = "real-pkg"\n',
    },
    {
      label: "triple double-quote ending in quote",
      manifest: '[package]\ndescription = """a""""\nname = "real-pkg"\n',
    },
    {
      label: "unterminated single-line double quote",
      manifest: '[package]\ndescription = "unterminated\nname = "real-pkg"\n',
    },
    {
      label: "4-quote triple double-quote inline",
      manifest: '[package]\nmeta = { a = """wxyz"""", b = """y""" }\nname = "real-pkg"\n',
    },
    {
      label: "4-quote triple single-quote inline",
      manifest: "[package]\nmeta = { a = '''wxyz'''', b = '''y''' }\nname = \"real-pkg\"\n",
    },
    {
      label: "5-quote triple double-quote inline",
      manifest: '[package]\nmeta = { a = """wxyz""""", b = """y""" }\nname = "real-pkg"\n',
    },
    {
      label: "3-quote closer before hash triple-quote",
      manifest: '[package]\ndescription = """x"""# """\nname = "real-pkg"\n',
    },
    {
      label: "4-quote closer before hash triple-quote",
      manifest: '[package]\ndescription = """x""""#"""\nname = "real-pkg"\n',
    },
  ])("parses Cargo.toml package name after single-line $label", ({ manifest }) => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", manifest);
    writeFixtureFile(root, "src/lib.rs", "pub fn f() {}\n");
    const res = resolveCargoWorkspace(root, ["src/lib.rs"]);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.workspace.packages).toEqual(["real-pkg"]);
  });

  test("resolves root package of a root-package workspace", () => {
    const rootWs = tracker.makeDir();
    writeFixtureFile(
      rootWs,
      "Cargo.toml",
      '[package]\nname = "root-pkg"\nexclude = ["crates/sub"]\n[workspace]\nmembers = ["crates/sub"]\n',
    );
    writeFixtureFile(rootWs, "src/lib.rs", "pub fn r() {}\n");
    const rootRes = resolveCargoWorkspace(rootWs, ["src/lib.rs"]);
    expect(rootRes.ok).toBe(true);
    if (rootRes.ok) expect(rootRes.workspace.packages).toEqual(["root-pkg"]);
  });

  test("resolves workspace member crate while ignoring [package] exclude", () => {
    const rootWs = tracker.makeDir();
    writeFixtureFile(
      rootWs,
      "Cargo.toml",
      '[package]\nname = "root-pkg"\nexclude = ["crates/sub"]\n[workspace]\nmembers = ["crates/sub"]\n',
    );
    writeFixtureFile(rootWs, "crates/sub/Cargo.toml", '[package]\nname = "sub-pkg"\n');
    writeFixtureFile(rootWs, "crates/sub/src/lib.rs", "pub fn s() {}\n");
    const subRes = resolveCargoWorkspace(rootWs, ["crates/sub/src/lib.rs"]);
    expect(subRes.ok).toBe(true);
    if (subRes.ok) expect(subRes.workspace.packages).toEqual(["sub-pkg"]);
  });

  test("resolves sub-crate inside workspace whose manifest omits members list", () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", '[package]\nname = "root-pkg"\n[workspace]\nresolver = "2"\n');
    writeFixtureFile(root, "crates/sub/Cargo.toml", '[package]\nname = "sub-pkg"\n');
    writeFixtureFile(root, "crates/sub/src/lib.rs", "pub fn s() {}\n");
    const res = resolveCargoWorkspace(root, ["crates/sub/src/lib.rs"]);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.workspace.packages).toEqual(["sub-pkg"]);
  });

  test("resolves independent nested crate under non-workspace outer Cargo.toml", () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", '[package]\nname = "outer-pkg"\n');
    writeFixtureFile(root, "sub/Cargo.toml", '[package]\nname = "inner-pkg"\n');
    writeFixtureFile(root, "sub/src/lib.rs", "pub fn i() {}\n");
    const res = resolveCargoWorkspace(root, ["sub/src/lib.rs"]);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.workspace.wsRelDir).toBe("sub");
      expect(res.workspace.isWorkspace).toBe(false);
      expect(res.workspace.packages).toEqual(["inner-pkg"]);
    }
  });

  test("resolves nested standalone [package] + [workspace] crate excluded by outer root workspace", () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", '[workspace]\nmembers = ["crates/*"]\nexclude = ["standalone"]\n');
    writeFixtureFile(root, "standalone/Cargo.toml", '[package]\nname = "standalone-pkg"\n[workspace]\n');
    writeFixtureFile(root, "standalone/src/lib.rs", "pub fn s() {}\n");
    const res = resolveCargoWorkspace(root, ["standalone/src/lib.rs"]);
    expect(res).toEqual({
      ok: true,
      workspace: {
        wsRelDir: "standalone",
        wsCwd: join(root, "standalone"),
        isWorkspace: true,
        packages: ["standalone-pkg"],
        wsRelFiles: ["src/lib.rs"],
      },
    });
  });

  test("resolves nested multi-crate [workspace] member excluded by outer root workspace", () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", '[workspace]\nmembers = ["crates/*"]\nexclude = ["subws"]\n');
    writeFixtureFile(root, "subws/Cargo.toml", '[workspace]\nmembers = ["inner-a"]\n');
    writeFixtureFile(root, "subws/inner-a/Cargo.toml", '[package]\nname = "inner-a"\n');
    writeFixtureFile(root, "subws/inner-a/src/lib.rs", "pub fn a() {}\n");
    const res = resolveCargoWorkspace(root, ["subws/inner-a/src/lib.rs"]);
    expect(res).toEqual({
      ok: true,
      workspace: {
        wsRelDir: "subws",
        wsCwd: join(root, "subws"),
        isWorkspace: true,
        packages: ["inner-a"],
        wsRelFiles: ["inner-a/src/lib.rs"],
      },
    });
  });

  test("rejects orphan file inside nested virtual [workspace] without crossing to outer [package]", () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", '[package]\nname = "outer-pkg"\n');
    writeFixtureFile(root, "subws/Cargo.toml", '[workspace]\nmembers = ["inner"]\n');
    writeFixtureFile(root, "subws/orphan.rs", "pub fn o() {}\n");
    const res = resolveCargoWorkspace(root, ["subws/orphan.rs"]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("could not resolve a Cargo.toml package");
  });

  test("fails seam execution with policy-refusal when Cargo.toml cannot be resolved", async () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "src/lib.rs", "pub fn f() {}\n");
    const { host } = makeCargoMutantsHost({});
    const seamRes = await executeMutationEngineSeam(
      makeSeamContext(root, host, {
        baseFiles: ["src/lib.rs"],
        candidateFiles: ["src/lib.rs"],
        changedFiles: ["src/lib.rs"],
      }),
    );
    expect(seamRes.result.status).toBe("fail");
    expect(seamRes.result.kind).toBe("policy-refusal");
    expect(seamRes.result.reason).toContain("could not resolve a Cargo.toml package");
  });

  test("buildCargoMutantsFlags emits --list --json --in-diff and trailing --no-config for single-crate changed-lines count", () => {
    expect(
      buildCargoMutantsFlags({
        mode: "count",
        runMode: "changed-lines",
        files: ["src/lib.rs"],
        packages: ["demo"],
        isWorkspace: false,
        diffPath: "/tmp/changes.diff",
      }),
    ).toEqual(["--list", "--json", "--in-diff", "/tmp/changes.diff", "--no-config"]);
  });

  test("buildCargoMutantsFlags emits --package, --in-diff, --no-config, and --output for workspace changed-lines measure", () => {
    expect(
      buildCargoMutantsFlags({
        mode: "measure",
        runMode: "changed-lines",
        files: ["crates/core/src/lib.rs"],
        packages: ["core"],
        isWorkspace: true,
        diffPath: "/tmp/changes.diff",
        outputDir: "/tmp/out",
      }),
    ).toEqual(["--package", "core", "--in-diff", "/tmp/changes.diff", "--no-config", "--output", "/tmp/out"]);
  });

  test("buildCargoMutantsFlags emits --file, --no-config, and --output without --package for single-crate new-files measure", () => {
    expect(
      buildCargoMutantsFlags({
        mode: "measure",
        runMode: "new-files",
        files: ["src/new.rs"],
        packages: ["demo"],
        isWorkspace: false,
        outputDir: "/tmp/out",
      }),
    ).toEqual(["--file", "src/new.rs", "--no-config", "--output", "/tmp/out"]);
  });

  test("buildCargoMutantsFlags emits --list --json, --package, --file, and --no-config for workspace whole-files count", () => {
    expect(
      buildCargoMutantsFlags({
        mode: "count",
        runMode: "whole-files",
        files: ["crates/core/src/lib.rs"],
        packages: ["core"],
        isWorkspace: true,
      }),
    ).toEqual(["--list", "--json", "--package", "core", "--file", "crates/core/src/lib.rs", "--no-config"]);
  });
});

describe("cargo-mutants default adapter end-to-end via PATH", () => {
  test("fake cargo executable on PATH passes G6 with score 100 and recorded omissions through default evaluateFullStageQuality wiring", async () => {
    const { root, baseSha, headSha, env } = setupPathCargoRepo();
    const loaded = loadConfig(root);
    const stageRes = await evaluateFullStageQuality({
      root,
      stage: "ci",
      gate: "G6",
      baseSha,
      evaluatedSha: headSha,
      branch: "ticket/sample-01",
      leg: "linux-arm64",
      config: loaded.config,
      host: nodeHost(),
      env,
      now: () => new Date("2026-12-17T00:00:00Z"),
    });
    expect(stageRes.code).toBe(0);
    expect(stageRes.tools[CARGO_MUTANTS_ENGINE_NAME]).toBe(CARGO_MUTANTS_RECORDED_VERSION);
    expect(stageRes.results[0]).toMatchObject({
      gate: "G6",
      status: "pass",
      engine: CARGO_MUTANTS_ENGINE_NAME,
      selectionRule: CARGO_MUTANTS_SELECTION_RULE,
      score: 100,
      omissions: [...CARGO_MUTANTS_BUILT_IN_OMISSIONS],
      rawCounts: { CaughtMutant: 3 },
    });
  });

  test("fake cargo executable on PATH passes compare lane with score 100 through default executeStageG6 wiring", async () => {
    const { root, baseSha, headSha, env } = setupPathCargoRepo();
    const compareBaseDir = tracker.makeDir("superman-cm-cmp-base-");
    writeFixtureFile(compareBaseDir, "Cargo.toml", '[workspace]\nmembers = ["crates/core"]\n');
    writeFixtureFile(compareBaseDir, "crates/core/Cargo.toml", '[package]\nname = "sample-core"\nversion = "0.1.0"\n');
    writeFixtureFile(compareBaseDir, "crates/core/src/lib.rs", TOUCHED_BASE_SRC);
    const compareRes = await executeStageG6({
      root,
      scanRoot: root,
      stage: "pre-pr",
      leg: "linux-arm64",
      branch: "ticket/sample-01",
      baseSha,
      headSha,
      testedMergeSha: headSha,
      evaluatedSha: headSha,
      compareLane: true,
      baseFiles: ["Cargo.toml", "crates/core/Cargo.toml", "crates/core/src/lib.rs"],
      candidateFiles: ["Cargo.toml", "crates/core/Cargo.toml", "crates/core/src/lib.rs"],
      changedFiles: ["crates/core/src/lib.rs"],
      policyInputs: [],
      tools: {},
      mutationPolicy: { scope: [], critical: [] },
      mutationEngines: [makeRustEngineEntry({ scope: ["crates/core/src/**/*.rs"], normalLane: undefined })],
      lockTools: { [CARGO_MUTANTS_ENGINE_NAME]: CARGO_MUTANTS_RECORDED_VERSION },
      gateDeclarations: [],
      host: nodeHost(),
      env,
      now: () => new Date("2026-12-17T00:00:00Z"),
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => undefined,
      materializeBaseSnapshot: async () => compareBaseDir,
    } as unknown as Parameters<typeof executeStageG6>[0]);
    expect(compareRes.result.status).toBe("pass");
    expect(compareRes.result.score).toBe(100);
  });
});
