import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import { lockTemplate } from "../src/templates/lock.ts";

// The approved base's `run` is synchronous and has no `host` option. The
// cast keeps the base replay's compiler evidence to the missing product
// modules, not an arity/option error in the replayed test file (G9).
type RunWithHost = (
  args: string[],
  options: { cwd: string; host?: ExecHost },
) => Promise<{ code: 0 | 1 | 2; stdout: string; stderr: string }>;
const runWithHost = run as unknown as RunWithHost;

const directories: string[] = [];
const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
});

function resolveExecutable(program: string, path: string): string | undefined {
  if (program.includes("/")) return existsSync(program) ? program : undefined;
  for (const directory of path.split(":")) {
    if (directory && existsSync(join(directory, program))) return join(directory, program);
  }
  return undefined;
}

function nodeHost(record?: string[]): ExecHost {
  type Options = { args: string[]; cwd?: string; env?: Record<string, string>; clearEnv?: boolean; detached?: boolean };
  class Command {
    constructor(
      private readonly program: string,
      private readonly options: Options,
    ) {}
    spawn() {
      record?.push([this.program, ...this.options.args].join(" "));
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

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      PATH: `${join(cwd, "node_modules", ".bin")}:${process.env.PATH ?? ""}`,
    },
  }).trim();
}

function fixture(): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-init-complete-"));
  directories.push(directory);
  git(directory, "init", "-q", "-b", "main");
  git(directory, "config", "user.email", "fixture@example.test");
  git(directory, "config", "user.name", "fixture");
  git(directory, "config", "commit.gpgsign", "false");
  writeFileSync(join(directory, ".gitignore"), "node_modules\n");
  mkdirSync(join(directory, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(directory, "node_modules", ".bin", "superman"), "#!/usr/bin/env node\nprocess.exit(0);\n", {
    mode: 0o755,
  });
  writeFileSync(join(directory, "README.md"), "# fixture\n");
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "init");
  return directory;
}

async function init(cwd: string, args: string[] = [], record?: string[]) {
  const previous = process.env.SUPERMAN_APP_ID;
  process.env.SUPERMAN_APP_ID = "123456";
  try {
    return await runWithHost(["init", ...args], { cwd, host: nodeHost(record) });
  } finally {
    if (previous === undefined) delete process.env.SUPERMAN_APP_ID;
    else process.env.SUPERMAN_APP_ID = previous;
  }
}

function profile(): Record<string, unknown> {
  const tools = { ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools, deno: "2.9.8" };
  const base = {
    check: "",
    os: "linux",
    arch: "x64",
    runsOn: ["self-hosted", "Linux", "X64", "r3dlex-org"],
    runnerGroup: "r3dlex-org/default",
    access: "public-pr-read-only",
    nativeInventory: { recordedAt: "2026-11-30", host: "r3dlex-runner-x64", tools },
    tools,
  };
  return {
    version: 1,
    repository: "r3dlex/superman",
    scheduleCron: "17 3 * * *",
    actions: { checkout: "a".repeat(40) },
    profiles: [
      {
        ...base,
        id: "macos-arm64",
        check: "gates (macos-15)",
        os: "macos",
        arch: "arm64",
        runsOn: ["self-hosted", "macOS", "ARM64", "r3dlex-org"],
      },
      { ...base, id: "linux-x64", check: "gates (ubuntu-24.04)" },
      {
        ...base,
        id: "linux-arm64",
        check: "gates (ubuntu-24.04-arm)",
        arch: "arm64",
        runsOn: ["self-hosted", "Linux", "ARM64", "r3dlex-linux-arm64"],
      },
    ],
  };
}

test("init refuses a missing or invalid SUPERMAN_APP_ID before writing", async () => {
  const cwd = fixture();
  const previous = process.env.SUPERMAN_APP_ID;
  try {
    for (const value of [undefined, "", "abc", "0", "-1", "1.5", "1e3", " 12x "]) {
      if (value === undefined) delete process.env.SUPERMAN_APP_ID;
      else process.env.SUPERMAN_APP_ID = value;
      const result = await runWithHost(["init"], { cwd, host: nodeHost() });
      expect(result, String(value)).toEqual({
        code: 1,
        stdout: "",
        stderr: "init: SUPERMAN_APP_ID must be a positive integer\n",
      });
      expect(existsSync(join(cwd, "superman.config.json")), String(value)).toBe(false);
    }
  } finally {
    if (previous === undefined) delete process.env.SUPERMAN_APP_ID;
    else process.env.SUPERMAN_APP_ID = previous;
  }
});

