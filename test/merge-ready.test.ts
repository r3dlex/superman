import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { run as cliRun } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import { runMergeReady } from "../src/merge-ready.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

// The fixture config requires two jobs of one workflow, both from GitHub Actions.
const valid = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const REPO = "r3dlex/superman";
const PR = 42;
const BRANCH = "ticket/superman-v0-07";
const AGENT = "r3dlex-superman-bot[bot]";
const APPROVER = "br4vesirrobin";
const H = "a".repeat(40);
const B = "b".repeat(40);
const M = "c".repeat(40);
const RUN = 4242;
const WORKFLOW = ".github/workflows/superman.yml";
const JOBS = ["gates (macos-15)", "gates (ubuntu-24.04)"];
const NOW = 1_764_846_000_000;

type Json = Record<string, unknown>;

// One forge state, shaped like the REST answers for r3dlex/superman PR #16
// (pulls, reviews, workflow runs, jobs, check runs, artifacts, commits).
type Forge = {
  pull: Json;
  reviews: Json[];
  baseHead: string;
  runs: Json[];
  attempts: Record<string, Json>;
  jobs: Json[];
  checkRuns: Record<string, Json>;
  artifacts: Json[];
  receipts: Record<string, Json>;
  commits: Record<string, Json>;
  rules: Json[];
};

function ciReceipt(): Json {
  return {
    schema: "superman.receipt/1",
    kind: "bootstrap.raw",
    stage: "ci",
    branch: BRANCH,
    baseSha: B,
    headSha: H,
    testedMergeSha: M,
    evaluatedSha: M,
    scope: ["G1"],
    results: [{ gate: "G1", status: "pass" }],
    verdict: "pass",
  };
}

function passingForge(): Forge {
  const jobIds = JOBS.map((_, index) => 9000 + index);
  return {
    pull: {
      number: PR,
      state: "open",
      draft: false,
      mergeable: true,
      mergeable_state: "clean",
      user: { login: AGENT, type: "Bot" },
      head: { ref: BRANCH, sha: H, repo: { full_name: REPO } },
      base: { ref: "main", sha: B, repo: { full_name: REPO } },
    },
    reviews: [
      { id: 7, user: { login: APPROVER }, state: "APPROVED", commit_id: H, submitted_at: "2026-12-04T11:00:00Z" },
    ],
    baseHead: B,
    runs: [
      {
        id: RUN,
        path: WORKFLOW,
        event: "pull_request",
        status: "completed",
        conclusion: "success",
        run_attempt: 1,
        run_number: 7,
        head_sha: H,
        head_branch: BRANCH,
        run_started_at: "2026-12-04T10:00:00Z",
      },
    ],
    attempts: { [`${RUN}/1`]: { id: RUN, run_attempt: 1, run_started_at: "2026-12-04T10:00:00Z" } },
    jobs: JOBS.map((name, index) => ({
      id: jobIds[index],
      name,
      status: "completed",
      conclusion: "success",
      run_attempt: 1,
      head_sha: H,
    })),
    checkRuns: Object.fromEntries(
      JOBS.map((name, index) => [
        String(jobIds[index]),
        { id: jobIds[index], name, head_sha: H, conclusion: "success", app: { slug: "github-actions" } },
      ]),
    ),
    artifacts: [
      {
        id: 5,
        name: "gates-darwin-arm64",
        expired: false,
        created_at: "2026-12-04T10:20:00Z",
        workflow_run: { id: RUN, head_sha: H, head_branch: BRANCH },
      },
    ],
    receipts: { "gates-darwin-arm64": ciReceipt() },
    commits: { [M]: { sha: M, parents: [{ sha: B }, { sha: H }] } },
    rules: [{ type: "required_status_checks", parameters: { strict_required_status_checks_policy: true } }],
  };
}

