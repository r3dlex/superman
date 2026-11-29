import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { receiptDirectory, writeReceipt } from "../src/receipt.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}

test("a linked worktree writes its receipt only under resolved Git metadata", () => {
  const root = mkdtempSync(join(tmpdir(), "superman-worktree-"));
  directories.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "fixture@example.test");
  git(repo, "config", "user.name", "fixture");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "fixture\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-qm", "base");
  const worktree = join(root, "lane");
  git(repo, "worktree", "add", "-q", worktree, "-b", "lane");

  expect(statSync(join(worktree, ".git")).isFile()).toBe(true);
  const gitPath = git(worktree, "rev-parse", "--git-path", "superman/receipts");
  const gitDir = git(worktree, "rev-parse", "--absolute-git-dir");
  const directory = receiptDirectory(worktree, gitPath);
  expect(directory.startsWith(gitDir)).toBe(true);
  expect(directory.startsWith(worktree)).toBe(false);

  const path = join(directory, "gate.pre-commit-deadbeef.json");
  writeReceipt(path, {
    kind: "gate.pre-commit",
    headSha: "a".repeat(40),
    branch: "ticket/superman-v0-02",
    results: [{ gate: "G1", status: "pass" }],
    verdict: "pass",
    startedAt: "2026-11-30T00:00:00.000Z",
    durationMs: 1,
  });
  expect(existsSync(path)).toBe(true);
  expect(existsSync(join(worktree, ".git", "superman", "receipts", "gate.pre-commit-deadbeef.json"))).toBe(false);
});