test("init renders the reviewed App identity with the supplied app id", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const config = JSON.parse(readFileSync(join(cwd, "superman.config.json"), "utf8")) as { identity: unknown };
  expect(config.identity).toEqual({
    approvers: ["br4vesirrobin"],
    agent: {
      mode: "app",
      app: {
        appId: 123456,
        slug: "r3dlex-superman-bot",
        botLogin: "r3dlex-superman-bot[bot]",
        installationOwner: "r3dlex",
        repos: ["r3dlex/superman"],
      },
    },
  });
  expect(readFileSync(join(cwd, "CODEOWNERS"), "utf8")).toBe(
    "# Generated by `superman init`; every path needs the approver.\n* @br4vesirrobin\n",
  );
});

test("a semantically identical config with reordered keys is not a conflict", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const path = join(cwd, "superman.config.json");
  const config = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const reordered = Object.fromEntries(Object.entries(config).reverse());
  const text = `${JSON.stringify(reordered, null, 2)}\n`;
  writeFileSync(path, text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "reorder");
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(readFileSync(path, "utf8")).toBe(text);
  expect(git(cwd, "status", "--porcelain")).toBe("");
});

test("init writes every reviewed surface byte-stably", async () => {
  const cwd = fixture();
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  for (const file of [
    "superman.config.json",
    "superman.lock.json",
    "lefthook.yml",
    ".superman/runtime.json",
    ".superman/deno.json",
    ".superman/hooks/pre-commit",
    "AGENTS.md",
    "CODEOWNERS",
    ".npmrc",
  ]) {
    expect(existsSync(join(cwd, file)), file).toBe(true);
  }
  expect(git(cwd, "config", "--local", "--get", "core.hooksPath")).toBe(".superman/hooks");
  expect(readFileSync(join(cwd, "lefthook.yml"), "utf8")).toBe(
    [
      "min_version: 2.2.2",
      "no_auto_install: true",
      "assert_lefthook_installed: true",
      "pre-commit:",
      "  commands:",
      "    superman:",
      "      run: superman gate pre-commit",
      "      stage_fixed: false",
      "",
    ].join("\n"),
  );
  const hook = readFileSync(join(cwd, ".superman/hooks/pre-commit"), "utf8");
  expect(hook.startsWith("#!/usr/bin/env -S deno run")).toBe(true);
  expect(hook).toContain('"hook", "pre-commit"');
  expect(hook).not.toMatch(/lefthook\s+install|--reset-hooks-path|\{staged_files\}|\{all_files\}|sh -c/u);
  expect(JSON.parse(readFileSync(join(cwd, ".superman/runtime.json"), "utf8"))).toMatchObject({
    deno: { version: "2.9.8", channel: "stable" },
  });
  const agents = readFileSync(join(cwd, "AGENTS.md"), "utf8");
  expect(agents).toContain("<!-- superman:start -->");
  expect(agents.trimEnd().split("\n").length).toBeLessThanOrEqual(25);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(git(cwd, "status", "--porcelain")).toBe("");
});

test("a hand-edited AGENTS block exits 1 with a diff and --force restores it", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  const path = join(cwd, "AGENTS.md");
  const bytes = readFileSync(path, "utf8");
  writeFileSync(path, bytes.replace("Run `superman gate pre-commit` on every commit", "Run something else"));
  const refused = await init(cwd);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("init: AGENTS.md differs; rerun with --force");
  expect(refused.stderr).toContain("--- a/AGENTS.md");
  expect(refused.stderr).toContain("+++ b/AGENTS.md");
  expect(refused.stderr).toContain("+Run `superman gate pre-commit` on every commit");
  expect((await init(cwd, ["--force"])).code).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(bytes);
  expect(git(cwd, "status", "--porcelain")).toBe("");
});

test("user content after the AGENTS block survives re-init byte for byte", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const path = join(cwd, "AGENTS.md");
  const edited = `${readFileSync(path, "utf8")}\n## My section\n\nmine\n`;
  writeFileSync(path, edited);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(readFileSync(path, "utf8")).toBe(edited);
  expect((await init(cwd, ["--force"])).code).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(edited);
  expect(git(cwd, "status", "--porcelain")).toBe("");
});

