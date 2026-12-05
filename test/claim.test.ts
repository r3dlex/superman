import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { run as cliRun } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";

type RunResult = { code: 0 | 1 | 2; stdout: string; stderr: string };
type RunOptions = { cwd: string; host?: ExecHost; env?: Record<string, string | undefined>; now?: () => number };
const run = cliRun as unknown as (args: string[], options: RunOptions) => Promise<RunResult>;

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const valid = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const NOW = 1_764_846_000_000;
const TICKET_08 = ".scratch/superman-v0/issues/08-pinned-pocock-skills-and-next.md";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}

function spawnAsync(
  program: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function createWorktreeRaceFixture() {
  const root = mkdtempSync(join(tmpdir(), "superman-claim-race-"));
  directories.push(root);
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  mkdirSync(repo);
  mkdirSync(bin);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "fixture@example.test");
  git(repo, "config", "user.name", "fixture");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "superman.config.json"), valid);
  mkdirSync(join(repo, ".scratch", "superman-v0", "issues"), { recursive: true });
  writeFileSync(
    join(repo, TICKET_08),
    "# 08: Skills and next\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  git(repo, "update-ref", "refs/remotes/origin/main", git(repo, "rev-parse", "HEAD"));
  const worktree = join(root, "lane");
  git(repo, "worktree", "add", "-q", worktree, "-b", "lane");
  const fakeGh = join(bin, "gh");
  writeFileSync(fakeGh, '#!/usr/bin/env node\nprocess.stdout.write("[]\\n");\n');
  chmodSync(fakeGh, 0o755);
  return { root, repo, worktree, bin };
}

test("two concurrent claim processes across main and linked worktree yield exactly one winner", async () => {
  const { root, repo, worktree, bin } = createWorktreeRaceFixture();
  expect(statSync(join(worktree, ".git")).isFile()).toBe(true);

  const deno = process.env.SUPERMAN_DENO_BIN || "deno";
  const entry = fileURLToPath(new URL("../src/main.ts", import.meta.url));
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    HOME: root,
    TMPDIR: root,
    DENO_DIR: join(root, "deno-dir"),
    NO_COLOR: "1",
    DENO_NO_UPDATE_CHECK: "1",
    DENO_NO_PACKAGE_JSON: "1",
  };
  const denoArgs = [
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
    entry,
    "claim",
    "08",
  ];

  const [first, second] = await Promise.all([
    spawnAsync(deno, denoArgs, { cwd: repo, env }),
    spawnAsync(deno, denoArgs, { cwd: worktree, env }),
  ]);
  const outcomes = [first, second];
  expect(
    outcomes.filter((item) => item.code === 0),
    JSON.stringify(outcomes),
  ).toHaveLength(1);
  const losers = outcomes.filter((item) => item.code === 1);
  expect(losers, JSON.stringify(outcomes)).toHaveLength(1);
  expect(losers[0]?.stderr).toContain("already claimed");

  const commonDir = git(worktree, "rev-parse", "--git-common-dir");
  const resolvedCommon = commonDir.startsWith("/") ? commonDir : join(worktree, commonDir);
  const claimFile = join(resolvedCommon, "superman", "claims", "08.json");
  expect(existsSync(claimFile)).toBe(true);

  const released = await spawnAsync(deno, [...denoArgs, "--release"], { cwd: worktree, env });
  expect(released.code, released.stderr).toBe(0);
  expect(existsSync(claimFile)).toBe(false);
});

type Route = {
  program: string;
  args?: string[];
  startsWith?: string;
  stdout?: string;
  stderr?: string;
  code?: number;
};

function fakeHost(routes: Route[]): ExecHost {
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly route: Route;
    constructor(program: string, options: { args: string[] }) {
      const route = routes.findLast(
        (entry) =>
          (entry.program === program || program.endsWith(`/${entry.program}`)) &&
          (entry.args === undefined || entry.args.join("\u0000") === options.args.join("\u0000")) &&
          (entry.startsWith === undefined || options.args.join(" ").startsWith(entry.startsWith)),
      );
      this.route = route ?? { program, code: 1, stderr: `unexpected ${program} ${options.args.join(" ")}` };
    }
    spawn() {
      return {
        pid: 1,
        stdout: stream(this.route.stdout ?? ""),
        stderr: stream(this.route.stderr ?? ""),
        status: Promise.resolve({ code: this.route.code ?? 0, signal: null }),
        kill() {},
      };
    }
  }
  return { Command: FakeCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" };
}

function claimFixture() {
  const root = mkdtempSync(join(tmpdir(), "superman-claim-unit-"));
  directories.push(root);
  const common = join(root, ".git");
  mkdirSync(common, { recursive: true });
  writeFileSync(join(root, "superman.config.json"), valid);
  return { root, common };
}

