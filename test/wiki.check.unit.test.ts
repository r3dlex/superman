import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { SupermanConfig } from "../src/config.ts";
import type { ExecHost } from "../src/exec.ts";
import { configTemplate } from "../src/templates/config.ts";
import { vaultPolicyTemplate } from "../src/templates/vault.ts";
import type { VaultPolicy } from "../src/vault.ts";
import { evaluateWikiCheck, type WikiStageOptions } from "../src/wiki/check.ts";
import { responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const BASE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);
const MERGE_SHA = "3".repeat(40);
const FIXED_NOW = new Date("2026-12-16T12:00:00.000Z");

const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type FakeFile = {
  content: string;
  mode?: string;
  sizeRaw?: string;
  oid?: string;
  unreadable?: boolean;
};

type FakeRepoState = {
  branch?: string;
  unborn?: boolean;
  shallow?: boolean;
  sha256?: boolean;
  baseFiles: Record<string, FakeFile>;
  headFiles: Record<string, FakeFile>;
  diffRecords?: string[];
  prNumber?: number;
  ghFail?: boolean;
  lsTreeFail?: { status?: number; stderr?: string; throwNotFound?: boolean };
  lsFilesFail?: { status?: number; stderr?: string; throwNotFound?: boolean };
  lsFilesFailCall?: number;
  catFileFailOids?: Set<string>;
  catFileStdoutByOid?: Record<string, string>;
  extraLsTreeRecords?: string[];
  extraLsFilesRecords?: string[];
  onGitShow?: (spec: string) => void;
};

function blobOid(content: string, sha256 = false): string {
  const buf = Buffer.from(content, "utf8");
  return createHash(sha256 ? "sha256" : "sha1")
    .update(`blob ${String(buf.byteLength)}\0`)
    .update(buf)
    .digest("hex");
}

function defaultPolicyText(overrides: Partial<VaultPolicy["budgets_bytes"]> = {}): string {
  const policy = JSON.parse(vaultPolicyTemplate()) as VaultPolicy;
  policy.budgets_bytes = { ...policy.budgets_bytes, ...overrides };
  return `${JSON.stringify(policy, null, 2)}\n`;
}

function baseKnowledgeFiles(policyOverrides: Partial<VaultPolicy["budgets_bytes"]> = {}): Record<string, FakeFile> {
  return {
    ".superman/vault/vault.json": { content: defaultPolicyText(policyOverrides) },
    "wiki/index.md": {
      content: '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [Target](target.md)\n* [Consumer](consumer.md)\n',
    },
    "wiki/log.md": {
      content: "# Log\n\n## 2026-12-15\n\n- PR #10: initial pages\n",
    },
    "wiki/target.md": {
      content: "---\ntype: concept\n---\n\n# Target\n\n## Alpha Heading\n\nBody.\n",
    },
    "wiki/consumer.md": {
      content: "---\ntype: concept\n---\n\n# Consumer\n\nSee [alpha](target.md#alpha-heading).\n",
    },
  };
}

function buildFakeHost(state: FakeRepoState): ExecHost {
  const baseByPath = new Map<string, { oid: string; mode: string; size: string; file: FakeFile }>();
  const headByPath = new Map<string, { oid: string; mode: string; size: string; file: FakeFile }>();
  const sizeByOid = new Map<string, string>();

  const load = (
    source: Record<string, FakeFile>,
    target: Map<string, { oid: string; mode: string; size: string; file: FakeFile }>,
  ) => {
    for (const [path, file] of Object.entries(source)) {
      const oid = file.oid ?? blobOid(file.content, state.sha256);
      const mode = file.mode ?? "100644";
      const size = file.sizeRaw ?? String(Buffer.byteLength(file.content, "utf8"));
      target.set(path, { oid, mode, size, file });
      sizeByOid.set(oid, size);
    }
  };
  load(state.baseFiles, baseByPath);
  load(state.headFiles, headByPath);

  const lsTreeOut = (map: typeof headByPath, withLong: boolean, extra: string[] = []): string => {
    const records: string[] = [];
    for (const [path, info] of map.entries()) {
      const type = info.mode === "160000" ? "commit" : "blob";
      records.push(
        withLong
          ? `${info.mode} ${type} ${info.oid} ${info.size}\t${path}`
          : `${info.mode} ${type} ${info.oid}\t${path}`,
      );
    }
    records.push(...extra);
    return records.length > 0 ? `${records.join("\0")}\0` : "";
  };

  const lsFilesOut = (extra: string[] = []): string => {
    const records: string[] = [];
    for (const [path, info] of headByPath.entries()) {
      records.push(`${info.mode} ${info.oid} 0\t${path}`);
    }
    records.push(...extra);
    return records.length > 0 ? `${records.join("\0")}\0` : "";
  };

  let lsFilesCalls = 0;
  return responderHost([
    [
      (call) => call.program === "git" && call.args[0] === "symbolic-ref",
      () => (state.branch ? { status: 0, stdout: `${state.branch}\n` } : { status: 1, stderr: "detached" }),
    ],
    [
      (call) => call.program === "git" && call.args[0] === "rev-parse" && call.args.includes("HEAD^{commit}"),
      () => (state.unborn ? { status: 1, stderr: "unborn" } : { status: 0, stdout: `${HEAD_SHA}\n` }),
    ],
    [
      (call) =>
        call.program === "git" && call.args[0] === "rev-parse" && call.args.some((arg) => arg.endsWith("^{commit}")),
      (call) => {
        const arg = call.args.find((part) => part.endsWith("^{commit}")) ?? "";
        if (arg.startsWith("bad-ref")) return { status: 1, stderr: "unknown ref" };
        if (arg.startsWith(HEAD_SHA) || arg.startsWith("HEAD")) return { status: 0, stdout: `${HEAD_SHA}\n` };
        return { status: 0, stdout: `${BASE_SHA}\n` };
      },
    ],
    [
      (call) => call.program === "git" && call.args[0] === "merge-base",
      () => (state.shallow ? { status: 1, stderr: "no merge base" } : { status: 0, stdout: `${BASE_SHA}\n` }),
    ],
    [
      (call) => call.program === "git" && call.args[0] === "diff",
      () => ({ status: 0, stdout: state.diffRecords ? `${state.diffRecords.join("\0")}\0` : "" }),
    ],
    [
      (call) => call.program === "git" && call.args[0] === "ls-tree" && call.args.includes("-l"),
      (call) => {
        if (state.lsTreeFail) return state.lsTreeFail;
        const rev = call.args[call.args.length - 1];
        const map = rev === BASE_SHA ? baseByPath : headByPath;
        return { status: 0, stdout: lsTreeOut(map, true, state.extraLsTreeRecords) };
      },
    ],
    [
      (call) => call.program === "git" && call.args[0] === "ls-tree",
      (call) => {
        const rev = call.args[call.args.length - 1];
        const map = rev === BASE_SHA ? baseByPath : headByPath;
        return { status: 0, stdout: lsTreeOut(map, false) };
      },
    ],
    [
      (call) => call.program === "git" && call.args[0] === "ls-files",
      () => {
        lsFilesCalls += 1;
        if (state.lsFilesFail && (state.lsFilesFailCall === undefined || lsFilesCalls === state.lsFilesFailCall)) {
          return state.lsFilesFail;
        }
        return { status: 0, stdout: lsFilesOut(state.extraLsFilesRecords) };
      },
    ],
    [
      (call) => call.program === "git" && call.args[0] === "cat-file" && call.args[1] === "-s",
      (call) => {
        const oid = call.args[2] ?? "";
        if (state.catFileFailOids?.has(oid)) return { status: 1, stderr: "not a blob" };
        if (state.catFileStdoutByOid && oid in state.catFileStdoutByOid) {
          return { status: 0, stdout: state.catFileStdoutByOid[oid] };
        }
        return { status: 0, stdout: `${sizeByOid.get(oid) ?? "0"}\n` };
      },
    ],
    [
      (call) => call.program === "git" && call.args[0] === "show",
      (call) => {
        const spec = call.args[call.args.length - 1] ?? "";
        state.onGitShow?.(spec);
        const colon = spec.indexOf(":");
        const rev = spec.slice(0, colon);
        const path = spec.slice(colon + 1);
        const info = rev === BASE_SHA ? baseByPath.get(path) : headByPath.get(path);
        if (!info || info.file.unreadable) return { status: 1, stderr: "missing blob" };
        return { status: 0, stdout: info.file.content };
      },
    ],
    [
      (call) => call.program === "gh",
      () => {
        if (state.ghFail) return { status: 1, stderr: "gh api offline" };
        const pr = state.prNumber ?? 42;
        return {
          status: 0,
          stdout: JSON.stringify([{ number: pr, head: { ref: state.branch ?? "ticket/t1" }, base: { ref: "main" } }]),
        };
      },
    ],
  ]).host;
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "superman-wiki-unit-"));
  cleanupDirs.push(dir);
  return dir;
}

function runCheck(state: FakeRepoState, overrides: Partial<WikiStageOptions> = {}) {
  const config = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo-approver",
      repo: "acme/repo",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as SupermanConfig;
  config.forge.baseBranch = "main";
  const host = buildFakeHost(state);
  const { env, ...rest } = overrides;
  return evaluateWikiCheck({
    root: rest.root ?? "/nonexistent-fake-root",
    config,
    stage: "wiki-check",
    staged: false,
    full: false,
    baseRef: BASE_SHA,
    host,
    now: () => FIXED_NOW,
    ...rest,
    env: env ?? {},
  });
}