function route(forge: Forge, path: string): unknown {
  const url = new URL(path, "https://api.github.com/");
  const resource = url.pathname.slice(1);
  const prefix = `repos/${REPO}/`;
  if (!resource.startsWith(prefix)) return undefined;
  const rest = resource.slice(prefix.length);
  if (rest === `pulls/${PR}`) return forge.pull;
  if (rest === `pulls/${PR}/reviews`) return forge.reviews;
  if (rest === "branches/main") return { name: "main", commit: { sha: forge.baseHead } };
  if (rest === "rules/branches/main") return forge.rules;
  if (rest === "actions/runs") {
    const runs = forge.runs.filter(
      (run) => run.head_sha === url.searchParams.get("head_sha") && run.event === url.searchParams.get("event"),
    );
    return { total_count: runs.length, workflow_runs: runs };
  }
  let match = /^actions\/runs\/(\d+)\/attempts\/(\d+)$/u.exec(rest);
  if (match) return forge.attempts[`${match[1]}/${match[2]}`];
  match = /^actions\/runs\/(\d+)\/jobs$/u.exec(rest);
  if (match) return { total_count: forge.jobs.length, jobs: forge.jobs };
  match = /^actions\/runs\/(\d+)\/artifacts$/u.exec(rest);
  if (match) return { total_count: forge.artifacts.length, artifacts: forge.artifacts };
  match = /^check-runs\/(\d+)$/u.exec(rest);
  if (match) return forge.checkRuns[match[1] as string];
  match = /^commits\/([0-9a-f]{40})$/u.exec(rest);
  if (match) return forge.commits[match[1] as string];
  return undefined;
}

// `gh api` answers from the forge state, wrapping pages for `--slurp`; an
// unknown resource exits 1 like a 404. `gh run download` writes each
// artifact's receipt into its own directory under `--dir`.
function answer(forge: Forge, program: string, args: string[]): { stdout: string; code: number } {
  if (program === "git" && args.join(" ") === "rev-parse --git-path superman/receipts") {
    return { stdout: ".git/superman/receipts\n", code: 0 };
  }
  if (program !== "gh") throw new Error(`unexpected ${program} ${args.join(" ")}`);
  if (args[0] === "run" && args[1] === "download") {
    const directory = args[args.indexOf("--dir") + 1] as string;
    for (const [name, body] of Object.entries(forge.receipts)) {
      mkdirSync(join(directory, name), { recursive: true });
      writeFileSync(join(directory, name, "bootstrap.json"), JSON.stringify(body));
    }
    return { stdout: "", code: 0 };
  }
  if (args[0] !== "api") throw new Error(`unexpected gh ${args.join(" ")}`);
  const path = args.find((argument) => argument.startsWith("repos/"));
  const body = path === undefined ? undefined : route(forge, path);
  if (body === undefined) return { stdout: "", code: 1 };
  return { stdout: JSON.stringify(args.includes("--slurp") ? [body] : body), code: 0 };
}

function fakeHost(forge: Forge): ExecHost {
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly result: { stdout: string; code: number };
    constructor(program: string, options: { args: string[] }) {
      this.result = answer(forge, program, options.args);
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

async function mergeReady(forge: Forge, configure: (config: { identity: { approvers: string[] } }) => void = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "superman-merge-ready-"));
  directories.push(root);
  const config = JSON.parse(valid) as { identity: { approvers: string[] } };
  configure(config);
  writeFileSync(join(root, "superman.config.json"), JSON.stringify(config));
  return runMergeReady({ cwd: root, host: fakeHost(forge), env: { PATH: "/bin" }, pr: String(PR), now: () => NOW });
}

test("a head approval paired with a stale tested merge is refused", async () => {
  const forge = passingForge();
  const moved = "d".repeat(40);
  forge.baseHead = moved;
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`merge-ready: condition 6: CI tested base ${B}, but main is at ${moved}\n`);
  expect(result.stdout).not.toContain("gh pr merge");
});

test("a head approval paired with an unrelated tested merge is refused", async () => {
  const forge = passingForge();
  const other = "e".repeat(40);
  forge.commits[M] = { sha: M, parents: [{ sha: B }, { sha: other }] };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(
    `merge-ready: condition 4: tested merge ${M} merges ${B} and ${other}, not ${B} and ${H}\n`,
  );
  expect(result.stdout).not.toContain("gh pr merge");
});

