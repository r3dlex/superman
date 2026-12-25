import type { SupermanConfig } from "../config.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import type { ExecHost } from "../exec.ts";
import { type ForgeContext, gh, ToolFailure } from "../forge.ts";
import { evaluatePathPolicy, type TicketKind } from "../gates/pathPolicy.ts";
import { resolveTicketTraceability } from "../gates/traceability.ts";
import { hasVersionBumpDeclarationCandidate, parseVersionBumpDeclaration } from "../prBody.ts";
import {
  evaluateReleaseVersionTransition,
  type ReleaseVersionTransitionResult,
  type RevisionTreeView,
} from "../versionBump.ts";
import { decodeGitHubContent, encodeRepoPath } from "./policyLoader.ts";
import { isCommitSha } from "./types.ts";

export type ForgePathPolicyInput = {
  config: SupermanConfig;
  context: ForgeContext;
  prNumber: string;
  branch: string;
  prKind: "spec" | "ticket" | "chore";
  baseSha: string;
  headSha: string;
  expectedChangedFiles?: number;
  prBody?: string | null;
};

export type ForgePathPolicyOutcome = {
  reasons: string[];
  changedFiles: string[];
  ticketKind?: TicketKind;
  ticketPath?: string;
  broughtTicket?: boolean;
  versionTransition?: ReleaseVersionTransitionResult;
};

type ForgeTreeEntry = { path: string; mode: string; type: "blob" | "commit"; sha: string };

type TreeFetchResult = { status: "ok"; entries: Map<string, ForgeTreeEntry> } | { status: "truncated"; reason: string };

const MAX_FORGE_PR_FILES = 3000;
const PAGINATED_MAX_BYTES = 16_777_216;

function isSafeRepoPath(value: unknown): value is string {
  const path = nonEmptyText(value);
  if (!path || /[\0\r\n\\]/u.test(path)) return false;
  return !path.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
}

function parsePullFiles(
  rawPages: unknown,
  prNumber: string,
  expectedChangedFiles: number | undefined,
): { changedFiles: string[]; renamedPaths: Map<string, string>; truncationReasons: string[] } {
  if (!Array.isArray(rawPages) || !rawPages.every(Array.isArray)) {
    throw new ToolFailure(`cannot parse PR #${prNumber}'s files`);
  }
  const flat = (rawPages as unknown[][]).flat();
  const truncationReasons: string[] = [];
  if (expectedChangedFiles !== undefined) {
    if (!Number.isSafeInteger(expectedChangedFiles) || expectedChangedFiles < 0) {
      truncationReasons.push(`condition 5: PR #${prNumber} reported invalid changed_files count`);
    } else if (expectedChangedFiles > flat.length) {
      truncationReasons.push(
        `condition 5: forge file list for PR #${prNumber} is truncated (received ${flat.length} of ${expectedChangedFiles} files)`,
      );
    }
  }
  if (flat.length >= MAX_FORGE_PR_FILES) {
    truncationReasons.push(
      `condition 5: forge file list for PR #${prNumber} reached the ${MAX_FORGE_PR_FILES}-file truncation limit`,
    );
  }
  const paths = new Set<string>();
  const renamedPaths = new Map<string, string>();
  for (const item of flat) {
    const entry = asObject(item);
    if (!entry || !isSafeRepoPath(entry.filename)) {
      throw new ToolFailure(`cannot parse PR #${prNumber}'s files`);
    }
    paths.add(entry.filename);
    if (entry.previous_filename !== undefined) {
      if (!isSafeRepoPath(entry.previous_filename)) {
        throw new ToolFailure(`cannot parse PR #${prNumber}'s files`);
      }
      paths.add(entry.previous_filename);
      if (entry.status === "renamed") renamedPaths.set(entry.previous_filename, entry.filename);
    }
  }
  return { changedFiles: [...paths].sort(), renamedPaths, truncationReasons };
}

