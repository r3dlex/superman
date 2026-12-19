import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { run as cliRun } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import type { Http, HttpRequest } from "../src/identity.ts";
import { hangingChild } from "./helpers/hangingChild.ts";

// The base's run() carries the ticket 02 options/result. The cast keeps G9's
// base compile to missing modules instead of properties this ticket adds.
type OpenResult = { code: 0 | 1 | 2; stdout: string; stderr: string };
type OpenOptions = { cwd: string; host?: ExecHost; env?: NodeJS.ProcessEnv; http?: Http; now?: () => number };
const run = cliRun as unknown as (args: string[], options: OpenOptions) => Promise<OpenResult>;

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const valid = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const HEAD_SHA = "b".repeat(40);
const APP_TOKEN = "ghs_installation_token";
const MACHINE_TOKEN = "bot-pat";
const now = 1_700_000_000_000;

function validBody(summary: string): string {
  return [
    "Ticket: .scratch/superman-v0/issues/03-doctor.md",
    "",
    "## Summary",
    "",
    summary,
    "",
    "## Agent's choices for review",
    "",
    "none",
    "",
    "## Evidence",
    "",
    "Tests pass.",
    "",
    "## Merge Danger",
    "",
    "Low.",
    "",
    "## Rule conflict",
    "",
    "None.",
  ].join("\n");
}
const BRANCH = "ticket/superman-v0-03";
const TICKET = ".scratch/superman-v0/issues/03-doctor.md";
const BROUGHT_BRANCH = "ticket/superman-v0-77";
const BROUGHT_TICKET = ".scratch/superman-v0/issues/77-bug.md";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const EXPECTED_PERMISSIONS = {
  actions: "read",
  checks: "read",
  contents: "write",
  metadata: "read",
  pull_requests: "write",
  statuses: "read",
  workflows: "write",
};

type Mode = "app" | "machine-user";

type Fixture = { root: string; key: string; env: Record<string, string | undefined> };

function fixture(
  mode: Mode,
  ticketPath = TICKET,
  ticket = "# 03: Agent identity\n\n**Status:** ready-for-agent\n**Kind:** behavior\n",
): Fixture {
  const root = mkdtempSync(join(tmpdir(), "superman-pr-"));
  directories.push(root);
  const config = JSON.parse(valid) as Record<string, unknown>;
  const identity = config.identity as Record<string, unknown>;
  if (mode === "machine-user") identity.agent = { mode: "machine-user", login: "r3dlex-bot" };
  writeFileSync(join(root, "superman.config.json"), JSON.stringify(config));
  mkdirSync(dirname(join(root, ticketPath)), { recursive: true });
  writeFileSync(join(root, ticketPath), ticket);
  const key = join(root, "app.pem");
  writeFileSync(key, privateKey);
  chmodSync(key, 0o600);
  return {
    root,
    key,
    env: mode === "app" ? { SUPERMAN_APP_KEY_PATH: key, PATH: "/bin" } : { GH_TOKEN: MACHINE_TOKEN, PATH: "/bin" },
  };
}

type Route = {
  program: string;
  args?: string[];
  startsWith?: string;
  stdout?: string;
  stderr?: string;
  code?: number;
  missing?: boolean;
  hang?: boolean;
};

type Host = { host: ExecHost; calls: { program: string; args: string[]; env: Record<string, string> }[] };

const OPEN_PRS_JQ =
  "[.[] | {number, draft, user: (if .user then {login: .user.login} else null end), head: {ref: .head.ref, repo: (if .head.repo then {owner: {login: .head.repo.owner.login}} else null end)}}]";
const OPEN_PRS_ARGS = ["api", "--paginate", "--jq", OPEN_PRS_JQ, "repos/r3dlex/superman/pulls?state=open&per_page=100"];

function fakeHost(routes: Route[]): Host {
  const calls: { program: string; args: string[]; env: Record<string, string> }[] = [];
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly route: Route;
    constructor(program: string, options: { args: string[]; env?: Record<string, string>; cwd?: string }) {
      calls.push({ program, args: options.args, env: options.env ?? {} });
      const shown =
        options.args[0] === "show" && options.args[1]?.startsWith("HEAD:") ? options.args[1].slice(5) : undefined;
      const route =
        routes.findLast(
          (entry) =>
            (entry.program === program || program.endsWith(`/${entry.program}`)) &&
            (entry.args === undefined || entry.args.join("\u0000") === options.args.join("\u0000")) &&
            (entry.startsWith === undefined || options.args.join(" ").startsWith(entry.startsWith)),
        ) ?? (shown && options.cwd ? { program, stdout: readFileSync(join(options.cwd, shown), "utf8") } : undefined);
      if (!route) throw new Error(`unexpected ${program} ${options.args.join(" ")}`);
      if (route.missing) throw Object.assign(new Error(`missing ${program}`), { name: "NotFound" });
      this.route = route;
    }
    spawn() {
      if (this.route.hang) return hangingChild();
      return {
        pid: 1,
        stdout: stream(this.route.stdout ?? ""),
        stderr: stream(this.route.stderr ?? ""),
        status: Promise.resolve({ code: this.route.code ?? 0, signal: null }),
        kill() {},
      };
    }
  }
  return {
    host: { Command: FakeCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" },
    calls,
  };
}

type Call = { url: string; init: HttpRequest };

function fakeHttp(routes: Record<string, { status?: number; body: unknown }> = {}): { http: Http; calls: Call[] } {
  const calls: Call[] = [];
  const all: Record<string, { status?: number; body: unknown }> = {
    "https://api.github.com/app": { body: { id: 123456, slug: "r3dlex-superman-bot" } },
    "https://api.github.com/app/installations?per_page=100": {
      body: [
        {
          id: 99,
          app_id: 123456,
          account: { login: "r3dlex" },
          permissions: EXPECTED_PERMISSIONS,
          repository_selection: "selected",
        },
      ],
    },
    "https://api.github.com/app/installations/99": {
      body: {
        id: 99,
        app_id: 123456,
        account: { login: "r3dlex" },
        permissions: EXPECTED_PERMISSIONS,
        repository_selection: "selected",
      },
    },
    "https://api.github.com/app/installations/99/access_tokens": {
      body: {
        token: APP_TOKEN,
        expires_at: new Date(now + 3_600_000).toISOString(),
        permissions: EXPECTED_PERMISSIONS,
        repository_selection: "selected",
      },
    },
    "https://api.github.com/installation/repositories?per_page=100&page=1": {
      body: { total_count: 1, repositories: [{ full_name: "r3dlex/superman" }] },
    },
    ...routes,
  };
  const http: Http = async (url: string, init: HttpRequest) => {
    calls.push({ url, init });
    const route = all[url];
    if (!route) return { status: 404, text: async () => JSON.stringify({ message: "not found" }) };
    return { status: route.status ?? 200, text: async () => JSON.stringify(route.body) };
  };
  return { http, calls };
}

type Pr = {
  number: number;
  headRefName: string;
  url: string;
  isDraft: boolean;
  author: { login: string };
  headRepositoryOwner?: { login: string };
};

type RouteOptions = {
  branch?: string;
  baseFiles?: string[];
  changes?: string[];
  diff?: string;
  lsTree?: string;
  prs?: Pr[];
  pushRemote?: string;
  view?: Record<string, unknown>;
  createUrl?: string;
  ready?: Route;
  list?: Route;
};

