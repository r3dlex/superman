import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { loadConfig, type SupermanConfig } from "../../src/config.ts";
import type { ExecHost } from "../../src/exec.ts";
import { evaluateFullStageQuality } from "../../src/gates/stageQuality.ts";
import { configTemplate } from "../../src/templates/config.ts";
import { cleanAffectedEnv, writeValidSafetyLedger } from "./affectedEnv.ts";
import { type Call, nodeHost, type Row, responderHost } from "./execHost.ts";

export const FIXED_STAGE_NOW = () => new Date("2026-12-08T12:00:00.000Z");

export const VITEST_PASS_JSON = JSON.stringify({
  success: true,
  numTotalTests: 1,
  numPassedTests: 1,
  numFailedTests: 0,
  numPendingTests: 0,
  numTodoTests: 0,
});

const VALID_BIOME = JSON.stringify({
  linter: {
    enabled: true,
    rules: {
      suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" },
      complexity: {
        noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 15 } },
        noExcessiveLinesPerFunction: {
          level: "info",
          options: { maxLines: 50, skipBlankLines: false, skipIifes: false },
        },
        useMaxParams: { level: "info", options: { max: 4 } },
      },
    },
  },
});

const VALID_KNIP = JSON.stringify({ entry: ["src/index.ts"], project: ["src/**/*.ts"] });
const VALID_JSCPD = JSON.stringify({ minTokens: 50, minLines: 5 });

const BASE_STAGE_FILES: Readonly<Record<string, string>> = {
  ".gitignore": "node_modules/\n.superman-ci/\n",
  "package.json": '{"name":"widgets","version":"1.0.0"}\n',
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "vitest.config.ts": "export default {};\n",
  "biome.json": `${VALID_BIOME}\n`,
  "knip.json": `${VALID_KNIP}\n`,
  ".jscpd.json": `${VALID_JSCPD}\n`,
  "src/index.ts": "export const root = 1;\n",
  "apps/widget/tsconfig.json": '{"compilerOptions":{}}\n',
  "apps/widget/index.ts": "export const w = 1;\n",
  "test/widget.test.ts": "export const ok = true;\n",
  "test/fixtures/data.json": '{"v":1}\n',
  "skills/ship/SKILL.md": "# ship v1\n",
  "schema/config.v1.json": '{"type":"object","title":"v1"}\n',
  ".superman/ci/tool-assets.json": JSON.stringify({
    deno: {
      version: "2.9.8",
      status: "accepted",
      approval: "gate1#1",
      "darwin-arm64": {
        url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-aarch64-apple-darwin.zip",
        sha256: "a".repeat(64),
        binarySha256: "b".repeat(64),
      },
      "linux-x64": {
        url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
        sha256: "c".repeat(64),
        binarySha256: "d".repeat(64),
      },
    },
  }),
  ".superman/ci/bootstrap.json": JSON.stringify({
    tools: {
      archgate: "0.61.0",
      tsrs: "0.20.1-ts7.1.0-beta",
      vitest: "5.0.5",
      knip: "6.43.0",
      jscpd: "5.4.2",
      biome: "2.6.4",
      stryker: "10.1.1",
      typescript: "7.1.0-beta",
      trivy: "0.76.1",
    },
    quality: {
      duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
      mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], budget: 40, critical: [] },
    },
  }),
};

const HEX_SHA_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const VERIFY_COMMIT_SHA_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})\^\{commit\}$/u;
const BATCH_OBJECT_HEADER = /^([0-9a-f]{40,64}) (blob|tree|commit|tag) (\d+)$/u;
const DARWIN_CLT_GIT = "/Library/Developer/CommandLineTools/usr/bin/git";
const STANDARD_GIT_ENV_VALUES: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_OPTIONAL_LOCKS: "0",
};

type SpawnCommandOptions = {
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  clearEnv?: boolean;
  stdin?: "null" | "piped";
  detached?: boolean;
};

type CapturedGitResult = {
  stdout: Uint8Array;
  stderr: Uint8Array;
  code: number;
  signal: string | null;
};

type GitObjectType = "blob" | "tree" | "commit" | "tag";

type BatchLookup =
  | { kind: "object"; oid: string; type: GitObjectType; bytes: Uint8Array }
  | { kind: "missing"; spec: string }
  | { kind: "fallback" };

type RawTreeEntry = {
  mode: string;
  name: string;
  oid: string;
};

type FlatTreeEntry = {
  path: string;
  mode: string;
  type: "blob" | "commit";
  oid: string;
};

type CommitMeta = {
  treeOid: string;
  parents: string[];
};

type RepoTopology = {
  absGitDir: string;
  rawCommonDir: string;
  toplevel: string;
  absCommonDir: string;
};

type StageRepoTemplate = {
  dir: string;
  baseSha: string;
  cfg: SupermanConfig;
};

type RepoGitAccel = {
  reader?: BatchGitReader;
  readerEnvKey?: string;
  blobs: Map<string, Uint8Array>;
  commits: Map<string, CommitMeta>;
  topology?: Promise<RepoTopology | undefined>;
  immutableCmds: Map<string, Promise<CapturedGitResult>>;
  stateCmds: Map<string, Promise<CapturedGitResult>>;
  cleanStates: Set<string>;
  trackedByIndex: Map<string, Promise<Set<string> | undefined>>;
};

function resolveRealGitBin(): string {
  if (process.platform !== "darwin" || !existsSync(DARWIN_CLT_GIT)) return "git";
  const pathEntries = (process.env.PATH ?? "").split(delimiter);
  for (const dir of pathEntries) {
    if (!dir) continue;
    const candidate = join(dir, "git");
    if (existsSync(candidate)) {
      return candidate === "/usr/bin/git" ? DARWIN_CLT_GIT : candidate;
    }
  }
  return DARWIN_CLT_GIT;
}

const REAL_GIT_BIN = resolveRealGitBin();

const workerTempDirs = new Set<string>();
const variantTemplates = new Map<string, StageRepoTemplate>();
const repoAccelMap = new Map<string, RepoGitAccel>();
const immutableTreeLeaves = new Map<string, FlatTreeEntry[]>();
let baseStageTemplate: StageRepoTemplate | undefined;
let emptyGitTemplateDir: string | undefined;
let dummyExecPath: string | undefined;
let exitHookRegistered = false;

function registerExitCleanup(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const accel of repoAccelMap.values()) {
      try {
        accel.reader?.close();
      } catch {}
    }
    repoAccelMap.clear();
    for (const dir of workerTempDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
    workerTempDirs.clear();
  });
}

