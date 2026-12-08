import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test, vi } from "vitest";
import { run as cliRun } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import { carriedReceipts, type ForgeContext } from "../src/forge.ts";

const directories: string[] = [];
afterAll(() => {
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
  jobs: Json[];
  checkRuns: Record<string, Json>;
  artifacts: Json[];
  receipts: Record<string, Json | string>;
  commits: Record<string, unknown>;
  /** Raw JSON bodies returned for diff-bearing `commits/<sha>` (for >1 MiB patch payload tests). */
  restCommits?: Record<string, unknown>;
  rules: Json[];
  /** Per-run jobs, artifacts and receipts; RUN's are the fields above. */
  jobsByRun?: Record<string, Json[]>;
  artifactsByRun?: Record<string, Json[]>;
  receiptsByRun?: Record<string, Record<string, Json>>;
  /** Other files an artifact carries beside its receipt. */
  files?: Record<string, Record<string, string>>;
  /** `gh api` resources (paths without the query) that exit 1, or answer text that is not JSON. */
  failing?: string[];
  garbled?: string[];
  /** Resources GitHub hides or lacks: exit 1 with an HTTP 404, or refuses: an HTTP 403, on stderr. */
  hidden?: string[];
  refused?: string[];
  rateLimited?: string[];
  warned?: Record<string, string>;
  gh?: "missing";
  download?: "fails";
  downloadSetup?: (directory: string, args: string[]) => void;
  git?: "fails" | "missing";
  /** Simulate a hung command so exec timeout handling is exercised through fake timers. */
  hanging?: {
    target: "api" | "download" | "git" | "rules";
    stderr?: string;
    onSpawn: (kill: () => void) => void;
  };
  /** The host itself fails to spawn, the way a permission error would. */
  spawn?: "throws";
};

/** What the fake host saw: every call with its environment, and every download directory. */
type Seen = { calls: { program: string; args: string[]; env: Record<string, string> }[]; downloads: string[] };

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

function bothReceipts(receipt: Json | string = ciReceipt()): Record<string, Json | string> {
  return { "gates-darwin-arm64": receipt, "gates-linux-x64": receipt };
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
    jobs: JOBS.map((name, index) => ({
      id: jobIds[index],
      name,
      status: "completed",
      conclusion: "success",
      run_attempt: 1,
      head_sha: H,
      started_at: "2026-12-04T10:01:00Z",
      completed_at: "2026-12-04T10:25:00Z",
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
      {
        id: 6,
        name: "gates-linux-x64",
        expired: false,
        created_at: "2026-12-04T10:21:00Z",
        workflow_run: { id: RUN, head_sha: H, head_branch: BRANCH },
      },
    ],
    receipts: bothReceipts(),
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
  let match = /^actions\/runs\/(\d+)\/jobs$/u.exec(rest);
  if (match) return { jobs: forge.jobsByRun?.[match[1] as string] ?? forge.jobs };
  match = /^actions\/runs\/(\d+)\/artifacts$/u.exec(rest);
  if (match) return { artifacts: forge.artifactsByRun?.[match[1] as string] ?? forge.artifacts };
  match = /^check-runs\/(\d+)$/u.exec(rest);
  if (match) return forge.checkRuns[match[1] as string];
  match = /^git\/commits\/([0-9a-f]{40}|[0-9a-f]{64})$/u.exec(rest);
  if (match && (match[1] as string) in forge.commits) return forge.commits[match[1] as string];
  match = /^commits\/([0-9a-f]{40}|[0-9a-f]{64})$/u.exec(rest);
  if (match && forge.restCommits && (match[1] as string) in forge.restCommits) {
    return forge.restCommits[match[1] as string];
  }
  return undefined;
}

const notFound = (program: string) => Object.assign(new Error(`missing ${program}`), { name: "NotFound" });

// `gh api` answers from the forge state, wrapping pages for `--slurp`; an
// unknown resource exits 1 like a 404. `gh run download` writes each
// artifact's receipt, and any other files it carries, into its own directory
// under `--dir`.
function answer(
  forge: Forge,
  seen: Seen,
  program: string,
  args: string[],
): { stdout: string; code: number; stderr?: string } {
  if (forge.spawn === "throws") throw new Error("spawn EACCES");
  if (program === "git" && args.join(" ") === "rev-parse --git-path superman/receipts") {
    if (forge.git === "missing") throw notFound(program);
    return forge.git === "fails" ? { stdout: "", code: 128 } : { stdout: ".git/superman/receipts\n", code: 0 };
  }
  if (program !== "gh") throw new Error(`unexpected ${program} ${args.join(" ")}`);
  if (forge.gh === "missing") throw notFound(program);
  if (args[0] === "run" && args[1] === "download") {
    if (forge.download === "fails") return { stdout: "", code: 1 };
    const directory = args[args.indexOf("--dir") + 1] as string;
    seen.downloads.push(directory);
    if (forge.downloadSetup) {
      forge.downloadSetup(directory, args);
      return { stdout: "", code: 0 };
    }
    const requested: string[] = [];
    for (let index = 0; index < args.length; index++) {
      if (args[index] === "--name" && args[index + 1] !== undefined) requested.push(args[index + 1] as string);
    }
    for (const [name, body] of Object.entries(forge.receiptsByRun?.[args[2] as string] ?? forge.receipts)) {
      if (requested.length > 0 && !requested.includes(name)) continue;
      mkdirSync(join(directory, name), { recursive: true });
      writeFileSync(join(directory, name, "bootstrap.json"), typeof body === "string" ? body : JSON.stringify(body));
      for (const [file, text] of Object.entries(forge.files?.[name] ?? {}))
        writeFileSync(join(directory, name, file), text);
    }
    return { stdout: "", code: 0 };
  }
  if (args[0] !== "api") throw new Error(`unexpected gh ${args.join(" ")}`);
  const path = args.find((argument) => argument.startsWith("repos/")) ?? "";
  const resource = path.split("?")[0] as string;
  if (forge.failing?.includes(resource)) return { stdout: "", code: 1 };
  if (forge.hidden?.includes(resource)) return { stdout: "", code: 1, stderr: "gh: Not Found (HTTP 404)\n" };
  if (forge.refused?.includes(resource)) return { stdout: "", code: 1, stderr: "gh: Forbidden (HTTP 403)\n" };
  if (forge.rateLimited?.includes(resource)) {
    return { stdout: "", code: 1, stderr: "gh: API rate limit exceeded (HTTP 403)\n" };
  }
  if (forge.garbled?.includes(resource)) return { stdout: "<html>rate limited</html>", code: 0 };
  const body = route(forge, path);
  if (body === undefined) return { stdout: "", code: 1 };
  const warning = forge.warned?.[resource];
  return {
    stdout: JSON.stringify(args.includes("--slurp") ? [body] : body),
    code: 0,
    ...(warning === undefined ? {} : { stderr: warning }),
  };
}

function shouldHang(forge: Forge, program: string, args: string[]): boolean {
  const target = forge.hanging?.target;
  if (!target) return false;
  if (target === "git") return program === "git";
  if (target === "download") return program === "gh" && args[0] === "run" && args[1] === "download";
  if (target === "rules") return program === "gh" && args.some((arg) => arg.includes("/rules/branches/"));
  return program === "gh" && args[0] === "api";
}

function fakeHost(forge: Forge, seen: Seen = { calls: [], downloads: [] }): ExecHost {
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly result?: { stdout: string; code: number; stderr?: string };
    private readonly hangs: boolean;
    constructor(program: string, options: { args: string[]; env?: Record<string, string> }) {
      seen.calls.push({ program, args: options.args, env: options.env ?? {} });
      this.hangs = shouldHang(forge, program, options.args);
      if (!this.hangs) this.result = answer(forge, seen, program, options.args);
    }
    spawn() {
      if (this.hangs) {
        let resolveStatus!: (value: { code: number; signal: string | null }) => void;
        let closeOut!: () => void;
        let closeErr!: () => void;
        let finished = false;
        const hangStderr = forge.hanging?.stderr ?? "";
        const stdout = new ReadableStream<Uint8Array>({
          start(controller) {
            closeOut = () => controller.close();
          },
        });
        const stderr = new ReadableStream<Uint8Array>({
          start(controller) {
            if (hangStderr) controller.enqueue(new TextEncoder().encode(hangStderr));
            closeErr = () => controller.close();
          },
        });
        const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
          resolveStatus = resolve;
        });
        const kill = (signal = "SIGTERM") => {
          if (finished) return;
          finished = true;
          closeOut();
          closeErr();
          resolveStatus({ code: 0, signal });
        };
        forge.hanging?.onSpawn(() => kill("SIGKILL"));
        return { pid: 1, stdout, stderr, status, kill };
      }
      const resolved = this.result as { stdout: string; code: number; stderr?: string };
      return {
        pid: 1,
        stdout: stream(resolved.stdout),
        stderr: stream(resolved.stderr ?? ""),
        status: Promise.resolve({ code: resolved.code, signal: null }),
        kill() {},
      };
    }
  }
  return { Command: FakeCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" };
}

type Config = {
  identity: { approvers: string[]; agent?: Json };
  forge: { requiredChecks: Json[] };
  branches?: Record<string, string>;
};
type Extra = { now?: () => number; env?: Record<string, string>; seen?: Seen };

function configured(configure: (config: Config) => void = () => {}): string {
  const root = mkdtempSync(join(tmpdir(), "superman-merge-ready-"));
  directories.push(root);
  const config = JSON.parse(valid) as Config;
  configure(config);
  writeFileSync(join(root, "superman.config.json"), JSON.stringify(config));
  return root;
}

async function mergeReady(forge: Forge, configure: (config: Config) => void = () => {}, extra: Extra = {}) {
  return cliRun(["merge-ready", String(PR)], {
    cwd: configured(configure),
    host: fakeHost(forge, extra.seen),
    env: extra.env ?? { PATH: "/bin" },
    now: extra.now ?? (() => NOW),
  });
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

test("an upload no required job was running for is another attempt's, so the jobs have no receipt", async () => {
  const forge = passingForge();
  forge.artifacts = [{ ...forge.artifacts[0], created_at: "2026-12-04T09:59:59Z" }];
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 4: required job ${JOBS[0]} uploaded no CI receipt while it ran\n` +
      `merge-ready: condition 4: required job ${JOBS[1]} uploaded no CI receipt while it ran\n`,
  );
});

test("a run whose artifacts hold no CI receipt fails: nothing binds its tested merge", async () => {
  const forge = passingForge();
  forge.receipts = {};
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 4: required job ${JOBS[0]} uploaded no CI receipt while it ran\n` +
      `merge-ready: condition 4: required job ${JOBS[1]} uploaded no CI receipt while it ran\n`,
  );
});

test("a CI receipt that names another head fails: it is another integration's evidence", async () => {
  const forge = passingForge();
  const other = "9".repeat(40);
  forge.receipts = bothReceipts({ ...ciReceipt(), headSha: other });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: a CI receipt of run ${RUN} names head ${other}, not ${H}\n`);
});

test("a CI receipt that names another branch fails: the PR kind is the head branch's", async () => {
  const forge = passingForge();
  forge.receipts = bothReceipts({ ...ciReceipt(), branch: "spec/superman-v0" });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 5: a CI receipt of run ${RUN} names branch spec/superman-v0, not ${BRANCH}\n`,
  );
});

