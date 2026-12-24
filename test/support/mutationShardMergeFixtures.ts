import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync as copyDirectorySync,
  existsSync,
  lstatSync,
  mkdtempSync as makeTempDirectorySync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync as readSymlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect } from "vitest";
import { type RunResult, run } from "../../src/cli.ts";
import type { ExecHost } from "../../src/exec.ts";
import { canonicalProfileHash, type ExecutionProfile } from "../../src/gates/executionProfiles.ts";
import { type MutationShardPartition, partitionMutationCorpus } from "../../src/gates/mutationShard.ts";
import type { NightlyMergeOutcome } from "../../src/gates/mutationShardMerge.ts";
import { readSchema, validateSchema } from "../../src/schema.ts";
import { configTemplate } from "../../src/templates/config.ts";
import { nodeHost } from "./execHost.ts";

export const tempDirs: string[] = [];

export const BASE_SHA = "1".repeat(40);
export const HEAD_SHA = "2".repeat(40);
export const FIXED_NOW_MS = Date.parse("2026-12-21T12:00:00.000Z");
export const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_AUTHOR_NAME: "tester",
  GIT_AUTHOR_EMAIL: "tester@example.com",
  GIT_COMMITTER_NAME: "tester",
  GIT_COMMITTER_EMAIL: "tester@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

export const CRITICAL_CASES = [
  { id: "policy-selection-and-result-completeness", module: "src/a.ts", case: "test/c1.test.ts", runner: "vitest" },
  { id: "hbm-artifact-identity-and-receipt-safety", module: "src/a.ts", case: "test/c2.test.ts", runner: "vitest" },
  { id: "policy-preflight-and-tool-routing", module: "src/a.ts", case: "test/c3.test.ts", runner: "vitest" },
  { id: "coverage-inventory-and-floor-safety", module: "src/a.ts", case: "test/c4.test.ts", runner: "vitest" },
  { id: "duplication-and-mutation-evidence", module: "src/a.ts", case: "test/c5.test.ts", runner: "vitest" },
  { id: "protected-path-and-traceability-policy", module: "src/a.ts", case: "test/c6.test.ts", runner: "vitest" },
  { id: "approval-and-credential-boundaries", module: "src/a.ts", case: "test/c7.test.ts", runner: "vitest" },
  { id: "path-and-process-safety", module: "src/a.ts", case: "test/c8.test.ts", runner: "vitest" },
];

export const RUNTIME_BIN_SHA: Record<string, string> = {
  "darwin-arm64": "1".repeat(64),
  "linux-x64": "2".repeat(64),
  "linux-arm64": "3".repeat(64),
};
export const RUNTIME_CONFIG_SHA = "4".repeat(64);
export const DENORT_BINARY_SHA = "5".repeat(64);
export const SUPERMAN_BINARY_SHA = "6".repeat(64);
export const SUPERMAN_RECIPE_SHA = "7".repeat(64);
const ARCHIVE_SHA = "8".repeat(64);

export function toolAssetsDocument(): Record<string, unknown> {
  const denortEntries = Object.fromEntries(
    ["darwin-arm64", "linux-x64", "linux-arm64"].map((platform) => [
      platform,
      {
        url: `https://github.com/denoland/deno/releases/download/v2.9.9/denort-${platform}.zip`,
        sha256: ARCHIVE_SHA,
        binarySha256: DENORT_BINARY_SHA,
        status: "accepted",
        approval: "gate1#1",
      },
    ]),
  );
  const supermanEntries = Object.fromEntries(
    ["darwin-arm64", "linux-x64", "linux-arm64"].map((platform) => [
      platform,
      {
        url: `https://github.com/r3dlex/superman/releases/download/v0.1.0/superman-${platform}.zip`,
        sha256: ARCHIVE_SHA,
        binarySha256: SUPERMAN_BINARY_SHA,
        buildRecipeSha256: SUPERMAN_RECIPE_SHA,
        status: "accepted",
        approval: "gate1#1",
      },
    ]),
  );
  return {
    deno: {
      version: "2.9.9",
      status: "accepted",
      approval: "gate1#1",
      entrypoint: "src/main.ts",
      digests: [
        { name: "runtime-config", path: ".superman/deno-bootstrap/runtime-config.json", sha256: RUNTIME_CONFIG_SHA },
      ],
      ...Object.fromEntries(
        ["darwin-arm64", "linux-x64", "linux-arm64"].map((platform) => [
          platform,
          {
            url: `https://github.com/denoland/deno/releases/download/v2.9.9/deno-${platform}.zip`,
            sha256: ARCHIVE_SHA,
            binarySha256: RUNTIME_BIN_SHA[platform],
            status: "accepted",
            approval: "gate1#1",
          },
        ]),
      ),
    },
    denort: { version: "2.9.9", status: "accepted", approval: "gate1#1", ...denortEntries },
    superman: { version: "0.1.0", status: "accepted", approval: "gate1#1", ...supermanEntries },
  };
}

const DEFAULT_SOURCES: Record<string, string> = {
  "src/a.ts": "export const a = 1;\nexport const aa = 2;\nexport const aaa = 3;\n",
  "src/b.ts": "export const b = 2;\nexport const bb = 3;\n",
  "src/c.ts": "export const c = 3;\nexport const cc = 4;\n",
  "src/d.ts": "export const d = 4;\nexport const dd = 5;\n",
  "src/e.ts": "export const e = 5;\n",
  "src/f.ts": "export const f = 6;\n",
  "src/x.test.ts": "export const x = 0;\n",
};

export type ShardCounts = {
  Killed: number;
  Survived: number;
  NoCoverage: number;
  Timeout: number;
  CompileError: number;
  RuntimeError: number;
  Ignored: number;
  Pending: number;
  excluded: number;
  totalMutants: number;
};

const DEFAULT_COUNTS: ShardCounts[] = [
  {
    Killed: 3,
    Survived: 1,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 1,
    totalMutants: 4,
  },
  {
    Killed: 4,
    Survived: 0,
    NoCoverage: 1,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 0,
    totalMutants: 5,
  },
  {
    Killed: 2,
    Survived: 1,
    NoCoverage: 0,
    Timeout: 1,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 2,
    totalMutants: 4,
  },
  {
    Killed: 2,
    Survived: 0,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 0,
    totalMutants: 2,
  },
  {
    Killed: 3,
    Survived: 1,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 1,
    totalMutants: 4,
  },
  {
    Killed: 1,
    Survived: 0,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 0,
    totalMutants: 1,
  },
];

export type ProfileFixture = { profile: ExecutionProfile; runnerId: number; runnerName: string };

function makeProfile(leg: "darwin-arm64" | "linux-x64" | "linux-arm64"): ProfileFixture {
  const platform = leg === "darwin-arm64" ? "macos-arm64" : leg;
  const os = leg === "darwin-arm64" ? "macos" : "linux";
  const arch = leg === "linux-x64" ? "x64" : "arm64";
  const runsOn =
    leg === "darwin-arm64"
      ? ["self-hosted", "macOS", "ARM64"]
      : leg === "linux-x64"
        ? ["self-hosted", "Linux", "X64"]
        : ["self-hosted", "Linux", "ARM64"];
  const runnerId = leg === "darwin-arm64" ? 201 : leg === "linux-x64" ? 202 : 203;
  const runnerName = `runner-${leg}`;
  const base: Omit<ExecutionProfile, "profileHash"> = {
    id: `${leg}-shard`,
    platform,
    runnerGroup: "default",
    runsOn,
    trustProfile: "nightly-shard",
    available: true,
    environmentKind: "existing-native",
    jobs: ["nightly-g6-shard"],
    os,
    arch,
    runnerGroupId: 1,
    approvedRunners: [{ id: runnerId, name: runnerName }],
    nativeInventory: {
      recordedAt: "2026-12-20T00:00:00Z",
      host: `fixture-${leg}`,
      runnerVersion: "2.334.0",
    },
    access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
  };
  return { profile: { ...base, profileHash: canonicalProfileHash(base) }, runnerId, runnerName };
}

export type Fixture = {
  cwd: string;
  sha: string;
  k: number;
  scopeFiles: string[];
  sizes: Map<string, number>;
  partition: MutationShardPartition;
  profiles: Record<string, ProfileFixture>;
  targetEnv: Record<string, string | undefined>;
};

type FixtureOptions = {
  k?: number;
  ratchetFloor?: number;
  omitRatchet?: boolean;
  malformedRatchet?: boolean;
  temporalFiles?: string[];
  sourceFiles?: Record<string, string>;
  scopePatterns?: string[];
};