async function fetchForgeTree(context: ForgeContext, sha: string, label: string): Promise<TreeFetchResult> {
  const raw = asObject(
    await gh<unknown>(context, ["api", `repos/${context.repo}/git/trees/${sha}?recursive=1`], `${label} tree ${sha}`, {
      maxBytes: PAGINATED_MAX_BYTES,
    }),
  );
  if (!raw || !Array.isArray(raw.tree)) throw new ToolFailure(`cannot parse ${label} tree ${sha}`);
  if (raw.truncated === true) {
    return {
      status: "truncated",
      reason: `condition 5: forge Git tree for ${label} ${sha} is truncated; cannot recompute full path policy`,
    };
  }
  const entries = new Map<string, ForgeTreeEntry>();
  for (const item of raw.tree) {
    const node = asObject(item);
    if (!node) throw new ToolFailure(`cannot parse ${label} tree ${sha}`);
    if (node.type === "tree") continue;
    if (
      (node.type !== "blob" && node.type !== "commit") ||
      !isSafeRepoPath(node.path) ||
      typeof node.mode !== "string" ||
      !/^[0-7]{6}$/u.test(node.mode) ||
      !isCommitSha(node.sha)
    ) {
      throw new ToolFailure(`cannot parse ${label} tree ${sha}`);
    }
    entries.set(node.path, { path: node.path, mode: node.mode, type: node.type, sha: node.sha });
  }
  return { status: "ok", entries };
}

function splitLines(text: string): string[] {
  const normalized = text.replace(/\r\n/gu, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return trimmed.length === 0 ? [] : trimmed.split("\n");
}

function formatChangedSpan(before: string | undefined, after: string | undefined): string {
  const oldLines = before === undefined ? [] : splitLines(before);
  const newLines = after === undefined ? [] : splitLines(after);
  const firstDiff = oldLines.findIndex((line, index) => line !== newLines[index]);
  const prefix = firstDiff === -1 ? Math.min(oldLines.length, newLines.length) : firstDiff;
  const oldRest = oldLines.slice(prefix).reverse();
  const newRest = newLines.slice(prefix).reverse();
  const lastDiff = oldRest.findIndex((line, index) => line !== newRest[index]);
  const suffix = lastDiff === -1 ? Math.min(oldRest.length, newRest.length) : lastDiff;
  const removed = oldLines.slice(prefix, oldLines.length - suffix).map((line) => `-${line}`);
  const added = newLines.slice(prefix, newLines.length - suffix).map((line) => `+${line}`);
  return [...removed, ...added].join("\n");
}

function formatLsTreeZ(entries: Iterable<ForgeTreeEntry>): string {
  let out = "";
  for (const entry of entries) {
    out += `${entry.mode} ${entry.type} ${entry.sha}\t${entry.path}\0`;
  }
  return out;
}

async function* stdoutBytes(pending: Promise<{ stdout: string }>): AsyncGenerator<Uint8Array> {
  yield new TextEncoder().encode((await pending).stdout);
}

export type ForgeGitState = {
  context: ForgeContext;
  trees: Map<string, Map<string, ForgeTreeEntry>>;
  blobs: Map<string, Promise<string | undefined>>;
  changedFiles: readonly string[];
  renamedPaths: ReadonlyMap<string, string>;
  fatalError?: unknown;
  truncationReason?: string;
};

async function ensureTree(state: ForgeGitState, rev: string): Promise<Map<string, ForgeTreeEntry> | undefined> {
  const existing = state.trees.get(rev);
  if (existing) return existing;
  try {
    const fetched = await fetchForgeTree(state.context, rev, "merge-base");
    if (fetched.status === "truncated") {
      state.truncationReason ??= fetched.reason;
      return undefined;
    }
    state.trees.set(rev, fetched.entries);
    return fetched.entries;
  } catch (error) {
    state.fatalError ??= error;
    return undefined;
  }
}

async function readForgeBlob(state: ForgeGitState, rev: string, path: string): Promise<string | undefined> {
  const tree = await ensureTree(state, rev);
  const entry = tree?.get(path);
  if (entry?.type !== "blob") return undefined;
  const cacheKey = `${entry.sha}\0${path}`;
  let pending = state.blobs.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      try {
        const raw = await gh<unknown>(
          state.context,
          ["api", `repos/${state.context.repo}/contents/${encodeRepoPath(path)}?ref=${rev}`],
          `${path} at ${rev}`,
        );
        if (entry.mode === "120000") {
          const sym = asObject(raw);
          if (sym?.type === "symlink" && typeof sym.target === "string") return sym.target;
        }
        const decoded = decodeGitHubContent(raw, `${path}@${rev}`);
        if (!decoded.ok) {
          state.fatalError ??= new ToolFailure(decoded.reason);
          return undefined;
        }
        return decoded.text;
      } catch (error) {
        state.fatalError ??= error;
        return undefined;
      }
    })();
    state.blobs.set(cacheKey, pending);
  }
  return pending;
}

