import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { APP_PRIVATE_KEY, VALID_CONFIG } from "./support/forgeFixture.ts";
import { createDelayedExecutable, git, initRepo, readRecordedPidDead } from "./support/git.ts";
import {
  ciProfile,
  pathWithHangingGit,
  type StopPlan,
  type StoppedRun,
  SUPERMAN,
  stopFixture,
  stopRun,
  type ToolManner,
} from "./support/stopRun.ts";

vi.setConfig({ testTimeout: 1_320_000, hookTimeout: 1_320_000 });

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function deno(): string {
  return process.env.SUPERMAN_DENO_BIN ?? "deno";
}

function fixtureTools(): string {
  return `
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preCommit } from ${JSON.stringify(new URL("../src/gates/preCommit.ts", import.meta.url).href)};

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

function fixture(toolSource, declaredEnv = undefined) {
  const directory = mkdtempSync(join(tmpdir(), "superman-gate-process-"));
  git(directory, "init", "-q", "-b", "main");
  git(directory, "config", "user.email", "fixture@example.test");
  git(directory, "config", "user.name", "fixture");
  git(directory, "config", "commit.gpgsign", "false");
  mkdirSync(join(directory, "src"), { recursive: true });
  mkdirSync(join(directory, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(directory, "node_modules", ".bin", "archgate"), "#!/usr/bin/env node\\nprocess.exit(0);\\n", { mode: 0o755 });
  writeFileSync(join(directory, "tool.mjs"), toolSource);
  writeFileSync(join(directory, "src", "a.ts"), "export const a = 1;\\n");
  writeFileSync(join(directory, "package.json"), '{"name":"fixture","packageManager":"pnpm@12.16.1"}\\n');
  writeFileSync(join(directory, "superman.config.json"), JSON.stringify({
    $schema: "file:///release/schema/config.v1.json",
    version: 1,
    forge: { kind: "github", repo: "r3dlex/superman", baseBranch: "main", requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates (macos-15)", app: "github-actions" }] },
    identity: { approvers: ["br4vesirrobin"], agent: { mode: "machine-user", login: "acme-bot" } },
    paths: {
      whyAdrs: "docs/adr", glossary: "GLOSSARY.md", rules: ".archgate/adrs",
      tests: ["test/**/*.test.ts"], testSupport: ["test/**"],
      protected: ["superman.*.json"], protectedFields: [],
    },
    branches: { spec: "spec/{slug}", ticket: "ticket/{slug}-{nn}" },
    gates: {
      typecheck: ["node", "tool.mjs", "typecheck"],
      lint: ["node", "tool.mjs", "lint"],
      lintStaged: ["node", "tool.mjs", "lint", "--staged", "--no-errors-on-unmatched"],
      test: ["node", "tool.mjs", "test"],
      testRelated: ["node", "tool.mjs", "testRelated"],
      knip: { enabled: false }, jscpd: { enabled: false }, archgate: { strict: false },
      ...(declaredEnv ? { env: declaredEnv } : {}),
    },
  }, null, 2) + "\\n");
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "init");
  git(directory, "checkout", "-qb", "ticket/demo-01");
  writeFileSync(join(directory, "src", "a.ts"), "export const a = 2;\\n");
  git(directory, "add", "--", "src/a.ts");
  return directory;
}

const record = (output) => \`#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(\${JSON.stringify(output)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env }) + "\\\\n");
process.exit(0);
\`;

const overflow = \`#!/usr/bin/env node
process.stdout.write("x".repeat(100000));
process.exit(0);
\`;

const readCalls = (path) => existsSync(path) ? readFileSync(path, "utf8").split("\\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
`;
}

