import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const valid = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const assets = JSON.parse(readFileSync(new URL("../.superman/ci/tool-assets.json", import.meta.url), "utf8")) as {
  deno: { version: string };
};
const NOW = 1_764_846_000_000;
const TICKET_08 = ".scratch/superman-v0/issues/08-pinned-pocock-skills-and-next.md";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
}

function pinnedDeno(): string {
  const deno = process.env.SUPERMAN_DENO_BIN || "deno";
  const output = execFileSync(deno, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const version = /^deno\s+(\S+)/mu.exec(output)?.[1];
  if (version !== assets.deno.version) {
    throw new Error(`tool error: expected pinned Deno ${assets.deno.version}, got ${version ?? "missing"}`);
  }
  return deno;
}

function deadPid(): number {
  const raw = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const pid = Number(raw);
  try {
    process.kill(pid, 0);
    throw new Error(`expected exited child pid ${pid} to be dead`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  return pid;
}

function spawnAsync(
  program: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(program, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`tool error: ${program} timed out`));
    }, options.timeoutMs ?? 15_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (stderr.startsWith("error: ") || stderr.includes("Deno has panicked")) {
        reject(new Error(`tool error: deno runtime failure: ${stderr}`));
        return;
      }
      resolvePromise({ code, stdout, stderr });
    });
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

function denoClaimArgs(ticket: string, extra: string[] = []): string[] {
  const entry = fileURLToPath(new URL("../src/main.ts", import.meta.url));
  return [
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
    ticket,
    ...extra,
  ];
}

test("two concurrent claim processes across main and linked worktree yield one winner and protect live claims from --reclaim", async () => {
  const { root, repo, worktree, bin } = createWorktreeRaceFixture();
  expect(statSync(join(worktree, ".git")).isFile()).toBe(true);

  const deno = pinnedDeno();
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    HOME: root,
    HOSTNAME: "fixture-host",
    TMPDIR: root,
    DENO_DIR: join(root, "deno-dir"),
    NO_COLOR: "1",
    DENO_NO_UPDATE_CHECK: "1",
    DENO_NO_PACKAGE_JSON: "1",
  };
  const denoArgs = denoClaimArgs("08");
  const outcomes = await Promise.all([
    spawnAsync(deno, denoArgs, { cwd: repo, env }),
    spawnAsync(deno, denoArgs, { cwd: worktree, env }),
  ]);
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

  const stealLive = await spawnAsync(deno, denoClaimArgs("08", ["--reclaim"]), { cwd: worktree, env });
  expect(stealLive.code, stealLive.stderr).toBe(1);
  expect(stealLive.stderr).toContain("live claim");

  const released = await spawnAsync(deno, denoClaimArgs("08", ["--release"]), { cwd: worktree, env });
  expect(released.code, released.stderr).toBe(0);
  expect(existsSync(claimFile)).toBe(false);
});

type Route = { program: string; args?: string[]; stdout?: string; stderr?: string; code?: number };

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
          (entry.args === undefined || entry.args.join("\u0000") === options.args.join("\u0000")),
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
    { program: "git", args: ["show", `origin/main:${baseFiles[0] ?? TICKET_08}`], stdout: ticketBody },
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

