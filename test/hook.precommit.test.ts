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
import { afterEach, expect, test } from "vitest";

import type { ExecHost } from "../src/exec.ts";
import { preCommit } from "../src/gates/preCommit.ts";
import { hookPreCommit } from "../src/hooks/preCommit.ts";
import { configTemplate } from "../src/templates/config.ts";
import { lefthookEffective, lefthookTemplate } from "../src/templates/lefthook.ts";
import { denoConfigTemplate, hookTemplate, runtimeTemplate } from "../src/templates/runtime.ts";
import { nodeHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

type FixtureOptions = {
  version?: string;
  dump?: unknown;
  dumpText?: string;
  wrapper?: string;
  gateExit?: number;
  badReceipt?: boolean;
  writeGateReceipt?: boolean;
  empty?: boolean;
  parent?: string;
  gates?: Record<string, unknown>;
  branch?: string;
};

function fixture(options: FixtureOptions = {}): { cwd: string; calls: string } {
  const directory = initRepo("superman-hook-", { parent: options.parent });
  directories.push(directory);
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
  mkdirSync(join(directory, "node_modules", ".bin"), { recursive: true });
  mkdirSync(join(directory, "tools"), { recursive: true });
  const calls = join(directory, "lefthook-calls.jsonl");
  const dump = options.dumpText ?? JSON.stringify(options.dump ?? lefthookEffective());
  const version = options.version ?? "2.2.2";
  const gateExit = options.gateExit === undefined ? "" : String(options.gateExit);
  const badReceipt = options.badReceipt === true;
  const writeGateReceipt = options.writeGateReceipt !== false;
  writeFileSync(
    join(directory, "node_modules", ".bin", "lefthook"),
    `#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const args = process.argv.slice(2);
const staged = execFileSync("git", ["diff", "--cached", "--name-only", "-z"], { encoding: "utf8" }).split("\\0").filter(Boolean);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv: args, env: process.env, cwd: process.cwd(), staged }) + "\\n");
if (args[0] === "version") { process.stdout.write(${JSON.stringify(version)} + "\\n"); process.exit(0); }
if (args[0] === "dump") { process.stdout.write(${JSON.stringify(dump)}); process.exit(0); }
if (args[0] === "run") {
  const gateExit = ${JSON.stringify(gateExit)};
  if (${JSON.stringify(writeGateReceipt)}) {
    const startedAt = new Date().toISOString();
    const dir = execFileSync("git", ["rev-parse", "--git-path", "superman/receipts"], { encoding: "utf8" }).trim();
    mkdirSync(dir, { recursive: true });
    const body = ${JSON.stringify(badReceipt)} ? "not json"
      : JSON.stringify({ schema: "superman.receipt/1", kind: "gate.pre-commit", results: [], verdict: "fail",
        exitCode: Number(gateExit === "" ? "0" : gateExit), startedAt, durationMs: 1 });
    writeFileSync(dir + "/gate.pre-commit-${"a".repeat(40)}-" + startedAt.replace(/[:.]/g, "-") + ".json", body);
  }
  process.stdout.write("lefthook output\\n");
  process.exit(gateExit === "" ? 0 : 1);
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
  // An unborn repository still holds the index, so the head is undefined.
  if (!options.empty) git(directory, "commit", "-qm", "init");
  if (options.branch) git(directory, "checkout", "-qb", options.branch);
  return { cwd: directory, calls };
}

function hook(cwd: string, env: Record<string, string | undefined> = {}) {
  return hookPreCommit(cwd, [], {
    host: nodeHost(),
    runtime: { denoVersion: "2.9.8" },
    env: { ...process.env, ...env },
  });
}

function hookWith(
  cwd: string,
  options: { now?: () => Date; maxBytes?: number; env?: Record<string, string | undefined> } = {},
) {
  return hookPreCommit(cwd, [], {
    host: nodeHost(),
    runtime: { denoVersion: "2.9.8" },
    env: { ...process.env, ...options.env },
    ...(options.now ? { now: options.now } : {}),
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
  });
}

function receiptsDirectory(cwd: string): string {
  return resolve(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
}

function textStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (text) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

/**
 * A host whose Git cannot resolve the receipt directory. Every other command
 * is the reviewed shape, so the adapter reaches the receipt seam and must
 * fail closed there instead of resolving an undefined path.
 */
function receiptlessHost(cwd: string): ExecHost {
  class Command {
    private readonly program: string;
    private readonly args: string[];
    constructor(program: string, options: { args: string[] }) {
      this.program = program;
      this.args = options.args;
    }
    spawn() {
      const reply = (stdout: string, code = 0) => ({
        pid: 1,
        stdout: textStream(stdout),
        stderr: textStream(""),
        status: Promise.resolve({ code, signal: null }),
        kill() {},
      });
      if (this.program === "git" && this.args[0] === "rev-parse" && this.args[1] === "--show-toplevel") {
        return reply(`${cwd}\n`);
      }
      if (this.program === "git" && this.args.includes("superman/receipts")) return reply("", 1);
      if (this.program === "lefthook" && this.args[0] === "version") return reply("2.2.2\n");
      if (this.program === "lefthook" && this.args[0] === "dump") {
        return reply(JSON.stringify(lefthookEffective()));
      }
      if (this.program === "lefthook" && this.args[0] === "run") return reply("lefthook output\n");
      return reply("", 1);
    }
  }
  return { Command: Command as unknown as ExecHost["Command"], kill() {}, cwd: () => cwd };
}

function calls(path: string): { argv: string[]; env: Record<string, string>; staged: string[] }[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string>; staged: string[] });
}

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

test("a wrong or missing Lefthook fails closed before the run", async () => {
  const wrong = fixture({ version: "2.2.1" });
  const wrongResult = await hook(wrong.cwd);
  expect(wrongResult.code).toBe(2);
  expect(wrongResult.stderr).toContain("Lefthook 2.2.1 is not the reviewed 2.2.2");
  expect(calls(wrong.calls).some((call) => call.argv[0] === "run")).toBe(false);

  const missing = fixture();
  rmSync(join(missing.cwd, "node_modules", ".bin", "lefthook"));
  const missingResult = await hook(missing.cwd);
  expect(missingResult.code).toBe(2);
  expect(missingResult.stderr).toContain("cannot run Lefthook");
});

test.each(["LEFTHOOK", "LEFTHOOK_CONFIG", "LEFTHOOK_EXCLUDE"])(
  "%s is a bypass override and fails closed",
  async (key) => {
    const { cwd, calls: callsPath } = fixture();
    const result = await hook(cwd, { [key]: key === "LEFTHOOK" ? "0" : "other.yml" });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(`${key} is a bypass override`);
    expect(calls(callsPath).some((call) => call.argv[0] === "run")).toBe(false);
  },
);

test("an unexpected local or discovered config fails closed", async () => {
  const { cwd, calls: callsPath } = fixture();
  writeFileSync(join(cwd, "lefthook-local.yml"), "pre-commit:\n  skip: true\n");
  const result = await hook(cwd);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("unexpected discovered config: lefthook-local.yml");
  expect(calls(callsPath).some((call) => call.argv[0] === "run")).toBe(false);
});

test("a hand-edited wrapper fails closed", async () => {
  const { cwd, calls: callsPath } = fixture({
    wrapper: `${lefthookTemplate()}  skip: true\n`,
  });
  const result = await hook(cwd);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("lefthook.yml differs from the reviewed wrapper");
  expect(calls(callsPath).some((call) => call.argv[0] === "run")).toBe(false);
});

test("a mismatched effective config or masked delegation fails closed", async () => {
  const extra = lefthookEffective() as { "pre-commit": { commands: Record<string, unknown> } };
  extra["pre-commit"].commands.evil = { run: "echo pwned" };
  const mismatch = fixture({ dump: extra });
  const mismatchResult = await hook(mismatch.cwd);
  expect(mismatchResult.code).toBe(2);
  expect(mismatchResult.stderr).toContain("effective Lefthook config is not the reviewed wrapper");

  const masked = lefthookEffective() as { "pre-commit": { commands: Record<string, unknown> } };
  masked["pre-commit"].commands.superman = { run: "echo pwned" };
  const maskedFixture = fixture({ dump: masked });
  const maskedResult = await hook(maskedFixture.cwd);
  expect(maskedResult.code).toBe(2);
  expect(maskedResult.stderr).toContain("effective Lefthook config is not the reviewed wrapper");
});

test("the hook receipt keeps Superman's 1 and 2 even though Lefthook returns 1", async () => {
  for (const exit of [1, 2]) {
    const { cwd } = fixture({ gateExit: exit });
    const result = await hook(cwd);
    expect(result.code).toBe(1);
    const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
    const name = readdirSync(directory)
      .filter((entry) => entry.startsWith("hook.pre-commit-"))
      .sort()
      .at(-1);
    expect(name).toBeDefined();
    const receipt = JSON.parse(readFileSync(join(directory, name ?? ""), "utf8")) as Record<string, unknown>;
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
  const { cwd } = fixture();
  const fake = join(cwd, "node_modules", ".bin", "lefthook");
  writeFileSync(
    fake,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "version") { process.stdout.write("2.2.2\\n"); process.exit(0); }
if (args[0] === "dump") { process.stdout.write(${JSON.stringify(JSON.stringify(lefthookEffective()))}); process.exit(0); }
process.exit(1);
`,
    { mode: 0o755 },
  );
  const result = await hook(cwd);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("no matching Superman receipt");
});

