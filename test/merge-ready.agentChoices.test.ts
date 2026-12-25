import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { runMergeReady } from "../src/merge-ready.ts";
import { type Call, type Reply, responderHost } from "./support/execHost.ts";
import { VALID_CONFIG } from "./support/forgeFixture.ts";

const REPO = "r3dlex/superman";
const PR = "42";
const BRANCH = "spec/superman-v0-example";
const SPEC = ".scratch/superman-v0/spec.md";
const AGENT = "r3dlex-superman-bot[bot]";
const REVIEWER = "glenn-the-frog";
const OWNER = "br4vesirrobin";
const HEAD = "a".repeat(40);
const OLDER_HEAD = "e".repeat(40);
const BASE = "b".repeat(40);
const MERGE = "c".repeat(40);
const BLOB = "d".repeat(40);
const DENO_SHA = "1".repeat(64);
const RUNTIME_CONFIG_SHA = "2".repeat(64);
const WORKFLOW = ".github/workflows/superman.yml";
const COMMENTS = `repos/${REPO}/issues/${PR}/comments?per_page=100`;
const JOB = "gates (macos-15)";
const RUN = 4242;
const GATES = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];
const CODE_ONLY_GATES = ["G8", "G9"];
const TOOLS = { archgate: "0.63.0", tsrs: "7.1.0", biome: "2.6.4", stryker: "10.1.1", trivy: "0.77.0" };
const RUNNER = { id: 101, name: "r3dlex-mac-1" };
const PROFILE = {
  platform: "macos-arm64",
  os: "macos",
  arch: "arm64",
  runnerGroup: "r3dlex-pr",
  runnerGroupId: 10,
  runsOn: ["self-hosted", "macOS", "ARM64"],
  trustProfile: "pr-read-only",
  environmentKind: "existing-native",
  nativeInventory: { recordedAt: "2026-12-01", host: "native-mac", runnerVersion: "2.338.2" },
  access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
  profileHash: "3".repeat(64),
};
const STAGE = { feedback: "full", scope: "full", gates: GATES };
const ASSET = {
  status: "accepted",
  approval: "gate1-2026-11-28",
  "darwin-arm64": {
    url: "https://github.com/example/tool/releases/download/v1/tool.zip",
    sha256: DENO_SHA,
    binarySha256: DENO_SHA,
  },
};
const BASE_FILES: Record<string, string> = {
  [SPEC]: "# Spec\n",
  ".superman/ci/bootstrap.json": JSON.stringify({
    version: 1,
    policyInputs: [],
    tools: { node: "26", ...TOOLS },
    stages: { "pre-commit": STAGE, "pre-pr": STAGE, ci: STAGE, nightly: STAGE },
  }),
  ".superman/ci/tool-assets.json": JSON.stringify({
    deno: { version: "2.9.9", digests: [{ name: "runtime-config", sha256: RUNTIME_CONFIG_SHA }], ...ASSET },
    archgate: { version: TOOLS.archgate, ...ASSET },
    trivy: { version: TOOLS.trivy, ...ASSET },
  }),
  ".superman/ci/execution-profiles.json": JSON.stringify({
    version: 1,
    profiles: [{ id: "mac", jobs: [JOB], approvedRunners: [RUNNER], ...PROFILE }],
  }),
};
const RECEIPT = JSON.stringify({
  schema: "superman.receipt/1",
  kind: "gate.ci",
  stage: "ci",
  feedback: "full",
  satisfiesFullBar: true,
  branch: BRANCH,
  baseSha: BASE,
  headSha: HEAD,
  testedMergeSha: MERGE,
  evaluatedSha: MERGE,
  inputIntegrity: { status: "pass", scope: "whole-tree" },
  scope: GATES,
  results: GATES.map((gate) =>
    CODE_ONLY_GATES.includes(gate) ? { gate, status: "n/a", reason: "spec-kind" } : { gate, status: "pass" },
  ),
  verdict: "pass",
  tools: { node: "26.0.0", ...TOOLS },
  executionIdentity: {
    profileId: "mac",
    workflow: WORKFLOW,
    job: JOB,
    runId: RUN,
    attempt: 1,
    runnerId: RUNNER.id,
    runnerName: RUNNER.name,
    ...PROFILE,
  },
  runtimeIdentity: {
    host: "deno",
    denoVersion: "2.9.9",
    channel: "stable",
    v8: "14.2.231.9",
    typescript: "5.9.2",
    executableSha256: DENO_SHA,
    form: "source",
    standalone: false,
    mainModule: "file:///repo/src/main.ts",
    execPath: "/opt/deno/bin/deno",
    launchFlags: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
    nodeHost: { version: "v26.0.0", nodeDenoGlobal: "undefined" },
    digests: { "runtime-config": RUNTIME_CONFIG_SHA },
  },
});
const CONFIG = JSON.parse(VALID_CONFIG);
CONFIG.forge.requiredChecks = [{ workflow: WORKFLOW, job: JOB, app: "github-actions" }];
CONFIG.identity.approvers = [OWNER, REVIEWER];

