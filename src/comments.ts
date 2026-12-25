import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { asConfig, formatConfigError, loadConfig } from "./config.ts";
import type { ExecHost } from "./exec.ts";
import { isRepoRelativePath } from "./gates/commentBaselines.ts";
import { isCommentGateEnabled, recordCommentSnapshot, resolveCommentBaselinePath } from "./gates/commentGate.ts";
import { commentLanguageForPath } from "./gates/commentLanguages.ts";
import { isRegularFileMode, lsTreeEntries, type TreeObjectEntry } from "./gates/effectiveConfig.ts";
import { type GitOptions, headSha, repoRoot, showBlob } from "./git.ts";

export type CommentsRecordOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
};

export type CommentsRecordResult = {
  code: 0 | 1 | 2;
  stdout: string;
  stderr: string;
};

const LABEL = "comments record";

type SnapshotOutcome = { ok: true; dir: string } | { ok: false; stderr: string };

function isSnapshotFile(path: string, baselinePath: string): boolean {
  return path === baselinePath || commentLanguageForPath(path) !== undefined;
}

async function materializeHeadSnapshot(params: {
  root: string;
  sha: string;
  entries: readonly TreeObjectEntry[];
  baselinePath: string;
  env: Record<string, string | undefined>;
  target: GitOptions;
}): Promise<SnapshotOutcome> {
  const { root, sha, entries, baselinePath, env, target } = params;
  const configuredTmp = env.TMPDIR?.trim();
  const baseTmp = configuredTmp ? resolve(configuredTmp) : tmpdir();
  let dir: string;
  try {
    dir = mkdtempSync(join(baseTmp, "superman-comments-snap-"));
  } catch {
    return { ok: false, stderr: `${LABEL}: cannot materialize snapshot of HEAD (${sha})\n` };
  }
  try {
    for (const entry of entries) {
      if (!isRegularFileMode(entry.mode) || !isSnapshotFile(entry.path, baselinePath)) continue;
      const content = await showBlob(root, sha, entry.path, target);
      if (content === undefined) {
        rmSync(dir, { recursive: true });
        return {
          ok: false,
          stderr: `${LABEL}: cannot materialize snapshot of HEAD: cannot read ${entry.path} from HEAD\n`,
        };
      }
      const dest = join(dir, entry.path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content, "utf8");
    }
    return { ok: true, dir };
  } catch (error) {
    rmSync(dir, { recursive: true });
    throw error;
  }
}

export async function runCommentsRecord(options: CommentsRecordOptions): Promise<CommentsRecordResult> {
  const env = options.env ?? process.env;
  const target: GitOptions = { host: options.host, env };
  const root = await repoRoot(options.cwd, target);
  if (root === undefined) {
    return { code: 2, stdout: "", stderr: `${LABEL}: cannot resolve HEAD: not a Git repository\n` };
  }
  const loaded = loadConfig(root);
  if (loaded.errors.length > 0) {
    return { code: 2, stdout: "", stderr: `${loaded.errors.map(formatConfigError).join("\n")}\n` };
  }
  const { comments: commentsConfig, env: declaredEnv } = asConfig(loaded.config).gates;
  if (!isCommentGateEnabled(commentsConfig)) {
    return { code: 2, stdout: "", stderr: `${LABEL}: prose-comment gate is not declared in superman.config.json\n` };
  }
  const baselinePath = resolveCommentBaselinePath(commentsConfig);
  if (!isRepoRelativePath(baselinePath)) {
    return {
      code: 2,
      stdout: "",
      stderr: `${LABEL}: superman.config.json (gates.comments.baseline): invalid comment baseline path: ${baselinePath}\n`,
    };
  }
  const sha = await headSha(root, target);
  if (sha === undefined) {
    return { code: 2, stdout: "", stderr: `${LABEL}: cannot resolve HEAD\n` };
  }
  const entries = await lsTreeEntries(root, sha, target);
  if (entries === undefined) {
    return { code: 2, stdout: "", stderr: `${LABEL}: cannot list tracked files of HEAD (${sha})\n` };
  }
  const snapshot = await materializeHeadSnapshot({ root, sha, entries, baselinePath, env, target });
  if (!snapshot.ok) return { code: 2, stdout: "", stderr: snapshot.stderr };
  try {
    const outcome = await recordCommentSnapshot({
      commentsConfig,
      scanRoot: snapshot.dir,
      recordRoot: root,
      trackedModes: new Map(entries.map((entry) => [entry.path, entry.mode])),
      host: options.host,
      env,
      declaredEnv,
      timeoutMs: options.timeoutMs,
    });
    if (outcome.code !== 0) return { code: outcome.code, stdout: "", stderr: `${outcome.reason}\n` };
    return { code: 0, stdout: `${LABEL}: ok\n`, stderr: "" };
  } finally {
    rmSync(snapshot.dir, { recursive: true });
  }
}
