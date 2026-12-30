import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import type { ExecHost } from "../src/exec.ts";
import { runExternalCommentSource } from "../src/gates/commentSources.ts";
import {
  type DirectGateContext,
  runG1Archgate,
  runG2TypecheckAndTests,
  runG3Knip,
  runG10Biome,
  runG11Trivy,
} from "../src/gates/directGates.ts";
import { evaluateFullCorpusDuplication } from "../src/gates/jscpd.ts";
import { evaluateFullStageQuality, probeNodeToolHost } from "../src/gates/stageQuality.ts";
import { type Call, type Reply, type Row, responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 1_260_000, hookTimeout: 1_260_000 });

const CALLER = {
  PATH: "/caller/bin",
  HOME: "/home/dev",
  SUPERMAN_DENO_BIN: "/pinned/deno",
  TRIVY_CACHE_DIR: "/caller/trivy",
  HTTPS_PROXY: "http://proxy.invalid:3128",
  GIT_INDEX_FILE: "/elsewhere/index",
  GIT_DIR: "/elsewhere/.git",
  CALLER_SETTING: "made-up",
  DECLARED_SETTING: "declared value",
};
const EVERY_TOOL = ["HOME", "PATH", "SUPERMAN_DENO_BIN"];
const REPOSITORY_COMMAND = ["DECLARED_SETTING", ...EVERY_TOOL];
const TRIVY = ["HOME", "HTTPS_PROXY", "PATH", "SUPERMAN_DENO_BIN", "TRIVY_CACHE_DIR"];
const NOW = "2026-12-07T12:00:00.000Z";

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folderWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "superman-tool-environment-"));
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

function gateContext(root: string, host: ExecHost): DirectGateContext {
  return {
    root,
    scanRoot: root,
    baseSha: "1".repeat(40),
    stage: "pre-pr",
    leg: "darwin-arm64",
    host,
    env: CALLER,
    declaredEnv: ["DECLARED_SETTING"],
    now: () => new Date(NOW),
    tools: { archgate: "0.61.0", biome: "2.6.4", knip: "6.43.0", trivy: "0.76.1", deno: "2.9.8" },
    g11Delegations: [],
    gateDeclarations: [],
    typecheckCommands: [["type-checker", "--strict"]],
    testArgv: ["test-runner", "--all"],
    sourceFiles: ["src/main.ts"],
    testFiles: ["test/main.test.ts"],
  };
}

function callerNamesOf({ env }: Call): string[] {
  return Object.keys(CALLER)
    .filter((name) => env?.[name] !== undefined)
    .sort();
}

const asked = (word: string) => (call: Call) => [call.program, ...call.args].includes(word);
const answers = (word: string, reply: Reply): Row => [asked(word), reply];

type Gate = {
  files: Record<string, string>;
  table: Row[];
  start: (root: string, host: ExecHost) => Promise<unknown>;
  starts: Record<string, string[]>;
};