function makeWorkerTempDir(prefix: string): string {
  registerExitCleanup();
  const dir = mkdtempSync(join(tmpdir(), prefix));
  workerTempDirs.add(dir);
  return dir;
}

function getDummyExecPath(): string {
  if (dummyExecPath && existsSync(dummyExecPath)) return dummyExecPath;
  const dir = makeWorkerTempDir("superman-dummy-exec-");
  const file = join(dir, "runtime");
  writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
  dummyExecPath = file;
  return file;
}

function buildGitExecEnv(): Record<string, string | undefined> {
  return cleanAffectedEnv({
    GIT_AUTHOR_NAME: "Test Author",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test Author",
    GIT_COMMITTER_EMAIL: "test@example.com",
  });
}

export function stageGitIn(cwd: string, ...args: string[]): string {
  return execFileSync(REAL_GIT_BIN, ["-c", "gc.auto=0", "-c", "maintenance.auto=0", "-c", "core.fsync=none", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: buildGitExecEnv(),
  }).trim();
}

export function readHeadSha(cwd: string): string {
  const headPath = join(cwd, ".git", "HEAD");
  try {
    const headRaw = readFileSync(headPath, "utf8").trim();
    if (HEX_SHA_PATTERN.test(headRaw)) return headRaw;
    if (headRaw.startsWith("ref: ")) {
      const refValue = readFileSync(join(cwd, ".git", headRaw.slice(5).trim()), "utf8").trim();
      if (HEX_SHA_PATTERN.test(refValue)) return refValue;
    }
  } catch {}
  return stageGitIn(cwd, "rev-parse", "HEAD");
}

class BatchGitReader {
  private readonly proc: ChildProcess;
  private readonly waiters: Array<{ spec: string; resolve: (value: BatchLookup) => void }> = [];
  private buf: Buffer = Buffer.alloc(0);
  private dead = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(cwd: string, options: SpawnCommandOptions) {
    registerExitCleanup();
    this.proc = spawn(REAL_GIT_BIN, ["cat-file", "--batch"], {
      cwd,
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        ...(options.clearEnv ? (options.env ?? {}) : { ...process.env, ...options.env }),
        GIT_OPTIONAL_LOCKS: "0",
      },
    });
    this.proc.unref();
    this.proc.stdout?.on("data", (chunk: Buffer) => {
      this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
      this.drainBuffer();
    });
    const failAll = () => this.close();
    this.proc.on("error", failAll);
    this.proc.on("close", failAll);
    this.proc.stdin?.on("error", failAll);
    this.resetIdleTimer();
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), 5_000);
    this.idleTimer.unref();
  }

  private drainBuffer(): void {
    while (this.waiters.length > 0) {
      const nl = this.buf.indexOf(10);
      if (nl < 0) return;
      const header = this.buf.subarray(0, nl).toString("utf8");
      const match = BATCH_OBJECT_HEADER.exec(header);
      if (match) {
        const size = Number(match[3]);
        const total = nl + 1 + size + 1;
        if (this.buf.length < total) return;
        const body = Uint8Array.from(this.buf.subarray(nl + 1, nl + 1 + size));
        this.buf = this.buf.subarray(total);
        const waiter = this.waiters.shift() as { spec: string; resolve: (value: BatchLookup) => void };
        waiter.resolve({
          kind: "object",
          oid: match[1] as string,
          type: match[2] as GitObjectType,
          bytes: body,
        });
        continue;
      }
      this.buf = this.buf.subarray(nl + 1);
      const waiter = this.waiters.shift() as { spec: string; resolve: (value: BatchLookup) => void };
      waiter.resolve(header.endsWith(" missing") ? { kind: "missing", spec: waiter.spec } : { kind: "fallback" });
    }
  }

  query(spec: string): Promise<BatchLookup> {
    if (this.dead || !this.proc.stdin || /[\r\n\0]/u.test(spec)) {
      return Promise.resolve({ kind: "fallback" });
    }
    this.resetIdleTimer();
    return new Promise<BatchLookup>((resolveLookup) => {
      this.waiters.push({ spec, resolve: resolveLookup });
      this.proc.stdin?.write(`${spec}\n`);
    });
  }

  close(): void {
    if (this.dead) return;
    this.dead = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    try {
      this.proc.stdin?.end();
    } catch {}
    try {
      this.proc.kill();
    } catch {}
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ kind: "fallback" });
  }
}

function normalizeRepoKey(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return resolve(cwd);
  }
}

function getRepoAccel(cwd: string): RepoGitAccel {
  const key = normalizeRepoKey(cwd);
  let accel = repoAccelMap.get(key);
  if (!accel) {
    accel = {
      blobs: new Map(),
      commits: new Map(),
      immutableCmds: new Map(),
      stateCmds: new Map(),
      cleanStates: new Set(),
      trackedByIndex: new Map(),
    };
    repoAccelMap.set(key, accel);
  }
  return accel;
}

function hasCustomGitEnv(env: Record<string, string> | undefined): boolean {
  if (!env) return false;
  if (env.PATH !== undefined && env.PATH !== (process.env.PATH ?? "")) return true;
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith("GIT_")) continue;
    if (STANDARD_GIT_ENV_VALUES[key] !== value) return true;
  }
  return false;
}

const SHA_RANGE_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})\.\.(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

function isImmutableDiffArgs(args: readonly string[]): boolean {
  if (args.includes("--cached") || args.includes("--staged")) return false;
  const positionals: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const token = args[i] as string;
    if (token === "--") break;
    if (!token.startsWith("-")) positionals.push(token);
  }
  return positionals.length === 2 && positionals.every((token) => HEX_SHA_PATTERN.test(token));
}

function isImmutableRevListArgs(args: readonly string[]): boolean {
  const positionals = args.slice(1).filter((token) => !token.startsWith("-") && !/^\d+$/u.test(token));
  return (
    positionals.length === 1 &&
    (HEX_SHA_PATTERN.test(positionals[0] as string) || SHA_RANGE_PATTERN.test(positionals[0] as string))
  );
}

function isCacheableReadOnlyGitArgs(args: readonly string[]): boolean {
  const cmd = args[0];
  if (cmd === "ls-tree") return args.some((token) => HEX_SHA_PATTERN.test(token));
  if (cmd === "merge-base") {
    return args.length === 3 && HEX_SHA_PATTERN.test(args[1] as string) && HEX_SHA_PATTERN.test(args[2] as string);
  }
  if (cmd === "diff") return isImmutableDiffArgs(args);
  if (cmd === "rev-list") return isImmutableRevListArgs(args);
  if (cmd === "rev-parse" && args.length === 2 && args[1] === "--is-shallow-repository") return true;
  if (cmd === "rev-parse" && args.length === 4 && args[1] === "--verify" && args[2] === "--end-of-options") {
    return VERIFY_COMMIT_SHA_PATTERN.test(args[3] as string);
  }
  return false;
}