test("the actual Deno version must be the reviewed version", async () => {
  const { cwd, calls: callsPath } = fixture();
  const result = await hookPreCommit(cwd, [], {
    host: nodeHost(),
    runtime: { denoVersion: "2.9.7" },
    env: { ...process.env },
  });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("actual runtime 2.9.7 is not the reviewed 2.9.8");
  expect(calls(callsPath).some((call) => call.argv[0] === "run")).toBe(false);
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
    runtime: { denoVersion: "2.9.8" },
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
  const variants: [string, (inventory: Record<string, unknown>) => void, string][] = [
    ["version", (inventory) => (inventory.version = 2), "unsupported runtime inventory version"],
    [
      "pin",
      (inventory) => ((inventory.deno as Record<string, unknown>).version = "2.9.7"),
      "runtime inventory selects 2.9.7",
    ],
    [
      "channel",
      (inventory) => ((inventory.deno as Record<string, unknown>).channel = "canary"),
      "not the stable channel",
    ],
    [
      "launch",
      (inventory) => (inventory.launch as string[]).push("--allow-all"),
      "launch flags differ from the reviewed profile",
    ],
    [
      "blanket",
      (inventory) => ((inventory.permissions as Record<string, unknown>).run = ["-A"]),
      "blanket permission grant",
    ],
    ["config", (inventory) => (inventory.config = "deno.json"), "owned runtime config"],
    ["inputs", (inventory) => (inventory.inputs = []), "does not name"],
  ];
  for (const [name, mutate, expected] of variants) {
    const { cwd } = fixture();
    const path = join(cwd, ".superman", "runtime.json");
    const inventory = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    mutate(inventory);
    writeFileSync(path, JSON.stringify(inventory));
    const result = await hook(cwd);
    expect(result.code, name).toBe(2);
    expect(result.stderr, name).toContain(expected);
  }
  const missingInventory = fixture();
  rmSync(join(missingInventory.cwd, ".superman", "runtime.json"));
  expect((await hook(missingInventory.cwd)).stderr).toContain(".superman/runtime.json is missing");
  const missingWrapper = fixture();
  rmSync(join(missingWrapper.cwd, "lefthook.yml"));
  expect((await hook(missingWrapper.cwd)).stderr).toContain("lefthook.yml is missing");
  const editedHook = fixture();
  writeFileSync(join(editedHook.cwd, ".superman", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n");
  expect((await hook(editedHook.cwd)).stderr).toContain("hook adapter differs from the reviewed asset");
});

test("an invalid dump, unexpected arguments or invalid config fails closed", async () => {
  const invalidDump = fixture({ dumpText: "not json" });
  const dumpResult = await hook(invalidDump.cwd);
  expect(dumpResult.code).toBe(2);
  expect(dumpResult.stderr).toContain("effective Lefthook config is not JSON");

  const { cwd } = fixture();
  const args = await hookPreCommit(cwd, ["--force"], {
    host: nodeHost(),
    runtime: { denoVersion: "2.9.8" },
    env: { ...process.env },
  });
  expect(args.code).toBe(2);
  expect(args.stderr).toContain("unexpected arguments");

  const invalidConfig = fixture();
  writeFileSync(join(invalidConfig.cwd, "superman.config.json"), "{\n");
  const configResult = await hook(invalidConfig.cwd);
  expect(configResult.code).toBe(2);
  expect(configResult.stderr).toContain("invalid JSON");
});

test("the gate receipt is this run's, not the lexically last HEAD's", async () => {
  const { cwd } = fixture();
  const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
  mkdirSync(directory, { recursive: true });
  // An earlier run on another HEAD: its sha sorts after this run's "aaa…" receipt,
  // but it started before this run and failed.
  writeFileSync(
    join(directory, `gate.pre-commit-${"f".repeat(40)}-2026-11-29T00-00-00-000Z.json`),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 1, startedAt: "2026-11-29T00:00:00.000Z" }),
  );
  const result = await hook(cwd);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  const name = readdirSync(directory).find((entry) => entry.startsWith("hook.pre-commit-"));
  const receipt = JSON.parse(readFileSync(join(directory, name ?? ""), "utf8")) as Record<string, unknown>;
  expect(receipt).toMatchObject({ supermanExit: 0, lefthookExit: 0 });
});

