import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test, vi } from "vitest";
import { type AuditIncidentInput, runAudit } from "../src/audit.ts";
import { run as cliRun } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";

const directories: string[] = [];
afterAll(() => {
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
  /** Raw JSON text written into a run's artifact file (for corrupt JSON tests). */
  rawReceipts?: Record<string, string>;
  /** Explicit artifacts per run id; defaults to one non-expired artifact when receipts[runId] exists. */
  artifacts?: Record<string, Json[]>;
  activity: Json[];
  trees: Record<string, string>;
  /** Raw JSON bodies returned for `git/commits/<sha>` (overrides `trees`, for malformed payload tests). */
  gitCommits?: Record<string, unknown>;
  /** Raw JSON bodies returned for diff-bearing `commits/<sha>` (for >1 MiB patch payload tests). */
  restCommits?: Record<string, unknown>;
  /** `gh api` resources (paths without the query) that exit 1. */
  failing?: string[];
  /** `gh api` resources that answer a JSON object instead of an array. */
  nonArray?: string[];
  /** Custom HTTP Link header injected into `--include` responses, keyed by resource path. */
  linkHeader?: Record<string, string | ((url: URL) => string | undefined)>;
  /** Extra HTTP header line appended to `--include` responses, keyed by resource path. */
  extraHeader?: Record<string, string>;
  /** Raw stdout returned verbatim for `--include` responses, keyed by resource path. */
  rawInclude?: Record<string, string>;
  /** Optional prefix (e.g. HTTP/1.1 100 Continue) prepended to `--include` headers. */
  httpPrefix?: string;
  /** Line ending used for `--include` HTTP headers (defaults to CRLF). */
  httpEol?: "\r\n" | "\n";
  download?: "fails";
  /** Custom handler populating the `gh run download --dir` directory directly. */
  downloadSetup?: (directory: string) => void;
  /** Simulate a hung command so exec timeout handling is exercised through fake timers. */
  hanging?: {
    target: "api" | "download";
    onSpawn: (kill: () => void) => void;
  };
  /** The host itself fails to spawn, the way a permission error would. */
  spawn?: "throws" | "throws on download";
};

type Seen = { env: Record<string, string>[]; calls?: { program: string; args: string[] }[]; downloads?: number };

function merged(number: number, head: string, squash: string, mergedBy = APPROVER): Json {
  return {
    number,
    state: "closed",
    updated_at: "2026-12-03T10:00:00Z",
    merged_at: "2026-12-03T10:00:00Z",
    merged_by: { login: mergedBy },
    merge_commit_sha: squash,
    user: { login: AGENT },
    head: { sha: head, ref: `ticket/superman-v0-${number}` },
    base: { ref: "main" },
  };
}

function ciReceipt(overrides: Json = {}): Json {
  return {
    schema: "superman.receipt/1",
    stage: "ci",
    headSha: sha("1"),
    branch: "ticket/superman-v0-40",
    baseSha: sha("b"),
    testedMergeSha: sha("c"),
    ...overrides,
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
    receipts: { "700": ciReceipt() },
    activity: [
      { activity_type: "pr_merge", after: sha("a"), timestamp: "2026-12-03T10:00:00Z", actor: { login: APPROVER } },
    ],
    trees: { [sha("1")]: sha("7"), [sha("a")]: sha("7"), [sha("c")]: sha("7") },
  };
}

type Routed = { body: unknown; link?: string };

function paginatedPulls(forge: Forge, url: URL): Routed {
  const summaries = forge.pulls.map(({ merged_by: _omitted, ...summary }) => summary);
  const page = Number(url.searchParams.get("page") ?? "1");
  const perPage = Number(url.searchParams.get("per_page") ?? "100");
  const start = (page - 1) * perPage;
  const items = summaries.slice(start, start + perPage);
  const next =
    start + perPage < summaries.length
      ? `Link: <https://api.github.com/repos/${REPO}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=${perPage}&page=${page + 1}>; rel="next"`
      : undefined;
  return { body: items, link: next };
}

// Real GitHub `/activity` strictly uses cursor pagination (`after=cursorN`) and ignores `?page=`.
function paginatedActivity(forge: Forge, url: URL): Routed {
  const perPage = Number(url.searchParams.get("per_page") ?? "100");
  const after = url.searchParams.get("after");
  const cursorMatch = after ? /^cursor(\d+)$/u.exec(after) : null;
  const pageIndex = cursorMatch ? Number(cursorMatch[1]) - 1 : 0;
  const start = pageIndex * perPage;
  const items = forge.activity.slice(start, start + perPage);
  const next =
    start + perPage < forge.activity.length
      ? `link: <https://api.github.com/repos/${REPO}/activity?ref=refs/heads/main&per_page=${perPage}&after=cursor${pageIndex + 2}>; rel="next"`
      : undefined;
  return { body: items, link: next };
}

function route(forge: Forge, path: string): Routed | undefined {
  const url = new URL(path, "https://api.github.com/");
  const resource = url.pathname.slice(1);
  const prefix = `repos/${REPO}/`;
  if (!resource.startsWith(prefix)) return undefined;
  const rest = resource.slice(prefix.length);
  // GitHub's closed-PR list endpoint omits `merged_by`; only GET /pulls/{number} includes it.
  if (rest === "pulls" && url.searchParams.get("state") === "closed") return paginatedPulls(forge, url);
  let match = /^pulls\/(\d+)$/u.exec(rest);
  if (match) {
    const found = forge.pulls.find((pull) => String(pull.number) === match?.[1]);
    return found === undefined ? undefined : { body: found };
  }
  if (rest === "activity" && url.searchParams.get("ref") === "refs/heads/main") return paginatedActivity(forge, url);
  if (rest === "actions/runs") {
    const runs = forge.runs.filter(
      (run) => run.head_sha === url.searchParams.get("head_sha") && run.event === url.searchParams.get("event"),
    );
    return { body: { workflow_runs: runs } };
  }
  match = /^actions\/runs\/(\d+)\/artifacts$/u.exec(rest);
  if (match) {
    const runId = match[1] as string;
    if (forge.artifacts && runId in forge.artifacts) return { body: { artifacts: forge.artifacts[runId] } };
    const hasPayload = runId in forge.receipts || runId in (forge.rawReceipts ?? {});
    return {
      body: {
        artifacts: hasPayload ? [{ name: "gates", expired: false, created_at: "2026-12-03T08:05:00Z" }] : [],
      },
    };
  }
  match = /^pulls\/(\d+)\/reviews$/u.exec(rest);
  if (match) return { body: forge.reviews[match[1] as string] ?? [] };
  match = /^git\/commits\/([0-9a-f]{40}|[0-9a-f]{64})$/u.exec(rest);
  if (match) {
    const commitSha = match[1] as string;
    if (forge.gitCommits && commitSha in forge.gitCommits) return { body: forge.gitCommits[commitSha] };
    const tree = forge.trees[commitSha];
    return tree ? { body: { sha: commitSha, tree: { sha: tree }, parents: [] } } : undefined;
  }
  match = /^commits\/([0-9a-f]{40}|[0-9a-f]{64})$/u.exec(rest);
  if (match && forge.restCommits && (match[1] as string) in forge.restCommits) {
    return { body: forge.restCommits[match[1] as string] };
  }
  return undefined;
}

function formatInclude(forge: Forge, routed: Routed, resource: string, url: URL): string {
  const eol = forge.httpEol ?? "\r\n";
  const override = forge.linkHeader?.[resource];
  const link = typeof override === "function" ? override(url) : (override ?? routed.link);
  const extra = forge.extraHeader?.[resource];
  const headers = [
    "HTTP/2 200",
    "content-type: application/json",
    ...(extra ? [extra] : []),
    ...(link ? [link] : []),
  ].join(eol);
  return `${forge.httpPrefix ?? ""}${headers}${eol}${eol}${JSON.stringify(routed.body)}`;
}

// `gh api` answers from the forge state, wrapping pages for `--slurp` or HTTP
// headers for `--include`; an unknown resource exits 1 like a 404. `gh run download`
// writes the run's receipt, or exits 1 as it does for expired artifacts.
function answer(
  forge: Forge,
  args: string[],
  directory: string | undefined,
  seen: Seen,
): { stdout: string; code: number } {
  if (args[0] === "run" && args[1] === "download") {
    if (forge.spawn === "throws on download") throw new Error("spawn EACCES");
    seen.downloads = (seen.downloads ?? 0) + 1;
    if (forge.download === "fails" || directory === undefined) return { stdout: "", code: 1 };
    if (forge.downloadSetup) {
      forge.downloadSetup(directory);
      return { stdout: "", code: 0 };
    }
    const runId = args[2] as string;
    if (forge.rawReceipts && runId in forge.rawReceipts) {
      mkdirSync(join(directory, "gates"), { recursive: true });
      writeFileSync(join(directory, "gates", "receipt-0.json"), forge.rawReceipts[runId] as string);
      return { stdout: "", code: 0 };
    }
    const receipt = forge.receipts[runId];
    if (!receipt) return { stdout: "", code: 1 };
    mkdirSync(join(directory, "gates"), { recursive: true });
    const receipts = Array.isArray(receipt) ? receipt : [receipt];
    receipts.forEach((body, index) => {
      writeFileSync(join(directory, "gates", `receipt-${index}.json`), JSON.stringify(body));
    });
    return { stdout: "", code: 0 };
  }
  if (args[0] !== "api") throw new Error(`unexpected gh ${args.join(" ")}`);
  const target = args.find(
    (argument) => argument.startsWith("repos/") || argument.startsWith("/repos/") || argument.startsWith("https://"),
  );
  if (target === undefined) return { stdout: "", code: 1 };
  const url = new URL(target, "https://api.github.com/");
  const resource = url.pathname.slice(1);
  if (forge.failing?.includes(resource)) return { stdout: "", code: 1 };
  if (args.includes("--include") && forge.rawInclude && resource in forge.rawInclude) {
    return { stdout: forge.rawInclude[resource] as string, code: 0 };
  }
  const routed = forge.nonArray?.includes(resource) ? { body: { message: "unexpected object" } } : route(forge, target);
  if (routed === undefined) return { stdout: "", code: 1 };
  if (args.includes("--include")) return { stdout: formatInclude(forge, routed, resource, url), code: 0 };
  return { stdout: JSON.stringify(args.includes("--slurp") ? [routed.body] : routed.body), code: 0 };
}

function shouldHang(forge: Forge, args: string[]): boolean {
  const target = forge.hanging?.target;
  if (!target) return false;
  if (target === "download") return args[0] === "run" && args[1] === "download";
  return args[0] === "api";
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
    private readonly result?: { stdout: string; code: number };
    private readonly hangs: boolean;
    constructor(program: string, options: { args: string[]; env?: Record<string, string> }) {
      if (forge.spawn === "throws") throw new Error("spawn EACCES");
      if (program !== "gh") throw new Error(`unexpected ${program} ${options.args.join(" ")}`);
      seen.env.push(options.env ?? {});
      seen.calls?.push({ program, args: options.args });
      this.hangs = shouldHang(forge, options.args);
      if (!this.hangs) {
        const dir = options.args.indexOf("--dir");
        this.result = answer(forge, options.args, dir < 0 ? undefined : options.args[dir + 1], seen);
      }
    }
    spawn() {
      if (this.hangs) {
        let resolveStatus!: (value: { code: number; signal: string | null }) => void;
        let closeOut!: () => void;
        let closeErr!: () => void;
        let finished = false;
        const stdout = new ReadableStream<Uint8Array>({
          start(controller) {
            closeOut = () => controller.close();
          },
        });
        const stderr = new ReadableStream<Uint8Array>({
          start(controller) {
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
      const resolved = this.result as { stdout: string; code: number };
      return {
        pid: 1,
        stdout: stream(resolved.stdout),
        stderr: stream(""),
        status: Promise.resolve({ code: resolved.code, signal: null }),
        kill() {},
      };
    }
  }
  return { Command: FakeCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" };
}

type Config = { identity: { approvers: string[] }; forge: { requiredChecks: Json[] } };

async function audit(
  forge: Forge,
  seen?: Seen,
  env: Record<string, string> = { PATH: "/bin" },
  configure: (config: Config) => void = () => {},
) {
  const root = mkdtempSync(join(tmpdir(), "superman-audit-"));
  directories.push(root);
  const config = JSON.parse(valid) as Config;
  configure(config);
  writeFileSync(join(root, "superman.config.json"), JSON.stringify(config));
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
        "usage: superman --version | doctor | pr open <ticket> [--draft] [--body-file <path>] | init [--force] | gate pre-commit | gate pre-pr|ci|nightly [--base <ref>] [--gate <gate>] [--receipt <path>] [--mutation-lane <fast|slow>] [--incremental] [--affected] [--broad-audit] [--release-revision <sha>] | affected [--base <ref>] [--staged] [--json] | comments record | next | claim <ticket> [--release|--reclaim] | skills sync [--harness claude|codex|opencode] [--copy] | skills lock --pocock <sha> | skills verify [--ci] | merge-ready <pr> | audit [--since <date>] | wiki check [--base <ref>] [--staged] [--full] [--pr <number>] [--receipt <path>] | cache publish --policy <path> --artifacts <dir> --receipt <path>\n",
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
  forge.receipts[String(other.id)] = ciReceipt({ testedMergeSha: sha("9") });
  forge.trees[sha("9")] = sha("6");
  const result = await audit(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("a receipt without a tested merge does not hide the one that has it", async () => {
  const forge = cleanForge();
  forge.receipts["700"] = [{ schema: "superman.receipt/1", kind: "summary" }, ciReceipt({ testedMergeSha: sha("c") })];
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
  expect(flagged.stderr).toContain("5s after push");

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
  skewed.runs = [{ ...skewed.runs[0], created_at: "2026-12-03T09:01:01Z" }];
  expect((await audit(skewed)).code).toBe(0);

  const preEnqueue = cleanForge();
  preEnqueue.runs = [{ ...preEnqueue.runs[0], created_at: "2026-12-03T09:00:04Z" }];
  const preEnqueueResult = await audit(preEnqueue);
  expect(preEnqueueResult.code).toBe(1);
  expect(preEnqueueResult.stderr).toContain("heuristic");
  expect(preEnqueueResult.stderr).toContain(" 4s before run creation");

  const preEnqueueBoundary = cleanForge();
  preEnqueueBoundary.runs = [{ ...preEnqueueBoundary.runs[0], created_at: "2026-12-03T09:01:00Z" }];
  expect((await audit(preEnqueueBoundary)).code).toBe(1);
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
  badBase.receipts["700"] = [ciReceipt({ baseSha: 123 })];
  const badBaseResult = await runAudit({
    cwd: configured(),
    host: fakeHost(badBase),
    env: { PATH: "/bin" },
    since: SINCE,
  });
  expect(badBaseResult.code).toBe(0);
  expect("baseSha" in (badBaseResult.incidentInputs?.[0] ?? {})).toBe(false);
});

// HIGH-1: Link-header cursor pagination (including /activity after= cursors) and explicit timeouts.

test("audit stops paginating closed PRs and activity once a page crosses since even when Link rel=next is present", async () => {
  const forge = cleanForge();
  const olderPulls = Array.from({ length: 120 }, (_, index) => ({
    ...merged(1000 + index, sha("2"), sha("d")),
    updated_at: "2026-11-20T00:00:00Z",
    merged_at: "2026-11-20T00:00:00Z",
  }));
  forge.pulls = [forge.pulls[0] as Json, ...olderPulls];
  const olderActivity = Array.from({ length: 120 }, (_, index) => ({
    activity_type: "push",
    after: sha("e"),
    timestamp: `2026-11-${String(20 - (index % 15)).padStart(2, "0")}T00:00:00Z`,
    actor: { login: "mallory" },
  }));
  forge.activity = [forge.activity[0] as Json, ...olderActivity];
  const seen: Seen = { env: [], calls: [] };
  const result = await audit(forge, seen);
  expect(result.code).toBe(0);
  const pullCalls = (seen.calls ?? []).filter((call) => call.args.some((arg) => arg.includes("/pulls?")));
  const activityCalls = (seen.calls ?? []).filter((call) => call.args.some((arg) => arg.includes("/activity?")));
  expect(pullCalls).toHaveLength(1);
  expect(pullCalls[0]?.args).toContain("--include");
  expect(pullCalls[0]?.args.join(" ")).not.toContain("--paginate");
  expect(pullCalls[0]?.args.join(" ")).not.toMatch(/[?&]page=/u);
  expect(activityCalls).toHaveLength(1);
  expect(activityCalls[0]?.args).toContain("--include");
  expect(activityCalls[0]?.args.join(" ")).not.toContain("--paginate");
  expect(activityCalls[0]?.args.join(" ")).not.toMatch(/[?&]page=/u);
});

test("audit follows Link rel=next for closed PRs when page 1 ends at or after since", async () => {
  const forge = cleanForge();
  const inWindow = Array.from({ length: 99 }, (_, index) => ({
    ...merged(200 + index, sha("2"), sha("d")),
    updated_at: "2026-12-01T00:00:00Z",
    merged_at: null,
    merged_by: null,
  }));
  const pageTwoPr = {
    ...merged(41, sha("3"), sha("e"), AGENT),
    updated_at: "2026-12-01T00:00:00Z",
    merged_at: "2026-12-01T00:00:00Z",
  };
  forge.pulls = [forge.pulls[0] as Json, ...inWindow, pageTwoPr];
  forge.reviews["41"] = [
    { id: 2, user: { login: APPROVER }, state: "APPROVED", commit_id: sha("3"), submitted_at: "2026-12-01T00:00:00Z" },
  ];
  const seen: Seen = { env: [], calls: [] };
  const result = await audit(forge, seen);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`PR #41 was merged by ${AGENT}, not an approver`);
  const pullCalls = (seen.calls ?? []).filter((call) => call.args.some((arg) => arg.includes("/pulls?")));
  expect(pullCalls).toHaveLength(2);
  expect(pullCalls[1]?.args).toContain("--include");
  expect(pullCalls[1]?.args.join(" ")).toContain("page=2");
});

test("audit follows cursor Link rel=next (after=cursor2) for /activity past item 100", async () => {
  const forge = cleanForge();
  const benignActivity = Array.from({ length: 100 }, (_, index) => ({
    activity_type: "pr_merge",
    after: sha(String(index % 10)),
    timestamp: "2026-12-03T10:00:00Z",
    actor: { login: APPROVER },
  }));
  const pageTwoPush = {
    activity_type: "push",
    after: sha("d"),
    timestamp: "2026-12-02T12:00:00Z",
    actor: { login: "mallory" },
  };
  forge.activity = [...benignActivity, pageTwoPush];
  const seen: Seen = { env: [], calls: [] };
  const result = await audit(forge, seen);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`mallory pushed ${sha("d")} to main at 2026-12-02T12:00:00Z without a PR`);
  const activityCalls = (seen.calls ?? []).filter((call) => call.args.some((arg) => arg.includes("/activity?")));
  expect(activityCalls).toHaveLength(2);
  expect(activityCalls[0]?.args.join(" ")).not.toMatch(/[?&]page=/u);
  expect(activityCalls[1]?.args.join(" ")).toContain("after=cursor2");
});

test("exact 100 items with no Link rel=next terminates cleanly after 1 request", async () => {
  const forge = cleanForge();
  const inWindowPulls = Array.from({ length: 99 }, (_, index) => ({
    ...merged(300 + index, sha("2"), sha("d")),
    updated_at: "2026-12-03T10:00:00Z",
    merged_at: null,
    merged_by: null,
  }));
  forge.pulls = [forge.pulls[0] as Json, ...inWindowPulls];
  forge.activity = Array.from({ length: 100 }, () => ({
    activity_type: "pr_merge",
    after: sha("a"),
    timestamp: "2026-12-03T10:00:00Z",
    actor: { login: APPROVER },
  }));
  // Include a rel="prev" Link header on activity to verify non-next links terminate cleanly.
  forge.linkHeader = {
    [`repos/${REPO}/activity`]: `Link: <https://api.github.com/repos/${REPO}/activity?before=c0>; rel="prev"`,
  };
  const seen: Seen = { env: [], calls: [] };
  const result = await audit(forge, seen);
  expect(result.code).toBe(0);
  const pullCalls = (seen.calls ?? []).filter((call) => call.args.some((arg) => arg.includes("/pulls?")));
  const activityCalls = (seen.calls ?? []).filter((call) => call.args.some((arg) => arg.includes("/activity?")));
  expect(pullCalls).toHaveLength(1);
  expect(activityCalls).toHaveLength(1);
});

test("a duplicate or looping Link rel=next URL fails closed instead of looping forever", async () => {
  let loopCalls = 0;
  const selfLoop = cleanForge();
  selfLoop.linkHeader = {
    [`repos/${REPO}/activity`]: () =>
      ++loopCalls < 3
        ? `Link: <https://api.github.com/repos/${REPO}/activity?ref=refs/heads/main&per_page=100>; rel="next"`
        : undefined,
  };
  const seen: Seen = { env: [], calls: [] };
  const result = await audit(selfLoop, seen);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("pagination");
  const activityCalls = (seen.calls ?? []).filter((call) => call.args.some((arg) => arg.includes("/activity?")));
  expect(activityCalls).toHaveLength(1);

  // Exact 100 unique pages succeed and read page 100; 101st page fails closed.
  const hundredPages = cleanForge();
  hundredPages.activity = [
    ...Array.from({ length: 9900 }, () => ({
      activity_type: "pr_merge",
      after: sha("a"),
      timestamp: "2026-12-03T10:00:00Z",
      actor: { login: APPROVER },
    })),
    { activity_type: "push", after: sha("d"), timestamp: "2026-12-02T12:00:00Z", actor: { login: "mallory" } },
  ];
  const hundredResult = await audit(hundredPages);
  expect(hundredResult.code).toBe(1);
  expect(hundredResult.stderr).toContain(`mallory pushed ${sha("d")}`);

  let pageNumber = 1;
  const endless = cleanForge();
  endless.linkHeader = {
    [`repos/${REPO}/activity`]: () =>
      pageNumber <= 100
        ? `Link: <https://api.github.com/repos/${REPO}/activity?ref=refs/heads/main&per_page=100&after=c${++pageNumber}>; rel="next"`
        : undefined,
  };
  const capResult = await audit(endless);
  expect(capResult.code).toBe(2);
  expect(capResult.stderr).toContain("pagination");
});

test.each([
  ["insecure http URL", `Link: <http://evil.example/next>; rel="next"`],
  ["cross-origin https URL", `Link: <https://evil.example/next>; rel="next"`],
  ["protocol-relative URL", `Link: <//evil.example/next>; rel="next"`],
  ["same-origin protocol-relative URL", `Link: <//api.github.com/repos/${REPO}/activity>; rel="next"`],
  ["backslash URL", `Link: </\\evil.example/next>; rel="next"`],
  ["same-origin backslash path", `Link: </repos/r3dlex\\superman/activity>; rel="next"`],
  ["URL with username", `Link: <https://user@api.github.com/next>; rel="next"`],
  ["URL with password", `Link: <https://:pass@api.github.com/next>; rel="next"`],
  ["malformed URL", `Link: <not a valid url>; rel="next"`],
])("an unsafe or malformed Link rel=next (%s) fails closed as a tool error", async (_, header) => {
  const forge = cleanForge();
  forge.linkHeader = { [`repos/${REPO}/activity`]: header };
  const result = await audit(forge);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("invalid next link");
});

test.each([
  [
    "extra parameter before rel",
    `Link: <https://api.github.com/repos/${REPO}/activity?ref=refs/heads/main&per_page=100&after=cursor2>; title="Next page"; rel="next"`,
    `/repos/${REPO}/activity?ref=refs/heads/main&per_page=100&after=cursor2`,
  ],
  [
    "unquoted rel=next without leading space",
    `Link:<https://api.github.com/repos/${REPO}/activity?ref=refs/heads/main&per_page=100&after=cursor2>;rel=next`,
    `/repos/${REPO}/activity?ref=refs/heads/main&per_page=100&after=cursor2`,
  ],
  [
    "spaced rel = value with trailing spaces, uppercase NEXT, and multi-space token list",
    `Link: <https://api.github.com/repos/${REPO}/activity?ref=refs/heads/main&per_page=100&after=cursor2>; rel = "prefetch   NEXT"  `,
    `/repos/${REPO}/activity?ref=refs/heads/main&per_page=100&after=cursor2`,
  ],
  [
    "multiple links with quoted semicolon spoof and comma inside next angle brackets",
    `Link: <https://evil.example/bad,ignored>; title="foo; rel=next; x=1"; rel="prev", <https://api.github.com/repos/${REPO}/activity?ref=refs/heads/main&per_page=100&after=cursor2&tag=a,b>; flag; rel="next"`,
    `/repos/${REPO}/activity?ref=refs/heads/main&per_page=100&after=cursor2&tag=a,b`,
  ],
  [
    "escaped backslash right before closing quote ahead of rel=next",
    `Link: <https://api.github.com/repos/${REPO}/activity?ref=refs/heads/main&per_page=100&after=cursor2>; title="foo\\\\"; rel="next"`,
    `/repos/${REPO}/activity?ref=refs/heads/main&per_page=100&after=cursor2`,
  ],
])("RFC 8288 Link header (%s) follows next page using origin-stripped path", async (_, header, expectedTarget) => {
  const forge = cleanForge();
  const benign = Array.from({ length: 100 }, () => ({
    activity_type: "pr_merge",
    after: sha("a"),
    timestamp: "2026-12-03T10:00:00Z",
    actor: { login: APPROVER },
  }));
  const pageTwoPush = {
    activity_type: "push",
    after: sha("d"),
    timestamp: "2026-12-02T12:00:00Z",
    actor: { login: "mallory" },
  };
  forge.activity = [...benign, pageTwoPush];
  forge.linkHeader = {
    [`repos/${REPO}/activity`]: (url) => (url.searchParams.has("after") ? undefined : header),
  };
  const seen: Seen = { env: [], calls: [] };
  const result = await audit(forge, seen);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`mallory pushed ${sha("d")}`);
  const activityCalls = (seen.calls ?? []).filter((call) => call.args.some((arg) => arg.includes("/activity?")));
  expect(activityCalls).toHaveLength(2);
  expect(activityCalls[1]?.args[2]).toBe(expectedTarget);
});

test.each([
  [
    "odd escaped quote before rel=next",
    `Link: <https://evil.example/spoof>; title="say \\"; rel=next; x=\\""; rel="prev"`,
  ],
  ["quoted semicolon spoof", `Link: <https://evil.example/spoof>; title="foo; rel=next; x=1"; rel="prev"`],
  ["missing semicolon before rel", `Link: <https://evil.example/spoof> rel="next"`],
  ["prefixed rel param name", `Link: <https://evil.example/spoof>; xrel="next"`],
  ["suffixed rel param name", `Link: <https://evil.example/spoof>; relx="next"`],
  ["trailing junk after rel value", `Link: <https://evil.example/spoof>; rel="next"junk`],
  ["leading junk before angle bracket", `Link: junk <https://evil.example/spoof>; rel="next"`],
  ["empty target angle brackets", `Link: <>; rel="next"`],
])("non-matching or spoofed Link header (%s) does not trigger pagination", async (_, header) => {
  const forge = cleanForge();
  forge.linkHeader = { [`repos/${REPO}/activity`]: header };
  const seen: Seen = { env: [], calls: [] };
  expect((await audit(forge, seen)).code).toBe(0);
  const activityCalls = (seen.calls ?? []).filter((call) => call.args.some((arg) => arg.includes("/activity?")));
  expect(activityCalls).toHaveLength(1);
});

test("non-Link headers containing link: and Link text do not trigger pagination", async () => {
  const forge = cleanForge();
  forge.extraHeader = {
    [`repos/${REPO}/activity`]: `x-link: <https://evil.example/spoof>; rel="next"`,
  };
  const seen: Seen = { env: [], calls: [] };
  expect((await audit(forge, seen)).code).toBe(0);
  const activityCalls = (seen.calls ?? []).filter((call) => call.args.some((arg) => arg.includes("/activity?")));
  expect(activityCalls).toHaveLength(1);
});

test("HTTP 100 Continue, multi-space status, LF headers, HTTP-like body text, relative Link, and empty pages work cleanly", async () => {
  const forge = cleanForge();
  forge.httpPrefix = "HTTP/1.1 100 Continue\n\n";
  forge.httpEol = "\n";
  forge.activity = [
    ...Array.from({ length: 100 }, () => ({
      activity_type: "pr_merge",
      after: sha("a"),
      timestamp: "2026-12-03T10:00:00Z",
      actor: { login: APPROVER },
    })),
    { activity_type: "push", after: sha("d"), timestamp: "2026-12-02T12:00:00Z", actor: { login: "mallory" } },
  ];
  forge.linkHeader = {
    [`repos/${REPO}/activity`]: (url) =>
      url.searchParams.has("after")
        ? undefined
        : `Link: </repos/${REPO}/activity?ref=refs/heads/main&per_page=100&after=cursor2>; rel="next"`,
  };
  const lfSeen: Seen = { env: [], calls: [] };
  const lfResult = await audit(forge, lfSeen);
  expect(lfResult.code).toBe(1);
  expect(lfResult.stderr).toContain(`mallory pushed ${sha("d")}`);
  expect((lfSeen.calls ?? []).filter((call) => call.args.some((arg) => arg.includes("/activity?")))).toHaveLength(2);

  // Multi-space HTTP status line and body containing "HTTP/1.1 200" parse cleanly.
  const bodyWithHttp = cleanForge();
  bodyWithHttp.rawInclude = {
    [`repos/${REPO}/activity`]:
      'HTTP/2  200\r\ncontent-type: application/json\r\n\r\n[{"activity_type":"pr_merge","after":"HTTP/1.1 200","timestamp":"2026-12-03T10:00:00Z","actor":{"login":"br4vesirrobin"}}]',
  };
  expect((await audit(bodyWithHttp)).code).toBe(0);

  // An empty array stops immediately even if a server sent a rel="next" header.
  const emptyWithLink = cleanForge();
  emptyWithLink.activity = [];
  emptyWithLink.linkHeader = {
    [`repos/${REPO}/activity`]: `Link: <https://api.github.com/repos/${REPO}/activity?ref=refs/heads/main&per_page=100&after=cursor2>; rel="next"`,
  };
  const seen: Seen = { env: [], calls: [] };
  expect((await audit(emptyWithLink, seen)).code).toBe(0);
  const activityCalls = (seen.calls ?? []).filter((call) => call.args.some((arg) => arg.includes("/activity?")));
  expect(activityCalls).toHaveLength(1);
});

test.each([
  ["missing HTTP status line", "[]"],
  ["2-digit HTTP status code", "HTTP/2 20\r\n\r\n[]"],
  ["missing header separator", "HTTP/2 200\r\ncontent-type: application/json"],
  ["corrupt JSON body", "HTTP/2 200\r\n\r\n{ truncated"],
])("an unparseable --include response (%s) fails closed as a tool error", async (_, raw) => {
  const forge = cleanForge();
  forge.rawInclude = { [`repos/${REPO}/pulls`]: raw };
  expect(await audit(forge)).toEqual({
    code: 2,
    stdout: "",
    stderr: "audit: cannot parse the closed PRs\n",
  });
});

test.each<[string, "api" | "download", number, string]>([
  ["gh api", "api", 30_000, "audit: cannot read the closed PRs\n"],
  ["gh run download", "download", 60_000, "audit: cannot download run 700's artifacts\n"],
])("a hanging %s in audit times out and exits 2", async (_, target, timeoutMs, expectedStderr) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let releaseHang: (() => void) | undefined;
  let notifySpawned!: () => void;
  const spawned = new Promise<void>((resolve) => {
    notifySpawned = resolve;
  });
  try {
    const forge: Forge = {
      ...cleanForge(),
      hanging: {
        target,
        onSpawn(kill) {
          releaseHang = kill;
          notifySpawned();
        },
      },
    };
    const pending = audit(forge);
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

// HIGH-4: check artifacts before download, propagate ToolFailure, validate CI receipt identity.

test("expired run artifacts return an unverifiable note (exit 0) without calling gh run download", async () => {
  const seen: Seen = { env: [], calls: [], downloads: 0 };
  const forge = cleanForge();
  forge.artifacts = { "700": [{ name: "gates", expired: true, created_at: "2026-12-03T08:05:00Z" }] };
  forge.download = "fails";
  const result = await audit(forge, seen);
  expect(result.code).toBe(0);
  expect(seen.downloads).toBe(0);
  expect(result.stdout).toContain("PR #40: no CI receipt is left to map its squash; unverifiable");
});

test("download failure when non-expired artifacts exist exits 2 instead of unverifiable", async () => {
  const forge = cleanForge();
  forge.artifacts = { "700": [{ name: "gates", expired: false, created_at: "2026-12-03T08:05:00Z" }] };
  forge.download = "fails";
  expect(await audit(forge)).toEqual({
    code: 2,
    stdout: "",
    stderr: "audit: cannot download run 700's artifacts\n",
  });
});

test("corrupt artifact JSON when non-expired artifacts exist exits 2 instead of unverifiable", async () => {
  const forge = cleanForge();
  forge.artifacts = { "700": [{ name: "gates", expired: false, created_at: "2026-12-03T08:05:00Z" }] };
  forge.rawReceipts = { "700": "{ truncated" };
  const result = await audit(forge);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("cannot parse artifact file");
});

test.each<[string, Json]>([
  ["path-traversal testedMergeSha", { testedMergeSha: "../../evil" }],
  ["non-string array testedMergeSha", { testedMergeSha: [sha("c")] }],
  ["wrong stage", { stage: "pre-pr" }],
  ["wrong headSha", { headSha: sha("9") }],
  ["wrong branch", { branch: "ticket/other-99" }],
])("a CI receipt with %s is ignored and never queried at commits/", async (_, override) => {
  const seen: Seen = { env: [], calls: [] };
  const forge = cleanForge();
  forge.receipts["700"] = ciReceipt(override);
  const result = await audit(forge, seen);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("PR #40: no CI receipt is left to map its squash; unverifiable");
  const commitCalls = (seen.calls ?? []).filter((call) => call.args.some((arg) => arg.includes("/commits/")));
  expect(commitCalls).toHaveLength(0);
});

test.each<[string, unknown]>([
  ["invalid string", "../../evil"],
  ["non-string array matching SHA regex", [sha("b")]],
])("a CI receipt with %s baseSha omits baseSha from incident inputs", async (_, badBaseSha) => {
  const forge = cleanForge();
  forge.receipts["700"] = ciReceipt({ baseSha: badBaseSha });
  const result = await runAudit({
    cwd: configured(),
    host: fakeHost(forge),
    env: { PATH: "/bin" },
    since: SINCE,
  });
  expect(result.code).toBe(0);
  expect("baseSha" in (result.incidentInputs?.[0] ?? {})).toBe(false);
});

// MEDIUM-6: pre-merge review filter, multi-approver CHANGES_REQUESTED, per-workflow run_number, earliest-run heuristic.

test("a post-merge approval does not satisfy pre-merge approval, while an approval at merged_at does", async () => {
  const postMerge = cleanForge();
  postMerge.reviews["40"] = [
    {
      id: 1,
      user: { login: APPROVER },
      state: "APPROVED",
      commit_id: sha("1"),
      submitted_at: "2026-12-03T10:00:01Z",
    },
  ];
  const refused = await audit(postMerge);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toBe(`audit: PR #40 was merged without an approval of its head ${sha("1")}\n`);

  const atMerge = cleanForge();
  atMerge.reviews["40"] = [
    {
      id: 1,
      user: { login: APPROVER },
      state: "APPROVED",
      commit_id: sha("1"),
      submitted_at: "2026-12-03T10:00:00Z",
    },
  ];
  expect((await audit(atMerge)).code).toBe(0);
});

test("an approver whose latest pre-merge review requests changes flags the merge even beside another approver's later approval", async () => {
  const second = "second-approver";
  const addSecond = (config: Config) => {
    config.identity.approvers.push(second);
  };
  // Second approver never reviewed: must not crash on missing review.
  expect((await audit(cleanForge(), undefined, { PATH: "/bin" }, addSecond)).code).toBe(0);

  const blocked = cleanForge();
  blocked.reviews["40"] = [
    {
      id: 1,
      user: { login: second },
      state: "CHANGES_REQUESTED",
      commit_id: sha("1"),
      submitted_at: "2026-12-03T08:30:00Z",
    },
    ...(blocked.reviews["40"] ?? []),
  ];
  const blockedResult = await audit(blocked, undefined, { PATH: "/bin" }, addSecond);
  expect(blockedResult.code).toBe(1);
  expect(blockedResult.stderr).toBe(`audit: PR #40 was merged with ${second}'s latest review requesting changes\n`);

  const cleared = cleanForge();
  cleared.reviews["40"] = [
    ...(blocked.reviews["40"] ?? []),
    {
      id: 2,
      user: { login: second },
      state: "APPROVED",
      commit_id: sha("1"),
      submitted_at: "2026-12-03T09:30:00Z",
    },
  ];
  expect((await audit(cleared, undefined, { PATH: "/bin" }, addSecond)).code).toBe(0);
});

test("run_number is compared within each required workflow rather than across workflows", async () => {
  const secondWorkflow = ".github/workflows/candidate.yml";
  const forge = cleanForge();
  forge.runs = [
    { ...forge.runs[0], id: 800, path: secondWorkflow, run_number: 500, created_at: "2026-12-03T08:05:00Z" },
    { ...forge.runs[0], id: 699, path: WORKFLOW, run_number: 1, created_at: "2026-12-03T08:00:00Z" },
    { ...forge.runs[0], id: 700, path: WORKFLOW, run_number: 2, created_at: "2026-12-03T08:02:00Z" },
  ];
  forge.receipts = {
    "699": ciReceipt({ testedMergeSha: sha("9") }),
    "700": ciReceipt({ testedMergeSha: sha("c") }),
  };
  forge.trees[sha("9")] = sha("6");
  const result = await audit(forge, undefined, { PATH: "/bin" }, (config) => {
    config.forge.requiredChecks = [
      { workflow: ".github/workflows/missing.yml", job: "none", app: "github-actions" },
      ...config.forge.requiredChecks,
      { workflow: secondWorkflow, job: "candidate", app: "github-actions" },
    ];
  });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(result.stdout).not.toContain("unverifiable");
});

test("a non-array response from a paginated list endpoint fails closed as a tool error", async () => {
  const forge: Forge = { ...cleanForge(), nonArray: [`repos/${REPO}/pulls`] };
  expect(await audit(forge)).toEqual({
    code: 2,
    stdout: "",
    stderr: "audit: cannot parse the closed PRs\n",
  });
});

test("earliest valid run created_at decides the §9.3 rapid-approval heuristic regardless of run order or invalid timestamps", async () => {
  // Later re-run listed first: ascending sort still picks 08:00:00Z so approval at 09:00:00Z is clean.
  const rerunFirst = cleanForge();
  rerunFirst.runs = [
    { ...rerunFirst.runs[0], id: 701, run_number: 2, created_at: "2026-12-03T08:59:55Z" },
    { ...rerunFirst.runs[0], id: 700, run_number: 1, created_at: "2026-12-03T08:00:00Z" },
  ];
  rerunFirst.receipts["701"] = ciReceipt();
  const clean = await audit(rerunFirst);
  expect(clean.stderr).toBe("");
  expect(clean.code).toBe(0);

  // Non-string and unparseable created_at entries are ignored so the valid rapid run still triggers.
  const withBogusTimes = cleanForge();
  withBogusTimes.runs = [
    { ...withBogusTimes.runs[0], id: 698, run_number: 1, created_at: "not-a-date" },
    { ...withBogusTimes.runs[0], id: 699, run_number: 2, created_at: ["2020-01-01T00:00:00Z"] },
    { ...withBogusTimes.runs[0], id: 700, run_number: 3, created_at: "2026-12-03T08:59:55Z" },
  ];
  const flagged = await audit(withBogusTimes);
  expect(flagged.code).toBe(1);
  expect(flagged.stderr).toContain("5s after push");
});

// MEDIUM-7: strict ISO-8601 calendar and timezone validation in both CLI and runAudit.

test.each([
  "0050-01-01",
  "26-12-01",
  "2026-1-01",
  "2026-02-31",
  "2026-02-29",
  "2026-04-31",
  "2026-12-01T00:00:00",
  "2026-12-01T1:00:00Z",
  "2026-12-01T00:00:00.1Z",
  "2026-12-01T24:00:00Z",
  "2026-12-01T00:60:00Z",
  "2026-12-01T00:00:60Z",
  "2026-12-01T00:00:00+24:00",
  "2026-12-01T00:00:00+00:60",
  "2026-12-01 extra",
  "2026-12-012026-12-01",
  "not-a-date",
])("strict ISO-8601 validation rejects %s via CLI and direct runAudit with exit 2", async (badSince) => {
  const root = configured();
  const cliResult = await cliRun(["audit", "--since", badSince], { cwd: root, host: fakeHost(cleanForge()) });
  expect(cliResult.code).toBe(2);
  expect(cliResult.stderr).toMatch(/^usage: superman /u);

  const directResult = await runAudit({
    cwd: root,
    host: fakeHost(cleanForge()),
    env: { PATH: "/bin" },
    since: badSince,
  });
  expect(directResult.code).toBe(2);
  expect(directResult.stderr).toContain("invalid --since");
});

test.each([
  "2024-02-29",
  "2026-12-01T00:00:00Z",
  "2026-12-01T00:00:00.000Z",
  "2026-12-01T02:00:00+02:00",
  "2026-12-01T23:59:59+23:59",
  "2026-12-01T12:00:00-05:00",
])("strict ISO-8601 validation accepts valid date/timestamp %s", async (goodSince) => {
  const result = await cliRun(["audit", "--since", goodSince], {
    cwd: configured(),
    host: fakeHost(cleanForge()),
  });
  expect(result.code).toBe(0);
});

const RECEIPT_LIMIT_BYTES = 32 * 1024 * 1024;

test("audit accepts and verifies valid CI receipts up to exact 32 MiB", async () => {
  const exactForge = cleanForge();
  const receiptText = JSON.stringify(exactForge.receipts["700"]);
  exactForge.downloadSetup = (directory) => {
    mkdirSync(join(directory, "gates"), { recursive: true });
    writeFileSync(
      join(directory, "gates", "receipt-0.json"),
      receiptText + " ".repeat(RECEIPT_LIMIT_BYTES - Buffer.byteLength(receiptText, "utf8")),
    );
  };
  const exactOk = await audit(exactForge);
  expect(exactOk.stderr).toBe("");
  expect(exactOk.code).toBe(0);
  expect(exactOk.stdout).toContain("1 merge and 0 direct pushes to main judged, no violation");
  expect(exactOk.stdout).not.toContain("unverifiable");
});

test("audit refuses artifact JSON files exceeding 32 MiB", async () => {
  const oversizedForge = cleanForge();
  oversizedForge.downloadSetup = (directory) => {
    mkdirSync(join(directory, "gates"), { recursive: true });
    const hugePath = join(directory, "gates", "receipt-0.json");
    writeFileSync(hugePath, "");
    truncateSync(hugePath, RECEIPT_LIMIT_BYTES + 1);
  };
  const oversizedFail = await audit(oversizedForge);
  expect(oversizedFail.code).toBe(2);
  expect(oversizedFail.stderr).toContain("exceeds 33554432 bytes");
});

test("audit queries git/commits rather than diff-bearing commits/ so >1 MiB commit diffs succeed", async () => {
  const seen: Seen = { env: [], calls: [] };
  const forge = cleanForge();
  const oversizedPatch = "x".repeat(1_100_000);
  forge.restCommits = {
    [sha("a")]: { sha: sha("a"), commit: { tree: { sha: sha("7") } }, files: [{ patch: oversizedPatch }] },
    [sha("c")]: { sha: sha("c"), commit: { tree: { sha: sha("7") } }, files: [{ patch: oversizedPatch }] },
  };
  const result = await audit(forge, seen);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  const apiTargets = (seen.calls ?? []).filter((call) => call.args[0] === "api").map((call) => call.args.at(-1));
  expect(apiTargets).toContain(`repos/${REPO}/git/commits/${sha("a")}`);
  expect(apiTargets).toContain(`repos/${REPO}/git/commits/${sha("c")}`);
  expect(apiTargets).not.toContain(`repos/${REPO}/commits/${sha("a")}`);
  expect(apiTargets).not.toContain(`repos/${REPO}/commits/${sha("c")}`);
});

test("audit fails closed as a tool error when git/commits cannot be read", async () => {
  const forge: Forge = { ...cleanForge(), failing: [`repos/${REPO}/git/commits/${sha("a")}`] };
  expect(await audit(forge)).toEqual({
    code: 2,
    stdout: "",
    stderr: `audit: cannot read commit ${sha("a")}\n`,
  });
});

test.each<[string, unknown]>([
  ["null body", null],
  ["array body", []],
  ["missing tree object", { sha: sha("a") }],
  ["null tree object", { sha: sha("a"), tree: null }],
  ["missing tree.sha", { sha: sha("a"), tree: {} }],
  ["invalid tree.sha string", { sha: sha("a"), tree: { sha: "not-a-sha" } }],
  ["non-string array tree.sha", { sha: sha("a"), tree: { sha: [sha("7")] } }],
])("audit fails closed as a tool error when git/commits returns %s", async (_, payload) => {
  const forge = cleanForge();
  forge.gitCommits = { [sha("a")]: payload };
  expect(await audit(forge)).toEqual({
    code: 2,
    stdout: "",
    stderr: `audit: cannot parse commit ${sha("a")}\n`,
  });
});

test.each<[string, unknown]>([
  ["null", null],
  ["path-traversal string", "../../evil"],
  ["non-string array matching SHA regex", [sha("a")]],
])("audit fails closed without querying git/commits when merge_commit_sha is %s", async (_, badSha) => {
  const seen: Seen = { env: [], calls: [] };
  const forge = cleanForge();
  forge.pulls = [{ ...forge.pulls[0], merge_commit_sha: badSha }];
  expect(await audit(forge, seen)).toEqual({
    code: 2,
    stdout: "",
    stderr: `audit: invalid commit ${String(badSha)}\n`,
  });
  const commitCalls = (seen.calls ?? []).filter((call) => call.args.some((arg) => arg.includes("/commits/")));
  expect(commitCalls).toHaveLength(0);
});