test("an existing hook manager is refused without writing or replacing it", async () => {
  const cwd = fixture();
  mkdirSync(join(cwd, ".husky"), { recursive: true });
  writeFileSync(join(cwd, ".husky", "pre-commit"), "#!/bin/sh\nexit 0\n");
  const refused = await init(cwd);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toBe("init: conflicting hook manager: .husky\n");
  expect(existsSync(join(cwd, "superman.config.json"))).toBe(false);
  expect(readFileSync(join(cwd, ".husky", "pre-commit"), "utf8")).toBe("#!/bin/sh\nexit 0\n");
});

test("a foreign repo-local hooksPath is refused and never reset", async () => {
  const cwd = fixture();
  git(cwd, "config", "--local", "core.hooksPath", ".git/hooks");
  const refused = await init(cwd);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("core.hooksPath is .git/hooks");
  expect(git(cwd, "config", "--local", "--get", "core.hooksPath")).toBe(".git/hooks");
});

test("a global hooksPath is refused without changing global Git config", async () => {
  const cwd = fixture();
  const global = join(cwd, "global.gitconfig");
  process.env.GIT_CONFIG_GLOBAL = global;
  writeFileSync(global, "");
  git(cwd, "config", "--global", "core.hooksPath", "/tmp/foreign-hooks");
  const refused = await init(cwd);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("global core.hooksPath is /tmp/foreign-hooks");
  expect(git(cwd, "config", "--global", "--get", "core.hooksPath")).toBe("/tmp/foreign-hooks");
});

test("init runs no native installer, reset, stage or stash", async () => {
  const cwd = fixture();
  const calls: string[] = [];
  expect((await init(cwd, [], calls)).code).toBe(0);
  const joined = calls.join("\n");
  expect(joined).not.toMatch(/lefthook\s+install/u);
  expect(joined).not.toContain("--reset-hooks-path");
  expect(joined).not.toMatch(/git\s+stash/u);
  expect(joined).not.toMatch(/git\s+add/u);
  expect(joined).toContain("git config --local core.hooksPath .superman/hooks");
});

test("a linked worktree leaves the shared core.hooksPath unchanged", async () => {
  const cwd = fixture();
  const worktree = join(cwd, "..", `superman-wt-${Date.now()}`);
  directories.push(worktree);
  git(cwd, "worktree", "add", "-q", "-b", "side", worktree);
  const result = await init(worktree);
  expect(result.code).toBe(0);
  expect(result.stderr).toContain("linked worktree");
  expect(() => git(cwd, "config", "--local", "--get", "core.hooksPath")).toThrow();
  expect(existsSync(join(worktree, ".superman", "hooks", "pre-commit"))).toBe(true);
});

test("init from a subdirectory writes at the repository root", async () => {
  const cwd = fixture();
  mkdirSync(join(cwd, "pkg", "nested"), { recursive: true });
  const result = await init(join(cwd, "pkg", "nested"));
  expect(result.code, result.stderr).toBe(0);
  expect(existsSync(join(cwd, "superman.config.json"))).toBe(true);
  expect(existsSync(join(cwd, ".superman", "hooks", "pre-commit"))).toBe(true);
  expect(existsSync(join(cwd, "pkg", "nested", "superman.config.json"))).toBe(false);
  expect(existsSync(join(cwd, "pkg", "nested", "AGENTS.md"))).toBe(false);
});

