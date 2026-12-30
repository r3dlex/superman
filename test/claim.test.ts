import { execFileSync, spawn } from "node:child_process";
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
import { afterEach, expect, test, vi } from "vitest";
import { type ClaimFs, DEFAULT_CLAIM_FS, resolveHolderPid, runClaim } from "../src/claim.ts";
import { claimLiveness, currentHost, parseClaimRecord, parseReclaimLock, readClaimFile } from "../src/claimRecord.ts";
import { run } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import { parseTicketId } from "../src/tickets.ts";
import {
  APP_NOW,
  APP_PRIVATE_KEY,
  APP_TOKEN,
  fakeAppHttp,
  fakeHost,
  fakeHostWithCalls,
  lsTreeZ,
  MACHINE_USER_CONFIG,
  type Route,
  VALID_CONFIG,
} from "./support/forgeFixture.ts";
import { createDelayedExecutable, readRecordedPidDead } from "./support/git.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const assets = JSON.parse(readFileSync(new URL("../.superman/ci/tool-assets.json", import.meta.url), "utf8")) as {
  deno: { version: string };
};
const NOW = 1_764_846_000_000;
const TICKET_08 = ".scratch/superman-v0/issues/08-pinned-pocock-skills-and-next.md";
const CLAIM_08_FILE = "superman-v0--08.json";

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
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs ?? 120_000);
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
      if (timedOut) {
        reject(new Error(`tool error: ${program} timed out`));
        return;
      }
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
  writeFileSync(join(repo, "superman.config.json"), MACHINE_USER_CONFIG);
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
  const claimFile = join(resolvedCommon, "superman", "claims", CLAIM_08_FILE);
  expect(existsSync(claimFile)).toBe(true);

  const stealLive = await spawnAsync(deno, denoClaimArgs("08", ["--reclaim"]), { cwd: worktree, env });
  expect(stealLive.code, stealLive.stderr).toBe(1);
  expect(stealLive.stderr).toContain("live claim");

  const released = await spawnAsync(deno, denoClaimArgs("08", ["--release"]), { cwd: worktree, env });
  expect(released.code, released.stderr).toBe(0);
  expect(existsSync(claimFile)).toBe(false);
});

function claimFixture(mode: "machine-user" | "app" = "machine-user") {
  const root = mkdtempSync(join(tmpdir(), "superman-claim-unit-"));
  directories.push(root);
  const common = join(root, ".git");
  mkdirSync(common, { recursive: true });
  writeFileSync(join(root, "superman.config.json"), mode === "app" ? VALID_CONFIG : MACHINE_USER_CONFIG);
  const keyPath = join(root, "app.pem");
  if (mode === "app") {
    writeFileSync(keyPath, APP_PRIVATE_KEY);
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
    { program: "git", args: ["ls-tree", "-r", "-z", "origin/main"], stdout: lsTreeZ(baseFiles) },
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
  expect(readdirSync(claimsDir)).toEqual([CLAIM_08_FILE]);

  const claimPath = join(claimsDir, CLAIM_08_FILE);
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
  const claimPath = join(claimsDir, CLAIM_08_FILE);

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
  expect(readdirSync(claimsDir)).toEqual([CLAIM_08_FILE]);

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

  const wrongBasename = await run(["claim", "08-new-bugfix.md"], { cwd: root, host, env });
  expect(wrongBasename.code).toBe(1);
  expect(wrongBasename.stderr).toContain(`already exists on base as ${TICKET_08}`);

  const dotWrongBasename = await run(["claim", "./08-new-bugfix.md"], { cwd: root, host, env });
  expect(dotWrongBasename.code).toBe(1);
  expect(dotWrongBasename.stderr).toContain(`already exists on base as ${TICKET_08}`);

  const trailingDigitsName = await run(["claim", "08-01"], { cwd: root, host, env });
  expect(trailingDigitsName.code).toBe(1);
  expect(trailingDigitsName.stderr).toContain(`already exists on base as ${TICKET_08}`);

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
  expect(
    (await run(["claim", ".scratch/superman-v0/issues/79-brought.md", "--release"], { cwd: root, host, env })).code,
  ).toBe(0);
  expect(existsSync(join(common, "superman", "claims", "79.json"))).toBe(false);

  const exactBasename = await run(["claim", "08-pinned-pocock-skills-and-next.md"], {
    cwd: root,
    host,
    env,
    now: () => NOW,
  });
  expect(exactBasename.code, exactBasename.stderr).toBe(0);
  expect(
    (await run(["claim", "08-pinned-pocock-skills-and-next.md", "--release"], { cwd: root, host, env })).code,
  ).toBe(0);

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
  expect(postV0.stderr).toBe("claim: ticket 25 is post-v0 on origin/main\n");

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
    { program: "git", args: ["ls-tree", "-r", "-z", "origin/main"], stdout: lsTreeZ([pathA, pathB]) },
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
  const claimPath = join(claimsDir, CLAIM_08_FILE);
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
  writeFileSync(
    lockPath,
    JSON.stringify({ pid: process.pid, hostname: "host-a", createdAt: new Date(NOW).toISOString() }),
  );
  const lockBusy = await runClaim({ cwd: root, host, env, ticket: "08", reclaim: true, now: () => NOW });
  expect(lockBusy.code).toBe(1);
  expect(lockBusy.stderr).toContain("already being reclaimed or released");
  const releaseBusy = await runClaim({ cwd: root, host, env, ticket: "08", release: true, now: () => NOW });
  expect(releaseBusy.code).toBe(1);
  expect(releaseBusy.stderr).toContain("already being reclaimed or released");
  rmSync(lockPath);

  const lockFailFs: ClaimFs = {
    ...DEFAULT_CLAIM_FS,
    writeExclusive(path: string, content: string) {
      if (path.includes(".reclaim.lock")) throw errno("ENOSPC", "disk full");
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
  expect(readdirSync(claimsDir)).toEqual([CLAIM_08_FILE]);

  resetStale();
  let claimLinkCalls = 0;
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
        if (newPath === claimPath) {
          claimLinkCalls += 1;
          if (claimLinkCalls === 2) writeFileSync(newPath, freshText);
        }
        DEFAULT_CLAIM_FS.link(existingPath, newPath);
      },
    },
  });
  expect(secondRace.code).toBe(1);
  expect(secondRace.stderr).toContain(`already claimed by pid ${process.pid} on host-a`);
});