test("two gate receipts from this run are ambiguous, not a pass", async () => {
  const { cwd } = fixture();
  const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `gate.pre-commit-${"f".repeat(40)}-2999-01-01T00-00-00-000Z.json`),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 0, startedAt: "2999-01-01T00:00:00.000Z" }),
  );
  const result = await hook(cwd);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("no matching Superman receipt");
});

test("a malformed gate receipt is not a pass", async () => {
  const { cwd } = fixture({ badReceipt: true });
  const result = await hook(cwd);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("no matching Superman receipt");
});

test("a tampered owned runtime config fails closed", async () => {
  const { cwd } = fixture();
  writeFileSync(join(cwd, ".superman", "deno.json"), '{"imports":{"x":"https://evil.test/x.ts"}}\n');
  const result = await hook(cwd);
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

  const direct = await preCommit(cwd, { host: nodeHost(), env: { ...process.env } });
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

function hookReceipt(cwd: string): Record<string, unknown> {
  const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
  const name = readdirSync(directory)
    .filter((entry) => entry.startsWith("hook.pre-commit-"))
    .sort()
    .at(-1);
  return JSON.parse(readFileSync(join(directory, name ?? ""), "utf8")) as Record<string, unknown>;
}

function writeLefthook(cwd: string, body: string): void {
  writeFileSync(join(cwd, "node_modules", ".bin", "lefthook"), body, { mode: 0o755 });
}

test("the hook receipt keeps its duration bounded", async () => {
  const { cwd } = fixture();
  const result = await hook(cwd);
  expect(result.code, result.stderr).toBe(0);
  expect(hookReceipt(cwd).durationMs as number).toBeGreaterThanOrEqual(0);
  expect(hookReceipt(cwd).durationMs as number).toBeLessThan(100_000);
});

test("a Lefthook version that fails without an error message is refused", async () => {
  const { cwd } = fixture();
  writeLefthook(
    cwd,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "version") process.exit(1);
process.exit(0);
`,
  );
  const result = await hook(cwd);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("cannot run Lefthook: failed");
});

test("a missing Lefthook keeps the spawn error message", async () => {
  const { cwd } = fixture();
  rmSync(join(cwd, "node_modules", ".bin", "lefthook"));
  const result = await hook(cwd);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("spawn lefthook");
});

test("a Lefthook dump that fails is refused", async () => {
  const { cwd } = fixture();
  writeLefthook(
    cwd,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "version") { process.stdout.write("2.2.2\\n"); process.exit(0); }
if (args[0] === "dump") process.exit(1);
process.exit(0);
`,
  );
  const result = await hook(cwd);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("cannot read the effective Lefthook config");
});

test("an inventory without a permissions map is still reviewed", async () => {
  const { cwd } = fixture();
  const path = join(cwd, ".superman", "runtime.json");
  const inventory = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  delete inventory.permissions;
  writeFileSync(path, JSON.stringify(inventory));
  const result = await hook(cwd);
  expect(result.code, result.stderr).toBe(0);
});

test("an inventory without a deno pin is refused", async () => {
  const { cwd } = fixture();
  const path = join(cwd, ".superman", "runtime.json");
  const inventory = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  delete inventory.deno;
  writeFileSync(path, JSON.stringify(inventory));
  const result = await hook(cwd);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("selects undefined");
});

test("a blanket --allow-all grant is refused", async () => {
  const { cwd } = fixture();
  const path = join(cwd, ".superman", "runtime.json");
  const inventory = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  ((inventory.permissions as Record<string, unknown>).run as string[]) = ["--allow-all"];
  writeFileSync(path, JSON.stringify(inventory));
  const result = await hook(cwd);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("blanket permission grant");
});

test("an unavailable actual runtime is refused without a runtime option", async () => {
  const { cwd } = fixture();
  const result = await hookPreCommit(cwd, [], { host: nodeHost(), env: { ...process.env } });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("actual runtime is not available");
});

test("Lefthook and the Superman receipt disagreeing is a tool failure", async () => {
  const { cwd } = fixture();
  writeLefthook(
    cwd,
    `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const args = process.argv.slice(2);
if (args[0] === "version") { process.stdout.write("2.2.2\\n"); process.exit(0); }
if (args[0] === "dump") { process.stdout.write(${JSON.stringify(JSON.stringify(lefthookEffective()))}); process.exit(0); }
if (args[0] === "run") {
  const startedAt = new Date().toISOString();
  const dir = execFileSync("git", ["rev-parse", "--git-path", "superman/receipts"], { encoding: "utf8" }).trim();
  mkdirSync(dir, { recursive: true });
  writeFileSync(dir + "/gate.pre-commit-${"a".repeat(40)}-" + startedAt.replace(/[:.]/g, "-") + ".json",
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 1, startedAt, durationMs: 1 }));
  process.exit(0);
}
process.exit(0);
`,
  );
  const result = await hook(cwd);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("disagree");
});

test("a non-receipt file in the directory is ignored", async () => {
  const { cwd } = fixture();
  const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "notes.txt"),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 0, startedAt: "2999-01-01T00:00:00.000Z" }),
  );
  const result = await hook(cwd);
  expect(result.code, result.stdout + result.stderr).toBe(0);
});