function captureRealGit(options: SpawnCommandOptions): Promise<CapturedGitResult> {
  return new Promise<CapturedGitResult>((resolveResult) => {
    const child = spawn(REAL_GIT_BIN, options.args, {
      cwd: options.cwd,
      env: options.clearEnv ? options.env : { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("close", (code, signal) => {
      resolveResult({
        stdout: Uint8Array.from(Buffer.concat(outChunks)),
        stderr: Uint8Array.from(Buffer.concat(errChunks)),
        code: code ?? 0,
        signal,
      });
    });
    child.on("error", (err) => {
      resolveResult({
        stdout: new Uint8Array(),
        stderr: new TextEncoder().encode(err.message),
        code: 127,
        signal: null,
      });
    });
  });
}

function okResult(text: string): CapturedGitResult {
  return {
    stdout: text.length > 0 ? new TextEncoder().encode(text) : new Uint8Array(),
    stderr: new Uint8Array(),
    code: 0,
    signal: null,
  };
}

function promiseToChild(resultPromise: Promise<CapturedGitResult>) {
  return {
    pid: 1,
    stdout: new ReadableStream<Uint8Array>({
      async start(controller) {
        const res = await resultPromise;
        if (res.stdout.byteLength > 0) controller.enqueue(res.stdout);
        controller.close();
      },
    }),
    stderr: new ReadableStream<Uint8Array>({
      async start(controller) {
        const res = await resultPromise;
        if (res.stderr.byteLength > 0) controller.enqueue(res.stderr);
        controller.close();
      },
    }),
    status: resultPromise.then((res) => ({ code: res.code, signal: res.signal })),
    kill() {},
  };
}

async function queryBatchObject(repoCwd: string, spec: string, options: SpawnCommandOptions): Promise<BatchLookup> {
  const accel = getRepoAccel(repoCwd);
  const envKey = `${options.clearEnv === true ? "clear" : "inherit"}\0${JSON.stringify(options.env ?? null)}`;
  if (accel.reader && accel.readerEnvKey !== envKey) {
    accel.reader.close();
    accel.reader = undefined;
  }
  if (!accel.reader) {
    accel.reader = new BatchGitReader(repoCwd, options);
    accel.readerEnvKey = envKey;
  }
  const lookup = await accel.reader.query(spec);
  if (lookup.kind === "fallback") {
    accel.reader?.close();
    accel.reader = undefined;
    accel.readerEnvKey = undefined;
  }
  return lookup;
}

async function resolveGitShowViaBatch(
  repoCwd: string,
  spec: string,
  options: SpawnCommandOptions,
): Promise<CapturedGitResult> {
  const colon = spec.indexOf(":");
  if (colon <= 0) return captureRealGit(options);
  const rev = spec.slice(0, colon);
  if (!HEX_SHA_PATTERN.test(rev)) return captureRealGit(options);
  const accel = getRepoAccel(repoCwd);
  const cached = accel.blobs.get(spec);
  if (cached) return { stdout: cached, stderr: new Uint8Array(), code: 0, signal: null };
  const lookup = await queryBatchObject(repoCwd, spec, options);
  if (lookup.kind !== "object" || lookup.type !== "blob") return captureRealGit(options);
  accel.blobs.set(spec, lookup.bytes);
  return { stdout: lookup.bytes, stderr: new Uint8Array(), code: 0, signal: null };
}

function parseCommitMeta(bytes: Uint8Array): CommitMeta | undefined {
  const text = new TextDecoder().decode(bytes);
  let treeOid: string | undefined;
  const parents: string[] = [];
  for (const line of text.split("\n")) {
    if (line.length === 0) break;
    if (line.startsWith("tree ")) treeOid = line.slice(5).trim();
    else if (line.startsWith("parent ")) parents.push(line.slice(7).trim());
  }
  return treeOid && HEX_SHA_PATTERN.test(treeOid) ? { treeOid, parents } : undefined;
}

async function readCommitMeta(
  repoCwd: string,
  sha: string,
  options: SpawnCommandOptions,
): Promise<CommitMeta | undefined> {
  const accel = getRepoAccel(repoCwd);
  const cached = accel.commits.get(sha);
  if (cached) return cached;
  const lookup = await queryBatchObject(repoCwd, `${sha}^{commit}`, options);
  if (lookup.kind !== "object" || lookup.type !== "commit") return undefined;
  const meta = parseCommitMeta(lookup.bytes);
  if (meta) accel.commits.set(sha, meta);
  return meta;
}

function parseRawTreeEntries(bytes: Uint8Array, shaByteLen: number): RawTreeEntry[] | undefined {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries: RawTreeEntry[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const sp = buf.indexOf(0x20, offset);
    if (sp < 0) return undefined;
    const nul = buf.indexOf(0x00, sp + 1);
    if (nul < 0 || nul + 1 + shaByteLen > buf.length) return undefined;
    entries.push({
      mode: buf.subarray(offset, sp).toString("utf8"),
      name: buf.subarray(sp + 1, nul).toString("utf8"),
      oid: buf.subarray(nul + 1, nul + 1 + shaByteLen).toString("hex"),
    });
    offset = nul + 1 + shaByteLen;
  }
  return entries;
}

async function readTreeRawEntries(
  repoCwd: string,
  treeOid: string,
  options: SpawnCommandOptions,
): Promise<RawTreeEntry[] | undefined> {
  const lookup = await queryBatchObject(repoCwd, treeOid, options);
  if (lookup.kind !== "object" || lookup.type !== "tree") return undefined;
  const shaByteLen = lookup.oid.length / 2;
  if (shaByteLen !== 20 && shaByteLen !== 32) return undefined;
  return parseRawTreeEntries(lookup.bytes, shaByteLen);
}

type GitTreeWalk = { repoCwd: string; options: SpawnCommandOptions };

async function walkGitTree(walk: GitTreeWalk, treeOid: string, prefix: string, out: FlatTreeEntry[]): Promise<boolean> {
  const entries = await readTreeRawEntries(walk.repoCwd, treeOid, walk.options);
  if (!entries) return false;
  for (const entry of entries) {
    const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.mode === "40000" || entry.mode === "040000") {
      if (!(await walkGitTree(walk, entry.oid, fullPath, out))) return false;
      continue;
    }
    const mode = entry.mode.padStart(6, "0");
    out.push({ path: fullPath, mode, type: mode === "160000" ? "commit" : "blob", oid: entry.oid });
  }
  return true;
}

async function readFlatTree(
  repoCwd: string,
  commitSha: string,
  options: SpawnCommandOptions,
): Promise<FlatTreeEntry[] | undefined> {
  const meta = await readCommitMeta(repoCwd, commitSha, options);
  if (!meta) return undefined;
  const cached = immutableTreeLeaves.get(meta.treeOid);
  if (cached) return cached;
  const entries: FlatTreeEntry[] = [];
  if (!(await walkGitTree({ repoCwd, options }, meta.treeOid, "", entries))) return undefined;
  immutableTreeLeaves.set(meta.treeOid, entries);
  return entries;
}

function compareGitTreePath(pathA: string, pathB: string): number {
  const partsA = pathA.split("/");
  const partsB = pathB.split("/");
  const count = Math.min(partsA.length, partsB.length);
  for (let i = 0; i < count; i += 1) {
    const segA = partsA[i] as string;
    const segB = partsB[i] as string;
    if (segA === segB) continue;
    const keyA = i < partsA.length - 1 ? `${segA}/` : segA;
    const keyB = i < partsB.length - 1 ? `${segB}/` : segB;
    return Buffer.compare(Buffer.from(keyA, "utf8"), Buffer.from(keyB, "utf8"));
  }
  return partsA.length - partsB.length;
}

function isRegularFileMode(mode: string): boolean {
  return mode === "100644" || mode === "100755";
}

function buildNameOnlyDiffOutput(listA: readonly FlatTreeEntry[], listB: readonly FlatTreeEntry[]): string {
  const mapA = new Map(listA.map((entry) => [entry.path, entry]));
  const mapB = new Map(listB.map((entry) => [entry.path, entry]));
  const paths = [...new Set([...mapA.keys(), ...mapB.keys()])].sort(compareGitTreePath);
  const parts: string[] = [];
  for (const relPath of paths) {
    const a = mapA.get(relPath);
    const b = mapB.get(relPath);
    if (!a || !b || a.mode !== b.mode || a.type !== b.type || a.oid !== b.oid) {
      parts.push(`${relPath}\0`);
    }
  }
  return parts.join("");
}

function classifyTreeEntryDiff(
  a: FlatTreeEntry | undefined,
  b: FlatTreeEntry | undefined,
): "A" | "D" | "M" | "same" | "fallback" {
  if (!a && b) return "A";
  if (a && !b) return "D";
  if (!a || !b) return "same";
  if (a.mode === b.mode && a.type === b.type && a.oid === b.oid) return "same";
  return isRegularFileMode(a.mode) && isRegularFileMode(b.mode) ? "M" : "fallback";
}

function buildNameStatusDiffOutput(
  listA: readonly FlatTreeEntry[],
  listB: readonly FlatTreeEntry[],
): string | undefined {
  const mapA = new Map(listA.map((entry) => [entry.path, entry]));
  const mapB = new Map(listB.map((entry) => [entry.path, entry]));
  const paths = [...new Set([...mapA.keys(), ...mapB.keys()])].sort(compareGitTreePath);
  let hasAdded = false;
  let hasDeleted = false;
  const parts: string[] = [];
  for (const relPath of paths) {
    const kind = classifyTreeEntryDiff(mapA.get(relPath), mapB.get(relPath));
    if (kind === "fallback") return undefined;
    if (kind === "same") continue;
    if (kind === "A") hasAdded = true;
    else if (kind === "D") hasDeleted = true;
    parts.push(`${kind}\0${relPath}\0`);
  }
  return hasAdded && hasDeleted ? undefined : parts.join("");
}

async function resolveLsTreeViaBatch(
  repoCwd: string,
  sha: string,
  nameOnly: boolean,
  options: SpawnCommandOptions,
): Promise<CapturedGitResult> {
  const entries = await readFlatTree(repoCwd, sha, options);
  if (!entries) return resolveImmutableGitCommand(repoCwd, options);
  const text = nameOnly
    ? entries.map((e) => `${e.path}\0`).join("")
    : entries.map((e) => `${e.mode} ${e.type} ${e.oid}\t${e.path}\0`).join("");
  return okResult(text);
}

async function resolveDiffViaBatch(
  repoCwd: string,
  shas: readonly [string, string],
  nameStatus: boolean,
  options: SpawnCommandOptions,
): Promise<CapturedGitResult> {
  const [listA, listB] = await Promise.all([
    readFlatTree(repoCwd, shas[0], options),
    readFlatTree(repoCwd, shas[1], options),
  ]);
  if (!listA || !listB) return resolveImmutableGitCommand(repoCwd, options);
  const text = nameStatus ? buildNameStatusDiffOutput(listA, listB) : buildNameOnlyDiffOutput(listA, listB);
  return text === undefined ? resolveImmutableGitCommand(repoCwd, options) : okResult(text);
}

async function isLinearAncestor(
  repoCwd: string,
  ancestorSha: string,
  descSha: string,
  options: SpawnCommandOptions,
): Promise<boolean> {
  let cursor = descSha;
  for (let hop = 0; hop < 16; hop += 1) {
    const meta = await readCommitMeta(repoCwd, cursor, options);
    if (meta?.parents.length !== 1) return false;
    const parent = meta.parents[0] as string;
    if (parent === ancestorSha) return true;
    cursor = parent;
  }
  return false;
}

async function resolveMergeBaseViaBatch(
  repoCwd: string,
  shaA: string,
  shaB: string,
  options: SpawnCommandOptions,
): Promise<CapturedGitResult> {
  const [metaA, metaB] = await Promise.all([
    readCommitMeta(repoCwd, shaA, options),
    readCommitMeta(repoCwd, shaB, options),
  ]);
  if (!metaA || !metaB) return resolveImmutableGitCommand(repoCwd, options);
  if (shaA === shaB || (await isLinearAncestor(repoCwd, shaA, shaB, options))) return okResult(`${shaA}\n`);
  if (await isLinearAncestor(repoCwd, shaB, shaA, options)) return okResult(`${shaB}\n`);
  return resolveImmutableGitCommand(repoCwd, options);
}

async function resolveCommitVerifyViaBatch(
  repoCwd: string,
  spec: string,
  options: SpawnCommandOptions,
): Promise<CapturedGitResult> {
  const lookup = await queryBatchObject(repoCwd, spec, options);
  if (lookup.kind === "object" && lookup.type === "commit") return okResult(`${lookup.oid}\n`);
  return captureRealGit(options);
}

function getRepoTopology(repoCwd: string, options: SpawnCommandOptions): Promise<RepoTopology | undefined> {
  const accel = getRepoAccel(repoCwd);
  if (accel.topology) return accel.topology;
  const queryArgs = [
    "rev-parse",
    "--absolute-git-dir",
    "--git-common-dir",
    "--show-toplevel",
    "--path-format=absolute",
    "--git-common-dir",
  ];
  const pending = captureRealGit({ ...options, args: queryArgs }).then((res) => {
    if (res.code !== 0) {
      accel.topology = undefined;
      return undefined;
    }
    const lines = new TextDecoder().decode(res.stdout).trimEnd().split("\n");
    if (lines.length !== 4) {
      accel.topology = undefined;
      return undefined;
    }
    return {
      absGitDir: lines[0] as string,
      rawCommonDir: lines[1] as string,
      toplevel: lines[2] as string,
      absCommonDir: lines[3] as string,
    };
  });
  accel.topology = pending;
  return pending;
}

function tryAccelerateTopologyRevParse(
  repoCwd: string,
  options: SpawnCommandOptions,
): Promise<CapturedGitResult> | undefined {
  const { args } = options;
  if (args[0] !== "rev-parse") return undefined;
  const isToplevel = args.length === 2 && args[1] === "--show-toplevel";
  const isAbsCommon = args.length === 3 && args[1] === "--path-format=absolute" && args[2] === "--git-common-dir";
  const isTriple =
    args.length === 4 &&
    args[1] === "--absolute-git-dir" &&
    args[2] === "--git-common-dir" &&
    args[3] === "--show-toplevel";
  if (!isToplevel && !isAbsCommon && !isTriple) return undefined;
  return getRepoTopology(repoCwd, options).then((topo) => {
    if (!topo) return captureRealGit(options);
    if (isToplevel) return okResult(`${topo.toplevel}\n`);
    if (isAbsCommon) return okResult(`${topo.absCommonDir}\n`);
    return okResult(`${topo.absGitDir}\n${topo.rawCommonDir}\n${topo.toplevel}\n`);
  });
}

function tryAccelerateLsTree(repoCwd: string, options: SpawnCommandOptions): Promise<CapturedGitResult> | undefined {
  const { args } = options;
  if (args[0] !== "ls-tree" || args[1] !== "-r") return undefined;
  if (args.length === 4 && args[2] === "-z" && HEX_SHA_PATTERN.test(args[3] as string)) {
    return resolveLsTreeViaBatch(repoCwd, args[3] as string, false, options);
  }
  if (args.length === 5 && args[2] === "--name-only" && args[3] === "-z" && HEX_SHA_PATTERN.test(args[4] as string)) {
    return resolveLsTreeViaBatch(repoCwd, args[4] as string, true, options);
  }
  return undefined;
}

function tryAccelerateDiff(repoCwd: string, options: SpawnCommandOptions): Promise<CapturedGitResult> | undefined {
  const { args } = options;
  if (args.length !== 6 || args[0] !== "diff") return undefined;
  const shaA = args[4] as string;
  const shaB = args[5] as string;
  if (!HEX_SHA_PATTERN.test(shaA) || !HEX_SHA_PATTERN.test(shaB)) return undefined;
  if (args[1] === "--name-only" && args[2] === "-z" && args[3] === "--no-renames") {
    return resolveDiffViaBatch(repoCwd, [shaA, shaB], false, options);
  }
  if (args[1] === "--name-status" && args[2] === "-z" && args[3] === "-M") {
    return resolveDiffViaBatch(repoCwd, [shaA, shaB], true, options);
  }
  return undefined;
}

function tryAccelerateBatchPlumbing(
  repoCwd: string,
  options: SpawnCommandOptions,
): Promise<CapturedGitResult> | undefined {
  const { args } = options;
  if (args.length === 2 && args[0] === "show" && !args[1]?.startsWith("-") && args[1]?.includes(":")) {
    return resolveGitShowViaBatch(repoCwd, args[1], options);
  }
  const treeOrDiff = tryAccelerateLsTree(repoCwd, options) ?? tryAccelerateDiff(repoCwd, options);
  if (treeOrDiff) return treeOrDiff;
  if (
    args.length === 3 &&
    args[0] === "merge-base" &&
    HEX_SHA_PATTERN.test(args[1] as string) &&
    HEX_SHA_PATTERN.test(args[2] as string)
  ) {
    return resolveMergeBaseViaBatch(repoCwd, args[1] as string, args[2] as string, options);
  }
  if (
    args.length === 4 &&
    args[0] === "rev-parse" &&
    args[1] === "--verify" &&
    args[2] === "--end-of-options" &&
    VERIFY_COMMIT_SHA_PATTERN.test(args[3] as string)
  ) {
    return resolveCommitVerifyViaBatch(repoCwd, args[3] as string, options);
  }
  return undefined;
}

function resolveImmutableGitCommand(repoCwd: string, options: SpawnCommandOptions): Promise<CapturedGitResult> {
  const accel = getRepoAccel(repoCwd);
  const cacheKey = options.args.join("\0");
  const hit = accel.immutableCmds.get(cacheKey);
  if (hit) return hit;
  const pending = captureRealGit(options).then((res) => {
    if (res.code !== 0) accel.immutableCmds.delete(cacheKey);
    return res;
  });
  accel.immutableCmds.set(cacheKey, pending);
  return pending;
}

const MAX_FINGERPRINT_FILES = 200;
const MAX_FINGERPRINT_FILE_BYTES = 262_144;
const STANDARD_STAGE_GITIGNORE = "node_modules/\n.superman-ci/\n";

function resolveRepoGitDirs(repoCwd: string): { gitDir: string; commonDir: string } | undefined {
  const dotGit = join(repoCwd, ".git");
  const stat = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.isDirectory()) return { gitDir: dotGit, commonDir: dotGit };
  if (!stat.isFile()) return undefined;
  const raw = readFileSync(dotGit, "utf8").trim();
  if (!raw.startsWith("gitdir:")) return undefined;
  const gitDir = resolve(repoCwd, raw.slice(7).trim());
  const commonPath = join(gitDir, "commondir");
  const commonDir = existsSync(commonPath) ? resolve(gitDir, readFileSync(commonPath, "utf8").trim()) : gitDir;
  return { gitDir, commonDir };
}

function hashOptionalFile(hash: ReturnType<typeof createHash>, label: string, filePath: string): void {
  const stat = lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    hash.update(`missing:${label}\0`);
    return;
  }
  hash.update(`file:${label}\0`);
  hash.update(readFileSync(filePath));
  hash.update("\0");
}