function driver(): string {
  return `${fixtureTools()}
const slow = \`#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').writeFileSync(process.env.MARKER, 'alive'), 500)"], { stdio: "ignore" });
setInterval(() => {}, 1000);
\`;

const output = join(tmpdir(), "superman-process-" + process.pid);
mkdirSync(output, { recursive: true });
const recorded = join(output, "recorded.jsonl");
const recordedB = join(output, "recorded-b.jsonl");
const a = fixture(record(recorded));
const b = fixture(record(recordedB));
const cleanEnv = { ...process.env, ARCHGATE_BIN: undefined };
const normal = await preCommit(a, { timeoutMs: 5000, env: cleanEnv });
const overflowResult = await preCommit(fixture(overflow), { maxBytes: 1024, timeoutMs: 5000, env: cleanEnv });
const marker = join(output, "marker");
const slowEnv = { ...cleanEnv, MARKER: marker };
const slowResult = await preCommit(fixture(slow, ["MARKER"]), { timeoutMs: 200, env: slowEnv });
await new Promise((resolve) => setTimeout(resolve, 900));
const concurrent = await Promise.all([
  preCommit(a, { timeoutMs: 5000, env: cleanEnv }),
  preCommit(b, { timeoutMs: 5000, env: cleanEnv }),
]);
console.log(JSON.stringify({
  normal: { code: normal.code, stderr: normal.stderr },
  calls: readCalls(recorded),
  overflow: { code: overflowResult.code, stderr: overflowResult.stderr },
  slow: { code: slowResult.code, stderr: slowResult.stderr, marker: existsSync(marker) },
  concurrent: { codes: concurrent.map((entry) => entry.code), a: readCalls(recorded).map((call) => call.cwd), b: readCalls(recordedB).map((call) => call.cwd) },
}));
`;
}

const DENO_DRIVER_TIMEOUT_MS = 300_000;