const DARWIN_CLT_GIT = "/Library/Developer/CommandLineTools/usr/bin/git";
const IS_DARWIN_WITH_CLT_GIT = process.platform === "darwin" && existsSync(DARWIN_CLT_GIT);
const HEX_OID_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const SHA1_OID_RE = /^[a-f0-9]{40}$/u;
const REAL_ROOT_BYTES = Buffer.from("__SUPERMAN_MERGE_FIXTURE_REAL_ROOT__", "utf8");
const RAW_ROOT_BYTES = Buffer.from("__SUPERMAN_MERGE_FIXTURE_RAW_ROOT__", "utf8");
const MAX_CACHED_GIT_BYTES = 4 * 1024 * 1024;
const MAX_CAT_FILE_SESSIONS = 8;
const MAX_SCRIPT_HASH_BYTES = 16_384;
const MAX_WORKTREE_FILES = 500;
const MAX_WORKTREE_FILE_BYTES = 1_048_576;
const SAFE_GLOBAL_GIT_FLAGS = new Set(["--literal-pathspecs", "--no-pager", "--no-optional-locks"]);
const SAFE_INDEX_LS_FILES_FLAGS = new Set(["-z", "-s", "--stage", "--cached", "-c"]);
const SAFE_LS_TREE_FLAGS = new Set(["-r", "-l", "--long", "-z", "--name-only", "-t", "-d"]);
const CUSTOM_OBJECT_GIT_ENV_KEYS = new Set([
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_REPLACE_REF_BASE",
  "GIT_NAMESPACE",
]);
const CAT_FILE_HEADER_RE = /^([0-9a-f]{40}) (blob|commit|tree|tag) (\d+)$/u;
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "rev-parse",
  "ls-files",
  "ls-tree",
  "show",
  "symbolic-ref",
  "status",
  "rev-list",
  "merge-base",
  "diff",
  "cat-file",
]);

type GitCommandOptions = {
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  clearEnv?: boolean;
  stdin?: "null" | "piped";
  detached?: boolean;
};

type CachedGitAnswer = {
  code: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
};

type PendingGitAnswer = {
  code: number;
  signal: string | null;
  stdout: Uint8Array;
  stderr: Uint8Array;
  tokenized: boolean;
};

type GitLayoutSummary = {
  digest: string;
  valid: boolean;
};

type GitIndexSummary = {
  logicalDigest: string;
  pathsDigest: string;
  trackedPaths: string[];
  parsedV2: boolean;
};

type ParsedGitCommand = {
  globalFlags: string[];
  subcommand: string;
  subArgs: string[];
};

type WorktreeWalkState = {
  root: string;
  skipSupermanCi: boolean;
  hash: ReturnType<typeof createHash>;
  files: number;
};

type CatFileReply = {
  oid: string;
  kind: string;
  payload: Uint8Array;
};

type CatFileChannel = {
  closed: boolean;
  buffer: Buffer;
  onData?: () => void;
};

type CatFileSession = {
  gitBin: string;
  layoutDigest: string;
  ask: (spec: string) => Promise<CatFileReply | undefined>;
  stop: () => void;
};

const templateDirs = new Set<string>();
const cachedRepoTemplates = new Map<string, { dir: string; meta: unknown }>();
const gitAnswerMemory = new Map<string, CachedGitAnswer>();
const fakeGitPassthroughs = new Map<string, { matches: readonly string[]; fallbackPath: string }>();
const catFileSessions = new Map<string, CatFileSession>();
let templateCleanupRegistered = false;
let sharedRememberingHost: ExecHost | undefined;

export function registerFakeGitPassthrough(scriptPath: string, matches: readonly string[], fallbackPath: string): void {
  fakeGitPassthroughs.set(scriptPath, { matches, fallbackPath });
}

function closeAllCatFileSessions(): void {
  for (const session of catFileSessions.values()) session.stop();
  catFileSessions.clear();
}