async function handleLsTree(state: ForgeGitState, args: readonly string[]): Promise<{ code: number; stdout: string }> {
  if (args[1] === "-r") {
    const tree = await ensureTree(state, args[3]);
    return tree ? { code: 0, stdout: formatLsTreeZ(tree.values()) } : { code: 1, stdout: "" };
  }
  const tree = await ensureTree(state, args[2]);
  if (!tree) return { code: 1, stdout: "" };
  const entry = tree.get(args[4]);
  return { code: 0, stdout: entry ? formatLsTreeZ([entry]) : "" };
}

function formatNameStatusZ(renamedPaths: ReadonlyMap<string, string>): string {
  let out = "";
  for (const from of [...renamedPaths.keys()].sort()) out += `R100\0${from}\0${renamedPaths.get(from) as string}\0`;
  return out;
}

function unsupportedDiff(state: ForgeGitState, args: readonly string[]): { code: number; stdout: string } {
  state.fatalError ??= new ToolFailure(`unsupported forge git diff arguments ${args.join(" ")}`);
  return { code: 1, stdout: "" };
}

function parseDiffRange(value: string): [string, string] | undefined {
  const parts = value.split("...");
  if (parts.length !== 2) return undefined;
  const left = parts[0] as string;
  const right = parts[1] as string;
  if (!isCommitSha(left) || !isCommitSha(right)) return undefined;
  return [left, right];
}

function filterChangedFiles(state: ForgeGitState, filterPath: string | undefined): string {
  const files = filterPath
    ? state.changedFiles.filter((file) => file === filterPath || file.startsWith(`${filterPath}/`))
    : state.changedFiles;
  return files.join("\0");
}

function nameOnlyDiff(state: ForgeGitState, args: readonly string[]): { code: number; stdout: string } {
  if (args.length === 5) {
    if (args[2] !== "-z") return unsupportedDiff(state, args);
    if (args[3] !== "--no-renames") return unsupportedDiff(state, args);
    if (parseDiffRange(args[4] as string) === undefined) return unsupportedDiff(state, args);
    return { code: 0, stdout: filterChangedFiles(state, undefined) };
  }
  if (args.length === 8) {
    if (args[2] !== "-z") return unsupportedDiff(state, args);
    if (args[3] !== "--no-renames") return unsupportedDiff(state, args);
    if (args[4] !== "--no-ext-diff") return unsupportedDiff(state, args);
    if (parseDiffRange(args[5] as string) === undefined) return unsupportedDiff(state, args);
    if (args[6] !== "--") return unsupportedDiff(state, args);
    if (!isSafeRepoPath(args[7])) return unsupportedDiff(state, args);
    return { code: 0, stdout: filterChangedFiles(state, args[7]) };
  }
  if (args.length === 6) {
    if (!isCommitSha(args[2])) return unsupportedDiff(state, args);
    if (!isCommitSha(args[3])) return unsupportedDiff(state, args);
    if (args[4] !== "--") return unsupportedDiff(state, args);
    if (!isSafeRepoPath(args[5])) return unsupportedDiff(state, args);
    return { code: 0, stdout: filterChangedFiles(state, args[5]) };
  }
  return unsupportedDiff(state, args);
}

