import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { validateCiHbm } from "../src/gates/gateRunner.ts";
import { responderHost } from "./support/execHost.ts";

const BASE = "a".repeat(40);
const MERGE = "c".repeat(40);
const BRANCH = "ticket/demo-01";

function pullRequest(head: string, merge?: string) {
  const directory = mkdtempSync(join(tmpdir(), "superman-ci-identity-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const event = join(directory, "event.json");
  writeFileSync(
    event,
    JSON.stringify({
      pull_request: { head: { sha: head, ref: BRANCH }, base: { sha: BASE }, merge_commit_sha: merge },
    }),
  );
  const { host } = responderHost([
    [(call) => call.args.includes("rev-list"), { stdout: `${MERGE} ${BASE} ${head}\n` }],
  ]);
  const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: event, GITHUB_SHA: MERGE };
  return validateCiHbm("/repo", BASE, MERGE, BRANCH, env, { host, env });
}

test.each(["b".repeat(40), "b".repeat(64)])("a pull request head may be a full commit id: %s", async (head) => {
  expect(await pullRequest(head, head)).toEqual({
    ok: true,
    identity: { baseSha: BASE, headSha: head, testedMergeSha: MERGE, evaluatedSha: MERGE, branch: BRANCH },
  });
});

test.each([`x${"b".repeat(40)}`, `${"b".repeat(40)}x`, `x${"b".repeat(64)}`, `${"b".repeat(64)}x`])(
  "a commit id with a character too many is refused: %s",
  async (id) => {
    expect(await pullRequest(id)).toEqual({
      ok: false,
      error: `G9: CI H/B/M identity mismatch: head.sha=${id} is not a commit id`,
    });
    expect(await pullRequest("b".repeat(40), id)).toEqual({
      ok: false,
      error: `G9: CI H/B/M identity mismatch: merge_commit_sha=${id} is not a commit id`,
    });
  },
);
