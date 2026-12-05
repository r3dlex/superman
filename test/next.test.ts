import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

type Route = {
  program: string;
  args?: string[];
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

function nextFixture() {
  const root = mkdtempSync(join(tmpdir(), "superman-next-"));
  directories.push(root);
  const common = join(root, ".git");
  mkdirSync(common, { recursive: true });
  writeFileSync(join(root, "superman.config.json"), valid);
  return { root, common };
}

function routesFor(
  common: string,
  options: {
    baseTickets: Record<string, string>;
    openPrs?: unknown[];
    closedPrs?: unknown[];
  },
): Route[] {
  const paths = Object.keys(options.baseTickets);
  return [
    { program: "git", args: ["rev-parse", "--git-common-dir"], stdout: `${common}\n` },
    { program: "git", args: ["rev-parse", "--verify", "origin/main"], stdout: `${"a".repeat(40)}\n` },
    { program: "git", args: ["ls-tree", "-r", "--name-only", "origin/main"], stdout: `${paths.join("\n")}\n` },
    ...paths.map((path) => ({
      program: "git",
      args: ["show", `origin/main:${path}`],
      stdout: options.baseTickets[path] ?? "",
    })),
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
    {
      program: "gh",
      args: [
        "api",
        "--paginate",
        "--jq",
        "[.[] | select(.merged_at != null) | {merged_at, head: {ref: .head.ref}}]",
        "repos/r3dlex/superman/pulls?state=closed&base=main&per_page=100",
      ],
      stdout: `${JSON.stringify(options.closedPrs ?? [])}\n`,
    },
  ];
}

function seedDirtyWorktreeAndClaim(root: string, common: string): void {
  mkdirSync(join(root, ".scratch", "superman-v0", "issues"), { recursive: true });
  writeFileSync(
    join(root, ".scratch", "superman-v0", "issues", "03-doctor.md"),
    "# 03: Doctor\n\n**Blocked by:** None\n\n**Status:** resolved\n",
  );
  writeFileSync(
    join(root, ".scratch", "superman-v0", "issues", "77-brought.md"),
    "# 77: Brought bug\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n",
  );
  mkdirSync(join(common, "superman", "claims"), { recursive: true });
  writeFileSync(
    join(common, "superman", "claims", "05.json"),
    JSON.stringify({
      schema: "superman.claim/1",
      number: 5,
      ticket: ".scratch/superman-v0/issues/05-claimed.md",
      brought: false,
      worktree: root,
      pid: process.pid,
      hostname: "local",
      claimedAt: "2026-12-04T00:00:00.000Z",
    }),
  );
}

test("next lists only merged-base eligible tickets with verified blockers and excludes claims, open PRs, post-v0, and brought tickets", async () => {
  const { root, common } = nextFixture();
  seedDirtyWorktreeAndClaim(root, common);

  const host = fakeHost(
    routesFor(common, {
      baseTickets: {
        ".scratch/superman-v0/issues/01-done.md": "# 01: Done\n\n**Blocked by:** None\n\n**Status:** resolved\n",
        ".scratch/superman-v0/issues/03-doctor.md":
          "# 03: Doctor\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n",
        ".scratch/superman-v0/issues/04-blocked-by-unmerged.md":
          "# 04: Blocked by unmerged 03\n\n**Blocked by:** 03\n\n**Status:** ready-for-agent\n",
        ".scratch/superman-v0/issues/05-claimed.md":
          "# 05: Claimed locally\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n",
        ".scratch/superman-v0/issues/06-open-pr.md":
          "# 06: Has open PR\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n",
        ".scratch/superman-v0/issues/08-spec-verified.md":
          "# 08: Activated spec\n\n**Blocked by:** 01, spec/superman-v0-harden-policy\n\n**Status:** ready-for-agent\n",
        ".scratch/superman-v0/issues/09-spec-unmerged.md":
          "# 09: Unmerged spec\n\n**Blocked by:** 01, spec/superman-v0-deno-cutover\n\n**Status:** ready-for-agent\n",
        ".scratch/superman-v0/issues/10-unknown-blocker.md":
          "# 10: Unknown prerequisite\n\n**Blocked by:** Gate 1 bootstrap\n\n**Status:** ready-for-agent\n",
        ".scratch/superman-v0/issues/25-post-v0.md": "# 25: Post-v0\n\n**Blocked by:** 01\n\n**Status:** post-v0\n",
      },
      openPrs: [
        { number: 60, head: { ref: "ticket/superman-v0-06" } },
        { number: 61, head: { ref: "spec/demo-08" } },
      ],
      closedPrs: [
        { number: 19, merged_at: "2026-12-04T22:30:00Z", head: { ref: "spec/superman-v0-harden-policy" } },
        { number: 21, merged_at: null, head: { ref: "spec/superman-v0-deno-cutover" } },
      ],
    }),
  );

  const result = await run(["next"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toBe(
    [
      "03 .scratch/superman-v0/issues/03-doctor.md — 03: Doctor",
      "08 .scratch/superman-v0/issues/08-spec-verified.md — 08: Activated spec",
      "",
    ].join("\n"),
  );
});

test("next reports when no tickets are eligible and skips closed-PR lookup when no spec blockers exist", async () => {
  const { root, common } = nextFixture();
  const host = fakeHost([
    { program: "git", args: ["rev-parse", "--git-common-dir"], stdout: `${common}\n` },
    { program: "git", args: ["rev-parse", "--verify", "origin/main"], stdout: `${"a".repeat(40)}\n` },
    {
      program: "git",
      args: ["ls-tree", "-r", "--name-only", "origin/main"],
      stdout: ".scratch/superman-v0/issues/01-done.md\n",
    },
    {
      program: "git",
      args: ["show", "origin/main:.scratch/superman-v0/issues/01-done.md"],
      stdout: "# 01: Done\n\n**Blocked by:** None\n\n**Status:** resolved\n",
    },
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

  const result = await run(["next"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(result).toEqual({ code: 0, stdout: "next: no eligible tickets\n", stderr: "" });
});

test("next fails with exit 2 when base or forge queries fail", async () => {
  const { root, common } = nextFixture();
  const host = fakeHost([
    { program: "git", args: ["rev-parse", "--git-common-dir"], stdout: `${common}\n` },
    { program: "git", args: ["rev-parse", "--verify", "origin/main"], code: 1 },
  ]);
  const result = await run(["next"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("base origin/main is missing");
});