test("a local receipt never stands in for the CI artifact", async () => {
  const forge = passingForge();
  forge.receipts = bothReceipts({ ...ciReceipt(), stage: "pre-pr" });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: a receipt of run ${RUN} comes from stage pre-pr, not ci\n`);
});

test("a CI receipt with a gate in its scope but no outcome for it fails", async () => {
  const forge = passingForge();
  forge.receipts = bothReceipts({ ...ciReceipt(), scope: ["G1", "G2"] });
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
  forge.receipts = bothReceipts({ ...ciReceipt(), branch });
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
        "usage: superman --version | doctor | pr open <ticket> [--draft] [--body-file <path>] | init [--force] | gate pre-commit | gate pre-pr|ci|nightly [--base <ref>] [--gate <gate>] [--receipt <path>] [--mutation-lane <fast|slow>] [--affected] [--broad-audit] [--release-revision <sha>] | affected [--base <ref>] [--staged] [--json] | next | claim <ticket> [--release|--reclaim] | skills sync [--harness claude|codex|opencode] [--copy] | skills lock --pocock <sha> | skills verify [--ci] | merge-ready <pr> | audit [--since <date>]\n",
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

// Failures of the forge, the host or the clone are tool errors (exit 2), never a verdict.

test("without a config merge-ready fails as misconfigured", async () => {
  const root = mkdtempSync(join(tmpdir(), "superman-merge-ready-"));
  directories.push(root);
  const result = await cliRun(["merge-ready", String(PR)], { cwd: root, host: fakeHost(passingForge()) });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("superman.config.json");
});

test("without an exec host merge-ready fails as a tool error", async () => {
  expect(await cliRun(["merge-ready", String(PR)], { cwd: configured() })).toEqual({
    code: 2,
    stdout: "",
    stderr: "merge-ready: no exec host\n",
  });
});

test.each([
  [{ gh: "missing" as const }, "merge-ready: cannot read the PR\n"],
  [{ failing: [`repos/${REPO}/pulls/${PR}`] }, "merge-ready: cannot read the PR\n"],
  [{ garbled: [`repos/${REPO}/pulls/${PR}`] }, "merge-ready: cannot parse the PR\n"],
  [{ download: "fails" as const }, `merge-ready: cannot download run ${RUN}'s artifacts\n`],
  [{ git: "fails" as const }, "merge-ready: cannot resolve the receipt location\n"],
  [{ git: "missing" as const }, "merge-ready: cannot resolve the receipt location\n"],
])("a failing forge, clone or tool (%j) is a tool error", async (failure, message) => {
  const result = await mergeReady({ ...passingForge(), ...failure });
  expect(result).toEqual({ code: 2, stdout: "", stderr: message });
});