test("a multi-digit Lefthook version is extracted and refused", async () => {
  const { cwd } = fixture({ version: "22.2.2" });
  const result = await hook(cwd);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("Lefthook 22.2.2 is not the reviewed");
});

test.each([
  ["2.2.22", "2.2.22"],
  ["2.22.2", "2.22.2"],
  ["x2.2.2", "undefined"],
])("Lefthook version %s is read whole and refused", async (version, reported) => {
  const { cwd } = fixture({ version });
  const result = await hook(cwd);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain(`Lefthook ${reported} is not the reviewed 2.2.2`);
});

test("a refusal receipt keeps its duration bounded", async () => {
  const { cwd } = fixture();
  rmSync(join(cwd, ".superman", "deno.json"));
  const result = await hook(cwd);
  expect(result.code).toBe(2);
  const receipt = hookReceipt(cwd);
  expect(receipt.durationMs as number).toBeGreaterThanOrEqual(0);
  expect(receipt.durationMs as number).toBeLessThan(100_000);
});

test("a gate receipt that starts exactly when the run starts is fresh", async () => {
  const { cwd } = fixture({ writeGateReceipt: false });
  const startedAt = "2026-12-02T00:00:00.000Z";
  const directory = receiptsDirectory(cwd);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `gate.pre-commit-${"a".repeat(40)}-2026-12-02T00-00-00-000Z.json`),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 0, startedAt }),
  );
  const result = await hookWith(cwd, { now: () => new Date(startedAt) });
  expect(result.code, result.stderr).toBe(0);
});

