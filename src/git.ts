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

export type GitOptions = { host?: ExecHost; env?: Record<string, string | undefined> };
export type GitTarget = ExecHost | GitOptions;

type GitFact = { ok: true; stdout: string } | { ok: false; code: number | null; stderr: string };

const MAX_GIT_BYTES = 16 * 1024 * 1024;

function unpack(target?: GitTarget): GitOptions {
  if (!target) return {};
  return "Command" in target ? { host: target } : target;
}

function environment(env?: Record<string, string | undefined>): Record<string, string | undefined> {
  return { ...(env ?? process.env) };
}

async function git(cwd: string, args: readonly string[], target?: GitTarget): Promise<GitFact> {
  const { host, env } = unpack(target);
  const result = await exec(["git", ...args], { cwd, env: environment(env), maxBytes: MAX_GIT_BYTES }, host);
  if (result.error) return { ok: false, code: result.status, stderr: result.error.message };
  if (result.status !== 0) return { ok: false, code: result.status, stderr: result.stderr };
  return { ok: true, stdout: result.stdout };
}

export async function repoRoot(cwd: string, target?: GitTarget): Promise<string | undefined> {
  const fact = await git(cwd, ["rev-parse", "--show-toplevel"], target);
  return fact.ok ? fact.stdout.trim() : undefined;
}

export async function currentBranch(cwd: string, target?: GitTarget): Promise<string> {
  const fact = await git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"], target);
  return fact.ok ? fact.stdout.trim() : "";
}

export async function headSha(cwd: string, target?: GitTarget): Promise<string | undefined> {
  const fact = await git(cwd, ["rev-parse", "HEAD"], target);
  return fact.ok ? fact.stdout.trim() : undefined;
}

/**
 * The other parents a merge commit will record. `MERGE_HEAD` holds one line
 * per merged commit; an absent file is not a merge.
 */
export async function mergeParents(cwd: string, target?: GitTarget): Promise<string[]> {
  const fact = await git(cwd, ["rev-parse", "--git-path", "MERGE_HEAD"], target);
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
export async function stagedEntries(cwd: string, target?: GitTarget): Promise<StagedEntry[] | undefined> {
  const fact = await git(cwd, ["diff", "--cached", "--name-status", "-z", "--no-renames"], target);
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

export async function lsFiles(cwd: string, target?: GitTarget): Promise<string[] | undefined> {
  const fact = await git(cwd, ["ls-files", "-z"], target);
  if (!fact.ok) return undefined;
  return fact.stdout.split("\0").filter(Boolean);
}

function parseObjectMap(stdout: string, column: 1 | 2): Map<string, string> {
  const objects = new Map<string, string>();
  for (const record of stdout.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const oid = record.slice(0, tab).split(/\s+/u)[column];
    const path = record.slice(tab + 1);
    if (oid && path) objects.set(path, oid);
  }
  return objects;
}

export async function lsStagedObjects(cwd: string, target?: GitTarget): Promise<Map<string, string> | undefined> {
  const fact = await git(cwd, ["ls-files", "-s", "-z"], target);
  return fact.ok ? parseObjectMap(fact.stdout, 1) : undefined;
}

export type TreeEntry = { mode: string; path: string };

export function parseLsTreeZ(stdout: string): TreeEntry[] | undefined {
  const entries: TreeEntry[] = [];
  for (const record of stdout.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab === -1) return undefined;
    const meta = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    if (meta.length !== 3 || !meta[0] || !path) return undefined;
    entries.push({ mode: meta[0], path });
  }
  return entries;
}

export async function lsTreeObjects(
  cwd: string,
  revision: string,
  target?: GitTarget,
): Promise<Map<string, string> | undefined> {
  const fact = await git(cwd, ["ls-tree", "-r", "-z", revision], target);
  return fact.ok ? parseObjectMap(fact.stdout, 2) : undefined;
}

function parseMode(stdout: string, path: string): string | undefined {
  const modes: string[] = [];
  for (const record of stdout.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0 || record.slice(tab + 1) !== path) continue;
    const match = /^([0-7]{6})\s/u.exec(record.slice(0, tab));
    if (match?.[1]) modes.push(match[1]);
  }
  return modes.find((mode) => !/^100(?:644|755)$/u.test(mode)) ?? modes[0];
}

export async function stagedMode(cwd: string, path: string, target?: GitTarget): Promise<string | undefined> {
  const fact = await git(cwd, ["ls-files", "-s", "-z", "--", path], target);
  return fact.ok ? parseMode(fact.stdout, path) : undefined;
}

export async function treeMode(
  cwd: string,
  revision: string,
  path: string,
  target?: GitTarget,
): Promise<string | undefined> {
  const fact = await git(cwd, ["ls-tree", "-z", revision, "--", path], target);
  return fact.ok ? parseMode(fact.stdout, path) : undefined;
}

export async function showBlob(
  cwd: string,
  revision: string,
  path: string,
  target?: GitTarget,
): Promise<string | undefined> {
  const fact = await git(cwd, ["show", `${revision}:${path}`], target);
  return fact.ok ? fact.stdout : undefined;
}

export async function gitPath(cwd: string, name: string, target?: GitTarget): Promise<string | undefined> {
  const fact = await git(cwd, ["rev-parse", "--git-path", name], target);
  return fact.ok ? fact.stdout.trim() : undefined;
}

export async function receiptDirectory(cwd: string, target?: GitTarget): Promise<string | undefined> {
  return gitPath(cwd, "superman/receipts", target);
}

export async function gitCommonDirectory(cwd: string, target?: GitTarget): Promise<string | undefined> {
  const fact = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], target);
  const raw = fact.ok ? fact.stdout.trim() : undefined;
  return raw ? resolve(cwd, raw) : undefined;
}

export async function configValue(
  cwd: string,
  key: string,
  scope: "--local" | "--global" | "--worktree",
  target?: GitTarget,
): Promise<string | undefined> {
  const fact = await git(cwd, ["config", scope, "--get", key], target);
  return fact.ok ? fact.stdout.trim() : undefined;
}

export async function setLocalConfig(cwd: string, key: string, value: string, target?: GitTarget): Promise<boolean> {
  const fact = await git(cwd, ["config", "--local", key, value], target);
  return fact.ok;
}

/**
 * A linked worktree's git dir differs from the common dir. Both paths are
 * asked for in absolute form: Git otherwise prints one absolute and one
 * relative from a subdirectory, and they never compare equal.
 */
export async function isLinkedWorktree(cwd: string, target?: GitTarget): Promise<boolean> {
  const dirs = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], target);
  if (!dirs.ok) return false;
  const [gitDir, commonDir] = dirs.stdout.split(/\r?\n/u);
  return gitDir !== commonDir;
}
