import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { createReceipt, type ReceiptInput, serializeReceipt, writeReceipt } from "../src/receipt.ts";

type ReceiptFixture = {
  root: string;
  repo: string;
  baseSha: string;
  headSha: string;
  mergeSha: string;
  cleanup(): void;
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

/**
 * A real B/H/M: the base commit, a head commit on its own branch, and a
 * merge commit whose parents are exactly B and H. The writer does not
 * compute this; the fixture supplies the relationship the receipt records.
 */
function receiptFixture(): ReceiptFixture {
  const root = mkdtempSync(join(tmpdir(), "superman-hbm-"));
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo], { encoding: "utf8" });
  git(repo, "config", "user.email", "fixture@example.test");
  git(repo, "config", "user.name", "fixture");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "base.txt"), "base\n");
  git(repo, "add", "base.txt");
  git(repo, "commit", "-qm", "base");
  const baseSha = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-qb", "candidate");
  writeFileSync(join(repo, "head.txt"), "head\n");
  git(repo, "add", "head.txt");
  git(repo, "commit", "-qm", "head");
  const headSha = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "main");
  git(repo, "merge", "--no-ff", "candidate", "-m", "merge");
  const mergeSha = git(repo, "rev-parse", "HEAD");
  return {
    root,
    repo,
    baseSha,
    headSha,
    mergeSha,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function parents(repo: string, sha: string): string[] {
  return git(repo, "rev-list", "--parents", "-n", "1", sha).split(" ").slice(1);
}

let fixture: ReceiptFixture | undefined;
const directories: string[] = [];

afterEach(() => {
  fixture?.cleanup();
  fixture = undefined;
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function input(current: ReceiptFixture): ReceiptInput {
  return {
    kind: "gate.pre-pr",
    repo: "r3dlex/superman",
    baseSha: current.baseSha,
    headSha: current.headSha,
    testedMergeSha: current.mergeSha,
    evaluatedSha: current.mergeSha,
    branch: "ticket/superman-v0-02",
    prKind: "ticket",
    results: [{ gate: "G1", status: "pass", durationMs: 1 }],
    verdict: "pass",
    startedAt: "2026-11-30T00:00:00.000Z",
    durationMs: 1,
  };
}

test("the fixture's tested merge has exactly the base and head as parents", () => {
  fixture = receiptFixture();
  expect(parents(fixture.repo, fixture.mergeSha)).toEqual([fixture.baseSha, fixture.headSha]);
  expect(fixture.mergeSha).not.toBe(fixture.baseSha);
  expect(fixture.mergeSha).not.toBe(fixture.headSha);
});

test("a PR receipt preserves the real B/H/M and never substitutes the head", () => {
  fixture = receiptFixture();
  const directory = mkdtempSync(join(tmpdir(), "superman-hbm-receipt-"));
  directories.push(directory);
  const path = join(directory, "receipt.json");
  writeReceipt(path, input(fixture));
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
    baseSha: fixture.baseSha,
    headSha: fixture.headSha,
    testedMergeSha: fixture.mergeSha,
    evaluatedSha: fixture.mergeSha,
  });
  expect(() => writeReceipt(path, { ...input(fixture as ReceiptFixture), evaluatedSha: fixture?.headSha })).toThrow(
    "evaluatedSha must be the tested merge",
  );
});

test("two runs over the same fixture differ only in startedAt and durationMs", () => {
  fixture = receiptFixture();
  const first = createReceipt({ ...input(fixture), startedAt: "2026-11-30T00:00:00.000Z", durationMs: 1 });
  const second = createReceipt({ ...input(fixture), startedAt: "2026-11-30T02:00:00.000Z", durationMs: 2 });
  const redact = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(redact);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => key !== "startedAt" && key !== "durationMs")
        .map(([key, entry]) => [key, redact(entry)]),
    );
  };
  expect(redact(JSON.parse(serializeReceipt(second)))).toEqual(redact(JSON.parse(serializeReceipt(first))));
});
