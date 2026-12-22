import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { type ExecHost, exec, hostRuntimeVersion } from "../exec.ts";
import { buildRuntimeIdentity } from "../gates/stageQuality.ts";
import { type GitOptions, receiptDirectory } from "../git.ts";
import { line } from "../line.ts";
import { type ReceiptInput, receiptDirectory as resolveReceiptDirectory, writeReceipt } from "../receipt.ts";
import { loadRepoConfig } from "../repoConfig.ts";
import { embeddedSchemaDigests } from "../schema.ts";
import { RELEASE_VERSION } from "../version.ts";
import { evaluateWikiCheck } from "./check.ts";

const WIKI_USAGE = "usage: superman wiki check [--base <ref>] [--staged] [--full] [--pr <number>] [--receipt <path>]\n";

type WikiCliFlags = {
  base?: string;
  staged: boolean;
  full: boolean;
  pr?: number;
  receipt?: string;
};

export function parseWikiCheckArgs(args: readonly string[]): WikiCliFlags | undefined {
  const flags: WikiCliFlags = { staged: false, full: false };
  let skipNext = false;
  for (const [i, token] of args.entries()) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (token === "--staged") {
      if (flags.staged) return undefined;
      flags.staged = true;
      continue;
    }
    if (token === "--full") {
      if (flags.full) return undefined;
      flags.full = true;
      continue;
    }
    if (token === "--base") {
      const value = args[i + 1];
      if (flags.base !== undefined || !value || value.startsWith("-")) return undefined;
      flags.base = value;
      skipNext = true;
      continue;
    }
    if (token === "--pr") {
      const value = args[i + 1];
      if (flags.pr !== undefined || !value || !/^[1-9]\d*$/u.test(value)) return undefined;
      const parsed = Number.parseInt(value, 10);
      if (!Number.isSafeInteger(parsed)) return undefined;
      flags.pr = parsed;
      skipNext = true;
      continue;
    }
    if (token === "--receipt") {
      const value = args[i + 1];
      if (flags.receipt !== undefined || !value || value.startsWith("-")) return undefined;
      flags.receipt = value;
      skipNext = true;
      continue;
    }
    return undefined;
  }
  if (flags.staged && flags.base !== undefined) return undefined;
  return flags;
}

function existingAncestor(path: string): string {
  const parent = dirname(path);
  return existsSync(parent) ? parent : existingAncestor(parent);
}

function isWithin(directory: string, candidate: string): boolean {
  return candidate.startsWith(`${directory}${sep}`);
}

function checkExistingDestination(dest: string): { ok: true } | { ok: false; error: string } {
  try {
    if (!lstatSync(dest).isFile()) return { ok: false, error: "receipt path must be a regular file" };
    return { ok: true };
  } catch {
    return { ok: true };
  }
}

async function resolveWikiReceiptPath(
  root: string,
  requested: string | undefined,
  evaluatedSha: string | undefined,
  startedAt: string,
  target: GitOptions,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  if (requested === undefined) {
    const dir = await receiptDirectory(root, target);
    if (dir === undefined) return { ok: false, error: "cannot resolve the receipt directory" };
    const name = `wiki.check-${evaluatedSha ?? "staged"}-${startedAt.replace(/[:.]/gu, "-")}.json`;
    return { ok: true, path: join(resolveReceiptDirectory(root, dir), name) };
  }
  const dest = resolve(root, requested);
  const existing = checkExistingDestination(dest);
  if (!existing.ok) return existing;
  const meta = await exec(
    ["git", "rev-parse", "--absolute-git-dir", "--show-toplevel"],
    { cwd: root, env: target.env },
    target.host,
  );
  if (meta.status !== 0) return { ok: false, error: "cannot resolve repository paths for receipt" };
  const [gitDirPath, projectPath] = meta.stdout.split("\n");
  if (!gitDirPath || !projectPath) return { ok: false, error: "cannot resolve repository paths for receipt" };
  const ancestor = existingAncestor(dest);
  const canonicalDest = resolve(realpathSync(ancestor), relative(ancestor, dest));
  const gitDir = realpathSync(gitDirPath);
  const project = realpathSync(projectPath);
  const inGit =
    isWithin(gitDir, canonicalDest) && /^superman\/(?:receipts\/)?[^/]+\.json$/u.test(relative(gitDir, canonicalDest));
  const inProject =
    isWithin(project, canonicalDest) &&
    /^\.superman-ci\/(?:[^/]+\/)*[^/]+\.json$/u.test(relative(project, canonicalDest));
  if (!inGit && !inProject) {
    return { ok: false, error: "receipt path must reside inside .superman-ci/ or git superman/receipts/" };
  }
  if (inProject) {
    const tracked = await exec(
      ["git", "--literal-pathspecs", "ls-files", "--", relative(project, canonicalDest)],
      { cwd: project, env: target.env },
      target.host,
    );
    if (tracked.status !== 0 || tracked.stdout.length > 0) {
      return { ok: false, error: "receipt path cannot overwrite a Git-tracked file" };
    }
  }
  return { ok: true, path: canonicalDest };
}