function hashGitHeadAndIndex(gitDir: string, commonDir: string): { headHash: string; indexHash: string } {
  const headHash = createHash("sha256");
  const headPath = join(gitDir, "HEAD");
  const headRaw = existsSync(headPath) ? readFileSync(headPath, "utf8").trim() : "";
  headHash.update(`HEAD:${headRaw}\0`);
  if (headRaw.startsWith("ref: ")) {
    const refRel = headRaw.slice(5).trim();
    hashOptionalFile(headHash, "gitref", join(gitDir, refRel));
    hashOptionalFile(headHash, "commonref", join(commonDir, refRel));
    hashOptionalFile(headHash, "packed", join(commonDir, "packed-refs"));
  }
  const indexHash = createHash("sha256");
  hashOptionalFile(indexHash, "index", join(gitDir, "index"));
  hashOptionalFile(indexHash, "cfg", join(gitDir, "config"));
  hashOptionalFile(indexHash, "commoncfg", join(commonDir, "config"));
  hashOptionalFile(indexHash, "exclude", join(commonDir, "info", "exclude"));
  return { headHash: headHash.digest("hex"), indexHash: indexHash.digest("hex") };
}

type TreeWalkState = {
  repoCwd: string;
  standardIgnore: boolean;
  hash: ReturnType<typeof createHash>;
  count: number;
};