describe("wiki check git tool errors and snapshot listing", () => {
  test("returns exit 2 when diff collection fails on an unknown base ref", async () => {
    const res = await runCheck({ baseFiles: {}, headFiles: {} }, { baseRef: "bad-ref" });
    expect(res.code).toBe(2);
    expect(res.result).toMatchObject({ gate: "G12", status: "fail", kind: "failed-command" });
    expect(res.wiki).toMatchObject({
      requestedMode: "affected",
      actualMode: "full",
      cached: false,
      truncatedFailures: false,
      prIdentity: { required: false, source: "none", verified: false },
    });
    expect(res.stderr).toContain("cannot resolve base");
  });

  test("records requestedMode full on tool error when nightly or full flag is set", async () => {
    const res = await runCheck({ baseFiles: {}, headFiles: {} }, { stage: "nightly", baseRef: "bad-ref" });
    expect(res.code).toBe(2);
    expect(res.wiki.requestedMode).toBe("full");
  });

  test.each([
    { label: "spawn error", lsTreeFail: { throwNotFound: true }, needle: "ENOENT" },
    { label: "stderr message", lsTreeFail: { status: 1, stderr: "  tree corrupt  \n" }, needle: ": tree corrupt\n" },
    { label: "silent non-zero exit", lsTreeFail: { status: 128, stderr: "" }, needle: "git exit 128" },
  ])("returns exit 2 when git ls-tree fails ($label)", async ({ lsTreeFail, needle }) => {
    const res = await runCheck({ baseFiles: baseKnowledgeFiles(), headFiles: baseKnowledgeFiles(), lsTreeFail });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("cannot list tree entries");
    expect(res.stderr).toContain(needle);
  });

  test("returns exit 2 when git ls-files fails in staged mode", async () => {
    const res = await runCheck(
      {
        baseFiles: baseKnowledgeFiles(),
        headFiles: baseKnowledgeFiles(),
        lsFilesFail: { status: 1, stderr: "bad index" },
        lsFilesFailCall: 2,
      },
      { staged: true, baseRef: undefined },
    );
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("cannot list staged index entries");
    expect(res.stderr).toContain("bad index");
  });

  test.each([
    { label: "NaN Date", clock: () => new Date(Number.NaN) },
    { label: "out-of-range Date epoch", clock: () => new Date(1e20) },
  ])("returns exit 2 when evaluateWikiCheck receives $label", async ({ clock }) => {
    const res = await runCheck(
      { branch: "main", baseFiles: baseKnowledgeFiles(), headFiles: baseKnowledgeFiles() },
      { now: clock },
    );
    expect(res.code).toBe(2);
    expect(res.result).toMatchObject({ gate: "G12", status: "fail", kind: "failed-command" });
    expect(res.stderr).toContain("invalid clock");
  });

  test("ignores malformed ls-tree records and sorts commit governed inventory deterministically", async () => {
    const files: Record<string, FakeFile> = {
      "wiki/z-last.md": { content: "---\ntype: concept\n---\n\n# Z\n" },
      ...baseKnowledgeFiles({ concept_or_candidate: 100 }),
      "wiki/a-first.md": { content: "---\ntype: concept\n---\n\n# A\n" },
    };
    const gitlinkOid = "a".repeat(40);
    files["wiki/gitlink"] = { content: "", mode: "160000", sizeRaw: "-", oid: gitlinkOid };
    files["src/code.ts"] = { content: "export const x = 1;\n" };
    const paddedOid = blobOid("---\ntype: concept\n---\n\n# P\n");

    const commitRes = await runCheck(
      {
        branch: "main",
        baseFiles: files,
        headFiles: files,
        extraLsTreeRecords: [
          "malformed-without-tab",
          "100644 blob \twiki/missing-oid.md",
          " blob abc123 10\twiki/no-mode.md",
          "\twiki/no-header.md",
          `100644 blob ${paddedOid}    250\twiki/padded-big.md`,
        ],
      },
      { full: true },
    );
    expect(commitRes.wiki.scannedFiles).not.toContain("src/code.ts");
    expect(commitRes.wiki.scannedFiles).not.toContain("wiki/no-mode.md");
    expect(commitRes.wiki.scannedFiles).not.toContain("wiki/missing-oid.md");
    expect(commitRes.wiki.scannedFiles).toContain("wiki/gitlink");
    expect(commitRes.wiki.scannedFiles).toEqual([...commitRes.wiki.scannedFiles].sort());
    expect(commitRes.wiki.policy?.policyHash).toMatch(/^sha256-[0-9a-f]{64}$/u);
    expect(commitRes.wiki.failures).toContainEqual(
      expect.objectContaining({ file: "wiki/padded-big.md", code: "budget-overflow" }),
    );
    expect(
      commitRes.wiki.failures.some(
        (f: { file: string; code: string }) => f.file === "wiki/gitlink" && f.code === "non-regular-file",
      ),
    ).toBe(true);
  });

  test("ignores malformed ls-files records and sorts staged governed inventory deterministically", async () => {
    const files: Record<string, FakeFile> = {
      "wiki/z-last.md": { content: "---\ntype: concept\n---\n\n# Z\n" },
      ...baseKnowledgeFiles(),
      "wiki/a-first.md": { content: "---\ntype: concept\n---\n\n# A\n" },
    };
    const gitlinkOid = "a".repeat(40);
    files["wiki/gitlink"] = { content: "", mode: "160000", sizeRaw: "-", oid: gitlinkOid };
    files["src/code.ts"] = { content: "export const x = 1;\n" };

    const stagedRes = await runCheck(
      {
        branch: "main",
        baseFiles: files,
        headFiles: files,
        catFileFailOids: new Set([gitlinkOid]),
        extraLsFilesRecords: [
          "no-tab",
          "100644  0\twiki/no-oid-with-stage.md",
          ` ${gitlinkOid} 0\twiki/no-mode-with-stage.md`,
          `100644 ${gitlinkOid}\twiki/no-stage.md`,
        ],
      },
      { staged: true, baseRef: undefined },
    );
    expect(stagedRes.wiki.scannedFiles).toContain("wiki/gitlink");
    expect(stagedRes.wiki.scannedFiles).not.toContain("src/code.ts");
    expect(stagedRes.wiki.scannedFiles).toEqual([...stagedRes.wiki.scannedFiles].sort());
  });

  test.each([
    { label: "non-numeric word", sizeRaw: "NaN" },
    { label: "prefixed digits", sizeRaw: "x10" },
    { label: "suffixed digits", sizeRaw: "10x" },
  ])("fails closed with exit 2 when commit ls-tree returns $label size for a regular blob", async ({ sizeRaw }) => {
    const files = baseKnowledgeFiles();
    files["wiki/weird-size.md"] = { content: "---\ntype: concept\n---\n\n# W\n", sizeRaw };
    const res = await runCheck({ branch: "main", baseFiles: files, headFiles: files }, { full: true });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("cannot determine blob size for wiki/weird-size.md");
  });

  test("fails closed with exit 2 when commit ls-tree omits size column for a regular blob", async () => {
    const files = baseKnowledgeFiles();
    const oid = blobOid("---\ntype: concept\n---\n\n# M\n");
    const res = await runCheck(
      {
        branch: "main",
        baseFiles: files,
        headFiles: files,
        extraLsTreeRecords: [`100644 blob ${oid}\twiki/missing-size.md`],
      },
      { full: true },
    );
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("cannot determine blob size for wiki/missing-size.md");
  });

  test("fails closed with exit 2 when staged cat-file returns non-numeric size for a regular blob", async () => {
    const files = baseKnowledgeFiles();
    files["wiki/weird-size.md"] = { content: "---\ntype: concept\n---\n\n# W\n" };
    const res = await runCheck(
      {
        branch: "main",
        baseFiles: files,
        headFiles: files,
        catFileStdoutByOid: { [blobOid(files["wiki/weird-size.md"].content)]: "not-a-number\n" },
      },
      { staged: true, baseRef: undefined },
    );
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("cannot determine staged blob size for wiki/weird-size.md");
  });

  test("fails closed with exit 2 when staged cat-file fails for an executable blob", async () => {
    const files = baseKnowledgeFiles();
    const execOid = blobOid("#!/bin/sh\n");
    files["wiki/script.sh"] = { content: "#!/bin/sh\n", mode: "100755", oid: execOid };
    const res = await runCheck(
      {
        branch: "main",
        baseFiles: files,
        headFiles: files,
        catFileFailOids: new Set([execOid]),
      },
      { staged: true, baseRef: undefined },
    );
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("cannot determine staged blob size for wiki/script.sh");
  });

  test("fails closed with exit 2 when staged index contains an unmerged conflict stage", async () => {
    const files = baseKnowledgeFiles();
    const oid = blobOid("---\ntype: concept\n---\n\n# C\n");
    const res = await runCheck(
      {
        branch: "main",
        baseFiles: files,
        headFiles: files,
        extraLsFilesRecords: [`100644 ${oid} 2\twiki/conflict.md`],
      },
      { staged: true, baseRef: undefined },
    );
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("unmerged Git index entry (stage 2) for wiki/conflict.md");
  });
});

