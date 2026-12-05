import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import { loadConfigOrFail } from "../src/config.ts";
import type { ExecHost } from "../src/exec.ts";
import type { Http, HttpRequest } from "../src/identity.ts";
import { runNext } from "../src/next.ts";
import { readBaseTickets, readOpenTicketPrs, resolveForgeEnv } from "../src/tickets.ts";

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

function fakeAppHttp(overrides: Record<string, { status?: number; body: unknown }> = {}): {
  http: Http;
  calls: { url: string; init: HttpRequest }[];
} {
  const calls: { url: string; init: HttpRequest }[] = [];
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
  const http: Http = async (url, init) => {
    calls.push({ url, init });
    const route = all[url];
    if (!route) return { status: 404, text: async () => JSON.stringify({ message: "not found" }) };
    return { status: route.status ?? 200, text: async () => JSON.stringify(route.body) };
  };
  return { http, calls };
}

function nextFixture(mode: "machine-user" | "app" = "machine-user") {
  const root = mkdtempSync(join(tmpdir(), "superman-next-"));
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

function routesFor(
  common: string,
  options: { baseTickets: Record<string, string>; openPrs?: unknown[]; closedPrs?: unknown[] },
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

test("next fails closed on missing/blank/malformed blockers, unknown/unbolded statuses, and isolates numeric blockers per spec", async () => {
  const { root, common } = nextFixture();
  const host = fakeHost(
    routesFor(common, {
      baseTickets: {
        ".scratch/spec-a/issues/01-done.md": "# 01: Spec A done\n\nBlocked by: None\n\nStatus: resolved\n",
        ".scratch/spec-b/issues/01-open.md": "# 01: Spec B open\n\nBlocked by: 99\n\nStatus: blocked\n",
        ".scratch/spec-b/issues/02-cross-spec.md":
          "# 02: Blocked by spec-b 01\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n",
        ".scratch/spec-a/issues/03-missing-blocked.md": "# 03: Missing blocked\n\n**Status:** ready-for-agent\n",
        ".scratch/spec-a/issues/04-blank-blocked.md":
          "# 04: Blank blocked\n\n**Blocked by:**   \n\n**Status:** ready-for-agent\n",
        ".scratch/spec-a/issues/05-empty-comma.md":
          "# 05: Empty comma\n\n**Blocked by:** 01, , 01\n\n**Status:** ready-for-agent\n",
        ".scratch/spec-a/issues/06-unknown-status.md":
          "# 06: Unknown status\n\n**Blocked by:** None\n\n**Status:** draft\n",
        ".scratch/spec-a/issues/07-unbolded-open.md":
          "# 07: Unbolded ready\n\nBlocked by: 01\n\nStatus: ready-for-agent\n",
      },
    }),
  );

  const result = await run(["next"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toBe("07 .scratch/spec-a/issues/07-unbolded-open.md — 07: Unbolded ready\n");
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

test("next ignores non-claim files, non-ticket paths, and sorts eligible tickets deterministically", async () => {
  const { root, common } = nextFixture();
  const claimsDir = join(common, "superman", "claims");
  mkdirSync(claimsDir, { recursive: true });
  writeFileSync(join(claimsDir, "README.txt"), "note\n");
  writeFileSync(join(claimsDir, "tmp03.json"), "{}\n");
  writeFileSync(join(claimsDir, "03.json.bak"), "{}\n");

  const decoy = "# 99: Decoy\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n";
  const host = fakeHost(
    routesFor(common, {
      baseTickets: {
        "README.md": decoy,
        "outside/superman-v0/issues/99-outside.md": decoy,
        ".scratch/superman-v0/issues/01-note.txt": decoy,
        ".scratch/superman-v0/issues/99-nested/extra.md": decoy,
        ".scratch/superman-v0/other/01-other.md": decoy,
        ".scratch/superman-v0/issues/foo01-bar.md": decoy,
        ".scratch//issues/01-empty-slug.md": decoy,
        ".scratch/superman-v0/issues/00-zero.md": decoy,
        ".scratch/spec-a/issues/12-no-status.md": "# 12: Missing status\n\n**Blocked by:** None\n",
        ".scratch/spec-a/issues/09-last.md":
          "# 09: Nine   \n\n**Blocked by:**   None   \n\n**Status:**   ready-for-agent   \n\n**Status:** resolved\n**Blocked by:** 99\n",
        ".scratch/spec-b/issues/08-second.md": "# 08: Eight B\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n",
        ".scratch/spec-a/issues/08-first.md": "No heading\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n",
        ".scratch/spec-b/issues/03-third.md": "# 03: Three\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n",
      },
    }),
  );

  const result = await run(["next"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toBe(
    [
      "03 .scratch/spec-b/issues/03-third.md — 03: Three",
      "08 .scratch/spec-a/issues/08-first.md — ticket 08",
      "08 .scratch/spec-b/issues/08-second.md — 08: Eight B",
      "09 .scratch/spec-a/issues/09-last.md — 09: Nine",
      "",
    ].join("\n"),
  );
});

test("next fails closed on duplicate open numbers, blank first blockers, and non-spec or boundary-mismatch blockers", async () => {
  const { root, common } = nextFixture();
  const host = fakeHost(
    routesFor(common, {
      baseTickets: {
        ".scratch/spec-c/issues/01-done.md": "# 01: Done\n\n**Blocked by:** None\n\n**Status:** resolved\n",
        ".scratch/spec-c/issues/01-reopened.md": "# 01: Reopened\n\n**Blocked by:** 99\n\n**Status:** blocked\n",
        ".scratch/spec-c/issues/02-still-blocked.md":
          "# 02: Blocked\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n",
        ".scratch/spec-d/issues/01-done.md": "# 01: Done\n\n**Blocked by:** None\n\n**Status:** resolved\n",
        ".scratch/spec-d/issues/02-blank-then-none.md":
          "# 02: Blank\n\n**Blocked by:**   \n\n**Status:** ready-for-agent\n\nBlocked by: None\n",
        ".scratch/spec-d/issues/03-non-spec-pr.md":
          "# 03: Chore\n\n**Blocked by:** chore/other\n\n**Status:** ready-for-agent\n",
        ".scratch/spec-d/issues/04-prefix-spec.md":
          "# 04: Prefix\n\n**Blocked by:** xspec/ok\n\n**Status:** ready-for-agent\n",
        ".scratch/spec-d/issues/05-nested-spec.md":
          "# 05: Nested\n\n**Blocked by:** spec/ok/extra\n\n**Status:** ready-for-agent\n",
        ".scratch/spec-d/issues/06-plus-num.md": "# 06: Plus\n\n**Blocked by:** +01\n\n**Status:** ready-for-agent\n",
        ".scratch/spec-d/issues/07-exp-num.md": "# 07: Exp\n\n**Blocked by:** 1e0\n\n**Status:** ready-for-agent\n",
        ".scratch/spec-d/issues/10-none-extra.md":
          "# 10: NoneExtra\n\n**Blocked by:** None-extra\n\n**Status:** ready-for-agent\n",
        ".scratch/spec-d/issues/11-xnone.md": "# 11: XNone\n\n**Blocked by:** xnone\n\n**Status:** ready-for-agent\n",
        ".scratch/spec-d/issues/12-unmerged-spec.md":
          "# 12: Unmerged spec\n\n**Blocked by:** spec/not-merged\n\n**Status:** ready-for-agent\n",
      },
      closedPrs: [
        { merged_at: "2026-12-04T22:30:00Z", head: { ref: "chore/other" } },
        { merged_at: "2026-12-04T22:30:00Z", head: { ref: "xspec/ok" } },
        { merged_at: "2026-12-04T22:30:00Z", head: { ref: "spec/ok/extra" } },
      ],
    }),
  );

  const result = await run(["next"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(result).toEqual({ code: 0, stdout: "next: no eligible tickets\n", stderr: "" });
});

test("next handles missing config/host, raw host errors, and default process.env forwarding", async () => {
  const emptyDir = mkdtempSync(join(tmpdir(), "superman-next-noconfig-"));
  directories.push(emptyDir);
  const noCfg = await runNext({ cwd: emptyDir, host: fakeHost([]) });
  expect(noCfg.code).toBe(2);
  expect(noCfg.stderr).toContain("superman.config.json");

  const { root, common } = nextFixture();
  expect(await runNext({ cwd: root })).toEqual({ code: 2, stdout: "", stderr: "next: no exec host\n" });

  const throwingHost: ExecHost = {
    Command: class {
      constructor() {
        throw new Error("boom-next");
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
  };
  await expect(runNext({ cwd: root, host: throwingHost })).rejects.toThrow("boom-next");

  let seenEnv: Record<string, string> | undefined;
  let seenClearEnv: boolean | undefined;
  const baseHost = fakeHost(routesFor(common, { baseTickets: {} }));
  const spyHost: ExecHost = {
    Command: class {
      private readonly inner: { spawn: () => unknown };
      constructor(program: string, options: { args: string[]; env?: Record<string, string>; clearEnv?: boolean }) {
        seenEnv = options.env;
        seenClearEnv = options.clearEnv;
        this.inner = new baseHost.Command(program, options as never);
      }
      spawn() {
        return this.inner.spawn();
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
  };
  const defaultEnvRes = await runNext({ cwd: root, host: spyHost });
  expect(defaultEnvRes.code).toBe(0);
  expect(seenClearEnv).toBe(true);
  expect(seenEnv).toBeDefined();
});

test("next honors default and custom tracker roots, branch templates, and blank NDJSON lines", async () => {
  const { root, common } = nextFixture();
  const cfg = JSON.parse(machineUserValid) as Record<string, unknown>;
  delete cfg.tracker;
  delete cfg.branches;
  writeFileSync(join(root, "superman.config.json"), JSON.stringify(cfg));
  const fallbackHost = fakeHost([
    ...routesFor(common, {
      baseTickets: {
        ".scratch/demo/issues/01-a.md": "# 01: A\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n",
      },
    }).slice(0, -2),
    {
      program: "gh",
      args: [
        "api",
        "--paginate",
        "--jq",
        "[.[] | {number, head: {ref: .head.ref}}]",
        "repos/r3dlex/superman/pulls?state=open&per_page=100",
      ],
      stdout: '[{"number":1,"head":{"ref":"ticket/demo-01"}}]\n   \n',
    },
  ]);
  expect((await runNext({ cwd: root, host: fallbackHost, env: { PATH: "/bin" } })).stdout).toBe(
    "next: no eligible tickets\n",
  );

  const customCfg = JSON.parse(machineUserValid) as Record<string, unknown>;
  customCfg.tracker = { kind: "local", root: "sub/tracker//" };
  customCfg.branches = { spec: "spec/{slug}", ticket: "work/{slug}-{nn}" };
  writeFileSync(join(root, "superman.config.json"), JSON.stringify(customCfg));
  const customHost = fakeHost(
    routesFor(common, {
      baseTickets: {
        "sub/tracker/demo/issues/01-one.md": "# 01: One\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n",
        "sub/tracker/demo/issues/02-two.md": "# 02: Two\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n",
      },
      openPrs: [
        { number: 1, head: { ref: "work/demo-01" } },
        { number: 2, head: { ref: "work/demo-00" } },
      ],
    }),
  );
  const customRes = await runNext({ cwd: root, host: customHost, env: { PATH: "/bin" } });
  expect(customRes.code, customRes.stderr).toBe(0);
  expect(customRes.stdout).toBe("02 sub/tracker/demo/issues/02-two.md — 02: Two\n");
});

test("next ignores malformed branch templates without placeholders and rejects empty git common-dir", async () => {
  const { root, common } = nextFixture();
  const customCfg = JSON.parse(machineUserValid) as Record<string, unknown>;
  for (const template of ["ticket/{nn}", "ticket/{slug}", "ticket/literal"]) {
    customCfg.branches = { spec: "spec/{slug}", ticket: template };
    writeFileSync(join(root, "superman.config.json"), JSON.stringify(customCfg));
    const tHost = fakeHost(
      routesFor(common, {
        baseTickets: {
          ".scratch/demo/issues/01-one.md": "# 01: One\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n",
        },
        openPrs: [
          { number: 1, head: { ref: "ticket/01" } },
          { number: 2, head: { ref: "ticket/demo" } },
          { number: 3, head: { ref: "ticket/literal" } },
        ],
      }),
    );
    expect((await runNext({ cwd: root, host: tHost, env: { PATH: "/bin" } })).stdout).toBe(
      "01 .scratch/demo/issues/01-one.md — 01: One\n",
    );
  }

  writeFileSync(join(root, "superman.config.json"), machineUserValid);
  expect(
    await runNext({
      cwd: root,
      host: fakeHost([{ program: "git", args: ["rev-parse", "--git-common-dir"], stdout: "   \n" }]),
      env: { PATH: "/bin" },
    }),
  ).toEqual({ code: 2, stdout: "", stderr: "next: cannot resolve git common dir\n" });
});

test("next rejects malformed open and closed forge API responses with exit 2", async () => {
  const { root, common } = nextFixture();
  const openArgs = [
    "api",
    "--paginate",
    "--jq",
    "[.[] | {number, head: {ref: .head.ref}}]",
    "repos/r3dlex/superman/pulls?state=open&per_page=100",
  ];
  for (const stdout of [
    "",
    "not-json\n",
    "{}\n",
    "[null]\n",
    '[{"number":"bad","head":{"ref":"ticket/demo-01"}}]\n',
    '[{"number":1,"head":null}]\n',
    '[{"number":1,"head":{"ref":""}}]\n',
  ]) {
    const routes = [...routesFor(common, { baseTickets: {} }).slice(0, -2), { program: "gh", args: openArgs, stdout }];
    expect(await runNext({ cwd: root, host: fakeHost(routes), env: { PATH: "/bin" } })).toEqual({
      code: 2,
      stdout: "",
      stderr: "next: cannot read open PRs\n",
    });
  }

  const closedArgs = [
    "api",
    "--paginate",
    "--jq",
    "[.[] | select(.merged_at != null) | {merged_at, head: {ref: .head.ref}}]",
    "repos/r3dlex/superman/pulls?state=closed&base=main&per_page=100",
  ];
  for (const stdout of ["[null]\n", '[{"merged_at":"2026-01-01","head":null}]\n']) {
    const base = {
      ".scratch/demo/issues/01-spec.md": "# 01: Spec\n\n**Blocked by:** spec/a\n\n**Status:** ready-for-agent\n",
    };
    const routes = [
      ...routesFor(common, { baseTickets: base }).slice(0, -1),
      { program: "gh", args: closedArgs, stdout },
    ];
    expect(await runNext({ cwd: root, host: fakeHost(routes), env: { PATH: "/bin" } })).toEqual({
      code: 2,
      stdout: "",
      stderr: "next: cannot read merged activation PRs\n",
    });
  }
});

test("ticket readers return null blockedBy for blank headers and ignore ticket-00 or placeholder-less branch refs", async () => {
  const { root, common } = nextFixture();
  const baseHost = fakeHost(
    routesFor(common, {
      baseTickets: {
        ".scratch/demo/issues/01-blank.md": "# 01: Blank\n\n**Blocked by:**   \n\n**Status:** ready-for-agent\n",
      },
      openPrs: [{ number: 1, head: { ref: "ticket/demo-00" } }],
    }),
  );
  const loaded = loadConfigOrFail(root);
  expect(loaded.ok).toBe(true);
  if (!loaded.ok) return;
  const config = loaded.config;
  const ctx = { cwd: root, host: baseHost, env: { PATH: "/bin" } };
  const tickets = await readBaseTickets(ctx, config);
  expect(tickets).toHaveLength(1);
  expect(tickets[0]?.blockedBy).toBeNull();
  expect(await readOpenTicketPrs(ctx, config)).toEqual([]);

  for (const [template, ref] of [
    ["ticket/{nn}", "ticket/01"],
    ["ticket/{slug}", "ticket/demo"],
    ["ticket/literal", "ticket/literal"],
  ] as const) {
    const customConfig = { ...config, branches: { spec: "spec/{slug}", ticket: template } };
    const host = fakeHost(routesFor(common, { baseTickets: {}, openPrs: [{ number: 2, head: { ref } }] }));
    expect(await readOpenTicketPrs({ cwd: root, host, env: { PATH: "/bin" } }, customConfig)).toEqual([]);
  }
});

test("next mints one App installation token in app mode and forwards machine-user GITHUB_TOKEN", async () => {
  const { root, common, keyPath } = nextFixture("app");
  const baseTickets = {
    ".scratch/superman-v0/issues/08-app.md":
      "# 08: App auth\n\n**Blocked by:** spec/superman-v0-harden-policy\n\n**Status:** ready-for-agent\n",
  };
  const routes = routesFor(common, {
    baseTickets,
    closedPrs: [{ number: 19, merged_at: "2026-12-04T22:30:00Z", head: { ref: "spec/superman-v0-harden-policy" } }],
  });

  const { host, calls } = fakeHostWithCalls(routes);
  const fakeHttp = fakeAppHttp();
  const ok = await run(["next"], {
    cwd: root,
    host,
    env: { PATH: "/bin", SUPERMAN_APP_KEY_PATH: keyPath },
    http: fakeHttp.http,
    now: () => APP_NOW,
  });
  expect(ok.code, ok.stderr).toBe(0);
  expect(ok.stdout).toBe("08 .scratch/superman-v0/issues/08-app.md — 08: App auth\n");
  const ghCalls = calls.filter((call) => call.program === "gh");
  expect(ghCalls).toHaveLength(2);
  for (const call of ghCalls) expect(call.env.GH_TOKEN).toBe(APP_TOKEN);
  expect(fakeHttp.calls.filter((call) => call.url.endsWith("/access_tokens"))).toHaveLength(1);

  const machine = nextFixture("machine-user");
  const loaded = loadConfigOrFail(machine.root);
  expect(loaded.ok).toBe(true);
  if (loaded.ok) {
    const bareEnv = { PATH: "/bin" };
    const unchanged = await resolveForgeEnv({ cwd: machine.root, host, env: bareEnv }, loaded.config);
    expect(unchanged).toBe(bareEnv);
    expect("GH_TOKEN" in unchanged).toBe(false);
  }
  const machineHost = fakeHostWithCalls(routesFor(machine.common, { baseTickets: {} }));
  const machineRes = await run(["next"], {
    cwd: machine.root,
    host: machineHost.host,
    env: { PATH: "/bin", GITHUB_TOKEN: "bot-pat" },
  });
  expect(machineRes.code, machineRes.stderr).toBe(0);
  expect(machineHost.calls.find((call) => call.program === "gh")?.env.GH_TOKEN).toBe("bot-pat");
});

test("next fails closed on App IdentityError without calling gh and rethrows non-IdentityError", async () => {
  const { root, common, keyPath } = nextFixture("app");
  const routes = routesFor(common, { baseTickets: {} });

  const missingKeyHost = fakeHostWithCalls(routes);
  const missingKey = await run(["next"], {
    cwd: root,
    host: missingKeyHost.host,
    env: { PATH: "/bin" },
    http: fakeAppHttp().http,
    now: () => APP_NOW,
  });
  expect(missingKey.code).toBe(1);
  expect(missingKey.stderr).toContain("SUPERMAN_APP_KEY_PATH");
  expect(missingKeyHost.calls.filter((call) => call.program === "gh")).toHaveLength(0);

  const apiFailHost = fakeHostWithCalls(routes);
  const apiFail = await run(["next"], {
    cwd: root,
    host: apiFailHost.host,
    env: { PATH: "/bin", SUPERMAN_APP_KEY_PATH: keyPath },
    http: fakeAppHttp({ "https://api.github.com/app": { status: 500, body: { message: "boom" } } }).http,
    now: () => APP_NOW,
  });
  expect(apiFail.code).toBe(2);
  expect(apiFail.stderr).toContain("500");
  expect(apiFailHost.calls.filter((call) => call.program === "gh")).toHaveLength(0);

  await expect(
    runNext({
      cwd: root,
      host: fakeHost(routes),
      env: { PATH: "/bin", SUPERMAN_APP_KEY_PATH: keyPath },
      http: fakeAppHttp().http,
      now: () => {
        throw new Error("clock-boom");
      },
    }),
  ).rejects.toThrow("clock-boom");
});

test("next does not fall through to a later Status line when the first Status header is blank", async () => {
  const { root, common } = nextFixture();
  const host = fakeHost(
    routesFor(common, {
      baseTickets: {
        ".scratch/spec-a/issues/10-blank-status.md":
          "# 10: Blank status\n\n**Blocked by:** None\n\n**Status:**   \n\nStatus: ready-for-agent\n",
      },
    }),
  );
  const result = await run(["next"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(result).toEqual({ code: 0, stdout: "next: no eligible tickets\n", stderr: "" });
});
