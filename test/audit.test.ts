import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { runAudit } from "../src/audit.ts";
import { run as cliRun } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const valid = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const REPO = "r3dlex/superman";
const AGENT = "r3dlex-superman-bot[bot]";
const APPROVER = "br4vesirrobin";
const SINCE = "2026-12-01";
const sha = (digit: string) => digit.repeat(40);

type Json = Record<string, unknown>;

// One forge state, shaped like the REST answers for r3dlex/superman's merged PRs:
// the closed PR list, each PR's reviews, main's commits and each commit's tree.
type Forge = {
  pulls: Json[];
  reviews: Record<string, Json[]>;
  mainCommits: Json[];
  trees: Record<string, string>;
  /** `gh api` resources (paths without the query) that exit 1. */
  failing?: string[];
  /** The host itself fails to spawn, the way a permission error would. */
  spawn?: "throws";
};

type Seen = { env: Record<string, string>[] };

function merged(number: number, head: string, squash: string, mergedBy = APPROVER): Json {
  return {
    number,
    state: "closed",
    merged_at: "2026-12-03T10:00:00Z",
    merged_by: { login: mergedBy },
    merge_commit_sha: squash,
    user: { login: AGENT },
    head: { sha: head, ref: `ticket/superman-v0-${number}` },
    base: { ref: "main" },
  };
}

// PR #40: approved on its head 1…, squash-merged by the approver as a…, whose tree is the head's.
function cleanForge(): Forge {
  return {
    pulls: [merged(40, sha("1"), sha("a"))],
    reviews: {
      "40": [
        {
          id: 1,
          user: { login: APPROVER },
          state: "APPROVED",
          commit_id: sha("1"),
          submitted_at: "2026-12-03T09:00:00Z",
        },
      ],
    },
    mainCommits: [{ sha: sha("a") }],
    trees: { [sha("1")]: sha("7"), [sha("a")]: sha("7") },
  };
}

function route(forge: Forge, path: string): unknown {
  const url = new URL(path, "https://api.github.com/");
  const resource = url.pathname.slice(1);
  const prefix = `repos/${REPO}/`;
  if (!resource.startsWith(prefix)) return undefined;
  const rest = resource.slice(prefix.length);
  if (rest === "pulls" && url.searchParams.get("state") === "closed") return forge.pulls;
  // The window starts at the date's first second, in the form GitHub documents.
  const since = url.searchParams.get("since") === "2026-12-01T00:00:00Z";
  if (rest === "commits" && url.searchParams.get("sha") === "main" && since) return forge.mainCommits;
  let match = /^pulls\/(\d+)\/reviews$/u.exec(rest);
  if (match) return forge.reviews[match[1] as string] ?? [];
  match = /^commits\/([0-9a-f]{40})$/u.exec(rest);
  const tree = match ? forge.trees[match[1] as string] : undefined;
  if (match && tree) return { sha: match[1], commit: { tree: { sha: tree } } };
  return undefined;
}

// `gh api` answers from the forge state, wrapping pages for `--slurp`; an
// unknown resource exits 1 like a 404.
function fakeHost(forge: Forge, seen: Seen = { env: [] }): ExecHost {
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly result: { stdout: string; code: number };
    constructor(program: string, options: { args: string[]; env?: Record<string, string> }) {
      if (forge.spawn === "throws") throw new Error("spawn EACCES");
      if (program !== "gh" || options.args[0] !== "api")
        throw new Error(`unexpected ${program} ${options.args.join(" ")}`);
      seen.env.push(options.env ?? {});
      const path = options.args.find((argument) => argument.startsWith("repos/"));
      const failing = forge.failing?.includes(path?.split("?")[0] ?? "");
      const body = path === undefined || failing ? undefined : route(forge, path);
      this.result =
        body === undefined
          ? { stdout: "", code: 1 }
          : { stdout: JSON.stringify(options.args.includes("--slurp") ? [body] : body), code: 0 };
    }
    spawn() {
      return {
        pid: 1,
        stdout: stream(this.result.stdout),
        stderr: stream(""),
        status: Promise.resolve({ code: this.result.code, signal: null }),
        kill() {},
      };
    }
  }
  return { Command: FakeCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" };
}

