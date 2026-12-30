import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { run as rawRun } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import { RELEASE_VERSION } from "../src/version.ts";
import { parseWikiCheckArgs, runWikiCheckCommand as rawRunWikiCheckCommand } from "../src/wiki/cli.ts";
import { cleanAffectedEnv, POISONED_AMBIENT_ENV, withAmbientProcessEnv } from "./support/affectedEnv.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";
import { git } from "./support/git.ts";
import { createWikiRepo, readJsonFile } from "./support/wikiFixture.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const FIXED_NOW_MS = Date.parse("2026-12-16T12:00:00.000Z");

function run(args: string[], options?: Parameters<typeof rawRun>[1]) {
  return rawRun(
    args,
    options ? { ...options, env: options.env ?? cleanAffectedEnv() } : { cwd: process.cwd(), env: cleanAffectedEnv() },
  );
}

function runWikiCheckCommand(args: readonly string[], options: Parameters<typeof rawRunWikiCheckCommand>[1]) {
  return rawRunWikiCheckCommand(args, { ...options, env: options.env ?? cleanAffectedEnv() });
}

function interceptGit(
  match: (args: readonly string[]) => boolean,
  response: { status?: number; stdout?: string; stderr?: string; throwNotFound?: boolean },
): ExecHost {
  const real = nodeHost();
  const fake = responderHost([[() => true, response]]).host;
  const realPids = new Set<number>();
  return {
    Command: class {
      private readonly isReal: boolean;
      private readonly inner: InstanceType<ExecHost["Command"]>;
      constructor(program: string, options: ConstructorParameters<ExecHost["Command"]>[1]) {
        const useFake = program === "git" && match(options.args);
        this.isReal = !useFake;
        this.inner = useFake ? new fake.Command(program, options) : new real.Command(program, options);
      }
      spawn() {
        const child = this.inner.spawn();
        if (this.isReal && child.pid > 0) realPids.add(child.pid);
        return child;
      }
    } as unknown as ExecHost["Command"],
    kill(pid: number, signal: string) {
      if (realPids.has(Math.abs(pid))) real.kill(pid, signal);
    },
    cwd: real.cwd,
  };
}

describe("wiki check CLI argument parsing", () => {
  test.each([
    { label: "empty flags", args: [], expected: { staged: false, full: false } },
    { label: "staged and full", args: ["--staged", "--full"], expected: { staged: true, full: true } },
    {
      label: "base ending in dash",
      args: ["--base", "main-", "--pr", "7", "--receipt", ".superman-ci/r.json"],
      expected: { staged: false, full: false, base: "main-", pr: 7, receipt: ".superman-ci/r.json" },
    },
    { label: "multi-digit pr", args: ["--pr", "42"], expected: { staged: false, full: false, pr: 42 } },
  ])("accepts valid CLI flags $label", ({ args, expected }) => {
    expect(parseWikiCheckArgs(args)).toEqual(expected);
  });

  test.each([
    { label: "duplicate staged", args: ["--staged", "--staged"] },
    { label: "duplicate full", args: ["--full", "--full"] },
    { label: "duplicate base", args: ["--base", "a", "--base", "b"] },
    { label: "missing base", args: ["--base"] },
    { label: "dash base", args: ["--base", "-x"] },
    { label: "duplicate pr", args: ["--pr", "1", "--pr", "2"] },
    { label: "missing pr", args: ["--pr"] },
    { label: "leading zero pr", args: ["--pr", "01"] },
    { label: "prefixed pr", args: ["--pr", "a1"] },
    { label: "suffixed pr", args: ["--pr", "1a"] },
    { label: "unsafe integer pr", args: ["--pr", "999999999999999999"] },
    { label: "duplicate receipt", args: ["--receipt", "a.json", "--receipt", "b.json"] },
    { label: "missing receipt", args: ["--receipt"] },
    { label: "dash receipt", args: ["--receipt", "-r"] },
    { label: "staged with base", args: ["--staged", "--base", "main"] },
    { label: "unknown flag", args: ["--unknown"] },
    { label: "unknown flag with arg", args: ["--unknown", "val.json"] },
  ])("rejects invalid CLI flags $label", ({ args }) => {
    expect(parseWikiCheckArgs(args)).toBeUndefined();
  });
});