function parseUnifiedArgs(args: readonly string[]): { leftRev: string; rightRev: string; path: string } | undefined {
  if (args.length !== 5 && args.length !== 6) return undefined;
  if (args[1] !== "-U0" && args[1] !== "--unified=0") return undefined;
  if (args.length === 6) {
    if (args[2] !== "--no-renames" && args[2] !== "--no-ext-diff") return undefined;
  }
  const offset = args.length === 5 ? 2 : 3;
  const range = parseDiffRange(args[offset] as string);
  if (range === undefined) return undefined;
  if (args[offset + 1] !== "--") return undefined;
  if (!isSafeRepoPath(args[offset + 2])) return undefined;
  return { leftRev: range[0], rightRev: range[1], path: args[offset + 2] as string };
}

async function handleDiff(state: ForgeGitState, args: readonly string[]): Promise<{ code: number; stdout: string }> {
  if (args[1] === "--name-only") return nameOnlyDiff(state, args);
  if (args[1] === "--name-status") {
    if (args.length !== 5) return unsupportedDiff(state, args);
    if (args[2] !== "-z") return unsupportedDiff(state, args);
    if (args[3] !== "-M") return unsupportedDiff(state, args);
    if (parseDiffRange(args[4] as string) === undefined) return unsupportedDiff(state, args);
    return { code: 0, stdout: formatNameStatusZ(state.renamedPaths) };
  }
  const unified = parseUnifiedArgs(args);
  if (unified === undefined) return unsupportedDiff(state, args);
  const [before, after] = await Promise.all([
    readForgeBlob(state, unified.leftRev, unified.path),
    readForgeBlob(state, unified.rightRev, unified.path),
  ]);
  return { code: 0, stdout: formatChangedSpan(before, after) };
}

async function handleShow(state: ForgeGitState, spec: string): Promise<{ code: number; stdout: string }> {
  const colon = spec.indexOf(":");
  const rev = spec.slice(0, colon);
  const path = spec.slice(colon + 1);
  const content = await readForgeBlob(state, rev, path);
  return content === undefined ? { code: 1, stdout: "" } : { code: 0, stdout: content };
}

async function handleMergeBase(
  state: ForgeGitState,
  baseRev: string,
  headRev: string,
): Promise<{ code: number; stdout: string }> {
  try {
    const compare = asObject(
      await gh<unknown>(
        state.context,
        ["api", `repos/${state.context.repo}/compare/${baseRev}...${headRev}`],
        "the PR merge-base",
      ),
    );
    const sha = asObject(compare?.merge_base_commit)?.sha;
    if (!isCommitSha(sha)) {
      state.fatalError ??= new ToolFailure("cannot parse the PR merge-base");
      return { code: 1, stdout: "" };
    }
    return { code: 0, stdout: `${sha}\n` };
  } catch (error) {
    state.fatalError ??= error;
    return { code: 1, stdout: "" };
  }
}

async function runForgeGit(state: ForgeGitState, args: readonly string[]): Promise<{ code: number; stdout: string }> {
  const sub = args[0];
  if (sub === "ls-tree") return handleLsTree(state, args);
  if (sub === "diff") return handleDiff(state, args);
  if (sub === "show") return handleShow(state, args[1]);
  if (sub === "merge-base") return handleMergeBase(state, args[1], args[2]);
  state.fatalError ??= new ToolFailure(`unsupported forge git subcommand ${String(sub)}`);
  return { code: 1, stdout: "" };
}

export function createForgeGitHost(state: ForgeGitState): ExecHost {
  class ForgeGitCommand {
    private readonly args: readonly string[];
    constructor(_program: string, options: { args: string[] }) {
      this.args = options.args;
    }
    spawn() {
      const pending = runForgeGit(state, this.args);
      return {
        pid: 1,
        stdout: { [Symbol.asyncIterator]: () => stdoutBytes(pending) } as unknown as ReadableStream<Uint8Array>,
        stderr: new Blob([]).stream(),
        status: pending.then((result) => ({ code: result.code, signal: null })),
        kill() {},
      };
    }
  }
  return {
    Command: ForgeGitCommand as unknown as ExecHost["Command"],
    kill() {},
    cwd: state.context.host.cwd,
  };
}

function formatFinding(file: string | undefined, message: string): string {
  return file ? `condition 5: ${file}: ${message}` : `condition 5: ${message}`;
}

