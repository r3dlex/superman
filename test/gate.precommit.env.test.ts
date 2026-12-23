import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

import type { ExecHost } from "../src/exec.ts";
import { preCommit } from "../src/gates/preCommit.ts";
import { type Call, responderHost } from "./support/execHost.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const HOOK_GIT_ENV = {
  GIT_DIR: "/host/.git/worktrees/demo",
  GIT_WORK_TREE: "/host/worktree",
  GIT_INDEX_FILE: "/host/.git/worktrees/demo/index",
  GIT_COMMON_DIR: "/host/.git",
  GIT_OBJECT_DIRECTORY: "/host/.git/objects",
  GIT_ALTERNATE_OBJECT_DIRECTORIES: "/host/.git/alt-objects",
  GIT_PREFIX: "sub/",
} as const;

function fastPreCommitFixture(): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-gate-env-"));
  directories.push(directory);
  mkdirSync(join(directory, ".git"), { recursive: true });
  mkdirSync(join(directory, "src"), { recursive: true });
  mkdirSync(join(directory, "test"), { recursive: true });
  writeFileSync(join(directory, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(directory, "test", "a.test.ts"), "export const t = 1;\n");
  const config = {
    $schema: "file:///release/schema/config.v1.json",
    version: 1,
    forge: {
      kind: "github",
      repo: "r3dlex/superman",
      baseBranch: "main",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates (macos-15)", app: "github-actions" }],
    },
    identity: { approvers: ["br4vesirrobin"], agent: { mode: "machine-user", login: "acme-bot" } },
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
    gates: {
      typecheck: ["node", "tools/fake.mjs", "typecheck"],
      lint: ["node", "tools/fake.mjs", "lint"],
      lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
      test: ["node", "tools/fake.mjs", "test"],
      testRelated: ["node", "tools/fake.mjs", "testRelated"],
      knip: { enabled: false },
      jscpd: { enabled: false },
      archgate: { strict: false },
    },
  };
  writeFileSync(join(directory, "superman.config.json"), `${JSON.stringify(config, null, 2)}\n`);
  return directory;
}

function preCommitHost(cwd: string, staged: string) {
  const gitCall = (match: (args: string[]) => boolean) => (call: Call) => call.program === "git" && match(call.args);
  return responderHost(
    [
      [gitCall((args) => args[1] === "--show-toplevel"), { stdout: `${cwd}\n` }],
      [gitCall((args) => args[0] === "diff" && args[1] === "--cached"), { stdout: staged }],
      [gitCall((args) => args[0] === "symbolic-ref"), { stdout: "main\n" }],
      [gitCall((args) => args[0] === "rev-parse" && args[1] === "HEAD"), { stdout: `${"a".repeat(40)}\n` }],
      [gitCall((args) => args[0] === "rev-parse" && args[1] === "--verify"), { status: 1 }],
      [gitCall((args) => args.includes("superman/receipts")), { stdout: ".git/superman/receipts\n" }],
      [gitCall((args) => args.includes("MERGE_HEAD")), { status: 1 }],
      [(call) => call.program === "archgate" || call.program === "node", {}],
    ],
    cwd,
  );
}

test("preCommit strips Git hook repo-override env vars when running test commands", async () => {
  const cwd = fastPreCommitFixture();
  const explicit = preCommitHost(cwd, "M\0src/a.ts\0A\0test/a.test.ts\0");
  const result = await preCommit(cwd, {
    host: explicit.host,
    env: { ...process.env, ARCHGATE_BIN: undefined, ...HOOK_GIT_ENV, CUSTOM_TEST_KEEP: "yes" },
  });
  expect(result.code, result.stderr).toBe(0);

  const gitInspection = explicit.calls.find((call) => call.program === "git" && call.args[0] === "diff");
  expect(gitInspection?.env?.GIT_DIR).toBe(HOOK_GIT_ENV.GIT_DIR);
  expect(gitInspection?.env?.GIT_INDEX_FILE).toBe(HOOK_GIT_ENV.GIT_INDEX_FILE);

  const testCalls = explicit.calls.filter(
    (call) => call.program === "node" && (call.args[1] === "test" || call.args[1] === "testRelated"),
  );
  expect(testCalls).toHaveLength(2);
  for (const call of testCalls) {
    expect(call.env?.CUSTOM_TEST_KEEP).toBe("yes");
    for (const key of Object.keys(HOOK_GIT_ENV)) {
      expect(call.env, `${call.args.join(" ")} must not inherit ${key}`).not.toHaveProperty(key);
    }
  }
});

