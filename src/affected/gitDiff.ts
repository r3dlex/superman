/**
 * Read-only Git inspection for the shared change model: H/B/M separation,
 * rename/delete-aware `--name-status -z -M` diff parsing, shallow-clone
 * merge-base detection, and snapshot object hashing through `src/exec.ts`.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "../canonicalJson.ts";
import { exec } from "../exec.ts";
import { currentBranch, type GitOptions, lsStagedObjects, lsTreeObjects, showBlob } from "../git.ts";
import { asObject, text } from "../json.ts";
import { compareText, normalizeRepoPath } from "./forceFull.ts";
import { sha256Prefixed } from "./runtimeIdentity.ts";
import type { ChangedFile, GitChangeStatus } from "./types.ts";

const MAX_GIT_BYTES = 16 * 1024 * 1024;
const SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

export type DiffCollection = {
  base: string;
  head: string;
  testedMergeSha?: string;
  evaluatedSha?: string;
  branch: string;
  baseBranchPush: boolean;
  staged: boolean;
  shallowReason?: string;
  changedFiles: ChangedFile[];
  baseFiles: string[];
  candidateFiles: string[];
  evaluatedFiles: string[];
  snapshotHash: string;
  readContent: (path: string) => Promise<string | undefined>;
  readBlob: (revision: string, path: string) => Promise<string | undefined>;
};

export type DiffResult = { ok: true; diff: DiffCollection } | { ok: false; error: string };

async function runGit(
  cwd: string,
  args: readonly string[],
  target: GitOptions,
): Promise<{ stdout: string } | { err: string }> {
  const outcome = await exec(
    ["git", ...args],
    { cwd, env: { ...(target.env ?? process.env) }, maxBytes: MAX_GIT_BYTES },
    target.host,
  );
  if (outcome.error) return { err: outcome.error.message };
  if (outcome.status !== 0) return { err: outcome.stderr.trim() || `git exit ${String(outcome.status)}` };
  return { stdout: outcome.stdout };
}

/** Parses `git diff --name-status -z -M` output preserving rename old paths and deletions. */
export function parseNameStatusZ(stdout: string): ChangedFile[] {
  const tokens = stdout.split("\0");
  const files: ChangedFile[] = [];
  let skip = 0;
  for (const [index, rawStatus] of tokens.entries()) {
    if (skip > 0) {
      skip -= 1;
      continue;
    }
    if (!rawStatus) continue;
    const status = rawStatus.slice(0, 1) as GitChangeStatus;
    if (status === "R" || status === "C") {
      const oldPath = tokens[index + 1];
      const newPath = tokens[index + 2];
      skip = 2;
      if (newPath !== undefined) {
        files.push({ path: normalizeRepoPath(newPath), status, oldPath: normalizeRepoPath(oldPath as string) });
      }
      continue;
    }
    const path = tokens[index + 1];
    skip = 1;
    if (path !== undefined) files.push({ path: normalizeRepoPath(path), status });
  }
  return files.sort(
    (left, right) =>
      compareText(left.path, right.path) ||
      compareText(left.oldPath ?? "", right.oldPath ?? "") ||
      compareText(left.status, right.status),
  );
}

function sortedNormalizedPaths(objects: ReadonlyMap<string, string>): string[] {
  return [...objects.keys()].map(normalizeRepoPath).sort(compareText);
}

function normalizeObjectMap(objects: ReadonlyMap<string, string>): Map<string, string> {
  const normalized = new Map<string, string>();
  for (const [path, oid] of objects.entries()) normalized.set(normalizeRepoPath(path), oid);
  return normalized;
}

function readVerifiedWorktreeBlob(root: string, path: string, expectedOid: string): string | undefined {
  let buf: Buffer;
  try {
    const fullPath = join(root, path);
    const stat = lstatSync(fullPath);
    if (!stat.isFile() || stat.size > MAX_GIT_BYTES) return undefined;
    buf = readFileSync(fullPath);
  } catch {
    return undefined;
  }
  const algo = expectedOid.length === 64 ? "sha256" : "sha1";
  const digest = createHash(algo)
    .update(`blob ${String(buf.byteLength)}\0`)
    .update(buf)
    .digest("hex");
  return digest === expectedOid ? buf.toString("utf8") : undefined;
}

function createBlobReader(
  root: string,
  revObjects: ReadonlyMap<string, ReadonlyMap<string, string>>,
  target: GitOptions,
): (revision: string, path: string) => Promise<string | undefined> {
  const byOid = new Map<string, Promise<string | undefined>>();
  return (revision, path) => {
    const normalized = normalizeRepoPath(path);
    const oid = revObjects.get(revision)?.get(normalized);
    if (oid) {
      const cached = byOid.get(oid);
      if (cached) return cached;
      const disk = readVerifiedWorktreeBlob(root, normalized, oid);
      if (disk !== undefined) {
        const hit = Promise.resolve(disk);
        byOid.set(oid, hit);
        return hit;
      }
      const fetched = showBlob(root, revision === "STAGED" ? "" : revision, normalized, target);
      byOid.set(oid, fetched);
      return fetched;
    }
    return showBlob(root, revision === "STAGED" ? "" : revision, path, target);
  };
}