describe("wiki check disk UTF-8 verification, SHA-256 blobs, and symlinks", () => {
  test.each([
    { label: "SHA-1 disk blob", sha256: false },
    { label: "SHA-256 disk blob", sha256: true },
  ])("rejects invalid UTF-8 bytes directly from verified $label", async ({ sha256 }) => {
    const dir = makeTempDir();
    const policy = defaultPolicyText();
    const index = '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [Good](good.md)\n* [Bad](bad.md)\n';
    const log = "# Log\n\n## 2026-12-15\n\n- PR #10: init\n";
    const good = "---\ntype: concept\n---\n\n# Good\n";
    const badBytes = Uint8Array.from([0xff, 0xfe, 0x80]);

    mkdirSync(join(dir, ".superman/vault"), { recursive: true });
    mkdirSync(join(dir, "wiki"), { recursive: true });
    writeFileSync(join(dir, ".superman/vault/vault.json"), policy);
    writeFileSync(join(dir, "wiki/index.md"), index);
    writeFileSync(join(dir, "wiki/log.md"), log);
    writeFileSync(join(dir, "wiki/good.md"), good);
    writeFileSync(join(dir, "wiki/bad.md"), badBytes);

    const badOid = createHash(sha256 ? "sha256" : "sha1")
      .update(`blob ${String(badBytes.byteLength)}\0`)
      .update(badBytes)
      .digest("hex");
    const files: Record<string, FakeFile> = {
      ".superman/vault/vault.json": { content: policy },
      "wiki/index.md": { content: index },
      "wiki/log.md": { content: log },
      "wiki/good.md": { content: good },
      "wiki/bad.md": { content: "", oid: badOid, sizeRaw: String(badBytes.byteLength) },
    };
    const res = await runCheck({ branch: "main", sha256, baseFiles: files, headFiles: files }, { root: dir });
    expect(res.code).toBe(1);
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({
        file: "wiki/bad.md",
        code: "invalid-utf8",
        message: "file contains invalid UTF-8 byte sequence",
      }),
    );
    expect(res.wiki.fallbackReason).toContain("unreadable or non-UTF-8");
  });

  test("falls back to git snapshot when disk file mismatches OID or is an on-disk symlink in staged mode", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "wiki"), { recursive: true });
    const badDiskBytes = Uint8Array.from([0xff, 0xfe, 0x80]);
    const badDiskOid = createHash("sha1")
      .update(`blob ${String(badDiskBytes.byteLength)}\0`)
      .update(badDiskBytes)
      .digest("hex");
    writeFileSync(join(dir, "wiki/good.md"), badDiskBytes);
    writeFileSync(join(dir, "wiki/sym-backing.bin"), badDiskBytes);
    symlinkSync("sym-backing.bin", join(dir, "wiki/sym-staged.md"));
    const files = baseKnowledgeFiles();
    files["wiki/good.md"] = { content: "---\ntype: concept\n---\n\n# Good\n" };
    files["wiki/sym-staged.md"] = { content: "---\ntype: concept\n---\n\n# Sym\n", oid: badDiskOid };
    files["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [Target](target.md)\n* [Consumer](consumer.md)\n* [Good](good.md)\n* [Sym](sym-staged.md)\n',
    };
    const res = await runCheck(
      { branch: "main", baseFiles: files, headFiles: files },
      { root: dir, staged: true, baseRef: undefined },
    );
    expect(res.code, res.stderr).toBe(0);
    expect(res.wiki.failures.some((f: { file: string }) => f.file === "wiki/good.md")).toBe(false);
    expect(res.wiki.failures.some((f: { file: string }) => f.file === "wiki/sym-staged.md")).toBe(false);
  });

  test("rejects UTF-8 replacement characters and unreadable blobs from git snapshots", async () => {
    const files = baseKnowledgeFiles();
    files["wiki/replacement.md"] = { content: "---\ntype: concept\n---\n\nbad \uFFFD char\n" };
    files["wiki/unreadable.md"] = { content: "---\ntype: concept\n---\n\n# U\n", unreadable: true };
    files["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [Target](target.md)\n* [Consumer](consumer.md)\n* [R](replacement.md)\n* [U](unreadable.md)\n',
    };
    const res = await runCheck({ branch: "main", baseFiles: files, headFiles: files }, { full: true });
    expect(res.code).toBe(1);
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({
        file: "wiki/replacement.md",
        code: "invalid-utf8",
        message: "file contains invalid UTF-8 replacement character",
      }),
    );
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({
        file: "wiki/unreadable.md",
        code: "invalid-utf8",
        message: "cannot read file content from Git snapshot",
      }),
    );
  });

  test("detects on-disk symlink and unreadable directory segments in commit mode", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "wiki/locked"), { recursive: true });
    writeFileSync(join(dir, "wiki/real.md"), "---\ntype: concept\n---\n\n# Real\n");
    symlinkSync("real.md", join(dir, "wiki/disk-link.md"));
    writeFileSync(join(dir, "wiki/locked/secret.md"), "---\ntype: concept\n---\n\n# Secret\n");
    chmodSync(join(dir, "wiki/locked"), 0o000);

    const files = baseKnowledgeFiles();
    files["wiki/disk-link.md"] = { content: "---\ntype: concept\n---\n\n# Link\n" };
    files["wiki/locked/secret.md"] = { content: "---\ntype: concept\n---\n\n# Secret\n" };
    files["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [Target](target.md)\n* [Consumer](consumer.md)\n* [L](disk-link.md)\n* [S](locked/secret.md)\n',
    };

    try {
      const commitRes = await runCheck(
        { branch: "main", baseFiles: files, headFiles: files },
        { root: dir, full: true },
      );
      expect(commitRes.wiki.failures).toContainEqual(
        expect.objectContaining({
          file: "wiki/disk-link.md",
          code: "symlink",
          message: expect.stringContaining("on-disk symlink"),
        }),
      );
      expect(commitRes.wiki.failures).toContainEqual(
        expect.objectContaining({
          file: "wiki/locked/secret.md",
          code: "symlink",
          message: expect.stringContaining("cannot inspect path safety"),
        }),
      );
    } finally {
      chmodSync(join(dir, "wiki/locked"), 0o755);
    }
  });

  test("skips on-disk symlink segment walk during staged index checks", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "wiki"), { recursive: true });
    writeFileSync(join(dir, "wiki/real.md"), "---\ntype: concept\n---\n\n# Real\n");
    symlinkSync("real.md", join(dir, "wiki/disk-link.md"));
    const files = baseKnowledgeFiles();
    files["wiki/disk-link.md"] = { content: "---\ntype: concept\n---\n\n# Link\n" };
    files["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [Target](target.md)\n* [Consumer](consumer.md)\n* [L](disk-link.md)\n',
    };
    const stagedRes = await runCheck(
      { branch: "main", baseFiles: files, headFiles: files },
      { root: dir, staged: true, baseRef: undefined },
    );
    expect(stagedRes.wiki.failures.filter((f: { code: string }) => f.code === "symlink")).toEqual([]);
  });
});

