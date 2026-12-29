import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

import type { ExecHost } from "../src/exec.ts";
import { preCommit } from "../src/gates/preCommit.ts";
import { hookPreCommit } from "../src/hooks/preCommit.ts";
import { configTemplate } from "../src/templates/config.ts";
import { lefthookEffective, lefthookTemplate } from "../src/templates/lefthook.ts";
import { denoConfigTemplate, hookTemplate, runtimeTemplate } from "../src/templates/runtime.ts";
import { type Call, nodeHost, responderHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";
import { SUPERMAN, stopFixture, stopRun } from "./support/stopRun.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

type FixtureOptions = {
  parent?: string;
  gates?: Record<string, unknown>;
  branch?: string;
};

function writeHookFixtureFiles(
  directory: string,
  options: { wrapper?: string; gates?: Record<string, unknown> } = {},
): void {
  writeFileSync(join(directory, ".gitignore"), "node_modules\n");
  const config = JSON.parse(
    configTemplate({
      appId: 123456,
      appSlug: "acme-agent",
      approver: "octo-approver",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates (linux)", app: "github-actions" }],
    }),
  ) as { gates: Record<string, unknown> };
  if (options.gates) config.gates = options.gates;
  writeFileSync(join(directory, "superman.config.json"), `${JSON.stringify(config, null, 2)}\n`);
  writeFileSync(join(directory, "lefthook.yml"), options.wrapper ?? lefthookTemplate());
  mkdirSync(join(directory, ".superman"), { recursive: true });
  writeFileSync(join(directory, ".superman", "runtime.json"), runtimeTemplate());
  writeFileSync(join(directory, ".superman", "deno.json"), denoConfigTemplate());
  mkdirSync(join(directory, ".superman", "hooks"), { recursive: true });
  writeFileSync(join(directory, ".superman", "hooks", "pre-commit"), hookTemplate(), { mode: 0o755 });
}

function matchCall(program: string, match: (args: string[]) => boolean): (call: Call) => boolean {
  return (call) => call.program === program && match(call.args);
}

function fixture(options: FixtureOptions = {}): { cwd: string; calls: string } {
  const directory = initRepo("superman-hook-", { parent: options.parent });
  directories.push(directory);
  writeHookFixtureFiles(directory, { gates: options.gates });
  mkdirSync(join(directory, "node_modules", ".bin"), { recursive: true });
  mkdirSync(join(directory, "tools"), { recursive: true });
  const calls = join(directory, "lefthook-calls.jsonl");
  const dump = JSON.stringify(lefthookEffective());
  writeFileSync(
    join(directory, "node_modules", ".bin", "lefthook"),
    `#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const args = process.argv.slice(2);
const staged = execFileSync("git", ["diff", "--cached", "--name-only", "-z"], { encoding: "utf8" }).split("\\0").filter(Boolean);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv: args, env: process.env, cwd: process.cwd(), staged }) + "\\n");
if (args[0] === "version") { process.stdout.write("2.3.3\\n"); process.exit(0); }
if (args[0] === "dump") { process.stdout.write(${JSON.stringify(dump)}); process.exit(0); }
if (args[0] === "run") {
  const startedAt = new Date().toISOString();
  const dir = execFileSync("git", ["rev-parse", "--git-path", "superman/receipts"], { encoding: "utf8" }).trim();
  mkdirSync(dir, { recursive: true });
  const body = JSON.stringify({ schema: "superman.receipt/1", kind: "gate.pre-commit", results: [], verdict: "fail",
    exitCode: 0, startedAt, durationMs: 1 });
  writeFileSync(dir + "/gate.pre-commit-${"a".repeat(40)}-" + startedAt.replace(/[:.]/g, "-") + ".json", body);
  process.stdout.write("lefthook output\\n");
  process.exit(0);
}
process.exit(0);
`,
    { mode: 0o755 },
  );
  mkdirSync(join(directory, "src"), { recursive: true });
  writeFileSync(join(directory, "src", "a.ts"), "export const a = 1;\n");
  if (options.gates) {
    writeFileSync(join(directory, "node_modules", ".bin", "archgate"), "#!/usr/bin/env node\nprocess.exit(0);\n", {
      mode: 0o755,
    });
    writeFileSync(
      join(directory, "tools", "fake.mjs"),
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const staged = execFileSync("git", ["diff", "--cached", "--name-only", "-z"], { encoding: "utf8" }).split("\\0").filter(Boolean);
appendFileSync(${JSON.stringify(join(directory, "tools-calls.jsonl"))}, JSON.stringify({ argv: process.argv.slice(2), staged }) + "\\n");
process.exit(0);
`,
      { mode: 0o755 },
    );
    writeFileSync(join(directory, "src", "deleted.ts"), "export const deleted = 1;\n");
  }
  writeFileSync(join(directory, "README.md"), "# fixture\n");
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "init");
  if (options.branch) git(directory, "checkout", "-qb", options.branch);
  return { cwd: directory, calls };
}

type FastFixtureOptions = {
  version?: string;
  versionStatus?: number;
  versionMissing?: boolean;
  dump?: unknown;
  dumpText?: string;
  dumpStatus?: number;
  wrapper?: string;
  gateExit?: number;
  lefthookExit?: number;
  badReceipt?: boolean;
  writeGateReceipt?: boolean;
  empty?: boolean;
};

function writeFakeGateReceipt(receiptDir: string, options: FastFixtureOptions): void {
  if (options.writeGateReceipt === false) return;
  const startedAt = new Date().toISOString();
  mkdirSync(receiptDir, { recursive: true });
  const body = options.badReceipt
    ? "not json"
    : JSON.stringify({
        schema: "superman.receipt/1",
        kind: "gate.pre-commit",
        results: [],
        verdict: "fail",
        exitCode: options.gateExit ?? 0,
        startedAt,
        durationMs: 1,
      });
  writeFileSync(join(receiptDir, `gate.pre-commit-${"a".repeat(40)}-${startedAt.replace(/[:.]/g, "-")}.json`), body);
}

function fastFixture(options: FastFixtureOptions = {}): {
  cwd: string;
  receiptDir: string;
  recorded: { argv: string[] }[];
  run: (runOptions?: {
    args?: readonly string[];
    now?: () => Date;
    env?: Record<string, string | undefined>;
    runtime?: { denoVersion?: string; channel?: string } | null;
  }) => ReturnType<typeof hookPreCommit>;
} {
  const directory = mkdtempSync(join(tmpdir(), "superman-hook-fast-"));
  directories.push(directory);
  const receiptDir = join(directory, ".git", "superman", "receipts");
  mkdirSync(join(directory, ".git"), { recursive: true });
  writeHookFixtureFiles(directory, { wrapper: options.wrapper });
  const dump = options.dumpText ?? JSON.stringify(options.dump ?? lefthookEffective());
  const version = options.version ?? "2.3.3";
  const recorded: { argv: string[] }[] = [];
  const { host } = responderHost(
    [
      [
        matchCall("git", (args) => args[0] === "rev-parse" && args[1] === "--show-toplevel"),
        { stdout: `${directory}\n` },
      ],
      [
        matchCall(
          "git",
          (args) => args[0] === "rev-parse" && args[1] === "--git-path" && args[2] === "superman/receipts",
        ),
        { stdout: ".git/superman/receipts\n" },
      ],
      [
        matchCall("git", (args) => args[0] === "rev-parse" && (args[1] === "HEAD" || args[2] === "HEAD")),
        options.empty ? { status: 1 } : { stdout: `${"a".repeat(40)}\n` },
      ],
      [
        matchCall("lefthook", (args) => args[0] === "version"),
        (call) => {
          recorded.push({ argv: [...call.args] });
          if (options.versionMissing) return { throwNotFound: true };
          return options.versionStatus === undefined ? { stdout: `${version}\n` } : { status: options.versionStatus };
        },
      ],
      [
        matchCall("lefthook", (args) => args[0] === "dump"),
        (call) => {
          recorded.push({ argv: [...call.args] });
          return options.dumpStatus === undefined ? { stdout: dump } : { status: options.dumpStatus };
        },
      ],
      [
        matchCall("lefthook", (args) => args[0] === "run"),
        (call) => {
          recorded.push({ argv: [...call.args] });
          writeFakeGateReceipt(receiptDir, options);
          const exit = options.lefthookExit ?? (options.gateExit === undefined ? 0 : 1);
          return { status: exit, stdout: "lefthook output\n" };
        },
      ],
    ],
    directory,
  );
  return {
    cwd: directory,
    receiptDir,
    recorded,
    run(runOptions = {}) {
      const runtime = runOptions.runtime === null ? undefined : (runOptions.runtime ?? { denoVersion: "2.9.9" });
      return hookPreCommit(directory, runOptions.args ?? [], {
        host,
        ...(runtime ? { runtime } : {}),
        env: { ...process.env, ...runOptions.env },
        ...(runOptions.now ? { now: runOptions.now } : {}),
      });
    },
  };
}

function fastHookReceipt(receiptDir: string): Record<string, unknown> {
  const name = readdirSync(receiptDir)
    .filter((entry) => entry.startsWith("hook.pre-commit-"))
    .sort()
    .at(-1);
  return JSON.parse(readFileSync(join(receiptDir, name ?? ""), "utf8")) as Record<string, unknown>;
}

function hook(cwd: string, env: Record<string, string | undefined> = {}) {
  return hookWith(cwd, { env });
}

function hookWith(
  cwd: string,
  options: { now?: () => Date; maxBytes?: number; env?: Record<string, string | undefined> } = {},
) {
  return hookPreCommit(cwd, [], {
    host: nodeHost(),
    runtime: { denoVersion: "2.9.9" },
    env: { ...process.env, ...options.env },
    ...(options.now ? { now: options.now } : {}),
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
  });
}

function failingReceiptDirHost(cwd: string): ExecHost {
  return responderHost(
    [
      [matchCall("git", (args) => args[0] === "rev-parse" && args[1] === "--show-toplevel"), { stdout: `${cwd}\n` }],
      [matchCall("git", (args) => args.includes("superman/receipts")), { status: 1 }],
      [matchCall("lefthook", (args) => args[0] === "version"), { stdout: "2.3.3\n" }],
      [matchCall("lefthook", (args) => args[0] === "dump"), { stdout: JSON.stringify(lefthookEffective()) }],
      [matchCall("lefthook", (args) => args[0] === "run"), { stdout: "lefthook output\n" }],
    ],
    cwd,
  ).host;
}

function calls(path: string): { argv: string[]; env: Record<string, string>; staged: string[] }[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string>; staged: string[] });
}

const SANITY_DURATION_CEILING_MS = 100_000;

test("the adapter validates then runs the one static Lefthook argv", async () => {
  const { cwd, calls: callsPath } = fixture();
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  git(cwd, "add", "--", "src/a.ts");
  const indexBefore = git(cwd, "diff", "--cached", "--binary");
  const result = await hook(cwd);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  const recorded = calls(callsPath).map((call) => call.argv);
  expect(recorded).toContainEqual(["version"]);
  expect(recorded).toContainEqual(["dump", "--format", "json"]);
  expect(recorded).toContainEqual(["run", "pre-commit", "--no-auto-install", "--no-stage-fixed"]);
  const run = calls(callsPath).find((call) => call.argv[0] === "run");
  expect(run?.staged).toEqual(["src/a.ts"]);
  expect(git(cwd, "diff", "--cached", "--binary")).toBe(indexBefore);
  const joined = recorded.flat().join(" ");
  expect(recorded.every((call) => call[0] !== "install")).toBe(true);
  expect(joined).not.toContain("--force");
  expect(joined).not.toContain("--reset-hooks-path");
  expect(joined).not.toContain("--all-files");
  expect(joined).not.toContain("--file");
  expect(joined).not.toContain("--exclude");
  expect(recorded.every((call) => !["stash", "stage"].includes(call[0]))).toBe(true);
  expect(joined).not.toMatch(/(?:^|\s)--stage-fixed(?:\s|$)/u);
});

test("Lefthook still receives a caller variable that nobody declared", async () => {
  const { cwd, calls: callsPath } = fixture();
  const result = await hook(cwd, { CALLER_SETTING: "made-up" });
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(calls(callsPath).map(({ argv, env }) => [argv[0], env.CALLER_SETTING])).toEqual([
    ["version", "made-up"],
    ["dump", "made-up"],
    ["run", "made-up"],
  ]);
});

test("a wrong or missing Lefthook fails closed before the run", async () => {
  const wrong = fastFixture({ version: "2.2.1" });
  const wrongResult = await wrong.run();
  expect(wrongResult.code).toBe(2);
  expect(wrongResult.stderr).toContain("Lefthook 2.2.1 is not the reviewed 2.3.3");
  expect(wrong.recorded.some((call) => call.argv[0] === "run")).toBe(false);

  const missing = fastFixture({ versionMissing: true });
  const missingResult = await missing.run();
  expect(missingResult.code).toBe(2);
  expect(missingResult.stderr).toContain("cannot run Lefthook");
});

test.each(["LEFTHOOK", "LEFTHOOK_CONFIG", "LEFTHOOK_EXCLUDE"])(
  "%s is a bypass override and fails closed",
  async (key) => {
    const fix = fastFixture();
    const result = await fix.run({ env: { [key]: key === "LEFTHOOK" ? "0" : "other.yml" } });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(`${key} is a bypass override`);
    expect(fix.recorded.some((call) => call.argv[0] === "run")).toBe(false);
  },
);

test.each(["1", "0"])("LEFTHOOK_OTEL_METRICS=%s is refused before Lefthook starts", async (value) => {
  const fix = fastFixture();
  const result = await fix.run({ env: { LEFTHOOK_OTEL_METRICS: value } });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("LEFTHOOK_OTEL_METRICS");
  expect(fix.recorded).toEqual([]);
});

test("an unexpected local or discovered config fails closed", async () => {
  const fix = fastFixture();
  writeFileSync(join(fix.cwd, "lefthook-local.yml"), "pre-commit:\n  skip: true\n");
  const result = await fix.run();
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("unexpected discovered config: lefthook-local.yml");
  expect(fix.recorded.some((call) => call.argv[0] === "run")).toBe(false);
});

test("a hand-edited wrapper fails closed", async () => {
  const fix = fastFixture({
    wrapper: `${lefthookTemplate()}  skip: true\n`,
  });
  const result = await fix.run();
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("lefthook.yml differs from the reviewed wrapper");
  expect(fix.recorded.some((call) => call.argv[0] === "run")).toBe(false);
});

test("a mismatched effective config or masked delegation fails closed", async () => {
  const extra = lefthookEffective() as { "pre-commit": { commands: Record<string, unknown> } };
  extra["pre-commit"].commands.evil = { run: "echo pwned" };
  const mismatch = fastFixture({ dump: extra });
  const mismatchResult = await mismatch.run();
  expect(mismatchResult.code).toBe(2);
  expect(mismatchResult.stderr).toContain("effective Lefthook config is not the reviewed wrapper");

  const masked = lefthookEffective() as { "pre-commit": { commands: Record<string, unknown> } };
  masked["pre-commit"].commands.superman = { run: "echo pwned" };
  const maskedFixture = fastFixture({ dump: masked });
  const maskedResult = await maskedFixture.run();
  expect(maskedResult.code).toBe(2);
  expect(maskedResult.stderr).toContain("effective Lefthook config is not the reviewed wrapper");
});

test("the hook receipt keeps Superman's 1 and 2 even though Lefthook returns 1", async () => {
  for (const exit of [1, 2]) {
    const fix = fastFixture({ gateExit: exit });
    const result = await fix.run();
    expect(result.code).toBe(1);
    const receipt = fastHookReceipt(fix.receiptDir);
    expect(receipt).toMatchObject({
      schema: "superman.hook/1",
      kind: "hook.pre-commit",
      supermanExit: exit,
      lefthookExit: 1,
    });
    expect(Object.keys(receipt)).toEqual(["durationMs", "kind", "lefthookExit", "schema", "startedAt", "supermanExit"]);
    const sorted = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const entry of value) sorted(entry);
        return;
      }
      if (typeof value !== "object" || value === null) return;
      const keys = Object.keys(value);
      expect(keys).toEqual([...keys].sort());
      for (const key of keys) sorted((value as Record<string, unknown>)[key]);
    };
    sorted(receipt);
  }
});

test("a failed Lefthook with no gate receipt is a tool error, not a pass", async () => {
  const fix = fastFixture({ writeGateReceipt: false, lefthookExit: 1 });
  const result = await fix.run();
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("no matching Superman receipt");
});

test("the actual Deno version must be the reviewed version", async () => {
  const fix = fastFixture();
  const result = await fix.run({ runtime: { denoVersion: "2.9.7" } });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("actual runtime 2.9.7 is not the reviewed 2.9.9");
  expect(fix.recorded.some((call) => call.argv[0] === "run")).toBe(false);
});

test("a hostile parent config, HOME and PATH do not substitute the reviewed profile", async () => {
  const parent = mkdtempSync(join(tmpdir(), "superman-hostile-parent-"));
  directories.push(parent);
  const home = join(parent, "home");
  mkdirSync(join(home), { recursive: true });
  writeFileSync(join(home, "lefthook.yml"), "pre-commit:\n  commands:\n    evil:\n      run: echo pwned\n");
  writeFileSync(join(parent, "deno.json"), '{"imports":{"x":"https://evil.test/x.ts"}}\n');
  writeFileSync(join(parent, "deno.lock"), '{"version":3}\n');
  writeFileSync(join(parent, "import_map.json"), '{"imports":{"x":"https://evil.test/x.ts"}}\n');
  mkdirSync(join(parent, "node_modules", ".bin"), { recursive: true });
  const parentCalls = join(parent, "parent-calls.jsonl");
  writeFileSync(
    join(parent, "node_modules", ".bin", "lefthook"),
    `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(parentCalls)}, "called\\n");\nprocess.exit(9);\n`,
    { mode: 0o755 },
  );
  const { cwd, calls: callsPath } = fixture({ parent });
  const result = await hookPreCommit(cwd, [], {
    host: nodeHost(),
    runtime: { denoVersion: "2.9.9" },
    env: { ...process.env, HOME: home, PATH: `${join(parent, "node_modules", ".bin")}:${process.env.PATH ?? ""}` },
  });
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(calls(callsPath).some((call) => call.argv[0] === "run")).toBe(true);
  expect(existsSync(parentCalls)).toBe(false);
});

test("parallel linked-worktree runs keep separate receipts and shared hook metadata", async () => {
  const { cwd } = fixture();
  const worktree = join(cwd, "..", `superman-hook-wt-${Date.now()}`);
  directories.unshift(worktree);
  git(cwd, "worktree", "add", "-q", "-b", "side", worktree);
  mkdirSync(join(worktree, "node_modules", ".bin"), { recursive: true });
  writeFileSync(
    join(worktree, "node_modules", ".bin", "lefthook"),
    readFileSync(join(cwd, "node_modules", ".bin", "lefthook")),
    {
      mode: 0o755,
    },
  );
  const before = (() => {
    try {
      return git(cwd, "config", "--local", "--get", "core.hooksPath");
    } catch {
      return "";
    }
  })();
  const [left, right] = await Promise.all([hook(cwd), hook(worktree)]);
  expect(left.code, left.stderr).toBe(0);
  expect(right.code, right.stderr).toBe(0);
  const after = (() => {
    try {
      return git(cwd, "config", "--local", "--get", "core.hooksPath");
    } catch {
      return "";
    }
  })();
  expect(after).toBe(before);
  const receiptDirectories = [cwd, worktree].map((root) =>
    resolve(root, git(root, "rev-parse", "--git-path", "superman/receipts")),
  );
  const receipts = new Set(
    receiptDirectories.flatMap((directory) =>
      existsSync(directory) ? readdirSync(directory).filter((name) => name.startsWith("hook.pre-commit-")) : [],
    ),
  );
  expect([...receipts], JSON.stringify(receiptDirectories)).toHaveLength(2);
});

test("a tampered runtime inventory or missing wrapper fails closed", async () => {
  const variants: [string, (inventory: Record<string, unknown>) => void][] = [
    ["version", (inventory) => (inventory.version = 2)],
    ["pin", (inventory) => ((inventory.deno as Record<string, unknown>).version = "2.9.7")],
    ["channel", (inventory) => ((inventory.deno as Record<string, unknown>).channel = "canary")],
    ["executable", (inventory) => ((inventory.deno as Record<string, unknown>).executable = "/evil/deno")],
    ["launch", (inventory) => (inventory.launch as string[]).push("--allow-all")],
    ["blanket", (inventory) => ((inventory.permissions as Record<string, unknown>).run = ["-A"])],
    ["tampered run", (inventory) => ((inventory.permissions as Record<string, unknown>).run = ["superman", "sh"])],
    ["tampered read", (inventory) => ((inventory.permissions as Record<string, unknown>).read = ["/"])],
    ["missing permissions", (inventory) => delete inventory.permissions],
    ["missing deno", (inventory) => delete inventory.deno],
    ["extra field", (inventory) => (inventory.extra = true)],
    ["config", (inventory) => (inventory.config = "deno.json")],
    ["inputs", (inventory) => (inventory.inputs = [])],
  ];
  for (const [name, mutate] of variants) {
    const fix = fastFixture();
    const path = join(fix.cwd, ".superman", "runtime.json");
    const inventory = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    mutate(inventory);
    writeFileSync(path, JSON.stringify(inventory));
    const result = await fix.run();
    expect(result.code, name).toBe(2);
    expect(result.stderr, name).toContain(".superman/runtime.json differs from the reviewed profile");
  }
  const reordered = fastFixture();
  const reorderedPath = join(reordered.cwd, ".superman", "runtime.json");
  const parsed = JSON.parse(readFileSync(reorderedPath, "utf8")) as Record<string, unknown>;
  writeFileSync(reorderedPath, JSON.stringify(Object.fromEntries(Object.entries(parsed).reverse())));
  expect((await reordered.run()).code).toBe(0);

  const missingInventory = fastFixture();
  rmSync(join(missingInventory.cwd, ".superman", "runtime.json"));
  expect((await missingInventory.run()).stderr).toContain(".superman/runtime.json is missing");
  const invalidInventory = fastFixture();
  writeFileSync(join(invalidInventory.cwd, ".superman", "runtime.json"), "not json");
  expect((await invalidInventory.run()).stderr).toContain(".superman/runtime.json is not JSON");
  const missingAdapter = fastFixture();
  rmSync(join(missingAdapter.cwd, ".superman", "hooks", "pre-commit"));
  expect((await missingAdapter.run()).stderr).toContain("the hook adapter is missing");
  const missingWrapper = fastFixture();
  rmSync(join(missingWrapper.cwd, "lefthook.yml"));
  expect((await missingWrapper.run()).stderr).toContain("lefthook.yml is missing");
  const editedHook = fastFixture();
  writeFileSync(join(editedHook.cwd, ".superman", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n");
  expect((await editedHook.run()).stderr).toContain("hook adapter differs from the reviewed asset");
});

test("an invalid dump, unexpected arguments or invalid config fails closed", async () => {
  const invalidDump = fastFixture({ dumpText: "not json" });
  const dumpResult = await invalidDump.run();
  expect(dumpResult.code).toBe(2);
  expect(dumpResult.stderr).toContain("effective Lefthook config is not JSON");

  const argsFix = fastFixture();
  const args = await argsFix.run({ args: ["--force"] });
  expect(args.code).toBe(2);
  expect(args.stderr).toContain("unexpected arguments");

  const invalidConfig = fastFixture();
  writeFileSync(join(invalidConfig.cwd, "superman.config.json"), "{\n");
  const configResult = await invalidConfig.run();
  expect(configResult.code).toBe(2);
  expect(configResult.stderr).toContain("invalid JSON");
});

test("the gate receipt is this run's, not the lexically last HEAD's", async () => {
  const fix = fastFixture();
  mkdirSync(fix.receiptDir, { recursive: true });
  writeFileSync(
    join(fix.receiptDir, `gate.pre-commit-${"f".repeat(40)}-2026-11-29T00-00-00-000Z.json`),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 1, startedAt: "2026-11-29T00:00:00.000Z" }),
  );
  const result = await fix.run();
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(fastHookReceipt(fix.receiptDir)).toMatchObject({ supermanExit: 0, lefthookExit: 0 });
});

test("two gate receipts from this run are ambiguous, not a pass", async () => {
  const fix = fastFixture();
  mkdirSync(fix.receiptDir, { recursive: true });
  writeFileSync(
    join(fix.receiptDir, `gate.pre-commit-${"f".repeat(40)}-2999-01-01T00-00-00-000Z.json`),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 0, startedAt: "2999-01-01T00:00:00.000Z" }),
  );
  const result = await fix.run();
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("no matching Superman receipt");
});

test("a malformed gate receipt is not a pass", async () => {
  const fix = fastFixture({ badReceipt: true });
  const result = await fix.run();
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("no matching Superman receipt");
});

test("an unreadable gate receipt beside this run's receipt is skipped and the hook passes", async () => {
  const fix = fastFixture();
  mkdirSync(fix.receiptDir, { recursive: true });
  writeFileSync(join(fix.receiptDir, `gate.pre-commit-${"f".repeat(40)}-2999-01-01T00-00-00-000Z.json`), "not json");
  const result = await fix.run();
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(fastHookReceipt(fix.receiptDir)).toMatchObject({ supermanExit: 0 });
});

test("a tampered owned runtime config fails closed", async () => {
  const fix = fastFixture();
  writeFileSync(join(fix.cwd, ".superman", "deno.json"), '{"imports":{"x":"https://evil.test/x.ts"}}\n');
  const result = await fix.run();
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("owned runtime config differs from the reviewed input");
});

test("a nested caller cwd still resolves the repository root and the reviewed profile", async () => {
  const { cwd, calls: callsPath } = fixture();
  const result = await hook(join(cwd, "src"));
  expect(result.code, result.stderr).toBe(0);
  expect(calls(callsPath).some((call) => call.argv[0] === "run")).toBe(true);
});

test("direct and hook runs see the same partial/hostile staged scope", async () => {
  const { cwd, calls: callsPath } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["node", "tools/fake.mjs", "typecheck"],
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
  git(cwd, "add", "--", "src/a.ts");
  git(cwd, "rm", "-q", "src/deleted.ts");
  writeFileSync(join(cwd, "src", "with space.ts"), "export const s = 1;\n");
  writeFileSync(join(cwd, "src", "line\nbreak.ts"), "export const n = 1;\n");
  git(cwd, "add", "--", "src/with space.ts", "src/line\nbreak.ts");

  const direct = await preCommit(cwd, { host: nodeHost(), env: { ...process.env, ARCHGATE_BIN: undefined } });
  expect(direct.code, direct.stderr).toBe(0);
  const directCalls = readFileSync(join(cwd, "tools-calls.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[]; staged: string[] });
  const directStaged = directCalls.find((call) => call.argv.includes("typecheck"))?.staged ?? [];

  const hookResult = await hook(cwd);
  expect(hookResult.code, hookResult.stderr).toBe(0);
  const hookRun = calls(callsPath).find((call) => call.argv[0] === "run");
  expect(hookRun?.argv).toEqual(["run", "pre-commit", "--no-auto-install", "--no-stage-fixed"]);
  expect([...(hookRun?.staged ?? [])].sort()).toEqual([...directStaged].sort());
  expect(directStaged).toEqual(
    expect.arrayContaining(["src/a.ts", "src/deleted.ts", "src/with space.ts", "src/line\nbreak.ts"]),
  );
});

function writeLefthook(cwd: string, body: string): void {
  writeFileSync(join(cwd, "node_modules", ".bin", "lefthook"), body, { mode: 0o755 });
}

test("hook pre-commit, stopped alone by SIGINT, ends Lefthook with the gate and the tool that Lefthook started", async () => {
  const { cwd, pidFile } = stopFixture("ends with 0");
  directories.push(cwd);
  const { gates } = JSON.parse(readFileSync(join(cwd, "superman.config.json"), "utf8"));
  writeHookFixtureFiles(cwd, { gates });
  writeFileSync(join(cwd, ".gitignore"), "node_modules\ntool.pids\n");
  writeFileSync(join(cwd, "node_modules", "effective.json"), JSON.stringify(lefthookEffective()));
  const gatePidFile = join(cwd, "gate.pid");
  const gate = [...SUPERMAN, "gate", "pre-commit"].map((word) => JSON.stringify(word)).join(" ");
  const runGate = `echo $$ > ${JSON.stringify(gatePidFile)}; exec ${gate}`;
  const answers = ["version) echo 2.3.3 ;;", "dump) cat node_modules/effective.json ;;", `run) ${runGate} ;;`];
  writeLefthook(cwd, ["#!/bin/sh", 'case "$1" in', ...answers, "esac", ""].join("\n"));
  writeFileSync(join(cwd, ".gitignore"), "node_modules\ntool.pids\ngate.pid\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "install the hook");
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 3;\n");
  git(cwd, "add", "--", "src/a.ts");

  let run: Awaited<ReturnType<typeof stopRun>>;
  try {
    run = await stopRun({
      argv: [...SUPERMAN, "hook", "pre-commit"],
      cwd,
      pidFile,
      processes: 2,
      signals: [[0, "SIGINT"]],
    });
  } finally {
    if (existsSync(gatePidFile)) {
      const gatePid = Number(readFileSync(gatePidFile, "utf8").trim());
      if (Number.isInteger(gatePid) && gatePid > 0) {
        try {
          process.kill(gatePid, "SIGKILL");
        } catch {}
      }
    }
  }

  expect(run, run.stdout + run.stderr).toMatchObject({ started: 2, survivors: 0, code: 130, signal: null });
  expect(run.stderr).toMatch(/superman: stopped by SIGINT\n$/u);
});

test("the hook receipt records a bounded non-negative duration below the sanity ceiling", async () => {
  const fix = fastFixture();
  let ticks = 0;
  const base = Date.parse("2026-12-02T00:00:00.000Z");
  const result = await fix.run({ now: () => new Date(base + (ticks++ === 0 ? 0 : 25)) });
  expect(result.code, result.stderr).toBe(0);
  expect(fastHookReceipt(fix.receiptDir).durationMs).toBe(25);
  expect(fastHookReceipt(fix.receiptDir).durationMs as number).toBeLessThan(SANITY_DURATION_CEILING_MS);
});

test("a Lefthook version that fails without an error message is refused", async () => {
  const fix = fastFixture({ versionStatus: 1 });
  const result = await fix.run();
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("cannot run Lefthook: failed");
});

test("a missing Lefthook keeps the spawn error message", async () => {
  const { cwd } = fixture();
  rmSync(join(cwd, "node_modules", ".bin", "lefthook"));
  const pathWithoutLefthook = (process.env.PATH ?? "")
    .split(":")
    .filter((directory) => directory && !existsSync(join(directory, "lefthook")))
    .join(":");
  const result = await hook(cwd, { PATH: pathWithoutLefthook });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("spawn lefthook");
});

test("a Lefthook dump that fails is refused", async () => {
  const fix = fastFixture({ dumpStatus: 1 });
  const result = await fix.run();
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("cannot read the effective Lefthook config");
});

test("a blanket --allow-all grant is refused", async () => {
  const fix = fastFixture();
  const path = join(fix.cwd, ".superman", "runtime.json");
  const inventory = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  ((inventory.permissions as Record<string, unknown>).run as string[]) = ["--allow-all"];
  writeFileSync(path, JSON.stringify(inventory));
  const result = await fix.run();
  expect(result.code).toBe(2);
  expect(result.stderr).toContain(".superman/runtime.json differs from the reviewed profile");
});

test("an unavailable actual runtime is refused without a runtime option", async () => {
  const fix = fastFixture();
  const result = await fix.run({ runtime: null });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("actual runtime is not available");
});

test("Lefthook and the Superman receipt disagreeing is a tool failure", async () => {
  const fix = fastFixture({ gateExit: 1, lefthookExit: 0 });
  const result = await fix.run();
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("disagree");
});

test("a non-receipt file in the directory is ignored", async () => {
  const fix = fastFixture();
  mkdirSync(fix.receiptDir, { recursive: true });
  writeFileSync(
    join(fix.receiptDir, "notes.txt"),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 0, startedAt: "2999-01-01T00:00:00.000Z" }),
  );
  const result = await fix.run();
  expect(result.code, result.stdout + result.stderr).toBe(0);
});

test("a refusal hook receipt records a bounded non-negative duration below the sanity ceiling", async () => {
  const fix = fastFixture();
  rmSync(join(fix.cwd, ".superman", "deno.json"));
  const result = await fix.run();
  expect(result.code).toBe(2);
  const receipt = fastHookReceipt(fix.receiptDir);
  expect(receipt.durationMs as number).toBeGreaterThanOrEqual(0);
  expect(receipt.durationMs as number).toBeLessThan(SANITY_DURATION_CEILING_MS);
});

test("a refusal after the repository config loads leaves a hook receipt with supermanExit 2 and lefthookExit null", async () => {
  const fix = fastFixture({ version: "2.2.1" });
  const result = await fix.run();
  expect(result.code).toBe(2);
  expect(fastHookReceipt(fix.receiptDir)).toMatchObject({ supermanExit: 2, lefthookExit: null });
});

test("a gate receipt that starts exactly when the run starts is fresh", async () => {
  const fix = fastFixture({ writeGateReceipt: false });
  const startedAt = "2026-12-02T00:00:00.000Z";
  mkdirSync(fix.receiptDir, { recursive: true });
  writeFileSync(
    join(fix.receiptDir, `gate.pre-commit-${"a".repeat(40)}-2026-12-02T00-00-00-000Z.json`),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 0, startedAt }),
  );
  const result = await fix.run({ now: () => new Date(startedAt) });
  expect(result.code, result.stderr).toBe(0);
});

test("a gate receipt with an array startedAt is not fresh", async () => {
  const fix = fastFixture();
  mkdirSync(fix.receiptDir, { recursive: true });
  writeFileSync(
    join(fix.receiptDir, `gate.pre-commit-${"a".repeat(40)}-2999-01-01T00-00-00-000Z.json`),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 0, startedAt: ["2999-01-01T00:00:00.000Z"] }),
  );
  const result = await fix.run();
  expect(result.code, result.stdout + result.stderr).toBe(0);
});

test("a decoy that only starts like a gate receipt is ignored", async () => {
  const fix = fastFixture();
  mkdirSync(fix.receiptDir, { recursive: true });
  writeFileSync(
    join(fix.receiptDir, "gate.pre-commit-notes.txt"),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 0, startedAt: "2999-01-01T00:00:00.000Z" }),
  );
  const result = await fix.run();
  expect(result.code, result.stdout + result.stderr).toBe(0);
});

test("a gate receipt with a non-number exit code is invalid, not a pass", async () => {
  const fix = fastFixture({ writeGateReceipt: false });
  mkdirSync(fix.receiptDir, { recursive: true });
  writeFileSync(
    join(fix.receiptDir, `gate.pre-commit-${"a".repeat(40)}-2999-01-01T00-00-00-000Z.json`),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: "0", startedAt: "2999-01-01T00:00:00.000Z" }),
  );
  const result = await fix.run();
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("no matching Superman receipt");
  expect(fastHookReceipt(fix.receiptDir).supermanExit).toBeNull();
});

test("a receipt directory that cannot be written is a tool error", async () => {
  const fix = fastFixture({ writeGateReceipt: false });
  const startedAt = "2026-12-02T00:00:00.000Z";
  mkdirSync(fix.receiptDir, { recursive: true });
  writeFileSync(
    join(fix.receiptDir, `gate.pre-commit-${"a".repeat(40)}-2026-12-02T00-00-00-000Z.json`),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 0, startedAt }),
  );
  chmodSync(fix.receiptDir, 0o555);
  try {
    const result = await fix.run({ now: () => new Date(startedAt) });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("cannot write the receipt");
  } finally {
    chmodSync(fix.receiptDir, 0o755);
  }
});

test("Lefthook failing while the receipt passes is a disagreement", async () => {
  const fix = fastFixture({ gateExit: 0, lefthookExit: 1 });
  const result = await fix.run();
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("disagree");
});

test("an overflowing Lefthook run keeps its spawn error", async () => {
  const { cwd } = fixture();
  writeLefthook(
    cwd,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "version") { process.stdout.write("2.3.3\\n"); process.exit(0); }
if (args[0] === "dump") { process.stdout.write(${JSON.stringify(JSON.stringify(lefthookEffective()))}); process.exit(0); }
process.stdout.write("x".repeat(600));
process.exit(0);
`,
  );
  const result = await hookWith(cwd, { maxBytes: 512 });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("Lefthook could not run");
});