export async function runWikiCheckCommand(
  args: readonly string[],
  options: {
    cwd: string;
    host?: ExecHost;
    env?: Record<string, string | undefined>;
    now?: () => number;
  },
): Promise<{ code: 0 | 1 | 2; stdout: string; stderr: string; receipt?: string }> {
  const parsed = parseWikiCheckArgs(args);
  if (!parsed) return { code: 2, stdout: "", stderr: WIKI_USAGE };

  const nowMs = options.now ?? Date.now;
  const startedMs = nowMs();
  const startedDate = new Date(startedMs);
  if (!Number.isFinite(startedDate.getTime())) {
    return { code: 2, stdout: "", stderr: line("wiki check: ", "invalid clock timestamp (expected finite epoch ms)") };
  }
  const startedAt = startedDate.toISOString();
  const gitTarget: GitOptions = { host: options.host, env: options.env };

  const repo = await loadRepoConfig(options.cwd, gitTarget, "wiki check");
  if (!repo.ok) return { code: 2, stdout: "", stderr: repo.stderr };

  const evaluation = await evaluateWikiCheck({
    root: repo.root,
    config: repo.config,
    stage: "wiki-check",
    staged: parsed.staged,
    full: parsed.full,
    baseRef: parsed.base,
    claimedPr: parsed.pr,
    host: options.host,
    env: options.env,
    now: () => new Date(startedMs),
  });

  if (evaluation.code === 2) {
    return { code: 2, stdout: "", stderr: evaluation.stderr };
  }

  const receiptPathRes = await resolveWikiReceiptPath(
    repo.root,
    parsed.receipt,
    evaluation.evaluatedSha,
    startedAt,
    gitTarget,
  );
  if (!receiptPathRes.ok) {
    return { code: 2, stdout: "", stderr: line("wiki check: ", receiptPathRes.error) };
  }

  const denoVersion = hostRuntimeVersion();
  const tools = {
    superman: RELEASE_VERSION,
    ...(denoVersion ? { deno: denoVersion } : { node: process.versions.node }),
  };

  const runtimeIdentity = {
    ...buildRuntimeIdentity({ scanRoot: repo.root }),
    schemaAssets: embeddedSchemaDigests(),
  };

  const receiptInput: ReceiptInput = {
    kind: "wiki.check",
    repo: repo.config.forge.repo,
    baseSha: evaluation.baseSha,
    headSha: evaluation.headSha,
    testedMergeSha: evaluation.testedMergeSha,
    evaluatedSha: evaluation.evaluatedSha,
    branch: evaluation.branch,
    tools,
    results: [evaluation.result],
    wiki: evaluation.wiki as unknown as Record<string, unknown>,
    runtimeIdentity,
    feedback: parsed.staged ? "partial" : "full",
    exitCode: evaluation.code,
    verdict: evaluation.code === 0 ? "pass" : "fail",
    startedAt,
    durationMs: Math.max(0, Math.round(nowMs() - startedMs)),
  };

  try {
    writeReceipt(receiptPathRes.path, receiptInput);
  } catch (error) {
    return { code: 2, stdout: "", stderr: line("wiki check: cannot write receipt: ", (error as Error).message) };
  }

  return {
    code: evaluation.code,
    stdout: evaluation.stdout,
    stderr: evaluation.stderr,
    receipt: receiptPathRes.path,
  };
}