test("a gate receipt with an array startedAt is not fresh", async () => {
  const { cwd } = fixture();
  const directory = receiptsDirectory(cwd);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `gate.pre-commit-${"a".repeat(40)}-2999-01-01T00-00-00-000Z.json`),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 0, startedAt: ["2999-01-01T00:00:00.000Z"] }),
  );
  const result = await hook(cwd);
  expect(result.code, result.stdout + result.stderr).toBe(0);
});

test("a decoy that only starts like a gate receipt is ignored", async () => {
  const { cwd } = fixture();
  const directory = receiptsDirectory(cwd);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "gate.pre-commit-notes.txt"),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 0, startedAt: "2999-01-01T00:00:00.000Z" }),
  );
  const result = await hook(cwd);
  expect(result.code, result.stdout + result.stderr).toBe(0);
});

test("a gate receipt with a non-number exit code is invalid, not a pass", async () => {
  const { cwd } = fixture({ writeGateReceipt: false });
  const directory = receiptsDirectory(cwd);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `gate.pre-commit-${"a".repeat(40)}-2999-01-01T00-00-00-000Z.json`),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: "0", startedAt: "2999-01-01T00:00:00.000Z" }),
  );
  const result = await hook(cwd);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("no matching Superman receipt");
});

test("a receipt directory that cannot be written is a tool error", async () => {
  const { cwd } = fixture({ writeGateReceipt: false });
  const startedAt = "2026-12-02T00:00:00.000Z";
  const directory = receiptsDirectory(cwd);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `gate.pre-commit-${"a".repeat(40)}-2026-12-02T00-00-00-000Z.json`),
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 0, startedAt }),
  );
  chmodSync(directory, 0o555);
  try {
    const result = await hookWith(cwd, { now: () => new Date(startedAt) });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("cannot write the receipt");
  } finally {
    chmodSync(directory, 0o755);
  }
});