test("a newer claim another worker places while the stale one is moved aside stays, and reclaim reports it as already claimed", async () => {
  const { root, host, env, claimsDir, claimPath, freshText, resetStale } = staleClaimFixture();
  resetStale();
  const otherText = freshText.replace('"hostname": "host-a"', '"hostname": "host-b"');
  const raced = await runClaim({
    cwd: root,
    host,
    env,
    ticket: "08",
    reclaim: true,
    now: () => NOW + 7,
    fs: {
      ...DEFAULT_CLAIM_FS,
      rename(oldPath: string, newPath: string) {
        writeFileSync(oldPath, freshText);
        DEFAULT_CLAIM_FS.rename(oldPath, newPath);
        writeFileSync(oldPath, otherText);
      },
    },
  });
  expect(raced.code).toBe(1);
  expect(raced.stderr).toContain(`already claimed by pid ${process.pid} on host-b`);
  expect(readFileSync(claimPath, "utf8")).toBe(otherText);
  expect(readdirSync(claimsDir)).toEqual([CLAIM_08_FILE]);
});

test("ticket and host helpers validate holder pid, ticket IDs, host fallbacks, and EPERM liveness", () => {
  expect(resolveHolderPid(42, 99)).toBe(42);
  expect(resolveHolderPid(1, 99)).toBe(99);
  expect(resolveHolderPid(0, 99)).toBe(99);

  expect(parseTicketId("01")).toBe(1);
  expect(parseTicketId("9007199254740991")).toBe(Number.MAX_SAFE_INTEGER);
  expect(parseTicketId("9007199254740992")).toBeUndefined();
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
    { ...validRecord, number: 9007199254740992 },
    { ...validRecord, ticket: 8 },
    { ...validRecord, brought: "false" },
    { ...validRecord, worktree: 8 },
    { ...validRecord, pid: "1" },
    { ...validRecord, pid: 1.5 },
    { ...validRecord, pid: 0 },
    { ...validRecord, pid: 9007199254740992 },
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

  const validLock = { pid: 42, hostname: "h1", createdAt: new Date(NOW).toISOString() };
  expect(parseReclaimLock(JSON.stringify(validLock))).toEqual(validLock);
  for (const badLock of [
    "{bad",
    "null",
    JSON.stringify({ ...validLock, pid: 0 }),
    JSON.stringify({ ...validLock, pid: 1.5 }),
    JSON.stringify({ ...validLock, pid: 9007199254740992 }),
    JSON.stringify({ ...validLock, hostname: "" }),
    JSON.stringify({ ...validLock, hostname: 12 }),
    JSON.stringify({ ...validLock, createdAt: "" }),
    JSON.stringify({ ...validLock, createdAt: 12 }),
  ]) {
    expect(parseReclaimLock(badLock), badLock).toBeUndefined();
  }
});

test("claim fails closed with exit 1 without calling gh or writing a claim when SUPERMAN_APP_KEY_PATH is missing in app mode", async () => {
  const { root, common } = claimFixture("app");
  const routes = baseRoutes(common);
  const claimPath = join(common, "superman", "claims", CLAIM_08_FILE);

  const missingHost = fakeHostWithCalls(routes);
  const missing = await run(["claim", "08"], {
    cwd: root,
    host: missingHost.host,
    env: { PATH: "/bin", HOSTNAME: "host-a" },
    http: fakeAppHttp().http,
    now: () => APP_NOW,
  });
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("SUPERMAN_APP_KEY_PATH");
  expect(missingHost.calls.filter((call) => call.program === "gh")).toHaveLength(0);
  expect(existsSync(claimPath)).toBe(false);
});

test("claim fails closed with exit 2 without calling gh or writing a claim on GitHub API 500", async () => {
  const { root, common, keyPath } = claimFixture("app");
  const routes = baseRoutes(common);
  const claimPath = join(common, "superman", "claims", CLAIM_08_FILE);

  const failHost = fakeHostWithCalls(routes);
  const apiFail = await run(["claim", "08"], {
    cwd: root,
    host: failHost.host,
    env: { PATH: "/bin", HOSTNAME: "host-a", SUPERMAN_APP_KEY_PATH: keyPath },
    http: fakeAppHttp({ "https://api.github.com/app": { status: 500, body: { message: "boom" } } }).http,
    now: () => APP_NOW,
  });
  expect(apiFail.code).toBe(2);
  expect(apiFail.stderr).toContain("500");
  expect(failHost.calls.filter((call) => call.program === "gh")).toHaveLength(0);
  expect(existsSync(claimPath)).toBe(false);
});