test("live, foreign-host, and corrupted claims fail closed on --reclaim, while dead same-host claims require explicit --reclaim", async () => {
  const { root, common } = claimFixture();
  const host = fakeHost(baseRoutes(common));
  const env = { PATH: "/bin", HOSTNAME: "host-a" };

  const first = await run(["claim", "08"], { cwd: root, host, env, now: () => NOW });
  expect(first.code, first.stderr).toBe(0);

  const stealLive = await run(["claim", "08", "--reclaim"], { cwd: root, host, env, now: () => NOW + 1000 });
  expect(stealLive.code).toBe(1);
  expect(stealLive.stderr).toContain("live claim");

  // Foreign host fails closed on --reclaim instead of stealing.
  const foreign = await run(["claim", "08", "--reclaim"], {
    cwd: root,
    host,
    env: { PATH: "/bin", HOSTNAME: "host-b" },
    now: () => NOW + 2000,
  });
  expect(foreign.code).toBe(1);
  expect(foreign.stderr).toContain("cannot be proven stale");

  // Corrupted claim file fails closed on --reclaim (requires explicit --release).
  const claimPath = join(common, "superman", "claims", "08.json");
  const saved = JSON.parse(readFileSync(claimPath, "utf8")) as Record<string, unknown>;
  writeFileSync(claimPath, "{corrupt");
  const corrupt = await run(["claim", "08", "--reclaim"], { cwd: root, host, env, now: () => NOW + 3000 });
  expect(corrupt.code).toBe(1);
  expect(corrupt.stderr).toContain("cannot be proven stale");

  // Dead PID on same host cannot be implicitly stolen, only explicitly reclaimed.
  saved.pid = deadPid();
  writeFileSync(claimPath, JSON.stringify(saved));
  const implicit = await run(["claim", "08"], { cwd: root, host, env, now: () => NOW + 4000 });
  expect(implicit.code).toBe(1);
  expect(implicit.stderr).toContain("--reclaim");

  const recovered = await run(["claim", "08", "--reclaim"], { cwd: root, host, env, now: () => NOW + 5000 });
  expect(recovered.code, recovered.stderr).toBe(0);
});

test("claim reserves a brought ticket number only when no base ticket, live claim, or open PR holds it", async () => {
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

  const ok = await run(["claim", "77"], { cwd: root, host, env: { PATH: "/bin", HOSTNAME: "host-a" }, now: () => NOW });
  expect(ok.code, ok.stderr).toBe(0);
  const record = JSON.parse(readFileSync(join(common, "superman", "claims", "77.json"), "utf8")) as {
    brought: boolean;
    number: number;
  };
  expect(record).toMatchObject({ brought: true, number: 77 });

  const conflict = await run(["claim", "78"], {
    cwd: root,
    host,
    env: { PATH: "/bin", HOSTNAME: "host-a" },
    now: () => NOW,
  });
  expect(conflict.code).toBe(1);
  expect(conflict.stderr).toContain("open PR #10");

  // Passing a brought-ticket path whose number already exists on base is refused.
  const wrongPath = await run(["claim", ".scratch/superman-v0/issues/08-other-bug.md"], {
    cwd: root,
    host,
    env: { PATH: "/bin", HOSTNAME: "host-a" },
    now: () => NOW,
  });
  expect(wrongPath.code).toBe(1);
  expect(wrongPath.stderr).toContain("already exists on base");
});

test("claim refuses resolved, post-v0, zero ticket numbers, invalid flags, and releasing unclaimed tickets", async () => {
  const { root, common } = claimFixture();
  const resolvedHost = fakeHost(
    baseRoutes(common, {
      ticketBody: "# 08: Done\n\nBlocked by: None\n\nStatus: resolved\n",
    }),
  );
  const resolved = await run(["claim", "08"], { cwd: root, host: resolvedHost, env: { PATH: "/bin" } });
  expect(resolved.code).toBe(1);
  expect(resolved.stderr).toContain("already resolved");

  const postV0Host = fakeHost(
    baseRoutes(common, {
      baseFiles: [".scratch/superman-v0/issues/25-go-provider.md"],
      ticketBody: "# 25: Go\n\n**Blocked by:** None\n\n**Status:** post-v0\n",
    }),
  );
  const postV0 = await run(["claim", "25"], { cwd: root, host: postV0Host, env: { PATH: "/bin" } });
  expect(postV0.code).toBe(1);
  expect(postV0.stderr).toContain("post-v0");

  const zero = await run(["claim", "00"], { cwd: root, host: resolvedHost, env: { PATH: "/bin" } });
  expect(zero.code).toBe(1);
  expect(zero.stderr).toContain("not a ticket number");

  const both = await run(["claim", "08", "--release", "--reclaim"], {
    cwd: root,
    host: resolvedHost,
    env: { PATH: "/bin" },
  });
  expect(both.code).toBe(2);

  const missing = await run(["claim", "08", "--release"], { cwd: root, host: resolvedHost, env: { PATH: "/bin" } });
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("not claimed");
});
