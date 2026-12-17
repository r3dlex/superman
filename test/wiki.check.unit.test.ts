import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { SupermanConfig } from "../src/config.ts";
import type { ExecHost } from "../src/exec.ts";
import { configTemplate } from "../src/templates/config.ts";
import { vaultPolicyTemplate } from "../src/templates/vault.ts";
import type { VaultPolicy } from "../src/vault.ts";
import { evaluateWikiCheck, type WikiStageOptions } from "../src/wiki/check.ts";
import { responderHost } from "./support/execHost.ts";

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
  return evaluateWikiCheck({
    root: overrides.root ?? "/nonexistent-fake-root",
    config,
    stage: "wiki-check",
    staged: false,
    full: false,
    baseRef: BASE_SHA,
    host,
    env: {},
    now: () => FIXED_NOW,
    ...overrides,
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

  test("ignores malformed ls-tree and ls-files records and sorts governed inventory deterministically", async () => {
    const files: Record<string, FakeFile> = {
      "wiki/z-last.md": { content: "---\ntype: concept\n---\n\n# Z\n" },
      ...baseKnowledgeFiles({ concept_or_candidate: 100 }),
      "wiki/a-first.md": { content: "---\ntype: concept\n---\n\n# A\n" },
    };
    const gitlinkOid = "a".repeat(40);
    files["wiki/gitlink"] = { content: "", mode: "160000", sizeRaw: "-", oid: gitlinkOid };
    files["wiki/weird-size.md"] = { content: "---\ntype: concept\n---\n\n# W\n", sizeRaw: "NaN" };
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

    const stagedRes = await runCheck(
      {
        branch: "main",
        baseFiles: files,
        headFiles: files,
        catFileFailOids: new Set([gitlinkOid]),
        catFileStdoutByOid: { [blobOid(files["wiki/weird-size.md"].content)]: "not-a-number\n" },
        extraLsFilesRecords: ["no-tab", "100644 \twiki/no-oid.md"],
      },
      { staged: true, baseRef: undefined },
    );
    expect(stagedRes.wiki.scannedFiles).toContain("wiki/gitlink");
    expect(stagedRes.wiki.scannedFiles).not.toContain("src/code.ts");
    expect(stagedRes.wiki.scannedFiles).toEqual([...stagedRes.wiki.scannedFiles].sort());
  });
});