test("a host that cannot spawn is a tool failure", async () => {
  const forge: Forge = { ...passingForge(), spawn: "throws" };
  const result = await cliRun(["merge-ready", String(PR)], { cwd: configured(), host: fakeHost(forge) });
  expect(result).toEqual({ code: 2, stdout: "", stderr: "merge-ready: tool failure\n" });
});

test("gh runs with the caller's environment, such as the approver's GH_CONFIG_DIR", async () => {
  const seen: Seen = { calls: [], downloads: [] };
  const env = { PATH: "/bin", GH_CONFIG_DIR: "/approver/gh" };
  expect((await mergeReady(passingForge(), () => {}, { env, seen })).code).toBe(0);
  const gh = seen.calls.filter((call) => call.program === "gh");
  expect(gh.length).toBeGreaterThan(0);
  for (const call of gh) expect(call.env).toEqual(env);
});

test("the artifact download directory is removed afterwards", async () => {
  const seen: Seen = { calls: [], downloads: [] };
  expect((await mergeReady(passingForge(), () => {}, { seen })).code).toBe(0);
  expect(seen.downloads).toHaveLength(1);
  expect(existsSync(seen.downloads[0] as string)).toBe(false);
});

test("an artifact's other files, JSON or not, are not receipts", async () => {
  const forge = passingForge();
  forge.files = {
    "gates-darwin-arm64": { "lcov.info": "TN:\nend_of_record\n", "summary.json": '{"schema":"other/1"}' },
  };
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

// The run, review and receipt that decide: chosen as GitHub records them, not by list order.

test("the head's latest run decides, whatever order GitHub lists the runs in", async () => {
  const forge = passingForge();
  const run = forge.runs[0] as Json;
  forge.runs = [{ ...run, id: 4100, run_number: 6 }, run, { ...run, id: 4000, run_number: 5 }];
  const failed = forge.jobs.map((job) => ({ ...job, conclusion: "failure" }));
  forge.jobsByRun = { "4100": failed, "4000": failed };
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("another PR's run on the same head does not count, like PR #15's beside PR #16", async () => {
  const forge = passingForge();
  forge.runs = [...forge.runs, { ...forge.runs[0], id: 4300, run_number: 9, head_branch: "spec/another-pr" }];
  forge.jobsByRun = { "4300": [] };
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("each required workflow is judged by its own run and its own jobs", async () => {
  const forge = passingForge();
  const candidate = ".github/workflows/candidate.yml";
  forge.runs = [...forge.runs, { ...forge.runs[0], id: 5151, run_number: 3, path: candidate }];
  forge.jobsByRun = {
    "5151": [
      {
        id: 9500,
        name: "candidate (macos-15)",
        conclusion: "success",
        started_at: "2026-12-04T10:02:00Z",
        completed_at: "2026-12-04T10:06:00Z",
      },
    ],
  };
  forge.checkRuns["9500"] = { id: 9500, app: { slug: "github-actions" } };
  forge.artifactsByRun = { "5151": [{ id: 6, name: "candidate", created_at: "2026-12-04T10:05:00Z" }] };
  forge.receiptsByRun = { "5151": { candidate: ciReceipt() } };
  const result = await mergeReady(forge, (config) => {
    config.forge.requiredChecks.push({ workflow: candidate, job: "candidate (macos-15)", app: "github-actions" });
  });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("the latest review decides by time, whatever order GitHub lists the reviews in", async () => {
  const forge = passingForge();
  forge.reviews = [
    ...forge.reviews,
    {
      id: 6,
      user: { login: APPROVER },
      state: "CHANGES_REQUESTED",
      commit_id: H,
      submitted_at: "2026-12-04T10:00:00Z",
    },
  ];
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("a review by a deleted account is no approver's review", async () => {
  const forge = passingForge();
  forge.reviews = [
    { id: 5, user: null, state: "CHANGES_REQUESTED", commit_id: H, submitted_at: "2026-12-04T11:30:00Z" },
    ...forge.reviews,
  ];
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("a PR from a deleted fork names no head repository", async () => {
  const forge = passingForge();
  forge.pull = { ...forge.pull, head: { ref: BRANCH, sha: H, repo: null } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 1: the head repository is a deleted repository, not ${REPO}\n`);
});

function onBranch(branch: string): Forge {
  const forge = passingForge();
  forge.pull = { ...forge.pull, head: { ref: branch, sha: H, repo: { full_name: REPO } } };
  forge.runs = [{ ...forge.runs[0], head_branch: branch }];
  forge.receipts = bothReceipts({ ...ciReceipt(), branch });
  return forge;
}

test.each(["spec/superman-v0-slice-07", "chore/skills-pin", "chore/wiki-log"])(
  "a %s branch names a PR kind",
  async (branch) => {
    const result = await mergeReady(onBranch(branch));
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
  },
);

test.each(["chore/skills-pin/extra", "x/chore/skills-pin", "chore/skills-", "chore/tools-pin"])(
  "a %s branch names no PR kind",
  async (branch) => {
    const result = await mergeReady(onBranch(branch));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`merge-ready: condition 5: branch ${branch} names no PR kind`);
  },
);

test("without configured branch templates the spec's defaults apply", async () => {
  const result = await mergeReady(passingForge(), (config) => {
    delete config.branches;
  });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("configured branch templates replace the defaults", async () => {
  const custom = (config: Config) => {
    config.branches = { spec: "plan/{slug}", ticket: "work/{slug}/{nn}" };
  };
  expect((await mergeReady(onBranch("work/superman-v0/07"), custom)).code).toBe(0);
  const refused = await mergeReady(passingForge(), custom);
  expect(refused.stderr).toBe(
    `merge-ready: condition 5: branch ${BRANCH} names no PR kind (plan/{slug}, work/{slug}/{nn}, chore/skills-* or chore/wiki-*)\n`,
  );
});

test("a malformed entry in a receipt's results is no outcome, and the gate still has its own", async () => {
  const forge = passingForge();
  forge.receipts = bothReceipts({
    ...ciReceipt(),
    scope: ["G1", "G2"],
    results: [null, { gate: "G1", status: "pass" }, { gate: "G2", status: "n/a", reason: "no matching files" }],
  });
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test.each([
  [[{ sha: B }, { sha: H }, { sha: M }], `${B} and ${H} and ${M}`],
  [[{ sha: "e".repeat(40) }, { sha: H }], `${"e".repeat(40)} and ${H}`],
])("a tested merge with parents %j is not the merge of the tested base and this head", async (parents, named) => {
  const forge = passingForge();
  forge.commits[M] = { sha: M, parents };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: tested merge ${M} merges ${named}, not ${B} and ${H}\n`);
});

test.each(["2026-12-04T10:01:00Z", "2026-12-04T10:25:00Z"])(
  "an upload at %s, a required job's first or last second, is that job's",
  async (at) => {
    const forge = passingForge();
    forge.artifacts = forge.artifacts.map((artifact) => ({ ...artifact, created_at: at }));
    const result = await mergeReady(forge);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
  },
);

test.each([
  [[{ type: "required_status_checks", parameters: { strict_required_status_checks_policy: false } }]],
  [[{ type: "pull_request", parameters: { strict_required_status_checks_policy: true } }, { type: "deletion" }]],
])("rules %j do not require up-to-date checks", async (rules) => {
  const forge = passingForge();
  forge.rules = rules;
  const result = await mergeReady(forge);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("main does not require up-to-date checks");
});

// The receipt: where it lands and what it records.

test("the receipt lands in the clone's git-path superman/receipts and times the run", async () => {
  const forge = passingForge();
  const clock = [NOW, NOW + 250];
  const root = configured();
  const result = await cliRun(["merge-ready", String(PR)], {
    cwd: root,
    host: fakeHost(forge),
    env: { PATH: "/bin" },
    now: () => clock.shift() ?? NOW + 250,
  });
  expect(result.receipt).toBe(join(root, ".git/superman/receipts", `merge-ready-${H}-${NOW}.json`));
  expect(JSON.parse(readFileSync(result.receipt ?? "", "utf8")).durationMs).toBe(250);
});

test("a refusal for requested changes records no approving review", async () => {
  const forge = passingForge();
  forge.reviews = [{ ...forge.reviews[0], state: "CHANGES_REQUESTED" }];
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  const mergeReadyBlock = JSON.parse(readFileSync(result.receipt ?? "", "utf8")).mergeReady;
  expect(mergeReadyBlock).not.toHaveProperty("approver");
  expect(mergeReadyBlock).not.toHaveProperty("reviewId");
  expect(mergeReadyBlock).not.toHaveProperty("reviewCommitId");
});

test.each([`x${B}`, `${B}x`, "a"])(
  "a CI receipt's base %s that is no commit id stays out of the receipt",
  async (base) => {
    const forge = passingForge();
    forge.receipts = bothReceipts({ ...ciReceipt(), baseSha: base });
    const result = await mergeReady(forge);
    expect(result.code).toBe(1);
    const receipt = JSON.parse(readFileSync(result.receipt ?? "", "utf8"));
    expect(receipt).not.toHaveProperty("baseSha");
    expect(receipt.testedMergeSha).toBe(M);
  },
);

test("superman merge-ready takes any positive PR number and refuses trailing text", async () => {
  const root = configured();
  const host = fakeHost(passingForge());
  expect(await cliRun(["merge-ready", "123"], { cwd: root, host })).toEqual({
    code: 2,
    stdout: "",
    stderr: "merge-ready: cannot read the PR\n",
  });
  expect((await cliRun(["merge-ready", "42x"], { cwd: root, host })).stderr).toMatch(/^usage: superman /u);
});

// Re-runs, namesakes, kinds, rules and artifact files.

test("a re-run passes: carried-over jobs keep their uploads, a re-run job brings its own", async () => {
  const forge = passingForge();
  forge.runs = [{ ...forge.runs[0], run_attempt: 3 }];
  forge.jobs = forge.jobs.map((job) =>
    job.name === JOBS[1] ? { ...job, started_at: "2026-12-04T11:00:00Z", completed_at: "2026-12-04T11:20:00Z" } : job,
  );
  forge.artifacts = [
    { id: 8, name: "gates-linux-x64", created_at: "2026-12-04T11:15:00Z" },
    { id: 5, name: "gates-darwin-arm64", created_at: "2026-12-04T10:20:00Z" },
    { id: 4, name: "gates-linux-x64", created_at: "2026-12-04T10:21:00Z" },
  ];
  forge.receipts = { "gates-darwin-arm64": ciReceipt(), "gates-linux-x64": ciReceipt() };
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("a failing job cannot hide behind a namesake's success", async () => {
  const forge = passingForge();
  forge.jobs = [...forge.jobs, { ...forge.jobs[1], id: 9001 + 50, conclusion: "failure" }];
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: required job ${JOBS[1]} concluded failure, not success\n`);
});

test("a branch two templates both match names more than one PR kind", async () => {
  const result = await mergeReady(onBranch("work/demo-7"), (config) => {
    config.branches = { spec: "work/{slug}", ticket: "work/{slug}-{nn}" };
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    "merge-ready: condition 5: branch work/demo-7 names more than one PR kind (spec, ticket)\n",
  );
  expect(JSON.parse(readFileSync(result.receipt ?? "", "utf8"))).not.toHaveProperty("prKind");
});

test("rulesets GitHub hides or lacks (HTTP 404) mean best effort", async () => {
  const forge: Forge = { ...passingForge(), hidden: [`repos/${REPO}/rules/branches/main`] };
  const result = await mergeReady(forge);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("main does not require up-to-date checks");
});

test("an artifact's receipt that is not JSON is a tool error that names it", async () => {
  const forge = passingForge();
  forge.receipts = { ...forge.receipts, "gates-darwin-arm64": "{ truncated" };
  expect(await mergeReady(forge)).toEqual({
    code: 2,
    stdout: "",
    stderr: "merge-ready: cannot parse artifact file gates-darwin-arm64/bootstrap.json\n",
  });
});

test("an upload after its job finished is not that job's", async () => {
  const forge = passingForge();
  forge.artifacts = forge.artifacts.map((artifact) => ({ ...artifact, created_at: "2026-12-04T10:25:01Z" }));
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 4: required job ${JOBS[0]} uploaded no CI receipt while it ran\n` +
      `merge-ready: condition 4: required job ${JOBS[1]} uploaded no CI receipt while it ran\n`,
  );
});

test("a SHA-256 repository's tested base is recorded", async () => {
  const forge = passingForge();
  const base256 = "b".repeat(64);
  forge.receipts = bothReceipts({ ...ciReceipt(), baseSha: base256 });
  const result = await mergeReady(forge);
  expect(result.receipt).toBeTruthy();
  expect(JSON.parse(readFileSync(result.receipt ?? "", "utf8")).baseSha).toBe(base256);
});

test("a ruleset read GitHub refuses (HTTP 403) means best effort", async () => {
  const forge: Forge = { ...passingForge(), refused: [`repos/${REPO}/rules/branches/main`] };
  const result = await mergeReady(forge);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("main does not require up-to-date checks");
});

test("two overlapping required jobs cannot share one uploaded CI receipt", async () => {
  const forge = passingForge();
  forge.artifacts = [forge.artifacts[0]];
  forge.receipts = { "gates-darwin-arm64": ciReceipt() };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("uploaded no CI receipt while it ran");
});

test("a CI receipt with a failing gate outcome fails admission", async () => {
  const forge = passingForge();
  forge.receipts = bothReceipts({ ...ciReceipt(), results: [{ gate: "G1", status: "fail" }] });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("reports fail for G1");
});

test.each([
  ["empty scope", { scope: [] }],
  ["missing scope", { scope: undefined }],
])("a CI receipt with %s fails admission", async (_, patch) => {
  const forge = passingForge();
  const body = { ...ciReceipt(), ...patch };
  if (patch.scope === undefined) delete body.scope;
  forge.receipts = bothReceipts(body);
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("declares no gate scope");
});

test.each([
  ["n/a without reason", { gate: "G2", status: "n/a" }, "reports n/a for G2 without a reason"],
  [
    "unarmed with blank reason",
    { gate: "G2", status: "unarmed", reason: "   " },
    "reports unarmed for G2 without a reason",
  ],
  ["an unknown gate status", { gate: "G2", status: "skipped" }, "has no outcome for G2"],
])("a CI receipt with %s fails admission", async (_, entry, expected) => {
  const forge = passingForge();
  forge.receipts = bothReceipts({
    ...ciReceipt(),
    scope: ["G1", "G2"],
    results: [{ gate: "G1", status: "pass" }, entry],
  });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(expected);
});

test.each<[string, Record<string, unknown>, string]>([
  ["a non-pass verdict", { verdict: "fail" }, "reports verdict fail"],
  ["a deferred verdict with no deferred gate", { verdict: "deferred" }, "reports verdict deferred"],
  [
    "a partial-feedback verdict without scoped feedback",
    { verdict: "partial-feedback" },
    "reports verdict partial-feedback",
  ],
  [
    "an unknown verdict even with scoped feedback",
    { verdict: "unknown", feedback: "scoped" },
    "reports verdict unknown",
  ],
  ["a failed inputIntegrity object", { inputIntegrity: { status: "fail", reason: "dirty" } }, "inputIntegrity"],
  ["a failed inputIntegrity string", { inputIntegrity: "fail" }, "inputIntegrity"],
  ["a null inputIntegrity", { inputIntegrity: null }, "inputIntegrity"],
  ["an evaluatedSha that differs from testedMergeSha", { evaluatedSha: H }, "evaluated"],
  ["a missing evaluatedSha", { evaluatedSha: undefined }, "evaluated"],
  ["missing evaluatedSha and testedMergeSha", { evaluatedSha: undefined, testedMergeSha: undefined }, "evaluated"],
])("a CI receipt with %s fails admission", async (_, patch, expected) => {
  const forge = passingForge();
  const body: Record<string, unknown> = { ...ciReceipt(), ...patch };
  if (patch.evaluatedSha === undefined && "evaluatedSha" in patch) delete body.evaluatedSha;
  if (patch.testedMergeSha === undefined && "testedMergeSha" in patch) delete body.testedMergeSha;
  forge.receipts = bothReceipts(body);
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(expected);
});

test("a CI receipt with verdict deferred (with deferred gate) or partial-feedback (with scoped feedback) passes", async () => {
  const deferred = passingForge();
  deferred.receipts = bothReceipts({
    ...ciReceipt(),
    verdict: "deferred",
    scope: ["G1", "G6"],
    results: [
      { gate: "G1", status: "pass" },
      { gate: "G6", status: "deferred", reason: "slow lane: g6-slow carries the verdict" },
    ],
  });
  expect((await mergeReady(deferred)).code).toBe(0);

  const scoped = passingForge();
  scoped.receipts = bothReceipts({
    ...ciReceipt(),
    verdict: "partial-feedback",
    feedback: "scoped",
    scope: ["G6"],
    results: [{ gate: "G6", status: "pass" }],
  });
  expect((await mergeReady(scoped)).code).toBe(0);
});

test("a failing gate outcome cannot hide behind a passing outcome or sit outside scope", async () => {
  const masked = passingForge();
  masked.receipts = bothReceipts({
    ...ciReceipt(),
    scope: ["G1"],
    results: [
      { gate: "G1", status: "pass" },
      { gate: "G1", status: "fail" },
    ],
  });
  const maskedResult = await mergeReady(masked);
  expect(maskedResult.code).toBe(1);
  expect(maskedResult.stderr).toContain("reports fail for G1");

  const extraFail = passingForge();
  extraFail.receipts = bothReceipts({
    ...ciReceipt(),
    scope: ["G1"],
    results: [
      { gate: "G1", status: "pass" },
      { gate: "G5", status: "fail" },
    ],
  });
  const extraResult = await mergeReady(extraFail);
  expect(extraResult.code).toBe(1);
  expect(extraResult.stderr).toContain("reports fail for G5");

  const extraPass = passingForge();
  extraPass.receipts = bothReceipts({
    ...ciReceipt(),
    scope: ["G1"],
    results: [
      { gate: "G1", status: "pass" },
      { gate: "G5", status: "pass" },
    ],
  });
  expect((await mergeReady(extraPass)).code).toBe(0);
});

test.each<[string, unknown]>([
  ["missing", undefined],
  ["non-hex string", "not-a-sha"],
  ["non-string array matching hex regex", [M]],
])("a CI receipt with a %s testedMergeSha exits 1, not 2", async (_, badMerge) => {
  const forge = passingForge();
  const body: Record<string, unknown> = { ...ciReceipt(), testedMergeSha: badMerge };
  if (badMerge === undefined) delete body.testedMergeSha;
  forge.receipts = bothReceipts(body);
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("invalid tested merge");
});

test("multiple matrix receipts sharing testedMergeSha and baseSha fetch the merge commit only once", async () => {
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(passingForge(), undefined, { seen });
  expect(result.code).toBe(0);
  const commitCalls = seen.calls.filter((call) => call.args.some((arg) => arg.includes(`/commits/${M}`)));
  expect(commitCalls).toHaveLength(1);
});

test("a self-approval by the PR author fails condition 3", async () => {
  const forge = passingForge();
  forge.pull = { ...forge.pull, user: { login: APPROVER, type: "User" } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`condition 3: ${APPROVER} cannot approve their own PR`);
});

test("a draft PR fails condition 6", async () => {
  const forge = passingForge();
  forge.pull = { ...forge.pull, draft: true };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("merge-ready: condition 6: the PR is still a draft\n");
});

test("overlapping required jobs match distinct artifacts via augmenting paths", async () => {
  const forge = passingForge();
  // Job 0 runs 10:05-10:20 (overlaps both artifacts); Job 1 runs 10:00-10:10 (only artifact 0).
  forge.jobs = [
    { ...forge.jobs[0], started_at: "2026-12-04T10:05:00Z", completed_at: "2026-12-04T10:20:00Z" },
    { ...forge.jobs[1], started_at: "2026-12-04T10:00:00Z", completed_at: "2026-12-04T10:10:00Z" },
  ];
  forge.artifacts = [
    { ...forge.artifacts[0], created_at: "2026-12-04T10:08:00Z" },
    { ...forge.artifacts[1], created_at: "2026-12-04T10:15:00Z" },
  ];
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test.each([
  ["string pass", "pass"],
  ["object pass", { status: "pass" }],
])("a CI receipt with inputIntegrity %s and reasoned unarmed gate passes", async (_, inputIntegrity) => {
  const forge = passingForge();
  forge.receipts = bothReceipts({
    ...ciReceipt(),
    inputIntegrity,
    scope: ["G1", "G7"],
    results: [
      { gate: "G1", status: "pass" },
      { gate: "G7", status: "unarmed", reason: "tickets 08-10" },
    ],
  });
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

// HIGH-1: explicit timeouts and paginated maxBytes headroom.

test.each<[string, "api" | "download" | "git" | "rules", number, string, string | undefined]>([
  ["gh api", "api", 30_000, "merge-ready: cannot read the PR\n", undefined],
  ["gh run download", "download", 60_000, `merge-ready: cannot download run ${RUN}'s artifacts\n`, undefined],
  ["git rev-parse", "git", 30_000, "merge-ready: cannot resolve the receipt location\n", undefined],
  [
    "ghOrAbsent ruleset with 404 stderr",
    "rules",
    30_000,
    "merge-ready: cannot read the main branch's rules\n",
    "gh: Not Found (HTTP 404)\n",
  ],
])("a hanging %s times out and returns exit 2", async (_, target, timeoutMs, expectedStderr, stderr) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let releaseHang: (() => void) | undefined;
  let notifySpawned!: () => void;
  const spawned = new Promise<void>((resolve) => {
    notifySpawned = resolve;
  });
  try {
    const forge: Forge = {
      ...passingForge(),
      hanging: {
        target,
        stderr,
        onSpawn(kill) {
          releaseHang = kill;
          notifySpawned();
        },
      },
    };
    const pending = mergeReady(forge);
    const outcome = await Promise.race([
      spawned.then(() => "spawned" as const),
      pending.then((result) => ({ done: result })),
    ]);
    if (outcome !== "spawned") {
      expect.fail(`expected ${target} to spawn, got exit ${outcome.done.code}: ${outcome.done.stderr}`);
    }
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(timeoutMs);
    expect(await pending).toEqual({ code: 2, stdout: "", stderr: expectedStderr });
  } finally {
    releaseHang?.();
    vi.useRealTimers();
  }
});

test("paginated forge lists larger than 1 MiB do not overflow exec maxBytes", async () => {
  const forge = passingForge();
  const filler = "x".repeat(4000);
  const comments = Array.from({ length: 300 }, (_, index) => ({
    id: index + 100,
    user: { login: "reviewer" },
    state: "COMMENTED",
    commit_id: H,
    submitted_at: "2026-12-04T10:00:00Z",
    body: filler,
  }));
  forge.reviews = [...comments, ...forge.reviews];
  const result = await mergeReady(forge);
  expect(result.code).toBe(0);
});

// HIGH-2: conditional gh run download, --name scoping, and expired artifact filtering.

test.each(["cancelled", "skipped", null] as const)(
  "a run with zero succeeded required jobs (%s) and no artifacts skips download, exits 1, and writes a failing receipt",
  async (conclusion) => {
    const seen: Seen = { calls: [], downloads: [] };
    const forge = passingForge();
    forge.jobs = forge.jobs.map((job) => ({ ...job, conclusion }));
    forge.artifacts = [];
    forge.download = "fails";
    const result = await mergeReady(forge, undefined, { seen });
    expect(result.code).toBe(1);
    expect(seen.downloads).toHaveLength(0);
    expect(seen.calls.some((call) => call.args.some((arg) => arg.includes("/artifacts")))).toBe(false);
    expect(seen.calls.some((call) => call.args[0] === "run" && call.args[1] === "download")).toBe(false);
    expect(result.stderr).toContain(`concluded ${String(conclusion)}, not success`);
    expect(result.receipt).toBeTruthy();
    expect(JSON.parse(readFileSync(result.receipt ?? "", "utf8")).verdict).toBe("fail");
  },
);

test("an all-expired artifact list exits 1 with unmatched jobs without calling gh run download", async () => {
  const seen: Seen = { calls: [], downloads: [] };
  const forge = passingForge();
  forge.artifacts = forge.artifacts.map((artifact) => ({ ...artifact, expired: true }));
  forge.download = "fails";
  const result = await mergeReady(forge, undefined, { seen });
  expect(result.code).toBe(1);
  expect(seen.calls.some((call) => call.args[0] === "run" && call.args[1] === "download")).toBe(false);
  expect(result.stderr).toBe(
    `merge-ready: condition 4: required job ${JOBS[0]} uploaded no CI receipt while it ran\n` +
      `merge-ready: condition 4: required job ${JOBS[1]} uploaded no CI receipt while it ran\n`,
  );
  expect(JSON.parse(readFileSync(result.receipt ?? "", "utf8")).verdict).toBe("fail");
});

test("an expired artifact sharing a name with a valid artifact is ignored regardless of list order", async () => {
  const forge = passingForge();
  forge.artifacts = [
    { id: 99, name: "gates-darwin-arm64", expired: true, created_at: "2026-12-04T09:00:00Z" },
    ...forge.artifacts,
    { id: 98, name: "gates-linux-x64", expired: true, created_at: "2026-12-04T09:00:00Z" },
  ];
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("gh run download requests only distinct candidate non-expired artifacts via --name", async () => {
  const seen: Seen = { calls: [], downloads: [] };
  const forge = passingForge();
  forge.artifacts = [
    ...forge.artifacts,
    { id: 7, name: "unrelated-old", expired: false, created_at: "2026-12-04T09:00:00Z" },
    { id: 8, name: "expired-in-window", expired: true, created_at: "2026-12-04T10:20:00Z" },
  ];
  const result = await mergeReady(forge, undefined, { seen });
  expect(result.code).toBe(0);
  const downloadCall = seen.calls.find((call) => call.args[0] === "run" && call.args[1] === "download");
  expect(downloadCall?.args).toContain("--name");
  const names: string[] = [];
  for (let index = 0; index < (downloadCall?.args.length ?? 0); index++) {
    if (downloadCall?.args[index] === "--name") names.push(downloadCall.args[index + 1] as string);
  }
  expect(names.sort()).toEqual(["gates-darwin-arm64", "gates-linux-x64"]);
});

test("a single-artifact gh download extracted flat into --dir is attributed to that artifact and ignores internal subdirs", async () => {
  const forge = passingForge();
  forge.jobs = [forge.jobs[0] as Json];
  forge.artifacts = [{ ...forge.artifacts[0], name: "bootstrap-linux-x64" }];
  forge.downloadSetup = (directory) => {
    writeFileSync(join(directory, "bootstrap.json"), JSON.stringify(ciReceipt()));
    writeFileSync(join(directory, "summary.json"), '{"schema":"other/1"}');
    writeFileSync(join(directory, "lcov.info"), "TN:\nend_of_record\n");
    // Internal subdirectories from real bootstrap artifacts must not be descended into.
    mkdirSync(join(directory, "coverage-incremental-123"), { recursive: true });
    const coveragePath = join(directory, "coverage-incremental-123", "coverage-final.json");
    writeFileSync(coveragePath, "");
    truncateSync(coveragePath, 32 * 1024 * 1024 + 1);
    mkdirSync(join(directory, "coverage-deno-456"), { recursive: true });
    writeFileSync(
      join(directory, "coverage-deno-456", "failing.json"),
      JSON.stringify({ ...ciReceipt(), verdict: "fail" }),
    );
  };
  const result = await mergeReady(forge, (config) => {
    config.forge.requiredChecks = [config.forge.requiredChecks[0] as Json];
  });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("carriedReceipts returns empty immediately without spawning when names is empty", async () => {
  const seen: Seen = { calls: [], downloads: [] };
  const context: ForgeContext = { cwd: "/fake", host: fakeHost(passingForge(), seen), env: {}, repo: REPO };
  expect(await carriedReceipts(context, RUN, [])).toEqual([]);
  expect(seen.calls).toHaveLength(0);
});

// HIGH-3: safe artifact reading (non-object JSON, symlinks, non-regular files, size cap, stray files).

test.each(["null", "[1, 2, 3]", "42", '"hello"'])(
  "an artifact JSON file holding %s does not throw TypeError",
  async (payload) => {
    const extra = passingForge();
    extra.files = { "gates-darwin-arm64": { "extra.json": payload } };
    expect((await mergeReady(extra)).code).toBe(0);

    const only = passingForge();
    only.receipts = { ...only.receipts, "gates-darwin-arm64": payload };
    const result = await mergeReady(only);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("uploaded no CI receipt while it ran");
  },
);

test("a symlinked artifact directory fails closed as a tool error", async () => {
  const outside = mkdtempSync(join(tmpdir(), "superman-outside-"));
  directories.push(outside);
  writeFileSync(join(outside, "bootstrap.json"), JSON.stringify(ciReceipt()));
  const forge = passingForge();
  forge.downloadSetup = (directory) => {
    symlinkSync(outside, join(directory, "gates-darwin-arm64"));
  };
  const result = await mergeReady(forge);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("symlink");
});

test("a symlinked .json file inside an artifact fails closed as a tool error", async () => {
  const outside = mkdtempSync(join(tmpdir(), "superman-outside-"));
  directories.push(outside);
  const target = join(outside, "secret.json");
  writeFileSync(target, JSON.stringify(ciReceipt()));
  const forge = passingForge();
  forge.downloadSetup = (directory) => {
    mkdirSync(join(directory, "gates-darwin-arm64"), { recursive: true });
    symlinkSync(target, join(directory, "gates-darwin-arm64", "bootstrap.json"));
  };
  const result = await mergeReady(forge);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("not a regular file");
});

test("a subdirectory named foo.json inside an artifact fails closed as a tool error", async () => {
  const forge = passingForge();
  forge.downloadSetup = (directory) => {
    mkdirSync(join(directory, "gates-darwin-arm64", "foo.json"), { recursive: true });
  };
  const result = await mergeReady(forge);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("not a regular file");
});

test("an oversized .json artifact file exceeding 32 MiB fails closed while an exact 32 MiB receipt passes", async () => {
  const oversized = passingForge();
  oversized.downloadSetup = (directory) => {
    mkdirSync(join(directory, "gates-darwin-arm64"), { recursive: true });
    const hugePath = join(directory, "gates-darwin-arm64", "huge.json");
    writeFileSync(hugePath, "");
    truncateSync(hugePath, 32 * 1024 * 1024 + 1);
  };
  const failed = await mergeReady(oversized);
  expect(failed.code).toBe(2);
  expect(failed.stderr).toContain("exceeds 33554432 bytes");

  const receiptText = JSON.stringify(ciReceipt());
  const exactLimit = passingForge();
  const padded = receiptText + " ".repeat(32 * 1024 * 1024 - Buffer.byteLength(receiptText, "utf8"));
  exactLimit.receipts = { "gates-darwin-arm64": padded, "gates-linux-x64": ciReceipt() };
  const ok = await mergeReady(exactLimit);
  expect(ok.stderr).toBe("");
  expect(ok.code).toBe(0);
});

test("a stray non-directory file or top-level .json in a multi-artifact download directory is ignored", async () => {
  const forge = passingForge();
  forge.downloadSetup = (directory) => {
    writeFileSync(join(directory, "notes.txt"), "stray file");
    writeFileSync(join(directory, "stray.json"), "{ truncated");
    for (const name of ["gates-darwin-arm64", "gates-linux-x64"]) {
      mkdirSync(join(directory, name), { recursive: true });
      writeFileSync(join(directory, name, "bootstrap.json"), JSON.stringify(ciReceipt()));
    }
  };
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("a zero-exit ruleset response with HTTP 404 warning text on stderr is still parsed as strict", async () => {
  const forge: Forge = {
    ...passingForge(),
    warned: { [`repos/${REPO}/rules/branches/main`]: "warning: cached HTTP 404 fallback ignored\n" },
  };
  const result = await mergeReady(forge);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("main requires up-to-date checks");
});

// MEDIUM-5: strict CI receipt gate-outcome validation.

test.each<[string, Json, string]>([
  ["duplicate skipped alongside pass", { gate: "G1", status: "skipped" }, "reports skipped for G1"],
  ["duplicate unimplemented alongside pass", { gate: "G1", status: "unimplemented" }, "reports unimplemented for G1"],
  ["duplicate reasonless n/a alongside pass", { gate: "G1", status: "n/a" }, "reports n/a for G1 without a reason"],
])("a passing gate outcome cannot hide a %s", async (_, duplicate, expected) => {
  const forge = passingForge();
  forge.receipts = bothReceipts({
    ...ciReceipt(),
    scope: ["G1"],
    results: [{ gate: "G1", status: "pass" }, duplicate],
  });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(expected);
});

test.each<[string, Json, string]>([
  ["skipped", { gate: "G5", status: "skipped" }, "reports skipped for G5"],
  ["unimplemented", { gate: "G5", status: "unimplemented" }, "reports unimplemented for G5"],
  ["deferred", { gate: "G5", status: "deferred", reason: "slow" }, "reports deferred for G5"],
  ["unarmed", { gate: "G5", status: "unarmed", reason: "not armed" }, "reports unarmed for G5"],
  ["reasonless n/a", { gate: "G5", status: "n/a" }, "reports n/a for G5 without a reason"],
])("an out-of-scope gate with %s fails admission", async (_, entry, expected) => {
  const forge = passingForge();
  forge.receipts = bothReceipts({
    ...ciReceipt(),
    scope: ["G1"],
    results: [{ gate: "G1", status: "pass" }, entry],
  });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(expected);
});

test("an out-of-scope gate with reasoned n/a passes admission", async () => {
  const forge = passingForge();
  forge.receipts = bothReceipts({
    ...ciReceipt(),
    scope: ["G1"],
    results: [
      { gate: "G1", status: "pass" },
      { gate: "G5", status: "n/a", reason: "no matching files" },
    ],
  });
  expect((await mergeReady(forge)).code).toBe(0);
});

test.each<[string, unknown[]]>([
  ["null entry", ["G1", null]],
  ["empty string entry", ["G1", ""]],
])("a CI receipt with a non-string or empty scope (%s) fails admission", async (_, scope) => {
  const forge = passingForge();
  forge.receipts = bothReceipts({ ...ciReceipt(), scope });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("invalid gate in scope");
});

test.each<[string, Json, string]>([
  [
    "verdict pass with a deferred gate outcome",
    {
      verdict: "pass",
      scope: ["G1", "G6"],
      results: [
        { gate: "G1", status: "pass" },
        { gate: "G6", status: "deferred", reason: "slow lane" },
      ],
    },
    "reports verdict pass",
  ],
  [
    "verdict partial-feedback with a deferred gate outcome",
    {
      verdict: "partial-feedback",
      feedback: "scoped",
      scope: ["G6"],
      results: [{ gate: "G6", status: "deferred", reason: "slow lane" }],
    },
    "reports verdict partial-feedback",
  ],
  [
    "verdict deferred with a reasonless deferred gate outcome",
    {
      verdict: "deferred",
      scope: ["G1", "G6"],
      results: [
        { gate: "G1", status: "pass" },
        { gate: "G6", status: "deferred" },
      ],
    },
    "reports deferred for G6 without a reason",
  ],
])("a CI receipt with %s fails admission", async (_, patch, expected) => {
  const forge = passingForge();
  forge.receipts = bothReceipts({ ...ciReceipt(), ...patch });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(expected);
});

// LOW-9: defensive null-safety, PR state check, review tie-break, rate-limit 403, machine-user mode.

test("a closed PR fails condition 6 with its state rather than mergeable-not-computed", async () => {
  const forge = passingForge();
  forge.pull = { ...forge.pull, state: "closed", mergeable: null, mergeable_state: "unknown" };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 6: PR #${PR} is closed, not open\n`);
});

test("null PR author, null check-run app, and rules without parameters do not crash", async () => {
  const nullAuthor = passingForge();
  nullAuthor.pull = { ...nullAuthor.pull, user: null };
  const authorResult = await mergeReady(nullAuthor);
  expect(authorResult.code).toBe(1);
  expect(authorResult.stderr).toContain("an unknown account");
  expect(authorResult.receipt).toBeTruthy();

  const nullApp = passingForge();
  const id = String(nullApp.jobs[0]?.id);
  nullApp.checkRuns[id] = { ...nullApp.checkRuns[id], app: null };
  const appResult = await mergeReady(nullApp);
  expect(appResult.code).toBe(1);
  expect(appResult.stderr).toContain("an unknown app");

  const bareRule = passingForge();
  bareRule.rules = [{ type: "required_status_checks" }];
  const ruleResult = await mergeReady(bareRule);
  expect(ruleResult.code).toBe(0);
  expect(ruleResult.stdout).toContain("main does not require up-to-date checks");
});

test("reviews with equal submitted_at tie-break by monotonic review.id", async () => {
  const sameTime = "2026-12-04T11:00:00Z";
  const newerChangesRequested = passingForge();
  newerChangesRequested.reviews = [
    { id: 20, user: { login: APPROVER }, state: "CHANGES_REQUESTED", commit_id: H, submitted_at: sameTime },
    { id: 10, user: { login: APPROVER }, state: "APPROVED", commit_id: H, submitted_at: sameTime },
  ];
  expect((await mergeReady(newerChangesRequested)).code).toBe(1);

  const newerApproved = passingForge();
  newerApproved.reviews = [
    { id: 20, user: { login: APPROVER }, state: "APPROVED", commit_id: H, submitted_at: sameTime },
    { id: 10, user: { login: APPROVER }, state: "CHANGES_REQUESTED", commit_id: H, submitted_at: sameTime },
  ];
  expect((await mergeReady(newerApproved)).code).toBe(0);
});

test("a rate-limit HTTP 403 on branch rulesets fails closed as a tool error", async () => {
  const forge: Forge = { ...passingForge(), rateLimited: [`repos/${REPO}/rules/branches/main`] };
  expect(await mergeReady(forge)).toEqual({
    code: 2,
    stdout: "",
    stderr: "merge-ready: cannot read the main branch's rules\n",
  });
});

test("in machine-user mode a PR from the bot fork passes and a PR from upstream fails condition 1", async () => {
  const machineUser = (config: Config) => {
    config.identity.agent = { mode: "machine-user", login: "r3dlex-bot" };
  };
  const fromFork = passingForge();
  fromFork.pull = {
    ...fromFork.pull,
    user: { login: "r3dlex-bot", type: "User" },
    head: { ref: BRANCH, sha: H, repo: { full_name: "r3dlex-bot/superman" } },
  };
  const ok = await mergeReady(fromFork, machineUser);
  expect(ok.stderr).toBe("");
  expect(ok.code).toBe(0);

  const fromUpstream = passingForge();
  fromUpstream.pull = {
    ...fromUpstream.pull,
    user: { login: "r3dlex-bot", type: "User" },
    head: { ref: BRANCH, sha: H, repo: { full_name: REPO } },
  };
  const refused = await mergeReady(fromUpstream, machineUser);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toBe(`merge-ready: condition 1: the head repository is ${REPO}, not r3dlex-bot/superman\n`);
});

test("merge-ready queries git/commits rather than diff-bearing commits/ so >1 MiB tested merge diffs succeed", async () => {
  const seen: Seen = { calls: [], downloads: [] };
  const forge = passingForge();
  forge.restCommits = {
    [M]: { sha: M, parents: [{ sha: B }, { sha: H }], files: [{ patch: "x".repeat(1_100_000) }] },
  };
  const result = await mergeReady(forge, undefined, { seen });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  const apiTargets = seen.calls
    .filter((call) => call.program === "gh" && call.args[0] === "api")
    .map((call) => call.args.at(-1));
  expect(apiTargets).toContain(`repos/${REPO}/git/commits/${M}`);
  expect(apiTargets).not.toContain(`repos/${REPO}/commits/${M}`);
});

test("merge-ready fails closed as a tool error when git/commits cannot be read", async () => {
  const forge: Forge = { ...passingForge(), failing: [`repos/${REPO}/git/commits/${M}`] };
  expect(await mergeReady(forge)).toEqual({
    code: 2,
    stdout: "",
    stderr: "merge-ready: cannot read the tested merge\n",
  });
});

test.each<[string, unknown]>([
  ["null body", null],
  ["array body", []],
  ["missing parents", { sha: M }],
  ["empty string parents", { sha: M, parents: "" }],
  ["non-array string parents", { sha: M, parents: "not-array" }],
  ["null parent entry", { sha: M, parents: [null] }],
  ["missing parent sha", { sha: M, parents: [{}] }],
  ["invalid parent sha string", { sha: M, parents: [{ sha: "not-a-sha" }, { sha: H }] }],
  ["non-string array parent sha", { sha: M, parents: [{ sha: [B] }, { sha: H }] }],
])("merge-ready fails closed as a tool error when git/commits returns %s", async (_, payload) => {
  const forge = passingForge();
  forge.commits[M] = payload;
  expect(await mergeReady(forge)).toEqual({
    code: 2,
    stdout: "",
    stderr: "merge-ready: cannot parse the tested merge\n",
  });
});