type Account = { login: string } | null;
type FakeReview = {
  id: number;
  user: Account;
  state: string;
  commit_id: string;
  submitted_at: string;
  body: string | null;
};
type FakeComment = { id: number; user: Account; body: string; created_at: string; updated_at: string };
type Conversation = { body: string | null; reviews: FakeReview[]; comments: FakeComment[] };

const temps: string[] = [];
afterAll(() => {
  for (const directory of temps) rmSync(directory, { recursive: true, force: true });
});

function forgeAnswers({ body, reviews }: Conversation): Record<string, unknown> {
  const tree = Object.keys(BASE_FILES).map((path) => ({ path, mode: "100644", type: "blob", sha: BLOB }));
  const contents = Object.entries(BASE_FILES).map(([path, text]) => [
    `contents/${path}`,
    { type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") },
  ]);
  const job = {
    id: 9000,
    name: JOB,
    conclusion: "success",
    run_attempt: 1,
    labels: PROFILE.runsOn,
    runner_id: RUNNER.id,
    runner_name: RUNNER.name,
    runner_group_id: PROFILE.runnerGroupId,
    runner_group_name: PROFILE.runnerGroup,
    started_at: "2026-12-20T06:00:00Z",
    completed_at: "2026-12-20T06:30:00Z",
  };
  const run = { id: RUN, path: WORKFLOW, run_attempt: 1, run_number: 7, head_sha: HEAD, head_branch: BRANCH };
  const strict = { type: "required_status_checks", parameters: { strict_required_status_checks_policy: true } };
  return {
    [`pulls/${PR}`]: {
      state: "open",
      draft: false,
      mergeable: true,
      changed_files: 1,
      user: { login: AGENT },
      head: { ref: BRANCH, sha: HEAD, repo: { full_name: REPO } },
      base: { ref: "main" },
      body,
    },
    [`pulls/${PR}/reviews`]: reviews,
    [`pulls/${PR}/files`]: [{ filename: SPEC, status: "modified" }],
    "branches/main": { commit: { sha: BASE } },
    "rules/branches/main": [strict],
    "actions/runs": { workflow_runs: [run] },
    [`actions/runs/${RUN}/jobs`]: { jobs: [job] },
    [`actions/runs/${RUN}/artifacts`]: { artifacts: [{ name: "gates", created_at: "2026-12-20T06:20:00Z" }] },
    "check-runs/9000": { app: { slug: "github-actions" } },
    [`git/commits/${MERGE}`]: { parents: [{ sha: BASE }, { sha: HEAD }] },
    [`git/trees/${BASE}`]: { truncated: false, tree },
    [`git/trees/${HEAD}`]: { truncated: false, tree },
    ...Object.fromEntries(contents),
  };
}

function answerTo(answers: Record<string, unknown>, { program, args }: Call): Reply {
  if (program === "git") return { stdout: ".git/superman/receipts\n" };
  if (args[0] === "run") {
    const directory = join(args[args.indexOf("--dir") + 1] as string, "gates");
    mkdirSync(directory);
    writeFileSync(join(directory, "receipt.json"), RECEIPT);
    return {};
  }
  const resource = (args.at(-1) as string).split("?")[0].slice(`repos/${REPO}/`.length);
  if (!(resource in answers)) return { status: 1, stderr: "gh: Not Found (HTTP 404)\n" };
  return { stdout: JSON.stringify(args.includes("--slurp") ? [answers[resource]] : answers[resource]) };
}

async function mergeReady(
  conversation: Conversation,
  { identity = { reviewer: REVIEWER }, commentsStatus = 0 }: { identity?: object; commentsStatus?: number } = {},
) {
  const cwd = mkdtempSync(join(tmpdir(), "superman-agent-choices-"));
  temps.push(cwd);
  const config = { ...CONFIG, identity: { ...CONFIG.identity, ...identity } };
  writeFileSync(join(cwd, "superman.config.json"), JSON.stringify(config));
  const answers = forgeAnswers(conversation);
  const isCommentsRead = ({ args }: Call) => args.at(-1) === COMMENTS;
  const pages = { stdout: JSON.stringify(conversation.comments.map((comment) => [comment])), status: commentsStatus };
  const { host, calls } = responderHost([
    [isCommentsRead, pages],
    [() => true, (call) => answerTo(answers, call)],
  ]);
  const result = await runMergeReady({ cwd, host, env: {}, now: () => 1_700_000_000_000, pr: PR });
  const receipt = result.receipt ? JSON.parse(readFileSync(result.receipt, "utf8")) : undefined;
  const apiCalls = calls.map(({ args }) => args.join(" ")).filter((call) => call.startsWith("api "));
  return { ...result, receipt, apiCalls };
}

const HEADING = "## Agent's choices for review";
const ORDER = "**Order.** The comments are read after the reviews.";
const WORDING = "**Wording.** A reason names the review.";
const PLACE = "**Place.** The check stands beside condition 3.";
const LIST = `1. ${ORDER}\n2. ${WORDING}\n3. ${PLACE}`;
const AT = "2026-12-20T07:00:00Z";
const EARLIER = "2026-12-20T06:40:00Z";
const LATER = "2026-12-20T07:30:00Z";

const section = (list: string) => `${HEADING}\n\n${list}\n`;
const description = (list: string) => `## Summary\n\nOne change.\n\n${section(list)}\n## Evidence\n\nOne run.\n`;
const approval = (list: string): FakeReview => ({
  id: 71,
  user: { login: REVIEWER },
  state: "APPROVED",
  commit_id: HEAD,
  submitted_at: AT,
  body: `Approved.\n\n${section(list)}`,
});
const record = (label: string, list: string, note = `@${OWNER}`): FakeComment => ({
  id: 81,
  user: { login: AGENT },
  body: `**Choice record: ${label}.** ${note}\n\n${section(list)}`,
  created_at: AT,
  updated_at: AT,
});
const newer = (comment: FakeComment): FakeComment => ({ ...comment, id: 82, created_at: LATER, updated_at: LATER });
const without = (comment: FakeComment, label: string): FakeComment => ({
  ...comment,
  body: comment.body.replace(label, ""),
});
const ownerApproval: FakeReview = {
  ...approval(LIST),
  id: 70,
  user: { login: OWNER },
  submitted_at: EARLIER,
  body: "",
};
const agreed: Conversation = {
  body: description(LIST),
  reviews: [approval(LIST)],
  comments: [record("accepted", LIST)],
};

async function reasons(conversation: Conversation): Promise<string[]> {
  const { code, stderr } = await mergeReady(conversation);
  const lines = stderr.split("\n").filter((line) => line !== "");
  expect(code).toBe(lines.length === 0 ? 0 : 1);
  return lines.map((line) => line.replace(/^merge-ready: /u, ""));
}

const counted = (where: string, times: number) =>
  `condition 9: ${where} has the section "${HEADING}" ${times} times, not once`;
const unrecorded = `condition 9: no comment of ${AGENT} looks like a choice record, and no other approver has approved the head`;
const unlabelled = (id: number) =>
  `condition 9: comment ${id} looks like a choice record, but starts with none of the three labels`;
const overridden = (id: number, dialog: number) =>
  `condition 9: record ${id} is a standing acceptance, but comment ${dialog} is or may be the record of a dialog`;
const followed = (where: string) => `condition 9: ${where} has another section after "${HEADING}"`;
const differs = (where: string, line: number) =>
  `condition 9: ${where} differs from the description at line ${line} of the section, empty lines not counted`;

test("a list that description, approval and record share is accepted", async () => {
  expect(await reasons(agreed)).toEqual([]);
});

test("an approval without the list is refused, although every other condition holds", async () => {
  expect(await reasons({ ...agreed, reviews: [{ ...approval(LIST), body: "Approved." }] })).toEqual([
    counted("approval 71", 0),
  ]);
});

test("an approval without a text is refused", async () => {
  expect(await reasons({ ...agreed, reviews: [{ ...approval(LIST), body: null }] })).toEqual([
    counted("approval 71", 0),
  ]);
});

test("a description without the section is refused", async () => {
  expect(await reasons({ ...agreed, body: "## Summary\n\nOne change.\n" })).toEqual([counted("the description", 0)]);
});

test("a pull request without a description is refused", async () => {
  expect(await reasons({ ...agreed, body: null })).toEqual([counted("the description", 0)]);
});

test("a description whose section holds only a hidden placeholder is refused as empty", async () => {
  expect(await reasons({ ...agreed, body: description("<!-- the list, or none -->") })).toEqual([
    `condition 9: the section "${HEADING}" of the description is empty`,
  ]);
});

test("a description with two such sections is refused", async () => {
  expect(await reasons({ ...agreed, body: `${description(LIST)}\n${section(LIST)}` })).toEqual([
    counted("the description", 2),
  ]);
});

test("an approval that quotes the section twice is refused", async () => {
  expect(await reasons({ ...agreed, reviews: [approval(`${LIST}\n\n${section(LIST)}`)] })).toEqual([
    counted("approval 71", 2),
  ]);
});

test("a heading in a code block or an HTML comment opens no section", async () => {
  const hidden = `\`\`\`md\n${HEADING}\n\`\`\`\n\n<!--\n${HEADING}\n-->\n\n`;
  expect(await reasons({ ...agreed, body: `${hidden}${agreed.body}` })).toEqual([]);
});

test("a quote with one item more is refused", async () => {
  const quote = approval(`${LIST}\n4. **Age.** The latest record counts.`);
  expect(await reasons({ ...agreed, reviews: [quote] })).toEqual([differs("approval 71", 4)]);
});

test("a quote with one item fewer is refused", async () => {
  const quote = approval(`1. ${ORDER}\n2. ${WORDING}`);
  expect(await reasons({ ...agreed, reviews: [quote] })).toEqual([differs("approval 71", 3)]);
});

test("a quote with the items in another order is refused", async () => {
  const quote = approval(`1. ${WORDING}\n2. ${ORDER}\n3. ${PLACE}`);
  expect(await reasons({ ...agreed, reviews: [quote] })).toEqual([differs("approval 71", 1)]);
});

test("a sentence right after the quoted list is refused", async () => {
  const quote = approval(`${LIST}\n\nThe list is complete.`);
  expect(await reasons({ ...agreed, reviews: [quote] })).toEqual([differs("approval 71", 4)]);
});

test("a section after the quoted list is refused", async () => {
  const quote = approval(`${LIST}\n\n## Findings\n\nNone.`);
  expect(await reasons({ ...agreed, reviews: [quote] })).toEqual([followed("approval 71")]);
});

test("a text that only the source of the description shows has to be quoted too", async () => {
  const body = description(`${LIST}\n<!-- 4. **Floor.** One gate refuses less. -->`);
  expect(
    await reasons({
      ...agreed,
      body,
      comments: [record("accepted", `${LIST}\n<!-- 4. **Floor.** One gate refuses less. -->`)],
    }),
  ).toEqual([differs("approval 71", 4)]);
});

test("an arrow and a dash inside an item count as text", async () => {
  const list = "The floor goes 80 -> 70.\nThe limit - ten.";
  const comments = [record("accepted", list)];
  const quote = (text: string) => ({ body: description(list), reviews: [approval(text)], comments });
  expect(await reasons(quote(list))).toEqual([]);
  expect(await reasons(quote(list.replace("-> 70", "-70")))).toEqual([differs("approval 71", 1)]);
  expect(await reasons(quote(list.replace("limit - ten", "limit ten")))).toEqual([differs("approval 71", 2)]);
});

test("other bullets and numbers are accepted", async () => {
  const list = `- ${ORDER}\n* ${WORDING}\n+ ${PLACE}`;
  const quote = `10. ${ORDER}\n11) ${WORDING}\n- ${PLACE}`;
  expect(
    await reasons({ body: description(list), reviews: [approval(quote)], comments: [record("accepted", LIST)] }),
  ).toEqual([]);
});

test("quote markers, indentation, repeated spaces and empty lines are accepted", async () => {
  const quote = `> 1.  ${ORDER.replace("comments are", "comments   are")}\n>\n>> 2. ${WORDING}\n\n   > > 3. ${PLACE}  `;
  expect(await reasons({ ...agreed, reviews: [approval(quote)] })).toEqual([]);
});

test("a list without a record is refused", async () => {
  expect(await reasons({ ...agreed, comments: [] })).toEqual([unrecorded]);
});

test("a record by another account is refused", async () => {
  const byOwner = { ...record("accepted", LIST), user: { login: OWNER } };
  const byDeletedAccount = { ...record("accepted", LIST), user: null };
  expect(await reasons({ ...agreed, comments: [byOwner, byDeletedAccount] })).toEqual([unrecorded]);
});

test("a record whose label is not at the very start is refused", async () => {
  const accepted = record("accepted", LIST);
  const mentionFirst = { ...accepted, body: `@${OWNER} ${accepted.body}` };
  const emptyLineFirst = { ...accepted, body: `\n${accepted.body}` };
  expect(await reasons({ ...agreed, comments: [mentionFirst] })).toEqual([unlabelled(81)]);
  expect(await reasons({ ...agreed, comments: [emptyLineFirst] })).toEqual([unlabelled(81)]);
});

test("an edited record is refused", async () => {
  expect(await reasons({ ...agreed, comments: [{ ...record("accepted", LIST), updated_at: LATER }] })).toEqual([
    "condition 9: record 81 was edited",
  ]);
});

test("a record that the list was not accepted is refused", async () => {
  expect(await reasons({ ...agreed, comments: [record("not accepted", LIST)] })).toEqual([
    "condition 9: record 81 says that the list was not accepted",
  ]);
});

test("a record without the list is refused", async () => {
  expect(await reasons({ ...agreed, comments: [without(record("accepted", LIST), HEADING)] })).toEqual([
    counted("record 81", 0),
  ]);
});

test("a sentence right after the recorded list is refused", async () => {
  const recorded = record("accepted", `${LIST}\n\nThe answer came in a dialog.`);
  expect(await reasons({ ...agreed, comments: [recorded] })).toEqual([differs("record 81", 4)]);
});

test("a section after the recorded list is refused", async () => {
  const recorded = record("accepted", `${LIST}\n\n# Note\n\nNone.`);
  expect(await reasons({ ...agreed, comments: [recorded] })).toEqual([followed("record 81")]);
});

test("a list changed to none after it was accepted is refused", async () => {
  const conversation = { body: description("none"), reviews: [approval("none")], comments: [record("accepted", LIST)] };
  expect(await reasons(conversation)).toEqual([differs("record 81", 1)]);
});

test("a list changed to none after it was refused is refused", async () => {
  const comments = [record("not accepted", LIST)];
  expect(await reasons({ body: description("none"), reviews: [approval("none")], comments })).toEqual([
    "condition 9: record 81 says that the list was not accepted",
  ]);
});

test("a newer refusal with a mistyped label outweighs an accepted record", async () => {
  for (const body of [record("Not accepted", LIST).body, "\n**CHOICE RECORD: not accepted**"]) {
    const refusal = { ...newer(record("", LIST)), body };
    expect(await reasons({ ...agreed, comments: [record("accepted", LIST), refusal] })).toEqual([unlabelled(82)]);
  }
});

test("a newer list without a label outweighs an accepted record at any heading level and with either apostrophe", async () => {
  for (const heading of ["###### Agent’s choices for review, not accepted", "> #  Agent's Choices for Review"]) {
    const refusal = newer({ ...record("", LIST), body: `The answer is no.\n\n${heading}\n\n${LIST}\n` });
    expect(await reasons({ ...agreed, comments: [record("accepted", LIST), refusal] })).toEqual([unlabelled(82)]);
  }
});

test("another approver's approval does not replace a comment that looks like a record", async () => {
  const comments = [without(record("accepted", LIST), "**Choice record: accepted.**")];
  expect(await reasons({ ...agreed, reviews: [ownerApproval, approval(LIST)], comments })).toEqual([unlabelled(81)]);
});

test("a standing acceptance does not count after the record of a dialog", async () => {
  const standing = newer(record("standing acceptance", LIST));
  for (const dialog of [
    record("accepted", LIST),
    record("not accepted", LIST),
    without(record("accepted", LIST), "**Choice record: accepted.**"),
    record("no", LIST),
    record("accepted", LIST, "It replaces the standing acceptance."),
  ]) {
    expect(await reasons({ ...agreed, comments: [dialog, standing] })).toEqual([overridden(82, 81)]);
  }
});

test("a newer record that differs outweighs an older one that agrees", async () => {
  const changed = newer(record("accepted", `1. ${ORDER}\n2. ${PLACE}`));
  expect(await reasons({ ...agreed, comments: [record("accepted", LIST), changed] })).toEqual([
    differs("record 82", 2),
  ]);
});

test("the later record counts in whatever order the comments come", async () => {
  const refusal = newer(record("not accepted", LIST));
  const older = record("accepted", LIST);
  const refused = ["condition 9: record 82 says that the list was not accepted"];
  expect(await reasons({ ...agreed, comments: [refusal, older] })).toEqual(refused);
  const sameSecond = { ...refusal, created_at: AT, updated_at: AT };
  expect(await reasons({ ...agreed, comments: [sameSecond, older] })).toEqual(refused);
});

test("none needs no record", async () => {
  const mention = { ...record("", LIST), body: `The section ${HEADING} reads none.\nIt needs no choice record.` };
  expect(await reasons({ body: description("none"), reviews: [approval("none")], comments: [mention] })).toEqual([]);
});

test("none agrees with a record that holds none", async () => {
  const comments = [record("accepted", "none")];
  expect(await reasons({ body: description("none"), reviews: [approval("none")], comments })).toEqual([]);
});

test("a record of a standing acceptance is accepted", async () => {
  expect(await reasons({ ...agreed, comments: [record("standing acceptance", LIST)] })).toEqual([]);
});

test("a standing acceptance is accepted after a mistyped one of the same kind", async () => {
  const comments = [record("Standing acceptance", LIST), newer(record("standing acceptance", LIST))];
  expect(await reasons({ ...agreed, comments })).toEqual([]);
});

test("another approver's approval of the head takes the place of a record", async () => {
  expect(await reasons({ ...agreed, reviews: [ownerApproval, approval(LIST)], comments: [] })).toEqual([]);
});

test("another approver's approval of an older head or a dismissed one takes no record's place", async () => {
  for (const change of [{ commit_id: OLDER_HEAD }, { state: "DISMISSED" }]) {
    const reviews = [{ ...ownerApproval, ...change }, approval(LIST)];
    expect(await reasons({ ...agreed, reviews, comments: [] })).toEqual([unrecorded]);
  }
});

const COMMENTS_READ = `api --paginate --slurp ${COMMENTS}`;
const PIN =
  "merge-ready: the command pins the head only; main requires up-to-date checks, so GitHub refuses the merge once main moves\n";
const COMMAND = `gh pr merge ${PR} --repo ${REPO} --squash --match-head-commit ${HEAD}\n`;
const checked = (conditions: string) =>
  `merge-ready: checked §9.2 conditions ${conditions}, execution identities, runtime identities, quality accounting, and mutation-audit consequences; audit checks condition 7 after the merge\n`;
const NOT_APPROVED = `${REVIEWER}'s latest review does not approve the head ${HEAD}`;
const conditionNine = (receipt: { results: { gate: string }[] }) =>
  receipt.results.filter(({ gate }) => gate === "§9.2 condition 9");

test("an agreed list is named in the output and passes in the receipt after one read of all comments", async () => {
  const { stdout, receipt, apiCalls } = await mergeReady(agreed);
  expect(stdout).toBe(`${checked("1–6 and 9")}${PIN}${COMMAND}`);
  expect(conditionNine(receipt)).toEqual([{ gate: "§9.2 condition 9", status: "pass" }]);
  expect(apiCalls.filter((call) => call === COMMENTS_READ)).toEqual([COMMENTS_READ]);
});

test("a refused list prints no merge command and its reasons stand in the receipt", async () => {
  const { stdout, receipt } = await mergeReady({
    ...agreed,
    reviews: [{ ...approval(LIST), body: "Approved." }],
    comments: [],
  });
  expect(stdout).toBe(checked("1–6 and 9"));
  expect(conditionNine(receipt)).toEqual([
    { gate: "§9.2 condition 9", status: "fail", reason: `${counted("approval 71", 0)}; ${unrecorded}` },
  ]);
});

test("a head that only another approver has approved may be merged by that approver only", async () => {
  const later = { ...ownerApproval, submitted_at: LATER };
  for (const reviews of [[later], [{ ...approval(LIST), commit_id: OLDER_HEAD }, later]]) {
    const { code, stdout, receipt } = await mergeReady({ body: null, reviews, comments: [] });
    expect(code).toBe(0);
    expect(stdout).toBe(
      `${checked("1–6 and 9")}merge-ready: condition 9 is n/a: ${NOT_APPROVED}; only ${OWNER} may merge\n${PIN}${COMMAND}`,
    );
    expect(conditionNine(receipt)).toEqual([{ gate: "§9.2 condition 9", status: "n/a", reason: NOT_APPROVED }]);
  }
});

test("a head that no approver has approved is refused by condition 3 alone", async () => {
  const { stdout, stderr, receipt } = await mergeReady({
    ...agreed,
    reviews: [{ ...approval(LIST), state: "DISMISSED" }],
    comments: [],
  });
  expect(stdout).toBe(checked("1–6 and 9"));
  expect(stderr).toBe(`merge-ready: condition 3: no approver's latest review approves the head ${HEAD}\n`);
  expect(conditionNine(receipt)).toEqual([{ gate: "§9.2 condition 9", status: "n/a", reason: NOT_APPROVED }]);
});

test("comments that cannot be read are a tool failure", async () => {
  const { code, stdout, stderr, receipt } = await mergeReady(agreed, { commentsStatus: 1 });
  expect({ code, stdout, stderr }).toEqual({
    code: 2,
    stdout: "",
    stderr: "merge-ready: cannot read PR #42's comments\n",
  });
  expect(receipt).toBeUndefined();
});

test("without a reviewer in the config the comments stay unread and nothing names condition 9", async () => {
  const conversation = { body: null, reviews: [{ ...approval(LIST), body: null }], comments: [] };
  const { code, stdout, stderr, receipt, apiCalls } = await mergeReady(conversation, { identity: {} });
  expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: `${checked("1–6")}${PIN}${COMMAND}`, stderr: "" });
  expect(receipt.results.map(({ gate }: { gate: string }) => gate)).toEqual([
    "§9.2 condition 1",
    "§9.2 condition 3",
    "§9.2 condition 4",
    "§9.2 condition 5",
    "§9.2 condition 6",
    "§5.5/§8 execution identities",
    "§5.10 runtime identities",
    "§5.4 mutation audit",
  ]);
  const compared = await mergeReady(agreed);
  expect(apiCalls).toEqual(compared.apiCalls.filter((call) => call !== COMMENTS_READ));
});