function prRoutes(options: RouteOptions = {}): Route[] {
  const branch = options.branch ?? BRANCH;
  const ticketPath = branch === BROUGHT_BRANCH ? BROUGHT_TICKET : TICKET;
  const baseFiles = options.baseFiles ?? [ticketPath];
  const changes = options.changes ?? [`M\t${ticketPath}`];
  const prs = options.prs ?? [];
  const pushRemote = options.pushRemote ?? "https://github.com/r3dlex/superman.git";
  const view = options.view ?? {
    number: 42,
    url: "https://github.com/r3dlex/superman/pull/42",
    headRefOid: HEAD_SHA,
    isDraft: false,
    author: { login: "r3dlex-superman-bot[bot]" },
    headRefName: branch,
    headRepositoryOwner: { login: "r3dlex" },
  };
  return [
    { program: "git", args: ["rev-parse", "--abbrev-ref", "HEAD"], stdout: `${branch}\n` },
    { program: "git", args: ["rev-parse", "--verify", "origin/main"], stdout: `${"a".repeat(40)}\n` },
    // Retained for G9 base replay (d37ff73): base `pr open` calls --push without --all.
    { program: "git", args: ["remote", "get-url", "--push", "origin"], stdout: `${pushRemote}\n` },
    { program: "git", args: ["remote", "get-url", "--push", "--all", "origin"], stdout: `${pushRemote}\n` },
    { program: "git", args: ["ls-tree", "-r", "--name-only", "origin/main"], stdout: `${baseFiles.join("\n")}\n` },
    { program: "git", args: ["diff", "--name-status", "origin/main...HEAD"], stdout: `${changes.join("\n")}\n` },
    {
      program: "git",
      args: ["diff", "--unified=0", "origin/main...HEAD", "--", ticketPath],
      stdout:
        options.diff ??
        "diff --git a/t b\n--- a/t\n+++ b/t\n@@ -4 +4 @@\n-**Status:** blocked\n+**Status:** ready-for-agent\n",
    },
    {
      program: "git",
      args: ["ls-tree", "HEAD", "--", ticketPath],
      stdout: options.lsTree ?? `100644 blob ${"c".repeat(40)}\t${ticketPath}\n`,
    },
    // Retained for G9 base replay (d37ff73): base `pr open` runs bare `git push`.
    { program: "git", startsWith: "push", stdout: "" },
    { program: "git", startsWith: "-c core.askPass=", stdout: "" },
    { program: "gh", args: ["api", "/user"], stdout: '{"login":"r3dlex-bot"}\n' },
    // Retained for G9 base replay (d37ff73): base `pr open` lists PRs via `gh pr list`.
    { program: "gh", startsWith: "pr list", stdout: `${JSON.stringify(prs)}\n` },
    {
      program: "gh",
      args: OPEN_PRS_ARGS,
      stdout: `${JSON.stringify(
        prs.map((pr) => ({
          number: pr.number,
          draft: pr.isDraft,
          user: pr.author,
          head: {
            ref: pr.headRefName,
            repo: pr.headRepositoryOwner ? { owner: pr.headRepositoryOwner } : null,
          },
        })),
      )}\n`,
    },
    {
      program: "gh",
      startsWith: "pr create",
      stdout: `${options.createUrl ?? "https://github.com/r3dlex/superman/pull/42"}\n`,
    },
    { program: "gh", startsWith: "pr view", stdout: `${JSON.stringify(view)}\n` },
    { program: "gh", startsWith: "pr ready", stdout: "" },
    ...(options.list ? [options.list] : []),
    ...(options.ready ? [options.ready] : []),
  ];
}

async function open(
  data: Fixture,
  routes: Route[],
  args: string[] = ["pr", "open", "03"],
  http = fakeHttp(),
  env = data.env,
) {
  const fake = fakeHost(routes);
  const result = await run(args, { cwd: data.root, host: fake.host, env, http: http.http, now: () => now });
  return { result, calls: fake.calls, http: http.calls };
}

function argv(calls: Host["calls"]): string[] {
  return calls.flatMap((call) => [call.program, ...call.args]);
}

function expectNoCredential(calls: Host["calls"], result: { stdout: string; stderr: string }, token: string) {
  expect(argv(calls).some((arg) => arg.includes(token))).toBe(false);
  expect(result.stdout).not.toContain(token);
  expect(result.stderr).not.toContain(token);
}

test("app mode pushes and opens a draft PR through the minted token without leaking it", async () => {
  const data = fixture("app");
  const fakeHttpClient = fakeHttp();
  const view = {
    number: 42,
    url: "https://github.com/r3dlex/superman/pull/42",
    headRefOid: HEAD_SHA,
    isDraft: true,
    author: { login: "r3dlex-superman-bot[bot]" },
    headRefName: BRANCH,
    headRepositoryOwner: { login: "r3dlex" },
  };
  const { result, calls, http } = await open(
    data,
    prRoutes({ view, createUrl: "https://github.com/r3dlex/superman/pull/42" }),
    ["pr", "open", "03", "--draft"],
    fakeHttpClient,
  );

  expect(result).toEqual({
    code: 0,
    stdout: `pr: r3dlex/superman#42 https://github.com/r3dlex/superman/pull/42 head=${HEAD_SHA} draft=true\n`,
    stderr: "",
  });
  const push = calls.find((call) => call.program === "git" && call.args.includes("push"));
  expect(push?.args).toEqual([
    "-c",
    "core.askPass=",
    "-c",
    "credential.helper=",
    "-c",
    "credential.helper=!gh auth git-credential",
    "push",
    "origin",
    `HEAD:${BRANCH}`,
  ]);
  expect(push?.env).toMatchObject({
    GH_TOKEN: APP_TOKEN,
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GIT_TERMINAL_PROMPT: "0",
  });
  const create = calls.find((call) => call.program === "gh" && call.args[0] === "pr" && call.args[1] === "create");
  expect(create?.args).toEqual(
    expect.arrayContaining(["--repo", "r3dlex/superman", "--head", BRANCH, "--base", "main", "--draft"]),
  );
  expect(create?.env.GH_TOKEN).toBe(APP_TOKEN);
  expect(http.some((call) => call.url.endsWith("/user"))).toBe(false);
  expect(calls.some((call) => call.program === "gh" && call.args.includes("/user"))).toBe(false);
  expectNoCredential(calls, result, APP_TOKEN);
  expect(argv(calls).some((arg) => /pr (review|merge)|--add-reviewer/u.test(arg))).toBe(false);
});

test("machine-user mode pushes to the bot fork and opens a PR as the fork head", async () => {
  const data = fixture("machine-user");
  const view = {
    number: 42,
    url: "https://github.com/r3dlex/superman/pull/42",
    headRefOid: HEAD_SHA,
    isDraft: false,
    author: { login: "r3dlex-bot" },
    headRefName: BRANCH,
    headRepositoryOwner: { login: "r3dlex-bot" },
  };
  const { result, calls } = await open(
    data,
    prRoutes({
      view,
      pushRemote: "https://github.com/r3dlex-bot/superman.git",
    }),
  );

  expect(result.code).toBe(0);
  expect(result.stdout).toBe(
    `pr: r3dlex/superman#42 https://github.com/r3dlex/superman/pull/42 head=${HEAD_SHA} draft=false\n`,
  );
  const push = calls.find((call) => call.program === "git" && call.args.includes("push"));
  expect(push?.args).toEqual([
    "-c",
    "core.askPass=",
    "-c",
    "credential.helper=",
    "-c",
    "credential.helper=!gh auth git-credential",
    "push",
    "origin",
    `HEAD:${BRANCH}`,
  ]);
  expect(push?.env).toMatchObject({
    GH_TOKEN: MACHINE_TOKEN,
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GIT_TERMINAL_PROMPT: "0",
  });
  const create = calls.find((call) => call.program === "gh" && call.args[0] === "pr" && call.args[1] === "create");
  expect(create?.args).toEqual(expect.arrayContaining(["--head", `r3dlex-bot:${BRANCH}`, "--base", "main"]));
  expect(create?.args).not.toContain("--draft");
  expect(create?.env.GH_TOKEN).toBe(MACHINE_TOKEN);
  expectNoCredential(calls, result, MACHINE_TOKEN);
});

test("a conflicting ticket claim is refused before any push", async () => {
  const data = fixture("app");
  const { result, calls } = await open(
    data,
    prRoutes({
      prs: [
        {
          number: 7,
          headRefName: "ticket/other-03",
          url: "https://github.com/r3dlex/superman/pull/7",
          isDraft: false,
          author: { login: "someone" },
        },
      ],
    }),
  );
  expect(result).toEqual({
    code: 1,
    stdout: "",
    stderr: "pr open: ticket 03 is already claimed by open PR #7 (ticket/other-03)\n",
  });
  expect(calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(false);
  expect(calls.some((call) => call.program === "gh" && call.args[1] === "create")).toBe(false);
});

test("a same-branch PR by another author is refused", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes({
      prs: [
        {
          number: 7,
          headRefName: BRANCH,
          url: "https://github.com/r3dlex/superman/pull/7",
          isDraft: false,
          author: { login: "someone" },
        },
      ],
    }),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`pr open: ticket branch ${BRANCH} has an open PR by someone\n`);
});