test("preCommit strips inherited process.env GIT_* overrides when options.env is omitted", async () => {
  const cwd = fastPreCommitFixture();
  const previousGitDir = process.env.GIT_DIR;
  const previousKeep = process.env.CUSTOM_INHERITED_KEEP;
  const previousArchgateBin = process.env.ARCHGATE_BIN;
  process.env.GIT_DIR = HOOK_GIT_ENV.GIT_DIR;
  process.env.CUSTOM_INHERITED_KEEP = "yes";
  delete process.env.ARCHGATE_BIN;
  try {
    const inherited = preCommitHost(cwd, "M\0src/a.ts\0");
    const inheritedResult = await preCommit(cwd, { host: inherited.host });
    expect(inheritedResult.code, inheritedResult.stderr).toBe(0);
    const relatedCall = inherited.calls.find((call) => call.program === "node" && call.args[1] === "testRelated");
    expect(relatedCall).toBeDefined();
    expect(relatedCall?.env?.CUSTOM_INHERITED_KEEP).toBe("yes");
    expect(relatedCall?.env).not.toHaveProperty("GIT_DIR");
    expect(process.env.GIT_DIR).toBe(HOOK_GIT_ENV.GIT_DIR);
  } finally {
    if (previousGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previousGitDir;
    if (previousKeep === undefined) delete process.env.CUSTOM_INHERITED_KEEP;
    else process.env.CUSTOM_INHERITED_KEEP = previousKeep;
    if (previousArchgateBin === undefined) delete process.env.ARCHGATE_BIN;
    else process.env.ARCHGATE_BIN = previousArchgateBin;
  }
});

async function recordPreCommitTimeouts(cwd: string, timeoutMs?: number): Promise<Map<string, number | undefined>> {
  const base = preCommitHost(cwd, "M\0src/a.ts\0A\0test/a.test.ts\0");
  const recorded = new Map<string, number | undefined>();
  let lastKey: string | undefined;
  const wrappedHost: ExecHost = {
    ...base.host,
    Command: class {
      private readonly inner: InstanceType<ExecHost["Command"]>;
      private readonly key: string;
      constructor(program: string, options: { args: string[] }) {
        this.inner = new base.host.Command(program, options as never);
        this.key = program === "node" ? `${program}:${options.args[1] ?? ""}` : program;
      }
      spawn() {
        lastKey = this.key;
        return this.inner.spawn();
      }
    } as unknown as ExecHost["Command"],
  };
  const realSetTimeout = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...rest: unknown[]
  ) => {
    if (lastKey !== undefined) {
      recorded.set(lastKey, delay);
      lastKey = undefined;
    }
    return realSetTimeout(fn, delay, ...rest);
  }) as typeof globalThis.setTimeout);
  try {
    const result = await preCommit(cwd, {
      host: wrappedHost,
      env: { ...process.env, ARCHGATE_BIN: undefined },
      timeoutMs,
    });
    expect(result.code, result.stderr).toBe(0);
  } finally {
    spy.mockRestore();
  }
  return recorded;
}

test("preCommit uses 600s default timeout for test commands, 120s for other tools, and honors explicit timeoutMs", async () => {
  const cwd = fastPreCommitFixture();
  const defaults = await recordPreCommitTimeouts(cwd);
  expect(defaults.get("node:test")).toBe(600_000);
  expect(defaults.get("node:testRelated")).toBe(600_000);
  expect(defaults.get("node:typecheck")).toBe(120_000);
  expect(defaults.get("node:lint")).toBe(120_000);
  expect(defaults.get("archgate")).toBe(120_000);

  const explicit = await recordPreCommitTimeouts(cwd, 45_000);
  expect(explicit.get("node:test")).toBe(45_000);
  expect(explicit.get("node:testRelated")).toBe(45_000);
  expect(explicit.get("node:typecheck")).toBe(45_000);
  expect(explicit.get("node:lint")).toBe(45_000);
  expect(explicit.get("archgate")).toBe(45_000);
});