test("a sentence that quote and record both leave out is named for each of them, as on PR #183", async () => {
  const allocation =
    " Per-harvest allocation: `spec/comment-policy-burn-test-1` writes the Deno 2.9.9 exit/panic and compile-tree collapsing and macOS/Linux `codesign`/`readelf` ADRs.";
  const full = [
    "Every choice below extends André's Round-13 selections (`C47`–`C51`) and is explicitly surfaced for Gate 1 / AM6 review:",
    "",
    "1. **Exact ticket numbers (`24`–`33`):**",
    "   - Tracer (`spec/comment-policy-burn-test-1`): Ticket `24` (8 files / 155 comments).",
    `3. **Workaround ADR number reservation:** Reserving \`WRK-013\` through \`WRK-016\`.${allocation}`,
  ].join("\n");
  const shortened = full.replace(allocation, "");
  const quote = { ...approval(shortened), id: 6428873490, submitted_at: "2026-12-20T07:07:58Z" };
  const first = {
    ...record("accepted", shortened),
    id: 7882363682,
    created_at: "2026-12-20T07:07:19Z",
    updated_at: "2026-12-20T07:07:19Z",
  };
  const complete = {
    ...record("accepted", full),
    id: 7883073688,
    created_at: "2026-12-20T08:05:15Z",
    updated_at: "2026-12-20T08:05:15Z",
  };
  const pull = { body: description(full), reviews: [quote], comments: [first] };
  expect(await reasons(pull)).toEqual([differs("approval 6428873490", 4), differs("record 7882363682", 4)]);
  expect(await reasons({ ...pull, comments: [first, complete] })).toEqual([differs("approval 6428873490", 4)]);
  const fullQuote = { ...quote, body: approval(full).body };
  expect(await reasons({ ...pull, reviews: [fullQuote], comments: [first, complete] })).toEqual([]);
});

