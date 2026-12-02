/**
 * Read-only Git facts the gate needs. Every call goes through the product's
 * one spawn seam, `src/exec.ts`, with an explicit cwd and an argv array. A
 * failure is returned as a fact, not thrown, so the gate can turn it into a
 * tool error or a fail-closed result at its own seam.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type ExecHost, exec } from "./exec.ts";

type StagedStatus = "A" | "M" | "D" | "T" | "C" | "U" | "X";
export type StagedEntry = { status: StagedStatus; path: string };

type GitFact = { ok: true; stdout: string } | { ok: false; code: number | null; stderr: string };

const MAX_GIT_BYTES = 16 * 1024 * 1024;

function environment(): Record<string, string | undefined> {
  return { ...process.env };
}

async function git(cwd: string, args: readonly string[], host?: ExecHost): Promise<GitFact> {
  const result = await exec(["git", ...args], { cwd, env: environment(), maxBytes: MAX_GIT_BYTES }, host);
  if (result.error) return { ok: false, code: result.status, stderr: result.error.message };
  if (result.status !== 0) return { ok: false, code: result.status, stderr: result.stderr };
  return { ok: true, stdout: result.stdout };
}

export async function repoRoot(cwd: string, host?: ExecHost): Promise<string | undefined> {
  const fact = await git(cwd, ["rev-parse", "--show-toplevel"], host);
  return fact.ok ? fact.stdout.trim() : undefined;
}

export async function currentBranch(cwd: string, host?: ExecHost): Promise<string> {
  const fact = await git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"], host);
  return fact.ok ? fact.stdout.trim() : "";
}

export async function headSha(cwd: string, host?: ExecHost): Promise<string | undefined> {
  const fact = await git(cwd, ["rev-parse", "HEAD"], host);
  return fact.ok ? fact.stdout.trim() : undefined;
}

/**
 * The other parents a merge commit will record. `MERGE_HEAD` holds one line
 * per merged commit; an absent file is not a merge.
 */
export async function mergeParents(cwd: string, host?: ExecHost): Promise<string[]> {
  const fact = await git(cwd, ["rev-parse", "--git-path", "MERGE_HEAD"], host);
  if (!fact.ok) return [];
  try {
    return readFileSync(resolve(cwd, fact.stdout.trim()), "utf8").split(/\r?\n/u).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * `git diff --cached --name-status -z --no-renames` is the one staged-scope
 * source. `-z` keeps spaces, quotes and newlines in a filename inside one
 * argv-safe record; `--no-renames` keeps a rename visible as its delete and
 * add so a check never silently checks a path that is not in the index.
 */
export async function stagedEntries(cwd: string, host?: ExecHost): Promise<StagedEntry[] | undefined> {
  const fact = await git(cwd, ["diff", "--cached", "--name-status", "-z", "--no-renames"], host);
  if (!fact.ok) return undefined;
  const records = fact.stdout.split("\0");
  const entries: StagedEntry[] = [];
  for (let index = 0; index + 1 < records.length; index += 2) {
    const status = records[index];
    const path = records[index + 1];
    if (!status || path === undefined) continue;
    entries.push({ status: status.slice(0, 1) as StagedStatus, path });
  }
  return entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

export async function showBlob(
  cwd: string,
  revision: string,
  path: string,
  host?: ExecHost,
): Promise<string | undefined> {
  const fact = await git(cwd, ["show", `${revision}:${path}`], host);
  return fact.ok ? fact.stdout : undefined;
}

export async function receiptDirectory(cwd: string, host?: ExecHost): Promise<string | undefined> {
  const fact = await git(cwd, ["rev-parse", "--git-path", "superman/receipts"], host);
  if (!fact.ok) return undefined;
  return fact.stdout.trim();
}

export async function configValue(
  cwd: string,
  key: string,
  scope: "--local" | "--global" | "--worktree",
  host?: ExecHost,
): Promise<string | undefined> {
  const fact = await git(cwd, ["config", scope, "--get", key], host);
  return fact.ok ? fact.stdout.trim() : undefined;
}

/**
 * A linked worktree's git dir differs from the common dir. Both paths are
 * asked for in absolute form: Git otherwise prints one absolute and one
 * relative from a subdirectory, and they never compare equal.
 */
export async function isLinkedWorktree(cwd: string, host?: ExecHost): Promise<boolean> {
  const dirs = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], host);
  if (!dirs.ok) return false;
  const [gitDir, commonDir] = dirs.stdout.trim().split("\n");
  return gitDir !== commonDir;
}