function hashTreeEntry(relDir: string, name: string, state: TreeWalkState): boolean {
  if (!relDir && name === ".git") return true;
  const rel = relDir ? `${relDir}/${name}` : name;
  const full = join(state.repoCwd, rel);
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isDirectory()) {
    const ignored = !relDir && state.standardIgnore && (name === "node_modules" || name === ".superman-ci");
    if (ignored) {
      state.hash.update(`ign:${name}\0`);
      return true;
    }
    state.hash.update(`d:${rel}\0`);
    return walkTreeIntoHash(rel, state);
  }
  state.count += 1;
  if (state.count > MAX_FINGERPRINT_FILES) return false;
  if (stat.isSymbolicLink()) {
    state.hash.update(`l:${rel}:${readlinkSync(full)}\0`);
    return true;
  }
  if (!stat.isFile() || stat.size > MAX_FINGERPRINT_FILE_BYTES) return false;
  state.hash.update(`f:${rel}:${String(stat.mode & 0o111)}\0`);
  state.hash.update(readFileSync(full));
  state.hash.update("\0");
  return true;
}

function walkTreeIntoHash(relDir: string, state: TreeWalkState): boolean {
  const absDir = relDir ? join(state.repoCwd, relDir) : state.repoCwd;
  for (const name of readdirSync(absDir).sort()) {
    if (!hashTreeEntry(relDir, name, state)) return false;
  }
  return true;
}

