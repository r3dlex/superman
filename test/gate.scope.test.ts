import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";

import { run } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";

// A child that inherits the test-runner environment can hang; fail the
// test in five seconds so the mutation is a test failure, not a Timeout.
vi.setConfig({ testTimeout: 5_000 });

// The approved base's `run` is synchronous and has no `host` option. The
// cast keeps the base replay's compiler evidence to the missing product
// modules, not an arity/option error in the replayed test file (G9).
type RunWithHost = (
  args: string[],
  options: { cwd: string; host?: ExecHost },
) => Promise<{ code: 0 | 1 | 2; stdout: string; stderr: string }>;
const runWithHost = run as unknown as RunWithHost;

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/**
 * The Vitest host is real Node, so the test supplies the same `Deno.Command`
 * shape the product resolves under Deno. The seam itself is unchanged: every
 * call is an argv array with an explicit cwd and child environment.
 */
function resolveExecutable(program: string, path: string): string | undefined {
  if (program.includes("/")) return existsSync(program) ? program : undefined;
  for (const directory of path.split(":")) {
    if (directory && existsSync(join(directory, program))) return join(directory, program);
  }
  return undefined;
}

function nodeHost(): ExecHost {
  type Options = {
    args: string[];
    cwd?: string;
    env?: Record<string, string>;
    clearEnv?: boolean;
    detached?: boolean;
  };
  class Command {
    constructor(
      private readonly program: string,
      private readonly options: Options,
    ) {}

    spawn() {
      if (!resolveExecutable(this.program, this.options.env?.PATH ?? process.env.PATH ?? "")) {
        throw Object.assign(new Error(`spawn ${this.program} ENOENT`), { name: "NotFound" });
      }
      const child = spawn(this.program, this.options.args, {
        cwd: this.options.cwd,
        env: this.options.clearEnv ? this.options.env : process.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: this.options.detached ?? false,
      });
      const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
        child.on("close", (code, signal) => resolve({ code: code ?? 0, signal }));
      });
      return {
        pid: child.pid ?? -1,
        stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        stderr: Readable.toWeb(child.stderr) as ReadableStream<Uint8Array>,
        status,
        kill(signal: string) {
          child.kill(signal as NodeJS.Signals);
        },
      };
    }
  }
  return {
    Command: Command as unknown as ExecHost["Command"],
    kill(pid: number, signal: string) {
      process.kill(pid, signal as NodeJS.Signals);
    },
    cwd: () => process.cwd(),
  };
}