describe("wiki check disk UTF-8 verification, SHA-256 blobs, and symlinks", () => {
  test("verifies valid UTF-8 and rejects invalid UTF-8 bytes directly from SHA-1 and SHA-256 disk blobs", async () => {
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

    const badSha1 = createHash("sha1")
      .update(`blob ${String(badBytes.byteLength)}\0`)
      .update(badBytes)
      .digest("hex");
    const files: Record<string, FakeFile> = {
      ".superman/vault/vault.json": { content: policy },
      "wiki/index.md": { content: index },
      "wiki/log.md": { content: log },
      "wiki/good.md": { content: good },
      "wiki/bad.md": { content: "", oid: badSha1, sizeRaw: String(badBytes.byteLength) },
    };
    const res1 = await runCheck({ branch: "main", baseFiles: files, headFiles: files }, { root: dir });
    expect(res1.code).toBe(1);
    expect(res1.wiki.failures).toContainEqual(
      expect.objectContaining({
        file: "wiki/bad.md",
        code: "invalid-utf8",
        message: "file contains invalid UTF-8 byte sequence",
      }),
    );
    expect(res1.wiki.fallbackReason).toContain("unreadable or non-UTF-8");

    const badSha256 = createHash("sha256")
      .update(`blob ${String(badBytes.byteLength)}\0`)
      .update(badBytes)
      .digest("hex");
    const sha256Files: Record<string, FakeFile> = {
      ".superman/vault/vault.json": { content: policy },
      "wiki/index.md": { content: index },
      "wiki/log.md": { content: log },
      "wiki/good.md": { content: good },
      "wiki/bad.md": { content: "", oid: badSha256, sizeRaw: String(badBytes.byteLength) },
    };
    const res256 = await runCheck(
      { branch: "main", sha256: true, baseFiles: sha256Files, headFiles: sha256Files },
      { root: dir, full: true },
    );
    expect(res256.wiki.failures).toContainEqual(
      expect.objectContaining({
        file: "wiki/bad.md",
        code: "invalid-utf8",
        message: "file contains invalid UTF-8 byte sequence",
      }),
    );
  });

  test("falls back to git snapshot when disk file is a symlink or mismatches OID, and flags bad git blobs", async () => {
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
    files["wiki/replacement.md"] = { content: "---\ntype: concept\n---\n\nbad \uFFFD char\n" };
    files["wiki/unreadable.md"] = { content: "---\ntype: concept\n---\n\n# U\n", unreadable: true };
    files["wiki/good.md"] = { content: "---\ntype: concept\n---\n\n# Good\n" };
    files["wiki/sym-staged.md"] = { content: "---\ntype: concept\n---\n\n# Sym\n", oid: badDiskOid };
    files["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [Target](target.md)\n* [Consumer](consumer.md)\n* [Good](good.md)\n* [Sym](sym-staged.md)\n* [R](replacement.md)\n* [U](unreadable.md)\n',
    };
    const res = await runCheck(
      { branch: "main", baseFiles: files, headFiles: files },
      { root: dir, staged: true, baseRef: undefined },
    );
    expect(res.code).toBe(1);
    expect(res.wiki.failures.some((f: { file: string }) => f.file === "wiki/good.md")).toBe(false);
    expect(res.wiki.failures.some((f: { file: string }) => f.file === "wiki/sym-staged.md")).toBe(false);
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

  test("detects on-disk symlink segments and unreadable directory segments in commit mode but skips in staged mode", async () => {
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

      const stagedRes = await runCheck(
        { branch: "main", baseFiles: files, headFiles: files },
        { root: dir, staged: true, baseRef: undefined },
      );
      expect(stagedRes.wiki.failures.filter((f: { code: string }) => f.code === "symlink")).toEqual([]);
    } finally {
      chmodSync(join(dir, "wiki/locked"), 0o755);
    }
  });
});

describe("wiki check inventory, policy, budget, link, and log rules", () => {
  test("rejects unsafe path syntax, non-NFC aliases, duplicate folded paths, symlinks, and non-md candidates", async () => {
    const files = baseKnowledgeFiles();
    files["wiki/../escape.md"] = { content: "---\ntype: concept\n---\n\n# E\n" };
    files["wiki/caf\u0065\u0301.md"] = { content: "---\ntype: concept\n---\n\n# C\n" };
    files["wiki/TARGET.md"] = { content: "---\ntype: concept\n---\n\n# Dup\n" };
    files["wiki/link.md"] = { content: "target.md", mode: "120000" };
    files[".superman/vault/candidates/.gitkeep"] = { content: "" };
    files[".superman/vault/candidates/valid.md"] = {
      content: "---\ntype: candidate\nstatus: pending\nsources:\n  - raw/a.md\nticket: t-1\n---\n\n# V\n",
    };
    files[".superman/vault/candidates/not-md.txt"] = { content: "bad" };

    const res = await runCheck({ branch: "main", baseFiles: files, headFiles: files }, { full: true });
    expect(res.code).toBe(1);
    const byFile = new Map(res.wiki.failures.map((f: { file: string; code: string }) => [`${f.file}:${f.code}`, f]));
    expect(byFile.has("wiki/../escape.md:path-escape")).toBe(true);
    expect(byFile.has("wiki/caf\u0065\u0301.md:path-collision")).toBe(true);
    expect(byFile.has("wiki/target.md:path-collision") || byFile.has("wiki/TARGET.md:path-collision")).toBe(true);
    expect(byFile.has("wiki/link.md:symlink")).toBe(true);
    expect(byFile.has(".superman/vault/candidates/not-md.txt:malformed-reserved-file")).toBe(true);
    expect(res.wiki.failures.some((f: { file: string }) => f.file === ".superman/vault/candidates/.gitkeep")).toBe(
      false,
    );
    expect(res.wiki.failures.some((f: { file: string }) => f.file === ".superman/vault/candidates/valid.md")).toBe(
      false,
    );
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

  test("enforces exact byte budget boundaries across raw, log, index, subdirectory index, and candidate pages", async () => {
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
      content: "---\ntype: candidate\nstatus: candidate\n---\n\n# C\n".padEnd(60, " "),
    };
    files["wiki/notes.txt"] = { content: "x".repeat(200) };
    files[".superman/vault/other.md"] = { content: "x".repeat(200) };

    const exactRes = await runCheck({ branch: "main", baseFiles: files, headFiles: files }, { full: true });
    expect(exactRes.wiki.failures.filter((f: { code: string }) => f.code === "budget-overflow")).toEqual([]);

    files[".superman/vault/raw/a.bin"] = { content: "12345678901" };
    files["wiki/log.md"] = { content: `${files["wiki/log.md"].content}x` };
    files["wiki/index.md"] = { content: `${files["wiki/index.md"].content}x` };
    files["wiki/sub/index.md"] = { content: `${files["wiki/sub/index.md"].content}x` };
    files["wiki/target.md"] = { content: `${files["wiki/target.md"].content}x` };
    files[".superman/vault/candidates/c.md"] = { content: `${files[".superman/vault/candidates/c.md"].content}x` };

    const overRes = await runCheck({ branch: "main", baseFiles: files, headFiles: files }, { full: true });
    const overFiles = new Set(
      overRes.wiki.failures
        .filter((f: { code: string }) => f.code === "budget-overflow")
        .map((f: { file: string }) => f.file),
    );
    expect(overFiles.has(".superman/vault/raw/a.bin")).toBe(true);
    expect(overFiles.has(".superman/vault/raw")).toBe(true);
    expect(overFiles.has("wiki/log.md")).toBe(true);
    expect(overFiles.has("wiki/index.md")).toBe(true);
    expect(overFiles.has("wiki/sub/index.md")).toBe(true);
    expect(overFiles.has("wiki/target.md")).toBe(true);
    expect(overFiles.has(".superman/vault/candidates/c.md")).toBe(true);
    expect(overFiles.has("wiki/notes.txt")).toBe(false);
    expect(overFiles.has(".superman/vault/other.md")).toBe(false);
  });

  test("reports invalid links, broken markdown and wikilinks, non-markdown fragments, and missing reserved files", async () => {
    const files = baseKnowledgeFiles();
    files[".superman/vault/raw/doc.txt"] = { content: "raw" };
    delete files["wiki/index.md"];
    delete files["wiki/log.md"];
    files["wiki/target.md"] = {
      content: [
        "---",
        "type: concept",
        "---",
        "",
        "[ext](https://example.invalid/x)",
        "[esc](../../outside.md)",
        "[missing](nope.md)",
        "[[missing-wiki]]",
        "[raw-frag](../.superman/vault/raw/doc.txt#sec)",
        "[bad-frag](consumer.md#no-such-heading)",
      ].join("\n"),
    };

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
    expect(res.wiki.failures).toContainEqual(expect.objectContaining({ file: "wiki/target.md", code: "path-escape" }));
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({
        file: "wiki/target.md",
        line: 7,
        code: "broken-link",
        fix: expect.stringContaining("inside wiki/ or .superman/vault/raw/"),
      }),
    );
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({
        file: "wiki/target.md",
        line: 8,
        code: "broken-link",
        fix: expect.stringContaining("no basename search"),
      }),
    );
    expect(res.stderr).toContain("G12: wiki/index.md [missing-reserved-file]:");
    expect(res.stderr).toContain("G12: wiki/target.md:7 [broken-link]:");
    expect(res.wiki.cached).toBe(false);
    expect(res.baseSha).toBe(BASE_SHA);
    expect(res.headSha).toBe(HEAD_SHA);
    expect(res.evaluatedSha).toBe(HEAD_SHA);
    expect(res.branch).toBe("main");
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({
        file: "wiki/target.md",
        code: "broken-fragment",
        message: expect.stringContaining("non-Markdown file"),
      }),
    );
    expect(res.wiki.failures).toContainEqual(
      expect.objectContaining({
        file: "wiki/target.md",
        code: "broken-fragment",
        message: expect.stringContaining("missing heading fragment"),
      }),
    );
  });

  test("rejects malformed frontmatter in index, concept, and active log and forces full mode", async () => {
    const idxFiles = baseKnowledgeFiles();
    idxFiles["wiki/index.md"] = { content: "---\nokf_version: [unterminated\n---\n" };
    const idxRes = await runCheck({ branch: "main", baseFiles: baseKnowledgeFiles(), headFiles: idxFiles });
    expect(idxRes.code).toBe(1);
    expect(idxRes.wiki.actualMode).toBe("full");
    expect(idxRes.wiki.fallbackReason).toContain("malformed wiki/index.md");
    expect(idxRes.wiki.failures).toContainEqual(
      expect.objectContaining({ file: "wiki/index.md", code: "yaml-parse-error" }),
    );

    const conceptFiles = baseKnowledgeFiles();
    conceptFiles["wiki/target.md"] = { content: "---\ntype: concept\nno closing marker" };
    conceptFiles["wiki/log.md"] = { content: "---\nunterminated frontmatter\n## 2026-12-15\n\n- PR #10: init\n" };
    conceptFiles["wiki/bare.md"] = { content: "# Missing Frontmatter\n" };
    conceptFiles["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Ext](https://example.invalid)\n* [Dead](dead.md)\n* [Log](log.md)\n* [Target](target.md)\n* [Consumer](consumer.md)\n',
    };
    const conceptRes = await runCheck({ branch: "main", baseFiles: baseKnowledgeFiles(), headFiles: conceptFiles });
    expect(conceptRes.code).toBe(1);
    expect(conceptRes.wiki.actualMode).toBe("full");
    expect(conceptRes.wiki.fallbackReason).toContain("malformed YAML frontmatter in wiki/target.md");
    expect(conceptRes.wiki.failures).toContainEqual(
      expect.objectContaining({ file: "wiki/target.md", code: "yaml-parse-error" }),
    );
    expect(conceptRes.wiki.failures).toContainEqual(
      expect.objectContaining({
        file: "wiki/log.md",
        code: "malformed-reserved-file",
        fix: expect.stringContaining("start with a Markdown heading"),
      }),
    );
    expect(conceptRes.wiki.failures).toContainEqual(
      expect.objectContaining({
        file: "wiki/bare.md",
        code: "missing-frontmatter",
        message: expect.stringContaining("missing required YAML frontmatter"),
      }),
    );
    expect(conceptRes.wiki.failures).toContainEqual(
      expect.objectContaining({
        file: "wiki/index.md",
        code: "incomplete-index",
        message: expect.stringContaining("wiki/bare.md"),
        fix: 'add a resolvable link to "bare.md" in wiki/index.md',
      }),
    );
    expect(
      conceptRes.wiki.failures.some(
        (f: { code: string; message: string }) =>
          f.code === "incomplete-index" && f.message.includes('"wiki/index.md"'),
      ),
    ).toBe(false);

    const logValidFm = baseKnowledgeFiles();
    logValidFm["wiki/log.md"] = { content: "---\ntype: log\n---\n\n## 2026-12-15\n\n- PR #10: init\n" };
    const logValidFmRes = await runCheck(
      { branch: "main", baseFiles: baseKnowledgeFiles(), headFiles: logValidFm },
      { full: true },
    );
    expect(logValidFmRes.wiki.failures).toContainEqual(
      expect.objectContaining({ file: "wiki/log.md", code: "malformed-reserved-file" }),
    );
  });

  test("sorts failures deterministically and bounds reported failures at 50", async () => {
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
  test("classifies deleted, renamed, heading-removed, and changed-target closure dependents in affected mode", async () => {
    const base = baseKnowledgeFiles();
    base["wiki/deleted.md"] = { content: "---\ntype: concept\n---\n\n# Deleted\n" };
    base["wiki/aaa-old.md"] = { content: "---\ntype: concept\n---\n\n# Old\n" };
    base["wiki/preserved.md"] = { content: "---\ntype: concept\n---\n\n# Preserved\n\n## Keep\n" };
    base["wiki/consumer.md"] = {
      content: [
        "---",
        "type: concept",
        "---",
        "",
        "# Consumer",
        "",
        "[del](deleted.md)",
        "[ren](aaa-old.md)",
        "[gone-h](target.md#alpha-heading)",
        "[kept-h](preserved.md#keep)",
        "[ext](https://example.invalid)",
      ].join("\n"),
    };
    base["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [D](deleted.md)\n* [O](aaa-old.md)\n* [P](preserved.md)\n',
    };

    const head = { ...base };
    delete head["wiki/deleted.md"];
    delete head["wiki/aaa-old.md"];
    head["wiki/zzz-new.md"] = { content: "---\ntype: concept\n---\n\n# New\n" };
    head["wiki/target.md"] = { content: "---\ntype: concept\n---\n\n# Target\n\n## Beta Heading\n" };
    head["wiki/preserved.md"] = { content: "---\ntype: concept\n---\n\n# Preserved\n\n## Keep\n\nUpdated.\n" };
    head["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [N](zzz-new.md)\n* [P](preserved.md)\n',
    };
    head["wiki/log.md"] = {
      content: "# Log\n\n## 2026-12-16\n\n- PR #42: update targets\n\n## 2026-12-15\n\n- PR #10: initial pages\n",
    };

    const res = await runCheck(
      {
        branch: "ticket/closure",
        prNumber: 42,
        baseFiles: base,
        headFiles: head,
        diffRecords: [
          "D",
          "wiki/deleted.md",
          "R100",
          "wiki/aaa-old.md",
          "wiki/zzz-new.md",
          "M",
          "wiki/target.md",
          "M",
          "wiki/preserved.md",
          "M",
          "wiki/index.md",
          "M",
          "wiki/log.md",
        ],
      },
      { claimedPr: 42 },
    );

    expect(res.code).toBe(1);
    expect(res.wiki.actualMode).toBe("affected");
    expect(res.wiki.changedKnowledgeFiles).toEqual([...res.wiki.changedKnowledgeFiles].sort());
    expect(res.wiki.closureDependents).toEqual([
      {
        file: "wiki/consumer.md",
        target: "wiki/aaa-old.md",
        reason: "inbound link to renamed target wiki/aaa-old.md",
      },
      {
        file: "wiki/consumer.md",
        target: "wiki/deleted.md",
        reason: "inbound link to deleted target wiki/deleted.md",
      },
      {
        file: "wiki/consumer.md",
        target: "wiki/preserved.md#keep",
        reason: "inbound link to changed target wiki/preserved.md",
      },
      {
        file: "wiki/consumer.md",
        target: "wiki/target.md#alpha-heading",
        reason: "inbound fragment link to removed or renamed heading #alpha-heading in wiki/target.md",
      },
    ]);
  });

  test("forces full mode on unborn staged repo, shallow-clone change model, and nightly stage", async () => {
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

    const shallowModelRes = await runCheck(
      { branch: "main", baseFiles: files, headFiles: files },
      {
        affectedModel: {
          mode: "full",
          forceFull: { group: "shallow-clone", reason: "shallow history from model" },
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
    expect(shallowModelRes.wiki.actualMode).toBe("full");
    expect(shallowModelRes.wiki.fallbackReason).toBe("shallow history from model");

    const nightlyRes = await runCheck({ branch: "main", baseFiles: files, headFiles: files }, { stage: "nightly" });
    expect(nightlyRes.code).toBe(0);
    expect(nightlyRes.wiki.requestedMode).toBe("full");
    expect(nightlyRes.wiki.actualMode).toBe("full");
    expect(nightlyRes.wiki.fallbackReason).toContain("nightly stage");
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

  test("sorts freshness warnings on pass, honors base and head log archives, and defaults clock/env when omitted", async () => {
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
      { claimedPr: 42, now: undefined, env: undefined, testedMergeSha: MERGE_SHA },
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

  test("scopes affected validation to index, log, changed files, and inbound dependents while skipping untouched pages", async () => {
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

    const codeOnlyRes = await runCheck({
      branch: "main",
      baseFiles: baseKnowledgeFiles(),
      headFiles: baseKnowledgeFiles(),
      diffRecords: ["M", "src/app.ts"],
    });
    expect(codeOnlyRes.code, codeOnlyRes.stderr).toBe(0);
    expect(codeOnlyRes.wiki.validatedPages).toEqual(["wiki/index.md", "wiki/log.md"]);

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

  test("handles closure edge cases for raw fragments, newly added targets, missing base fragments, and unreadable base blobs", async () => {
    const base = baseKnowledgeFiles();
    base[".superman/vault/raw/doc.txt"] = { content: "v1" };
    base["wiki/unreadable-base.md"] = { content: "---\ntype: concept\n---\n\n# Old\n", unreadable: true };
    base["wiki/consumer.md"] = {
      content: [
        "---",
        "type: concept",
        "---",
        "",
        "[raw-f](../.superman/vault/raw/doc.txt#frag)",
        "[added-f](added.md#sec)",
        "[no-frag](target.md)",
        "[never-had](target.md#never-existed)",
        "[unreadable-f](unreadable-base.md#sec)",
      ].join("\n"),
    };
    base["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [U](unreadable-base.md)\n',
    };

    const head = { ...base };
    head[".superman/vault/raw/doc.txt"] = { content: "v2" };
    head["wiki/added.md"] = { content: "---\ntype: concept\n---\n\n# Added\n\n## Sec\n" };
    head["wiki/target.md"] = { content: "---\ntype: concept\n---\n\n# Target\n\n## Alpha Heading\n\nEdited.\n" };
    head["wiki/unreadable-base.md"] = { content: "---\ntype: concept\n---\n\n# New\n" };
    head["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [A](added.md)\n* [U](unreadable-base.md)\n',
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
    ]);
  });

  test("triggers full fallback on shallow clone and vault policy changes without setting a fallback reason on explicit full", async () => {
    const files = baseKnowledgeFiles();
    const shallowRes = await runCheck({ branch: "main", shallow: true, baseFiles: files, headFiles: files });
    expect(shallowRes.wiki.actualMode).toBe("full");
    expect(shallowRes.wiki.fallbackReason).toContain("missing merge-base");

    const policyChangedRes = await runCheck({
      branch: "main",
      baseFiles: files,
      headFiles: files,
      diffRecords: ["M", ".superman/vault/vault.json"],
    });
    expect(policyChangedRes.wiki.actualMode).toBe("full");
    expect(policyChangedRes.wiki.fallbackReason).toContain("vault policy changed");

    const explicitFullRes = await runCheck(
      { branch: "main", baseFiles: files, headFiles: files, diffRecords: ["M", ".superman/vault/vault.json"] },
      { full: true },
    );
    expect(explicitFullRes.wiki.actualMode).toBe("full");
    expect(explicitFullRes.wiki.fallbackReason).toBeNull();
  });

  test("enforces PR log addition and prevents silent deletion of base active-log and archived PR entries", async () => {
    const base = baseKnowledgeFiles();
    base["wiki/notes.txt"] = { content: "- PR #77: not markdown\n" };
    base[".superman/vault/raw/archive.md"] = { content: "- PR #78: not in wiki\n" };
    base["wiki/sub/index.md"] = { content: '---\nokf_version: "0.2"\n---\n\n- PR #79: nested index\n' };
    base["wiki/unreadable-archive.md"] = { content: "- PR #80: unreadable\n", unreadable: true };
    base["wiki/log-2025.md"] = {
      content: "---\ntype: log-archive\n---\n\n# 2025\n\n## 2025-12-01\n\n- PR #5: archived\n",
    };
    base["wiki/index.md"] = {
      content:
        '---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [T](target.md)\n* [C](consumer.md)\n* [Sub](sub/index.md)\n* [A](log-2025.md)\n* [U](unreadable-archive.md)\n',
    };

    const missingPrHead = { ...base };
    missingPrHead["wiki/unreadable-archive.md"] = { content: "---\ntype: concept\n---\n\n# Ok\n" };
    const missingPrRes = await runCheck(
      { branch: "ticket/pr-check", prNumber: 42, baseFiles: base, headFiles: missingPrHead },
      { claimedPr: 42 },
    );
    expect(missingPrRes.code).toBe(1);
    expect(missingPrRes.wiki.failures).toContainEqual(expect.objectContaining({ code: "missing-pr-log-entry" }));

    const lostActiveHead = { ...missingPrHead };
    lostActiveHead["wiki/log.md"] = { content: "# Log\n\n## 2026-12-16\n\n- PR #42: dropped PR #10\n" };
    const lostActiveRes = await runCheck(
      { branch: "ticket/pr-check", prNumber: 42, baseFiles: base, headFiles: lostActiveHead },
      { claimedPr: 42 },
    );
    expect(lostActiveRes.code).toBe(1);
    expect(lostActiveRes.wiki.failures).toContainEqual(
      expect.objectContaining({ code: "rewritten-log-entry", message: expect.stringContaining("PR #10") }),
    );

    const reusedArchiveHead = { ...missingPrHead };
    reusedArchiveHead["wiki/log.md"] = {
      content: "# Log\n\n## 2026-12-16\n\n- PR #5: reused archived PR\n\n## 2026-12-15\n\n- PR #10: initial pages\n",
    };
    const reusedArchiveRes = await runCheck(
      { branch: "ticket/pr-check", prNumber: 5, baseFiles: base, headFiles: reusedArchiveHead },
      { claimedPr: 5 },
    );
    expect(reusedArchiveRes.code).toBe(1);
    expect(reusedArchiveRes.wiki.failures).toContainEqual(
      expect.objectContaining({ code: "old-pr-log-entry", message: expect.stringContaining("PR #5") }),
    );

    for (const ignoredPr of [77, 78, 79]) {
      const okPrHead = { ...missingPrHead };
      okPrHead["wiki/log.md"] = {
        content: `# Log\n\n## 2026-12-16\n\n- PR #${ignoredPr}: fresh PR not in concept archive\n\n## 2026-12-15\n\n- PR #10: initial pages\n`,
      };
      const okPrRes = await runCheck(
        { branch: "ticket/pr-check", prNumber: ignoredPr, baseFiles: base, headFiles: okPrHead },
        { claimedPr: ignoredPr },
      );
      expect(okPrRes.code, okPrRes.stderr).toBe(0);
    }

    const shallowDropRes = await runCheck(
      { branch: "ticket/pr-check", shallow: true, prNumber: 42, baseFiles: base, headFiles: lostActiveHead },
      { claimedPr: 42 },
    );
    expect(shallowDropRes.code, shallowDropRes.stderr).toBe(0);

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

    const unreadableBaseLog = { ...baseKnowledgeFiles() };
    unreadableBaseLog["wiki/log.md"] = { content: "", unreadable: true };
    const unreadableLogRes = await runCheck(
      { branch: "ticket/pr-check", prNumber: 42, baseFiles: unreadableBaseLog, headFiles: firstLogHead },
      { claimedPr: 42 },
    );
    expect(unreadableLogRes.code, unreadableLogRes.stderr).toBe(0);
  });
});