test("the later completed head is pushed to the same draft PR and marked ready", async () => {
  const data = fixture("app");
  const view = {
    number: 42,
    url: "https://github.com/r3dlex/superman/pull/42",
    headRefOid: HEAD_SHA,
    isDraft: false,
    author: { login: "r3dlex-superman-bot[bot]" },
    headRefName: BRANCH,
    headRepositoryOwner: { login: "r3dlex" },
  };
  const { result, calls } = await open(
    data,
    prRoutes({
      view,
      prs: [
        {
          number: 42,
          headRefName: BRANCH,
          url: "https://github.com/r3dlex/superman/pull/42",
          isDraft: true,
          author: { login: "r3dlex-superman-bot[bot]" },
          headRepositoryOwner: { login: "r3dlex" },
        },
      ],
    }),
  );
  expect(result.code).toBe(0);
  expect(calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(true);
  expect(calls.some((call) => call.program === "gh" && call.args[0] === "pr" && call.args[1] === "ready")).toBe(true);
  expect(calls.some((call) => call.program === "gh" && call.args[1] === "create")).toBe(false);
});

test("a brought ticket that adds exactly its one ticket file opens", async () => {
  const data = fixture("machine-user", BROUGHT_TICKET, "# 77: A bug\n\n**Kind:** behavior\n");
  const view = {
    number: 43,
    url: "https://github.com/r3dlex/superman/pull/43",
    headRefOid: HEAD_SHA,
    isDraft: false,
    author: { login: "r3dlex-bot" },
    headRefName: BROUGHT_BRANCH,
    headRepositoryOwner: { login: "r3dlex-bot" },
  };
  const { result, calls } = await open(
    data,
    prRoutes({
      branch: BROUGHT_BRANCH,
      baseFiles: [],
      changes: [`A\t${BROUGHT_TICKET}`, "M\tsrc/x.ts"],
      pushRemote: "https://github.com/r3dlex-bot/superman.git",
      view,
      createUrl: "https://github.com/r3dlex/superman/pull/43",
    }),
    ["pr", "open", "77"],
  );
  expect(result.code).toBe(0);
  expect(calls.some((call) => call.program === "gh" && call.args[1] === "create")).toBe(true);
});

test("a brought ticket with a missing ticket file is refused", async () => {
  const data = fixture("machine-user", BROUGHT_TICKET, "# 77: A bug\n\n**Kind:** behavior\n");
  const { result } = await open(
    data,
    prRoutes({
      branch: BROUGHT_BRANCH,
      baseFiles: [],
      changes: ["M\tsrc/x.ts"],
      pushRemote: "https://github.com/r3dlex-bot/superman.git",
    }),
    ["pr", "open", "77"],
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    "pr open: brought ticket 77 must add exactly one ticket file under .scratch/superman-v0/issues/\n",
  );
});

test("a brought ticket that adds a second ticket file is refused", async () => {
  const data = fixture("machine-user", BROUGHT_TICKET, "# 77: A bug\n\n**Kind:** behavior\n");
  const { result } = await open(
    data,
    prRoutes({
      branch: BROUGHT_BRANCH,
      baseFiles: [],
      changes: [`A\t${BROUGHT_TICKET}`, "A\t.scratch/superman-v0/issues/78-other.md"],
      pushRemote: "https://github.com/r3dlex-bot/superman.git",
    }),
    ["pr", "open", "77"],
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    "pr open: brought ticket 77 changes more than its one ticket file: .scratch/superman-v0/issues/78-other.md\n",
  );
});

test("a brought ticket whose file number differs from the branch is refused", async () => {
  const data = fixture("machine-user", BROUGHT_TICKET, "# 77: A bug\n\n**Kind:** behavior\n");
  const { result } = await open(
    data,
    prRoutes({
      branch: BROUGHT_BRANCH,
      baseFiles: [],
      changes: ["A\t.scratch/superman-v0/issues/76-other.md"],
      pushRemote: "https://github.com/r3dlex-bot/superman.git",
    }),
    ["pr", "open", "77"],
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    "pr open: brought ticket 77 must add exactly one ticket file under .scratch/superman-v0/issues/\n",
  );
});

test("a brought ticket with a knowledge or duplicate Kind is refused", async () => {
  const knowledge = fixture("machine-user", BROUGHT_TICKET, "# 77: A bug\n\n**Kind:** knowledge\n");
  const first = await open(
    knowledge,
    prRoutes({
      branch: BROUGHT_BRANCH,
      baseFiles: [],
      changes: [`A\t${BROUGHT_TICKET}`],
      pushRemote: "https://github.com/r3dlex-bot/superman.git",
    }),
    ["pr", "open", "77"],
  );
  expect(first.result.code).toBe(1);
  expect(first.result.stderr).toBe("pr open: brought ticket 77 must declare exactly one Kind: behavior or refactor\n");

  const duplicate = fixture("machine-user", BROUGHT_TICKET, "# 77: A bug\n\n**Kind:** behavior\n**Kind:** refactor\n");
  const second = await open(
    duplicate,
    prRoutes({
      branch: BROUGHT_BRANCH,
      baseFiles: [],
      changes: [`A\t${BROUGHT_TICKET}`],
      pushRemote: "https://github.com/r3dlex-bot/superman.git",
    }),
    ["pr", "open", "77"],
  );
  expect(second.result.code).toBe(1);
  expect(second.result.stderr).toBe("pr open: brought ticket 77 must declare exactly one Kind: behavior or refactor\n");
});

test("a brought ticket file that is executable or a symlink is refused", async () => {
  const data = fixture("machine-user", BROUGHT_TICKET, "# 77: A bug\n\n**Kind:** behavior\n");
  const executable = await open(
    data,
    prRoutes({
      branch: BROUGHT_BRANCH,
      baseFiles: [],
      changes: [`A\t${BROUGHT_TICKET}`],
      lsTree: `100755 blob ${"c".repeat(40)}\t${BROUGHT_TICKET}\n`,
      pushRemote: "https://github.com/r3dlex-bot/superman.git",
    }),
    ["pr", "open", "77"],
  );
  expect(executable.result.code).toBe(1);
  expect(executable.result.stderr).toBe("pr open: brought ticket file is executable\n");

  const symlink = await open(
    data,
    prRoutes({
      branch: BROUGHT_BRANCH,
      baseFiles: [],
      changes: [`A\t${BROUGHT_TICKET}`],
      lsTree: `120000 blob ${"c".repeat(40)}\t${BROUGHT_TICKET}\n`,
      pushRemote: "https://github.com/r3dlex-bot/superman.git",
    }),
    ["pr", "open", "77"],
  );
  expect(symlink.result.code).toBe(1);
  expect(symlink.result.stderr).toBe("pr open: brought ticket file is a symlink\n");
});

test("a ticket argument that disagrees with the branch number is refused", async () => {
  const data = fixture("app");
  const { result, calls } = await open(data, prRoutes(), ["pr", "open", "76"]);
  expect(result).toEqual({
    code: 1,
    stdout: "",
    stderr: "pr open: ticket 76 does not match branch ticket/superman-v0-03\n",
  });
  expect(calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(false);
});

test("a normal ticket PR that changes another tracker file is refused", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes({ changes: [`M\t${TICKET}`, "M\t.scratch/superman-v0/issues/04-other.md"] }),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    "pr open: ticket PR changes another tracker file: .scratch/superman-v0/issues/04-other.md\n",
  );
});

test("a normal ticket PR that changes its ticket outside the Status line is refused", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes({
      diff: "diff --git a/t b/t\n--- a/t\n+++ b/t\n@@ -4 +4 @@\n-**Status:** blocked\n+**Status:** ready-for-agent\n@@ -9 +9 @@\n-**Kind:** behavior\n+**Kind:** refactor\n",
    }),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`pr open: ticket PR changes ${TICKET} outside its Status line\n`);
});

test("a PR whose created author or head is not the selected agent is refused", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes({
      view: {
        number: 42,
        url: "https://github.com/r3dlex/superman/pull/42",
        headRefOid: HEAD_SHA,
        isDraft: false,
        author: { login: "br4vesirrobin" },
        headRefName: BRANCH,
        headRepositoryOwner: { login: "r3dlex" },
      },
    }),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("pr open: PR author is br4vesirrobin, expected r3dlex-superman-bot[bot]\n");
});

test("a brought ticket Kind is read from the head, not the worktree", async () => {
  const data = fixture("machine-user", BROUGHT_TICKET, "# 77: A bug\n\n**Kind:** knowledge\n");
  const view = {
    number: 43,
    url: "https://github.com/r3dlex/superman/pull/43",
    headRefOid: HEAD_SHA,
    isDraft: false,
    author: { login: "r3dlex-bot" },
    headRefName: BROUGHT_BRANCH,
    headRepositoryOwner: { login: "r3dlex-bot" },
  };
  const routes = prRoutes({
    branch: BROUGHT_BRANCH,
    baseFiles: [],
    changes: [`A\t${BROUGHT_TICKET}`],
    pushRemote: "https://github.com/r3dlex-bot/superman.git",
    view,
    createUrl: "https://github.com/r3dlex/superman/pull/43",
  }).concat([
    {
      program: "git",
      args: ["show", `HEAD:${BROUGHT_TICKET}`],
      stdout: "# 77: A bug\n\n**Kind:** behavior\n",
    },
  ]);
  const { result } = await open(data, routes, ["pr", "open", "77"]);
  expect(result.code).toBe(0);
});