function gate(cwd: string) {
  return runWithHost(["gate", "pre-commit"], { cwd, host: nodeHost() });
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

type ToolCall = { argv: string[]; cwd: string; env: Record<string, string>; staged: string[] };

function fixture(options: { branch?: string; gates?: Record<string, unknown> } = {}): {
  cwd: string;
  calls: string;
} {
  const directory = mkdtempSync(join(tmpdir(), "superman-gate-"));
  directories.push(directory);
  git(directory, "init", "-q", "-b", "main");
  git(directory, "config", "user.email", "fixture@example.test");
  git(directory, "config", "user.name", "fixture");
  git(directory, "config", "commit.gpgsign", "false");
  mkdirSync(join(directory, "src"), { recursive: true });
  mkdirSync(join(directory, "tools"), { recursive: true });
  const calls = join(directory, "calls.jsonl");
  mkdirSync(join(directory, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(directory, "node_modules", ".bin", "archgate"), "#!/usr/bin/env node\nprocess.exit(0);\n", {
    mode: 0o755,
  });
  writeFileSync(
    join(directory, "tools", "fake.mjs"),
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const staged = execFileSync("git", ["diff", "--cached", "--name-only", "-z"], { encoding: "utf8" })
  .split("\\0").filter(Boolean);
const call = { argv: process.argv.slice(2), cwd: process.cwd(), env: process.env, staged };
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(call) + "\\n");
process.exit(0);
`,
  );
  writeFileSync(
    join(directory, "package.json"),
    '{\n  "name": "fixture",\n  "description": "before",\n  "packageManager": "pnpm@12.16.1"\n}\n',
  );
  writeFileSync(join(directory, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(directory, "src", "deleted.ts"), "export const deleted = 1;\n");
  const gates = options.gates ?? {
    typecheck: ["node", "tools/fake.mjs", "typecheck"],
    lint: ["node", "tools/fake.mjs", "lint"],
    lintStaged: ["node", "tools/fake.mjs", "lint", "--staged", "--no-errors-on-unmatched"],
    test: ["node", "tools/fake.mjs", "test"],
    testRelated: ["node", "tools/fake.mjs", "testRelated"],
    knip: { enabled: false },
    jscpd: { enabled: false },
    archgate: { strict: false },
  };
  writeFileSync(
    join(directory, "superman.config.json"),
    `${JSON.stringify(
      {
        $schema: "file:///release/schema/config.v1.json",
        version: 1,
        forge: {
          kind: "github",
          repo: "r3dlex/superman",
          baseBranch: "main",
          requiredChecks: [
            { workflow: ".github/workflows/superman.yml", job: "gates (macos-15)", app: "github-actions" },
          ],
        },
        identity: { approvers: ["br4vesirrobin"], agent: { mode: "machine-user", login: "r3dlex-bot" } },
        paths: {
          whyAdrs: "docs/adr",
          glossary: "GLOSSARY.md",
          rules: ".archgate/adrs",
          tests: ["test/**/*.test.ts"],
          testSupport: ["test/**"],
          protected: [".archgate/**", "superman.*.json", "lefthook.yml", ".superman/hooks/**"],
          protectedFields: [{ file: "package.json", pointers: ["/packageManager"] }],
        },
        branches: { spec: "spec/{slug}", ticket: "ticket/{slug}-{nn}" },
        gates,
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(directory, "lefthook.yml"), "min_version: 2.2.2\n");
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "init");
  if (options.branch) git(directory, "checkout", "-qb", options.branch);
  return { cwd: directory, calls };
}

function calls(path: string): ToolCall[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ToolCall);
}

function stage(cwd: string, path: string): void {
  git(cwd, "add", "--", path);
}

test("partial staging checks the staged path and leaves index, worktree and stash unchanged", async () => {
  const { cwd, calls: callsPath } = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 3; // unstaged\n");
  const indexBefore = git(cwd, "diff", "--cached", "--binary");
  const worktreeBefore = readFileSync(join(cwd, "src", "a.ts"), "utf8");
  const stashBefore = git(cwd, "stash", "list");

  const result = await gate(cwd);

  expect(result.code, result.stderr).toBe(0);
  const recorded = calls(callsPath);
  const related = recorded.find((call) => call.argv[0] === "testRelated");
  expect(related?.argv).toContain("src/a.ts");
  expect(related?.staged).toEqual(["src/a.ts"]);
  expect(git(cwd, "diff", "--cached", "--binary")).toBe(indexBefore);
  expect(readFileSync(join(cwd, "src", "a.ts"), "utf8")).toBe(worktreeBefore);
  expect(git(cwd, "stash", "list")).toBe(stashBefore);
});

test("unstaged and untracked files are not in the gate's scope", async () => {
  const { cwd, calls: callsPath } = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  writeFileSync(join(cwd, "src", "unstaged.ts"), "export const unstaged = 1;\n");
  writeFileSync(join(cwd, "src", "untracked.ts"), "export const untracked = 1;\n");

  const result = await gate(cwd);

  expect(result.code, result.stderr).toBe(0);
  const recorded = calls(callsPath);
  const related = recorded.find((call) => call.argv[0] === "testRelated");
  expect(related?.argv).toContain("src/a.ts");
  expect(related?.argv).not.toContain("src/unstaged.ts");
  expect(related?.argv).not.toContain("src/untracked.ts");
  expect(recorded.every((call) => !call.staged.includes("src/untracked.ts"))).toBe(true);
});

test("a staged deletion is in scope without rewriting the index", async () => {
  const { cwd, calls: callsPath } = fixture({ branch: "ticket/demo-01" });
  git(cwd, "rm", "-q", "src/deleted.ts");
  const indexBefore = git(cwd, "diff", "--cached", "--binary");

  const result = await gate(cwd);

  expect(result.code, result.stderr).toBe(0);
  const recorded = calls(callsPath);
  expect(recorded.some((call) => call.staged.includes("src/deleted.ts"))).toBe(true);
  expect(git(cwd, "diff", "--cached", "--binary")).toBe(indexBefore);
});

test("hostile filenames stay separate argv entries and are not shell-expanded", async () => {
  const { cwd, calls: callsPath } = fixture({ branch: "ticket/demo-01" });
  const names = ["src/with space.ts", "src/line\nbreak.ts", "src/-leading.ts", "src/quote'\".ts"];
  for (const name of names) writeFileSync(join(cwd, name), "export const value = 1;\n");
  git(cwd, "add", "--", ...names);
  const indexBefore = git(cwd, "diff", "--cached", "--binary");

  const result = await gate(cwd);

  expect(result.code, result.stderr).toBe(0);
  const recorded = calls(callsPath);
  const related = recorded.find((call) => call.argv[0] === "testRelated");
  for (const name of names) expect(related?.argv).toContain(name);
  expect(git(cwd, "diff", "--cached", "--binary")).toBe(indexBefore);
  expect(readFileSync(join(cwd, "src", "with space.ts"), "utf8")).toBe("export const value = 1;\n");
});

test("a staged test file uses the explicit test command, not vitest related", async () => {
  const { cwd, calls: callsPath } = fixture({ branch: "ticket/demo-01" });
  mkdirSync(join(cwd, "test"), { recursive: true });
  writeFileSync(join(cwd, "test", "a.test.ts"), "export const test = 1;\n");
  stage(cwd, "test/a.test.ts");

  const result = await gate(cwd);

  expect(result.code, result.stderr).toBe(0);
  const recorded = calls(callsPath);
  expect(recorded.some((call) => call.argv[0] === "test" && call.argv.includes("test/a.test.ts"))).toBe(true);
  expect(recorded.some((call) => call.argv[0] === "testRelated")).toBe(false);
});

test("a staged source and a staged test run the union: related tests and the explicit test", async () => {
  const { cwd, calls: callsPath } = fixture({ branch: "ticket/demo-01" });
  mkdirSync(join(cwd, "test"), { recursive: true });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  writeFileSync(join(cwd, "test", "b.test.ts"), "export const test = 1;\n");
  stage(cwd, "src/a.ts");
  stage(cwd, "test/b.test.ts");

  const result = await gate(cwd);

  expect(result.code, result.stderr).toBe(0);
  const recorded = calls(callsPath);
  expect(recorded.find((call) => call.argv[0] === "test")?.argv).toEqual(["test", "test/b.test.ts"]);
  expect(recorded.find((call) => call.argv[0] === "testRelated")?.argv).toEqual(["testRelated", "src/a.ts"]);
});

test("G9 says what it checked: the working tree, and a failure is not reported green", async () => {
  const receiptG9 = (cwd: string) => {
    const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
    const name = readdirSync(directory)
      .filter((entry) => entry.startsWith("gate.pre-commit-"))
      .sort()
      .at(-1);
    const receipt = JSON.parse(readFileSync(join(directory, name ?? ""), "utf8")) as {
      results: { gate: string; status: string; reason?: string }[];
    };
    return receipt.results.find((result) => result.gate === "G9");
  };
  const green = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(green.cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(green.cwd, "src/a.ts");
  expect((await gate(green.cwd)).code).toBe(0);
  expect(receiptG9(green.cwd)).toEqual({
    gate: "G9",
    status: "pass",
    reason: "selected tests are green on the working tree, not an index-only sandbox",
    durationMs: expect.any(Number),
  });

  const red = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["node", "tools/fake.mjs", "typecheck"],
      lint: ["node", "tools/fake.mjs", "lint"],
      test: ["node", "-e", "process.exit(1)"],
      testRelated: ["node", "-e", "process.exit(1)"],
      knip: { enabled: false },
      jscpd: { enabled: false },
      archgate: { strict: false },
    },
  });
  writeFileSync(join(red.cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(red.cwd, "src/a.ts");
  expect((await gate(red.cwd)).code).toBe(1);
  expect(receiptG9(red.cwd)).toMatchObject({
    gate: "G9",
    status: "fail",
    reason: "selected tests failed on the working tree: exit 1",
  });
});

test("a pre-commit touching a protected path on a ticket branch fails one line naming it", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(cwd, "lefthook.yml"), "min_version: 2.2.2\npre-commit: {}\n");
  stage(cwd, "lefthook.yml");

  const result = await gate(cwd);

  expect(result.code).toBe(1);
  expect(result.stderr.split("\n").filter(Boolean)).toEqual([
    "gate pre-commit: protected path on ticket branch: lefthook.yml",
  ]);
});