function computeRepoFingerprint(
  repoCwd: string,
): { headHash: string; indexHash: string; treeHash: string } | undefined {
  try {
    const dirs = resolveRepoGitDirs(repoCwd);
    if (!dirs) return undefined;
    const { headHash, indexHash } = hashGitHeadAndIndex(dirs.gitDir, dirs.commonDir);
    const giPath = join(repoCwd, ".gitignore");
    const standardIgnore = existsSync(giPath) && readFileSync(giPath, "utf8") === STANDARD_STAGE_GITIGNORE;
    const treeHash = createHash("sha256");
    treeHash.update(`${headHash}\0${indexHash}\0`);
    const state: TreeWalkState = { repoCwd, standardIgnore, hash: treeHash, count: 0 };
    if (!walkTreeIntoHash("", state)) return undefined;
    return { headHash, indexHash, treeHash: treeHash.digest("hex") };
  } catch {
    return undefined;
  }
}

function resolveStateCachedGit(
  repoCwd: string,
  stateKey: string,
  options: SpawnCommandOptions,
): Promise<CapturedGitResult> {
  const accel = getRepoAccel(repoCwd);
  const hit = accel.stateCmds.get(stateKey);
  if (hit) return hit;
  const pending = captureRealGit(options).then((res) => {
    if (res.code !== 0) accel.stateCmds.delete(stateKey);
    return res;
  });
  accel.stateCmds.set(stateKey, pending);
  return pending;
}

async function resolveGitStatusCached(
  repoCwd: string,
  treeHash: string,
  options: SpawnCommandOptions,
): Promise<CapturedGitResult> {
  const accel = getRepoAccel(repoCwd);
  if (accel.cleanStates.has(treeHash)) {
    return { stdout: new Uint8Array(), stderr: new Uint8Array(), code: 0, signal: null };
  }
  const exactKey = `${treeHash}\0${options.args.join("\0")}`;
  const exactHit = accel.stateCmds.get(exactKey);
  if (exactHit) return exactHit;
  const isWholeTree = options.args.length === 3 && options.args[1] === "--porcelain=v1" && options.args[2] === "-z";
  const wholeArgs = ["status", "--porcelain=v1", "-z"];
  const wholeKey = `${treeHash}\0${wholeArgs.join("\0")}`;
  const wholeRes = await resolveStateCachedGit(repoCwd, wholeKey, { ...options, args: wholeArgs });
  if (wholeRes.code === 0 && wholeRes.stdout.byteLength === 0) {
    accel.cleanStates.add(treeHash);
    return wholeRes;
  }
  if (isWholeTree) return wholeRes;
  return resolveStateCachedGit(repoCwd, exactKey, options);
}

async function resolveLsFilesCached(
  repoCwd: string,
  indexHash: string,
  targetPath: string,
  options: SpawnCommandOptions,
): Promise<CapturedGitResult> {
  const accel = getRepoAccel(repoCwd);
  let trackedPromise = accel.trackedByIndex.get(indexHash);
  if (!trackedPromise) {
    trackedPromise = captureRealGit({ ...options, args: ["ls-files", "-z"] }).then((res) => {
      if (res.code !== 0) {
        accel.trackedByIndex.delete(indexHash);
        return undefined;
      }
      return new Set(new TextDecoder().decode(res.stdout).split("\0").filter(Boolean));
    });
    accel.trackedByIndex.set(indexHash, trackedPromise);
  }
  const tracked = await trackedPromise;
  if (!tracked) return captureRealGit(options);
  const matches: string[] = [];
  for (const file of tracked) {
    if (file === targetPath || file.startsWith(`${targetPath}/`)) matches.push(file);
  }
  matches.sort();
  return okResult(matches.length > 0 ? `${matches.join("\n")}\n` : "");
}