test("an approved head whose tested merge covers the current base prints the head-pinned squash command", async () => {
  const result = await mergeReady(passingForge());
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(`gh pr merge ${PR} --repo ${REPO} --squash --match-head-commit ${H}\n`);
});

test("a push after the approval fails: the approved commit is no longer the head", async () => {
  const forge = passingForge();
  const approved = "f".repeat(40);
  forge.reviews = [{ ...forge.reviews[0], commit_id: approved }];
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 3: ${APPROVER}'s latest review approved ${approved}, not the head ${H}\n`,
  );
  expect(result.stdout).not.toContain("gh pr merge");
});

test("an approval by someone who is not an approver does not count", async () => {
  const forge = passingForge();
  forge.reviews = [
    { id: 8, user: { login: "someone-else" }, state: "APPROVED", commit_id: H, submitted_at: "2026-12-04T11:00:00Z" },
  ];
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 3: no approver's latest review approves the head ${H}\n`);
});

test("an approver whose latest review requests changes blocks, even beside a later approval", async () => {
  const forge = passingForge();
  const second = "second-approver";
  forge.reviews = [
    { id: 9, user: { login: second }, state: "CHANGES_REQUESTED", commit_id: H, submitted_at: "2026-12-04T10:30:00Z" },
    ...forge.reviews,
  ];
  const result = await mergeReady(forge, (config) => {
    config.identity.approvers.push(second);
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 3: ${second}'s latest review requests changes\n`);
});

test("a PR authored by anyone but the agent identity fails", async () => {
  const forge = passingForge();
  forge.pull = { ...forge.pull, user: { login: "mallory", type: "User" } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 1: the PR author is mallory, not ${AGENT}\n`);
});

test("an agent identity that is also an approver fails", async () => {
  const result = await mergeReady(passingForge(), (config) => {
    config.identity.approvers.push(AGENT);
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 1: the PR author ${AGENT} is an approver\n`);
});

test("in App mode a head branch outside the upstream repository fails", async () => {
  const forge = passingForge();
  forge.pull = { ...forge.pull, head: { ref: BRANCH, sha: H, repo: { full_name: "mallory/superman" } } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 1: the head repository is mallory/superman, not ${REPO}\n`);
});

test("an empty set of check runs fails", async () => {
  const forge = passingForge();
  forge.runs = [];
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: no ${WORKFLOW} run tested the head ${H} on ${BRANCH}\n`);
});

test("a run without one of the required jobs fails", async () => {
  const forge = passingForge();
  forge.jobs = forge.jobs.filter((job) => job.name !== JOBS[1]);
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: ${WORKFLOW} run ${RUN} has no required job ${JOBS[1]}\n`);
});

test.each(["skipped", "neutral", "cancelled", "failure"])(
  "a required job that concluded %s fails, though its run concluded success",
  async (conclusion) => {
    const forge = passingForge();
    forge.jobs = forge.jobs.map((job) => (job.name === JOBS[1] ? { ...job, conclusion } : job));
    const result = await mergeReady(forge);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      `merge-ready: condition 4: required job ${JOBS[1]} concluded ${conclusion}, not success\n`,
    );
  },
);

test("a required job whose check run another App produced fails", async () => {
  const forge = passingForge();
  const id = String(forge.jobs[0]?.id);
  forge.checkRuns[id] = { ...forge.checkRuns[id], app: { slug: "impostor-app" } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 4: required job ${JOBS[0]}'s check run comes from impostor-app, not github-actions\n`,
  );
});

test("an artifact uploaded before the run's latest attempt started fails: it is another attempt's evidence", async () => {
  const forge = passingForge();
  forge.runs = [{ ...forge.runs[0], run_attempt: 2 }];
  forge.attempts[`${RUN}/2`] = { id: RUN, run_attempt: 2, run_started_at: "2026-12-04T10:30:00Z" };
  forge.jobs = forge.jobs.map((job) => ({ ...job, run_attempt: 2 }));
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 4: artifact gates-darwin-arm64 was uploaded at 2026-12-04T10:20:00Z, before run ${RUN}'s attempt 2 started at 2026-12-04T10:30:00Z\n`,
  );
});