test("a protected field change is rejected while unrelated package metadata stays editable", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as Record<string, unknown>;
  pkg.description = "after";
  writeFileSync(join(cwd, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  stage(cwd, "package.json");

  const editable = await gate(cwd);
  expect(editable.code, editable.stderr).toBe(0);

  pkg.packageManager = "pnpm@9.0.0";
  writeFileSync(join(cwd, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  stage(cwd, "package.json");
  const protectedField = await gate(cwd);
  expect(protectedField.code).toBe(1);
  expect(protectedField.stderr).toContain("gate pre-commit: protected field changed: package.json /packageManager");
});

test("a merge parent's protected-field change is judged even when the index matches HEAD", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  const path = join(cwd, "package.json");
  const pkg = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  pkg.packageManager = "pnpm@13.0.0";
  writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "ticket field");
  git(cwd, "checkout", "-q", "main");
  git(cwd, "checkout", "-q", "-b", "side");
  pkg.packageManager = "pnpm@9.0.0";
  writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "side field");
  git(cwd, "checkout", "-q", "ticket/demo-01");
  try {
    git(cwd, "merge", "side", "-m", "merge");
  } catch {
    // The same line changed on both sides: resolve it to HEAD's value below.
  }
  const head = JSON.parse(execFileSync("git", ["show", "HEAD:package.json"], { cwd, encoding: "utf8" }));
  writeFileSync(path, `${JSON.stringify(head, null, 2)}\n`);
  git(cwd, "add", "package.json");

  const result = await gate(cwd);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("gate pre-commit: protected field changed: package.json /packageManager");
});

