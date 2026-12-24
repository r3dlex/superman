import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

/**
 * The carried ticket-02 real-process suite, now bound to the first real gate
 * command. The driver runs under actual Deno, so `src/exec.ts` resolves the
 * real `Deno.Command` host; the fixture tools are real child processes. The
 * assertions are the command's argv/cwd/child env, bounded output,
 * timeout/signal/descendant cleanup and two concurrent fixtures.
 */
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

function runDriver(source: string): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-gate-process-driver-"));
  directories.push(directory);
  const path = join(directory, "driver.ts");
  writeFileSync(path, source);
  let stdout: string;
  try {
    stdout = execFileSync(
      deno(),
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
        timeout: 120_000,
        // Capture both streams: `execFileSync` otherwise forwards the child's
        // stderr to the parent, which would turn the base's expected missing
        // module into unclassifiable stderr instead of a completed assertion.
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (error) {
    // On the approved base the driver's `src/gates/preCommit.ts` import is
    // missing. That is the expected missing-behavior red, so it must surface
    // as a completed assertion, not an unhandled child-process error. The
    // boolean form keeps the child's stderr out of the report.
    const failure = error as { stderr?: Buffer | string };
    expect(String(failure.stderr ?? "").includes("Module not found")).toBe(false);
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