function runDriver(source: string, options: { denoBin?: string; timeoutMs?: number } = {}): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-gate-process-driver-"));
  directories.push(directory);
  const path = join(directory, "driver.ts");
  writeFileSync(path, source);
  let stdout: string;
  try {
    stdout = execFileSync(
      options.denoBin ?? deno(),
      [
        "run",
        "--no-prompt",
        "--no-config",
        "--no-lock",
        "--no-npm",
        "--no-remote",
        "--allow-read",
        "--allow-write",
        "--allow-env",
        "--allow-run",
        path,
      ],
      {
        cwd: directory,
        encoding: "utf8",
        timeout: options.timeoutMs ?? DENO_DRIVER_TIMEOUT_MS,
        killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (error) {
    const failure = error as { code?: string; signal?: string | null; message?: string; stderr?: Buffer | string };
    expect(String(failure.stderr ?? "").includes("Module not found")).toBe(false);
    if (failure.code === "ETIMEDOUT" || failure.signal) {
      throw new Error(`tool error: deno driver timed out (${failure.message ?? String(failure.signal)})`);
    }
    throw error;
  }
  return stdout.trim().split("\n").at(-1) ?? "{}";
}

test("the real Deno gate command keeps argv, env, bounds, cleanup and worker isolation", async () => {
  const result = JSON.parse(runDriver(driver())) as {
    normal: { code: number; stderr: string };
    calls: { argv: string[]; cwd: string; env: Record<string, string> }[];
    overflow: { code: number; stderr: string };
    slow: { code: number; stderr: string; marker: boolean };
    concurrent: { codes: number[]; a: string[]; b: string[] };
  };
  expect(result.normal.code, result.normal.stderr).toBe(0);
  const typecheck = result.calls.find((call) => call.argv.includes("typecheck"));
  expect(typecheck).toBeDefined();
  expect(typecheck?.cwd).toBe(result.calls[0]?.cwd);
  expect(typecheck?.env.TSRS_FAST).toBeUndefined();
  expect(typecheck?.env.PATH).toContain("node_modules/.bin");
  expect(result.overflow.code).toBe(2);
  expect(result.overflow.stderr).toContain("ENOBUFS");
  expect(result.slow.code).toBe(2);
  expect(result.slow.marker).toBe(false);
  expect(result.concurrent.codes).toEqual([0, 0]);
  expect(new Set(result.concurrent.a).size).toBe(1);
  expect(new Set(result.concurrent.b).size).toBe(1);
  expect(result.concurrent.a[0]).not.toBe(result.concurrent.b[0]);
});

type PreCommitStop = Pick<StopPlan, "signals"> & { manner?: ToolManner; launcher?: readonly string[] };

async function stopPreCommit(options: PreCommitStop): Promise<StoppedRun & { cwd: string }> {
  const { cwd, pidFile } = stopFixture(options.manner ?? "ends with 0", options.launcher);
  directories.push(cwd);
  const run = await stopRun({
    argv: [...SUPERMAN, "gate", "pre-commit"],
    cwd,
    pidFile,
    processes: 2,
    signals: options.signals,
  });
  return { ...run, cwd };
}

const NOTHING_LEFT = { started: 2, survivors: 0, signal: null };

test.each([
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)(
  "%s to superman alone ends the gate's tool and the tool's child, and superman exits with %i",
  async (signal, code) => {
    const run = await stopPreCommit({ signals: [[0, signal]] });
    expect(run).toMatchObject({ ...NOTHING_LEFT, code });
    expect(run.stderr.trimEnd().split("\n").at(-1)).toBe(`superman: stopped by ${signal}`);
  },
);

test("SIGINT first and SIGTERM second still end superman with 130", async () => {
  const run = await stopPreCommit({
    signals: [
      [0, "SIGINT"],
      [50, "SIGTERM"],
    ],
    manner: "puts a file back",
  });
  expect(run).toMatchObject({ ...NOTHING_LEFT, code: 130 });
});

test("a tool that puts a file back on SIGTERM has done so when superman exits", async () => {
  const run = await stopPreCommit({ signals: [[0, "SIGINT"]], manner: "puts a file back" });
  expect(run).toMatchObject({ ...NOTHING_LEFT, code: 130 });
  expect(readFileSync(join(run.cwd, "changed-by-tool.txt"), "utf8")).toBe("as before\n");
});

test.each([
  ["started directly", []],
  ["started by pnpm exec", ["pnpm", "exec"]],
])("a tool that ignores SIGTERM, %s, is gone after three seconds", async (_, launcher) => {
  const run = await stopPreCommit({ signals: [[0, "SIGINT"]], manner: "ignores SIGTERM", launcher });
  expect(run).toMatchObject({ ...NOTHING_LEFT, code: 130 });
  expect(run.tookMs).toBeGreaterThanOrEqual(2_900);
  expect(run.tookMs).toBeLessThan(15_000);
});

test("a tool that ignores SIGTERM is gone at once after a second signal", async () => {
  const run = await stopPreCommit({
    signals: [
      [0, "SIGINT"],
      [200, "SIGINT"],
    ],
    manner: "ignores SIGTERM",
  });
  expect(run).toMatchObject({ ...NOTHING_LEFT, code: 130 });
  expect(run.tookMs).toBeLessThan(2_900);
});

test("superman exits although a process in a session of its own holds the tool's output", async () => {
  const run = await stopPreCommit({ signals: [[0, "SIGINT"]], manner: "leaves a process that holds its output" });
  expect(run).toMatchObject({ started: 2, survivors: 1, code: 130, signal: null });
  expect(run.tookMs).toBeGreaterThanOrEqual(3_900);
  expect(run.tookMs).toBeLessThan(15_000);
});

test("SIGINT to a shell whose last line hands the step to superman with exec ends the tool the same way", async () => {
  const { cwd, pidFile } = stopFixture("ends with 0");
  directories.push(cwd);
  const script = join(cwd, "node_modules", "step.sh");
  const words = [...SUPERMAN, "gate", "pre-commit"].map((word) => `'${word}'`);
  writeFileSync(script, `set -o pipefail\nexec env -i PATH="$PATH" HOME="$HOME" ${words.join(" ")}\n`);
  const run = await stopRun({
    argv: ["bash", "-e", script],
    cwd,
    pidFile,
    processes: 2,
    signals: [[0, "SIGINT"]],
  });
  expect(run).toMatchObject({ ...NOTHING_LEFT, code: 130 });
});

function outsideDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-stop-outside-"));
  directories.push(directory);
  return directory;
}

test("G4 stopped while Git reads the changed protected file writes a failed receipt and does not say that it passed", async () => {
  const { cwd } = stopFixture("ends with 0");
  directories.push(cwd);
  const outside = outsideDirectory();
  const pidFile = join(outside, "git.pids");
  writeFileSync(join(cwd, "package.json"), '{"name":"fixture","packageManager":"pnpm@11.0.0"}\n');
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "change a protected field");
  const run = await stopRun({
    argv: [...SUPERMAN, "gate", "pre-pr", "--gate", "G4", "--base", "main", "--receipt", ".superman-ci/g4.json"],
    cwd,
    env: { PATH: pathWithHangingGit(outside, ":package.json ", pidFile) },
    pidFile,
    processes: 1,
    signals: [[0, "SIGINT"]],
  });
  expect(run).toMatchObject({ survivors: 0, code: 130, signal: null, stdout: "" });
  const receipt = JSON.parse(readFileSync(join(cwd, ".superman-ci", "g4.json"), "utf8"));
  expect(receipt).toMatchObject({ verdict: "fail", exitCode: 1, satisfiesFullBar: false });
  expect(receipt.results).toMatchObject([{ gate: "G4", status: "fail", reason: expect.stringContaining("SIGINT") }]);
});

test.each([
  ["without --force", []],
  ["with --force", ["--force"]],
])(
  "init %s, stopped while Git answers which hook manager is set, leaves the repository as it was",
  async (_, force) => {
    const cwd = initRepo("superman-stop-init-");
    directories.push(cwd);
    const outside = outsideDirectory();
    const pidFile = join(outside, "git.pids");
    git(cwd, "commit", "-q", "--allow-empty", "-m", "init");
    git(cwd, "config", "--local", "core.hooksPath", "other-hooks");
    const configBefore = readFileSync(join(cwd, ".git", "config"), "utf8");
    const profile = join(outside, "profile.json");
    writeFileSync(profile, ciProfile());
    const run = await stopRun({
      argv: [
        ...SUPERMAN,
        ...["init", "--ci-profile", profile, "--approver", "octo-approver", "--app-slug", "acme-agent", ...force],
      ],
      cwd,
      env: {
        PATH: pathWithHangingGit(outside, " config --local --get core.hooksPath ", pidFile),
        SUPERMAN_APP_ID: "123456",
      },
      pidFile,
      processes: 1,
      signals: [[0, "SIGINT"]],
    });
    expect(run).toMatchObject({ started: 1, survivors: 0, code: 130, signal: null, stdout: "" });
    expect(git(cwd, "status", "--porcelain", "--ignored")).toBe("");
    expect(readFileSync(join(cwd, ".git", "config"), "utf8")).toBe(configBefore);
  },
);

test("next stopped while it waits for a GitHub that never answers ends after about a second", async () => {
  const cwd = initRepo("superman-stop-next-");
  directories.push(cwd);
  const key = join(outsideDirectory(), "app.pem");
  writeFileSync(key, APP_PRIVATE_KEY, { mode: 0o600 });
  writeFileSync(join(cwd, "superman.config.json"), VALID_CONFIG);
  mkdirSync(join(cwd, ".scratch", "demo", "issues"), { recursive: true });
  writeFileSync(
    join(cwd, ".scratch", "demo", "issues", "01-stop.md"),
    "# 01: Stop\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n",
  );
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  git(cwd, "update-ref", "refs/remotes/origin/main", "HEAD");
  const connections: Socket[] = [];
  let isAsked = false;
  const silent = createServer((connection) => {
    connections.push(connection);
    connection.on("error", () => {});
    connection.on("data", (bytes) => {
      isAsked ||= String(bytes).includes("api.github.com");
    });
  });
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const { port } = silent.address() as { port: number };
  const [deno, command, ...rest] = SUPERMAN;
  const run = await stopRun({
    argv: [deno as string, command as string, "--allow-net", "--allow-sys", ...rest, "next"],
    cwd,
    env: { HTTPS_PROXY: `http://127.0.0.1:${String(port)}`, SUPERMAN_APP_KEY_PATH: key },
    pidFile: join(cwd, "no-tool.pids"),
    processes: 0,
    isReady: () => isAsked,
    signals: [[0, "SIGINT"]],
  });
  for (const connection of connections) connection.destroy();
  silent.close();
  expect(isAsked).toBe(true);
  expect(run).toMatchObject({ code: 130, signal: null, stdout: "", stderr: "superman: stopped by SIGINT\n" });
  expect(run.tookMs).toBeGreaterThanOrEqual(900);
  expect(run.tookMs).toBeLessThan(10_000);
});

function strykerThatChangesFiles(pidFile: string): string {
  return `#!/usr/bin/env node
const { mkdirSync, writeFileSync, appendFileSync } = require("node:fs");
writeFileSync("src/a.ts", "// instrumented\\n");
writeFileSync("stryker-setup-0.js", "export {};\\n");
mkdirSync(".stryker-tmp/sandbox", { recursive: true });
process.on("SIGTERM", () => process.exit(0));
appendFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n");
setTimeout(() => process.exit(0), 30_000);
`;
}

test.each([
  ["pre-pr, which works on a copy", "pre-pr", []],
  ["ci, which works in the checkout", "ci", []],
  ["ci, which works in the checkout, with a second signal at once", "ci", [[0, "SIGINT"]]],
] as const)(
  "G6 in gate %s, stopped while Stryker has changed files, leaves them as they were",
  async (_, stage, further) => {
    const { cwd } = stopFixture("ends with 0");
    directories.push(cwd);
    const outside = outsideDirectory();
    const pidFile = join(outside, "stryker.pids");
    const temporary = join(outside, "tmp");
    mkdirSync(temporary);
    writeFileSync(join(cwd, "node_modules", ".bin", "pnpm"), strykerThatChangesFiles(pidFile), { mode: 0o755 });
    writeFileSync(join(cwd, "stryker.config.json"), JSON.stringify({ testRunner: "vitest", inPlace: true }));
    if (stage === "ci") git(cwd, "checkout", "-q", "main");
    mkdirSync(join(cwd, ".superman", "ci"), { recursive: true });
    copyFileSync(
      new URL("../.superman/ci/tool-assets.json", import.meta.url),
      join(cwd, ".superman", "ci", "tool-assets.json"),
    );
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "change");
    const head = git(cwd, "rev-parse", "HEAD");
    const run = await stopRun({
      argv: [...SUPERMAN, "gate", stage, "--gate", "G6", "--base", `${head}~1`, "--receipt", ".superman-ci/g6.json"],
      cwd,
      env: { TMPDIR: temporary, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", GITHUB_SHA: head },
      pidFile,
      processes: 1,
      signals: [[0, "SIGINT"], ...further],
    });
    expect(run, run.stderr).toMatchObject({ started: 1, survivors: 0, code: 130, signal: null, stdout: "" });
    expect(git(cwd, "status", "--porcelain")).toBe("?? .superman-ci/");
    expect(existsSync(join(cwd, ".stryker-tmp"))).toBe(false);
    expect(readdirSync(temporary)).toEqual([]);
    const receipt = JSON.parse(readFileSync(join(cwd, ".superman-ci", "g6.json"), "utf8"));
    expect(receipt.verdict).toBe("fail");
    expect(receipt.results).toMatchObject([{ gate: "G6", status: "fail" }]);
    expect(receipt.results[0].reason).toContain("SIGINT");
  },
);

function callerVariableDriver(): string {
  return `${fixtureTools()}
const recorded = join(mkdtempSync(join(tmpdir(), "superman-process-list-")), "recorded.jsonl");
const outcome = await preCommit(fixture(record(recorded)), {
  timeoutMs: 5000,
  env: { ...process.env, ARCHGATE_BIN: undefined, CALLER_SETTING: "made-up" },
});
console.log(JSON.stringify({
  code: outcome.code,
  stderr: outcome.stderr,
  seen: Object.fromEntries(readCalls(recorded).map((call) => [call.argv[0], call.env.CALLER_SETTING ?? "absent"])),
}));
`;
}

test("gate pre-commit starts the type check, the linter and the test command without a caller variable nobody declared", () => {
  const { stderr, ...outcome } = JSON.parse(runDriver(callerVariableDriver())) as { stderr: string };
  expect(outcome, stderr).toEqual({
    code: 0,
    seen: { typecheck: "absent", lint: "absent", testRelated: "absent" },
  });
});

test("deterministic delayed deno driver fails with a named tool error before suite timeout and leaves no survivor", () => {
  const dir = mkdtempSync(join(tmpdir(), "superman-gate-driver-delay-"));
  directories.push(dir);
  const pidFile = join(dir, "deno.pid");
  const delayedDeno = createDelayedExecutable(dir, "delayed-deno", pidFile);

  expect(DENO_DRIVER_TIMEOUT_MS).toBe(300_000);
  expect(() => runDriver("console.log('{}')", { denoBin: delayedDeno, timeoutMs: 1_500 })).toThrow(
    /tool error: deno driver timed out/u,
  );
  readRecordedPidDead(pidFile);
});