function tryAccelerateStateGit(repoCwd: string, options: SpawnCommandOptions): Promise<CapturedGitResult> | undefined {
  const { args } = options;
  if (args.length === 3 && args[0] === "rev-parse" && args[1] === "--verify" && args[2] === "HEAD^{commit}") {
    return resolveCommitVerifyViaBatch(repoCwd, "HEAD^{commit}", options);
  }
  const isSymbolicHead =
    args.length === 4 && args[0] === "symbolic-ref" && args[1] === "--short" && args[2] === "-q" && args[3] === "HEAD";
  const isLiteralLsFile =
    args.length === 4 && args[0] === "--literal-pathspecs" && args[1] === "ls-files" && args[2] === "--";
  const isStatus =
    args[0] === "status" && args[1] === "--porcelain=v1" && args[2] === "-z" && (args.length === 3 || args[3] === "--");
  if (!isSymbolicHead && !isLiteralLsFile && !isStatus) return undefined;
  const dirs = resolveRepoGitDirs(repoCwd);
  if (!dirs) return undefined;
  if (isSymbolicHead) {
    const headPath = join(dirs.gitDir, "HEAD");
    const headRaw = existsSync(headPath) ? readFileSync(headPath, "utf8").trim() : "";
    return resolveStateCachedGit(repoCwd, `symref\0${headRaw}`, options);
  }
  if (isLiteralLsFile) {
    const { indexHash } = hashGitHeadAndIndex(dirs.gitDir, dirs.commonDir);
    return resolveLsFilesCached(repoCwd, indexHash, args[3] as string, options);
  }
  const fp = computeRepoFingerprint(repoCwd);
  return fp ? resolveGitStatusCached(repoCwd, fp.treeHash, options) : undefined;
}

function spawnAcceleratedGit(realGit: ExecHost, defaultCwd: string | undefined, options: SpawnCommandOptions): unknown {
  const repoCwd = options.cwd ?? defaultCwd;
  const resolvedOptions = options.cwd === undefined && repoCwd !== undefined ? { ...options, cwd: repoCwd } : options;
  const canAccelerate =
    repoCwd !== undefined &&
    resolvedOptions.stdin !== "piped" &&
    !hasCustomGitEnv(resolvedOptions.env) &&
    existsSync(join(repoCwd, ".git"));
  if (canAccelerate) {
    const accelerated =
      tryAccelerateBatchPlumbing(repoCwd, resolvedOptions) ??
      tryAccelerateTopologyRevParse(repoCwd, resolvedOptions) ??
      tryAccelerateStateGit(repoCwd, resolvedOptions) ??
      (isCacheableReadOnlyGitArgs(resolvedOptions.args)
        ? resolveImmutableGitCommand(repoCwd, resolvedOptions)
        : undefined);
    if (accelerated) return promiseToChild(accelerated);
  }
  const customPath = resolvedOptions.env?.PATH !== undefined && resolvedOptions.env.PATH !== (process.env.PATH ?? "");
  const gitProg = customPath ? "git" : REAL_GIT_BIN;
  return new (realGit.Command as unknown as new (p: string, o: unknown) => { spawn: () => unknown })(
    gitProg,
    resolvedOptions,
  ).spawn();
}

export function makeFastGitHost(defaultCwd?: string): ExecHost {
  const realGit = nodeHost();
  return {
    Command: class FastGitCommand {
      constructor(
        private readonly program: string,
        private readonly options: SpawnCommandOptions,
      ) {}
      spawn() {
        if (this.program === "git") return spawnAcceleratedGit(realGit, defaultCwd, this.options);
        return new (realGit.Command as unknown as new (p: string, o: unknown) => { spawn: () => unknown })(
          this.program,
          this.options,
        ).spawn();
      }
    } as unknown as ExecHost["Command"],
    kill(pid: number, signal: string) {
      realGit.kill(pid, signal);
    },
    cwd: () => defaultCwd ?? process.cwd(),
    execPath: () => getDummyExecPath(),
  };
}

export const runStageQuality = (value: Record<string, unknown>) =>
  evaluateFullStageQuality(value as unknown as Parameters<typeof evaluateFullStageQuality>[0]);

export function writeRepoFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

export function installCheckerBins(root: string, contents: Record<string, string>): void {
  writeRepoFile(root, "node_modules/.bin/deno", "#!/usr/bin/env node\nconsole.log('deno');\n");
  for (const [name, body] of Object.entries(contents)) {
    writeRepoFile(root, `node_modules/.bin/${name}`, body);
  }
}

export function stageTestEnv(
  cwd: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const localDeno = join(cwd, "node_modules", ".bin", "deno");
  return cleanAffectedEnv({
    GIT_OPTIONAL_LOCKS: "0",
    ...(existsSync(localDeno) ? { SUPERMAN_DENO_BIN: localDeno } : {}),
    ...extra,
  });
}

export function makeHybridHost(
  cwd: string,
  rows: readonly Row[],
): { host: ReturnType<typeof nodeHost>; calls: Call[] } {
  const realGit = makeFastGitHost(cwd);
  const denoRow: Row = [
    ({ program, args }: { program: string; args: string[] }) => program.endsWith("deno") && args[0] === "--version",
    { status: 0, stdout: "deno 2.9.8\n" },
  ];
  const { host: fakeTools, calls } = responderHost([denoRow, ...rows], cwd);
  const host = {
    Command: class HybridCommand {
      private readonly inner: { spawn: () => unknown };
      constructor(program: string, options: SpawnCommandOptions) {
        this.inner =
          program === "git"
            ? new (realGit.Command as unknown as new (p: string, o: unknown) => { spawn: () => unknown })(
                program,
                options,
              )
            : new (fakeTools.Command as unknown as new (p: string, o: unknown) => { spawn: () => unknown })(
                program,
                options,
              );
      }
      spawn() {
        return this.inner.spawn();
      }
    } as unknown as ReturnType<typeof nodeHost>["Command"],
    kill() {},
    cwd: () => cwd,
    execPath: () => getDummyExecPath(),
  };
  return { host, calls };
}

function buildStageConfigJson(affectedPatch: Record<string, unknown>): string {
  const cfg = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  cfg.affected = {
    enabled: true,
    providers: "auto",
    typecheck: {
      mode: "verified-projects",
      projects: [
        {
          id: "widget",
          root: "apps/widget",
          match: ["apps/widget/**"],
          command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "apps/widget/tsconfig.json"],
        },
      ],
    },
    global: [],
    links: [],
    globs: [
      {
        match: "apps/widget/**",
        target: "projects:widget",
        test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"],
      },
    ],
    ignore: ["docs/**", ".scratch/**"],
    forceFull: [],
    missWindowPrs: 50,
    missResetAt: null,
    safetyLedgerMaxAgeHours: 48,
    cache: {
      local: true,
      actions: false,
      resetAt: null,
      remote: { url: null, bucketPrefix: "superman", publicKey: null },
    },
    deploy: {},
    ...affectedPatch,
  };
  return `${JSON.stringify(cfg, null, 2)}\n`;
}

