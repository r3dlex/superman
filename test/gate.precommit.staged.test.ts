import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { preCommit } from "../src/gates/preCommit.ts";
import { configTemplate } from "../src/templates/config.ts";
import { nodeHost, type Reply, type Row, responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

const directories: string[] = [];
const FIXED_NOW = () => new Date("2026-12-06T12:00:00.000Z");

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      GIT_AUTHOR_NAME: "tester",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "tester",
      GIT_COMMITTER_EMAIL: "tester@example.com",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function installPassTools(binDir: string): void {
  for (const name of ["archgate", "tsrs", "biome", "vitest", "knip", "jscpd"]) {
    const file = join(binDir, name);
    writeFileSync(file, `#!${process.execPath}\nprocess.exit(0);\n`, "utf8");
    chmodSync(file, 0o755);
  }
}

function createRepo(ticketKind: "behavior" | "knowledge" = "behavior"): { cwd: string; env: Record<string, string> } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-precommit-staged-"));
  const binDir = mkdtempSync(join(tmpdir(), "superman-precommit-bin-"));
  directories.push(cwd, binDir);
  installPassTools(binDir);
  git(cwd, "init", "-b", "main");
  const config = JSON.parse(
    configTemplate({
      repoKind: "ts",
      repo: "r3dlex/demo",
      approver: "alice",
      appId: 12345,
      appSlug: "demo-bot",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  const gates = config.gates as Record<string, unknown>;
  gates.comments = { enabled: false };
  gates.typecheck = ["tsrs", "--noEmit"];
  gates.lint = ["biome", "ci"];
  gates.lintStaged = ["biome", "check"];
  gates.test = ["vitest", "run"];
  gates.testRelated = ["vitest", "related", "--run"];
  gates.knip = { enabled: false };
  gates.jscpd = { enabled: false };
  writeFile(cwd, "superman.config.json", `${JSON.stringify(config, null, 2)}\n`);
  writeFile(cwd, ".scratch/demo/spec.md", "# Demo spec\n");
  writeFile(
    cwd,
    ".scratch/demo/issues/01-feature.md",
    `# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** ${ticketKind}\n`,
  );
  writeFile(cwd, "src/a.ts", "export const a = 1;\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "base");
  const baseSha = git(cwd, "rev-parse", "HEAD");
  git(cwd, "update-ref", "refs/remotes/origin/main", baseSha);
  return { cwd, env: { ...process.env, ARCHGATE_BIN: "", PATH: `${binDir}:${process.env.PATH ?? ""}` } };
}

describe("preCommit — staged index-commit G4/G8 preflight when origin/<baseBranch> exists", () => {
  test("preCommit accepts a valid staged brought ticket", async () => {
    const { cwd, env } = createRepo();
    git(cwd, "checkout", "-b", "ticket/demo-02");
    writeFile(
      cwd,
      ".scratch/demo/issues/02-bugfix.md",
      "# 02: Bugfix\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n",
    );
    writeFile(cwd, "src/a.ts", "export const a = 2;\n");
    git(cwd, "add", ".scratch/demo/issues/02-bugfix.md", "src/a.ts");
    const indexBefore = readFileSync(join(cwd, ".git", "index"));

    const ok = await preCommit(cwd, { host: nodeHost(), env, now: FIXED_NOW });
    expect(ok.code, ok.stderr).toBe(0);
    expect(readFileSync(join(cwd, ".git", "index")).equals(indexBefore)).toBe(true);
  });

  test("preCommit refuses a staged brought ticket of Kind knowledge", async () => {
    const { cwd, env } = createRepo();
    git(cwd, "checkout", "-b", "ticket/demo-02");
    writeFile(
      cwd,
      ".scratch/demo/issues/02-bugfix.md",
      "# 02: Bugfix\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** knowledge\n",
    );
    writeFile(cwd, "src/a.ts", "export const a = 2;\n");
    git(cwd, "add", ".scratch/demo/issues/02-bugfix.md", "src/a.ts");
    const badKind = await preCommit(cwd, { host: nodeHost(), env, now: FIXED_NOW });
    expect(badKind.code).toBe(1);
    expect(badKind.stderr).toContain("brought ticket");
  });

  test("preCommit refuses a staged spec.md edit beside a valid brought ticket", async () => {
    const { cwd, env } = createRepo();
    git(cwd, "checkout", "-b", "ticket/demo-02");
    writeFile(
      cwd,
      ".scratch/demo/issues/02-bugfix.md",
      "# 02: Bugfix\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n",
    );
    writeFile(cwd, ".scratch/demo/spec.md", "# Edited spec\n");
    writeFile(cwd, "src/a.ts", "export const a = 2;\n");
    git(cwd, "add", ".scratch/demo/issues/02-bugfix.md", ".scratch/demo/spec.md", "src/a.ts");
    const specEdit = await preCommit(cwd, { host: nodeHost(), env, now: FIXED_NOW });
    expect(specEdit.code).toBe(1);
  });

  test("refuses non-Status ticket edits, knowledge ticket code edits, and unknown branches before tools", async () => {
    const { cwd, env } = createRepo("behavior");
    git(cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(
      cwd,
      ".scratch/demo/issues/01-feature.md",
      "# 01: Changed title\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n",
    );
    git(cwd, "add", ".scratch/demo/issues/01-feature.md");
    const bodyEdit = await preCommit(cwd, { host: nodeHost(), env, now: FIXED_NOW });
    expect(bodyEdit.code).toBe(1);

    git(cwd, "checkout", "-b", "weird/branch");
    const unknown = await preCommit(cwd, { host: nodeHost(), env, now: FIXED_NOW });
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("weird/branch");

    const knowledge = createRepo("knowledge");
    git(knowledge.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(knowledge.cwd, "src/a.ts", "export const a = 2;\n");
    git(knowledge.cwd, "add", "src/a.ts");
    const kFail = await preCommit(knowledge.cwd, { host: nodeHost(), env: knowledge.env, now: FIXED_NOW });
    expect(kFail.code).toBe(1);
    expect(kFail.stderr).toContain("knowledge");
    const receiptsDir = join(knowledge.cwd, ".git", "superman", "receipts");
    const files = readdirSync(receiptsDir);
    expect(files.length).toBeGreaterThan(0);
    const receipt = JSON.parse(readFileSync(join(receiptsDir, files[0] as string), "utf8"));
    expect(receipt.verdict).toBe("fail");
  });

  test("records MERGE_HEAD parents in the staged index commit during a merge of origin/main", async () => {
    const { cwd, env } = createRepo("behavior");
    git(cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(cwd, "src/a.ts", "export const a = 2;\n");
    git(cwd, "add", "src/a.ts");
    git(cwd, "commit", "-m", "ticket change");

    git(cwd, "checkout", "main");
    writeFile(cwd, "CODEOWNERS", "* @alice\n");
    git(cwd, "add", "CODEOWNERS");
    git(cwd, "commit", "-m", "main protected update");
    const newMain = git(cwd, "rev-parse", "HEAD");
    git(cwd, "update-ref", "refs/remotes/origin/main", newMain);

    git(cwd, "checkout", "ticket/demo-01");
    git(cwd, "merge", "--no-commit", "--no-ff", "origin/main");

    const merged = await preCommit(cwd, { host: nodeHost(), env, now: FIXED_NOW });
    expect(merged.code, merged.stderr).toBe(0);
  });
});

type VirtualStagedOptions = {
  branch?: string;
  head?: string | null;
  baseSha?: string | null;
  baseError?: boolean;
  pathsReply?: Reply;
  writeTreeReply?: Reply;
  commitTreeReply?: Reply;
  staged?: string;
  baseFiles?: Record<string, string>;
  snapFiles?: Record<string, string>;
  diffFiles?: string[];
  ticketDiff?: string;
  mergeHead?: string;
  omitBranches?: boolean;
  customBranches?: { spec: string; ticket: string };
  protectedFields?: Array<{ file: string; pointers: string[] }>;
  gates?: Record<string, unknown>;
};

const V_BASE = "1".repeat(40);
const V_HEAD = "2".repeat(40);
const V_SNAP = "3".repeat(40);
const V_TREE = "4".repeat(40);
const V_MERGE = "5".repeat(40);

function lsTreePayload(files: Record<string, string>): string {
  return Object.keys(files)
    .sort()
    .map((path) => `100644 blob ${"a".repeat(40)}\t${path}\0`)
    .join("");
}

function setupVirtualPreCommit(opts: VirtualStagedOptions = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "superman-vprecommit-"));
  directories.push(cwd);
  mkdirSync(join(cwd, ".git", "objects"), { recursive: true });
  writeFileSync(join(cwd, ".git", "index"), "FAKE-INDEX", "utf8");
  if (opts.mergeHead) writeFileSync(join(cwd, ".git", "MERGE_HEAD"), `${opts.mergeHead}\n`, "utf8");
  const config = JSON.parse(
    configTemplate({
      repoKind: "ts",
      repo: "r3dlex/demo",
      approver: "alice",
      appId: 12345,
      appSlug: "demo-bot",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  const gates = config.gates as Record<string, unknown>;
  gates.comments = { enabled: false };
  gates.typecheck = ["tsrs", "--noEmit"];
  gates.lint = ["biome", "ci"];
  gates.lintStaged = ["biome", "check"];
  gates.test = ["vitest", "run"];
  gates.testRelated = ["vitest", "related", "--run"];
  gates.knip = { enabled: false };
  gates.jscpd = { enabled: false };
  if (opts.gates) {
    for (const [key, value] of Object.entries(opts.gates)) {
      if (value === undefined) delete gates[key];
      else gates[key] = value;
    }
  }
  if (opts.omitBranches) delete config.branches;
  if (opts.customBranches) config.branches = opts.customBranches;
  if (opts.protectedFields) (config.paths as Record<string, unknown>).protectedFields = opts.protectedFields;
  writeFile(cwd, "superman.config.json", `${JSON.stringify(config, null, 2)}\n`);

  const branch = opts.branch ?? "ticket/demo-01";
  const baseFiles = opts.baseFiles ?? {
    ".scratch/demo/spec.md": "# Demo\n",
    ".scratch/demo/issues/01-feature.md":
      "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    "src/a.ts": "export const a = 1;\n",
  };
  const snapFiles = opts.snapFiles ?? { ...baseFiles, "src/a.ts": "export const a = 2;\n" };
  const diffFiles = opts.diffFiles ?? ["src/a.ts"];
  const baseSha = opts.baseSha === undefined ? V_BASE : opts.baseSha;
  const head = opts.head === undefined ? V_HEAD : opts.head;

  const rows: Row[] = [
    [({ program, args }) => program === "git" && args[1] === "--show-toplevel", { stdout: `${cwd}\n` }],
    [
      ({ program, args }) => program === "git" && args[0] === "diff" && args.includes("--cached"),
      { stdout: opts.staged ?? "M\0src/a.ts\0" },
    ],
    [({ program, args }) => program === "git" && args[0] === "symbolic-ref", { stdout: `${branch}\n` }],
    [
      ({ program, args }) => program === "git" && args[0] === "rev-parse" && args.includes("HEAD"),
      head ? { stdout: `${head}\n` } : { status: 128, stderr: "unborn\n" },
    ],
    [
      ({ program, args }) => program === "git" && args.includes("origin/main^{commit}"),
      opts.baseError
        ? { throwNotFound: true }
        : baseSha
          ? { stdout: `${baseSha}\n` }
          : { status: 128, stderr: "unknown rev\n" },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "rev-parse" && args.includes("objects"),
      opts.pathsReply ?? { stdout: ".git/objects\n.git/index\n" },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "write-tree",
      opts.writeTreeReply ?? { stdout: `${V_TREE}\n` },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "rev-parse" && args.includes("MERGE_HEAD"),
      { stdout: ".git/MERGE_HEAD\n" },
    ],
    [
      ({ program, args }) => program === "git" && args.includes("commit-tree"),
      opts.commitTreeReply ?? { stdout: `${V_SNAP}\n` },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.at(-1) === V_BASE,
      { stdout: lsTreePayload(baseFiles) },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.at(-1) === V_SNAP,
      { stdout: lsTreePayload(snapFiles) },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "diff" && args.includes("--name-only"),
      ({ args }) => {
        const dash = args.indexOf("--");
        const prefix = dash >= 0 ? args[dash + 1] : undefined;
        const filtered = prefix ? diffFiles.filter((f) => f === prefix || f.startsWith(`${prefix}/`)) : diffFiles;
        return { stdout: filtered.length ? `${filtered.join("\0")}\0` : "" };
      },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "diff" && args.includes("-U0"),
      { stdout: opts.ticketDiff ?? "@@ -5 +5 @@\n-**Status:** ready-for-agent\n+**Status:** resolved\n" },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "show",
      ({ args }) => {
        const spec = args[1] ?? "";
        const colon = spec.indexOf(":");
        const rev = spec.slice(0, colon);
        const path = spec.slice(colon + 1);
        const map = rev === V_BASE ? baseFiles : snapFiles;
        const hit = map[path];
        return hit !== undefined ? { stdout: hit } : { status: 128, stderr: "missing" };
      },
    ],
    [
      ({ program, args }) => program === "git" && args.includes("superman/receipts"),
      { stdout: ".git/superman/receipts\n" },
    ],
    [
      ({ program }) =>
        program === "archgate" ||
        program === "tsrs" ||
        program === "biome" ||
        program === "vitest" ||
        program === "cargo",
      {},
    ],
  ];
  const { host, calls } = responderHost(rows, cwd);
  const readLatestReceipt = () => {
    const dir = join(cwd, ".git", "superman", "receipts");
    const files = readdirSync(dir);
    return JSON.parse(readFileSync(join(dir, files[0] as string), "utf8")) as {
      verdict: string;
      results: Array<{ gate: string; status: string; reason?: string }>;
    };
  };
  return { cwd, host, calls, readLatestReceipt };
}

describe("preCommit — stagedSnapshotPreflight unit branches via responderHost", () => {
  test("preCommit staged snapshot preflight fails closed on git metadata, write-tree, and commit-tree errors and cleans up temp store", async () => {
    for (const pathsReply of [
      { status: 128, stderr: "fail" },
      { stdout: ".git/objects\n" },
      { stdout: "\n.git/index\n" },
    ]) {
      const { cwd, host } = setupVirtualPreCommit({ pathsReply });
      const res = await preCommit(cwd, { host, env: { PATH: "/bin" }, now: FIXED_NOW });
      expect(res.code).toBe(2);
      expect(res.stderr).toBe("gate pre-commit: cannot resolve Git metadata\n");
    }

    const wtFail = setupVirtualPreCommit({
      writeTreeReply: { status: 128, stdout: "fake-tree\n", stderr: "bad index" },
    });
    const wtRes = await preCommit(wtFail.cwd, {
      host: wtFail.host,
      env: { PATH: "/bin", CUSTOM_PREFLIGHT: "yes" },
      now: FIXED_NOW,
    });
    expect(wtRes.code).toBe(2);
    expect(wtRes.stderr).toBe("gate pre-commit: cannot snapshot staged index\n");
    const wtCall = wtFail.calls.find((c) => c.args[0] === "write-tree");
    expect(wtCall?.env?.CUSTOM_PREFLIGHT).toBe("yes");
    expect(wtCall?.env?.GIT_OBJECT_DIRECTORY).toBeTruthy();
    expect(wtCall?.env?.GIT_ALTERNATE_OBJECT_DIRECTORIES).toBe(resolve(wtFail.cwd, ".git/objects"));
    expect(wtCall?.env?.GIT_INDEX_FILE).toBeTruthy();
    expect(wtCall?.env?.GIT_INDEX_FILE).not.toBe(resolve(wtFail.cwd, ".git/index"));
    expect(existsSync(dirname(wtCall?.env?.GIT_OBJECT_DIRECTORY as string))).toBe(false);

    const ctFail = setupVirtualPreCommit({ commitTreeReply: { status: 128, stderr: "bad tree" } });
    const ctRes = await preCommit(ctFail.cwd, { host: ctFail.host, env: { PATH: "/bin" }, now: FIXED_NOW });
    expect(ctRes.code).toBe(2);
    expect(ctRes.stderr).toBe("gate pre-commit: cannot commit staged snapshot\n");
    const ctCall = ctFail.calls.find((c) => c.args.includes("commit-tree"));
    expect(existsSync(dirname(ctCall?.env?.GIT_OBJECT_DIRECTORY as string))).toBe(false);
  });

  test("preCommit staged snapshot preflight fails closed on ENOBUFS even when git exits 0", async () => {
    const wtOverflow = setupVirtualPreCommit({ writeTreeReply: { status: 0, stdout: "a".repeat(1024 * 1024 + 16) } });
    const wtOvRes = await preCommit(wtOverflow.cwd, { host: wtOverflow.host, env: { PATH: "/bin" }, now: FIXED_NOW });
    expect(wtOvRes.code).toBe(2);
    expect(wtOvRes.stderr).toBe("gate pre-commit: cannot snapshot staged index\n");
  });

  test("preCommit falls back cleanly on unborn HEAD, missing origin/main, or git errors while still enforcing protected paths", async () => {
    const unborn = setupVirtualPreCommit({ head: null });
    const unbornRes = await preCommit(unborn.cwd, { host: unborn.host, env: { PATH: "/bin" }, now: FIXED_NOW });
    expect(unbornRes.code, unbornRes.stderr).toBe(0);
    const unbornReceipt = unborn.readLatestReceipt();
    expect(unbornReceipt.results.find((r) => r.gate === "G4")).toEqual({
      gate: "G4",
      status: "pass",
      reason: "index scope",
    });
    expect(unbornReceipt.results.find((r) => r.gate === "G8")).toBeUndefined();

    const noBase = setupVirtualPreCommit({ baseSha: null });
    const noBaseRes = await preCommit(noBase.cwd, { host: noBase.host, env: { PATH: "/bin" }, now: FIXED_NOW });
    expect(noBaseRes.code, noBaseRes.stderr).toBe(0);
    expect(noBase.readLatestReceipt().results.find((r) => r.gate === "G4")?.reason).toBe("index scope");

    const baseErr = setupVirtualPreCommit({ baseError: true });
    const baseErrRes = await preCommit(baseErr.cwd, { host: baseErr.host, env: { PATH: "/bin" }, now: FIXED_NOW });
    expect(baseErrRes.code, baseErrRes.stderr).toBe(0);

    const fallbackProtected = setupVirtualPreCommit({ baseSha: null, staged: "M\0CODEOWNERS\0" });
    const fpRes = await preCommit(fallbackProtected.cwd, {
      host: fallbackProtected.host,
      env: { PATH: "/bin" },
      now: FIXED_NOW,
    });
    expect(fpRes.code).toBe(1);
    expect(fpRes.stderr).toContain("protected path on ticket branch: CODEOWNERS");
  });

  test("preCommit staged snapshot preflight passes CRLF paths, MERGE_HEAD parents, default env/branches, and Status-only ticket edits", async () => {
    const statusEdit = setupVirtualPreCommit({
      pathsReply: { stdout: ".git/objects\r\n.git/index\r\n" },
      mergeHead: V_MERGE,
      omitBranches: true,
      diffFiles: [".scratch/demo/issues/01-feature.md", "src/a.ts"],
      snapFiles: {
        ".scratch/demo/spec.md": "# Demo\n",
        ".scratch/demo/issues/01-feature.md":
          "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n",
        "src/a.ts": "export const a = 2;\n",
      },
    });
    const prevArchgateBin = process.env.ARCHGATE_BIN;
    delete process.env.ARCHGATE_BIN;
    let okRes: Awaited<ReturnType<typeof preCommit>>;
    try {
      okRes = await preCommit(statusEdit.cwd, { host: statusEdit.host, now: FIXED_NOW });
    } finally {
      if (prevArchgateBin === undefined) delete process.env.ARCHGATE_BIN;
      else process.env.ARCHGATE_BIN = prevArchgateBin;
    }
    expect(okRes.code, okRes.stderr).toBe(0);
    const ctCall = statusEdit.calls.find((c) => c.args.includes("commit-tree"));
    expect(ctCall?.args).toEqual([
      "-c",
      "commit.gpgSign=false",
      "commit-tree",
      V_TREE,
      "-p",
      "HEAD",
      "-p",
      V_MERGE,
      "-m",
      "superman staged snapshot",
    ]);
    expect(ctCall?.env?.GIT_AUTHOR_NAME).toBe("superman staged snapshot");
    expect(ctCall?.env?.GIT_COMMITTER_NAME).toBe("superman staged snapshot");
    expect(ctCall?.env?.PATH).toBe(process.env.PATH);
    const okReceipt = statusEdit.readLatestReceipt();
    expect(okReceipt.results.find((r) => r.gate === "G4")).toEqual({
      gate: "G4",
      status: "pass",
      reason: "staged snapshot",
    });
    expect(okReceipt.results.find((r) => r.gate === "G8")).toEqual({ gate: "G8", status: "pass" });
  });

  test("preCommit staged snapshot preflight honors a custom config.branches.ticket template", async () => {
    const customBr = setupVirtualPreCommit({
      branch: "work/demo-01",
      customBranches: { spec: "plan/{slug}", ticket: "work/{slug}-{nn}" },
    });
    const customRes = await preCommit(customBr.cwd, { host: customBr.host, env: { PATH: "/bin" }, now: FIXED_NOW });
    expect(customRes.code, customRes.stderr).toBe(0);
    expect(customBr.readLatestReceipt().results.find((r) => r.gate === "G8")).toEqual({ gate: "G8", status: "pass" });
  });

  test("preCommit staged snapshot preflight records G4 and G8 n/a on main, and G4 pass and G8 n/a on a spec branch", async () => {
    const onMain = setupVirtualPreCommit({ branch: "main", diffFiles: ["src/a.ts"] });
    const mainRes = await preCommit(onMain.cwd, { host: onMain.host, env: { PATH: "/bin" }, now: FIXED_NOW });
    expect(mainRes.code, mainRes.stderr).toBe(0);
    const mainReceipt = onMain.readLatestReceipt();
    expect(mainReceipt.results.find((r) => r.gate === "G4")).toEqual({
      gate: "G4",
      status: "n/a",
      reason: "post-merge run on main",
    });
    expect(mainReceipt.results.find((r) => r.gate === "G8")).toEqual({
      gate: "G8",
      status: "n/a",
      reason: "main-kind",
    });

    const onSpec = setupVirtualPreCommit({
      branch: "spec/demo-followup",
      staged: "A\0.scratch/demo/notes.md\0",
      diffFiles: [".scratch/demo/notes.md"],
      snapFiles: {
        ".scratch/demo/spec.md": "# Demo\n",
        ".scratch/demo/notes.md": "notes\n",
        "src/a.ts": "export const a = 1;\n",
      },
    });
    const specRes = await preCommit(onSpec.cwd, { host: onSpec.host, env: { PATH: "/bin" }, now: FIXED_NOW });
    expect(specRes.code, specRes.stderr).toBe(0);
    const specReceipt = onSpec.readLatestReceipt();
    expect(specReceipt.results.find((r) => r.gate === "G4")).toEqual({
      gate: "G4",
      status: "pass",
      reason: "staged snapshot",
    });
    expect(specReceipt.results.find((r) => r.gate === "G8")).toEqual({
      gate: "G8",
      status: "n/a",
      reason: "spec-kind",
    });
  });

  test("preCommit staged snapshot preflight reports G8 traceability refusals before tools", async () => {
    const badTrace = setupVirtualPreCommit({ branch: "ticket/demo-99" });
    const traceRes = await preCommit(badTrace.cwd, { host: badTrace.host, env: { PATH: "/bin" }, now: FIXED_NOW });
    expect(traceRes.code).toBe(1);
    expect(badTrace.calls.some((c) => c.program === "archgate")).toBe(false);
    const traceReceipt = badTrace.readLatestReceipt();
    expect(traceReceipt.results.find((r) => r.gate === "G1")?.reason).toBe("not run after a G8 traceability failure");
  });

  test("preCommit staged snapshot preflight reports G4 file and unknown-branch refusals before tools", async () => {
    const badFile = setupVirtualPreCommit({
      staged: "A\0CODEOWNERS\0",
      diffFiles: ["CODEOWNERS"],
      snapFiles: {
        ".scratch/demo/spec.md": "# Demo\n",
        ".scratch/demo/issues/01-feature.md":
          "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
        "src/a.ts": "export const a = 1;\n",
        CODEOWNERS: "* @alice\n",
      },
    });
    const fileRes = await preCommit(badFile.cwd, { host: badFile.host, env: { PATH: "/bin" }, now: FIXED_NOW });
    expect(fileRes.code).toBe(1);
    expect(fileRes.stderr).toContain("CODEOWNERS: G4:");
    expect(badFile.readLatestReceipt().results.find((r) => r.gate === "G1")?.reason).toBe(
      "not run after a G4 policy failure",
    );

    const badBranch = setupVirtualPreCommit({ branch: "weird/branch" });
    const brRes = await preCommit(badBranch.cwd, { host: badBranch.host, env: { PATH: "/bin" }, now: FIXED_NOW });
    expect(brRes.code).toBe(1);
    expect(brRes.stderr.startsWith("Unknown PR kind")).toBe(true);
    expect(badBranch.readLatestReceipt().results.find((r) => r.gate === "G1")?.reason).toBe(
      "not run after a G4 policy failure",
    );
  });
});

describe("preCommit — G10 staged lint file arguments", () => {
  const CLIPPY = ["cargo", "clippy", "--workspace", "--all-targets", "--", "-D", "warnings"];

  test("runs a lintStaged command that accepts no file arguments unchanged when lintFileArguments is none", async () => {
    const { cwd, host, calls, readLatestReceipt } = setupVirtualPreCommit({
      gates: { lintStaged: CLIPPY, lintFileArguments: "none" },
    });
    const res = await preCommit(cwd, { host, env: { PATH: "/bin" }, now: FIXED_NOW });
    expect(res.code, res.stderr).toBe(0);
    const lint = calls.find((call) => call.program === "cargo");
    expect(lint?.args).toEqual(CLIPPY.slice(1));
    expect(readLatestReceipt().results.find((r) => r.gate === "G10")?.status).toBe("pass");
  });

  test("runs the gates.lint fallback unchanged when lintStaged is absent and lintFileArguments is none", async () => {
    const { cwd, host, calls, readLatestReceipt } = setupVirtualPreCommit({
      gates: { lintStaged: undefined, lint: CLIPPY, lintFileArguments: "none" },
    });
    const res = await preCommit(cwd, { host, env: { PATH: "/bin" }, now: FIXED_NOW });
    expect(res.code, res.stderr).toBe(0);
    const lint = calls.find((call) => call.program === "cargo");
    expect(lint?.args).toEqual(CLIPPY.slice(1));
    expect(readLatestReceipt().results.find((r) => r.gate === "G10")?.status).toBe("pass");
  });

  test("appends the staged paths after -- to a file-accepting lint command by default", async () => {
    const { cwd, host, calls, readLatestReceipt } = setupVirtualPreCommit();
    const res = await preCommit(cwd, { host, env: { PATH: "/bin" }, now: FIXED_NOW });
    expect(res.code, res.stderr).toBe(0);
    const lint = calls.find((call) => call.program === "biome" && call.args[0] === "check");
    expect(lint?.args).toEqual(["check", "--", "src/a.ts"]);
    expect(readLatestReceipt().results.find((r) => r.gate === "G10")?.status).toBe("pass");
  });

  test("passes an empty staged set with G10 skipped, with and without lintFileArguments none", async () => {
    const emptyStaged = {
      staged: "",
      diffFiles: [] as string[],
      snapFiles: {
        ".scratch/demo/spec.md": "# Demo\n",
        ".scratch/demo/issues/01-feature.md":
          "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
        "src/a.ts": "export const a = 1;\n",
      },
    };
    for (const gates of [undefined, { lintStaged: CLIPPY, lintFileArguments: "none" }]) {
      const { cwd, host, calls, readLatestReceipt } = setupVirtualPreCommit({ ...emptyStaged, gates });
      const res = await preCommit(cwd, { host, env: { PATH: "/bin" }, now: FIXED_NOW });
      expect(res.code, res.stderr).toBe(0);
      const lintCalls = calls.filter(
        (call) => call.program === "cargo" || (call.program === "biome" && call.args[0] === "check"),
      );
      expect(lintCalls).toEqual([]);
      expect(readLatestReceipt().results.find((r) => r.gate === "G10")).toEqual({
        gate: "G10",
        status: "n/a",
        reason: "no staged paths",
      });
    }
  });
});