function baseRoutes(
  common: string,
  options: { baseFiles?: string[]; ticketBody?: string; openPrs?: unknown[] } = {},
): Route[] {
  const baseFiles = options.baseFiles ?? [TICKET_08];
  const ticketBody =
    options.ticketBody ??
    "# 08: Skills and next\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n";
  return [
    { program: "git", args: ["rev-parse", "--git-common-dir"], stdout: `${common}\n` },
    { program: "git", args: ["rev-parse", "--verify", "origin/main"], stdout: `${"a".repeat(40)}\n` },
    { program: "git", args: ["ls-tree", "-r", "--name-only", "origin/main"], stdout: `${baseFiles.join("\n")}\n` },
    { program: "git", args: ["show", `origin/main:${TICKET_08}`], stdout: ticketBody },
    {
      program: "gh",
      args: [
        "api",
        "--paginate",
        "--jq",
        "[.[] | {number, head: {ref: .head.ref}}]",
        "repos/r3dlex/superman/pulls?state=open&per_page=100",
      ],
      stdout: `${JSON.stringify(options.openPrs ?? [])}\n`,
    },
  ];
}

test("live claims cannot be stolen even with --reclaim, while stale claims require explicit --reclaim", async () => {
  const { root, common } = claimFixture();
  const host = fakeHost(baseRoutes(common));

  const first = await run(["claim", "08"], { cwd: root, host, env: { PATH: "/bin" }, now: () => NOW });
  expect(first.code, first.stderr).toBe(0);

  const duplicate = await run(["claim", "08"], { cwd: root, host, env: { PATH: "/bin" }, now: () => NOW + 1000 });
  expect(duplicate.code).toBe(1);
  expect(duplicate.stderr).toContain("already claimed");

  const stealLive = await run(["claim", "08", "--reclaim"], {
    cwd: root,
    host,
    env: { PATH: "/bin" },
    now: () => NOW + 2000,
  });
  expect(stealLive.code).toBe(1);
  expect(stealLive.stderr).toContain("live claim");

  // Simulate a dead PID so the existing claim is stale.
  const claimPath = join(common, "superman", "claims", "08.json");
  const record = JSON.parse(readFileSync(claimPath, "utf8")) as Record<string, unknown>;
  record.pid = 999_999;
  writeFileSync(claimPath, JSON.stringify(record));

  const implicitSteal = await run(["claim", "08"], { cwd: root, host, env: { PATH: "/bin" }, now: () => NOW + 3000 });
  expect(implicitSteal.code).toBe(1);
  expect(implicitSteal.stderr).toContain("--reclaim");

  const recovered = await run(["claim", "08", "--reclaim"], {
    cwd: root,
    host,
    env: { PATH: "/bin" },
    now: () => NOW + 4000,
  });
  expect(recovered.code, recovered.stderr).toBe(0);
  const updated = JSON.parse(readFileSync(claimPath, "utf8")) as { pid: number };
  expect(updated.pid).toBe(process.pid);
});

test("claim reserves a brought ticket number only when no base ticket, live claim or open PR holds it", async () => {
  const { root, common } = claimFixture();
  const host = fakeHost(
    baseRoutes(common, {
      baseFiles: [TICKET_08],
      openPrs: [
        { number: 9, head: { ref: "spec/demo-77" } },
        { number: 10, head: { ref: "ticket/other-78" } },
      ],
    }),
  );

  // Non-ticket spec branch does not block brought ticket 77.
  const ok = await run(["claim", "77"], { cwd: root, host, env: { PATH: "/bin" }, now: () => NOW });
  expect(ok.code, ok.stderr).toBe(0);
  const record = JSON.parse(readFileSync(join(common, "superman", "claims", "77.json"), "utf8")) as {
    brought: boolean;
    number: number;
  };
  expect(record).toMatchObject({ brought: true, number: 77 });

  // Open ticket PR blocks brought ticket 78.
  const conflict = await run(["claim", "78"], { cwd: root, host, env: { PATH: "/bin" }, now: () => NOW });
  expect(conflict.code).toBe(1);
  expect(conflict.stderr).toContain("open PR #10");
});

test("claim refuses a ticket already resolved on the merged base", async () => {
  const { root, common } = claimFixture();
  const host = fakeHost(
    baseRoutes(common, {
      ticketBody: "# 08: Done\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n",
    }),
  );
  const result = await run(["claim", "08"], { cwd: root, host, env: { PATH: "/bin" }, now: () => NOW });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("already resolved");
});

test("claim refuses invalid flags and releasing an unclaimed ticket", async () => {
  const { root, common } = claimFixture();
  const host = fakeHost(baseRoutes(common));
  const both = await run(["claim", "08", "--release", "--reclaim"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(both.code).toBe(2);

  const missing = await run(["claim", "08", "--release"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("not claimed");
});