test("a later approval of the same head without the quote is refused, as on PR #190", async () => {
  const list = [
    "3. **No new `GLOSSARY.md` terms, why ADRs, or C35 missing tests:** Every domain term in the 8 files is already defined in `GLOSSARY.md`.",
    "6. **Preserving `5870c90b` measurement labels in `test-1.md`:** Kept the `5870c90b` measurement commit reference.",
  ].join("\n");
  const quoting = { ...approval(list.replace(/^/gmu, "> ")), id: 6431229616, submitted_at: "2026-12-20T16:21:04Z" };
  const later = {
    ...quoting,
    id: 6451476026,
    submitted_at: "2026-12-22T01:26:07Z",
    body: 'Condition-6 acceptance is recorded by agent-identity comment `7889538639` for the unchanged "Agent\'s choices for review" list (@br4vesirrobin).',
  };
  const recorded = {
    ...record("accepted", list),
    id: 7889538639,
    created_at: "2026-12-20T15:39:26Z",
    updated_at: "2026-12-20T15:39:26Z",
  };
  const pull = { body: description(list), reviews: [quoting, later], comments: [recorded] };
  expect(await reasons(pull)).toEqual([counted("approval 6451476026", 0)]);
  expect(await reasons({ ...pull, reviews: [quoting, { ...later, body: quoting.body }] })).toEqual([]);
});