describe("wiki check CLI command execution and receipt safety", () => {
  let repoDir = "";
  let baseSha = "";

  beforeAll(() => {
    const fixture = createWikiRepo({ enableWikiGate: true });
    repoDir = fixture.dir;
    fixture.write("wiki/page.md", "---\ntype: concept\n---\n\n# Page\n");
    fixture.write("wiki/index.md", '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [Page](page.md)\n');
    fixture.write("wiki/log.md", "# Log\n\n## 2026-12-16\n\n- PR #1: baseline\n");
    baseSha = fixture.commit("baseline wiki");
    git(repoDir, "update-ref", "refs/remotes/origin/main", baseSha);
  });

  afterAll(() => {
    if (repoDir) rmSync(repoDir, { recursive: true, force: true });
  });

  test.each([
    { label: "unknown wiki subcommand", args: ["wiki", "other"] },
    { label: "non-wiki check command", args: ["other", "check"] },
  ])("returns exit 2 with top-level usage for $label", async ({ args }) => {
    const res = await run(args, { cwd: repoDir, host: nodeHost(), now: () => FIXED_NOW_MS });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("superman --version");
  });

  test.each([
    { label: "NaN", value: Number.NaN },
    { label: "out-of-range finite epoch", value: 1e20 },
  ])("returns exit 2 when injected clock returns $label", async ({ value }) => {
    const res = await runWikiCheckCommand(["--staged"], {
      cwd: repoDir,
      host: nodeHost(),
      now: () => value,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("invalid clock");
    expect(res.receipt).toBeUndefined();
  });

  test("refuses writing a receipt over a Git-tracked file inside .superman-ci", async () => {
    const trackedHost = interceptGit((args) => args.includes("--literal-pathspecs") && args.includes("ls-files"), {
      status: 0,
      stdout: ".superman-ci/tracked.json\n",
    });
    const res = await runWikiCheckCommand(["--staged", "--receipt", ".superman-ci/tracked.json"], {
      cwd: repoDir,
      host: trackedHost,
      now: () => FIXED_NOW_MS,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("Git-tracked file");
  });

  test("refuses writing a project receipt when git ls-files check exits non-zero", async () => {
    const failingHost = interceptGit((args) => args.includes("--literal-pathspecs") && args.includes("ls-files"), {
      status: 128,
      stderr: "git ls-files error",
    });
    const res = await runWikiCheckCommand(["--staged", "--receipt", ".superman-ci/failed-check.json"], {
      cwd: repoDir,
      host: failingHost,
      now: () => FIXED_NOW_MS,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("Git-tracked file");
  });

  test("skips git tracked-file check when writing a receipt inside git superman receipts directory", async () => {
    const failingHost = interceptGit((args) => args.includes("--literal-pathspecs") && args.includes("ls-files"), {
      status: 128,
      stderr: "unexpected ls-files call",
    });
    const res = await runWikiCheckCommand(["--staged", "--receipt", ".git/superman/receipts/git-only.json"], {
      cwd: repoDir,
      host: failingHost,
      now: () => FIXED_NOW_MS,
    });
    expect(res.code, res.stderr).toBe(0);
  });

  test("returns exit 2 with usage text on invalid CLI arguments", async () => {
    const res = await runWikiCheckCommand(["--unknown"], { cwd: repoDir, host: nodeHost(), now: () => FIXED_NOW_MS });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("usage: superman wiki check");
    expect(res.receipt).toBeUndefined();
  });

  test("returns exit 2 when run outside a configured repository", async () => {
    const res = await runWikiCheckCommand([], { cwd: "/tmp", host: nodeHost(), now: () => FIXED_NOW_MS });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("wiki check:");
  });

  test("returns exit 2 when wiki evaluation hits a git tool error", async () => {
    const res = await runWikiCheckCommand(["--base", "nonexistent-ref-xyz"], {
      cwd: repoDir,
      host: nodeHost(),
      now: () => FIXED_NOW_MS,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("wiki check:");
    expect(res.receipt).toBeUndefined();
  });

  test("writes default staged receipt filename using system clock when clock is omitted", async () => {
    const res = await runWikiCheckCommand(["--staged"], { cwd: repoDir, host: nodeHost() });
    expect(res.code, res.stderr).toBe(0);
    expect(res.receipt).toMatch(/wiki\.check-staged-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/u);
    const rec = readJsonFile<{ feedback: string; durationMs: number; verdict: string; tools: Record<string, string> }>(
      res.receipt as string,
    );
    expect(rec.feedback).toBe("partial");
    expect(rec.verdict).toBe("pass");
    expect(rec.tools.superman).toBe(RELEASE_VERSION);
    expect(rec.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("records fail verdict in receipt when staged validation fails", async () => {
    const brokenPath = join(repoDir, "wiki/broken-cli.md");
    writeFileSync(brokenPath, "---\ntype: concept\n---\n\nSee [[missing]].\n", "utf8");
    git(repoDir, "add", "wiki/broken-cli.md");
    try {
      const res = await runWikiCheckCommand(["--staged", "--receipt", ".superman-ci/fail-verdict.json"], {
        cwd: repoDir,
        host: nodeHost(),
        now: () => FIXED_NOW_MS,
      });
      expect(res.code).toBe(1);
      const rec = readJsonFile<{ verdict: string; exitCode: number }>(res.receipt as string);
      expect(rec.verdict).toBe("fail");
      expect(rec.exitCode).toBe(1);
    } finally {
      git(repoDir, "reset", "-q", "HEAD", "--", "wiki/broken-cli.md");
      rmSync(brokenPath, { force: true });
    }
  });

  test("records positive receipt duration for an advancing clock", async () => {
    let tick = FIXED_NOW_MS;
    const res = await runWikiCheckCommand(["--base", baseSha, "--receipt", ".superman-ci/clock-pos.json"], {
      cwd: repoDir,
      host: nodeHost(),
      now: () => {
        const current = tick;
        tick += 25;
        return current;
      },
    });
    expect(res.code, res.stderr).toBe(0);
    const rec = readJsonFile<{ durationMs: number }>(res.receipt as string);
    expect(rec.durationMs).toBe(25);
  });

  test("clamps receipt duration to zero when the clock moves backwards", async () => {
    let tick = FIXED_NOW_MS;
    const res = await runWikiCheckCommand(["--base", baseSha, "--receipt", ".superman-ci/clock-neg.json"], {
      cwd: repoDir,
      host: nodeHost(),
      now: () => {
        const current = tick;
        tick -= 25;
        return current;
      },
    });
    expect(res.code, res.stderr).toBe(0);
    const rec = readJsonFile<{ durationMs: number }>(res.receipt as string);
    expect(rec.durationMs).toBe(0);
  });

  test("overwrites an existing regular receipt file inside .superman-ci", async () => {
    const target = join(repoDir, ".superman-ci", "existing.json");
    mkdirSync(join(repoDir, ".superman-ci"), { recursive: true });
    writeFileSync(target, "{}\n", "utf8");
    const res = await runWikiCheckCommand(["--base", baseSha, "--receipt", ".superman-ci/existing.json"], {
      cwd: repoDir,
      host: nodeHost(),
      now: () => FIXED_NOW_MS,
    });
    expect(res.code, res.stderr).toBe(0);
    expect(res.receipt).toContain("existing.json");
  });

  test.each([
    { label: "project top-level json", path: ".superman-ci/top.json" },
    { label: "project nested json", path: ".superman-ci/nested/deep/r.json" },
    { label: "git superman root json", path: ".git/superman/out.json" },
    { label: "git superman receipts json", path: ".git/superman/receipts/ab.json" },
  ])("accepts safe receipt path $label", async ({ path }) => {
    const res = await runWikiCheckCommand(["--base", baseSha, "--receipt", path], {
      cwd: repoDir,
      host: nodeHost(),
      now: () => FIXED_NOW_MS,
    });
    expect(res.code, res.stderr).toBe(0);
    expect(res.receipt).toBeDefined();
  });

  test.each([
    { label: "project json with suffix", path: ".superman-ci/top.json.txt" },
    { label: "nested .superman-ci dir", path: "sub/.superman-ci/top.json" },
    { label: "git superman suffix", path: ".git/superman/r.json.txt" },
    { label: "git nested superman", path: ".git/other/superman/r.json" },
    { label: "git receipts subdirectory", path: ".git/superman/receipts/sub/r.json" },
    { label: "superman dir outside git", path: "superman/receipts/r.json" },
  ])("rejects unsafe receipt path $label", async ({ path }) => {
    const res = await runWikiCheckCommand(["--base", baseSha, "--receipt", path], {
      cwd: repoDir,
      host: nodeHost(),
      now: () => FIXED_NOW_MS,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("receipt path must reside inside");
  });

  test("rejects an existing directory as a receipt path", async () => {
    mkdirSync(join(repoDir, ".superman-ci", "dir.json"), { recursive: true });
    const res = await runWikiCheckCommand(["--base", baseSha, "--receipt", ".superman-ci/dir.json"], {
      cwd: repoDir,
      host: nodeHost(),
      now: () => FIXED_NOW_MS,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("receipt path must be a regular file");
  });

  test("returns exit 2 when default receipt directory resolution fails", async () => {
    const host = interceptGit((args) => args[0] === "rev-parse" && args.includes("--git-path"), {
      status: 1,
      stderr: "no git dir",
    });
    const res = await runWikiCheckCommand(["--base", baseSha], {
      cwd: repoDir,
      host,
      now: () => FIXED_NOW_MS,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("cannot resolve the receipt directory");
  });

  test.each([
    { label: "spawn error", response: { throwNotFound: true } },
    { label: "non-zero exit with output", response: { status: 1, stdout: "/tmp/g\n/tmp/p\n", stderr: "boom" } },
    { label: "empty output", response: { status: 0, stdout: "" } },
    { label: "missing project path", response: { status: 0, stdout: "/tmp/git-only\n" } },
  ])("returns exit 2 when git rev-parse for receipt fails ($label)", async ({ response }) => {
    const host = interceptGit((args) => args.includes("--absolute-git-dir"), response);
    const res = await runWikiCheckCommand(["--base", baseSha, "--receipt", ".superman-ci/fail-meta.json"], {
      cwd: repoDir,
      host,
      now: () => FIXED_NOW_MS,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("cannot resolve repository paths for receipt");
  });

  test("returns exit 2 when writing the receipt file fails", async () => {
    const roDir = join(repoDir, ".superman-ci", "readonly");
    mkdirSync(roDir, { recursive: true });
    chmodSync(roDir, 0o555);
    try {
      const res = await runWikiCheckCommand(["--base", baseSha, "--receipt", ".superman-ci/readonly/r.json"], {
        cwd: repoDir,
        host: nodeHost(),
        now: () => FIXED_NOW_MS,
      });
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("cannot write receipt");
    } finally {
      chmodSync(roDir, 0o755);
    }
  });

  test("isolates wiki check CLI execution from poisoned ambient CI and git env vars without invoking gh", async () => {
    const real = nodeHost();
    let ghInvoked = false;
    const noGhHost: ExecHost = {
      Command: class {
        private readonly inner: InstanceType<ExecHost["Command"]>;
        constructor(program: string, options: ConstructorParameters<ExecHost["Command"]>[1]) {
          if (program === "gh") ghInvoked = true;
          this.inner = new real.Command(program, options);
        }
        spawn() {
          return this.inner.spawn();
        }
      } as unknown as ExecHost["Command"],
      kill: real.kill,
      cwd: real.cwd,
    };
    const res = await withAmbientProcessEnv(POISONED_AMBIENT_ENV, () => {
      expect(git(repoDir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
      return runWikiCheckCommand(["--base", baseSha, "--receipt", ".superman-ci/ambient-isolated.json"], {
        cwd: repoDir,
        host: noGhHost,
        now: () => FIXED_NOW_MS,
      });
    });
    expect(res.code, res.stderr).toBe(0);
    expect(ghInvoked).toBe(false);
  });
});