function hashObjectMap(objects: ReadonlyMap<string, string>): string {
  const entries = [...objects.entries()]
    .map(([path, oid]) => [normalizeRepoPath(path), oid] as const)
    .sort((left, right) => compareText(left[0], right[0]));
  return sha256Prefixed(canonicalJson(entries));
}

function readEventJson(path: string): Record<string, unknown> | null {
  try {
    return asObject(JSON.parse(readFileSync(path, "utf8"))) ?? null;
  } catch {
    return null;
  }
}

function readPullRequestHeadFromEnv(env: Record<string, string | undefined>): {
  headSha?: string;
  baseSha?: string;
  headRef?: string;
} {
  if (env.GITHUB_EVENT_NAME !== "pull_request" || !env.GITHUB_EVENT_PATH) return {};
  const rootObj = readEventJson(env.GITHUB_EVENT_PATH);
  if (rootObj === null) return {};
  const pr = asObject(rootObj.pull_request);
  if (!pr) return {};
  const headObj = asObject(pr.head);
  const baseObj = asObject(pr.base);
  const headSha = headObj ? text(headObj.sha) : undefined;
  const baseSha = baseObj ? text(baseObj.sha) : undefined;
  const headRef = headObj ? text(headObj.ref) : undefined;
  return {
    headSha: headSha && SHA_RE.test(headSha) ? headSha : undefined,
    baseSha: baseSha && SHA_RE.test(baseSha) ? baseSha : undefined,
    headRef: headRef || undefined,
  };
}

export async function collectStagedDiff(root: string, target: GitOptions): Promise<DiffResult> {
  const [branch, headOut, diffOut, stagedObjects] = await Promise.all([
    currentBranch(root, target),
    runGit(root, ["rev-parse", "--verify", "HEAD^{commit}"], target),
    runGit(root, ["diff", "--cached", "--name-status", "-z", "-M"], target),
    lsStagedObjects(root, target),
  ]);
  if ("err" in diffOut) return { ok: false, error: `cannot read staged diff: ${diffOut.err}` };
  if (!stagedObjects) return { ok: false, error: "cannot list staged index objects" };
  let baseSha = "UNBORN";
  let baseFiles: string[] = [];
  const revObjects = new Map<string, Map<string, string>>([["STAGED", normalizeObjectMap(stagedObjects)]]);
  if ("stdout" in headOut) {
    baseSha = headOut.stdout.trim();
    const baseObjects = await lsTreeObjects(root, baseSha, target);
    if (!baseObjects) return { ok: false, error: `cannot list tree objects for HEAD ${baseSha}` };
    baseFiles = sortedNormalizedPaths(baseObjects);
    revObjects.set(baseSha, normalizeObjectMap(baseObjects));
  }
  const changedFiles = parseNameStatusZ(diffOut.stdout);
  const candidateFiles = sortedNormalizedPaths(stagedObjects);
  const readBlob = createBlobReader(root, revObjects, target);
  return {
    ok: true,
    diff: {
      base: baseSha,
      head: "STAGED",
      evaluatedSha: "STAGED",
      branch,
      baseBranchPush: false,
      staged: true,
      changedFiles,
      baseFiles,
      candidateFiles,
      evaluatedFiles: candidateFiles,
      snapshotHash: hashObjectMap(stagedObjects),
      readContent: (path) => readBlob("STAGED", path),
      readBlob,
    },
  };
}

export type BranchDiffRequest = {
  root: string;
  baseRef?: string;
  baseSha?: string;
  headSha?: string;
  testedMergeSha?: string;
  evaluatedSha?: string;
  branch?: string;
  baseBranch: string;
  target: GitOptions;
};

type ResolvedRevisions = {
  baseSha: string;
  headSha: string;
  testedMergeSha: string;
  evaluatedSha: string;
  branch: string;
  baseBranchPush: boolean;
};

async function resolveBaseRevision(
  request: BranchDiffRequest,
  prBaseSha: string | undefined,
): Promise<{ ok: true; baseSha: string } | { ok: false; error: string }> {
  if (request.baseSha) return { ok: true, baseSha: request.baseSha };
  if (!request.baseRef && prBaseSha) return { ok: true, baseSha: prBaseSha };
  const ref = request.baseRef || `origin/${request.baseBranch}`;
  const baseOut = await runGit(
    request.root,
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    request.target,
  );
  if ("err" in baseOut) return { ok: false, error: `cannot resolve base ${ref}: ${baseOut.err}` };
  return { ok: true, baseSha: baseOut.stdout.trim() };
}

/** Extracts a branch name from GitHub ref env vars without letting tags spoof branches. */
export function resolveGithubBranchRef(env: Record<string, string | undefined>): string {
  if (env.GITHUB_REF) {
    return env.GITHUB_REF.startsWith("refs/heads/") ? env.GITHUB_REF.slice(11) : "";
  }
  return env.GITHUB_REF_TYPE === "branch" ? (env.GITHUB_REF_NAME ?? "") : "";
}