test("a failed stage writes a partial-feedback receipt with the gate exit code", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(cwd, "lefthook.yml"), "min_version: 2.2.2\npre-commit: {}\n");
  stage(cwd, "lefthook.yml");

  const result = await gate(cwd);

  expect(result.code).toBe(1);
  const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
  const receipt = JSON.parse(
    readFileSync(
      join(
        directory,
        readdirSync(directory)
          .filter((name) => name.startsWith("gate.pre-commit-"))
          .sort()
          .at(-1) ?? "",
      ),
      "utf8",
    ),
  ) as Record<string, unknown>;
  expect(receipt).toMatchObject({ kind: "gate.pre-commit", feedback: "partial", exitCode: 1, verdict: "fail" });
  expect(receipt.results).toEqual(expect.arrayContaining([expect.objectContaining({ gate: "G4", status: "fail" })]));
});

test("a missing tool is a tool error: exit 2 and the receipt keeps the code", async () => {
  const { cwd } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["no-such-tool-for-superman"],
      lint: ["node", "tools/fake.mjs", "lint"],
      lintStaged: ["node", "tools/fake.mjs", "lint", "--staged", "--no-errors-on-unmatched"],
      test: ["node", "tools/fake.mjs", "test"],
      testRelated: ["node", "tools/fake.mjs", "testRelated"],
      knip: { enabled: false },
      jscpd: { enabled: false },
      archgate: { strict: false },
    },
  });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");

  const result = await gate(cwd);

  expect(result.code).toBe(2);
  expect(result.stderr).toContain("missing tool: no-such-tool-for-superman");
  const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
  const receipt = JSON.parse(
    readFileSync(
      join(
        directory,
        readdirSync(directory)
          .filter((name) => name.startsWith("gate.pre-commit-"))
          .sort()
          .at(-1) ?? "",
      ),
      "utf8",
    ),
  ) as Record<string, unknown>;
  expect(receipt).toMatchObject({ exitCode: 2, verdict: "fail" });
  expect(receipt.results).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        gate: "G2 typecheck",
        status: "fail",
        reason: "missing tool: no-such-tool-for-superman",
      }),
    ]),
  );
});