test("an unexpected host failure is a one-line tool error", async () => {
  const data = fixture("app");
  const host: ExecHost = {
    Command: class {
      constructor() {
        throw new Error("boom");
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
  };
  const result = await run(["pr", "open", "03"], {
    cwd: data.root,
    host,
    env: data.env,
    http: fakeHttp().http,
    now: () => now,
  });
  expect(result).toEqual({ code: 2, stdout: "", stderr: "pr open: tool failure\n" });
});

test("machine-user mode refuses an approver token before the push", async () => {
  const data = fixture("machine-user");
  const { result, calls } = await open(
    data,
    prRoutes({ pushRemote: "https://github.com/r3dlex-bot/superman.git" }).concat([
      { program: "gh", args: ["api", "/user"], stdout: '{"login":"br4vesirrobin"}\n' },
    ]),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("pr open: agent identity is an approver: br4vesirrobin\n");
  expect(calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(false);
});

test("pr open refuses a push remote that is not the selected agent's", async () => {
  const data = fixture("machine-user");
  const { result, calls } = await open(data, prRoutes({ pushRemote: "https://github.com/r3dlex/superman.git" }));
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("pr open: push remote origin is r3dlex/superman, expected r3dlex-bot/superman\n");
  expect(calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(false);
});

test("a normal ticket file that is not regular is refused", async () => {
  const data = fixture("app");
  const { result } = await open(data, prRoutes({ lsTree: `100755 blob ${"c".repeat(40)}\t${TICKET}\n` }));
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("pr open: ticket file is not a regular file\n");
});

test("an App API failure is a tool error with exit 2", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes(),
    ["pr", "open", "03"],
    fakeHttp({ "https://api.github.com/app": { status: 500, body: { message: "boom" } } }),
  );
  expect(result).toEqual({ code: 2, stdout: "", stderr: "pr open: GitHub API /app failed with 500\n" });
});

test("a same-branch PR from another fork is refused", async () => {
  const data = fixture("app");
  const { result, calls } = await open(
    data,
    prRoutes({
      prs: [
        {
          number: 7,
          headRefName: BRANCH,
          url: "https://github.com/r3dlex/superman/pull/7",
          isDraft: false,
          author: { login: "r3dlex-superman-bot[bot]" },
          headRepositoryOwner: { login: "someone" },
        },
      ],
    }),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`pr open: ticket branch ${BRANCH} has an open PR from someone\n`);
  expect(calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(false);
});

const MACHINE_VIEW = {
  number: 42,
  url: "https://github.com/r3dlex/superman/pull/42",
  headRefOid: HEAD_SHA,
  isDraft: false,
  author: { login: "r3dlex-bot" },
  headRefName: BRANCH,
  headRepositoryOwner: { login: "r3dlex-bot" },
};

test("a ticket argument without a number is refused", async () => {
  const data = fixture("app");
  const { result, calls } = await open(data, prRoutes(), ["pr", "open", "not-a-ticket"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("pr open: ticket not-a-ticket is not a ticket number\n");
  expect(calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(false);
});

test("a branch that is not a ticket branch is refused", async () => {
  const data = fixture("app");
  const { result } = await open(data, prRoutes({ branch: "main" }), ["pr", "open", "03"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("pr open: branch main is not a ticket branch\n");
});

test("a missing base is a tool error", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes().concat([{ program: "git", args: ["rev-parse", "--verify", "origin/main"], code: 1 }]),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("pr open: base origin/main is missing\n");
});

test("a branch diff failure is a tool error", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes().concat([{ program: "git", args: ["diff", "--name-status", "origin/main...HEAD"], code: 1 }]),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("pr open: cannot read the branch diff\n");
});

test("a ticket file missing from the head is a tool error", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes().concat([{ program: "git", args: ["show", `HEAD:${TICKET}`], code: 1 }]),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe(`pr open: ticket file is missing from the head: ${TICKET}\n`);
});

test("a push remote read failure is a tool error", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes().concat([
      // Retained for G9 base replay (d37ff73): base `pr open` calls --push without --all.
      { program: "git", args: ["remote", "get-url", "--push", "origin"], code: 1 },
      { program: "git", args: ["remote", "get-url", "--push", "--all", "origin"], code: 1 },
    ]),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("pr open: push remote origin is not configured\n");
});

test("a git push failure is a tool error", async () => {
  const data = fixture("app");
  const { result } = await open(data, prRoutes().concat([{ program: "git", startsWith: "-c core.askPass=", code: 1 }]));
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("pr open: git push to origin failed\n");
});

test("a gh pr list failure is a tool error", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes().concat([
      { program: "gh", startsWith: "pr list", code: 1 },
      { program: "gh", args: OPEN_PRS_ARGS, code: 1 },
    ]),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("pr open: cannot list open PRs\n");
});

test("a gh pr list that is not JSON is a tool error", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes().concat([
      { program: "gh", startsWith: "pr list", stdout: "not json\n" },
      { program: "gh", args: OPEN_PRS_ARGS, stdout: "not json\n" },
    ]),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("pr open: cannot read open PRs\n");
});

test("a gh pr view that is not JSON is a tool error", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes().concat([{ program: "gh", startsWith: "pr view", stdout: "not json\n" }]),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("pr open: cannot read the PR\n");
});

test("a gh pr create that returns no PR number is a tool error", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes().concat([{ program: "gh", startsWith: "pr create", stdout: "no url\n" }]),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("pr open: gh pr create did not return a PR number\n");
});

test("a gh pr create failure is a tool error", async () => {
  const data = fixture("app");
  const { result } = await open(data, prRoutes().concat([{ program: "gh", startsWith: "pr create", code: 1 }]));
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("pr open: gh pr create failed\n");
});

test("a gh pr ready failure is a tool error", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes({
      prs: [
        {
          number: 42,
          headRefName: BRANCH,
          url: "https://github.com/r3dlex/superman/pull/42",
          isDraft: true,
          author: { login: "r3dlex-superman-bot[bot]" },
          headRepositoryOwner: { login: "r3dlex" },
        },
      ],
    }).concat([{ program: "gh", startsWith: "pr ready", code: 1 }]),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("pr open: gh pr ready failed\n");
});

test("a PR view with another head is refused", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes({
      view: {
        number: 42,
        url: "https://github.com/r3dlex/superman/pull/42",
        headRefOid: HEAD_SHA,
        isDraft: false,
        author: { login: "r3dlex-superman-bot[bot]" },
        headRefName: "ticket/other-03",
        headRepositoryOwner: { login: "r3dlex" },
      },
    }),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("pr open: PR head is ticket/other-03, expected ticket/superman-v0-03\n");
});

test("a PR view with another head owner is refused", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes({
      view: {
        number: 42,
        url: "https://github.com/r3dlex/superman/pull/42",
        headRefOid: HEAD_SHA,
        isDraft: false,
        author: { login: "r3dlex-superman-bot[bot]" },
        headRefName: BRANCH,
        headRepositoryOwner: { login: "someone" },
      },
    }),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("pr open: PR head owner is someone, expected r3dlex\n");
});

test("a draft request that produced a non-draft PR is refused", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes({
      view: {
        number: 42,
        url: "https://github.com/r3dlex/superman/pull/42",
        headRefOid: HEAD_SHA,
        isDraft: false,
        author: { login: "r3dlex-superman-bot[bot]" },
        headRefName: BRANCH,
        headRepositoryOwner: { login: "r3dlex" },
      },
    }),
    ["pr", "open", "03", "--draft"],
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("pr open: PR is not a draft\n");
});

test("a normal ticket with only code changes opens", async () => {
  const data = fixture("app");
  const { result } = await open(data, prRoutes({ changes: ["M\tsrc/x.ts"] }));
  expect(result.code).toBe(0);
});

test("a renamed file is read by its new path", async () => {
  const data = fixture("app");
  const { result } = await open(data, prRoutes({ changes: ["R100\told.ts\tsrc/new.ts"] }));
  expect(result.code).toBe(0);
});

test("non-ticket tracker files in the base are ignored", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes({
      baseFiles: [TICKET, ".scratch/superman-v0/spec.md", ".scratch/superman-v0/issues/notes.md"],
    }),
  );
  expect(result.code).toBe(0);
});

test("a brought ticket with two same-numbered added files is refused", async () => {
  const data = fixture("machine-user", BROUGHT_TICKET, "# 77: A bug\n\n**Kind:** behavior\n");
  const { result } = await open(
    data,
    prRoutes({
      branch: BROUGHT_BRANCH,
      baseFiles: [],
      changes: [`A\t${BROUGHT_TICKET}`, "A\t.scratch/superman-v0/issues/77-other.md"],
      pushRemote: "https://github.com/r3dlex-bot/superman.git",
    }),
    ["pr", "open", "77"],
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    "pr open: brought ticket 77 changes more than its one ticket file: .scratch/superman-v0/issues/77-other.md\n",
  );
});

