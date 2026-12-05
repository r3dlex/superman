import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { type ClaimFs, DEFAULT_CLAIM_FS, resolveHolderPid, runClaim } from "../src/claim.ts";
import { run } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import type { Http, HttpRequest } from "../src/identity.ts";
import { claimLiveness, currentHost, parseClaimRecord, parseTicketId, readClaimFile } from "../src/tickets.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const valid = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const machineUserValid = (() => {
  const cfg = JSON.parse(valid) as { identity: { agent: unknown } };
  cfg.identity.agent = { mode: "machine-user", login: "r3dlex-bot" };
  return JSON.stringify(cfg);
})();
const APP_TOKEN = "ghs_installation_token";
const APP_NOW = 1_700_000_000_000;
const EXPECTED_PERMISSIONS = {
  actions: "read",
  checks: "read",
  contents: "write",
  metadata: "read",
  pull_requests: "write",
  statuses: "read",
  workflows: "write",
};
const { privateKey: appPrivateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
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
  writeFileSync(join(repo, "superman.config.json"), machineUserValid);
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
type RecordedCall = { program: string; args: string[]; env: Record<string, string> };

function fakeHostWithCalls(routes: Route[]): { host: ExecHost; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly route: Route;
    constructor(program: string, options: { args: string[]; env?: Record<string, string> }) {
      calls.push({ program, args: options.args, env: options.env ?? {} });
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
  return { host: { Command: FakeCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" }, calls };
}

function fakeHost(routes: Route[]): ExecHost {
  return fakeHostWithCalls(routes).host;
}

function fakeAppHttp(overrides: Record<string, { status?: number; body: unknown }> = {}): Http {
  const all: Record<string, { status?: number; body: unknown }> = {
    "https://api.github.com/app": { body: { id: 123456, slug: "r3dlex-superman-bot" } },
    "https://api.github.com/app/installations?per_page=100": {
      body: [{ id: 99, app_id: 123456, account: { login: "r3dlex" }, permissions: EXPECTED_PERMISSIONS }],
    },
    "https://api.github.com/app/installations/99": {
      body: { id: 99, app_id: 123456, account: { login: "r3dlex" }, permissions: EXPECTED_PERMISSIONS },
    },
    "https://api.github.com/app/installations/99/access_tokens": {
      body: {
        token: APP_TOKEN,
        expires_at: new Date(APP_NOW + 3_600_000).toISOString(),
        permissions: EXPECTED_PERMISSIONS,
      },
    },
    "https://api.github.com/installation/repositories?per_page=100&page=1": {
      body: { total_count: 1, repositories: [{ full_name: "r3dlex/superman" }] },
    },
    ...overrides,
  };
  return async (url: string, _init: HttpRequest) => {
    const route = all[url];
    if (!route) return { status: 404, text: async () => JSON.stringify({ message: "not found" }) };
    return { status: route.status ?? 200, text: async () => JSON.stringify(route.body) };
  };
}

function claimFixture(mode: "machine-user" | "app" = "machine-user") {
  const root = mkdtempSync(join(tmpdir(), "superman-claim-unit-"));
  directories.push(root);
  const common = join(root, ".git");
  mkdirSync(common, { recursive: true });
  writeFileSync(join(root, "superman.config.json"), mode === "app" ? valid : machineUserValid);
  const keyPath = join(root, "app.pem");
  if (mode === "app") {
    writeFileSync(keyPath, appPrivateKey);
    chmodSync(keyPath, 0o600);
  }
  return { root, common, keyPath };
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

test("live, foreign-host, and corrupted claims fail closed on --reclaim", async () => {
  const { root, common } = claimFixture();
  const host = fakeHost(baseRoutes(common));
  const env = { PATH: "/bin", HOSTNAME: "host-a" };

  const first = await run(["claim", "08"], { cwd: root, host, env, now: () => NOW });
  expect(first.code, first.stderr).toBe(0);
  const claimsDir = join(common, "superman", "claims");
  expect(readdirSync(claimsDir)).toEqual(["08.json"]);

  const claimPath = join(claimsDir, "08.json");
  expect(JSON.parse(readFileSync(claimPath, "utf8"))).toMatchObject({
    schema: "superman.claim/1",
    number: 8,
    ticket: TICKET_08,
    brought: false,
    pid: resolveHolderPid(process.ppid, process.pid),
    hostname: "host-a",
    claimedAt: new Date(NOW).toISOString(),
  });

  const stealLive = await run(["claim", "08", "--reclaim"], { cwd: root, host, env, now: () => NOW + 1000 });
  expect(stealLive.code).toBe(1);
  expect(stealLive.stderr).toContain("live claim");

  const foreign = await run(["claim", "08", "--reclaim"], {
    cwd: root,
    host,
    env: { PATH: "/bin", HOSTNAME: "host-b" },
    now: () => NOW + 2000,
  });
  expect(foreign.code).toBe(1);
  expect(foreign.stderr).toContain("cannot be proven stale");
  expect(foreign.stderr).toContain("on host-a");
  expect(foreign.stderr).toContain(new Date(NOW).toISOString());

  writeFileSync(claimPath, "{corrupt");
  const corrupt = await run(["claim", "08", "--reclaim"], { cwd: root, host, env, now: () => NOW + 3000 });
  expect(corrupt.code).toBe(1);
  expect(corrupt.stderr).toContain("cannot be proven stale");
  expect(corrupt.stderr).toContain("an unreadable claim record");
});

test("dead same-host claims require explicit --reclaim, clean temporary files, and release cleanly", async () => {
  const { root, common } = claimFixture();
  const host = fakeHost(baseRoutes(common));
  const env = { PATH: "/bin", HOSTNAME: "host-a" };
  const claimsDir = join(common, "superman", "claims");
  const claimPath = join(claimsDir, "08.json");

  expect((await run(["claim", "08"], { cwd: root, host, env, now: () => NOW })).code).toBe(0);
  const saved = JSON.parse(readFileSync(claimPath, "utf8")) as Record<string, unknown>;
  saved.pid = deadPid();
  writeFileSync(claimPath, JSON.stringify(saved));

  const implicit = await run(["claim", "08"], { cwd: root, host, env, now: () => NOW + 4000 });
  expect(implicit.code).toBe(1);
  expect(implicit.stderr).toContain("--reclaim");
  expect(implicit.stderr).toContain(`pid ${String(saved.pid)} on host-a`);

  const recovered = await run(["claim", "08", "--reclaim"], { cwd: root, host, env, now: () => NOW + 5000 });
  expect(recovered.code, recovered.stderr).toBe(0);
  expect(readdirSync(claimsDir)).toEqual(["08.json"]);

  const released = await run(["claim", "08", "--release"], { cwd: root, host, env });
  expect(released).toEqual({ code: 0, stdout: "claim: released ticket 08\n", stderr: "" });
  expect(existsSync(claimPath)).toBe(false);
});

test("claim reserves a brought ticket number only when no base ticket or open PR holds it", async () => {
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
  const env = { PATH: "/bin", HOSTNAME: "host-a" };

  const ok = await run(["claim", "77"], { cwd: root, host, env, now: () => NOW });
  expect(ok.code, ok.stderr).toBe(0);
  expect(JSON.parse(readFileSync(join(common, "superman", "claims", "77.json"), "utf8"))).toMatchObject({
    brought: true,
    number: 77,
    ticket: "77",
  });

  const conflict = await run(["claim", "78"], { cwd: root, host, env, now: () => NOW });
  expect(conflict.code).toBe(1);
  expect(conflict.stderr).toContain("open PR #10");
});

test("claim validates base and brought ticket paths including leading ./ normalization", async () => {
  const { root, common } = claimFixture();
  const host = fakeHost(baseRoutes(common, { baseFiles: [TICKET_08] }));
  const env = { PATH: "/bin", HOSTNAME: "host-a" };

  const wrongPath = await run(["claim", ".scratch/superman-v0/issues/08-other-bug.md"], { cwd: root, host, env });
  expect(wrongPath.code).toBe(1);
  expect(wrongPath.stderr).toContain(`already exists on base as ${TICKET_08}`);

  const midDotSlash = await run(["claim", ".scratch/superman-v0/./issues/08-pinned-pocock-skills-and-next.md"], {
    cwd: root,
    host,
    env,
  });
  expect(midDotSlash.code).toBe(1);
  expect(midDotSlash.stderr).toContain(`already exists on base as ${TICKET_08}`);

  const broughtByPath = await run(["claim", ".scratch/superman-v0/issues/79-brought.md"], { cwd: root, host, env });
  expect(broughtByPath.code, broughtByPath.stderr).toBe(0);
  const broughtRecord = JSON.parse(readFileSync(join(common, "superman", "claims", "79.json"), "utf8")) as {
    brought: boolean;
    ticket: string;
    claimedAt: string;
  };
  expect(broughtRecord.brought).toBe(true);
  expect(broughtRecord.ticket).toBe("79");
  expect(Number.isNaN(Date.parse(broughtRecord.claimedAt))).toBe(false);

  const exactPath = await run(["claim", `./${TICKET_08}`], { cwd: root, host, env, now: () => NOW });
  expect(exactPath.code, exactPath.stderr).toBe(0);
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

test("claim rejects ambiguous multi-spec ticket numbers unless a path disambiguates them, and handles config/host/rethrow errors", async () => {
  const emptyDir = mkdtempSync(join(tmpdir(), "superman-claim-noconfig-"));
  directories.push(emptyDir);
  const { root, common } = claimFixture();
  const emptyHost = fakeHost([]);
  const missingCfg = await runClaim({ cwd: emptyDir, host: emptyHost, ticket: "08" });
  expect(missingCfg.code).toBe(2);
  expect(missingCfg.stderr).toContain("superman.config.json");
  expect(await runClaim({ cwd: root, ticket: "08" })).toEqual({ code: 2, stdout: "", stderr: "claim: no exec host\n" });

  const throwingHost: ExecHost = {
    Command: class {
      constructor() {
        throw new Error("boom-claim");
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
  };
  await expect(runClaim({ cwd: root, host: throwingHost, ticket: "08" })).rejects.toThrow("boom-claim");

  const pathA = ".scratch/spec-a/issues/08-a.md";
  const pathB = ".scratch/spec-b/issues/08-b.md";
  const body = "# 08: Spec\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n";
  const host = fakeHost([
    { program: "git", args: ["rev-parse", "--git-common-dir"], stdout: `${common}\n` },
    { program: "git", args: ["rev-parse", "--verify", "origin/main"], stdout: `${"a".repeat(40)}\n` },
    { program: "git", args: ["ls-tree", "-r", "--name-only", "origin/main"], stdout: `${pathA}\n${pathB}\n` },
    { program: "git", args: ["show", `origin/main:${pathA}`], stdout: body },
    { program: "git", args: ["show", `origin/main:${pathB}`], stdout: body },
    {
      program: "gh",
      args: [
        "api",
        "--paginate",
        "--jq",
        "[.[] | {number, head: {ref: .head.ref}}]",
        "repos/r3dlex/superman/pulls?state=open&per_page=100",
      ],
      stdout: "[]\n",
    },
  ]);

  const ambiguous = await runClaim({ cwd: root, host, env: { PATH: "/bin", HOSTNAME: "host-a" }, ticket: "08" });
  expect(ambiguous.code).toBe(1);
  expect(ambiguous.stderr).toContain(`ambiguous across specs: ${pathA}, ${pathB}`);

  const disambiguated = await runClaim({ cwd: root, host, env: { PATH: "/bin", HOSTNAME: "host-a" }, ticket: pathA });
  expect(disambiguated.code, disambiguated.stderr).toBe(0);
});

function errno(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

function staleClaimFixture() {
  const { root, common } = claimFixture();
  const host = fakeHost(baseRoutes(common));
  const env = { PATH: "/bin", HOSTNAME: "host-a" };
  const claimsDir = join(common, "superman", "claims");
  const claimPath = join(claimsDir, "08.json");
  const staleRecord = {
    schema: "superman.claim/1",
    number: 8,
    ticket: TICKET_08,
    brought: false,
    worktree: root,
    pid: deadPid(),
    hostname: "host-a",
    claimedAt: new Date(NOW).toISOString(),
  };
  const freshText = `${JSON.stringify({ ...staleRecord, pid: process.pid, claimedAt: new Date(NOW + 9999).toISOString() }, null, 2)}\n`;
  const resetStale = () => {
    mkdirSync(claimsDir, { recursive: true });
    writeFileSync(claimPath, `${JSON.stringify(staleRecord, null, 2)}\n`);
  };
  return { root, host, env, claimsDir, claimPath, freshText, resetStale };
}

test("claim surfaces non-EEXIST write/release/reclaim-lock errors with exit 2 and lock contention with exit 1", async () => {
  const { root, host, env, claimPath, resetStale } = staleClaimFixture();

  const writeFail = await runClaim({
    cwd: root,
    host,
    env,
    ticket: "08",
    fs: {
      ...DEFAULT_CLAIM_FS,
      writeExclusive() {
        throw errno("EACCES", "permission denied");
      },
    },
  });
  expect(writeFail.code).toBe(2);
  expect(writeFail.stderr).toContain("cannot write claim file: permission denied");

  const releaseFail = await runClaim({
    cwd: root,
    host,
    env,
    ticket: "08",
    release: true,
    fs: {
      ...DEFAULT_CLAIM_FS,
      unlink() {
        throw errno("EPERM", "cannot unlink");
      },
    },
  });
  expect(releaseFail.code).toBe(2);
  expect(releaseFail.stderr).toContain("cannot release ticket 08: cannot unlink");

  resetStale();
  const lockPath = `${claimPath}.reclaim.lock`;
  writeFileSync(lockPath, "");
  const lockBusy = await runClaim({ cwd: root, host, env, ticket: "08", reclaim: true, now: () => NOW });
  expect(lockBusy.code).toBe(1);
  expect(lockBusy.stderr).toContain("already being reclaimed by another worker");
  rmSync(lockPath);

  const lockFailFs: ClaimFs = {
    ...DEFAULT_CLAIM_FS,
    writeExclusive(path: string, content: string) {
      if (path.endsWith(".reclaim.lock")) throw errno("ENOSPC", "disk full");
      DEFAULT_CLAIM_FS.writeExclusive(path, content);
    },
  };
  const lockFail = await runClaim({
    cwd: root,
    host,
    env,
    ticket: "08",
    reclaim: true,
    now: () => NOW,
    fs: lockFailFs,
  });
  expect(lockFail.code).toBe(2);
  expect(lockFail.stderr).toContain("cannot lock reclaim for ticket 08: disk full");
});

test("reclaim handles readUtf8 ENOENT races and EACCES unreadable claim errors", async () => {
  const { root, host, env, resetStale } = staleClaimFixture();

  resetStale();
  const readEnoent = await runClaim({
    cwd: root,
    host,
    env,
    ticket: "08",
    reclaim: true,
    now: () => NOW + 1,
    fs: {
      ...DEFAULT_CLAIM_FS,
      readUtf8(path: string) {
        DEFAULT_CLAIM_FS.unlink(path);
        throw errno("ENOENT", "gone");
      },
    },
  });
  expect(readEnoent.code, readEnoent.stderr).toBe(0);

  resetStale();
  const readFail = await runClaim({
    cwd: root,
    host,
    env,
    ticket: "08",
    reclaim: true,
    now: () => NOW + 2,
    fs: {
      ...DEFAULT_CLAIM_FS,
      readUtf8() {
        throw errno("EACCES", "unreadable");
      },
    },
  });
  expect(readFail.code).toBe(1);
  expect(readFail.stderr).toContain("claim is unreadable; release it explicitly with --release");
});

test("reclaim handles rename ENOENT races and non-ENOENT rename errors", async () => {
  const { root, host, env, resetStale } = staleClaimFixture();

  resetStale();
  const renameEnoent = await runClaim({
    cwd: root,
    host,
    env,
    ticket: "08",
    reclaim: true,
    now: () => NOW + 3,
    fs: {
      ...DEFAULT_CLAIM_FS,
      rename(oldPath: string) {
        DEFAULT_CLAIM_FS.unlink(oldPath);
        throw errno("ENOENT", "gone");
      },
    },
  });
  expect(renameEnoent.code, renameEnoent.stderr).toBe(0);

  resetStale();
  const renameFail = await runClaim({
    cwd: root,
    host,
    env,
    ticket: "08",
    reclaim: true,
    now: () => NOW + 4,
    fs: {
      ...DEFAULT_CLAIM_FS,
      rename() {
        throw errno("EACCES", "rename denied");
      },
    },
  });
  expect(renameFail.code).toBe(2);
  expect(renameFail.stderr).toContain("cannot reclaim ticket 08: rename denied");
});

test("reclaim restores a concurrent winner on rawAfter mismatch and fails if another worker wins final link", async () => {
  const { root, host, env, claimsDir, claimPath, freshText, resetStale } = staleClaimFixture();

  resetStale();
  let writeCalls = 0;
  const swapped = await runClaim({
    cwd: root,
    host,
    env,
    ticket: "08",
    reclaim: true,
    now: () => NOW + 5,
    fs: {
      ...DEFAULT_CLAIM_FS,
      writeExclusive(path: string, content: string) {
        writeCalls += 1;
        DEFAULT_CLAIM_FS.writeExclusive(path, content);
      },
      rename(oldPath: string, newPath: string) {
        writeFileSync(oldPath, freshText);
        DEFAULT_CLAIM_FS.rename(oldPath, newPath);
      },
    },
  });
  expect(swapped.code).toBe(1);
  expect(writeCalls).toBe(2);
  expect(swapped.stderr).toContain(`already claimed by pid ${process.pid} on host-a`);
  expect(readFileSync(claimPath, "utf8")).toBe(freshText);
  expect(readdirSync(claimsDir)).toEqual(["08.json"]);

  resetStale();
  let linkCalls = 0;
  const secondRace = await runClaim({
    cwd: root,
    host,
    env,
    ticket: "08",
    reclaim: true,
    now: () => NOW + 6,
    fs: {
      ...DEFAULT_CLAIM_FS,
      link(existingPath: string, newPath: string) {
        linkCalls += 1;
        if (linkCalls === 2) writeFileSync(newPath, freshText);
        DEFAULT_CLAIM_FS.link(existingPath, newPath);
      },
    },
  });
  expect(secondRace.code).toBe(1);
  expect(secondRace.stderr).toContain(`already claimed by pid ${process.pid} on host-a`);
});

test("ticket and host helpers validate holder pid, ticket IDs, host fallbacks, and EPERM liveness", () => {
  expect(resolveHolderPid(42, 99)).toBe(42);
  expect(resolveHolderPid(1, 99)).toBe(99);
  expect(resolveHolderPid(0, 99)).toBe(99);

  expect(parseTicketId("01")).toBe(1);
  expect(parseTicketId("00")).toBeUndefined();
  expect(parseTicketId("abc")).toBeUndefined();
  expect(parseTicketId("x08-foo")).toBeUndefined();

  expect(currentHost({ HOSTNAME: "h1" })).toBe("h1");
  expect(currentHost({ COMPUTERNAME: "c1" })).toBe("c1");
  expect(currentHost({})).toBe(hostname());
  expect(
    currentHost({}, () => {
      throw new Error("NotCapable");
    }),
  ).toBe("local");

  const validRecord = {
    schema: "superman.claim/1" as const,
    number: 1,
    ticket: TICKET_08,
    brought: false,
    worktree: "/tmp/wt",
    pid: 1,
    hostname: "h1",
    claimedAt: new Date(NOW).toISOString(),
  };
  expect(claimLiveness(undefined, { HOSTNAME: "h1" })).toBe("unknown");
  expect(
    claimLiveness(validRecord, { HOSTNAME: "h1" }, () => {
      throw errno("EPERM", "denied");
    }),
  ).toBe("live");
  expect(
    claimLiveness(validRecord, { HOSTNAME: "h1" }, () => {
      throw errno("ESRCH", "missing");
    }),
  ).toBe("stale");
});

test("parseClaimRecord and readClaimFile validate every field and tolerate missing/unreadable files", () => {
  const validRecord = {
    schema: "superman.claim/1" as const,
    number: 1,
    ticket: TICKET_08,
    brought: false,
    worktree: "/tmp/wt",
    pid: 1,
    hostname: "h1",
    claimedAt: new Date(NOW).toISOString(),
  };
  expect(parseClaimRecord(JSON.stringify(validRecord))).toEqual(validRecord);
  expect(parseClaimRecord("{bad")).toBeUndefined();
  expect(parseClaimRecord("null")).toBeUndefined();

  const invalidCases: Record<string, unknown>[] = [
    { ...validRecord, schema: "wrong" },
    { ...validRecord, number: "1" },
    { ...validRecord, number: 1.5 },
    { ...validRecord, number: 0 },
    { ...validRecord, ticket: 8 },
    { ...validRecord, brought: "false" },
    { ...validRecord, worktree: 8 },
    { ...validRecord, pid: "1" },
    { ...validRecord, pid: 1.5 },
    { ...validRecord, pid: 0 },
    { ...validRecord, hostname: 8 },
    { ...validRecord, hostname: "" },
    { ...validRecord, claimedAt: 8 },
  ];
  for (const invalid of invalidCases) {
    expect(parseClaimRecord(JSON.stringify(invalid)), JSON.stringify(invalid)).toBeUndefined();
  }

  const tempDir = mkdtempSync(join(tmpdir(), "superman-read-claim-"));
  directories.push(tempDir);
  expect(readClaimFile(join(tempDir, "missing.json"))).toBeUndefined();
  expect(readClaimFile(tempDir)).toBeUndefined();
  const validPath = join(tempDir, "01.json");
  writeFileSync(validPath, JSON.stringify(validRecord));
  expect(readClaimFile(validPath)).toEqual(validRecord);
});

test("claim mints App installation token in app mode, passes GH_TOKEN to gh api, and fails closed on IdentityError", async () => {
  const { root, common, keyPath } = claimFixture("app");
  const routes = baseRoutes(common);
  const claimPath = join(common, "superman", "claims", "08.json");

  // Missing SUPERMAN_APP_KEY_PATH fails closed with exit 1, no gh call, no claim file.
  const missingHost = fakeHostWithCalls(routes);
  const missing = await run(["claim", "08"], {
    cwd: root,
    host: missingHost.host,
    env: { PATH: "/bin", HOSTNAME: "host-a" },
    http: fakeAppHttp(),
    now: () => APP_NOW,
  });
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("SUPERMAN_APP_KEY_PATH");
  expect(missingHost.calls.filter((call) => call.program === "gh")).toHaveLength(0);
  expect(existsSync(claimPath)).toBe(false);

  // GitHub API 500 fails closed with exit 2, no gh call, no claim file.
  const failHost = fakeHostWithCalls(routes);
  const apiFail = await run(["claim", "08"], {
    cwd: root,
    host: failHost.host,
    env: { PATH: "/bin", HOSTNAME: "host-a", SUPERMAN_APP_KEY_PATH: keyPath },
    http: fakeAppHttp({ "https://api.github.com/app": { status: 500, body: { message: "boom" } } }),
    now: () => APP_NOW,
  });
  expect(apiFail.code).toBe(2);
  expect(apiFail.stderr).toContain("500");
  expect(failHost.calls.filter((call) => call.program === "gh")).toHaveLength(0);
  expect(existsSync(claimPath)).toBe(false);

  // Valid App key + HTTP mock mints installation token and passes GH_TOKEN to gh api.
  const okHost = fakeHostWithCalls(routes);
  const ok = await run(["claim", "08"], {
    cwd: root,
    host: okHost.host,
    env: { PATH: "/bin", HOSTNAME: "host-a", SUPERMAN_APP_KEY_PATH: keyPath },
    http: fakeAppHttp(),
    now: () => APP_NOW,
  });
  expect(ok.code, ok.stderr).toBe(0);
  expect(okHost.calls.find((call) => call.program === "gh")?.env.GH_TOKEN).toBe(APP_TOKEN);
  expect(existsSync(claimPath)).toBe(true);
});

test("claim describes holder via injected ClaimFs.readUtf8 without bypassing ClaimFs", async () => {
  const { root, common } = claimFixture();
  const host = fakeHost(baseRoutes(common));
  const env = { PATH: "/bin", HOSTNAME: "host-a" };
  const virtualRecord = {
    schema: "superman.claim/1",
    number: 8,
    ticket: TICKET_08,
    brought: false,
    worktree: "/virtual/worktree",
    pid: 43210,
    hostname: "virtual-host",
    claimedAt: "2026-12-05T12:00:00.000Z",
  };
  const virtualFs: ClaimFs = {
    ...DEFAULT_CLAIM_FS,
    link() {
      throw errno("EEXIST", "already exists");
    },
    readUtf8() {
      return JSON.stringify(virtualRecord);
    },
  };
  const virtualConflict = await runClaim({ cwd: root, host, env, ticket: "08", fs: virtualFs });
  expect(virtualConflict.code).toBe(1);
  expect(virtualConflict.stderr).toContain("pid 43210 on virtual-host (/virtual/worktree)");

  const unreadableFs: ClaimFs = {
    ...DEFAULT_CLAIM_FS,
    link() {
      throw errno("EEXIST", "already exists");
    },
    readUtf8() {
      throw errno("ENOENT", "disappeared");
    },
  };
  const unreadableConflict = await runClaim({ cwd: root, host, env, ticket: "08", fs: unreadableFs });
  expect(unreadableConflict.code).toBe(1);
  expect(unreadableConflict.stderr).toContain("an unreadable claim record");
});

test("claim scopes open-PR conflict checks by spec slug when the base ticket slug is known", async () => {
  const { root, common } = claimFixture();
  const pathA = ".scratch/spec-a/issues/08-a.md";
  const pathB = ".scratch/spec-b/issues/08-b.md";
  const body = "# 08: Spec\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n";
  const host = fakeHost([
    { program: "git", args: ["rev-parse", "--git-common-dir"], stdout: `${common}\n` },
    { program: "git", args: ["rev-parse", "--verify", "origin/main"], stdout: `${"a".repeat(40)}\n` },
    { program: "git", args: ["ls-tree", "-r", "--name-only", "origin/main"], stdout: `${pathA}\n${pathB}\n` },
    { program: "git", args: ["show", `origin/main:${pathA}`], stdout: body },
    { program: "git", args: ["show", `origin/main:${pathB}`], stdout: body },
    {
      program: "gh",
      args: [
        "api",
        "--paginate",
        "--jq",
        "[.[] | {number, head: {ref: .head.ref}}]",
        "repos/r3dlex/superman/pulls?state=open&per_page=100",
      ],
      stdout: `${JSON.stringify([{ number: 88, head: { ref: "ticket/spec-b-08" } }])}\n`,
    },
  ]);

  const blockedB = await runClaim({ cwd: root, host, env: { PATH: "/bin", HOSTNAME: "host-a" }, ticket: pathB });
  expect(blockedB.code).toBe(1);
  expect(blockedB.stderr).toContain("open PR #88 (ticket/spec-b-08)");

  const allowedA = await runClaim({ cwd: root, host, env: { PATH: "/bin", HOSTNAME: "host-a" }, ticket: pathA });
  expect(allowedA.code, allowedA.stderr).toBe(0);
});