test("a native pre-commit hook is refused from a subdirectory and a linked worktree", async () => {
  const cwd = fixture();
  writeFileSync(join(cwd, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  mkdirSync(join(cwd, "sub"), { recursive: true });
  const fromSub = await init(join(cwd, "sub"));
  expect(fromSub.code).toBe(1);
  expect(fromSub.stderr).toContain("conflicting hook manager");

  const worktree = join(cwd, "..", `superman-wt-native-${Date.now()}`);
  directories.push(worktree);
  git(cwd, "worktree", "add", "-q", "-b", "side-native", worktree);
  const fromWorktree = await init(worktree);
  expect(fromWorktree.code).toBe(1);
  expect(fromWorktree.stderr).toContain("conflicting hook manager");
  expect(fromWorktree.stderr).toContain("hooks/pre-commit");
  expect(existsSync(join(worktree, "superman.config.json"))).toBe(false);
  expect(readFileSync(join(cwd, ".git", "hooks", "pre-commit"), "utf8")).toBe("#!/bin/sh\nexit 0\n");
});

test("polyglot writes the configured paths and leaves the gates to the user", async () => {
  const cwd = fixture();
  const result = await init(cwd, [
    "--repo-kind",
    "polyglot",
    "--why-adrs",
    "docs/architecture/adr",
    "--glossary",
    "CONTEXT.md",
  ]);
  expect(result.code).toBe(0);
  const path = join(cwd, "superman.config.json");
  const config = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  expect(config.paths).toMatchObject({ whyAdrs: "docs/architecture/adr", glossary: "CONTEXT.md" });
  expect((config.gates as Record<string, unknown>).typecheck).toEqual([]);
  const doctor = await runWithHost(["doctor"], { cwd, host: nodeHost() });
  expect(doctor.code).toBe(2);
  expect(doctor.stderr).toContain("/gates/typecheck");
  (config.gates as Record<string, unknown>).typecheck = ["mix", "compile", "--warnings-as-errors"];
  (config.gates as Record<string, unknown>).lint = ["mix", "format", "--check-formatted"];
  (config.gates as Record<string, unknown>).test = ["mix", "test"];
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  const rerun = await init(cwd, [
    "--repo-kind",
    "polyglot",
    "--why-adrs",
    "docs/architecture/adr",
    "--glossary",
    "CONTEXT.md",
  ]);
  expect(rerun.code, rerun.stderr).toBe(0);
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
    gates: { typecheck: ["mix", "compile", "--warnings-as-errors"] },
  });
});

test("a CI profile with missing facts is refused and writes no workflow", async () => {
  const cwd = fixture();
  const path = join(cwd, "profile.json");
  writeFileSync(path, `${JSON.stringify({ owner: "r3dlex" }, null, 2)}\n`);
  const result = await init(cwd, ["--ci-profile", "profile.json"]);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("ci profile: version must be 1");
  expect(result.stderr).toContain("ci profile: repository is required");
  expect(result.stderr).toContain("ci profile: exactly the three native platform profiles are required");
  expect(existsSync(join(cwd, ".github", "workflows", "superman.yml"))).toBe(false);
});

test("a resolved profile renders the reviewed self-hosted workflow and preserves it", async () => {
  const cwd = fixture();
  writeFileSync(join(cwd, "profile.json"), `${JSON.stringify(profile(), null, 2)}\n`);
  expect((await init(cwd, ["--ci-profile", "profile.json"])).code).toBe(0);
  const path = join(cwd, ".github", "workflows", "superman.yml");
  const workflow = readFileSync(path, "utf8");
  expect(workflow).toContain("runs-on: ${{ matrix.runsOn }}");
  expect(workflow).toContain('"self-hosted"');
  expect(workflow).toContain("superman gate ci");
  expect(workflow).toContain("superman gate nightly");
  expect(workflow).toContain("schedule:");
  expect(workflow).toContain("persist-credentials: false");
  expect(workflow).not.toContain("runs-on: ubuntu-latest");
  expect(workflow).not.toContain("runs-on: macos-15");
  expect(workflow).not.toContain("runs-on: windows-latest");
  expect(workflow).not.toContain("continue-on-error");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  expect((await init(cwd, ["--ci-profile", "profile.json"])).code).toBe(0);
  expect(git(cwd, "status", "--porcelain")).toBe("");
  writeFileSync(path, `${workflow}\n# hand edit\n`);
  const refused = await init(cwd, ["--ci-profile", "profile.json"]);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("init: .github/workflows/superman.yml differs; rerun with --force");
  expect((await init(cwd, ["--ci-profile", "profile.json", "--force"])).code).toBe(0);
  expect(git(cwd, "status", "--porcelain")).toBe("");
});

test("the generated Deno hook runs under real Deno and delegates to the resolved launcher", () => {
  const cwd = fixture();
  return init(cwd).then((result) => {
    expect(result.code).toBe(0);
    const marker = join(cwd, "hook-ran.txt");
    writeFileSync(
      join(cwd, "node_modules", ".bin", "superman"),
      `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\nprocess.exit(0);\n`,
      { mode: 0o755 },
    );
    const deno = process.env.SUPERMAN_DENO_BIN ?? "deno";
    const env = {
      ...process.env,
      PATH: `${join(cwd, "node_modules", ".bin")}:${join(deno, "..")}:${process.env.PATH ?? ""}`,
    };
    execFileSync(join(cwd, ".superman", "hooks", "pre-commit"), [], { cwd, env, timeout: 30_000 });
    expect(readFileSync(marker, "utf8")).toBe("ran");
  });
});