test("Lefthook failing while the receipt passes is a disagreement", async () => {
  const { cwd } = fixture();
  writeLefthook(
    cwd,
    `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const args = process.argv.slice(2);
if (args[0] === "version") { process.stdout.write("2.2.2\\n"); process.exit(0); }
if (args[0] === "dump") { process.stdout.write(${JSON.stringify(JSON.stringify(lefthookEffective()))}); process.exit(0); }
if (args[0] === "run") {
  const startedAt = new Date().toISOString();
  const dir = execFileSync("git", ["rev-parse", "--git-path", "superman/receipts"], { encoding: "utf8" }).trim();
  mkdirSync(dir, { recursive: true });
  writeFileSync(dir + "/gate.pre-commit-${"a".repeat(40)}-" + startedAt.replace(/[:.]/g, "-") + ".json",
    JSON.stringify({ kind: "gate.pre-commit", exitCode: 0, startedAt, durationMs: 1 }));
  process.exit(1);
}
process.exit(0);
`,
  );
  const result = await hook(cwd);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("disagree");
});

test("an overflowing Lefthook run keeps its spawn error", async () => {
  const { cwd } = fixture();
  writeLefthook(
    cwd,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "version") { process.stdout.write("2.2.2\\n"); process.exit(0); }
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
  const { cwd } = fixture();
  const result = await hookPreCommit(cwd, [], {
    host: receiptlessHost(cwd),
    runtime: { denoVersion: "2.9.8" },
    env: { ...process.env },
  });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("cannot resolve the receipt directory");
});

test("an unborn repository names its receipt for the missing head", async () => {
  const { cwd } = fixture({ empty: true });
  const result = await hook(cwd);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  const names = readdirSync(receiptsDirectory(cwd)).filter((name) => name.startsWith("hook.pre-commit-"));
  expect(names).toHaveLength(1);
  expect(names[0]).toContain("-unborn-");
});

test("the receipt name replaces timestamp punctuation and keeps a six-character suffix", async () => {
  const { cwd } = fixture();
  expect((await hook(cwd)).code).toBe(0);
  const names = readdirSync(receiptsDirectory(cwd)).filter((name) => name.startsWith("hook.pre-commit-"));
  expect(names).toHaveLength(1);
  expect(names[0]).toMatch(
    /^hook\.pre-commit-[0-9a-f]{40}-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-\d+-[a-z0-9]{6}\.json$/,
  );
});