function resolveGitOnPath(searchPath: string): string | undefined {
  for (const directory of searchPath.split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, "git");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function directGitBinary(searchPath = process.env.PATH ?? ""): string {
  const resolved = resolveGitOnPath(searchPath);
  if (resolved === "/usr/bin/git" && IS_DARWIN_WITH_CLT_GIT) {
    return DARWIN_CLT_GIT;
  }
  return resolved ?? "git";
}

export function execFixtureGit(cwd: string, args: readonly string[]): string {
  return execFileSync(
    directGitBinary(),
    ["-c", "gc.auto=0", "-c", "maintenance.auto=0", "-c", "core.fsync=none", ...args],
    { cwd, encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function resolveDiskHeadOid(dotGit: string): string | undefined {
  try {
    const rawHead = readFileSync(join(dotGit, "HEAD"), "utf8").trim();
    if (HEX_OID_RE.test(rawHead)) return rawHead;
    if (rawHead.startsWith("ref: ")) {
      const target = readFileSync(join(dotGit, rawHead.slice(5).trim()), "utf8").trim();
      if (HEX_OID_RE.test(target)) return target;
    }
  } catch {}
  return undefined;
}

export function readCommittedHead(cwd: string): string {
  return resolveDiskHeadOid(join(cwd, ".git")) ?? execFixtureGit(cwd, ["rev-parse", "HEAD"]);
}

function ensureTemplateCleanup(): void {
  if (templateCleanupRegistered) return;
  templateCleanupRegistered = true;
  process.once("exit", () => {
    closeAllCatFileSessions();
    for (const dir of templateDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
    templateDirs.clear();
    cachedRepoTemplates.clear();
  });
}

export function getOrBuildGitTemplate<T>(key: string, build: (dir: string) => T): { dir: string; meta: T } {
  ensureTemplateCleanup();
  const existing = cachedRepoTemplates.get(key);
  if (existing && existsSync(existing.dir)) {
    return { dir: existing.dir, meta: existing.meta as T };
  }
  const dir = makeTempDirectorySync(join(tmpdir(), "superman-merge-tpl-"));
  templateDirs.add(dir);
  const meta = build(dir);
  cachedRepoTemplates.set(key, { dir, meta });
  return { dir, meta };
}

export function cloneCachedGitRepo<T>(
  prefix: string,
  key: string,
  build: (dir: string) => T,
): { cwd: string; meta: T } {
  const template = getOrBuildGitTemplate(key, build);
  const cwd = makeTempDirectorySync(join(tmpdir(), prefix));
  tempDirs.push(cwd);
  copyDirectorySync(template.dir, cwd, { recursive: true });
  return { cwd, meta: template.meta };
}

function parseDircV2Entries(
  buf: Buffer,
  count: number,
): { logicalDigest: string; pathsDigest: string; trackedPaths: string[] } | undefined {
  const logical = createHash("sha256").update(`v2:${String(count)}\0`);
  const pathsOnly = createHash("sha256").update(`v2p:${String(count)}\0`);
  const trackedPaths: string[] = [];
  const limit = buf.length - 20;
  let offset = 12;
  for (let i = 0; i < count; i += 1) {
    if (offset + 63 > limit) return undefined;
    const mode = buf.readUInt32BE(offset + 24);
    const flags = buf.readUInt16BE(offset + 60);
    if ((flags & 0x4000) !== 0) return undefined;
    const nul = buf.indexOf(0, offset + 62);
    if (nul < 0 || nul >= limit) return undefined;
    const oid = buf.subarray(offset + 40, offset + 60);
    const rawPath = buf.subarray(offset + 62, nul);
    const stageFlags = flags & 0xb000;
    logical
      .update(`${String(mode)}:${String(stageFlags)}:`)
      .update(oid)
      .update(":")
      .update(rawPath)
      .update("\0");
    pathsOnly
      .update(`${String(stageFlags)}:`)
      .update(rawPath)
      .update("\0");
    trackedPaths.push(rawPath.toString("utf8"));
    offset += (nul - offset + 8) & ~7;
  }
  return offset <= limit
    ? { logicalDigest: logical.digest("hex"), pathsDigest: pathsOnly.digest("hex"), trackedPaths }
    : undefined;
}

function inspectGitIndex(dotGit: string): GitIndexSummary {
  const indexPath = join(dotGit, "index");
  const stat = lstatSync(indexPath, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    const kind = stat ? `nonfile:${String(stat.mode)}` : "missing";
    return { logicalDigest: kind, pathsDigest: kind, trackedPaths: [], parsedV2: false };
  }
  const buf = readFileSync(indexPath);
  if (buf.length >= 32 && buf.subarray(0, 4).toString("ascii") === "DIRC" && buf.readUInt32BE(4) === 2) {
    const trailer = buf.subarray(buf.length - 20);
    const actual = createHash("sha1")
      .update(buf.subarray(0, buf.length - 20))
      .digest();
    if (actual.equals(trailer)) {
      const parsed = parseDircV2Entries(buf, buf.readUInt32BE(8));
      if (parsed) return { ...parsed, parsedV2: true };
    }
  }
  const raw = createHash("sha256").update("raw:").update(buf).digest("hex");
  return { logicalDigest: raw, pathsDigest: raw, trackedPaths: [], parsedV2: false };
}

function hashFileState(hash: ReturnType<typeof createHash>, label: string, filePath: string): void {
  const stat = lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) {
    hash.update(`none:${label}\0`);
    return;
  }
  if (stat.isSymbolicLink()) {
    hash.update(`link:${label}:${readSymlinkSync(filePath)}\0`);
    return;
  }
  if (!stat.isFile()) {
    hash.update(`other:${label}:${String(stat.mode)}\0`);
    return;
  }
  hash.update(`file:${label}:${String(stat.size)}\0`);
  hash.update(readFileSync(filePath));
  hash.update("\0");
}

function walkGitSubdir(
  hash: ReturnType<typeof createHash>,
  baseDir: string,
  relDir: string,
  includeBytes: boolean,
): void {
  const dirPath = relDir ? join(baseDir, relDir) : baseDir;
  const dirStat = lstatSync(dirPath, { throwIfNoEntry: false });
  if (!dirStat?.isDirectory()) {
    hash.update(`nodir:${relDir}\0`);
    return;
  }
  for (const name of readdirSync(dirPath).sort()) {
    const rel = relDir ? `${relDir}/${name}` : name;
    const full = join(baseDir, rel);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      hash.update(`dir:${rel}\0`);
      walkGitSubdir(hash, baseDir, rel, includeBytes);
    } else if (includeBytes) {
      hashFileState(hash, rel, full);
    } else {
      hash.update(`entry:${rel}:${String(stat?.mode ?? 0)}:${String(stat?.size ?? -1)}\0`);
    }
  }
}

function inspectGitLayout(dotGit: string): GitLayoutSummary {
  const hash = createHash("sha256");
  const headPath = join(dotGit, "HEAD");
  const headStat = lstatSync(headPath, { throwIfNoEntry: false });
  const headText = headStat?.isFile() ? readFileSync(headPath, "utf8").trim() : "";
  const validHead = headText.startsWith("ref: refs/") || HEX_OID_RE.test(headText);
  hash.update(`headValid:${String(validHead)}\0`);
  if (!validHead) hashFileState(hash, "HEAD", headPath);
  const hasObjects = Boolean(lstatSync(join(dotGit, "objects"), { throwIfNoEntry: false })?.isDirectory());
  const hasRefs = Boolean(lstatSync(join(dotGit, "refs"), { throwIfNoEntry: false })?.isDirectory());
  hash.update(`dirs:${String(hasObjects)}:${String(hasRefs)}\0`);
  hashFileState(hash, "config", join(dotGit, "config"));
  hashFileState(hash, "commondir", join(dotGit, "commondir"));
  return { digest: hash.digest("hex"), valid: validHead && hasObjects && hasRefs };
}

function computeFullGitStateDigest(dotGit: string, layoutDigest: string, indexSummary: GitIndexSummary): string {
  const hash = createHash("sha256").update(`${layoutDigest}\0${indexSummary.logicalDigest}\0`);
  hashFileState(hash, "HEAD", join(dotGit, "HEAD"));
  hashFileState(hash, "MERGE_HEAD", join(dotGit, "MERGE_HEAD"));
  hashFileState(hash, "packed-refs", join(dotGit, "packed-refs"));
  hashFileState(hash, "exclude", join(dotGit, "info", "exclude"));
  walkGitSubdir(hash, join(dotGit, "refs"), "", true);
  walkGitSubdir(hash, join(dotGit, "objects"), "", false);
  return hash.digest("hex");
}

function extractLsTreeOid(subArgs: readonly string[]): string[] | undefined {
  const positionals: string[] = [];
  for (const token of subArgs) {
    if (token === "--") break;
    if (token.startsWith("-")) {
      if (!SAFE_LS_TREE_FLAGS.has(token)) return undefined;
      continue;
    }
    positionals.push(token);
  }
  return positionals.length === 1 && SHA1_OID_RE.test(positionals[0] as string) ? positionals : undefined;
}

function collectPositionalsBeforeDashDash(subArgs: readonly string[]): string[] {
  const positionals: string[] = [];
  for (const token of subArgs) {
    if (token === "--") break;
    if (!token.startsWith("-")) positionals.push(token);
  }
  return positionals;
}

function extractTwoShaDiffOids(subArgs: readonly string[]): string[] | undefined {
  if (
    subArgs.includes("--cached") ||
    subArgs.includes("--staged") ||
    subArgs.includes("--ext-diff") ||
    subArgs.includes("--textconv")
  ) {
    return undefined;
  }
  const positionals = collectPositionalsBeforeDashDash(subArgs);
  return positionals.length === 2 && positionals.every((item) => SHA1_OID_RE.test(item)) ? positionals : undefined;
}

function extractShowBlobOid(subArgs: readonly string[]): string[] | undefined {
  if (subArgs.length !== 1) return undefined;
  const spec = subArgs[0] as string;
  const colon = spec.indexOf(":");
  const oid = colon > 0 ? spec.slice(0, colon) : "";
  return SHA1_OID_RE.test(oid) ? [oid] : undefined;
}

function extractRevParseVerifyOid(subArgs: readonly string[]): string[] | undefined {
  if (subArgs.length !== 3 || subArgs[0] !== "--verify" || subArgs[1] !== "--end-of-options") return undefined;
  const spec = subArgs[2] as string;
  const oid = spec.endsWith("^{commit}") ? spec.slice(0, -9) : "";
  return SHA1_OID_RE.test(oid) ? [oid] : undefined;
}

function extractRevListSingleOid(subArgs: readonly string[]): string[] | undefined {
  const ok = subArgs.length === 4 && subArgs[0] === "--parents" && subArgs[1] === "-n" && subArgs[2] === "1";
  return ok && SHA1_OID_RE.test(subArgs[3] as string) ? [subArgs[3] as string] : undefined;
}

function extractLooseOidCandidates(subcommand: string, subArgs: readonly string[]): string[] | undefined {
  if (subcommand === "show") return extractShowBlobOid(subArgs);
  if (subcommand === "ls-tree") return extractLsTreeOid(subArgs);
  if (subcommand === "diff") return extractTwoShaDiffOids(subArgs);
  if (subcommand === "rev-list") return extractRevListSingleOid(subArgs);
  if (subcommand === "rev-parse") return extractRevParseVerifyOid(subArgs);
  if (subcommand === "merge-base" && subArgs.length === 2) {
    return SHA1_OID_RE.test(subArgs[0] as string) && SHA1_OID_RE.test(subArgs[1] as string) ? [...subArgs] : undefined;
  }
  return undefined;
}

function resolveLooseCommitsScope(
  dotGit: string,
  layoutDigest: string,
  subcommand: string,
  subArgs: readonly string[],
): string | undefined {
  if (
    existsSync(join(dotGit, "shallow")) ||
    existsSync(join(dotGit, "info", "grafts")) ||
    existsSync(join(dotGit, "refs", "replace"))
  ) {
    return undefined;
  }
  const oids = extractLooseOidCandidates(subcommand, subArgs);
  if (!oids) return undefined;
  const allPresent = oids.every((oid) => existsSync(join(dotGit, "objects", oid.slice(0, 2), oid.slice(2))));
  return allPresent ? `loose:${layoutDigest}:${oids.join(",")}` : undefined;
}

function isTwoHexOidDiff(subArgs: readonly string[]): boolean {
  if (subArgs.includes("--cached") || subArgs.includes("--staged")) return false;
  const positionals = collectPositionalsBeforeDashDash(subArgs);
  return positionals.length === 2 && positionals.every((item) => HEX_OID_RE.test(item));
}

function isIndexOnlyLsFiles(subArgs: readonly string[]): boolean {
  for (const token of subArgs) {
    if (token === "--") break;
    if (token.startsWith("-") && !SAFE_INDEX_LS_FILES_FLAGS.has(token)) return false;
  }
  return true;
}

function needsWorktreeScan(subcommand: string, subArgs: readonly string[]): boolean {
  if (subcommand === "status") return true;
  if (subcommand === "diff") return !isTwoHexOidDiff(subArgs);
  if (subcommand === "ls-files") return !isIndexOnlyLsFiles(subArgs);
  return false;
}

function hashWorktreeEntry(relDir: string, name: string, state: WorktreeWalkState): boolean {
  if (!relDir && name === ".git") return true;
  const rel = relDir ? `${relDir}/${name}` : name;
  const full = join(state.root, rel);
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isDirectory()) {
    if (!relDir && name === ".superman-ci" && state.skipSupermanCi) {
      state.hash.update("skip:.superman-ci\0");
      return true;
    }
    state.hash.update(`d:${rel}\0`);
    return walkWorktreeDir(rel, state);
  }
  state.files += 1;
  if (state.files > MAX_WORKTREE_FILES) return false;
  if (stat.isSymbolicLink()) {
    state.hash.update(`l:${rel}:${readSymlinkSync(full)}\0`);
    return true;
  }
  if (!stat.isFile()) {
    state.hash.update(`o:${rel}:${String(stat.mode)}\0`);
    return true;
  }
  if (stat.size > MAX_WORKTREE_FILE_BYTES) return false;
  state.hash.update(`f:${rel}:${String(stat.mode & 0o111)}:${String(stat.size)}\0`);
  state.hash.update(readFileSync(full));
  state.hash.update("\0");
  return true;
}

function walkWorktreeDir(relDir: string, state: WorktreeWalkState): boolean {
  const dir = relDir ? join(state.root, relDir) : state.root;
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return false;
  }
  for (const name of entries) {
    try {
      if (!hashWorktreeEntry(relDir, name, state)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function computeWorktreeDigest(
  realCwd: string,
  dotGit: string,
  indexSummary: GitIndexSummary,
  args: readonly string[],
): string | undefined {
  const excludePath = join(dotGit, "info", "exclude");
  const excludeStat = lstatSync(excludePath, { throwIfNoEntry: false });
  const excludeText = excludeStat?.isFile() ? readFileSync(excludePath, "utf8") : "";
  const ignoresCi = excludeText.split(/\r?\n/u).includes(".superman-ci/");
  const requestsIgnored = args.some((arg) => arg.startsWith("--ignored"));
  const trackedInCi =
    !indexSummary.parsedV2 ||
    indexSummary.trackedPaths.some((path) => path === ".superman-ci" || path.startsWith(".superman-ci/"));
  const state: WorktreeWalkState = {
    root: realCwd,
    skipSupermanCi: ignoresCi && !trackedInCi && !requestsIgnored,
    hash: createHash("sha256"),
    files: 0,
  };
  return walkWorktreeDir("", state) ? state.hash.digest("hex") : undefined;
}

function parseCacheableGitCommand(args: readonly string[]): ParsedGitCommand | undefined {
  const globalFlags: string[] = [];
  let cursor = 0;
  while (cursor < args.length && SAFE_GLOBAL_GIT_FLAGS.has(args[cursor] as string)) {
    globalFlags.push(args[cursor] as string);
    cursor += 1;
  }
  const subcommand = args[cursor];
  if (!subcommand || subcommand.startsWith("-") || !READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) {
    return undefined;
  }
  return { globalFlags, subcommand, subArgs: args.slice(cursor + 1) };
}

function effectiveCommandEnv(options: GitCommandOptions): Record<string, string | undefined> {
  return options.clearEnv ? (options.env ?? {}) : { ...process.env, ...options.env };
}

function hasCustomGitEnvOverride(effective: Record<string, string | undefined>): boolean {
  if (effective.GIT_WORK_TREE !== undefined || effective.GIT_INDEX_FILE !== undefined) return true;
  for (const key of CUSTOM_OBJECT_GIT_ENV_KEYS) {
    if (effective[key] !== undefined) return true;
  }
  return false;
}

function buildGitEnvDigest(effective: Record<string, string | undefined>): string {
  const pairs: string[] = [];
  for (const key of Object.keys(effective).sort()) {
    const value = effective[key];
    if (value === undefined) continue;
    if (key.startsWith("GIT_")) {
      pairs.push(`${key}=${value}`);
    } else if ((key === "HOME" || key === "XDG_CONFIG_HOME") && effective.GIT_CONFIG_GLOBAL !== "/dev/null") {
      pairs.push(`${key}=${value}`);
    }
  }
  return createHash("sha256").update(pairs.join("\0")).digest("hex");
}

function resolveGitExeIdentity(executable: string): string | undefined {
  const stat = lstatSync(executable, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.isFile() && stat.size <= MAX_SCRIPT_HASH_BYTES) {
    const digest = createHash("sha256").update(readFileSync(executable)).digest("hex");
    return `script:${digest}`;
  }
  return `bin:${executable}:${String(stat.dev)}:${String(stat.ino)}:${String(stat.size)}:${String(stat.mtimeMs)}`;
}

function isTopologyRevParse(parsed: ParsedGitCommand, dotGit: string): boolean {
  if (parsed.globalFlags.length > 0 || parsed.subcommand !== "rev-parse") return false;
  if (existsSync(join(dotGit, "commondir"))) return false;
  const sub = parsed.subArgs;
  if (sub.length === 1 && sub[0] === "--show-toplevel") return true;
  return (
    sub.length === 3 && sub[0] === "--absolute-git-dir" && sub[1] === "--git-common-dir" && sub[2] === "--show-toplevel"
  );
}

function isPathsOnlyLsFiles(parsed: ParsedGitCommand, dotGit: string, indexSummary: GitIndexSummary): boolean {
  return (
    indexSummary.parsedV2 &&
    parsed.globalFlags.length === 0 &&
    parsed.subcommand === "ls-files" &&
    parsed.subArgs.length === 1 &&
    parsed.subArgs[0] === "-z" &&
    !existsSync(join(dotGit, "commondir"))
  );
}

function computeRepoScopeKey(
  realCwd: string,
  parsed: ParsedGitCommand,
  args: readonly string[],
): { scopeKey: string; layout: GitLayoutSummary } | undefined {
  const dotGit = join(realCwd, ".git");
  if (!lstatSync(dotGit, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  const layout = inspectGitLayout(dotGit);
  if (isTopologyRevParse(parsed, dotGit)) return { scopeKey: `topo:${layout.digest}`, layout };
  const looseScope = resolveLooseCommitsScope(dotGit, layout.digest, parsed.subcommand, parsed.subArgs);
  if (looseScope) return { scopeKey: looseScope, layout };
  const indexSummary = inspectGitIndex(dotGit);
  if (isPathsOnlyLsFiles(parsed, dotGit, indexSummary)) {
    return { scopeKey: `lsfiles:${layout.digest}:${indexSummary.pathsDigest}`, layout };
  }
  const fullGit = computeFullGitStateDigest(dotGit, layout.digest, indexSummary);
  if (!needsWorktreeScan(parsed.subcommand, parsed.subArgs)) return { scopeKey: `git:${fullGit}`, layout };
  const worktree = computeWorktreeDigest(realCwd, dotGit, indexSummary, args);
  return worktree ? { scopeKey: `wt:${fullGit}:${worktree}`, layout } : undefined;
}

function replaceAllBytes(source: Uint8Array, needle: Uint8Array, replacement: Uint8Array): Uint8Array {
  if (needle.byteLength === 0 || source.byteLength < needle.byteLength) return source;
  const buf = Buffer.from(source.buffer, source.byteOffset, source.byteLength);
  let found = buf.indexOf(needle);
  if (found < 0) return source;
  const chunks: Buffer[] = [];
  let cursor = 0;
  while (found >= 0) {
    if (found > cursor) chunks.push(buf.subarray(cursor, found));
    chunks.push(Buffer.from(replacement.buffer, replacement.byteOffset, replacement.byteLength));
    cursor = found + needle.byteLength;
    found = buf.indexOf(needle, cursor);
  }
  if (cursor < buf.length) chunks.push(buf.subarray(cursor));
  return Uint8Array.from(Buffer.concat(chunks));
}

function tokenizeRootPaths(bytes: Uint8Array, realBytes: Buffer, rawBytes: Buffer): Uint8Array {
  const afterReal = replaceAllBytes(bytes, realBytes, REAL_ROOT_BYTES);
  return rawBytes.equals(realBytes) ? afterReal : replaceAllBytes(afterReal, rawBytes, RAW_ROOT_BYTES);
}

function restoreRootPaths(bytes: Uint8Array, realBytes: Buffer, rawBytes: Buffer): Uint8Array {
  const afterReal = replaceAllBytes(bytes, REAL_ROOT_BYTES, realBytes);
  return replaceAllBytes(afterReal, RAW_ROOT_BYTES, rawBytes);
}

function bytesReadableStream(payload: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (payload.byteLength > 0) controller.enqueue(payload);
      controller.close();
    },
  });
}

function tapChildStream(
  source: ReadableStream<Uint8Array>,
  budget: { bytes: number; aborted: boolean },
): { stream: ReadableStream<Uint8Array>; done: Promise<Buffer[]> } {
  const chunks: Buffer[] = [];
  let finish!: (collected: Buffer[]) => void;
  const done = new Promise<Buffer[]>((resolveDone) => {
    finish = resolveDone;
  });
  const reader = source.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await reader.read();
      if (next.done) {
        controller.close();
        finish(chunks);
        return;
      }
      if (!budget.aborted) {
        budget.bytes += next.value.byteLength;
        if (budget.bytes > MAX_CACHED_GIT_BYTES) {
          budget.aborted = true;
          chunks.length = 0;
        } else {
          chunks.push(Buffer.from(next.value));
        }
      }
      controller.enqueue(next.value);
    },
    async cancel(reason) {
      budget.aborted = true;
      chunks.length = 0;
      finish(chunks);
      await reader.cancel(reason);
    },
  });
  return { stream, done };
}

function parseCatFileFrame(buffer: Buffer): { rest: Buffer; reply: CatFileReply | null } | undefined {
  const lineEnd = buffer.indexOf(10);
  if (lineEnd < 0) return undefined;
  const header = buffer.subarray(0, lineEnd).toString("utf8");
  const matched = CAT_FILE_HEADER_RE.exec(header);
  if (!matched) return { rest: buffer.subarray(lineEnd + 1), reply: null };
  const byteLength = Number(matched[3]);
  const frameEnd = lineEnd + 1 + byteLength + 1;
  if (buffer.length < frameEnd) return undefined;
  const payload = Uint8Array.from(buffer.subarray(lineEnd + 1, lineEnd + 1 + byteLength));
  return { rest: buffer.subarray(frameEnd), reply: { oid: matched[1] as string, kind: matched[2] as string, payload } };
}

function queryCatFileChannel(
  stdin: NodeJS.WritableStream,
  channel: CatFileChannel,
  spec: string,
): Promise<CatFileReply | undefined> {
  if (channel.closed || /[\r\n\0]/u.test(spec)) return Promise.resolve(undefined);
  stdin.write(`${spec}\n`);
  return new Promise((done) => {
    const inspect = () => {
      const parsed = parseCatFileFrame(channel.buffer);
      if (parsed) {
        channel.buffer = parsed.rest;
        channel.onData = undefined;
        done(parsed.reply ?? undefined);
      } else if (channel.closed) {
        channel.onData = undefined;
        done(undefined);
      }
    };
    channel.onData = inspect;
    inspect();
  });
}

function unrefHandle(target: unknown): void {
  if (target && typeof target === "object") {
    (target as { unref?: () => void }).unref?.();
  }
}

function spawnCatFileSession(gitBin: string, realCwd: string, layoutDigest: string): CatFileSession {
  ensureTemplateCleanup();
  const proc = spawn(gitBin, ["cat-file", "--batch"], {
    cwd: realCwd,
    env: { ...GIT_ENV, GIT_OPTIONAL_LOCKS: "0" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  proc.unref();
  unrefHandle(proc.stdin);
  unrefHandle(proc.stdout);
  const channel: CatFileChannel = { closed: false, buffer: Buffer.alloc(0) };
  let queue: Promise<unknown> = Promise.resolve();
  let session!: CatFileSession;
  const stop = () => {
    if (channel.closed) return;
    channel.closed = true;
    if (catFileSessions.get(realCwd) === session) {
      catFileSessions.delete(realCwd);
    }
    try {
      proc.stdin.end();
    } catch {}
    try {
      proc.kill();
    } catch {}
    channel.onData?.();
  };
  proc.stdout.on("data", (chunk: Buffer) => {
    channel.buffer = channel.buffer.length === 0 ? chunk : Buffer.concat([channel.buffer, chunk]);
    channel.onData?.();
  });
  proc.on("close", stop);
  proc.on("error", stop);
  proc.stdin.on("error", stop);
  session = {
    gitBin,
    layoutDigest,
    ask(spec: string) {
      const next = queue.then(() => queryCatFileChannel(proc.stdin, channel, spec));
      queue = next.catch(() => undefined);
      return next;
    },
    stop,
  };
  return session;
}

function getCatFileSession(gitBin: string, realCwd: string, layoutDigest: string): CatFileSession {
  const existing = catFileSessions.get(realCwd);
  if (existing) {
    if (existing.gitBin === gitBin && existing.layoutDigest === layoutDigest) {
      catFileSessions.delete(realCwd);
      catFileSessions.set(realCwd, existing);
      return existing;
    }
    existing.stop();
  }
  while (catFileSessions.size >= MAX_CAT_FILE_SESSIONS) {
    const oldest = catFileSessions.values().next().value;
    if (!oldest) break;
    oldest.stop();
  }
  const session = spawnCatFileSession(gitBin, realCwd, layoutDigest);
  catFileSessions.set(realCwd, session);
  return session;
}

function canUseCatFileBatch(
  resolved: string,
  realCwd: string,
  layout: GitLayoutSummary,
  options: GitCommandOptions,
): boolean {
  if (!layout.valid) return false;
  const systemResolved = resolveGitOnPath(process.env.PATH ?? "");
  if (!systemResolved || resolved !== systemResolved) return false;
  const dotGit = join(realCwd, ".git");
  if (
    existsSync(join(dotGit, "shallow")) ||
    existsSync(join(dotGit, "info", "grafts")) ||
    existsSync(join(dotGit, "refs", "replace"))
  ) {
    return false;
  }
  return !hasCustomGitEnvOverride(effectiveCommandEnv(options));
}

type LsTreeBatchMode = "default" | "long" | "names";

type CatFileQuerySpec =
  | { kind: "object"; spec: string; expectedKind: "blob" | "commit" }
  | { kind: "ls-tree"; commitOid: string; treeMode: LsTreeBatchMode };

type TreeBlobItem = { mode: string; oid: string; path: string };

function parseLsTreeBatchArgs(parsed: ParsedGitCommand): { commitOid: string; treeMode: LsTreeBatchMode } | undefined {
  if (parsed.globalFlags.length > 0 || parsed.subcommand !== "ls-tree") return undefined;
  const sub = parsed.subArgs;
  if (sub.length === 3 && sub[0] === "-r" && sub[1] === "-z" && SHA1_OID_RE.test(sub[2] as string)) {
    return { commitOid: sub[2] as string, treeMode: "default" };
  }
  if (sub.length === 4 && sub[0] === "-r" && sub[2] === "-z" && SHA1_OID_RE.test(sub[3] as string)) {
    if (sub[1] === "-l") return { commitOid: sub[3] as string, treeMode: "long" };
    if (sub[1] === "--name-only") return { commitOid: sub[3] as string, treeMode: "names" };
  }
  return undefined;
}

function resolveRevParseCatFileQuery(realCwd: string, sub: readonly string[]): CatFileQuerySpec | undefined {
  if (sub.length === 2 && sub[0] === "--verify" && sub[1] === "HEAD^{commit}") {
    const headOid = resolveDiskHeadOid(join(realCwd, ".git"));
    return headOid && SHA1_OID_RE.test(headOid)
      ? { kind: "object", spec: `${headOid}^{commit}`, expectedKind: "commit" }
      : undefined;
  }
  if (sub.length === 3 && sub[0] === "--verify" && sub[1] === "--end-of-options" && sub[2]?.endsWith("^{commit}")) {
    const oid = sub[2].slice(0, -9);
    return SHA1_OID_RE.test(oid) ? { kind: "object", spec: `${oid}^{commit}`, expectedKind: "commit" } : undefined;
  }
  return undefined;
}

function resolveCatFileQuery(realCwd: string, parsed: ParsedGitCommand): CatFileQuerySpec | undefined {
  const lsTree = parseLsTreeBatchArgs(parsed);
  if (lsTree) return { kind: "ls-tree", ...lsTree };
  if (parsed.globalFlags.length > 0) return undefined;
  const sub = parsed.subArgs;
  if (parsed.subcommand === "show" && sub.length === 1) {
    const arg = sub[0] as string;
    const ok = arg.indexOf(":") === 40 && SHA1_OID_RE.test(arg.slice(0, 40)) && arg.length > 41;
    return ok ? { kind: "object", spec: arg, expectedKind: "blob" } : undefined;
  }
  return parsed.subcommand === "rev-parse" ? resolveRevParseCatFileQuery(realCwd, sub) : undefined;
}

function extractCommitTreeOid(payload: Uint8Array): string | undefined {
  const text = new TextDecoder().decode(payload);
  for (const line of text.split("\n")) {
    if (!line) break;
    if (line.startsWith("tree ")) {
      const treeOid = line.slice(5).trim();
      return SHA1_OID_RE.test(treeOid) ? treeOid : undefined;
    }
  }
  return undefined;
}

function decodeTreeRecords(payload: Uint8Array): Array<{ rawMode: string; name: string; oid: string }> | undefined {
  const buf = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  const items: Array<{ rawMode: string; name: string; oid: string }> = [];
  let cursor = 0;
  while (cursor < buf.length) {
    const space = buf.indexOf(32, cursor);
    if (space < 0) return undefined;
    const nul = buf.indexOf(0, space + 1);
    if (nul < 0 || nul + 21 > buf.length) return undefined;
    items.push({
      rawMode: buf.subarray(cursor, space).toString("utf8"),
      name: buf.subarray(space + 1, nul).toString("utf8"),
      oid: buf.subarray(nul + 1, nul + 21).toString("hex"),
    });
    cursor = nul + 21;
  }
  return items;
}

async function collectTreeBlobs(
  session: CatFileSession,
  treeOid: string,
  prefix: string,
  out: TreeBlobItem[],
): Promise<boolean> {
  const reply = await session.ask(treeOid);
  if (reply?.kind !== "tree") return false;
  const entries = decodeTreeRecords(reply.payload);
  if (!entries) return false;
  for (const entry of entries) {
    const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.rawMode === "40000") {
      if (!(await collectTreeBlobs(session, entry.oid, fullPath, out))) return false;
      continue;
    }
    if (entry.rawMode === "160000") return false;
    out.push({ mode: entry.rawMode.padStart(6, "0"), oid: entry.oid, path: fullPath });
  }
  return true;
}

async function formatLsTreeViaCatFile(
  session: CatFileSession,
  commitOid: string,
  treeMode: LsTreeBatchMode,
): Promise<Uint8Array | undefined> {
  const commitReply = await session.ask(`${commitOid}^{commit}`);
  if (commitReply?.kind !== "commit") return undefined;
  const treeOid = extractCommitTreeOid(commitReply.payload);
  if (!treeOid) return undefined;
  const items: TreeBlobItem[] = [];
  if (!(await collectTreeBlobs(session, treeOid, "", items))) return undefined;
  if (treeMode === "names") {
    return new TextEncoder().encode(items.map((item) => `${item.path}\0`).join(""));
  }
  if (treeMode === "default") {
    return new TextEncoder().encode(items.map((item) => `${item.mode} blob ${item.oid}\t${item.path}\0`).join(""));
  }
  const lines: string[] = [];
  for (const item of items) {
    const blob = await session.ask(item.oid);
    if (blob?.kind !== "blob") return undefined;
    const paddedSize = String(blob.payload.byteLength).padStart(7, " ");
    lines.push(`${item.mode} blob ${item.oid} ${paddedSize}\t${item.path}\0`);
  }
  return new TextEncoder().encode(lines.join(""));
}

async function executeCatFileQuery(session: CatFileSession, query: CatFileQuerySpec): Promise<Uint8Array | undefined> {
  if (query.kind === "ls-tree") {
    return formatLsTreeViaCatFile(session, query.commitOid, query.treeMode);
  }
  const reply = await session.ask(query.spec);
  if (reply?.kind !== query.expectedKind) return undefined;
  return query.expectedKind === "blob" ? reply.payload : new TextEncoder().encode(`${reply.oid}\n`);
}

function promiseAnswerChild(
  pending: Promise<PendingGitAnswer>,
  realBytes: Buffer,
  rawBytes: Buffer,
  onKill: (signal: string) => void,
): RawChildProcess {
  return {
    pid: 1,
    stdout: new ReadableStream<Uint8Array>({
      async start(controller) {
        const res = await pending;
        const payload = res.tokenized ? restoreRootPaths(res.stdout, realBytes, rawBytes) : res.stdout;
        if (payload.byteLength > 0) controller.enqueue(payload);
        controller.close();
      },
    }),
    stderr: new ReadableStream<Uint8Array>({
      async start(controller) {
        const res = await pending;
        const payload = res.tokenized ? restoreRootPaths(res.stderr, realBytes, rawBytes) : res.stderr;
        if (payload.byteLength > 0) controller.enqueue(payload);
        controller.close();
      },
    }),
    status: pending.then((res) => ({ code: res.code, signal: res.signal })),
    kill(signal: string) {
      onKill(signal);
    },
  };
}

async function drainReadableBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(Buffer.from(next.value));
  }
  return Uint8Array.from(Buffer.concat(chunks));
}

async function runCatFileFallback(
  params: {
    cacheKey: string;
    realBytes: Buffer;
    rawBytes: Buffer;
    spawnFallback: () => RawChildProcess;
  },
  killState: { activeFallback?: RawChildProcess; signal?: string },
): Promise<PendingGitAnswer> {
  if (killState.signal !== undefined) {
    return { code: 1, signal: killState.signal, stdout: new Uint8Array(), stderr: new Uint8Array(), tokenized: false };
  }
  const rawChild = params.spawnFallback();
  killState.activeFallback = rawChild;
  if (killState.signal !== undefined) rawChild.kill(killState.signal);
  const [outBytes, errBytes, res] = await Promise.all([
    drainReadableBytes(rawChild.stdout),
    drainReadableBytes(rawChild.stderr),
    rawChild.status,
  ]);
  if (
    killState.signal === undefined &&
    res.signal === null &&
    outBytes.byteLength + errBytes.byteLength <= MAX_CACHED_GIT_BYTES
  ) {
    const answer: CachedGitAnswer = {
      code: res.code,
      stdout: tokenizeRootPaths(outBytes, params.realBytes, params.rawBytes),
      stderr: tokenizeRootPaths(errBytes, params.realBytes, params.rawBytes),
    };
    gitAnswerMemory.set(params.cacheKey, answer);
    return { ...answer, signal: null, tokenized: true };
  }
  return { code: res.code, signal: res.signal, stdout: outBytes, stderr: errBytes, tokenized: false };
}

function trySpawnViaCatFile(params: {
  gitBin: string;
  realCwd: string;
  layoutDigest: string;
  parsed: ParsedGitCommand;
  cacheKey: string;
  realBytes: Buffer;
  rawBytes: Buffer;
  spawnFallback: () => RawChildProcess;
}): RawChildProcess | undefined {
  const query = resolveCatFileQuery(params.realCwd, params.parsed);
  if (!query) return undefined;
  const session = getCatFileSession(params.gitBin, params.realCwd, params.layoutDigest);
  const killState: { activeFallback?: RawChildProcess; signal?: string } = {};
  const pending = executeCatFileQuery(session, query).then(async (stdout): Promise<PendingGitAnswer> => {
    if (stdout !== undefined && killState.signal === undefined) {
      if (stdout.byteLength > MAX_CACHED_GIT_BYTES) {
        return { code: 0, signal: null, stdout, stderr: new Uint8Array(), tokenized: false };
      }
      const answer: CachedGitAnswer = {
        code: 0,
        stdout: tokenizeRootPaths(stdout, params.realBytes, params.rawBytes),
        stderr: new Uint8Array(),
      };
      gitAnswerMemory.set(params.cacheKey, answer);
      return { ...answer, signal: null, tokenized: true };
    }
    return runCatFileFallback(params, killState);
  });
  return promiseAnswerChild(pending, params.realBytes, params.rawBytes, (signal: string) => {
    killState.signal = signal;
    killState.activeFallback?.kill(signal);
  });
}

function unwrapPassthroughOptions(
  resolved: string,
  options: GitCommandOptions,
): { resolved: string; options: GitCommandOptions } {
  const entry = fakeGitPassthroughs.get(resolved);
  if (!entry) return { resolved, options };
  const joined = options.args.join(" ");
  if (entry.matches.some((pattern) => joined.includes(pattern))) return { resolved, options };
  const fallbackResolved = resolveGitOnPath(entry.fallbackPath);
  if (!fallbackResolved) return { resolved, options };
  return {
    resolved: fallbackResolved,
    options: { ...options, env: { ...options.env, PATH: entry.fallbackPath } },
  };
}

function replayCachedAnswer(cached: CachedGitAnswer, realBytes: Buffer, rawBytes: Buffer) {
  return {
    pid: 1,
    stdout: bytesReadableStream(restoreRootPaths(cached.stdout, realBytes, rawBytes)),
    stderr: bytesReadableStream(restoreRootPaths(cached.stderr, realBytes, rawBytes)),
    status: Promise.resolve({ code: cached.code, signal: null }),
    kill() {},
  };
}

type RawChildProcess = {
  pid: number;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  status: Promise<{ code: number; signal: string | null }>;
  kill(signal: string): void;
};

function recordAndForwardGitChild(
  child: RawChildProcess,
  cacheKey: string,
  realBytes: Buffer,
  rawBytes: Buffer,
): RawChildProcess {
  const budget = { bytes: 0, aborted: false };
  const outTap = tapChildStream(child.stdout, budget);
  const errTap = tapChildStream(child.stderr, budget);
  void Promise.all([outTap.done, errTap.done, child.status]).then(([outChunks, errChunks, res]) => {
    if (budget.aborted || res.signal !== null) return;
    gitAnswerMemory.set(cacheKey, {
      code: res.code,
      stdout: tokenizeRootPaths(Uint8Array.from(Buffer.concat(outChunks)), realBytes, rawBytes),
      stderr: tokenizeRootPaths(Uint8Array.from(Buffer.concat(errChunks)), realBytes, rawBytes),
    });
  });
  return {
    pid: child.pid,
    stdout: outTap.stream,
    stderr: errTap.stream,
    status: child.status,
    kill(signal: string) {
      budget.aborted = true;
      child.kill(signal);
    },
  };
}

function safeRealpath(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  try {
    return realpathSync(cwd);
  } catch {
    return undefined;
  }
}

function buildRememberedContext(resolved: string, execProg: string, options: GitCommandOptions) {
  if (options.stdin === "piped" || options.detached === true || !options.cwd) return undefined;
  const effectiveEnv = effectiveCommandEnv(options);
  if ((options.clearEnv && effectiveEnv.PATH === undefined) || hasCustomGitEnvOverride(effectiveEnv)) {
    return undefined;
  }
  const realCwd = safeRealpath(options.cwd);
  const parsed = realCwd ? parseCacheableGitCommand(options.args) : undefined;
  if (!realCwd || !parsed) return undefined;
  const actualBin = execProg === "git" ? resolved : execProg;
  let exeIdentity: string | undefined;
  let repoScope: { scopeKey: string; layout: GitLayoutSummary } | undefined;
  try {
    exeIdentity = resolveGitExeIdentity(actualBin);
    repoScope = exeIdentity ? computeRepoScopeKey(realCwd, parsed, options.args) : undefined;
  } catch {
    return undefined;
  }
  if (!exeIdentity || !repoScope) return undefined;
  return {
    realCwd,
    parsed,
    actualBin,
    layout: repoScope.layout,
    cacheKey: `${exeIdentity}\0${buildGitEnvDigest(effectiveEnv)}\0${repoScope.scopeKey}\0${JSON.stringify(options.args)}`,
    realBytes: Buffer.from(realCwd, "utf8"),
    rawBytes: Buffer.from(options.cwd, "utf8"),
  };
}

function spawnRememberedGit(fallbackHost: ExecHost, rawOptions: GitCommandOptions) {
  const searchPath = rawOptions.clearEnv
    ? (rawOptions.env?.PATH ?? "")
    : (rawOptions.env?.PATH ?? process.env.PATH ?? "");
  const initialResolved = resolveGitOnPath(searchPath);
  const spawnWith = (prog: string, opts: GitCommandOptions) =>
    new (fallbackHost.Command as unknown as new (p: string, o: GitCommandOptions) => { spawn: () => unknown })(
      prog,
      opts,
    ).spawn();
  if (!initialResolved) return spawnWith("git", rawOptions);
  const { resolved, options } = unwrapPassthroughOptions(initialResolved, rawOptions);
  const execProg = resolved === "/usr/bin/git" && IS_DARWIN_WITH_CLT_GIT ? DARWIN_CLT_GIT : "git";
  const ctx = buildRememberedContext(resolved, execProg, options);
  if (!ctx) return spawnWith(execProg, options);
  const hit = gitAnswerMemory.get(ctx.cacheKey);
  if (hit) return replayCachedAnswer(hit, ctx.realBytes, ctx.rawBytes);
  if (canUseCatFileBatch(resolved, ctx.realCwd, ctx.layout, options)) {
    const batchChild = trySpawnViaCatFile({
      gitBin: ctx.actualBin,
      realCwd: ctx.realCwd,
      layoutDigest: ctx.layout.digest,
      parsed: ctx.parsed,
      cacheKey: ctx.cacheKey,
      realBytes: ctx.realBytes,
      rawBytes: ctx.rawBytes,
      spawnFallback: () => spawnWith(execProg, options) as RawChildProcess,
    });
    if (batchChild) return batchChild;
  }
  return recordAndForwardGitChild(
    spawnWith(execProg, options) as RawChildProcess,
    ctx.cacheKey,
    ctx.realBytes,
    ctx.rawBytes,
  );
}

export function rememberingGitHost(): ExecHost {
  if (sharedRememberingHost) return sharedRememberingHost;
  const fallbackHost = nodeHost();
  sharedRememberingHost = {
    Command: class RememberingCommand {
      constructor(
        private readonly program: string,
        private readonly options: GitCommandOptions,
      ) {}
      spawn() {
        if (this.program === "git") return spawnRememberedGit(fallbackHost, this.options);
        return new (
          fallbackHost.Command as unknown as new (
            p: string,
            o: GitCommandOptions,
          ) => { spawn: () => unknown }
        )(this.program, this.options).spawn();
      }
    } as unknown as ExecHost["Command"],
    kill(pid: number, signal: string) {
      fallbackHost.kill(pid, signal);
    },
    cwd: () => fallbackHost.cwd(),
  };
  return sharedRememberingHost;
}

export function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function writeNightlyPolicyFiles(cwd: string, options: FixtureOptions | undefined): void {
  writeFile(
    cwd,
    ".superman/ci/bootstrap.json",
    JSON.stringify({
      version: 1,
      tools: { stryker: "10.1.1", typescript: "5.9.3", biome: "2.6.11", node: "26", pnpm: "12.29.0", vitest: "5.1.2" },
      policyInputs: [],
      quality: {
        mutation: { scope: options?.scopePatterns ?? ["src/**/*.ts", "!**/*.test.ts"], critical: CRITICAL_CASES },
      },
    }),
  );
  const temporalFiles = options?.temporalFiles ?? [];
  writeFile(
    cwd,
    ".superman/ci/mutation-dispositions.json",
    JSON.stringify({ version: 1, dispositions: temporalFiles.map((file) => ({ kind: "temporal", file })) }),
  );
  if (options?.omitRatchet) return;
  const ratchetBody = options?.malformedRatchet
    ? "{not-json"
    : JSON.stringify({ jscpdPct: 0, mutationScore: options?.ratchetFloor ?? 40, qualityInputsHash: "f".repeat(64) });
  writeFile(cwd, "superman.ratchet.json", ratchetBody);
}

function populateNightlyRepoFiles(
  cwd: string,
  options: FixtureOptions | undefined,
  profiles: Record<string, ProfileFixture>,
  sources: Record<string, string>,
): void {
  writeFile(
    cwd,
    "superman.config.json",
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "nightly-corpus-merge", app: "github-actions" }],
    }),
  );
  writeNightlyPolicyFiles(cwd, options);
  writeFile(
    cwd,
    ".superman/ci/execution-profiles.json",
    JSON.stringify({ version: 1, profiles: Object.values(profiles).map((entry) => entry.profile) }),
  );
  writeFile(cwd, ".superman/ci/tool-assets.json", JSON.stringify(toolAssetsDocument()));
  for (const [rel, content] of Object.entries(sources)) writeFile(cwd, rel, content);
}

