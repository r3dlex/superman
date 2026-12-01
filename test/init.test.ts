import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import { readSchema, validateSchema } from "../src/schema.ts";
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
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function resolveExecutable(program: string, path: string): string | undefined {
  if (program.includes("/")) return existsSync(program) ? program : undefined;
  for (const directory of path.split(":")) {
    if (directory && existsSync(join(directory, program))) return join(directory, program);
  }
  return undefined;
}

function nodeHost(): ExecHost {
  type Options = { args: string[]; cwd?: string; env?: Record<string, string>; clearEnv?: boolean; detached?: boolean };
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
  const directory = mkdtempSync(join(tmpdir(), "superman-init-"));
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
  return directory;
}

/** A resolved profile for the adopting repository, outside the fixture's tree. */
function profilePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-init-profile-"));
  directories.push(directory);
  const tools = { ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools, deno: "2.9.8" };
  const platform = (id: string, os: string, arch: string, labels: string[]) => ({
    id,
    check: `gates (${id})`,
    os,
    arch,
    runsOn: ["self-hosted", ...labels],
    runnerGroup: "acme/default",
    access: "public-pr-read-only",
    nativeInventory: { recordedAt: "2026-11-30", host: `runner-${id}`, tools },
    tools,
  });
  const profile = {
    version: 1,
    repository: "acme/widgets",
    scheduleCron: "17 3 * * *",
    actions: { checkout: "a".repeat(40) },
    profiles: [
      platform("macos-arm64", "macos", "arm64", ["macOS", "ARM64"]),
      platform("linux-x64", "linux", "x64", ["Linux", "X64"]),
      platform("linux-arm64", "linux", "arm64", ["Linux", "ARM64"]),
    ],
  };
  const path = join(directory, "profile.json");
  writeFileSync(path, `${JSON.stringify(profile, null, 2)}\n`);
  return path;
}

async function init(cwd: string, args: string[] = []) {
  const previous = process.env.SUPERMAN_APP_ID;
  process.env.SUPERMAN_APP_ID = "123456";
  const inputs = ["--ci-profile", profilePath(), "--approver", "octo-approver", "--app-slug", "acme-agent"];
  try {
    return await runWithHost(["init", ...args, ...inputs], { cwd, host: nodeHost() });
  } finally {
    if (previous === undefined) delete process.env.SUPERMAN_APP_ID;
    else process.env.SUPERMAN_APP_ID = previous;
  }
}

test("init is byte-stable and doctor accepts the generated config", async () => {
  const cwd = fixture();
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  const bytes = readFileSync(join(cwd, "superman.config.json"), "utf8");
  const lock = readFileSync(join(cwd, "superman.lock.json"), "utf8");
  expect(validateSchema(JSON.parse(lock), readSchema("lock"))).toEqual([]);
  expect(await runWithHost(["doctor"], { cwd })).toEqual({
    code: 0,
    stdout: "doctor: ok\n",
    stderr: "",
  });
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(readFileSync(join(cwd, "superman.config.json"), "utf8")).toBe(bytes);
  expect(readFileSync(join(cwd, "superman.lock.json"), "utf8")).toBe(lock);
  expect(git(cwd, "status", "--porcelain")).toBe("");
});

test("a hand-edited generated file is refused unless --force restores it", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  const path = join(cwd, "superman.config.json");
  const bytes = readFileSync(path, "utf8");
  const edited = JSON.parse(bytes) as { paths: { whyAdrs: string } };
  edited.paths.whyAdrs = "docs/decisions";
  writeFileSync(path, `${JSON.stringify(edited, null, 2)}\n`);
  expect(await init(cwd)).toEqual({
    code: 1,
    stdout: "",
    stderr: "init: superman.config.json differs; rerun with --force\n",
  });
  expect(await init(cwd, ["--force"])).toEqual({
    code: 0,
    stdout: "init: ok\n",
    stderr: "",
  });
  expect(readFileSync(path, "utf8")).toBe(bytes);
  expect(git(cwd, "status", "--porcelain")).toBe("");
});