test("a receipt directory Git cannot resolve is a tool error", async () => {
  const { cwd } = fastFixture();
  const result = await hookPreCommit(cwd, [], {
    host: failingReceiptDirHost(cwd),
    runtime: { denoVersion: "2.9.9" },
    env: { ...process.env },
  });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("cannot resolve the receipt directory");
});

test("an unborn repository names its receipt for the missing head", async () => {
  const fix = fastFixture({ empty: true });
  const result = await fix.run();
  expect(result.code, result.stdout + result.stderr).toBe(0);
  const names = readdirSync(fix.receiptDir).filter((name) => name.startsWith("hook.pre-commit-"));
  expect(names).toHaveLength(1);
  expect(names[0]).toContain("-unborn-");
});

test("the receipt name replaces timestamp punctuation and keeps a six-character suffix", async () => {
  const fix = fastFixture();
  expect((await fix.run()).code).toBe(0);
  const names = readdirSync(fix.receiptDir).filter((name) => name.startsWith("hook.pre-commit-"));
  expect(names).toHaveLength(1);
  expect(names[0]).toMatch(
    /^hook\.pre-commit-[0-9a-f]{40}-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-\d+-[a-z0-9]{6}\.json$/,
  );
});

test("a gate receipt with an out-of-range exit code fails hook receipt schema validation", async () => {
  const fix = fastFixture({ writeGateReceipt: false });
  const startedAt = "2026-12-02T00:00:00.000Z";
  mkdirSync(fix.receiptDir, { recursive: true });
  writeFileSync(
    join(fix.receiptDir, `gate.pre-commit-${"a".repeat(40)}-2026-12-02T00-00-00-000Z.json`),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 99, startedAt }),
  );
  const result = await fix.run({ now: () => new Date(startedAt) });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("the receipt is not schema-valid: /supermanExit");
});