test("claim mints an App installation token and passes GH_TOKEN to gh api in app mode", async () => {
  const { root, common, keyPath } = claimFixture("app");
  const routes = baseRoutes(common);
  const claimPath = join(common, "superman", "claims", CLAIM_08_FILE);

  const okHost = fakeHostWithCalls(routes);
  const ok = await run(["claim", "08"], {
    cwd: root,
    host: okHost.host,
    env: { PATH: "/bin", HOSTNAME: "host-a", SUPERMAN_APP_KEY_PATH: keyPath },
    http: fakeAppHttp().http,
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
    { program: "git", args: ["ls-tree", "-r", "-z", "origin/main"], stdout: lsTreeZ([pathA, pathB]) },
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

test("claim --reclaim recovers a stale same-host .reclaim.lock", async () => {
  const { root, host, env, claimsDir, claimPath, resetStale } = staleClaimFixture();
  const lockPath = `${claimPath}.reclaim.lock`;

  resetStale();
  const deadLock = JSON.stringify({ pid: deadPid(), hostname: "host-a", createdAt: new Date(NOW).toISOString() });
  writeFileSync(lockPath, deadLock);
  const recoveredReclaim = await runClaim({ cwd: root, host, env, ticket: "08", reclaim: true, now: () => NOW + 10 });
  expect(recoveredReclaim.code, recoveredReclaim.stderr).toBe(0);
  expect(readdirSync(claimsDir)).toEqual([CLAIM_08_FILE]);
});

test("claim --release recovers a stale same-host .reclaim.lock and serializes release under it", async () => {
  const { root, host, env, claimPath, resetStale } = staleClaimFixture();
  const lockPath = `${claimPath}.reclaim.lock`;

  resetStale();
  const deadLock = JSON.stringify({ pid: deadPid(), hostname: "host-a", createdAt: new Date(NOW).toISOString() });
  writeFileSync(lockPath, deadLock);
  const ops: string[] = [];
  const trackingFs: ClaimFs = {
    ...DEFAULT_CLAIM_FS,
    link(existingPath: string, newPath: string) {
      ops.push(`link:${newPath}`);
      DEFAULT_CLAIM_FS.link(existingPath, newPath);
    },
    unlink(path: string) {
      ops.push(`unlink:${path}`);
      DEFAULT_CLAIM_FS.unlink(path);
    },
  };
  const recoveredRelease = await runClaim({
    cwd: root,
    host,
    env,
    ticket: "08",
    release: true,
    now: () => NOW + 11,
    fs: trackingFs,
  });
  expect(recoveredRelease.code, recoveredRelease.stderr).toBe(0);
  expect(existsSync(claimPath)).toBe(false);
  expect(existsSync(lockPath)).toBe(false);
  const lockAcquireIdx = ops.lastIndexOf(`link:${lockPath}`);
  const claimUnlinkIdx = ops.indexOf(`unlink:${claimPath}`);
  const lockReleaseIdx = ops.lastIndexOf(`unlink:${lockPath}`);
  expect(lockAcquireIdx).toBeGreaterThan(-1);
  expect(claimUnlinkIdx).toBeGreaterThan(lockAcquireIdx);
  expect(lockReleaseIdx).toBeGreaterThan(claimUnlinkIdx);
});

test("claim --reclaim and --release fail closed on foreign-host and corrupt .reclaim.lock files", async () => {
  const { root, host, env, claimPath, resetStale } = staleClaimFixture();
  const lockPath = `${claimPath}.reclaim.lock`;

  resetStale();
  writeFileSync(
    lockPath,
    JSON.stringify({ pid: deadPid(), hostname: "host-other", createdAt: new Date(NOW).toISOString() }),
  );
  const foreignReclaim = await runClaim({ cwd: root, host, env, ticket: "08", reclaim: true, now: () => NOW + 12 });
  expect(foreignReclaim.code).toBe(1);
  expect(foreignReclaim.stderr).toContain("reclaim lock cannot be proven stale");
  expect(foreignReclaim.stderr).toContain("on host-other");
  const foreignRelease = await runClaim({ cwd: root, host, env, ticket: "08", release: true, now: () => NOW + 12 });
  expect(foreignRelease.code).toBe(1);
  expect(foreignRelease.stderr).toContain("reclaim lock cannot be proven stale");
  expect(foreignRelease.stderr).toContain("on host-other");

  writeFileSync(lockPath, "{corrupt");
  const corruptReclaim = await runClaim({ cwd: root, host, env, ticket: "08", reclaim: true, now: () => NOW + 13 });
  expect(corruptReclaim.code).toBe(1);
  expect(corruptReclaim.stderr).toContain("reclaim lock cannot be proven stale");
  expect(corruptReclaim.stderr).toContain("an unreadable reclaim lock");
  const corruptRelease = await runClaim({ cwd: root, host, env, ticket: "08", release: true, now: () => NOW + 13 });
  expect(corruptRelease.code).toBe(1);
  expect(corruptRelease.stderr).toContain("reclaim lock cannot be proven stale");
  expect(corruptRelease.stderr).toContain("an unreadable reclaim lock");
  rmSync(lockPath);
});

async function setUpClaims(root: string, host: ExecHost, env: Record<string, string>, tickets: readonly string[]) {
  for (const ticket of tickets) {
    const claimed = await runClaim({ cwd: root, host, env, ticket, now: () => NOW });
    expect(claimed.code, claimed.stderr).toBe(0);
  }
}

function multiSpecClaimFixture() {
  const { root, common } = claimFixture();
  const pathA = ".scratch/spec-a/issues/08-a.md";
  const pathB = ".scratch/spec-b/issues/08-b.md";
  const dupA = ".scratch/spec-a/issues/09-same.md";
  const dupB = ".scratch/spec-b/issues/09-same.md";
  const body = "# 08: Spec\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n";
  const env = { PATH: "/bin", HOSTNAME: "host-a" };
  const makeHost = (paths: readonly string[]) =>
    fakeHost([
      { program: "git", args: ["rev-parse", "--git-common-dir"], stdout: `${common}\n` },
      { program: "git", args: ["rev-parse", "--verify", "origin/main"], stdout: `${"a".repeat(40)}\n` },
      { program: "git", args: ["ls-tree", "-r", "-z", "origin/main"], stdout: lsTreeZ([...paths]) },
      ...paths.map((path) => ({ program: "git", args: ["show", `origin/main:${path}`], stdout: body })),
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
  return {
    root,
    claimsDir: join(common, "superman", "claims"),
    env,
    pathA,
    pathB,
    dupA,
    dupB,
    host: makeHost([pathA, pathB]),
    dupHost: makeHost([dupA, dupB]),
  };
}

test("claim keeps tickets with the same number in different specs isolated", async () => {
  const { root, claimsDir, env, pathA, pathB, host } = multiSpecClaimFixture();
  expect((await runClaim({ cwd: root, host, env, ticket: pathA, now: () => NOW })).code).toBe(0);
  expect((await runClaim({ cwd: root, host, env, ticket: pathB, now: () => NOW })).code).toBe(0);
  expect(readdirSync(claimsDir).sort()).toEqual(["spec-a--08.json", "spec-b--08.json"]);
});

test("claim --release refuses a bare ticket number when multiple specs hold that number", async () => {
  const { root, env, pathA, pathB, host } = multiSpecClaimFixture();
  await setUpClaims(root, host, env, [pathA, pathB]);
  const ambiguousRelease = await runClaim({ cwd: root, host, env, ticket: "08", release: true });
  expect(ambiguousRelease.code).toBe(1);
  expect(ambiguousRelease.stderr).toContain("multiple specs");
});

test("claim --release reports a path with a mid-path ./ as not claimed and accepts a leading ./ to release only the matching spec", async () => {
  const { root, claimsDir, env, pathA, pathB, host } = multiSpecClaimFixture();
  await setUpClaims(root, host, env, [pathA, pathB]);

  const midDotRelease = await runClaim({
    cwd: root,
    host,
    env,
    ticket: ".scratch/spec-a/./issues/08-a.md",
    release: true,
  });
  expect(midDotRelease.code).toBe(1);
  expect(midDotRelease.stderr).toContain("not claimed");

  const releaseA = await runClaim({ cwd: root, host, env, ticket: `./${pathA}`, release: true });
  expect(releaseA.code, releaseA.stderr).toBe(0);
  expect(readdirSync(claimsDir)).toEqual(["spec-b--08.json"]);
});

test("claim --release reports a wrong basename or a trailing-digits name as not claimed and releases on the exact basename", async () => {
  const { root, claimsDir, env, pathB, host } = multiSpecClaimFixture();
  await setUpClaims(root, host, env, [pathB]);

  const wrongRelease = await runClaim({ cwd: root, host, env, ticket: "08-a.md", release: true });
  expect(wrongRelease.code).toBe(1);
  expect(wrongRelease.stderr).toContain("not claimed");
  const trailingRelease = await runClaim({ cwd: root, host, env, ticket: "08-01", release: true });
  expect(trailingRelease.code).toBe(1);
  expect(trailingRelease.stderr).toContain("not claimed");
  expect(readdirSync(claimsDir)).toEqual(["spec-b--08.json"]);

  const rightRelease = await runClaim({ cwd: root, host, env, ticket: "08-b.md", release: true });
  expect(rightRelease.code, rightRelease.stderr).toBe(0);
  expect(readdirSync(claimsDir)).toEqual([]);
});

test("claim refuses a ticket basename that two specs share as ambiguous", async () => {
  const { root, env, dupA, dupB, dupHost } = multiSpecClaimFixture();
  const dupBasename = await runClaim({ cwd: root, host: dupHost, env, ticket: "09-same.md" });
  expect(dupBasename.code).toBe(1);
  expect(dupBasename.stderr).toContain(`ambiguous across specs: ${dupA}, ${dupB}`);
});

test("claim --release reports not claimed for an unclaimed tracker path", async () => {
  const { root, env, pathA, host } = multiSpecClaimFixture();
  const unclaimedPath = await runClaim({ cwd: root, host, env, ticket: pathA, release: true });
  expect(unclaimedPath.code).toBe(1);
  expect(unclaimedPath.stderr).toContain("ticket 08 is not claimed");
});

test("claim --release refuses a basename that is claimed in multiple specs", async () => {
  const { root, env, dupA, dupB, dupHost } = multiSpecClaimFixture();
  expect((await runClaim({ cwd: root, host: dupHost, env, ticket: dupA, now: () => NOW })).code).toBe(0);
  expect((await runClaim({ cwd: root, host: dupHost, env, ticket: dupB, now: () => NOW })).code).toBe(0);
  const dupBaseRelease = await runClaim({ cwd: root, host: dupHost, env, ticket: "09-same.md", release: true });
  expect(dupBaseRelease.code).toBe(1);
  expect(dupBaseRelease.stderr).toContain("multiple specs");
});

test("claim --release skips a corrupt claim file and reports a path outside the tracker as not claimed when only its basename matches", async () => {
  const { root, claimsDir, env, dupA, dupB, dupHost } = multiSpecClaimFixture();
  await setUpClaims(root, dupHost, env, [dupA, dupB]);
  writeFileSync(join(claimsDir, "spec-c--09.json"), "{corrupt");
  const badOutsidePath = await runClaim({ cwd: root, host: dupHost, env, ticket: "other/09-same.md", release: true });
  expect(badOutsidePath.code).toBe(1);
  expect(badOutsidePath.stderr).toContain("not claimed");
});

test("claim --release releases a claim outside the tracker by its exact ticket path", async () => {
  const { root, claimsDir, env, dupA, dupB, dupHost } = multiSpecClaimFixture();
  await setUpClaims(root, dupHost, env, [dupA, dupB]);
  writeFileSync(
    join(claimsDir, "11.json"),
    JSON.stringify({
      schema: "superman.claim/1",
      number: 11,
      ticket: "custom/11-ext.md",
      brought: true,
      worktree: root,
      pid: process.pid,
      hostname: "host-a",
      claimedAt: new Date(NOW).toISOString(),
    }),
  );
  const customPathRelease = await runClaim({
    cwd: root,
    host: dupHost,
    env,
    ticket: "custom/11-ext.md",
    release: true,
  });
  expect(customPathRelease.code, customPathRelease.stderr).toBe(0);
  expect(existsSync(join(claimsDir, "11.json"))).toBe(false);
});

test("claim --release accepts a .scratch ticket path when config.tracker is omitted", async () => {
  const { root, env, dupA, dupHost } = multiSpecClaimFixture();
  await setUpClaims(root, dupHost, env, [dupA]);
  const noTrackerCfg = JSON.parse(MACHINE_USER_CONFIG) as Record<string, unknown>;
  delete noTrackerCfg.tracker;
  writeFileSync(join(root, "superman.config.json"), JSON.stringify(noTrackerCfg));
  const releaseDupA = await runClaim({ cwd: root, host: dupHost, env, ticket: dupA, release: true });
  expect(releaseDupA.code, releaseDupA.stderr).toBe(0);
});

test("claim --reclaim fails closed on an unreadable EACCES .reclaim.lock", async () => {
  const { root, host, env, claimPath, resetStale } = staleClaimFixture();
  const lockPath = `${claimPath}.reclaim.lock`;
  const deadLock = JSON.stringify({ pid: deadPid(), hostname: "host-a", createdAt: new Date(NOW).toISOString() });

  resetStale();
  writeFileSync(lockPath, deadLock);
  const unreadableLock = await runClaim({
    cwd: root,
    host,
    env,
    ticket: "08",
    reclaim: true,
    now: () => NOW + 20,
    fs: {
      ...DEFAULT_CLAIM_FS,
      readUtf8(path: string) {
        if (path === lockPath) throw errno("EACCES", "lock unreadable");
        return DEFAULT_CLAIM_FS.readUtf8(path);
      },
    },
  });
  expect(unreadableLock.code).toBe(1);
  expect(unreadableLock.stderr).toContain("reclaim lock is unreadable");
});

test("claim --reclaim restores a live .reclaim.lock and fails closed on concurrent swap between read and rename", async () => {
  const { root, host, env, claimPath, resetStale } = staleClaimFixture();
  const lockPath = `${claimPath}.reclaim.lock`;
  const deadLock = JSON.stringify({ pid: deadPid(), hostname: "host-a", createdAt: new Date(NOW).toISOString() });
  const liveLock = JSON.stringify({ pid: process.pid, hostname: "host-a", createdAt: new Date(NOW).toISOString() });

  resetStale();
  writeFileSync(lockPath, deadLock);
  const swappedLock = await runClaim({
    cwd: root,
    host,
    env,
    ticket: "08",
    reclaim: true,
    now: () => NOW + 21,
    fs: {
      ...DEFAULT_CLAIM_FS,
      rename(oldPath: string, newPath: string) {
        if (oldPath === lockPath) writeFileSync(oldPath, liveLock);
        DEFAULT_CLAIM_FS.rename(oldPath, newPath);
      },
    },
  });
  expect(swappedLock.code).toBe(1);
  expect(swappedLock.stderr).toContain("already being reclaimed or released");
  expect(readFileSync(lockPath, "utf8")).toBe(liveLock);
});

test("claim --reclaim fails closed on final link contention when another worker acquires .reclaim.lock", async () => {
  const { root, host, env, claimPath, resetStale } = staleClaimFixture();
  const lockPath = `${claimPath}.reclaim.lock`;
  const deadLock = JSON.stringify({ pid: deadPid(), hostname: "host-a", createdAt: new Date(NOW).toISOString() });
  const liveLock = JSON.stringify({ pid: process.pid, hostname: "host-a", createdAt: new Date(NOW).toISOString() });

  resetStale();
  writeFileSync(lockPath, deadLock);
  let lockLinkCalls = 0;
  const secondLockRace = await runClaim({
    cwd: root,
    host,
    env,
    ticket: "08",
    reclaim: true,
    now: () => NOW + 22,
    fs: {
      ...DEFAULT_CLAIM_FS,
      link(existingPath: string, newPath: string) {
        if (newPath === lockPath) {
          lockLinkCalls += 1;
          if (lockLinkCalls === 2) writeFileSync(newPath, liveLock);
        }
        DEFAULT_CLAIM_FS.link(existingPath, newPath);
      },
    },
  });
  expect(secondLockRace.code).toBe(1);
  expect(secondLockRace.stderr).toContain("already being reclaimed or released");
  rmSync(lockPath, { force: true });
});

function multiTicketRoutes(
  common: string,
  options: {
    baseTickets: Record<string, string>;
    openPrs?: unknown[];
    closedPrs?: unknown[];
    closedPrStatus?: number;
  },
): Route[] {
  const paths = Object.keys(options.baseTickets);
  const routes: Route[] = [
    { program: "git", args: ["rev-parse", "--git-common-dir"], stdout: `${common}\n` },
    { program: "git", args: ["rev-parse", "--verify", "origin/main"], stdout: `${"a".repeat(40)}\n` },
    { program: "git", args: ["ls-tree", "-r", "-z", "origin/main"], stdout: lsTreeZ(paths) },
    ...paths.map((path) => ({
      program: "git",
      args: ["show", `origin/main:${path}`],
      stdout: options.baseTickets[path] ?? "",
    })),
  ];
  if (options.openPrs !== undefined) {
    routes.push({
      program: "gh",
      args: [
        "api",
        "--paginate",
        "--jq",
        "[.[] | {number, head: {ref: .head.ref}}]",
        "repos/r3dlex/superman/pulls?state=open&per_page=100",
      ],
      stdout: `${JSON.stringify(options.openPrs)}\n`,
    });
  }
  if (options.closedPrs !== undefined || options.closedPrStatus !== undefined) {
    routes.push({
      program: "gh",
      args: [
        "api",
        "--paginate",
        "--jq",
        "[.[] | select(.merged_at != null) | {merged_at, head: {ref: .head.ref}}]",
        "repos/r3dlex/superman/pulls?state=closed&base=main&per_page=100",
      ],
      code: options.closedPrStatus ?? 0,
      stdout: options.closedPrs !== undefined ? `${JSON.stringify(options.closedPrs)}\n` : "",
    });
  }
  return routes;
}

test("claim refuses blocked, unknown-status, and missing-blocker tickets without calling gh or writing claim files", async () => {
  const { root, common } = claimFixture();
  const env = { PATH: "/bin", HOSTNAME: "host-a" };
  const claimsDir = join(common, "superman", "claims");

  const blockedTickets: Record<string, string> = {
    ".scratch/superman-v0/issues/01-resolved.md": "# 01: Done\n\n**Blocked by:** none\n\n**Status:** resolved\n",
    ".scratch/superman-v0/issues/02-open.md": "# 02: Still open\n\n**Blocked by:** none\n\n**Status:** blocked\n",
    ".scratch/superman-v0/issues/03-unresolved-num.md":
      "# 03: Blocked by 02\n\n**Blocked by:** 01, 02\n\n**Status:** blocked\n",
    ".scratch/superman-v0/issues/04-multi-num.md":
      "# 04: Blocked by two\n\n**Blocked by:** 02, 99\n\n**Status:** ready-for-agent\n",
    ".scratch/superman-v0/issues/05-unknown-blocker.md":
      "# 05: Unknown blocker\n\n**Blocked by:** Gate 1 bootstrap\n\n**Status:** blocked\n",
    ".scratch/superman-v0/issues/06-empty-comma.md":
      "# 06: Empty comma\n\n**Blocked by:** 01, , 01\n\n**Status:** blocked\n",
    ".scratch/superman-v0/issues/07-missing-blocked.md": "# 07: Missing blocked\n\n**Status:** blocked\n",
    ".scratch/superman-v0/issues/08-blank-blocked.md":
      "# 08: Blank blocked\n\n**Blocked by:**   \n\n**Status:** blocked\n",
    ".scratch/superman-v0/issues/09-unknown-status.md":
      "# 09: Unknown status\n\n**Blocked by:** none\n\n**Status:** draft\n",
    ".scratch/superman-v0/issues/10-missing-status.md": "# 10: Missing status\n\n**Blocked by:** none\n",
    ".scratch/superman-v0/issues/13-legacy-open.md": "# 13: Legacy open\n\n**Blocked by:** none\n\n**Status:** open\n",
    ".scratch/spec-b/issues/11-cross-spec.md": "# 11: Cross spec\n\n**Blocked by:** 01\n\n**Status:** blocked\n",
    ".scratch/spec-c/issues/01-done.md": "# 01: Done\n\n**Blocked by:** none\n\n**Status:** resolved\n",
    ".scratch/spec-c/issues/01-reopened.md": "# 01: Reopened\n\n**Blocked by:** 99\n\n**Status:** blocked\n",
    ".scratch/spec-c/issues/12-dup-blocker.md": "# 12: Dup blocker\n\n**Blocked by:** 01\n\n**Status:** blocked\n",
  };

  const cases: readonly [string, string][] = [
    ["03", "claim: ticket 03 is blocked by: 02\n"],
    ["04", "claim: ticket 04 is blocked by: 02, 99\n"],
    ["05", "claim: ticket 05 is blocked by: Gate 1 bootstrap\n"],
    ["06", "claim: ticket 06 is blocked by: (empty)\n"],
    ["07", "claim: ticket 07 is missing a valid Blocked by field on origin/main\n"],
    ["08", "claim: ticket 08 is missing a valid Blocked by field on origin/main\n"],
    ["09", 'claim: ticket 09 has unknown status "draft" on origin/main\n'],
    ["10", 'claim: ticket 10 has unknown status "(missing)" on origin/main\n'],
    ["13", 'claim: ticket 13 has unknown status "open" on origin/main\n'],
    [".scratch/spec-b/issues/11-cross-spec.md", "claim: ticket 11 is blocked by: 01\n"],
    [".scratch/spec-c/issues/12-dup-blocker.md", "claim: ticket 12 is blocked by: 01\n"],
  ];

  for (const [ticket, expectedStderr] of cases) {
    const tracker = fakeHostWithCalls(multiTicketRoutes(common, { baseTickets: blockedTickets }));
    const res = await run(["claim", ticket], { cwd: root, host: tracker.host, env, now: () => NOW });
    expect(res, ticket).toEqual({ code: 1, stdout: "", stderr: expectedStderr });
    expect(
      tracker.calls.filter((call) => call.program === "gh"),
      ticket,
    ).toHaveLength(0);
  }
  expect(existsSync(claimsDir)).toBe(false);
});

function specBlockerClaimFixture() {
  const { root, common, keyPath } = claimFixture("app");
  const env = { PATH: "/bin", HOSTNAME: "host-a", SUPERMAN_APP_KEY_PATH: keyPath };
  const baseTickets: Record<string, string> = {
    ".scratch/superman-v0/issues/01-done.md": "# 01: Done\n\n**Blocked by:** none\n\n**Status:** resolved\n",
    ".scratch/superman-v0/issues/02-done.md": "# 02: Done 2\n\n**Blocked by:** 01\n\n**Status:** resolved\n",
    ".scratch/superman-v0/issues/03-open.md": "# 03: Open\n\n**Blocked by:** 01, 02\n\n**Status:** ready-for-agent\n",
    ".scratch/superman-v0/issues/04-legacy-blocked.md":
      "# 04: Legacy blocked\n\n**Blocked by:** 01\n\n**Status:** blocked\n",
    ".scratch/superman-v0/issues/05-spec-ok.md":
      "# 05: Spec satisfied\n\n**Blocked by:** 01, spec/superman-v0-act\n\n**Status:** ready-for-agent\n",
    ".scratch/superman-v0/issues/06-spec-missing.md":
      "# 06: Spec missing\n\n**Blocked by:** 01, spec/superman-v0-missing\n\n**Status:** blocked\n",
    ".scratch/superman-v0/issues/07-mixed-partial.md":
      "# 07: Mixed partial\n\n**Blocked by:** 03, spec/superman-v0-act\n\n**Status:** blocked\n",
  };
  const closedPrs = [
    { merged_at: "2026-12-06T00:00:00Z", head: { ref: "spec/superman-v0-act" } },
    { merged_at: null, head: { ref: "spec/superman-v0-missing" } },
  ];
  return { root, common, env, baseTickets, closedPrs };
}

test("claim fails closed with exit 1 without querying open PRs or writing a claim when a spec blocker is unmerged", async () => {
  const { root, common, env, baseTickets, closedPrs } = specBlockerClaimFixture();
  const missingSpec = fakeHostWithCalls(multiTicketRoutes(common, { baseTickets, closedPrs }));
  const missingRes = await run(["claim", "06"], {
    cwd: root,
    host: missingSpec.host,
    env,
    http: fakeAppHttp().http,
    now: () => APP_NOW,
  });
  expect(missingRes).toEqual({
    code: 1,
    stdout: "",
    stderr: "claim: ticket 06 is blocked by: spec/superman-v0-missing\n",
  });
  expect(missingSpec.calls.filter((call) => call.program === "gh")).toHaveLength(1);
  expect(existsSync(join(common, "superman", "claims", "superman-v0--06.json"))).toBe(false);
});

test("claim reports only unresolved numeric blockers when a spec blocker is already merged", async () => {
  const { root, common, env, baseTickets, closedPrs } = specBlockerClaimFixture();
  const partialSpec = fakeHostWithCalls(multiTicketRoutes(common, { baseTickets, closedPrs }));
  const partialRes = await run(["claim", "07"], {
    cwd: root,
    host: partialSpec.host,
    env,
    http: fakeAppHttp().http,
    now: () => APP_NOW,
  });
  expect(partialRes).toEqual({
    code: 1,
    stdout: "",
    stderr: "claim: ticket 07 is blocked by: 03\n",
  });
});

test("claim fails closed with exit 2 on a forge error while checking spec blockers", async () => {
  const { root, common, env, baseTickets } = specBlockerClaimFixture();
  const forgeFail = fakeHostWithCalls(multiTicketRoutes(common, { baseTickets, closedPrStatus: 1 }));
  const forgeRes = await run(["claim", "05"], {
    cwd: root,
    host: forgeFail.host,
    env,
    http: fakeAppHttp().http,
    now: () => APP_NOW,
  });
  expect(forgeRes.code).toBe(2);
  expect(forgeRes.stderr).toContain("cannot list merged activation PRs");
});

test("claim mints a single App token across merged-PR and open-PR gh calls when numeric and spec blockers are satisfied", async () => {
  const { root, common, env, baseTickets, closedPrs } = specBlockerClaimFixture();
  const okSpec = fakeHostWithCalls(multiTicketRoutes(common, { baseTickets, openPrs: [], closedPrs }));
  const fakeHttp = fakeAppHttp();
  const okSpecRes = await run(["claim", "05"], {
    cwd: root,
    host: okSpec.host,
    env,
    http: fakeHttp.http,
    now: () => APP_NOW,
  });
  expect(okSpecRes.code, okSpecRes.stderr).toBe(0);
  const ghCalls = okSpec.calls.filter((call) => call.program === "gh");
  expect(ghCalls).toHaveLength(2);
  for (const call of ghCalls) expect(call.env.GH_TOKEN).toBe(APP_TOKEN);
  expect(fakeHttp.calls.filter((call) => call.url.endsWith("/access_tokens"))).toHaveLength(1);
});

test("claim accepts ready-for-agent and legacy blocked statuses without a closed-PR lookup when all numeric blockers are satisfied", async () => {
  const { root, common, env, baseTickets } = specBlockerClaimFixture();
  const noSpecHost = fakeHostWithCalls(multiTicketRoutes(common, { baseTickets, openPrs: [] }));
  const okOpen = await run(["claim", "03"], {
    cwd: root,
    host: noSpecHost.host,
    env,
    http: fakeAppHttp().http,
    now: () => APP_NOW,
  });
  expect(okOpen.code, okOpen.stderr).toBe(0);
  const okLegacyBlocked = await run(["claim", "04"], {
    cwd: root,
    host: noSpecHost.host,
    env,
    http: fakeAppHttp().http,
    now: () => APP_NOW,
  });
  expect(okLegacyBlocked.code, okLegacyBlocked.stderr).toBe(0);
  expect(existsSync(join(common, "superman", "claims", "superman-v0--03.json"))).toBe(true);
  expect(existsSync(join(common, "superman", "claims", "superman-v0--04.json"))).toBe(true);
});

function staleBlockedResolvedClaimFixture() {
  const { root, common } = claimFixture();
  const env = { PATH: "/bin", HOSTNAME: "host-a" };
  const claimsDir = join(common, "superman", "claims");
  mkdirSync(claimsDir, { recursive: true });
  const claimPath = join(claimsDir, CLAIM_08_FILE);
  const stalePayload = `${JSON.stringify(
    {
      schema: "superman.claim/1",
      number: 8,
      ticket: TICKET_08,
      brought: false,
      worktree: root,
      pid: deadPid(),
      hostname: "host-a",
      claimedAt: new Date(NOW).toISOString(),
    },
    null,
    2,
  )}\n`;
  writeFileSync(claimPath, stalePayload);
  const blockedHost = fakeHost(
    multiTicketRoutes(common, {
      baseTickets: {
        [TICKET_08]: "# 08: Blocked\n\n**Blocked by:** 01\n\n**Status:** blocked\n",
      },
    }),
  );
  const resolvedHost = fakeHost(
    multiTicketRoutes(common, {
      baseTickets: {
        [TICKET_08]: "# 08: Done\n\n**Blocked by:** none\n\n**Status:** resolved\n",
      },
    }),
  );
  return { root, env, claimPath, stalePayload, blockedHost, resolvedHost };
}

test("claim --reclaim refuses blocked or resolved tickets without modifying existing claims", async () => {
  const { root, env, claimPath, stalePayload, blockedHost, resolvedHost } = staleBlockedResolvedClaimFixture();

  const reclaimBlocked = await run(["claim", "08", "--reclaim"], {
    cwd: root,
    host: blockedHost,
    env,
    now: () => NOW + 1000,
  });
  expect(reclaimBlocked).toEqual({
    code: 1,
    stdout: "",
    stderr: "claim: ticket 08 is blocked by: 01\n",
  });
  expect(readFileSync(claimPath, "utf8")).toBe(stalePayload);

  const reclaimResolved = await run(["claim", "08", "--reclaim"], {
    cwd: root,
    host: resolvedHost,
    env,
    now: () => NOW + 2000,
  });
  expect(reclaimResolved.code).toBe(1);
  expect(reclaimResolved.stderr).toContain("already resolved");
  expect(readFileSync(claimPath, "utf8")).toBe(stalePayload);
});

test("claim --release always releases a claim even when the base ticket is blocked or resolved", async () => {
  const { root, env, claimPath, stalePayload, blockedHost, resolvedHost } = staleBlockedResolvedClaimFixture();

  const releaseBlocked = await run(["claim", "08", "--release"], { cwd: root, host: blockedHost, env });
  expect(releaseBlocked).toEqual({ code: 0, stdout: "claim: released ticket 08\n", stderr: "" });
  expect(existsSync(claimPath)).toBe(false);

  writeFileSync(claimPath, stalePayload);
  const releaseResolved = await run(["claim", "08", "--release"], { cwd: root, host: resolvedHost, env });
  expect(releaseResolved).toEqual({ code: 0, stdout: "claim: released ticket 08\n", stderr: "" });
  expect(existsSync(claimPath)).toBe(false);
});

test("spawnAsync defaults to 120s, rejects a deterministic delayed child with a named tool error, and leaves no survivor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "superman-claim-delay-"));
  directories.push(dir);
  const pidFile = join(dir, "delayed.pid");
  const delayed = createDelayedExecutable(dir, "delayed-claim", pidFile);

  const realSetTimeout = globalThis.setTimeout;
  const delays: number[] = [];
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...rest: unknown[]
  ) => {
    if (typeof delay === "number") delays.push(delay);
    return realSetTimeout(fn, delay, ...rest);
  }) as typeof globalThis.setTimeout);
  try {
    const fast = await spawnAsync(process.execPath, ["-e", "process.exit(0)"], { cwd: dir, env: process.env });
    expect(fast.code).toBe(0);
    expect(delays).toContain(120_000);
  } finally {
    spy.mockRestore();
  }

  await expect(spawnAsync(delayed, [], { cwd: dir, env: process.env, timeoutMs: 1_500 })).rejects.toThrow(
    /tool error: .* timed out/u,
  );
  readRecordedPidDead(pidFile);
});
