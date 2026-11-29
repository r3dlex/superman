import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type ReceiptFixture = {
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
export function receiptFixture(): ReceiptFixture {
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

export function parents(repo: string, sha: string): string[] {
  return git(repo, "rev-list", "--parents", "-n", "1", sha).split(" ").slice(1);
}