async function audit(forge: Forge, seen?: Seen, env: Record<string, string> = { PATH: "/bin" }) {
  const root = mkdtempSync(join(tmpdir(), "superman-audit-"));
  directories.push(root);
  writeFileSync(join(root, "superman.config.json"), valid);
  return runAudit({ cwd: root, host: fakeHost(forge, seen), env, since: SINCE });
}

test("a merge by the App is flagged, even after an exact-head approval", async () => {
  const forge = cleanForge();
  forge.pulls = [merged(40, sha("1"), sha("a"), AGENT)];
  const result = await audit(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`audit: PR #40 was merged by ${AGENT}, not an approver\n`);
});

test("a commit on main that no merged PR produced is flagged as a direct push", async () => {
  const forge = cleanForge();
  forge.mainCommits = [{ sha: sha("a") }, { sha: sha("d") }];
  const result = await audit(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`audit: commit ${sha("d")} reached main without a PR\n`);
});

test("a PR merged without an approver's approval of its final head is flagged", async () => {
  const forge = cleanForge();
  forge.reviews["40"] = [
    { id: 1, user: { login: APPROVER }, state: "APPROVED", commit_id: sha("2"), submitted_at: "2026-12-03T09:00:00Z" },
  ];
  const result = await audit(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`audit: PR #40 was merged without an approval of its head ${sha("1")}\n`);
});

test("a squash commit whose tree is not its approved head's tree is flagged", async () => {
  const forge = cleanForge();
  forge.trees[sha("a")] = sha("8");
  const result = await audit(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `audit: PR #40's squash ${sha("a")} has tree ${sha("8")}, not its approved head's tree ${sha("7")}\n`,
  );
});

test("a clean window lists each merge it judged and exits 0", async () => {
  const result = await audit(cleanForge());
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(result.stdout).toBe(
    `audit: PR #40 head ${sha("1")} squash ${sha("a")} merged by ${APPROVER} at 2026-12-03T10:00:00Z\n` +
      `audit: since ${SINCE}, 1 merge and 1 commit on main judged, no violation\n`,
  );
});

function configured(): string {
  const root = mkdtempSync(join(tmpdir(), "superman-audit-"));
  directories.push(root);
  writeFileSync(join(root, "superman.config.json"), valid);
  return root;
}

test("superman audit --since <date> judges the window from that date", async () => {
  const result = await cliRun(["audit", "--since", SINCE], { cwd: configured(), host: fakeHost(cleanForge()) });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(`audit: since ${SINCE}, 1 merge and 1 commit on main judged, no violation\n`);
});