test("a brought ticket with an unusual regular mode is refused", async () => {
  const data = fixture("machine-user", BROUGHT_TICKET, "# 77: A bug\n\n**Kind:** behavior\n");
  const { result } = await open(
    data,
    prRoutes({
      branch: BROUGHT_BRANCH,
      baseFiles: [],
      changes: [`A\t${BROUGHT_TICKET}`],
      lsTree: `100600 blob ${"c".repeat(40)}\t${BROUGHT_TICKET}\n`,
      pushRemote: "https://github.com/r3dlex-bot/superman.git",
    }),
    ["pr", "open", "77"],
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("pr open: brought ticket file is not a regular file\n");
});

test("a brought ticket without a heading uses the ticket number as its title", async () => {
  const data = fixture("machine-user", BROUGHT_TICKET, "**Kind:** behavior\n");
  const { result, calls } = await open(
    data,
    prRoutes({
      branch: BROUGHT_BRANCH,
      baseFiles: [],
      changes: [`A\t${BROUGHT_TICKET}`],
      pushRemote: "https://github.com/r3dlex-bot/superman.git",
      view: { ...MACHINE_VIEW, headRefName: BROUGHT_BRANCH },
    }),
    ["pr", "open", "77"],
  );
  expect(result.code).toBe(0);
  const create = calls.find((call) => call.program === "gh" && call.args[0] === "pr" && call.args[1] === "create");
  expect(create?.args).toEqual(expect.arrayContaining(["--title", "ticket 77"]));
});

test("machine-user mode refuses a /user body without a login", async () => {
  const data = fixture("machine-user");
  const { result } = await open(
    data,
    prRoutes({ pushRemote: "https://github.com/r3dlex-bot/superman.git", view: MACHINE_VIEW }).concat([
      { program: "gh", args: ["api", "/user"], stdout: "{}\n" },
    ]),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("pr open: identity check failed\n");
});

test("machine-user mode refuses a /user body that is not JSON", async () => {
  const data = fixture("machine-user");
  const { result } = await open(
    data,
    prRoutes({ pushRemote: "https://github.com/r3dlex-bot/superman.git", view: MACHINE_VIEW }).concat([
      { program: "gh", args: ["api", "/user"], stdout: "not json\n" },
    ]),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("pr open: cannot read the agent identity\n");
});

test("machine-user mode refuses a login other than the configured bot", async () => {
  const data = fixture("machine-user");
  const { result } = await open(
    data,
    prRoutes({ pushRemote: "https://github.com/r3dlex-bot/superman.git", view: MACHINE_VIEW }).concat([
      { program: "gh", args: ["api", "/user"], stdout: '{"login":"someone-else"}\n' },
    ]),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("pr open: agent login is someone-else, expected r3dlex-bot\n");
});

test("machine-user mode works without a supplied token", async () => {
  const data = fixture("machine-user");
  const { result, calls } = await open(
    data,
    prRoutes({ pushRemote: "https://github.com/r3dlex-bot/superman.git", view: MACHINE_VIEW }),
    ["pr", "open", "03"],
    fakeHttp(),
    {},
  );
  expect(result.code).toBe(0);
  const push = calls.find((call) => call.program === "git" && call.args.includes("push"));
  expect(push?.args).toEqual([
    "-c",
    "core.askPass=",
    "-c",
    "credential.helper=",
    "-c",
    "credential.helper=!gh auth git-credential",
    "push",
    "origin",
    `HEAD:${BRANCH}`,
  ]);
  expect(push?.env.GH_TOKEN).toBeUndefined();
  expect(push?.env).toMatchObject({ GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_TERMINAL_PROMPT: "0" });
});

test("a config without a ticket branch template uses the default", async () => {
  const data = fixture("machine-user");
  const config = JSON.parse(readFileSync(join(data.root, "superman.config.json"), "utf8")) as Record<string, unknown>;
  delete config.branches;
  writeFileSync(join(data.root, "superman.config.json"), JSON.stringify(config));
  const { result } = await open(
    data,
    prRoutes({ pushRemote: "https://github.com/r3dlex-bot/superman.git", view: MACHINE_VIEW }),
  );
  expect(result.code).toBe(0);
});

test("an invalid config is a configuration error", async () => {
  const data = fixture("app");
  writeFileSync(join(data.root, "superman.config.json"), "{}\n");
  const { result } = await open(data, prRoutes());
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("superman.config.json:");
});

test("pr open without an exec host is a tool error", async () => {
  const data = fixture("app");
  const result = await run(["pr", "open", "03"], { cwd: data.root });
  expect(result).toEqual({ code: 2, stdout: "", stderr: "pr open: no exec host\n" });
});

test("an App identity mismatch is a gate refusal, not a tool error", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes(),
    ["pr", "open", "03"],
    fakeHttp({ "https://api.github.com/app": { body: { id: 1, slug: "r3dlex-superman-bot" } } }),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("pr open: App id is 1, expected 123456\n");
});

test("pr open uses the wall clock when no clock is injected", async () => {
  const data = fixture("app");
  const fake = fakeHost(prRoutes());
  const http = fakeHttp({
    "https://api.github.com/app/installations/99/access_tokens": {
      body: {
        token: APP_TOKEN,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        permissions: EXPECTED_PERMISSIONS,
        repository_selection: "selected",
      },
    },
  });
  const result = await run(["pr", "open", "03"], {
    cwd: data.root,
    host: fake.host,
    env: data.env,
    http: http.http,
  });
  expect(result.code).toBe(0);
});

test("pr open falls back to the process environment when none is supplied", async () => {
  const data = fixture("machine-user");
  const fake = fakeHost(prRoutes({ pushRemote: "https://github.com/r3dlex-bot/superman.git", view: MACHINE_VIEW }));
  const result = await run(["pr", "open", "03"], {
    cwd: data.root,
    host: fake.host,
    http: fakeHttp().http,
    now: () => now,
  });
  expect(result.code).toBe(0);
});

test("an existing ready PR is reused without marking it ready again", async () => {
  const data = fixture("app");
  const { result, calls } = await open(
    data,
    prRoutes({
      prs: [
        {
          number: 42,
          headRefName: BRANCH,
          url: "https://github.com/r3dlex/superman/pull/42",
          isDraft: false,
          author: { login: "r3dlex-superman-bot[bot]" },
          headRepositoryOwner: { login: "r3dlex" },
        },
      ],
    }),
  );
  expect(result.code).toBe(0);
  expect(calls.some((call) => call.program === "gh" && call.args[1] === "ready")).toBe(false);
  expect(calls.some((call) => call.program === "gh" && call.args[1] === "create")).toBe(false);
});

test("a non-ticket branch such as spec/demo-03 does not claim ticket 03", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes({
      list: {
        program: "gh",
        args: OPEN_PRS_ARGS,
        stdout: `${JSON.stringify([
          { number: 9, draft: false, user: null, head: { ref: "spec/demo-03", repo: { owner: null } } },
        ])}\n  \n`,
      },
    }),
  );
  expect(result.code).toBe(0);

  const custom = fixture("app");
  const config = JSON.parse(readFileSync(join(custom.root, "superman.config.json"), "utf8")) as Record<string, unknown>;
  config.branches = { spec: "spec/{slug}", ticket: "ticket/fixed" };
  writeFileSync(join(custom.root, "superman.config.json"), JSON.stringify(config));
  const fixed = await open(custom, prRoutes({ branch: "ticket/fixed" }));
  expect(fixed.result.code).toBe(1);
  expect(fixed.result.stderr).toBe("pr open: branch ticket/fixed is not a ticket branch\n");
});

test("a reversed ticket branch template ({nn}-{slug}) opens the ticket and detects claims", async () => {
  const reversedBranch = "ticket/03-superman-v0";
  const configureReversed = (root: string) => {
    const config = JSON.parse(readFileSync(join(root, "superman.config.json"), "utf8")) as Record<string, unknown>;
    config.branches = { spec: "spec/{slug}", ticket: "ticket/{nn}-{slug}" };
    writeFileSync(join(root, "superman.config.json"), JSON.stringify(config));
  };

  const okData = fixture("app");
  configureReversed(okData.root);
  const ok = await open(okData, prRoutes({ branch: reversedBranch }));
  expect(ok.result.code).toBe(0);
  expect(ok.result.stdout).toContain("pr: r3dlex/superman#42");

  const claimedData = fixture("app");
  configureReversed(claimedData.root);
  const claimed = await open(
    claimedData,
    prRoutes({
      branch: reversedBranch,
      prs: [
        {
          number: 11,
          headRefName: "ticket/03-other",
          url: "https://github.com/r3dlex/superman/pull/11",
          isDraft: false,
          author: { login: "someone" },
          headRepositoryOwner: { login: "r3dlex" },
        },
      ],
    }),
  );
  expect(claimed.result.code).toBe(1);
  expect(claimed.result.stderr).toBe("pr open: ticket 03 is already claimed by open PR #11 (ticket/03-other)\n");

  const mismatchedData = fixture("app");
  configureReversed(mismatchedData.root);
  const mismatched = await open(mismatchedData, prRoutes({ branch: BRANCH }));
  expect(mismatched.result.code).toBe(1);
  expect(mismatched.result.stderr).toBe(`pr open: branch ${BRANCH} is not a ticket branch\n`);
});

test("a ticket branch template missing either {slug} or {nn} is refused", async () => {
  for (const [ticketTemplate, branch] of [
    ["ticket/{nn}", "ticket/03"],
    ["ticket/{slug}", "ticket/superman-v0"],
    ["{slug}", "03"],
  ] as const) {
    const data = fixture("app");
    const config = JSON.parse(readFileSync(join(data.root, "superman.config.json"), "utf8")) as Record<string, unknown>;
    config.branches = { spec: "spec/{slug}", ticket: ticketTemplate };
    writeFileSync(join(data.root, "superman.config.json"), JSON.stringify(config));
    const { result } = await open(data, prRoutes({ branch }));
    expect(result.code, ticketTemplate).toBe(1);
    expect(result.stderr, ticketTemplate).toBe(`pr open: branch ${branch} is not a ticket branch\n`);
  }
});

test("open PR claim detection reads every page instead of stopping at 100", async () => {
  const data = fixture("app");
  const firstPage = Array.from({ length: 100 }, (_, index) => ({
    number: index + 1,
    draft: false,
    user: { login: "someone" },
    head: { ref: `ticket/superman-v0-${index + 200}`, repo: { owner: { login: "r3dlex" } } },
  }));
  const secondPage = [
    {
      number: 101,
      draft: false,
      user: { login: "someone" },
      head: { ref: "ticket/other-03", repo: { owner: { login: "r3dlex" } } },
    },
  ];
  const { result, calls } = await open(
    data,
    prRoutes({
      list: {
        program: "gh",
        args: OPEN_PRS_ARGS,
        stdout: `${JSON.stringify(firstPage)}\n${JSON.stringify(secondPage)}\n`,
      },
    }),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("pr open: ticket 03 is already claimed by open PR #101 (ticket/other-03)\n");
  expect(calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(false);
});

test("an existing same-branch PR with a missing head owner is refused", async () => {
  const data = fixture("app");
  const { result, calls } = await open(
    data,
    prRoutes({
      prs: [
        {
          number: 7,
          headRefName: BRANCH,
          url: "https://github.com/r3dlex/superman/pull/7",
          isDraft: false,
          author: { login: "r3dlex-superman-bot[bot]" },
        },
      ],
    }),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`pr open: ticket branch ${BRANCH} has an open PR from missing owner\n`);
  expect(calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(false);
});

test("a PR view with a missing head owner is refused", async () => {
  const data = fixture("app");
  const { result } = await open(
    data,
    prRoutes({
      view: {
        number: 42,
        url: "https://github.com/r3dlex/superman/pull/42",
        headRefOid: HEAD_SHA,
        isDraft: false,
        author: { login: "r3dlex-superman-bot[bot]" },
        headRefName: BRANCH,
      },
    }),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("pr open: PR head owner is missing, expected r3dlex\n");
});

test("pr open bounds a hanging git push with an explicit timeout", async () => {
  vi.useFakeTimers();
  try {
    const data = fixture("app");
    const pending = open(data, prRoutes().concat([{ program: "git", startsWith: "-c core.askPass=", hang: true }]));
    await vi.advanceTimersByTimeAsync(120_000);
    const settled = await Promise.race([pending, Promise.resolve("hung" as const)]);
    expect(settled).not.toBe("hung");
    if (settled === "hung") return;
    expect(settled.result.code).toBe(2);
    expect(settled.result.stderr).toBe("pr open: git push to origin failed\n");
  } finally {
    vi.useRealTimers();
  }
});

test("pr open treats empty, non-array, or malformed open PR payloads as tool errors", async () => {
  const data = fixture("app");
  for (const stdout of [
    "",
    "{}\n",
    "[null]\n",
    '[{"number":"bad","head":{"ref":"ticket/superman-v0-09"}}]\n',
    '[{"number":9,"head":null}]\n',
    '[{"number":9,"head":{}}]\n',
  ]) {
    const { result } = await open(
      data,
      prRoutes({
        list: {
          program: "gh",
          args: OPEN_PRS_ARGS,
          stdout,
        },
      }),
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toBe("pr open: cannot read open PRs\n");
  }
});

test.each<[string, string]>([
  ["SSH", "git@github.com:r3dlex/superman.git"],
  ["plaintext HTTP", "http://github.com/r3dlex/superman.git"],
  ["embedded-credential HTTPS", "https://br4vesirrobin:ghp_secret@github.com/r3dlex/superman.git"],
  ["password-only HTTPS", "https://:ghp_secret@github.com/r3dlex/superman.git"],
  ["multi-line push URL", "https://github.com/r3dlex/superman.git\nssh://git@github.com/r3dlex/superman.git"],
])("pr open refuses a %s push remote before any push", async (_name, pushRemote) => {
  const data = fixture("app");
  const { result, calls } = await open(data, prRoutes({ pushRemote }));
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    "pr open: push remote origin must use HTTPS without embedded credentials so Git authenticates with the agent token\n",
  );
  expect(calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(false);
});

test("pr open handles null JSON from gh api /user or gh pr view as tool error", async () => {
  const machine = fixture("machine-user");
  const badUser = await open(
    machine,
    prRoutes({ pushRemote: "https://github.com/r3dlex-bot/superman.git", view: MACHINE_VIEW }).concat([
      { program: "gh", args: ["api", "/user"], stdout: "null\n" },
    ]),
  );
  expect(badUser.result.code).toBe(2);
  expect(badUser.result.stderr).toBe("pr open: identity check failed\n");

  const appData = fixture("app");
  const badView = await open(appData, prRoutes().concat([{ program: "gh", startsWith: "pr view", stdout: "null\n" }]));
  expect(badView.result.code).toBe(2);
  expect(badView.result.stderr).toBe("pr open: cannot read the PR\n");
});

test("pr open app mode refuses a botLogin listed in identity.approvers", async () => {
  const data = fixture("app");
  const config = JSON.parse(readFileSync(join(data.root, "superman.config.json"), "utf8")) as {
    identity: { approvers: string[] };
  };
  config.identity.approvers.push("r3dlex-superman-bot[bot]");
  writeFileSync(join(data.root, "superman.config.json"), JSON.stringify(config));
  const { result, calls } = await open(data, prRoutes());
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("pr open: agent identity is an approver: r3dlex-superman-bot[bot]\n");
  expect(calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(false);
});

test("a ticket branch template with repeated {slug} or {nn} placeholders is refused", async () => {
  for (const [ticketTemplate, branch] of [
    ["ticket/{slug}/{slug}-{nn}", "ticket/superman-v0/superman-v0-03"],
    ["ticket/{nn}/{slug}-{nn}", "ticket/03/superman-v0-03"],
    ["ticket/{nn}-{nn}", "ticket/03-03"],
    ["ticket/{slug}-{slug}", "ticket/superman-v0-superman-v0"],
  ] as const) {
    const data = fixture("app");
    const config = JSON.parse(readFileSync(join(data.root, "superman.config.json"), "utf8")) as Record<string, unknown>;
    config.branches = { spec: "spec/{slug}", ticket: ticketTemplate };
    writeFileSync(join(data.root, "superman.config.json"), JSON.stringify(config));
    const { result } = await open(data, prRoutes({ branch }));
    expect(result.code, ticketTemplate).toBe(1);
    expect(result.stderr, ticketTemplate).toBe(`pr open: branch ${branch} is not a ticket branch\n`);
  }
});

test("duplicate same-branch open PRs and missing authors are refused even when the agent PR is listed first", async () => {
  const agentPr: Pr = {
    number: 42,
    headRefName: BRANCH,
    url: "https://github.com/r3dlex/superman/pull/42",
    isDraft: true,
    author: { login: "r3dlex-superman-bot[bot]" },
    headRepositoryOwner: { login: "r3dlex" },
  };

  const otherAuthorData = fixture("app");
  const otherAuthor = await open(
    otherAuthorData,
    prRoutes({
      prs: [
        agentPr,
        {
          number: 10,
          headRefName: BRANCH,
          url: "https://github.com/r3dlex/superman/pull/10",
          isDraft: false,
          author: { login: "someone" },
          headRepositoryOwner: { login: "someone" },
        },
      ],
    }),
  );
  expect(otherAuthor.result.code).toBe(1);
  expect(otherAuthor.result.stderr).toBe(`pr open: ticket branch ${BRANCH} has an open PR by someone\n`);
  expect(otherAuthor.calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(false);

  const otherOwnerData = fixture("app");
  const otherOwner = await open(
    otherOwnerData,
    prRoutes({
      prs: [
        agentPr,
        {
          number: 10,
          headRefName: BRANCH,
          url: "https://github.com/r3dlex/superman/pull/10",
          isDraft: false,
          author: { login: "r3dlex-superman-bot[bot]" },
          headRepositoryOwner: { login: "someone" },
        },
      ],
    }),
  );
  expect(otherOwner.result.code).toBe(1);
  expect(otherOwner.result.stderr).toBe(`pr open: ticket branch ${BRANCH} has an open PR from someone\n`);
  expect(otherOwner.calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(false);

  const duplicateAgentData = fixture("app");
  const duplicateAgent = await open(
    duplicateAgentData,
    prRoutes({
      prs: [agentPr, { ...agentPr, number: 43, url: "https://github.com/r3dlex/superman/pull/43" }],
    }),
  );
  expect(duplicateAgent.result.code).toBe(1);
  expect(duplicateAgent.result.stderr).toBe(`pr open: ticket branch ${BRANCH} has multiple open PRs\n`);
  expect(duplicateAgent.calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(false);

  const missingAuthorData = fixture("app");
  const missingAuthor = await open(
    missingAuthorData,
    prRoutes({
      list: {
        program: "gh",
        args: OPEN_PRS_ARGS,
        stdout: `${JSON.stringify([
          { number: 10, draft: false, user: null, head: { ref: BRANCH, repo: { owner: { login: "r3dlex" } } } },
        ])}\n`,
      },
    }),
  );
  expect(missingAuthor.result.code).toBe(1);
  expect(missingAuthor.result.stderr).toBe(`pr open: ticket branch ${BRANCH} has an open PR by unknown\n`);
  expect(missingAuthor.calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(false);
});

test("pr open reads all configured push URLs via --all and refuses a secondary pushurl", async () => {
  const data = fixture("app");
  const { result, calls } = await open(
    data,
    prRoutes().concat([
      {
        program: "git",
        args: ["remote", "get-url", "--push", "--all", "origin"],
        stdout: "https://github.com/r3dlex/superman.git\nssh://git@github.com/r3dlex/superman.git\n",
      },
    ]),
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    "pr open: push remote origin must use HTTPS without embedded credentials so Git authenticates with the agent token\n",
  );
  expect(calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(false);
});

test("git push suppresses ambient askpass and terminal prompts", async () => {
  const data = fixture("app");
  const { result, calls } = await open(data, prRoutes(), ["pr", "open", "03"], fakeHttp(), {
    ...data.env,
    GIT_ASKPASS: "/usr/bin/askpass",
    SSH_ASKPASS: "/usr/bin/ssh-askpass",
    GIT_TERMINAL_PROMPT: "1",
  });
  expect(result.code).toBe(0);
  const push = calls.find((call) => call.program === "git" && call.args.includes("push"));
  expect(push?.args).toEqual([
    "-c",
    "core.askPass=",
    "-c",
    "credential.helper=",
    "-c",
    "credential.helper=!gh auth git-credential",
    "push",
    "origin",
    `HEAD:${BRANCH}`,
  ]);
  expect(push?.env).toMatchObject({
    GH_TOKEN: APP_TOKEN,
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GIT_TERMINAL_PROMPT: "0",
  });
});

test("pr open bounds hanging gh and non-push git subprocesses with explicit timeouts", async () => {
  vi.useFakeTimers();
  try {
    const data = fixture("app");
    const pendingGit = open(
      data,
      prRoutes().concat([{ program: "git", args: ["rev-parse", "--abbrev-ref", "HEAD"], hang: true }]),
    );
    await vi.advanceTimersByTimeAsync(120_000);
    const settledGit = await Promise.race([pendingGit, Promise.resolve("hung" as const)]);
    expect(settledGit).not.toBe("hung");
    if (settledGit === "hung") return;
    expect(settledGit.result.code).toBe(2);
    expect(settledGit.result.stderr).toBe("pr open: cannot read the current branch\n");

    const pendingGh = open(data, prRoutes().concat([{ program: "gh", startsWith: "pr create", hang: true }]));
    await vi.advanceTimersByTimeAsync(120_000);
    const settledGh = await Promise.race([pendingGh, Promise.resolve("hung" as const)]);
    expect(settledGh).not.toBe("hung");
    if (settledGh === "hung") return;
    expect(settledGh.result.code).toBe(2);
    expect(settledGh.result.stderr).toBe("pr open: gh pr create failed\n");
  } finally {
    vi.useRealTimers();
  }
});

test("pr open passes ticket content as --body when --body-file is omitted", async () => {
  const ticketBody = "# 03: Agent identity\n\n**Status:** ready-for-agent\n**Kind:** behavior\n";
  const data = fixture("app", TICKET, ticketBody);
  const { result, calls } = await open(data, prRoutes());
  expect(result.code).toBe(0);
  const create = calls.find((call) => call.program === "gh" && call.args[0] === "pr" && call.args[1] === "create");
  expect(create?.args).toEqual([
    "pr",
    "create",
    "--repo",
    "r3dlex/superman",
    "--head",
    BRANCH,
    "--base",
    "main",
    "--title",
    "03: Agent identity",
    "--body",
    ticketBody,
  ]);
});

test("pr open --body-file resolves relative and absolute paths and passes UTF-8 content to gh pr create", async () => {
  const data = fixture("app");
  const relativeBody = validBody("Custom body with Unicode — ✓");
  mkdirSync(join(data.root, "notes"), { recursive: true });
  writeFileSync(join(data.root, "notes", "pr-body.md"), relativeBody, "utf8");

  const rel = await open(data, prRoutes(), ["pr", "open", "03", "--body-file", "notes/pr-body.md"]);
  expect(rel.result.code).toBe(0);
  const relCreate = rel.calls.find((call) => call.program === "gh" && call.args[1] === "create");
  expect(relCreate?.args).toEqual([
    "pr",
    "create",
    "--repo",
    "r3dlex/superman",
    "--head",
    BRANCH,
    "--base",
    "main",
    "--title",
    "03: Agent identity",
    "--body",
    relativeBody,
  ]);

  const externalDir = mkdtempSync(join(tmpdir(), "superman-pr-body-"));
  directories.push(externalDir);
  const absPath = join(externalDir, "body.md");
  const absoluteBody = validBody("CompactSummaryWithoutWhitespace");
  writeFileSync(absPath, absoluteBody, "utf8");
  const draftView = {
    number: 42,
    url: "https://github.com/r3dlex/superman/pull/42",
    headRefOid: HEAD_SHA,
    isDraft: true,
    author: { login: "r3dlex-superman-bot[bot]" },
    headRefName: BRANCH,
    headRepositoryOwner: { login: "r3dlex" },
  };
  const abs = await open(data, prRoutes({ view: draftView }), ["pr", "open", "--body-file", absPath, "--draft", "03"]);
  expect(abs.result.code).toBe(0);
  const absCreate = abs.calls.find((call) => call.program === "gh" && call.args[1] === "create");
  expect(absCreate?.args).toEqual([
    "pr",
    "create",
    "--repo",
    "r3dlex/superman",
    "--head",
    BRANCH,
    "--base",
    "main",
    "--title",
    "03: Agent identity",
    "--body",
    absoluteBody,
    "--draft",
  ]);
});

test("pr open refuses a --body-file missing required sections before any push or gh call", async () => {
  const data = fixture("app");
  writeFileSync(join(data.root, "summary-only.md"), "## Summary\n\nOnly a summary.\n", "utf8");
  const { result, calls, http } = await open(data, prRoutes(), ["pr", "open", "03", "--body-file", "summary-only.md"]);
  expect(result).toEqual({
    code: 1,
    stdout: "",
    stderr:
      "pr open: PR body is missing required sections: Agent's choices for review, Evidence, Merge Danger, Rule conflict\n",
  });
  expect(calls).toEqual([]);
  expect(http).toEqual([]);
});

test("pr open refuses missing, symlink, non-regular, unreadable, empty, and whitespace-only --body-file before any push or gh call", async () => {
  const data = fixture("app");
  const target = join(data.root, "real-body.md");
  writeFileSync(target, "Real body\n", "utf8");
  symlinkSync(target, join(data.root, "link-body.md"));
  mkdirSync(join(data.root, "body-dir"));
  writeFileSync(join(data.root, "empty.md"), "", "utf8");
  writeFileSync(join(data.root, "blank.md"), "  \t\r\n  ", "utf8");
  const unreadable = join(data.root, "unreadable.md");
  writeFileSync(unreadable, "Secret body\n", "utf8");
  chmodSync(unreadable, 0o000);

  try {
    const cases: readonly [string, string][] = [
      ["missing.md", "pr open: body file cannot be read: missing.md\n"],
      ["link-body.md", "pr open: body file is a symlink: link-body.md\n"],
      ["body-dir", "pr open: body file is not a regular file: body-dir\n"],
      ["unreadable.md", "pr open: body file cannot be read: unreadable.md\n"],
      ["empty.md", "pr open: body file is empty: empty.md\n"],
      ["blank.md", "pr open: body file is empty: blank.md\n"],
    ];
    for (const [bodyPath, expectedStderr] of cases) {
      const { result, calls, http } = await open(data, prRoutes(), ["pr", "open", "03", "--body-file", bodyPath]);
      expect(result, bodyPath).toEqual({ code: 1, stdout: "", stderr: expectedStderr });
      expect(calls, bodyPath).toEqual([]);
      expect(http, bodyPath).toEqual([]);
    }
  } finally {
    chmodSync(unreadable, 0o644);
  }
});

const PUBLISHABLE_BODY = [
  "## Summary",
  "",
  "Updated summary.",
  "",
  "## Agent's choices for review",
  "",
  "none",
  "",
  "## Evidence",
  "",
  "Tests pass.",
  "",
  "## Merge Danger",
  "",
  "Low.",
  "",
  "## Rule conflict",
  "",
  "None.",
].join("\n");

test("pr open validates --body-file before pushing when reusing an existing PR and preserves reuse behavior", async () => {
  const data = fixture("app");
  writeFileSync(join(data.root, "body.md"), PUBLISHABLE_BODY, "utf8");
  const existingPr: Pr = {
    number: 42,
    headRefName: BRANCH,
    url: "https://github.com/r3dlex/superman/pull/42",
    isDraft: true,
    author: { login: "r3dlex-superman-bot[bot]" },
    headRepositoryOwner: { login: "r3dlex" },
  };

  const reused = await open(data, prRoutes({ prs: [existingPr] }), ["pr", "open", "03", "--body-file", "body.md"]);
  expect(reused.result.code).toBe(0);
  expect(reused.calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(true);
  expect(reused.calls.some((call) => call.program === "gh" && call.args[1] === "ready")).toBe(true);
  expect(reused.calls.some((call) => call.program === "gh" && call.args[1] === "create")).toBe(false);

  const refused = await open(data, prRoutes({ prs: [existingPr] }), ["pr", "open", "03", "--body-file", "missing.md"]);
  expect(refused.result).toEqual({ code: 1, stdout: "", stderr: "pr open: body file cannot be read: missing.md\n" });
  expect(refused.calls).toEqual([]);
});

test("app mode accepts GraphQL gh pr view app/<slug> author when is_bot is true or omitted", async () => {
  const data = fixture("app");
  for (const author of [
    { is_bot: true, login: "app/r3dlex-superman-bot" },
    { login: "app/r3dlex-superman-bot" },
    { is_bot: true, login: "r3dlex-superman-bot[bot]" },
  ]) {
    const { result } = await open(
      data,
      prRoutes({
        view: {
          number: 42,
          url: "https://github.com/r3dlex/superman/pull/42",
          headRefOid: HEAD_SHA,
          isDraft: false,
          author,
          headRefName: BRANCH,
          headRepositoryOwner: { login: "r3dlex" },
        },
      }),
    );
    expect(result, JSON.stringify(author)).toEqual({
      code: 0,
      stdout: `pr: r3dlex/superman#42 https://github.com/r3dlex/superman/pull/42 head=${HEAD_SHA} draft=false\n`,
      stderr: "",
    });
  }
});

test("app mode refuses non-bot, wrong-slug, missing, or human gh pr view authors", async () => {
  const data = fixture("app");
  const cases: readonly [string, Record<string, unknown> | undefined, string][] = [
    [
      "is_bot false with app/<slug>",
      { is_bot: false, login: "app/r3dlex-superman-bot" },
      "pr open: PR author is app/r3dlex-superman-bot, expected r3dlex-superman-bot[bot]\n",
    ],
    [
      "wrong app slug",
      { is_bot: true, login: "app/other-bot" },
      "pr open: PR author is app/other-bot, expected r3dlex-superman-bot[bot]\n",
    ],
    [
      "bare slug without app/ or [bot]",
      { is_bot: true, login: "r3dlex-superman-bot" },
      "pr open: PR author is r3dlex-superman-bot, expected r3dlex-superman-bot[bot]\n",
    ],
    ["missing author object", undefined, "pr open: PR author is undefined, expected r3dlex-superman-bot[bot]\n"],
    [
      "missing author login with is_bot true",
      { is_bot: true },
      "pr open: PR author is undefined, expected r3dlex-superman-bot[bot]\n",
    ],
    ["empty author object", {}, "pr open: PR author is undefined, expected r3dlex-superman-bot[bot]\n"],
    [
      "approver human login",
      { is_bot: false, login: "br4vesirrobin" },
      "pr open: PR author is br4vesirrobin, expected r3dlex-superman-bot[bot]\n",
    ],
  ];

  for (const [label, author, expectedStderr] of cases) {
    const view: Record<string, unknown> = {
      number: 42,
      url: "https://github.com/r3dlex/superman/pull/42",
      headRefOid: HEAD_SHA,
      isDraft: false,
      headRefName: BRANCH,
      headRepositoryOwner: { login: "r3dlex" },
      ...(author !== undefined ? { author } : {}),
    };
    const { result } = await open(data, prRoutes({ view }));
    expect(result, label).toEqual({ code: 1, stdout: "", stderr: expectedStderr });
  }
});

test("machine-user mode refuses app/<login> gh pr view authors while accepting exact login with is_bot false", async () => {
  const data = fixture("machine-user");
  const pushRemote = "https://github.com/r3dlex-bot/superman.git";

  const exact = await open(
    data,
    prRoutes({
      pushRemote,
      view: { ...MACHINE_VIEW, author: { is_bot: false, login: "r3dlex-bot" } },
    }),
  );
  expect(exact.result.code).toBe(0);

  for (const author of [
    { is_bot: true, login: "app/r3dlex-bot" },
    { login: "app/r3dlex-bot" },
    { is_bot: true, login: "app/r3dle" },
  ]) {
    const { result } = await open(data, prRoutes({ pushRemote, view: { ...MACHINE_VIEW, author } }));
    expect(result, JSON.stringify(author)).toEqual({
      code: 1,
      stdout: "",
      stderr: `pr open: PR author is ${author.login}, expected r3dlex-bot\n`,
    });
  }
});

test("REST open PR listing keeps exact expectedAuthor matching and refuses app/<slug>", async () => {
  const data = fixture("app");
  const { result, calls } = await open(
    data,
    prRoutes({
      prs: [
        {
          number: 42,
          headRefName: BRANCH,
          url: "https://github.com/r3dlex/superman/pull/42",
          isDraft: false,
          author: { login: "app/r3dlex-superman-bot" },
          headRepositoryOwner: { login: "r3dlex" },
        },
      ],
    }),
  );
  expect(result).toEqual({
    code: 1,
    stdout: "",
    stderr: `pr open: ticket branch ${BRANCH} has an open PR by app/r3dlex-superman-bot\n`,
  });
  expect(calls.some((call) => call.program === "git" && call.args.includes("push"))).toBe(false);
});

test("app mode refuses empty or non-string author login and non-boolean is_bot values", async () => {
  const data = fixture("app");
  const cases: readonly [string, Record<string, unknown>, string][] = [
    ["empty login", { is_bot: true, login: "" }, "pr open: PR author is , expected r3dlex-superman-bot[bot]\n"],
    [
      "non-string array login",
      { is_bot: true, login: ["app/r3dlex-superman-bot"] },
      "pr open: PR author is app/r3dlex-superman-bot, expected r3dlex-superman-bot[bot]\n",
    ],
    [
      "null is_bot",
      { is_bot: null, login: "app/r3dlex-superman-bot" },
      "pr open: PR author is app/r3dlex-superman-bot, expected r3dlex-superman-bot[bot]\n",
    ],
    [
      "string false is_bot",
      { is_bot: "false", login: "app/r3dlex-superman-bot" },
      "pr open: PR author is app/r3dlex-superman-bot, expected r3dlex-superman-bot[bot]\n",
    ],
    [
      "numeric zero is_bot",
      { is_bot: 0, login: "app/r3dlex-superman-bot" },
      "pr open: PR author is app/r3dlex-superman-bot, expected r3dlex-superman-bot[bot]\n",
    ],
    [
      "object is_bot",
      { is_bot: {}, login: "app/r3dlex-superman-bot" },
      "pr open: PR author is app/r3dlex-superman-bot, expected r3dlex-superman-bot[bot]\n",
    ],
  ];

  for (const [label, author, expectedStderr] of cases) {
    const { result } = await open(
      data,
      prRoutes({
        view: {
          number: 42,
          url: "https://github.com/r3dlex/superman/pull/42",
          headRefOid: HEAD_SHA,
          isDraft: false,
          author,
          headRefName: BRANCH,
          headRepositoryOwner: { login: "r3dlex" },
        },
      }),
    );
    expect(result, label).toEqual({ code: 1, stdout: "", stderr: expectedStderr });
  }
});