export function setupFixture(options?: FixtureOptions): Fixture {
  const k = options?.k ?? 6;
  const sources = options?.sourceFiles ?? DEFAULT_SOURCES;
  const profiles: Record<string, ProfileFixture> = {};
  for (const leg of ["darwin-arm64", "linux-x64", "linux-arm64"] as const) {
    profiles[leg] = makeProfile(leg);
  }
  const temporalFiles = options?.temporalFiles ?? [];
  const templateKey = JSON.stringify({
    kind: "nightly-merge-fixture",
    scopePatterns: options?.scopePatterns ?? ["src/**/*.ts", "!**/*.test.ts"],
    temporalFiles,
    omitRatchet: Boolean(options?.omitRatchet),
    malformedRatchet: Boolean(options?.malformedRatchet),
    ratchetFloor: options?.ratchetFloor ?? 40,
    sources: Object.entries(sources).sort(),
  });
  const { cwd, meta: sha } = cloneCachedGitRepo("superman-shard-merge-", templateKey, (dir) => {
    populateNightlyRepoFiles(dir, options, profiles, sources);
    execFixtureGit(dir, ["init", "-b", "main"]);
    execFixtureGit(dir, ["add", "."]);
    execFixtureGit(dir, ["commit", "-m", "init"]);
    return readCommittedHead(dir);
  });
  const scopeFiles = Object.keys(sources)
    .filter((file) => file.startsWith("src/") && file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .sort();
  const sizes = new Map(scopeFiles.map((file) => [file, Buffer.byteLength(sources[file] as string, "utf8")]));
  const partition = partitionMutationCorpus({
    evaluatedSha: sha,
    scope: scopeFiles,
    blobSizes: sizes,
    shardCount: k,
    temporalFiles,
  });
  if (!partition.ok) throw new Error(partition.reason);
  const targetEnv: Record<string, string | undefined> = {
    ...GIT_ENV,
    GITHUB_RUN_ID: "42",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_REPOSITORY: "acme/widgets",
    GITHUB_WORKFLOW: ".github/workflows/ci.yml",
    GITHUB_JOB: "nightly-corpus-merge",
    GITHUB_EVENT_NAME: "schedule",
    GITHUB_REF: "refs/heads/main",
    HEAD_REF: "main",
    SUPERMAN_LEG: "linux-x64",
    SUPERMAN_WORKFLOW: ".github/workflows/ci.yml",
    SUPERMAN_JOB: "nightly-corpus-merge",
    RUNNER_NAME: "runner-merge",
    RUNNER_ENVIRONMENT: "self-hosted",
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
  };
  return { cwd, sha, k, scopeFiles, sizes, partition: partition.partition, profiles, targetEnv };
}

export function gitCommitFiles(cwd: string, paths: readonly string[]): string {
  execFixtureGit(cwd, ["add", "-A", "--", ...paths]);
  execFixtureGit(cwd, ["commit", "-m", "policy change"]);
  return readCommittedHead(cwd);
}

export function cloneCounts(index: number, overrides?: Partial<ShardCounts>): ShardCounts {
  const base = DEFAULT_COUNTS[index % DEFAULT_COUNTS.length] as ShardCounts;
  return { ...base, ...overrides };
}

export function expectedShardScore(counts: ShardCounts): number {
  return counts.totalMutants > 0 ? (100 * counts.Killed) / counts.totalMutants : 100;
}

function buildExecutionIdentity(fixture: Fixture, index: number): Record<string, unknown> {
  const shard = fixture.partition.shards[index] as MutationShardPartition["shards"][number];
  const profile = (fixture.profiles[shard.leg] as ProfileFixture).profile;
  const runner = profile.approvedRunners[0] as { id: number; name: string };
  return {
    stage: "gate.nightly",
    runId: 42,
    attempt: 1,
    leg: shard.leg,
    platform: profile.platform,
    os: profile.os,
    arch: profile.arch,
    artifactName: `superman-receipt-42-1-${fixture.sha}-${shard.leg}`,
    workflow: ".github/workflows/ci.yml",
    job: "nightly-g6-shard",
    runnerName: runner.name,
    runnerEnvironment: "self-hosted",
    runnerOs: profile.os === "macos" ? "macOS" : "Linux",
    runnerArch: profile.arch === "x64" ? "X64" : "ARM64",
    eventName: "schedule",
    ref: "refs/heads/main",
    access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
    profileId: profile.id,
    profileHash: profile.profileHash,
    trustProfile: profile.trustProfile,
    environmentKind: profile.environmentKind,
    runnerGroup: profile.runnerGroup,
    runsOn: profile.runsOn,
    runnerId: runner.id,
    runnerGroupId: profile.runnerGroupId,
    nativeInventory: profile.nativeInventory,
  };
}

function buildRuntimeIdentity(fixture: Fixture, index: number): Record<string, unknown> {
  const shard = fixture.partition.shards[index] as MutationShardPartition["shards"][number];
  return {
    host: "deno",
    version: "2.9.9",
    denoVersion: "2.9.9",
    channel: "stable",
    form: "source",
    standalone: false,
    v8: "14.2.231.9",
    typescript: "5.9.2",
    mainModule: "file:///repo/src/main.ts",
    execPath: "/opt/superman/bin/deno",
    executableSha256: RUNTIME_BIN_SHA[shard.leg],
    nodeHost: { version: "v26.14.0", nodeDenoGlobal: "undefined" },
    digests: { "runtime-config": RUNTIME_CONFIG_SHA },
    launchFlags: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
  };
}

export function buildShardReceipt(
  fixture: Fixture,
  index: number,
  overrides?: { counts?: Partial<ShardCounts>; mutate?: (receipt: Record<string, unknown>) => void },
): Record<string, unknown> {
  const counts = cloneCounts(index, overrides?.counts);
  const shard = fixture.partition.shards[index] as MutationShardPartition["shards"][number];
  const ownedSet = new Set(shard.files);
  const notMeasured = fixture.scopeFiles.filter((file) => !ownedSet.has(file));
  const mutationScore = expectedShardScore(counts);
  const receipt: Record<string, unknown> = {
    schema: "superman.receipt/1",
    kind: "gate.nightly",
    stage: "nightly",
    scope: ["G6"],
    satisfiesFullBar: false,
    repo: "acme/widgets",
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    testedMergeSha: fixture.sha,
    evaluatedSha: fixture.sha,
    branch: "main",
    tools: {
      superman: "0.1.0",
      deno: "2.9.9",
      node: "v26.14.0",
      stryker: "10.1.1",
      typescript: "5.9.3",
      biome: "2.6.11",
      pnpm: "12.29.0",
      vitest: "5.1.2",
    },
    results: [
      {
        gate: "G6",
        status: "pass",
        toolVersion: "10.1.1",
        score: mutationScore,
        metrics: { mutants: counts.totalMutants, dryRunMutants: 0 },
        notMeasured,
        rawCounts: counts,
      },
    ],
    inputIntegrity: { status: "pass", scope: "whole-tree" },
    executionIdentity: buildExecutionIdentity(fixture, index),
    runtimeIdentity: buildRuntimeIdentity(fixture, index),
    quality: {
      lane: "corpus",
      shard: {
        algorithm: "lpt-blob-bytes/1",
        shardIndex: index,
        shardCount: fixture.k,
        leg: shard.leg,
        wave: shard.wave,
        partitionDigest: fixture.partition.partitionDigest,
        ownedFiles: [...shard.files],
        notMeasured,
        ownedBytes: shard.totalBytes,
        criticalCases: CRITICAL_CASES.map((item) => ({
          id: item.id,
          case: item.case,
          runner: item.runner,
          status: "pass",
        })),
        deadlineMs: 50 * 60_000,
        jobCapMs: 60 * 60_000,
        dryRunSkipped: true,
        counts,
        mutationScore,
      },
    },
    feedback: "partial",
    exitCode: 0,
    verdict: "pass",
    startedAt: "2026-12-21T00:00:00.000Z",
    durationMs: 1000,
  };
  overrides?.mutate?.(receipt);
  return receipt;
}

export function writeShardDirectory(
  fixture: Fixture,
  receipts: ReadonlyMap<string, unknown> | readonly unknown[],
): string {
  const dir = join(fixture.cwd, ".superman-ci", "shards");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (receipts instanceof Map) {
    for (const [name, content] of receipts) writeFileSync(join(dir, name), String(content), "utf8");
  } else {
    receipts.forEach((receipt, index) => {
      writeFileSync(join(dir, `shard-${index}.json`), JSON.stringify(receipt, null, 2), "utf8");
    });
  }
  return dir;
}

export function writeDefaultShards(
  fixture: Fixture,
  mutate?: (index: number, receipt: Record<string, unknown>) => Record<string, unknown> | undefined,
): Record<string, unknown>[] {
  const receipts = Array.from({ length: fixture.k }, (_, index) => buildShardReceipt(fixture, index));
  const next = mutate ? receipts.map((receipt, index) => mutate(index, receipt) ?? receipt) : receipts;
  writeShardDirectory(fixture, next);
  return next;
}

export function mergeArgs(
  fixture: Fixture,
  overrides?: Partial<Record<"shards" | "expectedShards" | "receipt", string>>,
): string[] {
  return [
    "gate",
    "nightly-merge",
    "--shards",
    overrides?.shards ?? ".superman-ci/shards",
    "--expected-shards",
    overrides?.expectedShards ?? String(fixture.k),
    "--receipt",
    overrides?.receipt ?? ".superman-ci/merged.json",
  ];
}

export async function runMerge(
  fixture: Fixture,
  overrides?: Partial<Record<"shards" | "expectedShards" | "receipt", string>>,
) {
  return run(mergeArgs(fixture, overrides), {
    cwd: fixture.cwd,
    host: rememberingGitHost(),
    env: fixture.targetEnv,
    now: () => FIXED_NOW_MS,
  });
}

export function mergedReceiptPath(fixture: Fixture): string {
  return join(realpathSync(fixture.cwd), ".superman-ci", "merged.json");
}

export function readMergedReceipt(fixture: Fixture): Record<string, unknown> {
  return JSON.parse(readFileSync(mergedReceiptPath(fixture), "utf8")) as Record<string, unknown>;
}

export function expectSchemaValid(receipt: unknown): void {
  expect(validateSchema(receipt, readSchema("receipt"))).toEqual([]);
}

type FailureExpectation = {
  pattern?: RegExp;
  kind?: string;
  receipt?: boolean;
};

export function expectMergeRefusal(
  result: RunResult | NightlyMergeOutcome,
  fixture: Fixture,
  expected?: FailureExpectation,
) {
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toMatch(expected?.pattern ?? /G6/);
  if (expected?.receipt === false) return;
  expect(result.receipt).toBe(mergedReceiptPath(fixture));
  const receipt = readMergedReceipt(fixture);
  expectSchemaValid(receipt);
  expect(receipt.kind).toBe("gate.nightly");
  expect(receipt.stage).toBe("nightly");
  expect(receipt.verdict).toBe("fail");
  expect(receipt.exitCode).toBe(1);
  expect(receipt.satisfiesFullBar).toBe(false);
  const results = receipt.results as Array<Record<string, unknown>>;
  expect(results[0]).toMatchObject({ gate: "G6", status: "fail", ...(expected?.kind ? { kind: expected.kind } : {}) });
}

export function setNested(record: Record<string, unknown>, key: string, value: unknown): void {
  record[key] = value;
}

export function qualityShard(receipt: Record<string, unknown>): Record<string, unknown> {
  return (receipt.quality as { shard: Record<string, unknown> }).shard;
}

export function countsOf(receipt: Record<string, unknown>): Record<string, number> {
  return qualityShard(receipt).counts as Record<string, number>;
}

export function executionIdentityOf(receipt: Record<string, unknown>): Record<string, unknown> {
  return receipt.executionIdentity as Record<string, unknown>;
}

export function runtimeIdentityOf(receipt: Record<string, unknown>): Record<string, unknown> {
  return receipt.runtimeIdentity as Record<string, unknown>;
}

export function cleanupMutationShardMergeFixtures(): void {
  closeAllCatFileSessions();
  fakeGitPassthroughs.clear();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}