test("an approval that tells its findings but does not quote the list is refused, as on PR #204", async () => {
  const list = [
    "13. **No longest term and no largest group.** André's comment sets both.",
    "15. **No new ADR.** ADRs 0001 and 0004 get dated notes, because both reject standing waivers.",
  ].join("\n");
  const findings =
    "Two reviews in fresh contexts, one per axis.\n\n**Spec axis: approve.**\n\n- SP5, three choices were missing from the list: fixed in the PR description.\n";
  const unquoted = { ...approval(list), id: 6463734359, submitted_at: "2026-12-22T16:12:06Z", body: findings };
  const recorded = {
    ...record("accepted", list),
    id: 7958227794,
    created_at: "2026-12-22T16:11:57Z",
    updated_at: "2026-12-22T16:11:57Z",
  };
  const pull = { body: description(list), reviews: [unquoted], comments: [recorded] };
  expect(await reasons(pull)).toEqual([counted("approval 6463734359", 0)]);
  expect(await reasons({ ...pull, reviews: [{ ...unquoted, body: `${findings}\n${section(list)}` }] })).toEqual([]);
});

test("an approval that only says the section was checked is refused, as on PR #205", async () => {
  const list = [
    "The points below are the ones that the agent chose.",
    "",
    "**Both**",
    "",
    "20. Both rows carry milestone M7, like the other G6 and gate tickets.",
  ].join("\n");
  const statement =
    '- The section "Agent\'s choices for review", 20 items, was checked against the diff and is complete.\n';
  const unquoted = { ...approval(list), id: 6464136436, submitted_at: "2026-12-22T16:32:23Z", body: statement };
  const recorded = {
    ...record("accepted", list),
    id: 7958923428,
    created_at: "2026-12-22T16:32:19Z",
    updated_at: "2026-12-22T16:32:19Z",
  };
  const pull = { body: description(list), reviews: [unquoted], comments: [recorded] };
  expect(await reasons(pull)).toEqual([counted("approval 6464136436", 0)]);
  expect(await reasons({ ...pull, reviews: [{ ...unquoted, body: `${statement}\n${section(list)}` }] })).toEqual([]);
});