const GATES: Record<string, Gate> = {
  "G1's Archgate": {
    files: {},
    table: [answers("--version", { stdout: "0.61.0\n" })],
    start: (root, host) => runG1Archgate(gateContext(root, host)),
    starts: { "pnpm exec archgate --version": EVERY_TOOL, "pnpm exec archgate check": EVERY_TOOL },
  },
  "G2's type check, Deno check and test command": {
    files: { "src/main.ts": "export const x = 1;\n" },
    table: [
      answers("--strict", { status: 0 }),
      answers("--version", { stdout: "deno 2.9.8\n" }),
      answers("check", { status: 0 }),
    ],
    start: (root, host) => runG2TypecheckAndTests(gateContext(root, host)),
    starts: {
      "type-checker --strict": REPOSITORY_COMMAND,
      "/pinned/deno --version": EVERY_TOOL,
      "/pinned/deno check": EVERY_TOOL,
      "test-runner --all": REPOSITORY_COMMAND,
    },
  },
  "G3's knip": {
    files: { "knip.json": JSON.stringify({ entry: ["src/main.ts"], project: ["src/**/*.ts"], ignore: [] }) },
    table: [answers("--version", { stdout: "6.43.0\n" })],
    start: (root, host) => runG3Knip(gateContext(root, host)),
    starts: { "pnpm exec knip --version": EVERY_TOOL, "pnpm exec knip --no-progress": REPOSITORY_COMMAND },
  },
  "G5's jscpd": {
    files: {
      ".jscpd.json": readFileSync(new URL("../.jscpd.json", import.meta.url), "utf8"),
      "src/main.ts": "export const x = 1;\n",
    },
    table: [answers("--version", { stdout: "jscpd 5.3.1\n" })],
    start: (snapshot, host) =>
      evaluateFullCorpusDuplication({
        snapshot,
        corpusFiles: ["src/main.ts"],
        expectedVersion: "5.3.1",
        host,
        env: CALLER,
      }),
    starts: { "pnpm exec jscpd --version": EVERY_TOOL, "pnpm exec jscpd --config": EVERY_TOOL },
  },
  "G10's Biome": {
    files: { "biome.json": readFileSync(new URL("../biome.json", import.meta.url), "utf8") },
    table: [answers("--version", { stdout: "Version: 2.6.4\n" })],
    start: (root, host) => runG10Biome(gateContext(root, host)),
    starts: { "pnpm exec biome --version": EVERY_TOOL, "pnpm exec biome ci": EVERY_TOOL },
  },
  "G11's Trivy": {
    files: { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" },
    table: [answers("--version", { stdout: "Version: 0.76.1\n" })],
    start: (root, host) => runG11Trivy(gateContext(root, host)),
    starts: { "trivy --version": TRIVY, "trivy fs": TRIVY },
  },
  "G13's comment source": {
    files: {},
    table: [],
    start: (_root, host) =>
      runExternalCommentSource(
        {
          language: "python",
          command: ["comment-source", "--json"],
          canary: { path: "canary.py", content: "x = 1\n", comments: [] },
          files: [{ path: "lib/a.py", content: "x = 1\n" }],
        },
        { host, env: CALLER, declaredEnv: ["DECLARED_SETTING"] },
      ),
    starts: { "comment-source --json": REPOSITORY_COMMAND },
  },
  "the Node probe": {
    files: {},
    table: [answers("--version", { stdout: "v26.5.0\n" }), answers("-p", { stdout: "undefined\n" })],
    start: async (root, host) => {
      const globalHost = globalThis as unknown as { Deno?: unknown };
      const previous = globalHost.Deno;
      globalHost.Deno = { version: { deno: "2.9.8" } };
      try {
        return await probeNodeToolHost(root, CALLER, host);
      } finally {
        if (previous === undefined) delete globalHost.Deno;
        else globalHost.Deno = previous;
      }
    },
    starts: { "node --version": EVERY_TOOL, "node -p": EVERY_TOOL },
  },
};

describe("a gate starts each tool with the caller's variables that this tool needs", () => {
  test.each(Object.entries(GATES))("%s", async (_title, { files, table, start, starts }) => {
    const root = folderWith(files);
    const { host, calls } = responderHost(table, root);

    await start(root, host);

    const words = (call: Call, count: number) => [call.program, ...call.args].slice(0, count).join(" ");
    const started = Object.keys(starts).map((command) => {
      const call = calls.find((candidate) => words(candidate, command.split(" ").length) === command);
      return [command, call ? callerNamesOf(call) : "not started"];
    });
    expect(Object.fromEntries(started)).toEqual(starts);
    expect(calls).toHaveLength(Object.keys(starts).length);
  });
});

const PYTHON_SOURCE = {
  kind: "external" as const,
  command: ["comment-source", "--json"],
  canary: { path: "canary.py", content: "x = 1\n", comments: [] },
};

test("stage quality without a loaded configuration hands G13's comment source no declared name", async () => {
  const root = folderWith({
    "lib/a.py": "x = 1\n",
    ".superman/comment-baselines.json": JSON.stringify({ version: 1, exclude: [], directives: [], counts: {} }),
    ".superman/ci/bootstrap.json": readFileSync(new URL("../.superman/ci/bootstrap.json", import.meta.url), "utf8"),
    ".superman/ci/tool-assets.json": readFileSync(new URL("../.superman/ci/tool-assets.json", import.meta.url), "utf8"),
  });
  const sha = "1".repeat(40);
  const { host, calls } = responderHost(
    [
      [
        asked("ls-tree"),
        {
          stdout: [`100644 blob ${sha}\t.superman/comment-baselines.json`, `100644 blob ${sha}\tlib/a.py`, ""].join(
            "\0",
          ),
        },
      ],
      [asked("show"), { status: 128 }],
      [({ program }) => program === "git", { stdout: "" }],
      [
        ({ program }) => program === "comment-source",
        ({ args }) => ({
          stdout: JSON.stringify({ version: 1, files: args.slice(args.indexOf("--") + 1), comments: [] }),
        }),
      ],
    ],
    root,
  );

  const outcome = await evaluateFullStageQuality({
    root,
    stage: "ci",
    baseSha: sha,
    evaluatedSha: sha,
    branch: "ticket/demo-01",
    leg: "darwin-arm64",
    gate: "G13",
    commentsConfig: { enabled: true, sources: { json: { kind: "builtin" }, python: PYTHON_SOURCE } },
    host,
    env: CALLER,
    now: () => new Date(NOW),
  });

  expect(outcome.results, outcome.stderr).toMatchObject([{ gate: "G13", status: "pass" }]);
  const sourceCalls = calls.filter(({ program }) => program === "comment-source");
  expect(sourceCalls).not.toHaveLength(0);
  for (const call of sourceCalls) expect(callerNamesOf(call)).toEqual(EVERY_TOOL);
});

const NOT_PASSED_ON =
  /\n5 variable\(s\) of the caller were not passed on; declare a needed name in gates\.env of superman\.config\.json$/u;

describe("the reason of a failed gate tells how many variables were left out", () => {
  const failing: Record<string, [Row[], (ctx: DirectGateContext) => Promise<{ reason?: string }>]> = {
    "the type check": [[], runG2TypecheckAndTests],
    "a type check from a list of commands": [
      [],
      (ctx) =>
        runG2TypecheckAndTests({
          ...ctx,
          typecheckCommands: [
            ["type-checker", "--a"],
            ["type-checker", "--b"],
          ],
        }),
    ],
    "a missing type checker": [[answers("--strict", { throwNotFound: true })], runG2TypecheckAndTests],
    "the test command": [
      [answers("--strict", {}), answers("--version", { stdout: "deno 2.9.8\n" }), answers("check", {})],
      runG2TypecheckAndTests,
    ],
    "a missing test runner": [
      [
        answers("--strict", {}),
        answers("--version", { stdout: "deno 2.9.8\n" }),
        answers("check", {}),
        answers("test-runner", { throwNotFound: true }),
      ],
      runG2TypecheckAndTests,
    ],
    knip: [[answers("--version", { stdout: "6.43.0\n" })], runG3Knip],
  };

  test.each(Object.entries(failing))("%s", async (_title, [table, run]) => {
    const root = folderWith({ ...GATES["G3's knip"].files, "src/main.ts": "export const x = 1;\n" });
    const { reason } = await run(gateContext(root, responderHost(table, root).host));

    expect(reason).toMatch(NOT_PASSED_ON);
    for (const [name, value] of Object.entries(CALLER)) {
      expect(reason, name).not.toContain(name);
      expect(reason, name).not.toContain(value);
    }
  });

  test("a failing comment source", async () => {
    const outcome = await runExternalCommentSource(
      {
        language: "python",
        command: ["comment-source"],
        canary: { path: "canary.py", content: "x = 1\n", comments: [] },
        files: [],
      },
      { host: responderHost([]).host, env: CALLER, declaredEnv: ["DECLARED_SETTING"] },
    );

    expect(outcome).toMatchObject({ ok: false, reason: expect.stringMatching(NOT_PASSED_ON) });
  });

  test.each([
    [
      "the Deno check",
      [answers("--strict", {}), answers("--version", { stdout: "deno 2.9.8\n" })],
      runG2TypecheckAndTests,
    ],
    ["Archgate", [], runG1Archgate],
    ["Trivy", [], runG11Trivy],
  ] as const)("%s has no such line, because no declared name reaches it", async (_title, table, run) => {
    const root = folderWith({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "src/main.ts": "export const x = 1;\n" });
    const { status, reason } = await run(gateContext(root, responderHost(table, root).host));

    expect(status).toBe("fail");
    expect(reason).not.toContain("not passed on");
  });

  test("a failure behind which nothing was left out has no such line", async () => {
    const root = folderWith({ "src/main.ts": "export const x = 1;\n" });
    const ctx = { ...gateContext(root, responderHost([]).host), env: { PATH: "/caller/bin", DECLARED_SETTING: "x" } };

    expect((await runG2TypecheckAndTests(ctx)).reason).toBe("G2: typecheck failed");
  });
});