async function resolveBranchRevisions(
  request: BranchDiffRequest,
): Promise<{ ok: true; rev: ResolvedRevisions } | { ok: false; error: string }> {
  const env = request.target.env ?? process.env;
  const prEnv = readPullRequestHeadFromEnv(env);
  const headOut = request.evaluatedSha
    ? { stdout: request.evaluatedSha }
    : await runGit(request.root, ["rev-parse", "--verify", "HEAD^{commit}"], request.target);
  if ("err" in headOut) return { ok: false, error: `cannot resolve HEAD: ${headOut.err}` };
  const evaluatedSha = headOut.stdout.trim();
  const headSha = request.headSha || prEnv.headSha || evaluatedSha;
  const testedMergeSha = request.testedMergeSha || evaluatedSha;

  const baseRes = await resolveBaseRevision(request, prEnv.baseSha);
  if (!baseRes.ok) return baseRes;

  const pushRef = env.GITHUB_EVENT_NAME === "push" ? resolveGithubBranchRef(env) : "";
  const effectiveBranch =
    request.branch ||
    prEnv.headRef ||
    env.HEAD_REF ||
    env.GITHUB_HEAD_REF ||
    (await currentBranch(request.root, request.target)) ||
    pushRef;
  return {
    ok: true,
    rev: {
      baseSha: baseRes.baseSha,
      headSha,
      testedMergeSha,
      evaluatedSha,
      branch: effectiveBranch,
      baseBranchPush: env.GITHUB_EVENT_NAME === "push" && effectiveBranch === request.baseBranch,
    },
  };
}

async function computeBranchChanges(
  root: string,
  baseSha: string,
  headSha: string,
  target: GitOptions,
): Promise<{ changedFiles: ChangedFile[]; shallowReason?: string }> {
  const mergeBaseOut = await runGit(root, ["merge-base", baseSha, headSha], target);
  if ("err" in mergeBaseOut || !mergeBaseOut.stdout.trim()) {
    return {
      changedFiles: [],
      shallowReason: `missing merge-base between ${baseSha} and ${headSha} (shallow clone or unrelated histories)`,
    };
  }
  const mergeBase = mergeBaseOut.stdout.trim();
  const diffOut = await runGit(root, ["diff", "--name-status", "-z", "-M", mergeBase, headSha], target);
  if ("err" in diffOut) {
    return {
      changedFiles: [],
      shallowReason: `cannot compute diff between ${mergeBase} and ${headSha}: ${diffOut.err}`,
    };
  }
  return { changedFiles: parseNameStatusZ(diffOut.stdout) };
}

export async function collectBranchDiff(request: BranchDiffRequest): Promise<DiffResult> {
  const resolved = await resolveBranchRevisions(request);
  if (!resolved.ok) return resolved;
  const { baseSha, headSha, testedMergeSha, evaluatedSha, branch, baseBranchPush } = resolved.rev;
  const [changes, baseObjects, candidateObjects, evaluatedObjects] = await Promise.all([
    computeBranchChanges(request.root, baseSha, headSha, request.target),
    lsTreeObjects(request.root, baseSha, request.target),
    lsTreeObjects(request.root, headSha, request.target),
    evaluatedSha === headSha ? Promise.resolve(undefined) : lsTreeObjects(request.root, evaluatedSha, request.target),
  ]);
  if (!baseObjects) return { ok: false, error: `cannot list tree objects for base ${baseSha}` };
  if (!candidateObjects) return { ok: false, error: `cannot list tree objects for head ${headSha}` };
  if (evaluatedSha !== headSha && !evaluatedObjects) {
    return { ok: false, error: `cannot list tree objects for evaluated snapshot ${evaluatedSha}` };
  }
  const snapshotObjects = evaluatedSha === headSha ? candidateObjects : (evaluatedObjects as Map<string, string>);
  const revObjects = new Map<string, Map<string, string>>([
    [baseSha, normalizeObjectMap(baseObjects)],
    [headSha, normalizeObjectMap(candidateObjects)],
    [evaluatedSha, normalizeObjectMap(snapshotObjects)],
  ]);
  const readBlob = createBlobReader(request.root, revObjects, request.target);
  return {
    ok: true,
    diff: {
      base: baseSha,
      head: headSha,
      testedMergeSha,
      evaluatedSha,
      branch,
      baseBranchPush,
      staged: false,
      ...(changes.shallowReason ? { shallowReason: changes.shallowReason } : {}),
      changedFiles: changes.changedFiles,
      baseFiles: sortedNormalizedPaths(baseObjects),
      candidateFiles: sortedNormalizedPaths(candidateObjects),
      evaluatedFiles: sortedNormalizedPaths(snapshotObjects),
      snapshotHash: hashObjectMap(snapshotObjects),
      readContent: (path) => readBlob(evaluatedSha, path),
      readBlob,
    },
  };
}
