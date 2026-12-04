import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { type AuditIncidentInput, runAudit } from "../src/audit.ts";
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
const WORKFLOW = ".github/workflows/superman.yml";
const sha = (digit: string) => digit.repeat(40);

type Json = Record<string, unknown>;

// One forge state, shaped like the REST answers for r3dlex/superman's merged PRs:
// the closed PR list, each PR's reviews, its head's runs and their receipts,
// main's activity feed and each commit's tree.
type Forge = {
  pulls: Json[];
  reviews: Record<string, Json[]>;
  runs: Json[];
  /** The receipt each run's artifacts carry, by run id; a run without one has expired artifacts. */
  receipts: Record<string, Json | Json[]>;
  activity: Json[];
  trees: Record<string, string>;
  /** `gh api` resources (paths without the query) that exit 1. */
  failing?: string[];
  /** The host itself fails to spawn, the way a permission error would. */
  spawn?: "throws" | "throws on download";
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

// PR #40: approved on its head 1…, tested as the merge c…, squash-merged by the
// approver as a…, which carries c…'s tree.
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
    runs: [
      {
        id: 700,
        path: WORKFLOW,
        event: "pull_request",
        head_sha: sha("1"),
        head_branch: "ticket/superman-v0-40",
        run_number: 1,
        run_attempt: 1,
        created_at: "2026-12-03T08:00:00Z",
      },
    ],
    receipts: { "700": { schema: "superman.receipt/1", baseSha: sha("b"), testedMergeSha: sha("c") } },
    activity: [
      { activity_type: "pr_merge", after: sha("a"), timestamp: "2026-12-03T10:00:00Z", actor: { login: APPROVER } },
    ],
    trees: { [sha("1")]: sha("7"), [sha("a")]: sha("7"), [sha("c")]: sha("7") },
  };
}

function route(forge: Forge, path: string): unknown {
  const url = new URL(path, "https://api.github.com/");
  const resource = url.pathname.slice(1);
  const prefix = `repos/${REPO}/`;
  if (!resource.startsWith(prefix)) return undefined;
  const rest = resource.slice(prefix.length);
  // GitHub's closed-PR list endpoint omits `merged_by`; only GET /pulls/{number} includes it.
  if (rest === "pulls" && url.searchParams.get("state") === "closed") {
    return forge.pulls.map(({ merged_by: _omitted, ...summary }) => summary);
  }
  let match = /^pulls\/(\d+)$/u.exec(rest);
  if (match) return forge.pulls.find((pull) => String(pull.number) === match?.[1]);
  if (rest === "activity" && url.searchParams.get("ref") === "refs/heads/main") return forge.activity;
  if (rest === "actions/runs") {
    const runs = forge.runs.filter(
      (run) => run.head_sha === url.searchParams.get("head_sha") && run.event === url.searchParams.get("event"),
    );
    return { workflow_runs: runs };
  }
  match = /^pulls\/(\d+)\/reviews$/u.exec(rest);
  if (match) return forge.reviews[match[1] as string] ?? [];
  match = /^commits\/([0-9a-f]{40})$/u.exec(rest);
  const tree = match ? forge.trees[match[1] as string] : undefined;
  if (match && tree) return { sha: match[1], commit: { tree: { sha: tree } } };
  return undefined;
}

// `gh api` answers from the forge state, wrapping pages for `--slurp`; an
// unknown resource exits 1 like a 404. `gh run download` writes the run's
// receipt, or exits 1 as it does for expired artifacts.
function answer(forge: Forge, args: string[], directory: string | undefined): { stdout: string; code: number } {
  if (args[0] === "run" && args[1] === "download") {
    if (forge.spawn === "throws on download") throw new Error("spawn EACCES");
    const receipt = forge.receipts[args[2] as string];
    if (!receipt || directory === undefined) return { stdout: "", code: 1 };
    mkdirSync(join(directory, "gates"), { recursive: true });
    const receipts = Array.isArray(receipt) ? receipt : [receipt];
    receipts.forEach((body, index) => {
      writeFileSync(join(directory, "gates", `receipt-${index}.json`), JSON.stringify(body));
    });
    return { stdout: "", code: 0 };
  }
  if (args[0] !== "api") throw new Error(`unexpected gh ${args.join(" ")}`);
  const path = args.find((argument) => argument.startsWith("repos/"));
  const failing = forge.failing?.includes(path?.split("?")[0] ?? "");
  const body = path === undefined || failing ? undefined : route(forge, path);
  if (body === undefined) return { stdout: "", code: 1 };
  return { stdout: JSON.stringify(args.includes("--slurp") ? [body] : body), code: 0 };
}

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
      if (program !== "gh") throw new Error(`unexpected ${program} ${options.args.join(" ")}`);
      seen.env.push(options.env ?? {});
      const dir = options.args.indexOf("--dir");
      this.result = answer(forge, options.args, dir < 0 ? undefined : options.args[dir + 1]);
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
  return cliRun(["audit", "--since", SINCE], { cwd: root, host: fakeHost(forge, seen), env });
}