test("superman audit without --since judges the last seven days", async () => {
  const result = await cliRun(["audit"], {
    cwd: configured(),
    host: fakeHost(cleanForge()),
    now: () => Date.parse("2026-12-08T09:30:00Z"),
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("audit: since 2026-12-01, 1 merge and 1 commit on main judged, no violation\n");
});

test.each([[["audit", "--since"]], [["audit", "--since", "yesterday"]], [["audit", "extra"]]])(
  "superman %j prints the usage and exits 2",
  async (args) => {
    expect(await cliRun(args, { cwd: "/nonexistent" })).toEqual({
      code: 2,
      stdout: "",
      stderr:
        "usage: superman --version | doctor | pr open <ticket> [--draft] | init [--force] | gate pre-commit | merge-ready <pr> | audit [--since <date>]\n",
    });
  },
);

// The window: which merges it judges, and how it counts them.

test("a closed PR that was never merged is not judged", async () => {
  const forge = cleanForge();
  forge.pulls = [...forge.pulls, { ...merged(41, sha("2"), sha("b")), merged_at: null, merged_by: null }];
  const result = await audit(forge);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("1 merge and 1 commit on main judged");
});

test("a PR merged before the window is not judged", async () => {
  const forge = cleanForge();
  forge.pulls = [...forge.pulls, { ...merged(39, sha("2"), sha("b")), merged_at: "2026-11-30T23:59:59Z" }];
  const result = await audit(forge);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("1 merge and 1 commit on main judged");
});

test("a PR merged at the window's first second is judged", async () => {
  const forge = cleanForge();
  forge.pulls = [...forge.pulls, { ...merged(38, sha("2"), sha("b")), merged_at: "2026-12-01T00:00:00Z" }];
  forge.mainCommits = [...forge.mainCommits, { sha: sha("b") }];
  forge.trees[sha("2")] = sha("6");
  forge.trees[sha("b")] = sha("6");
  const result = await audit(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`audit: PR #38 was merged without an approval of its head ${sha("2")}\n`);
  expect(result.stdout).toContain("2 merges and 2 commits on main judged, 1 violation(s)");
});

test("a merge by a deleted account is flagged", async () => {
  const forge = cleanForge();
  forge.pulls = [{ ...merged(40, sha("1"), sha("a")), merged_by: null }];
  const result = await audit(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("audit: PR #40 was merged by an unknown account, not an approver\n");
});

test.each([
  [[]],
  [
    [
      {
        id: 2,
        user: { login: APPROVER },
        state: "CHANGES_REQUESTED",
        commit_id: sha("1"),
        submitted_at: "2026-12-03T09:30:00Z",
      },
    ],
  ],
])("a PR merged with reviews %j has no approval of its head", async (reviews) => {
  const forge = cleanForge();
  forge.reviews["40"] = reviews;
  const result = await audit(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`audit: PR #40 was merged without an approval of its head ${sha("1")}\n`);
});

// Failures of the forge or the host are tool errors (exit 2), never a verdict.

test("without a config audit fails as misconfigured", async () => {
  const root = mkdtempSync(join(tmpdir(), "superman-audit-"));
  directories.push(root);
  const result = await runAudit({ cwd: root, host: fakeHost(cleanForge()), since: SINCE });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("superman.config.json");
});

test("without an exec host audit fails as a tool error", async () => {
  expect(await runAudit({ cwd: configured(), since: SINCE })).toEqual({
    code: 2,
    stdout: "",
    stderr: "audit: no exec host\n",
  });
});

test("a forge read that fails is a tool error", async () => {
  const result = await audit({ ...cleanForge(), failing: [`repos/${REPO}/pulls`] });
  expect(result).toEqual({ code: 2, stdout: "", stderr: "audit: cannot read the closed PRs\n" });
});

test("a host that cannot spawn rejects, and the CLI reports a tool failure", async () => {
  const forge: Forge = { ...cleanForge(), spawn: "throws" };
  await expect(audit(forge)).rejects.toThrow("spawn EACCES");
  const result = await cliRun(["audit", "--since", SINCE], { cwd: configured(), host: fakeHost(forge) });
  expect(result).toEqual({ code: 2, stdout: "", stderr: "audit: tool failure\n" });
});

test("gh runs with the caller's environment", async () => {
  const seen: Seen = { env: [] };
  const env = { PATH: "/bin", GH_CONFIG_DIR: "/approver/gh" };
  expect((await audit(cleanForge(), seen, env)).code).toBe(0);
  expect(seen.env.length).toBeGreaterThan(0);
  for (const each of seen.env) expect(each).toEqual(env);
});

test.each([
  [["audit", "--since", "2026-12-01", "extra"]],
  [["audit", "from", "2026-12-01"]],
  [["audit", "--since", " 2026-12-01"]],
  [["audit", "--since", "2026-12-1"]],
  [["audit", "--since", "12/01/2026"]],
  [["audit", "--since", "2026-13-45"]],
])("superman %j prints the usage and exits 2", async (args) => {
  const result = await cliRun(args, { cwd: configured(), host: fakeHost(cleanForge()) });
  expect(result.code).toBe(2);
  expect(result.stderr).toMatch(/^usage: superman /u);
});