async function fetchPullChangedFiles(
  context: ForgeContext,
  prNumber: string,
  expectedChangedFiles: number | undefined,
): Promise<{ changedFiles: string[]; renamedPaths: Map<string, string>; truncationReasons: string[] }> {
  const rawPages = await gh<unknown>(
    context,
    ["api", "--paginate", "--slurp", `repos/${context.repo}/pulls/${prNumber}/files?per_page=100`],
    `PR #${prNumber}'s files`,
    { maxBytes: PAGINATED_MAX_BYTES },
  );
  return parsePullFiles(rawPages, prNumber, expectedChangedFiles);
}

function buildForgeTreeView(
  state: ForgeGitState,
  rev: string,
  tree: ReadonlyMap<string, ForgeTreeEntry>,
): RevisionTreeView {
  return {
    entries: tree,
    readBlob: (path) => readForgeBlob(state, rev, path),
  };
}

export async function evaluateForgePathPolicy(input: ForgePathPolicyInput): Promise<ForgePathPolicyOutcome> {
  const { changedFiles, renamedPaths, truncationReasons } = await fetchPullChangedFiles(
    input.context,
    input.prNumber,
    input.expectedChangedFiles,
  );
  const reasons = [...truncationReasons];

  const [baseTree, headTree] = await Promise.all([
    fetchForgeTree(input.context, input.baseSha, "base"),
    fetchForgeTree(input.context, input.headSha, "head"),
  ]);
  if (baseTree.status === "truncated") reasons.push(baseTree.reason);
  if (headTree.status === "truncated") reasons.push(headTree.reason);
  if (baseTree.status !== "ok" || headTree.status !== "ok") {
    if (hasVersionBumpDeclarationCandidate(input.prBody ?? "")) {
      reasons.push("condition 8: cannot recompute version-bump transition from truncated forge Git tree");
    }
    return { reasons: [...new Set(reasons)], changedFiles };
  }

  const state: ForgeGitState = {
    context: input.context,
    trees: new Map([
      [input.baseSha, baseTree.entries],
      [input.headSha, headTree.entries],
    ]),
    blobs: new Map(),
    changedFiles,
    renamedPaths,
  };
  const forgeHost = createForgeGitHost(state);
  const target = { host: forgeHost, env: input.context.env };

  let ticketKind: TicketKind | undefined;
  let ticketPath: string | undefined;
  let broughtTicket: boolean | undefined;

  if (input.prKind === "ticket") {
    const trace = await resolveTicketTraceability({
      cwd: input.context.cwd,
      branch: input.branch,
      baseSha: input.baseSha,
      candidateSha: input.headSha,
      ticketTemplate: input.config.branches?.ticket,
      trackerRoot: input.config.tracker?.root,
      target,
    });
    if (state.truncationReason) reasons.push(state.truncationReason);
    if (trace.ok) {
      ticketKind = trace.resolution.kind;
      ticketPath = trace.resolution.ticket;
      broughtTicket = trace.resolution.brought;
    } else {
      for (const err of trace.errors) reasons.push(`condition 5: ${err}`);
    }
  }

  const policy = await evaluatePathPolicy({
    cwd: input.context.cwd,
    baseSha: input.baseSha,
    candidateSha: input.headSha,
    branch: input.branch,
    config: input.config,
    ticketKind,
    ticketPath,
    broughtTicket,
    target,
  });
  if (state.fatalError !== undefined) throw state.fatalError;
  for (const finding of policy.findings) {
    reasons.push(formatFinding(finding.file, finding.message));
  }

  const declaration = parseVersionBumpDeclaration(input.prBody ?? "");
  const versionTransition = await evaluateReleaseVersionTransition({
    base: buildForgeTreeView(state, input.baseSha, baseTree.entries),
    head: buildForgeTreeView(state, input.headSha, headTree.entries),
    declaration,
  });
  if (state.fatalError !== undefined) throw state.fatalError;

  return {
    reasons: [...new Set(reasons)],
    changedFiles,
    ticketKind,
    ticketPath,
    broughtTicket,
    versionTransition,
  };
}