function getBaseStageTemplate(): StageRepoTemplate {
  if (baseStageTemplate && existsSync(baseStageTemplate.dir)) return baseStageTemplate;
  const dir = makeWorkerTempDir("superman-cache-stage-tpl-");
  stageGitIn(dir, "init", "-b", "main");
  writeRepoFile(dir, "superman.config.json", buildStageConfigJson({}));
  for (const [rel, body] of Object.entries(BASE_STAGE_FILES)) writeRepoFile(dir, rel, body);
  stageGitIn(dir, "add", "-A");
  stageGitIn(dir, "commit", "-m", "base");
  const cfg = loadConfig(dir).config as SupermanConfig;
  writeValidSafetyLedger(dir, cfg, "2026-12-08T00:00:00.000Z");
  baseStageTemplate = { dir, baseSha: readHeadSha(dir), cfg };
  return baseStageTemplate;
}

function getVariantStageTemplate(
  affectedPatch: Record<string, unknown>,
  extraFiles: Record<string, string>,
): StageRepoTemplate {
  const hasPatch = Object.keys(affectedPatch).length > 0;
  const hasExtra = Object.keys(extraFiles).length > 0;
  const base = getBaseStageTemplate();
  if (!hasPatch && !hasExtra) return base;
  const key = JSON.stringify({ affectedPatch, extraFiles });
  const hit = variantTemplates.get(key);
  if (hit && existsSync(hit.dir)) return hit;
  const dir = makeWorkerTempDir("superman-cache-stage-var-");
  cpSync(base.dir, dir, { recursive: true });
  const changedPaths: string[] = [];
  if (hasPatch) {
    writeRepoFile(dir, "superman.config.json", buildStageConfigJson(affectedPatch));
    changedPaths.push("superman.config.json");
  }
  for (const [rel, body] of Object.entries(extraFiles)) {
    writeRepoFile(dir, rel, body);
    changedPaths.push(rel);
  }
  if (hasExtra) {
    stageGitIn(dir, "add", "--", ...changedPaths);
    stageGitIn(dir, "commit", "--amend", "--no-edit");
  } else {
    stageGitIn(dir, "commit", "--amend", "--no-edit", "--", ...changedPaths);
  }
  const cfg = hasPatch ? (loadConfig(dir).config as SupermanConfig) : base.cfg;
  if (hasPatch) writeValidSafetyLedger(dir, cfg, "2026-12-08T00:00:00.000Z");
  const built: StageRepoTemplate = { dir, baseSha: readHeadSha(dir), cfg };
  variantTemplates.set(key, built);
  return built;
}

export function createStageCacheRepo(
  dirs: string[],
  affectedPatch: Record<string, unknown>,
  extraFiles: Record<string, string>,
): { cwd: string; baseSha: string; cfg: SupermanConfig } {
  const variant = getVariantStageTemplate(affectedPatch, extraFiles);
  const cwd = mkdtempSync(join(tmpdir(), "superman-cache-stage-"));
  dirs.push(cwd);
  cpSync(variant.dir, cwd, { recursive: true });
  return { cwd, baseSha: variant.baseSha, cfg: structuredClone(variant.cfg) };
}

export function createEmptyGitRepo(prefix: string, dirs: string[]): string {
  if (!emptyGitTemplateDir || !existsSync(emptyGitTemplateDir)) {
    const tpl = makeWorkerTempDir("superman-empty-git-tpl-");
    stageGitIn(tpl, "init", "-q", "-b", "main");
    emptyGitTemplateDir = tpl;
  }
  const cwd = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(cwd);
  cpSync(emptyGitTemplateDir, cwd, { recursive: true });
  return cwd;
}

export function cleanupStageCacheDirs(dirs: string[]): void {
  const removed = dirs.splice(0);
  for (const dir of removed) {
    const normalized = normalizeRepoKey(dir);
    for (const [key, accel] of repoAccelMap) {
      if (key === normalized || key.startsWith(`${normalized}${sep}`)) {
        try {
          accel.reader?.close();
        } catch {}
        repoAccelMap.delete(key);
      }
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

function makeJscpdReport(nowIso: string, pct: number): string {
  const lines = 10;
  const dupLines = Math.round((lines * pct) / 100);
  const tokens = 100;
  const dupTokens = Math.round((tokens * pct) / 100);
  const total = {
    clones: 0,
    duplicatedLines: dupLines,
    duplicatedTokens: dupTokens,
    lines,
    newClones: 0,
    newDuplicatedLines: 0,
    percentage: pct,
    percentageTokens: pct,
    sources: 1,
    tokens,
  };
  return JSON.stringify({
    duplicates: [],
    statistics: { detectionDate: nowIso, formats: { typescript: total }, total },
  });
}

export function makeStandardToolRows(cwd: string, jscpdFail = false): Row[] {
  return [
    [
      ({ args }: { args: string[] }) => args.includes("knip") && args.includes("--version"),
      { status: 0, stdout: "6.43.0\n" },
    ],
    [
      ({ args }: { args: string[] }) => args.includes("knip"),
      { status: 0, stdout: JSON.stringify({ files: [], issues: [] }) },
    ],
    [
      ({ args }: { args: string[] }) => args.includes("biome") && args.includes("--version"),
      { status: 0, stdout: "Version: 2.6.4\n" },
    ],
    [
      ({ args }: { args: string[] }) => args.includes("biome"),
      { status: 0, stdout: JSON.stringify({ diagnostics: [] }) },
    ],
    [
      ({ args }: { args: string[] }) => args.includes("jscpd") && args.includes("--version"),
      { status: 0, stdout: "jscpd 5.4.2\n" },
    ],
    [
      ({ args }: { args: string[] }) => args.includes("jscpd"),
      ({ args, cwd: toolCwd }: { args: string[]; cwd?: string }) => {
        if (jscpdFail) return { status: 1, stderr: "jscpd error" };
        const outIdx = args.indexOf("--output");
        const outDir = outIdx >= 0 ? (args[outIdx + 1] as string) : join(toolCwd ?? cwd, ".superman-ci", "duplication");
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "jscpd-report.json"), makeJscpdReport(FIXED_STAGE_NOW().toISOString(), 0), "utf8");
        return { status: 0, stdout: "" };
      },
    ],
    [({ args }: { args: string[] }) => args.includes("vitest"), { status: 0, stdout: `${VITEST_PASS_JSON}\n` }],
    [() => true, { status: 0, stdout: "" }],
  ];
}

export function countJsonFiles(rootDir: string): number {
  if (!existsSync(rootDir)) return 0;
  let count = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop() as string;
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.name.endsWith(".json")) count += 1;
    }
  }
  return count;
}