describe("wiki check inventory, policy, budget, link, and log rules", () => {
  test.each([
    {
      label: "unsafe parent path",
      path: "wiki/../escape.md",
      file: { content: "---\ntype: concept\n---\n" },
      code: "path-escape",
    },
    {
      label: "non-NFC path alias",
      path: "wiki/caf\u0065\u0301.md",
      file: { content: "---\ntype: concept\n---\n" },
      code: "path-collision",
    },
    {
      label: "case-colliding path",
      path: "wiki/TARGET.md",
      file: { content: "---\ntype: concept\n---\n" },
      code: "path-collision",
    },
    {
      label: "committed symlink",
      path: "wiki/link.md",
      file: { content: "target.md", mode: "120000" },
      code: "symlink",
    },
    {
      label: "non-markdown candidate file",
      path: ".superman/vault/candidates/not-md.txt",
      file: { content: "bad" },
      code: "malformed-reserved-file",
    },
  ])("rejects invalid governed inventory entry $label", async ({ path, file, code }) => {
    const files = baseKnowledgeFiles();
    files[path] = file;
    const res = await runCheck({ branch: "main", baseFiles: files, headFiles: files }, { full: true });
    expect(res.code).toBe(1);
    expect(res.wiki.failures).toContainEqual(expect.objectContaining({ code }));
  });

  test("accepts .gitkeep and valid pending candidate Markdown inside candidates root", async () => {
    const files = baseKnowledgeFiles();
    files[".superman/vault/candidates/.gitkeep"] = { content: "" };
    files[".superman/vault/candidates/valid.md"] = {
      content: "---\ntype: candidate\nstatus: pending\nsources:\n  - raw/a.md\nticket: t-1\n---\n\n# V\n",
    };
    const res = await runCheck({ branch: "main", baseFiles: files, headFiles: files }, { full: true });
    expect(res.code, res.stderr).toBe(0);
  });

  test.each([
    {
      label: "missing policy",
      policyFile: undefined,
      needle: "missing required vault policy",
      fb: "missing vault policy",
    },
    {
      label: "unreadable policy",
      policyFile: { content: "", unreadable: true },
      needle: "unreadable vault policy",
      fb: "unreadable vault policy",
    },
    {
      label: "malformed JSON policy",
      policyFile: { content: "{bad" },
      needle: "invalid JSON",
      fb: "malformed vault policy JSON",
    },
    {
      label: "schema-invalid policy",
      policyFile: { content: '{"profile":2}\n' },
      needle: "/profile",
      fb: "invalid vault policy schema",
    },
  ])("fails and forces full mode on $label", async ({ policyFile, needle, fb }) => {
    const files = baseKnowledgeFiles();
    if (policyFile === undefined) {
      delete files[".superman/vault/vault.json"];
    } else {
      files[".superman/vault/vault.json"] = policyFile;
    }
    const res = await runCheck({ branch: "main", baseFiles: baseKnowledgeFiles(), headFiles: files });
    expect(res.code).toBe(1);
    expect(res.wiki.actualMode).toBe("full");
    expect(res.wiki.policy).toBeNull();
    expect(res.wiki.fallbackReason).toContain(fb);
    expect(
      res.wiki.failures.some(
        (f: { code: string; message: string }) => f.code === "policy-invalid" && f.message.includes(needle),
      ),
    ).toBe(true);
  });

  test("passes files at exact byte budget limits across all governed categories", async () => {
    const files = baseKnowledgeFiles({
      raw_source: 10,
      raw_total: 15,
      active_log: 50,
      index: 120,
      concept_or_candidate: 60,
    });
    files[".superman/vault/raw/a.bin"] = { content: "1234567890" };
    files[".superman/vault/raw/b.bin"] = { content: "12345" };
    files["wiki/log.md"] = { content: "# Log\n\n## 2026-12-15\n\n- PR #10: init\n".padEnd(50, " ") };
    files["wiki/sub/index.md"] = { content: '---\nokf_version: "0.2"\n---\n\n# Sub\n'.padEnd(120, " ") };
    files["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [L](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [S](sub/index.md)\n'.padEnd(
          120,
          " ",
        ),
    };
    files["wiki/target.md"] = { content: "---\ntype: concept\n---\n\n# T\n\n## Alpha Heading\n".padEnd(60, " ") };
    files["wiki/consumer.md"] = {
      content: "---\ntype: concept\n---\n\n[a](target.md#alpha-heading)\n".padEnd(60, " "),
    };
    files[".superman/vault/candidates/c.md"] = {
      content: "---\ntype: candidate\nstatus: pending\nsources: [a]\nticket: t\n---\n".slice(0, 60),
    };
    files["wiki/notes.txt"] = { content: "x".repeat(200) };
    files[".superman/vault/other.md"] = { content: "x".repeat(200) };

    const exactRes = await runCheck({ branch: "main", baseFiles: files, headFiles: files }, { full: true });
    expect(exactRes.wiki.failures.filter((f: { code: string }) => f.code === "budget-overflow")).toEqual([]);
  });

  test.each([
    {
      label: "single raw source byte budget",
      patch: (f: Record<string, FakeFile>) => {
        f[".superman/vault/raw/a.bin"] = { content: "12345678901" };
      },
      expectedFile: ".superman/vault/raw/a.bin",
    },
    {
      label: "total raw byte budget",
      patch: (f: Record<string, FakeFile>) => {
        f[".superman/vault/raw/a.bin"] = { content: "12345678" };
        f[".superman/vault/raw/b.bin"] = { content: "12345678" };
      },
      expectedFile: ".superman/vault/raw",
    },
    {
      label: "active log byte budget",
      patch: (f: Record<string, FakeFile>) => {
        f["wiki/log.md"] = { content: "# Log\n\n## 2026-12-15\n\n- PR #10: init\n".padEnd(51, " ") };
      },
      expectedFile: "wiki/log.md",
    },
    {
      label: "root index byte budget",
      patch: (f: Record<string, FakeFile>) => {
        f["wiki/index.md"] = {
          content: '---\nokf_version: "0.2"\n---\n\n* [L](log.md)\n* [T](target.md)\n* [C](consumer.md)\n'.padEnd(
            121,
            " ",
          ),
        };
      },
      expectedFile: "wiki/index.md",
    },
    {
      label: "nested index byte budget",
      patch: (f: Record<string, FakeFile>) => {
        f["wiki/sub/index.md"] = { content: '---\nokf_version: "0.2"\n---\n\n# Sub\n'.padEnd(121, " ") };
      },
      expectedFile: "wiki/sub/index.md",
    },
    {
      label: "concept page byte budget",
      patch: (f: Record<string, FakeFile>) => {
        f["wiki/target.md"] = { content: "---\ntype: concept\n---\n\n# T\n".padEnd(61, " ") };
      },
      expectedFile: "wiki/target.md",
    },
    {
      label: "candidate page byte budget",
      patch: (f: Record<string, FakeFile>) => {
        f[".superman/vault/candidates/c.md"] = {
          content: "---\ntype: candidate\nstatus: pending\n---\n".padEnd(61, " "),
        };
      },
      expectedFile: ".superman/vault/candidates/c.md",
    },
  ])("reports budget-overflow when exceeding $label by one byte", async ({ patch, expectedFile }) => {
    const files = baseKnowledgeFiles({
      raw_source: 10,
      raw_total: 15,
      active_log: 50,
      index: 120,
      concept_or_candidate: 60,
    });
    files["wiki/notes.txt"] = { content: "x".repeat(200) };
    files[".superman/vault/other.md"] = { content: "x".repeat(200) };
    patch(files);
    const res = await runCheck({ branch: "main", baseFiles: files, headFiles: files }, { full: true });
    expect(res.wiki.failures).toContainEqual(expect.objectContaining({ file: expectedFile, code: "budget-overflow" }));
    expect(
      res.wiki.failures.some(
        (f: { file: string; code: string }) => f.file === "wiki/notes.txt" && f.code === "budget-overflow",
      ),
    ).toBe(false);
    expect(
      res.wiki.failures.some(
        (f: { file: string; code: string }) => f.file === ".superman/vault/other.md" && f.code === "budget-overflow",
      ),
    ).toBe(false);
  });

  test("reports missing reserved root index and active log and forces full mode", async () => {
    const files = baseKnowledgeFiles();
    delete files["wiki/index.md"];
    delete files["wiki/log.md"];
    const res = await runCheck({ branch: "main", baseFiles: baseKnowledgeFiles(), headFiles: files });
    expect(res.code).toBe(1);
    expect(res.wiki.actualMode).toBe("full");
    expect(res.wiki.fallbackReason).toContain("wiki/index.md is missing");
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({ file: "wiki/index.md", code: "missing-reserved-file" }),
    );
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({ file: "wiki/log.md", code: "missing-reserved-file" }),
    );
    expect(res.stderr).toContain("G12: wiki/index.md [missing-reserved-file]:");
    expect(res.wiki.cached).toBe(false);
    expect(res.baseSha).toBe(BASE_SHA);
    expect(res.headSha).toBe(HEAD_SHA);
    expect(res.evaluatedSha).toBe(HEAD_SHA);
    expect(res.branch).toBe("main");
  });

  test.each([
    {
      label: "escaping relative markdown link",
      body: "[esc](../../outside.md)",
      code: "path-escape",
      needle: "escapes governed knowledge roots",
    },
    {
      label: "missing markdown target",
      body: "[missing](missing.md)",
      code: "broken-link",
      needle: "missing",
      fixNeedle: "inside wiki/ or .superman/vault/raw/",
    },
    {
      label: "missing wikilink target",
      body: "[[missing-wiki]]",
      code: "broken-link",
      needle: "missing",
      fixNeedle: "no basename search",
    },
    {
      label: "fragment on non-Markdown raw target",
      body: "[raw-frag](../.superman/vault/raw/doc.txt#sec)",
      code: "broken-fragment",
      needle: "non-Markdown file",
    },
    {
      label: "missing heading fragment on concept",
      body: "[bad-frag](consumer.md#no-such-heading)",
      code: "broken-fragment",
      needle: "missing heading fragment",
    },
  ])("reports exact link diagnostic for $label", async ({ body, code, needle, fixNeedle }) => {
    const files = baseKnowledgeFiles();
    files[".superman/vault/raw/doc.txt"] = { content: "raw" };
    files["wiki/target.md"] = {
      content: `---\ntype: concept\n---\n\n# Target\n\n## Alpha Heading\n\n[ext](https://example.invalid/x)\n${body}\n`,
    };
    const res = await runCheck({ branch: "main", baseFiles: baseKnowledgeFiles(), headFiles: files }, { full: true });
    expect(res.code).toBe(1);
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({
        file: "wiki/target.md",
        line: 10,
        code,
        message: expect.stringContaining(needle),
        ...(fixNeedle ? { fix: expect.stringContaining(fixNeedle) } : {}),
      }),
    );
    expect(res.stderr).toContain(`G12: wiki/target.md:10 [${code}]:`);
  });

  test("forces full mode and reports yaml-parse-error on malformed root index frontmatter", async () => {
    const idxFiles = baseKnowledgeFiles();
    idxFiles["wiki/index.md"] = { content: "---\nokf_version: [unterminated\n---\n" };
    const idxRes = await runCheck({ branch: "main", baseFiles: baseKnowledgeFiles(), headFiles: idxFiles });
    expect(idxRes.code).toBe(1);
    expect(idxRes.wiki.actualMode).toBe("full");
    expect(idxRes.wiki.fallbackReason).toContain("malformed wiki/index.md");
    expect(idxRes.wiki.failures).toContainEqual(
      expect.objectContaining({ file: "wiki/index.md", code: "yaml-parse-error" }),
    );
  });

  test("forces full mode and reports yaml-parse-error on malformed concept frontmatter", async () => {
    const files = baseKnowledgeFiles();
    files["wiki/target.md"] = { content: "---\ntype: concept\nno closing marker" };
    const res = await runCheck({ branch: "main", baseFiles: baseKnowledgeFiles(), headFiles: files });
    expect(res.code).toBe(1);
    expect(res.wiki.actualMode).toBe("full");
    expect(res.wiki.fallbackReason).toContain("malformed YAML frontmatter in wiki/target.md");
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({ file: "wiki/target.md", code: "yaml-parse-error" }),
    );
  });

  test("rejects missing frontmatter and flags unindexed page without requiring index self-listing", async () => {
    const files = baseKnowledgeFiles();
    files["wiki/bare.md"] = { content: "# Missing Frontmatter\n" };
    files["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Ext](https://example.invalid)\n* [Dead](dead.md)\n* [Log](log.md)\n* [Target](target.md)\n* [Consumer](consumer.md)\n',
    };
    const res = await runCheck({ branch: "main", baseFiles: baseKnowledgeFiles(), headFiles: files }, { full: true });
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({
        file: "wiki/bare.md",
        code: "missing-frontmatter",
        message: expect.stringContaining("missing required YAML frontmatter"),
      }),
    );
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({
        file: "wiki/index.md",
        code: "incomplete-index",
        message: expect.stringContaining("wiki/bare.md"),
        fix: 'add a resolvable link to "bare.md" in wiki/index.md',
      }),
    );
    expect(
      res.wiki.failures.some(
        (f: { code: string; message: string }) =>
          f.code === "incomplete-index" && f.message.includes('"wiki/index.md"'),
      ),
    ).toBe(false);
  });

  test.each([
    {
      label: "unterminated frontmatter on active log",
      content: "---\nunterminated\n## 2026-12-15\n\n- PR #10: init\n",
    },
    {
      label: "valid YAML frontmatter on active log",
      content: "---\ntype: log\n---\n\n## 2026-12-15\n\n- PR #10: init\n",
    },
  ])("rejects $label as malformed-reserved-file", async ({ content }) => {
    const files = baseKnowledgeFiles();
    files["wiki/log.md"] = { content };
    const res = await runCheck({ branch: "main", baseFiles: baseKnowledgeFiles(), headFiles: files }, { full: true });
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({
        file: "wiki/log.md",
        code: "malformed-reserved-file",
      }),
    );
  });

  test("reports exact 50 failures without truncation notice", async () => {
    const files = baseKnowledgeFiles();
    const lines = Array.from({ length: 50 }, (_, i) => `[m${String(i).padStart(2, "0")}](missing-${i}.md)`);
    files["wiki/target.md"] = {
      content: `---\ntype: concept\n---\n\n# Target\n\n## Alpha Heading\n\n${lines.join("\n")}\n`,
    };
    const exact50 = await runCheck({ branch: "main", baseFiles: files, headFiles: files }, { full: true });
    expect(exact50.wiki.totalFailures).toBe(50);
    expect(exact50.wiki.failures).toHaveLength(50);
    expect(exact50.wiki.truncatedFailures).toBe(false);
    expect(exact50.stderr).not.toContain("truncated");
  });

  test("sorts failures deterministically and truncates reported output above 50 failures", async () => {
    const files = baseKnowledgeFiles();
    const lines = Array.from({ length: 50 }, (_, i) => `[m${String(i).padStart(2, "0")}](missing-${i}.md)`);
    files["wiki/target.md"] = {
      content: `---\ntype: concept\n---\n\n# Target\n\n## Alpha Heading\n\n[b](missing-b.md) [a](missing-a.md)\n${lines.join("\n")}\n`,
    };
    const over50 = await runCheck({ branch: "main", baseFiles: files, headFiles: files }, { full: true });
    expect(over50.wiki.totalFailures).toBe(52);
    expect(over50.wiki.failures).toHaveLength(50);
    expect(over50.wiki.truncatedFailures).toBe(true);
    expect(over50.stderr).toContain("G12: ... and 2 additional failure(s) truncated");
    expect(over50.wiki.failures[0]?.message).toContain("missing-a.md");
    expect(over50.wiki.failures[1]?.message).toContain("missing-b.md");
  });
});