test("a required job from an earlier attempt than the run's latest fails", async () => {
  const forge = passingForge();
  forge.runs = [{ ...forge.runs[0], run_attempt: 2 }];
  forge.attempts[`${RUN}/2`] = { id: RUN, run_attempt: 2, run_started_at: "2026-12-04T10:00:00Z" };
  forge.jobs = forge.jobs.map((job) => (job.name === JOBS[0] ? job : { ...job, run_attempt: 2 }));
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 4: required job ${JOBS[0]} ran in attempt 1, but run ${RUN} is at attempt 2\n`,
  );
});

test("a run whose artifacts hold no CI receipt fails: nothing binds its tested merge", async () => {
  const forge = passingForge();
  forge.receipts = {};
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: ${WORKFLOW} run ${RUN} uploaded no CI receipt\n`);
});

test("a CI receipt that names another head fails: it is another integration's evidence", async () => {
  const forge = passingForge();
  const other = "9".repeat(40);
  forge.receipts = { "gates-darwin-arm64": { ...ciReceipt(), headSha: other } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: a CI receipt of run ${RUN} names head ${other}, not ${H}\n`);
});

test("a CI receipt that names another branch fails: the PR kind is the head branch's", async () => {
  const forge = passingForge();
  forge.receipts = { "gates-darwin-arm64": { ...ciReceipt(), branch: "spec/superman-v0" } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 5: a CI receipt of run ${RUN} names branch spec/superman-v0, not ${BRANCH}\n`,
  );
});

test("a local receipt never stands in for the CI artifact", async () => {
  const forge = passingForge();
  forge.receipts = { "gates-darwin-arm64": { ...ciReceipt(), stage: "pre-pr" } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: a receipt of run ${RUN} comes from stage pre-pr, not ci\n`);
});

test("a CI receipt with a gate in its scope but no outcome for it fails", async () => {
  const forge = passingForge();
  forge.receipts = { "gates-darwin-arm64": { ...ciReceipt(), scope: ["G1", "G2"] } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: a CI receipt of run ${RUN} has no outcome for G2\n`);
});