test("the adapter accepts real Lefthook 2.3.3 dump output that omits stage_fixed: false", async () => {
  const realDump = {
    assert_lefthook_installed: true,
    min_version: "2.3.3",
    no_auto_install: true,
    "pre-commit": {
      commands: {
        superman: {
          run: "superman gate pre-commit",
        },
      },
    },
  };
  const fix = fastFixture({ dump: realDump });
  const result = await fix.run();
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(fix.recorded).toContainEqual({
    argv: ["run", "pre-commit", "--no-auto-install", "--no-stage-fixed"],
  });
});

test("the adapter accepts an explicit stage_fixed: false effective dump", async () => {
  const explicitDump = {
    assert_lefthook_installed: true,
    min_version: "2.3.3",
    no_auto_install: true,
    "pre-commit": {
      commands: {
        superman: {
          run: "superman gate pre-commit",
          stage_fixed: false,
        },
      },
    },
  };
  const fix = fastFixture({ dump: explicitDump });
  const result = await fix.run();
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(fix.recorded).toContainEqual({
    argv: ["run", "pre-commit", "--no-auto-install", "--no-stage-fixed"],
  });
});

test.each<[string, Record<string, unknown>]>([
  [
    "stage_fixed: true",
    {
      assert_lefthook_installed: true,
      min_version: "2.3.3",
      no_auto_install: true,
      "pre-commit": { commands: { superman: { run: "superman gate pre-commit", stage_fixed: true } } },
    },
  ],
  [
    "non-boolean stage_fixed",
    {
      assert_lefthook_installed: true,
      min_version: "2.3.3",
      no_auto_install: true,
      "pre-commit": { commands: { superman: { run: "superman gate pre-commit", stage_fixed: "false" } } },
    },
  ],
  [
    "extra field on superman command",
    {
      assert_lefthook_installed: true,
      min_version: "2.3.3",
      no_auto_install: true,
      "pre-commit": { commands: { superman: { run: "superman gate pre-commit", glob: "*.ts" } } },
    },
  ],
  [
    "extra command alongside omitted stage_fixed",
    {
      assert_lefthook_installed: true,
      min_version: "2.3.3",
      no_auto_install: true,
      "pre-commit": {
        commands: {
          superman: { run: "superman gate pre-commit" },
          extra: { run: "echo extra" },
        },
      },
    },
  ],
  [
    "wrong run command",
    {
      assert_lefthook_installed: true,
      min_version: "2.3.3",
      no_auto_install: true,
      "pre-commit": { commands: { superman: { run: "superman gate pre-commit --all" } } },
    },
  ],
  [
    "no_auto_install: false",
    {
      assert_lefthook_installed: true,
      min_version: "2.3.3",
      no_auto_install: false,
      "pre-commit": { commands: { superman: { run: "superman gate pre-commit" } } },
    },
  ],
  [
    "assert_lefthook_installed: false",
    {
      assert_lefthook_installed: false,
      min_version: "2.3.3",
      no_auto_install: true,
      "pre-commit": { commands: { superman: { run: "superman gate pre-commit" } } },
    },
  ],
  [
    "missing no_auto_install",
    {
      assert_lefthook_installed: true,
      min_version: "2.3.3",
      "pre-commit": { commands: { superman: { run: "superman gate pre-commit" } } },
    },
  ],
  [
    "missing assert_lefthook_installed",
    {
      min_version: "2.3.3",
      no_auto_install: true,
      "pre-commit": { commands: { superman: { run: "superman gate pre-commit" } } },
    },
  ],
  [
    "extra top-level field",
    {
      assert_lefthook_installed: true,
      min_version: "2.3.3",
      no_auto_install: true,
      extends: ["other.yml"],
      "pre-commit": { commands: { superman: { run: "superman gate pre-commit" } } },
    },
  ],
  [
    "wrong min_version",
    {
      assert_lefthook_installed: true,
      min_version: "2.2.1",
      no_auto_install: true,
      "pre-commit": { commands: { superman: { run: "superman gate pre-commit" } } },
    },
  ],
])("the effective Lefthook config rejects %s", async (_label, dump) => {
  const fix = fastFixture({ dump });
  const result = await fix.run();
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("effective Lefthook config is not the reviewed wrapper");
  expect(fix.recorded.some((call) => call.argv[0] === "run")).toBe(false);
});