test("a merge by the App is flagged, even after an exact-head approval", async () => {
  const forge = cleanForge();
  forge.pulls = [merged(40, sha("1"), sha("a"), AGENT)];
  const result = await audit(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`audit: PR #40 was merged by ${AGENT}, not an approver\n`);
});

test("a push to main that no PR merge made is flagged, whatever date its commit carries", async () => {
  const forge = cleanForge();
  forge.activity = [
    ...forge.activity,
    { activity_type: "push", after: sha("d"), timestamp: "2026-12-03T11:00:00Z", actor: { login: "mallory" } },
    { activity_type: "force_push", after: sha("e"), timestamp: "2026-12-03T12:00:00Z", actor: null },
    { activity_type: "push", after: sha("f"), timestamp: "2026-11-30T23:59:59Z", actor: { login: "mallory" } },
  ];
  const result = await audit(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `audit: mallory pushed ${sha("d")} to main at 2026-12-03T11:00:00Z without a PR\n` +
      `audit: an unknown account force-pushed ${sha("e")} to main at 2026-12-03T12:00:00Z without a PR\n`,
  );
  expect(result.stdout).toContain("1 merge and 2 direct pushes to main judged, 2 violation(s)");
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

test("a squash whose tree is not its tested merge's tree is flagged", async () => {
  const forge = cleanForge();
  forge.trees[sha("a")] = sha("8");
  const result = await audit(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `audit: PR #40's squash ${sha("a")} has tree ${sha("8")}, not its tested merge ${sha("c")}'s tree ${sha("7")}\n`,
  );
});

test.each([
  ["expired receipts", (forge: Forge) => (forge.receipts = {})],
  ["no run for its head", (forge: Forge) => (forge.runs = [])],
])("a merge whose CI evidence is gone (%s) is unverifiable, not a violation", async (_, gone) => {
  const forge = cleanForge();
  gone(forge);
  const result = await audit(forge);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("audit: PR #40: no CI receipt is left to map its squash; unverifiable\n");
});

test("a clean window lists each merge it judged and exits 0", async () => {
  const result = await audit(cleanForge());
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(result.stdout).toBe(
    `audit: PR #40 head ${sha("1")} squash ${sha("a")} merged by ${APPROVER} at 2026-12-03T10:00:00Z\n` +
      `audit: since ${SINCE}, 1 merge and 0 direct pushes to main judged, no violation\n`,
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
  expect(result.stdout).toContain(`audit: since ${SINCE}, 1 merge and 0 direct pushes to main judged, no violation\n`);
});

test("superman audit without --since judges the last seven days", async () => {
  const result = await cliRun(["audit"], {
    cwd: configured(),
    host: fakeHost(cleanForge()),
    now: () => Date.parse("2026-12-08T09:30:00Z"),
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(
    "audit: since 2026-12-01, 1 merge and 0 direct pushes to main judged, no violation\n",
  );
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
  expect(result.stdout).toContain("1 merge and 0 direct pushes to main judged");
});

test("a PR merged before the window is not judged", async () => {
  const forge = cleanForge();
  forge.pulls = [...forge.pulls, { ...merged(39, sha("2"), sha("b")), merged_at: "2026-11-30T23:59:59Z" }];
  const result = await audit(forge);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("1 merge and 0 direct pushes to main judged");
});

test("a PR merged at the window's first second is judged", async () => {
  const forge = cleanForge();
  forge.pulls = [...forge.pulls, { ...merged(38, sha("2"), sha("b")), merged_at: "2026-12-01T00:00:00Z" }];
  forge.trees[sha("2")] = sha("6");
  forge.trees[sha("b")] = sha("6");
  const result = await audit(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`audit: PR #38 was merged without an approval of its head ${sha("2")}\n`);
  expect(result.stdout).toContain("2 merges and 0 direct pushes to main judged, 1 violation(s)");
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
  const result = await cliRun(["audit", "--since", SINCE], { cwd: root, host: fakeHost(cleanForge()) });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("superman.config.json");
});

test("without an exec host audit fails as a tool error", async () => {
  expect(await cliRun(["audit", "--since", SINCE], { cwd: configured() })).toEqual({
    code: 2,
    stdout: "",
    stderr: "audit: no exec host\n",
  });
});

test("a forge read that fails is a tool error", async () => {
  const result = await audit({ ...cleanForge(), failing: [`repos/${REPO}/pulls`] });
  expect(result).toEqual({ code: 2, stdout: "", stderr: "audit: cannot read the closed PRs\n" });
});

test("a host that cannot spawn is a tool failure", async () => {
  const forge: Forge = { ...cleanForge(), spawn: "throws" };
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

// Which run maps a squash: the PR head's latest run of a required workflow, on its own branch.

test.each([
  ["an older run of the head", { id: 699, run_number: 0 }],
  ["another PR's run on the same head", { id: 698, run_number: 5, head_branch: "spec/another-pr" }],
  ["another workflow's run", { id: 697, run_number: 6, path: ".github/workflows/other.yml" }],
])("%s does not map the squash", async (_, other) => {
  const forge = cleanForge();
  forge.runs = [{ ...forge.runs[0], ...other }, ...forge.runs];
  forge.receipts[String(other.id)] = { schema: "superman.receipt/1", testedMergeSha: sha("9") };
  forge.trees[sha("9")] = sha("6");
  const result = await audit(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("a receipt without a tested merge does not hide the one that has it", async () => {
  const forge = cleanForge();
  forge.receipts["700"] = [
    { schema: "superman.receipt/1", kind: "summary" },
    { schema: "superman.receipt/1", testedMergeSha: sha("c") },
  ];
  forge.trees[sha("a")] = sha("8");
  const result = await audit(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`not its tested merge ${sha("c")}'s tree ${sha("7")}`);
});

test("a host that cannot spawn the download is a tool failure, not an unverifiable merge", async () => {
  const forge: Forge = { ...cleanForge(), spawn: "throws on download" };
  expect(await audit(forge)).toEqual({ code: 2, stdout: "", stderr: "audit: tool failure\n" });
});

test("one direct push, at the window's first second, is judged and counted as one", async () => {
  const forge = cleanForge();
  forge.activity = [
    ...forge.activity,
    { activity_type: "push", after: sha("d"), timestamp: "2026-12-01T00:00:00Z", actor: { login: "mallory" } },
  ];
  const result = await audit(forge);
  expect(result.code).toBe(1);
  expect(result.stdout).toContain("1 merge and 1 direct push to main judged, 1 violation(s)");
});

test("an approver who self-approved their own PR is flagged", async () => {
  const forge = cleanForge();
  forge.pulls = [{ ...forge.pulls[0], user: { login: APPROVER } }];
  const result = await audit(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`PR #40 was self-approved by ${APPROVER}`);
});

test("an approval submitted within N seconds of the head push is flagged as a heuristic", async () => {
  const rapid = cleanForge();
  rapid.runs = [{ ...rapid.runs[0], created_at: "2026-12-03T08:59:55Z" }];
  const flagged = await audit(rapid);
  expect(flagged.code).toBe(1);
  expect(flagged.stderr).toContain("heuristic");
  expect(flagged.stderr).toContain("5s");

  const normal = cleanForge();
  normal.runs = [{ ...normal.runs[0], created_at: "2026-12-03T08:59:29Z" }];
  const clean = await audit(normal);
  expect(clean.code).toBe(0);
  expect(clean.stderr).toBe("");

  const boundary = cleanForge();
  boundary.runs = [{ ...boundary.runs[0], created_at: "2026-12-03T08:59:30Z" }];
  expect((await audit(boundary)).code).toBe(1);

  const sameInstant = cleanForge();
  sameInstant.runs = [{ ...sameInstant.runs[0], created_at: "2026-12-03T09:00:00Z" }];
  const zeroResult = await audit(sameInstant);
  expect(zeroResult.code).toBe(1);
  expect(zeroResult.stderr).toContain("0s after push");

  const missingTimestamp = cleanForge();
  const runWithoutTime = { ...missingTimestamp.runs[0] };
  delete runWithoutTime.created_at;
  missingTimestamp.runs = [runWithoutTime];
  expect((await audit(missingTimestamp)).code).toBe(0);

  const skewed = cleanForge();
  skewed.runs = [{ ...skewed.runs[0], created_at: "2026-12-03T09:00:05Z" }];
  expect((await audit(skewed)).code).toBe(0);
});

test("a merged PR whose author account was deleted (user: null) does not crash", async () => {
  const forge = cleanForge();
  forge.pulls = [{ ...forge.pulls[0], user: null }];
  const result = await audit(forge);
  expect(result.code).toBe(0);
});

test("audit supplies structured per-PR incident inputs for ticket 23", async () => {
  const result = await runAudit({
    cwd: configured(),
    host: fakeHost(cleanForge()),
    env: { PATH: "/bin" },
    since: SINCE,
  });
  expect(result.code).toBe(0);
  const inputs: AuditIncidentInput[] = result.incidentInputs ?? [];
  expect(inputs).toEqual([
    {
      pr: 40,
      branch: "ticket/superman-v0-40",
      headSha: sha("1"),
      baseSha: sha("b"),
      testedMergeSha: sha("c"),
      squashSha: sha("a"),
      mergedAt: "2026-12-03T10:00:00Z",
      mergedBy: APPROVER,
      approver: APPROVER,
      approvedAt: "2026-12-03T09:00:00Z",
      runId: 700,
      runAttempt: 1,
      violations: [],
    },
  ]);

  // When run/receipt/approval are absent, optional fields are omitted rather than set to undefined.
});

test("audit omits absent optional fields from incident inputs", async () => {
  const bare = cleanForge();
  bare.runs = [];
  bare.reviews = { "40": [] };
  const bareResult = await runAudit({
    cwd: configured(),
    host: fakeHost(bare),
    env: { PATH: "/bin" },
    since: SINCE,
  });
  expect(bareResult.code).toBe(1);
  expect(Object.keys(bareResult.incidentInputs?.[0] ?? {}).sort()).toEqual([
    "branch",
    "headSha",
    "mergedAt",
    "mergedBy",
    "pr",
    "squashSha",
    "violations",
  ]);

  // A carried receipt with no testedMergeSha or a non-string baseSha omits those fields cleanly.
  const noMerge = cleanForge();
  const runWithoutAttempt = { ...noMerge.runs[0] };
  delete runWithoutAttempt.run_attempt;
  noMerge.runs = [runWithoutAttempt];
  noMerge.receipts["700"] = [{ schema: "superman.receipt/1", kind: "summary" }];
  const noMergeResult = await runAudit({
    cwd: configured(),
    host: fakeHost(noMerge),
    env: { PATH: "/bin" },
    since: SINCE,
  });
  expect(noMergeResult.code).toBe(0);
  expect(Object.keys(noMergeResult.incidentInputs?.[0] ?? {}).sort()).toEqual([
    "approvedAt",
    "approver",
    "branch",
    "headSha",
    "mergedAt",
    "mergedBy",
    "pr",
    "runId",
    "squashSha",
    "violations",
  ]);

  const badBase = cleanForge();
  badBase.receipts["700"] = [{ schema: "superman.receipt/1", testedMergeSha: sha("c"), baseSha: 123 }];
  const badBaseResult = await runAudit({
    cwd: configured(),
    host: fakeHost(badBase),
    env: { PATH: "/bin" },
    since: SINCE,
  });
  expect(badBaseResult.code).toBe(0);
  expect("baseSha" in (badBaseResult.incidentInputs?.[0] ?? {})).toBe(false);
});