test("a failing job that is not required does not block", async () => {
  const forge = passingForge();
  forge.jobs = [
    ...forge.jobs,
    {
      id: 9100,
      name: "drift (reference tsc)",
      status: "completed",
      conclusion: "failure",
      run_attempt: 1,
      head_sha: H,
    },
  ];
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("a head branch that names no PR kind fails", async () => {
  const forge = passingForge();
  const branch = "feature/merge-ready";
  forge.pull = { ...forge.pull, head: { ref: branch, sha: H, repo: { full_name: REPO } } };
  forge.runs = [{ ...forge.runs[0], head_branch: branch }];
  forge.receipts = { "gates-darwin-arm64": { ...ciReceipt(), branch } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 5: branch ${branch} names no PR kind (spec/{slug}, ticket/{slug}-{nn}, chore/skills-* or chore/wiki-*)\n`,
  );
});

test("a PR into another base branch fails", async () => {
  const forge = passingForge();
  forge.pull = { ...forge.pull, base: { ref: "release", sha: B, repo: { full_name: REPO } } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("merge-ready: condition 6: the PR targets release, not main\n");
});

test.each([
  [false, "dirty", "merge-ready: condition 6: GitHub reports the PR not mergeable (dirty)\n"],
  [
    null,
    "unknown",
    "merge-ready: condition 6: GitHub has not computed whether the PR is mergeable yet; rerun merge-ready\n",
  ],
])("a PR whose mergeable is %s fails", async (mergeable, state, message) => {
  const forge = passingForge();
  forge.pull = { ...forge.pull, mergeable, mergeable_state: state };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(message);
});

const CHECKED =
  "merge-ready: checked §9.2 conditions 1–4 and 6 and condition 5's PR-kind check; audit checks condition 7 after the merge\n";
const LEFT =
  "merge-ready: ticket 38 adds the rest, so check these by hand: condition 5's path policy recomputed from the forge, the execution identities with complete quality accounting, the runtime identities and the mutation-audit consequences\n";

test("the output lists merge-ready's scope and names ticket 38 for the rest, beside the command", async () => {
  const result = await mergeReady(passingForge());
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(CHECKED);
  expect(result.stdout).toContain(LEFT);
  expect(result.stdout.indexOf(LEFT)).toBeLessThan(result.stdout.indexOf("gh pr merge"));
});

test("a refused PR's output lists the same scope", async () => {
  const forge = passingForge();
  forge.runs = [];
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stdout).toBe(CHECKED + LEFT);
});

test("on a base whose checks must be up to date, the output says GitHub refuses a merge once main moves", async () => {
  const result = await mergeReady(passingForge());
  expect(result.stdout).toContain(
    "merge-ready: the command pins the head only; main requires up-to-date checks, so GitHub refuses the merge once main moves\n",
  );
});

test("on a base without up-to-date protection, the output says its freshness is best effort", async () => {
  const forge = passingForge();
  forge.rules = [];
  const result = await mergeReady(forge);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(
    "merge-ready: the command pins the head only; main does not require up-to-date checks, so its freshness holds only as of this check, and audit reviews the merge afterwards\n",
  );
});

test("a passing PR writes a merge-ready receipt with its approval, its evidence and its scope", async () => {
  const result = await mergeReady(passingForge());
  expect(result.code).toBe(0);
  const receipt = JSON.parse(readFileSync(result.receipt ?? "", "utf8"));
  expect(result.receipt).toContain(`merge-ready-${H}-${NOW}.json`);
  expect(receipt).toMatchObject({
    kind: "merge-ready",
    repo: REPO,
    branch: BRANCH,
    prKind: "ticket",
    headSha: H,
    baseSha: B,
    testedMergeSha: M,
    verdict: "pass",
    startedAt: new Date(NOW).toISOString(),
    mergeReady: {
      pr: PR,
      author: AGENT,
      approver: APPROVER,
      reviewId: 7,
      reviewCommitId: H,
      currentBaseSha: B,
      baseFreshness: "strict",
      checks: JOBS.map((job, index) => ({
        workflow: WORKFLOW,
        job,
        app: "github-actions",
        runId: RUN,
        runAttempt: 1,
        checkRunId: 9000 + index,
      })),
      notChecked: {
        until: "ticket 38",
        checks: [
          "condition 5's path policy recomputed from the forge",
          "the execution identities with complete quality accounting",
          "the runtime identities",
          "the mutation-audit consequences",
        ],
      },
    },
  });
  expect(receipt.results).toEqual(
    ["condition 1", "condition 3", "condition 4", "condition 5 (PR kind)", "condition 6"].map((gate) => ({
      gate: `§9.2 ${gate}`,
      status: "pass",
    })),
  );
});

test("a refused PR's receipt fails the condition its reason names and keeps the others passing", async () => {
  const forge = passingForge();
  const moved = "d".repeat(40);
  forge.baseHead = moved;
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  const receipt = JSON.parse(readFileSync(result.receipt ?? "", "utf8"));
  expect(receipt.verdict).toBe("fail");
  expect(receipt.results).toContainEqual({
    gate: "§9.2 condition 6",
    status: "fail",
    reason: `condition 6: CI tested base ${B}, but main is at ${moved}`,
  });
  expect(receipt.results).toContainEqual({ gate: "§9.2 condition 3", status: "pass" });
});

test("superman merge-ready <pr> runs merge-ready through the CLI", async () => {
  const root = mkdtempSync(join(tmpdir(), "superman-merge-ready-"));
  directories.push(root);
  writeFileSync(join(root, "superman.config.json"), valid);
  const result = await cliRun(["merge-ready", String(PR)], {
    cwd: root,
    host: fakeHost(passingForge()),
    env: { PATH: "/bin" },
    now: () => NOW,
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(`gh pr merge ${PR} --repo ${REPO} --squash --match-head-commit ${H}\n`);
});

test.each([[["merge-ready"]], [["merge-ready", "42", "43"]], [["merge-ready", "#42"]]])(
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

test("a run of another workflow than the required one does not count", async () => {
  const forge = passingForge();
  forge.runs = [{ ...forge.runs[0], path: ".github/workflows/other.yml" }];
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: no ${WORKFLOW} run tested the head ${H} on ${BRANCH}\n`);
});