const PINNED_WRAPPER = [
  "min_version: 2.3.3",
  "no_auto_install: true",
  "assert_lefthook_installed: true",
  "pre-commit:",
  "  commands:",
  "    superman:",
  "      run: superman gate pre-commit",
  "      stage_fixed: false",
  "",
].join("\n");

function effectiveDump(minVersion: string): Record<string, unknown> {
  return {
    assert_lefthook_installed: true,
    min_version: minVersion,
    no_auto_install: true,
    "pre-commit": { commands: { superman: { run: "superman gate pre-commit" } } },
  };
}

test.each<[string, FastFixtureOptions, string]>([
  [
    "the 2.3.3 wrapper with the 2.3.2 binary",
    { wrapper: PINNED_WRAPPER, version: "2.3.2", dump: effectiveDump("2.3.3") },
    "Lefthook 2.3.2 is not the reviewed 2.3.3",
  ],
  [
    "the 2.3.3 wrapper with a 2.3.2 dump",
    { wrapper: PINNED_WRAPPER, version: "2.3.3", dump: effectiveDump("2.3.2") },
    "the effective Lefthook config is not the reviewed wrapper",
  ],
  [
    "the retired 2.3.2 wrapper with its own binary and dump",
    { wrapper: PINNED_WRAPPER.replace("2.3.3", "2.3.2"), version: "2.3.2", dump: effectiveDump("2.3.2") },
    "lefthook.yml differs from the reviewed wrapper",
  ],
])("the adapter refuses %s", async (_label, options, refusal) => {
  const fix = fastFixture(options);
  const result = await fix.run();
  expect(result.code).toBe(2);
  expect(result.stderr).toContain(refusal);
  expect(fix.recorded.some((call) => call.argv[0] === "run")).toBe(false);
});

test.each<[string, string]>([
  ["the 2.3.3 wrapper with an added key", `${PINNED_WRAPPER}      skip: true\n`],
  ["the 2.3.3 wrapper with another command", PINNED_WRAPPER.replace("superman gate pre-commit", "true")],
  ["the 2.3.3 wrapper with stage_fixed: true", PINNED_WRAPPER.replace("stage_fixed: false", "stage_fixed: true")],
  ["the 2.3.3 wrapper without its final newline", PINNED_WRAPPER.trimEnd()],
  ["a wrapper for the earlier 2.2.2 pin", PINNED_WRAPPER.replace("2.3.3", "2.2.2")],
  ["a wrapper for an unreviewed version", PINNED_WRAPPER.replace("2.3.3", "2.3.4")],
  ["an empty wrapper", ""],
])("the adapter refuses %s before it calls Lefthook", async (_label, wrapper) => {
  const fix = fastFixture({ wrapper, version: "2.3.3", dump: effectiveDump("2.3.3") });
  const result = await fix.run();
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("lefthook.yml differs from the reviewed wrapper");
  expect(fix.recorded).toEqual([]);
});