describe("wiki check closure reasons, fallbacks, warnings, and PR identity", () => {
  test.each([
    {
      label: "deleted target page",
      setup: (base: Record<string, FakeFile>, head: Record<string, FakeFile>) => {
        base["wiki/deleted.md"] = { content: "---\ntype: concept\n---\n\n# Deleted\n" };
        base["wiki/consumer.md"] = {
          content: "---\ntype: concept\n---\n\n[del](deleted.md)\n[ext](https://example.invalid)\n",
        };
        base["wiki/index.md"] = {
          content:
            '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [D](deleted.md)\n',
        };
        Object.assign(head, base);
        delete head["wiki/deleted.md"];
        head["wiki/index.md"] = {
          content: '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n',
        };
      },
      diffRecords: ["D", "wiki/deleted.md", "M", "wiki/index.md", "M", "wiki/log.md"],
      expected: {
        file: "wiki/consumer.md",
        target: "wiki/deleted.md",
        reason: "inbound link to deleted target wiki/deleted.md",
      },
    },
    {
      label: "renamed target page",
      setup: (base: Record<string, FakeFile>, head: Record<string, FakeFile>) => {
        base["wiki/aaa-old.md"] = { content: "---\ntype: concept\n---\n\n# Old\n" };
        base["wiki/consumer.md"] = { content: "---\ntype: concept\n---\n\n[ren](aaa-old.md)\n" };
        base["wiki/index.md"] = {
          content:
            '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [O](aaa-old.md)\n',
        };
        Object.assign(head, base);
        delete head["wiki/aaa-old.md"];
        head["wiki/zzz-new.md"] = { content: "---\ntype: concept\n---\n\n# New\n" };
        head["wiki/index.md"] = {
          content:
            '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [N](zzz-new.md)\n',
        };
      },
      diffRecords: ["R100", "wiki/aaa-old.md", "wiki/zzz-new.md", "M", "wiki/index.md", "M", "wiki/log.md"],
      expected: {
        file: "wiki/consumer.md",
        target: "wiki/aaa-old.md",
        reason: "inbound link to renamed target wiki/aaa-old.md",
      },
    },
    {
      label: "removed or renamed target heading",
      setup: (base: Record<string, FakeFile>, head: Record<string, FakeFile>) => {
        Object.assign(head, base);
        head["wiki/target.md"] = { content: "---\ntype: concept\n---\n\n# Target\n\n## Beta Heading\n" };
      },
      diffRecords: ["M", "wiki/target.md", "M", "wiki/log.md"],
      expected: {
        file: "wiki/consumer.md",
        target: "wiki/target.md#alpha-heading",
        reason: "inbound fragment link to removed or renamed heading #alpha-heading in wiki/target.md",
      },
    },
    {
      label: "modified target keeping heading",
      setup: (base: Record<string, FakeFile>, head: Record<string, FakeFile>) => {
        Object.assign(head, base);
        head["wiki/target.md"] = { content: "---\ntype: concept\n---\n\n# Target\n\n## Alpha Heading\n\nUpdated.\n" };
      },
      diffRecords: ["M", "wiki/target.md", "M", "wiki/log.md"],
      expected: {
        file: "wiki/consumer.md",
        target: "wiki/target.md#alpha-heading",
        reason: "inbound link to changed target wiki/target.md",
      },
    },
  ])("classifies closure dependent for $label in affected mode", async ({ setup, diffRecords, expected }) => {
    const base = baseKnowledgeFiles();
    const head: Record<string, FakeFile> = {};
    setup(base, head);
    head["wiki/log.md"] = {
      content: "# Log\n\n## 2026-12-16\n\n- PR #42: update target\n\n## 2026-12-15\n\n- PR #10: initial pages\n",
    };
    const res = await runCheck(
      { branch: "ticket/closure", prNumber: 42, baseFiles: base, headFiles: head, diffRecords },
      { claimedPr: 42 },
    );
    expect(res.wiki.actualMode).toBe("affected");
    expect(res.wiki.changedKnowledgeFiles).toEqual([...res.wiki.changedKnowledgeFiles].sort());
    expect(res.wiki.validatedPages).toContain("wiki/consumer.md");
    expect(res.wiki.closureDependents).toEqual([expected]);
  });

  test("forces full mode on unborn staged repository without querying UNBORN base", async () => {
    const files = baseKnowledgeFiles();
    const unbornShowCalls: string[] = [];
    const unbornRes = await runCheck(
      {
        branch: "",
        unborn: true,
        baseFiles: {},
        headFiles: files,
        onGitShow: (spec) => unbornShowCalls.push(spec),
      },
      { staged: true, baseRef: undefined },
    );
    expect(unbornRes.code).toBe(0);
    expect(unbornShowCalls.some((spec) => spec.startsWith("UNBORN:"))).toBe(false);
    expect(unbornRes.baseSha).toBeUndefined();
    expect(unbornRes.headSha).toBeUndefined();
    expect(unbornRes.evaluatedSha).toBeUndefined();
    expect(unbornRes.branch).toBeUndefined();
    expect(unbornRes.wiki.actualMode).toBe("full");
    expect(unbornRes.wiki.fallbackReason).toContain("unborn HEAD");
  });

  test.each([
    {
      label: "affected-disabled trigger",
      triggers: [
        { group: "unclaimed", file: "wiki/log.md", reason: "unclaimed wiki/log.md" },
        { group: "affected-disabled", reason: "--affected not requested; running full mode" },
      ],
      expectedReason: "--affected not requested; running full mode",
    },
    {
      label: "shallow-clone after wiki unclaimed",
      triggers: [
        { group: "unclaimed", file: "wiki/log.md", reason: "unclaimed wiki/log.md" },
        { group: "shallow-clone", reason: "shallow history from model" },
      ],
      expectedReason: "shallow history from model",
    },
    {
      label: "policy force-full trigger",
      triggers: [{ group: "policy", file: "superman.config.json", reason: "policy changed" }],
      expectedReason: "policy changed",
    },
    {
      label: "safety-ledger force-full trigger",
      triggers: [{ group: "safety-ledger", reason: "ledger quarantined" }],
      expectedReason: "ledger quarantined",
    },
    {
      label: "non-wiki unclaimed trigger",
      triggers: [{ group: "unclaimed", file: "misc/data.bin", reason: "unclaimed misc/data.bin" }],
      expectedReason: "unclaimed misc/data.bin",
    },
    {
      label: "unclaimed trigger without file path",
      triggers: [{ group: "unclaimed", reason: "unclaimed without path" }],
      expectedReason: "unclaimed without path",
    },
  ])("forces full mode when change model records $label", async ({ triggers, expectedReason }) => {
    const files = baseKnowledgeFiles();
    const res = await runCheck(
      { branch: "main", baseFiles: files, headFiles: files },
      {
        affectedModel: {
          mode: "full",
          forceFull: { group: triggers[0]?.group, reason: triggers[0]?.reason, triggers },
          baseSha: BASE_SHA,
          headSha: HEAD_SHA,
          evaluatedSha: HEAD_SHA,
          snapshotHash: "sha256-test",
          changedFiles: [],
          affectedPackages: [],
          affectedTargets: [],
          providers: [],
        } as unknown as WikiStageOptions["affectedModel"],
      },
    );
    expect(res.wiki.actualMode).toBe("full");
    expect(res.wiki.fallbackReason).toBe(expectedReason);
  });

  test("stays in affected mode when change model forceFull contains only governed-root unclaimed triggers", async () => {
    const files = baseKnowledgeFiles();
    const res = await runCheck(
      { branch: "main", baseFiles: files, headFiles: files, diffRecords: ["M", "wiki/log.md"] },
      {
        affectedModel: {
          mode: "full",
          forceFull: {
            group: "unclaimed",
            file: "wiki/log.md",
            reason: "unclaimed wiki/log.md",
            triggers: [{ group: "unclaimed", file: "wiki/log.md", reason: "unclaimed wiki/log.md" }],
          },
          baseSha: BASE_SHA,
          headSha: HEAD_SHA,
          evaluatedSha: HEAD_SHA,
          snapshotHash: "sha256-test",
          changedFiles: [],
          affectedPackages: [],
          affectedTargets: [],
          providers: [],
        } as unknown as WikiStageOptions["affectedModel"],
      },
    );
    expect(res.wiki.actualMode).toBe("affected");
    expect(res.wiki.fallbackReason).toBeNull();
  });

  test("forces full mode in nightly stage", async () => {
    const files = baseKnowledgeFiles();
    const nightlyRes = await runCheck({ branch: "main", baseFiles: files, headFiles: files }, { stage: "nightly" });
    expect(nightlyRes.code).toBe(0);
    expect(nightlyRes.wiki.requestedMode).toBe("full");
    expect(nightlyRes.wiki.actualMode).toBe("full");
    expect(nightlyRes.wiki.fallbackReason).toContain("nightly stage");
  });

  test("forces full mode on base-branch push event in standalone wiki check", async () => {
    const files = baseKnowledgeFiles();
    const res = await runCheck(
      { branch: "main", baseFiles: files, headFiles: files },
      { env: { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" } },
    );
    expect(res.code).toBe(0);
    expect(res.wiki.actualMode).toBe("full");
    expect(res.wiki.fallbackReason).toContain("push event on base branch main");
  });

  test.each([
    {
      label: "superman.config.json change",
      diffRecords: ["M", "superman.config.json"],
      expected: "superman.config.json",
    },
    {
      label: "schema/vault.v1.json change",
      diffRecords: ["M", "schema/vault.v1.json"],
      expected: "schema/vault.v1.json",
    },
    {
      label: "src/wiki validator source change",
      diffRecords: ["M", "src/wiki/check.ts"],
      expected: "src/wiki/check.ts",
    },
    {
      label: "sorted schema over config precedence",
      diffRecords: ["R100", "superman.config.json", "schema/vault.v1.json"],
      expected: "schema/vault.v1.json",
    },
  ])("forces full mode in standalone wiki check on $label", async ({ diffRecords, expected }) => {
    const files = baseKnowledgeFiles();
    const res = await runCheck({
      branch: "main",
      baseFiles: files,
      headFiles: files,
      diffRecords,
    });
    expect(res.code).toBe(0);
    expect(res.wiki.actualMode).toBe("full");
    expect(res.wiki.fallbackReason).toContain(expected);
  });

  test("reports malformed-reserved-file without yaml-parse-error when active log starts with broken frontmatter", async () => {
    const files = baseKnowledgeFiles();
    files["wiki/log.md"] = { content: "---\n[broken\n---\n\n## 2026-12-16\n" };
    const res = await runCheck({ branch: "main", baseFiles: baseKnowledgeFiles(), headFiles: files }, { full: true });
    expect(res.code).toBe(1);
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({ file: "wiki/log.md", code: "malformed-reserved-file" }),
    );
    expect(
      res.wiki.failures.some(
        (f: { file: string; code: string }) => f.file === "wiki/log.md" && f.code === "yaml-parse-error",
      ),
    ).toBe(false);
  });

  test("returns exit 2 with sorted warnings and bounded failures when forge PR verification fails", async () => {
    const files = baseKnowledgeFiles();
    files["wiki/target.md"] = {
      content: [
        "---",
        "type: concept",
        "stale_after: 2026-12-01T00:00:00Z",
        "sources:",
        "  - ref: b",
        "    stale_after: 2026-12-02T00:00:00Z",
        "  - ref: a",
        "    stale_after: 2026-12-03T00:00:00Z",
        "---",
        "",
        "# Target",
        "",
        "## Alpha Heading",
      ].join("\n"),
    };
    files["wiki/consumer.md"] = {
      content: "---\ntype: concept\nstale_after: 2026-11-01T00:00:00Z\n---\n\nSee [x](missing.md).\n",
    };

    const res = await runCheck(
      {
        branch: "ticket/unverified",
        ghFail: true,
        baseFiles: baseKnowledgeFiles(),
        headFiles: files,
        diffRecords: ["M", "wiki/consumer.md"],
      },
      { claimedPr: 99 },
    );
    expect(res.code).toBe(2);
    expect(res.result).toMatchObject({ gate: "G12", status: "fail" });
    expect(res.wiki.prIdentity).toMatchObject({ required: true, source: "forge-api", verified: false });
    expect(res.wiki.warnings.map((w: { file: string; field: string }) => `${w.file}:${w.field}`)).toEqual([
      "wiki/consumer.md:stale_after",
      "wiki/target.md:sources[0].stale_after",
      "wiki/target.md:sources[1].stale_after",
      "wiki/target.md:stale_after",
    ]);
    expect(res.wiki.cached).toBe(false);
    expect(res.wiki.validatedPages).toEqual(["wiki/consumer.md", "wiki/index.md", "wiki/log.md"]);
    expect(res.wiki.failures.length).toBeGreaterThan(0);
    expect(res.baseSha).toBe(BASE_SHA);
    expect(res.headSha).toBe(HEAD_SHA);
    expect(res.evaluatedSha).toBe(HEAD_SHA);
    expect(res.branch).toBe("ticket/unverified");
  });

  test("passes and sorts freshness warnings when older PR entries are moved to an indexed log archive", async () => {
    const base = baseKnowledgeFiles();
    base["wiki/sub/index.md"] = { content: '---\nokf_version: "0.2"\n---\n\n# Sub\n' };
    base["wiki/log-2025.md"] = {
      content: "---\ntype: log-archive\n---\n\n# 2025\n\n## 2025-12-01\n\n- PR #5: older archive\n",
    };
    base["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [Sub](sub/index.md)\n* [Archive](log-2025.md)\n',
    };
    const head = { ...base };
    head["wiki/target.md"] = {
      content: [
        "---",
        "type: concept",
        "stale_after: 2026-12-02T00:00:00Z",
        "sources:",
        "  - ref: s1",
        "    stale_after: 2026-12-03T00:00:00Z",
        "---",
        "",
        "# Target",
        "",
        "## Alpha Heading",
        "",
        "External [link](https://example.invalid/ok).",
      ].join("\n"),
    };
    head["wiki/consumer.md"] = {
      content: "---\ntype: concept\nstale_after: 2026-12-01T00:00:00Z\n---\n\nSee [a](target.md#alpha-heading).\n",
    };
    head["wiki/log.md"] = {
      content: "# Log\n\n## 2026-12-16\n\n- PR #42: preserve archives\n",
    };
    head["wiki/log-2025.md"] = {
      content:
        "---\ntype: log-archive\n---\n\n# 2025\n\n## 2026-12-15\n\n- PR #10: initial pages\n\n## 2025-12-01\n\n- PR #5: older archive\n",
    };

    const res = await runCheck(
      {
        branch: "ticket/archive-ok",
        prNumber: 42,
        baseFiles: base,
        headFiles: head,
        diffRecords: [
          "M",
          "src/app.ts",
          "M",
          "wiki/target.md",
          "M",
          "wiki/log.md",
          "M",
          "wiki/log-2025.md",
          "M",
          "wiki/consumer.md",
        ],
      },
      { claimedPr: 42, now: undefined, testedMergeSha: MERGE_SHA },
    );
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("wiki check: ok (affected,");
    expect(res.stdout).toContain("warning: freshness warning");
    expect(res.testedMergeSha).toBe(MERGE_SHA);
    expect(res.baseSha).toBe(BASE_SHA);
    expect(res.headSha).toBe(HEAD_SHA);
    expect(res.evaluatedSha).toBe(HEAD_SHA);
    expect(res.branch).toBe("ticket/archive-ok");
    expect(res.wiki.cached).toBe(false);
    expect(res.wiki.changedKnowledgeFiles).toEqual([
      "wiki/consumer.md",
      "wiki/log-2025.md",
      "wiki/log.md",
      "wiki/target.md",
    ]);
    expect(res.wiki.validatedPages).toEqual([
      "wiki/consumer.md",
      "wiki/index.md",
      "wiki/log-2025.md",
      "wiki/log.md",
      "wiki/target.md",
    ]);
    expect(res.wiki.warnings.map((w: { file: string; field: string }) => `${w.file}:${w.field}`)).toEqual([
      "wiki/consumer.md:stale_after",
      "wiki/target.md:sources[0].stale_after",
      "wiki/target.md:stale_after",
    ]);
  });

  test("scopes affected validation to index, log, and changed pages while skipping untouched pages", async () => {
    const base = baseKnowledgeFiles();
    base["wiki/untouched-bad.md"] = { content: "---\ntitle: missing type\n---\n\n# Untouched\n" };
    base["wiki/z-changed.md"] = { content: "---\ntype: concept\n---\n\n# Z\n" };
    base["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [U](untouched-bad.md)\n* [Z](z-changed.md)\n',
    };
    const head = { ...base };
    head["wiki/z-changed.md"] = { content: "---\ntitle: missing type\n---\n\n# Z\n" };
    head["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [U](untouched-bad.md)\n* [Z](z-changed.md)\n* [Broken](nope.md)\n',
    };
    head["wiki/log.md"] = {
      content:
        "# Log\n\n## 2026-12-16\n\n- PR #42: see [dead](dead-log.md)\n\n## 2026-12-15\n\n- PR #10: initial pages\n",
    };
    head[".superman/vault/candidates/bad.md"] = { content: "---\ntype: candidate\nstatus: wrong\n---\n\n# Bad\n" };

    const res = await runCheck(
      {
        branch: "ticket/scope",
        prNumber: 42,
        baseFiles: base,
        headFiles: head,
        diffRecords: ["M", "wiki/z-changed.md", "A", ".superman/vault/candidates/bad.md", "D", "wiki/removed.md"],
      },
      {
        claimedPr: 42,
        affectedModel: {
          mode: "affected",
          baseSha: BASE_SHA,
          headSha: HEAD_SHA,
          evaluatedSha: HEAD_SHA,
          snapshotHash: "sha256-ok",
          changedFiles: [],
          affectedPackages: [],
          affectedTargets: [],
          providers: [],
        } as unknown as WikiStageOptions["affectedModel"],
      },
    );
    expect(res.code).toBe(1);
    expect(res.wiki.actualMode).toBe("affected");
    expect(res.wiki.validatedPages).toEqual([
      ".superman/vault/candidates/bad.md",
      "wiki/index.md",
      "wiki/log.md",
      "wiki/z-changed.md",
    ]);
    expect(res.wiki.failures.some((f: { file: string }) => f.file === "wiki/untouched-bad.md")).toBe(false);
    expect(
      res.wiki.failures.some(
        (f: { file: string; code: string }) => f.file === "wiki/z-changed.md" && f.code === "okf-shape",
      ),
    ).toBe(true);
    expect(
      res.wiki.failures.some(
        (f: { file: string; code: string }) => f.file === "wiki/index.md" && f.code === "broken-link",
      ),
    ).toBe(true);
    expect(
      res.wiki.failures.some(
        (f: { file: string; code: string }) => f.file === "wiki/log.md" && f.code === "broken-link",
      ),
    ).toBe(true);
    expect(
      res.wiki.failures.some(
        (f: { file: string; code: string }) =>
          f.file === ".superman/vault/candidates/bad.md" && f.code === "candidate-status",
      ),
    ).toBe(true);
  });

  test("validates only index and active log on code-only changes in affected mode", async () => {
    const codeOnlyRes = await runCheck({
      branch: "main",
      baseFiles: baseKnowledgeFiles(),
      headFiles: baseKnowledgeFiles(),
      diffRecords: ["M", "src/app.ts"],
    });
    expect(codeOnlyRes.code, codeOnlyRes.stderr).toBe(0);
    expect(codeOnlyRes.wiki.validatedPages).toEqual(["wiki/index.md", "wiki/log.md"]);
  });

  test("omits deleted active log from validatedPages in affected mode", async () => {
    const noLogHead = { ...baseKnowledgeFiles() };
    delete noLogHead["wiki/log.md"];
    const noLogRes = await runCheck({
      branch: "main",
      baseFiles: baseKnowledgeFiles(),
      headFiles: noLogHead,
      diffRecords: ["D", "wiki/log.md"],
    });
    expect(noLogRes.wiki.actualMode).toBe("affected");
    expect(noLogRes.wiki.validatedPages).not.toContain("wiki/log.md");
  });

  test("classifies inbound dependents for raw fragments, newly added targets, and unreadable base targets", async () => {
    const base = baseKnowledgeFiles();
    base[".superman/vault/raw/doc.txt"] = { content: "v1" };
    base["wiki/unreadable-base.md"] = { content: "---\ntype: concept\n---\n\n# Old\n", unreadable: true };
    base["wiki/z-consumer.md"] = {
      content: "---\ntype: concept\n---\n\n[z-link](added.md#sec)\n",
    };
    base["wiki/consumer.md"] = {
      content: [
        "---",
        "type: concept",
        "---",
        "",
        "[unreadable-f](unreadable-base.md#sec)",
        "[never-had](target.md#never-existed)",
        "[no-frag](target.md)",
        "[added-f](added.md#sec)",
        "[raw-f](../.superman/vault/raw/doc.txt#frag)",
      ].join("\n"),
    };
    base["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [Z](z-consumer.md)\n* [U](unreadable-base.md)\n',
    };

    const head = { ...base };
    head[".superman/vault/raw/doc.txt"] = { content: "v2" };
    head["wiki/added.md"] = { content: "---\ntype: concept\n---\n\n# Added\n\n## Sec\n" };
    head["wiki/target.md"] = { content: "---\ntype: concept\n---\n\n# Target\n\n## Alpha Heading\n\nEdited.\n" };
    head["wiki/unreadable-base.md"] = { content: "---\ntype: concept\n---\n\n# New\n" };
    head["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [Z](z-consumer.md)\n* [A](added.md)\n* [U](unreadable-base.md)\n',
    };
    head["wiki/log.md"] = {
      content: "# Log\n\n## 2026-12-16\n\n- PR #42: edits\n\n## 2026-12-15\n\n- PR #10: initial pages\n",
    };

    const showCalls: string[] = [];
    const res = await runCheck(
      {
        branch: "ticket/closure-edges",
        prNumber: 42,
        baseFiles: base,
        headFiles: head,
        onGitShow: (spec) => showCalls.push(spec),
        diffRecords: [
          "M",
          ".superman/vault/raw/doc.txt",
          "A",
          "wiki/added.md",
          "M",
          "wiki/target.md",
          "M",
          "wiki/unreadable-base.md",
          "M",
          "wiki/index.md",
          "M",
          "wiki/log.md",
        ],
      },
      { claimedPr: 42 },
    );
    expect(res.wiki.actualMode).toBe("affected");
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({ file: "wiki/unreadable-base.md", code: "unreadable-base-history" }),
    );
    expect(showCalls).not.toContain(`${BASE_SHA}:.superman/vault/raw/doc.txt`);
    expect(showCalls).not.toContain(`${BASE_SHA}:wiki/added.md`);
    expect(res.wiki.closureDependents).toEqual([
      {
        file: "wiki/consumer.md",
        target: ".superman/vault/raw/doc.txt#frag",
        reason: "inbound link to changed target .superman/vault/raw/doc.txt",
      },
      {
        file: "wiki/consumer.md",
        target: "wiki/added.md#sec",
        reason: "inbound link to changed target wiki/added.md",
      },
      {
        file: "wiki/consumer.md",
        target: "wiki/target.md",
        reason: "inbound link to changed target wiki/target.md",
      },
      {
        file: "wiki/consumer.md",
        target: "wiki/target.md#never-existed",
        reason: "inbound link to changed target wiki/target.md",
      },
      {
        file: "wiki/consumer.md",
        target: "wiki/unreadable-base.md#sec",
        reason: "inbound link to changed target wiki/unreadable-base.md",
      },
      {
        file: "wiki/z-consumer.md",
        target: "wiki/added.md#sec",
        reason: "inbound link to changed target wiki/added.md",
      },
    ]);
  });

  test("triggers full fallback with reason on shallow clone diff", async () => {
    const files = baseKnowledgeFiles();
    const shallowRes = await runCheck({ branch: "main", shallow: true, baseFiles: files, headFiles: files });
    expect(shallowRes.wiki.actualMode).toBe("full");
    expect(shallowRes.wiki.fallbackReason).toContain("missing merge-base");
  });

  test("triggers full fallback with reason when vault policy file changes", async () => {
    const files = baseKnowledgeFiles();
    const policyChangedRes = await runCheck({
      branch: "main",
      baseFiles: files,
      headFiles: files,
      diffRecords: ["M", ".superman/vault/vault.json"],
    });
    expect(policyChangedRes.wiki.actualMode).toBe("full");
    expect(policyChangedRes.wiki.fallbackReason).toContain("vault policy changed");
  });

  test("records null fallbackReason when full mode is explicitly requested", async () => {
    const files = baseKnowledgeFiles();
    const explicitFullRes = await runCheck(
      { branch: "main", baseFiles: files, headFiles: files, diffRecords: ["M", ".superman/vault/vault.json"] },
      { full: true },
    );
    expect(explicitFullRes.wiki.actualMode).toBe("full");
    expect(explicitFullRes.wiki.fallbackReason).toBeNull();
  });

  test("rejects missing current PR log entry on feature branch", async () => {
    const base = baseKnowledgeFiles();
    const res = await runCheck(
      { branch: "ticket/pr-check", prNumber: 42, baseFiles: base, headFiles: base },
      { claimedPr: 42 },
    );
    expect(res.code).toBe(1);
    expect(res.wiki.failures).toContainEqual(expect.objectContaining({ code: "missing-pr-log-entry" }));
  });

  test("rejects deleting an existing base active-log PR entry without archiving", async () => {
    const base = baseKnowledgeFiles();
    const head = { ...base };
    head["wiki/log.md"] = { content: "# Log\n\n## 2026-12-16\n\n- PR #42: dropped PR #10\n" };
    const res = await runCheck(
      { branch: "ticket/pr-check", prNumber: 42, baseFiles: base, headFiles: head },
      { claimedPr: 42 },
    );
    expect(res.code).toBe(1);
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({ code: "rewritten-log-entry", message: expect.stringContaining("PR #10") }),
    );
  });

  test("rejects deleting an existing base active-log PR entry even on a shallow clone", async () => {
    const base = baseKnowledgeFiles();
    const head = { ...base };
    head["wiki/log.md"] = { content: "# Log\n\n## 2026-12-16\n\n- PR #42: dropped PR #10\n" };
    const res = await runCheck(
      { branch: "ticket/pr-check", shallow: true, prNumber: 42, baseFiles: base, headFiles: head },
      { claimedPr: 42 },
    );
    expect(res.code).toBe(1);
    expect(res.wiki.actualMode).toBe("full");
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({ code: "rewritten-log-entry", message: expect.stringContaining("PR #10") }),
    );
  });

  test("rejects reusing an archived base PR entry as the current PR entry", async () => {
    const base = baseKnowledgeFiles();
    base["wiki/log-2025.md"] = {
      content: "---\ntype: log-archive\n---\n\n# 2025\n\n## 2025-12-01\n\n- PR #5: archived\n",
    };
    base["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [A](log-2025.md)\n',
    };
    const head = { ...base };
    head["wiki/log.md"] = {
      content: "# Log\n\n## 2026-12-16\n\n- PR #5: reused archived PR\n\n## 2026-12-15\n\n- PR #10: initial pages\n",
    };
    const res = await runCheck(
      { branch: "ticket/pr-check", prNumber: 5, baseFiles: base, headFiles: head },
      { claimedPr: 5 },
    );
    expect(res.code).toBe(1);
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({ code: "old-pr-log-entry", message: expect.stringContaining("PR #5") }),
    );
  });

  test("recognizes custom-path log-archive frontmatter page when archiving a prior PR", async () => {
    const base = baseKnowledgeFiles();
    base["wiki/history.md"] = {
      content: "---\ntype: log-archive\n---\n\n# History\n\n## 2025-12-01\n\n- PR #5: archived\n",
    };
    base["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [H](history.md)\n',
    };
    const head = { ...base };
    head["wiki/log.md"] = { content: "# Log\n\n## 2026-12-16\n\n- PR #42: archived PR #10\n" };
    head["wiki/history.md"] = {
      content:
        "---\ntype: log-archive\n---\n\n# History\n\n## 2026-12-15\n\n- PR #10: initial pages\n\n## 2025-12-01\n\n- PR #5: archived\n",
    };
    const res = await runCheck(
      { branch: "ticket/pr-check", prNumber: 42, baseFiles: base, headFiles: head },
      { claimedPr: 42 },
    );
    expect(res.code, res.stderr).toBe(0);
  });

  test("does not report duplicate PR when an ordinary concept page mentions an active log PR", async () => {
    const base = baseKnowledgeFiles();
    base["wiki/architecture.md"] = {
      content:
        "---\ntype: concept\n---\n\n# Architecture\n\n- PR #10 introduced the pipeline.\n- PR #42 planned note.\n",
    };
    base["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [Arch](architecture.md)\n',
    };
    const headOk = { ...base };
    headOk["wiki/log.md"] = {
      content: "# Log\n\n## 2026-12-16\n\n- PR #42: update docs\n\n## 2026-12-15\n\n- PR #10: initial pages\n",
    };
    const okRes = await runCheck(
      { branch: "ticket/arch-ok", prNumber: 42, baseFiles: base, headFiles: headOk },
      { claimedPr: 42 },
    );
    expect(okRes.code, okRes.stderr).toBe(0);
  });

  test("rejects dropping an active log PR even when an ordinary concept page mentions it", async () => {
    const base = baseKnowledgeFiles();
    base["wiki/architecture.md"] = {
      content: "---\ntype: concept\n---\n\n# Architecture\n\n- PR #10 introduced the pipeline.\n",
    };
    base["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [Arch](architecture.md)\n',
    };
    const headDropped = { ...base };
    headDropped["wiki/log.md"] = { content: "# Log\n\n## 2026-12-16\n\n- PR #42: dropped PR #10\n" };
    const dropRes = await runCheck(
      { branch: "ticket/arch-drop", prNumber: 42, baseFiles: base, headFiles: headDropped },
      { claimedPr: 42 },
    );
    expect(dropRes.code).toBe(1);
    expect(dropRes.wiki.failures).toContainEqual(
      expect.objectContaining({ code: "rewritten-log-entry", message: expect.stringContaining("PR #10") }),
    );
  });

  test.each([
    {
      label: "non-markdown wiki log text file",
      file: "wiki/log-2025.txt",
      content: "---\ntype: log-archive\n---\n- PR #77: not markdown\n",
      pr: 77,
    },
    { label: "raw vault markdown file", file: ".superman/vault/raw/archive.md", content: "- PR #78: raw\n", pr: 78 },
    {
      label: "nested logs subdirectory index",
      file: "wiki/logs/index.md",
      content: '---\nokf_version: "0.2"\n---\n\n- PR #79: nested index\n',
      pr: 79,
    },
  ])("ignores non-archive PR mentions in base $label", async ({ file, content, pr }) => {
    const base = baseKnowledgeFiles();
    base[file] = { content };
    if (file === "wiki/logs/index.md") {
      base["wiki/index.md"] = {
        content:
          '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [Logs](logs/index.md)\n',
      };
    }
    const head = { ...base };
    head["wiki/log.md"] = {
      content: `# Log\n\n## 2026-12-16\n\n- PR #${pr}: fresh PR\n\n## 2026-12-15\n\n- PR #10: initial pages\n`,
    };
    const res = await runCheck(
      { branch: "ticket/pr-check", prNumber: pr, baseFiles: base, headFiles: head },
      { claimedPr: pr },
    );
    expect(res.code, res.stderr).toBe(0);
  });

  test("accepts initial active log creation when base commit has no wiki/log.md", async () => {
    const noBaseLogBase = { ...baseKnowledgeFiles() };
    delete noBaseLogBase["wiki/log.md"];
    const firstLogHead = { ...baseKnowledgeFiles() };
    firstLogHead["wiki/log.md"] = { content: "# Log\n\n## 2026-12-16\n\n- PR #42: first log\n" };
    const firstLogShows: string[] = [];
    const firstLogRes = await runCheck(
      {
        branch: "ticket/pr-check",
        prNumber: 42,
        baseFiles: noBaseLogBase,
        headFiles: firstLogHead,
        onGitShow: (spec) => firstLogShows.push(spec),
      },
      { claimedPr: 42 },
    );
    expect(firstLogRes.code, firstLogRes.stderr).toBe(0);
    expect(firstLogShows).not.toContain(`${BASE_SHA}:wiki/log.md`);
  });

  test("fails closed with unreadable-base-history when base active log blob cannot be read", async () => {
    const unreadableBase = { ...baseKnowledgeFiles() };
    unreadableBase["wiki/log.md"] = { content: "", unreadable: true };
    const head = { ...baseKnowledgeFiles() };
    head["wiki/log.md"] = { content: "# Log\n\n## 2026-12-16\n\n- PR #42: entry\n" };
    const res = await runCheck(
      { branch: "ticket/pr-check", prNumber: 42, baseFiles: unreadableBase, headFiles: head },
      { claimedPr: 42 },
    );
    expect(res.code).toBe(1);
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({ file: "wiki/log.md", code: "unreadable-base-history" }),
    );
  });

  test("fails closed with unreadable-base-history when base log archive blob cannot be read", async () => {
    const base = baseKnowledgeFiles();
    base["wiki/log-2025.md"] = { content: "", unreadable: true };
    const head = baseKnowledgeFiles();
    head["wiki/log.md"] = {
      content: "# Log\n\n## 2026-12-16\n\n- PR #42: entry\n\n## 2026-12-15\n\n- PR #10: initial pages\n",
    };
    const res = await runCheck(
      { branch: "ticket/pr-check", prNumber: 42, baseFiles: base, headFiles: head },
      { claimedPr: 42 },
    );
    expect(res.code).toBe(1);
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({ file: "wiki/log-2025.md", code: "unreadable-base-history" }),
    );
  });

  test("fails closed with unreadable-base-history when base custom-path concept blob cannot be read", async () => {
    const base = baseKnowledgeFiles();
    base["wiki/history.md"] = { content: "", unreadable: true };
    const head = baseKnowledgeFiles();
    head["wiki/log.md"] = {
      content: "# Log\n\n## 2026-12-16\n\n- PR #42: entry\n\n## 2026-12-15\n\n- PR #10: initial pages\n",
    };
    const res = await runCheck(
      { branch: "ticket/pr-check", prNumber: 42, baseFiles: base, headFiles: head },
      { claimedPr: 42 },
    );
    expect(res.code).toBe(1);
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({ file: "wiki/history.md", code: "unreadable-base-history" }),
    );
  });

  test("reports file-relative line numbers for duplicate PR entries in frontmatter log archives", async () => {
    const base = baseKnowledgeFiles();
    const head = baseKnowledgeFiles();
    head["wiki/log-2025.md"] = {
      content: [
        "---",
        "type: log-archive",
        "---",
        "",
        "## 2025-12-01",
        "- PR #5: first",
        "- PR #5: duplicate on line 7",
      ].join("\n"),
    };
    head["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [A](log-2025.md)\n',
    };
    const res = await runCheck({ branch: "main", baseFiles: base, headFiles: head }, { full: true });
    expect(res.code).toBe(1);
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({ file: "wiki/log-2025.md", line: 7, code: "duplicate-pr-log-entry" }),
    );
  });

  test("ignores unreadable base log and base archive on base branch when no PR transition is required", async () => {
    const base = baseKnowledgeFiles();
    base["wiki/log.md"] = { content: "", unreadable: true };
    base["wiki/log-2025.md"] = { content: "", unreadable: true };
    const head = baseKnowledgeFiles();
    const res = await runCheck({ branch: "main", baseFiles: base, headFiles: head }, { full: true });
    expect(res.code, res.stderr).toBe(0);
    expect(res.wiki.failures).toEqual([]);
  });

  test("isolates runCheck from ambient CI and git branch env vars", async () => {
    const keys = ["HEAD_REF", "GITHUB_HEAD_REF", "BASE_REF", "BASE_SHA", "HEAD_SHA"] as const;
    const saved = new Map<string, string | undefined>(keys.map((key) => [key, process.env[key]]));
    process.env.HEAD_REF = "spec/ambient-leak";
    process.env.GITHUB_HEAD_REF = "spec/ambient-gh";
    process.env.BASE_REF = "ambient-base";
    process.env.BASE_SHA = "0".repeat(40);
    process.env.HEAD_SHA = "f".repeat(40);
    try {
      const base = baseKnowledgeFiles();
      const head = { ...base };
      head["wiki/log.md"] = {
        content:
          "# Log\n\n## 2026-12-16\n\n- PR #42: ambient env isolated\n\n## 2026-12-15\n\n- PR #10: initial pages\n",
      };
      const defaultRes = await runCheck(
        { branch: "ticket/archive-ok", prNumber: 42, baseFiles: base, headFiles: head },
        { claimedPr: 42 },
      );
      expect(defaultRes.code, defaultRes.stderr).toBe(0);
      expect(defaultRes.branch).toBe("ticket/archive-ok");

      const undefEnvRes = await runCheck(
        { branch: "ticket/archive-ok", prNumber: 42, baseFiles: base, headFiles: head },
        { claimedPr: 42, env: undefined },
      );
      expect(undefEnvRes.code, undefEnvRes.stderr).toBe(0);
      expect(undefEnvRes.branch).toBe("ticket/archive-ok");
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