test("a staged Biome error fails with file:line and an unstaged file is not checked", async () => {
  const biome = join(process.cwd(), "node_modules", ".bin", "biome");
  const { cwd } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["node", "tools/fake.mjs", "typecheck"],
      lint: ["node", "tools/fake.mjs", "lint"],
      lintStaged: [biome, "check", "--staged", "--no-errors-on-unmatched"],
      test: ["node", "tools/fake.mjs", "test"],
      testRelated: ["node", "tools/fake.mjs", "testRelated"],
      knip: { enabled: false },
      jscpd: { enabled: false },
      archgate: { strict: false },
    },
  });
  writeFileSync(
    join(cwd, "biome.json"),
    `${JSON.stringify({ linter: { enabled: true, rules: { suspicious: { noExplicitAny: "error" } } } }, null, 2)}\n`,
  );
  writeFileSync(join(cwd, "src", "bad.ts"), "export const bad: any = 1;\n");
  writeFileSync(join(cwd, "src", "unstaged.ts"), "export const other: any = 2;\n");
  stage(cwd, "src/bad.ts");
  stage(cwd, "biome.json");

  const result = await gate(cwd);

  expect(result.code).toBe(1);
  expect(result.stderr).toContain("src/bad.ts:1:");
  expect(result.stderr).not.toContain("src/unstaged.ts");
});

test("gate processes are spawned without TSRS_FAST", async () => {
  const { cwd, calls: callsPath } = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  const previous = process.env.TSRS_FAST;
  process.env.TSRS_FAST = "1";
  try {
    const result = await gate(cwd);
    expect(result.code, result.stderr).toBe(0);
  } finally {
    if (previous === undefined) delete process.env.TSRS_FAST;
    else process.env.TSRS_FAST = previous;
  }
  const recorded = calls(callsPath);
  expect(recorded.length).toBeGreaterThan(0);
  for (const call of recorded) expect(call.env.TSRS_FAST).toBeUndefined();
});

test("no staged files is a passing stage with n/a checks, never a fake full bar", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  const result = await gate(cwd);
  expect(result.code, result.stderr).toBe(0);
  const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
  const name = readdirSync(directory)
    .filter((entry) => entry.startsWith("gate.pre-commit-"))
    .sort()
    .at(-1);
  const receipt = JSON.parse(readFileSync(join(directory, name ?? ""), "utf8")) as {
    results: { gate: string; status: string }[];
  };
  expect(receipt.results).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ gate: "G4", status: "pass" }),
      expect.objectContaining({ gate: "G10", status: "n/a" }),
      expect.objectContaining({ gate: "G2 tests", status: "n/a" }),
    ]),
  );
});

test("a protected path is allowed on a spec branch", async () => {
  const { cwd } = fixture({ branch: "spec/demo" });
  writeFileSync(join(cwd, "lefthook.yml"), "min_version: 2.2.2\npre-commit: {}\n");
  stage(cwd, "lefthook.yml");
  const result = await gate(cwd);
  expect(result.code, result.stderr).toBe(0);
});

test("a deleted protected field is a change", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  git(cwd, "rm", "-q", "package.json");
  const result = await gate(cwd);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("gate pre-commit: protected field changed: package.json /packageManager");
});

test("knip and jscpd run when enabled, and lintStaged falls back to lint", async () => {
  const { cwd, calls: callsPath } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["node", "tools/fake.mjs", "typecheck"],
      lint: ["node", "tools/fake.mjs", "lint"],
      test: ["node", "tools/fake.mjs", "test"],
      testRelated: ["node", "tools/fake.mjs", "testRelated"],
      knip: { enabled: true },
      jscpd: { enabled: true, minTokens: 50 },
      archgate: { strict: false },
    },
  });
  for (const tool of ["knip", "jscpd"]) {
    writeFileSync(join(cwd, "node_modules", ".bin", tool), "#!/usr/bin/env node\nprocess.exit(0);\n", { mode: 0o755 });
  }
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  const result = await gate(cwd);
  expect(result.code, result.stderr).toBe(0);
  const recorded = calls(callsPath);
  expect(
    recorded.some((call) => call.argv[0] === "lint" && call.argv.includes("--") && call.argv.includes("src/a.ts")),
  ).toBe(true);
});

test("an invalid config and a non-git directory are tool errors", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(cwd, "superman.config.json"), "{\n");
  const invalid = await gate(cwd);
  expect(invalid.code).toBe(2);
  expect(invalid.stderr).toContain("invalid JSON");

  const directory = mkdtempSync(join(tmpdir(), "superman-not-git-"));
  directories.push(directory);
  cpSync(new URL("./fixtures/config.valid.json", import.meta.url), join(directory, "superman.config.json"));
  const notGit = await gate(directory);
  expect(notGit.code).toBe(2);
  expect(notGit.stderr).toContain("not a Git repository");
});
