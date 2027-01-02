import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { run as rawRun } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import { runStageGate as rawRunStageGate } from "../src/gates/gateRunner.ts";
import { preCommit as rawPreCommit } from "../src/gates/preCommit.ts";
import { parseWikiCheckArgs } from "../src/wiki/cli.ts";
import type { WikiReceiptData } from "../src/wiki/types.ts";
import { cleanAffectedEnv, POISONED_AMBIENT_ENV, withAmbientProcessEnv } from "./support/affectedEnv.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";
import { git } from "./support/git.ts";
import {
  bindWikiFixture,
  cloneWikiDir,
  createGitAndGhHost,
  createWikiRepo,
  readJsonFile,
} from "./support/wikiFixture.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

const cleanupDirs: string[] = [];
const pageRepoTemplates = new Map<string, { dir: string; baseSha: string }>();
const FIXED_NOW_MS = Date.parse("2026-12-16T12:00:00.000Z");
let savedArchgateBin: string | undefined;

beforeEach(() => {
  savedArchgateBin = process.env.ARCHGATE_BIN;
  delete process.env.ARCHGATE_BIN;
});

function run(args: string[], options?: Parameters<typeof rawRun>[1]) {
  return rawRun(
    args,
    options ? { ...options, env: options.env ?? cleanAffectedEnv() } : { cwd: process.cwd(), env: cleanAffectedEnv() },
  );
}

function runStageGate(options: Parameters<typeof rawRunStageGate>[0]) {
  return rawRunStageGate({ ...options, env: options.env ?? cleanAffectedEnv() });
}

function preCommit(cwd: string, options: Parameters<typeof rawPreCommit>[1] = {}) {
  return rawPreCommit(cwd, { ...options, env: options.env ?? cleanAffectedEnv() });
}

afterEach(() => {
  if (savedArchgateBin === undefined) delete process.env.ARCHGATE_BIN;
  else process.env.ARCHGATE_BIN = savedArchgateBin;
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  for (const template of pageRepoTemplates.values()) rmSync(template.dir, { recursive: true, force: true });
  pageRepoTemplates.clear();
});

function buildPageTemplate(enableWikiGate: boolean, enableAffected: boolean): { dir: string; baseSha: string } {
  const built = createWikiRepo({ enableWikiGate, enableAffected });
  try {
    built.write(
      "wiki/target.md",
      ["---", "type: concept", "---", "", "# Target Guide", "", "## Original Heading", "", "Details here.", ""].join(
        "\n",
      ),
    );
    built.write(
      "wiki/consumer.md",
      [
        "---",
        "type: architecture-note",
        "defaults: &shared_provenance",
        "  by: human:alice",
        "  at: 2026-12-10T09:30:00Z",
        "generated: *shared_provenance",
        "verified:",
        "  - *shared_provenance",
        "custom_tag: !local-meta preserved",
        "---",
        "",
        "# Consumer Page",
        "",
        "Read the [target section][target-ref] for details.",
        "",
        "[target-ref]: target.md#original-heading",
        "",
      ].join("\n"),
    );
    built.write(
      "wiki/index.md",
      [
        "---",
        'okf_version: "0.2"',
        "---",
        "",
        "# Wiki Index",
        "",
        "* [Update Log](log.md)",
        "* [Target Guide](target.md)",
        "* [Consumer Page](consumer.md)",
        "",
      ].join("\n"),
    );
    built.write(
      "wiki/log.md",
      ["# Wiki Update Log", "", "## 2026-12-15", "", "- PR #10: initial target and consumer wiki pages", ""].join("\n"),
    );
    const baseSha = built.commit("add baseline wiki pages");
    git(built.dir, "update-ref", "refs/remotes/origin/main", baseSha);
    return { dir: built.dir, baseSha };
  } catch (error) {
    rmSync(built.dir, { recursive: true, force: true });
    throw error;
  }
}

function createRepoWithPages(options: { enableWikiGate?: boolean; enableAffected?: boolean } = {}) {
  const enableWikiGate = options.enableWikiGate ?? true;
  const enableAffected = options.enableAffected ?? false;
  const key = `${enableWikiGate}:${enableAffected}`;
  let template = pageRepoTemplates.get(key);
  if (!template) {
    template = buildPageTemplate(enableWikiGate, enableAffected);
    pageRepoTemplates.set(key, template);
  }
  const dir = mkdtempSync(join(tmpdir(), "superman-wiki-clone-"));
  cleanupDirs.push(dir);
  cloneWikiDir(template.dir, dir);
  return { fixture: bindWikiFixture(dir, template.baseSha), baseSha: template.baseSha };
}

function ghForBranch(branch: string, prNumber: number): ExecHost {
  return createGitAndGhHost(() => ({
    stdout: JSON.stringify([{ number: prNumber, head: { ref: branch }, base: { ref: "main" } }]),
  }));
}

function gitOnlyStubHost(): ExecHost {
  const real = nodeHost();
  const stub = responderHost([[() => true, { status: 0 }]]).host;
  const realPids = new Set<number>();
  return {
    Command: class {
      private readonly isGit: boolean;
      private readonly inner: InstanceType<ExecHost["Command"]>;
      constructor(program: string, options: ConstructorParameters<ExecHost["Command"]>[1]) {
        this.isGit = program === "git";
        this.inner = this.isGit ? new real.Command(program, options) : new stub.Command(program, options);
      }
      spawn() {
        const child = this.inner.spawn();
        if (this.isGit && child.pid > 0) realPids.add(child.pid);
        return child;
      }
    } as unknown as ExecHost["Command"],
    kill(pid: number, signal: string) {
      if (realPids.has(Math.abs(pid))) real.kill(pid, signal);
    },
    cwd: real.cwd,
  };
}

function readLatestPreCommitReceipt<T>(repoDir: string): T {
  const dir = join(repoDir, ".git/superman/receipts");
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  return readJsonFile<T>(join(dir, files[files.length - 1] as string));
}

describe("wiki check frontmatter, links, and impact closure", () => {
  test("passes a nontrivial YAML alias and Markdown reference-link page with a forge-verified PR log entry", async () => {
    const { fixture, baseSha } = createRepoWithPages();
    fixture.checkout("ticket/wiki-01", true);
    fixture.write(
      "wiki/log.md",
      [
        "# Wiki Update Log",
        "",
        "## 2026-12-16",
        "",
        "- PR #42: no-promotion verified alias and reference link page",
        "",
        "## 2026-12-15",
        "",
        "- PR #10: initial target and consumer wiki pages",
        "",
      ].join("\n"),
    );
    fixture.commit("add PR #42 log entry");

    const result = await run(["wiki", "check", "--base", baseSha, "--pr", "42"], {
      cwd: fixture.dir,
      host: ghForBranch("ticket/wiki-01", 42),
      now: () => FIXED_NOW_MS,
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.receipt).toBeDefined();
    const receipt = readJsonFile<{
      kind: string;
      verdict: string;
      wiki: WikiReceiptData;
    }>(result.receipt as string);
    expect(receipt.kind).toBe("wiki.check");
    expect(receipt.verdict).toBe("pass");
    expect(receipt.wiki.actualMode).toBe("affected");
    expect(receipt.wiki.cached).toBe(false);
    expect(receipt.wiki.clock).toBe("2026-12-16T12:00:00.000Z");
    expect(receipt.wiki.policy).toMatchObject({ profile: 1, okf: { version: "0.2" } });
    expect(receipt.wiki.prIdentity).toMatchObject({ number: 42, verified: true });
    expect(receipt.wiki.failures).toEqual([]);
  });

  test("fails in affected mode when an unchanged page links to a renamed target heading", async () => {
    const { fixture, baseSha } = createRepoWithPages();
    fixture.checkout("ticket/wiki-02", true);
    fixture.write(
      "wiki/target.md",
      ["---", "type: concept", "---", "", "# Target Guide", "", "## Renamed Heading", "", "Details.", ""].join("\n"),
    );
    fixture.write(
      "wiki/log.md",
      [
        "# Wiki Update Log",
        "",
        "## 2026-12-16",
        "",
        "- PR #43: rename heading in target guide",
        "",
        "## 2026-12-15",
        "",
        "- PR #10: initial target and consumer wiki pages",
        "",
      ].join("\n"),
    );
    fixture.commit("rename heading without updating unchanged consumer");

    const host = ghForBranch("ticket/wiki-02", 43);
    const affectedRes = await run(
      ["wiki", "check", "--base", baseSha, "--pr", "43", "--receipt", ".superman-ci/receipts/affected-heading.json"],
      {
        cwd: fixture.dir,
        host,
        now: () => FIXED_NOW_MS,
      },
    );
    const fullRes = await run(
      [
        "wiki",
        "check",
        "--base",
        baseSha,
        "--full",
        "--pr",
        "43",
        "--receipt",
        ".superman-ci/receipts/full-heading.json",
      ],
      {
        cwd: fixture.dir,
        host,
        now: () => FIXED_NOW_MS,
      },
    );

    expect(affectedRes.code).toBe(1);
    expect(fullRes.code).toBe(1);
    const affectedReceipt = readJsonFile<{ wiki: WikiReceiptData }>(affectedRes.receipt as string);
    const fullReceipt = readJsonFile<{ wiki: WikiReceiptData }>(fullRes.receipt as string);
    expect(affectedReceipt.wiki.actualMode).toBe("affected");
    expect(fullReceipt.wiki.actualMode).toBe("full");
    expect(affectedReceipt.wiki.closureDependents).toContainEqual(
      expect.objectContaining({ file: "wiki/consumer.md", target: "wiki/target.md#original-heading" }),
    );
    expect(affectedReceipt.wiki.failures).toEqual(fullReceipt.wiki.failures);
  });

  test("fails equivalently in affected and full mode when a linked target page is renamed", async () => {
    const { fixture, baseSha } = createRepoWithPages();
    fixture.checkout("ticket/wiki-03", true);
    fixture.remove("wiki/target.md");
    fixture.write(
      "wiki/renamed-target.md",
      ["---", "type: concept", "---", "", "# Target Guide", "", "## Original Heading", ""].join("\n"),
    );
    fixture.write(
      "wiki/index.md",
      [
        "---",
        'okf_version: "0.2"',
        "---",
        "",
        "* [Update Log](log.md)",
        "* [Renamed](renamed-target.md)",
        "* [Consumer](consumer.md)",
        "",
      ].join("\n"),
    );
    fixture.write(
      "wiki/log.md",
      [
        "# Wiki Update Log",
        "",
        "## 2026-12-16",
        "",
        "- PR #44: renamed target page",
        "",
        "## 2026-12-15",
        "",
        "- PR #10: initial target and consumer wiki pages",
        "",
      ].join("\n"),
    );
    fixture.commit("rename target page without updating consumer");

    const host = ghForBranch("ticket/wiki-03", 44);
    const affectedRes = await run(
      ["wiki", "check", "--base", baseSha, "--pr", "44", "--receipt", ".superman-ci/receipts/affected-rename.json"],
      {
        cwd: fixture.dir,
        host,
        now: () => FIXED_NOW_MS,
      },
    );
    const fullRes = await run(
      [
        "wiki",
        "check",
        "--base",
        baseSha,
        "--full",
        "--pr",
        "44",
        "--receipt",
        ".superman-ci/receipts/full-rename.json",
      ],
      {
        cwd: fixture.dir,
        host,
        now: () => FIXED_NOW_MS,
      },
    );

    expect(affectedRes.code).toBe(1);
    expect(fullRes.code).toBe(1);
    const affectedRec = readJsonFile<{ wiki: WikiReceiptData }>(affectedRes.receipt as string);
    const fullRec = readJsonFile<{ wiki: WikiReceiptData }>(fullRes.receipt as string);
    expect(affectedRec.wiki.actualMode).toBe("affected");
    expect(fullRec.wiki.actualMode).toBe("full");
    expect(affectedRec.wiki.failures).toEqual(fullRec.wiki.failures);
    expect(
      affectedRec.wiki.failures.some(
        (f: { file: string; code: string }) => f.file === "wiki/consumer.md" && f.code === "broken-link",
      ),
    ).toBe(true);
  });

  test("fails in affected mode when a code-only PR omits its current PR log entry", async () => {
    const { fixture, baseSha } = createRepoWithPages();
    fixture.checkout("ticket/code-04", true);
    fixture.write("src/code.ts", "export const ok = true;\n");
    fixture.commit("code-only change");

    const result = await run(["wiki", "check", "--base", baseSha, "--pr", "45"], {
      cwd: fixture.dir,
      host: ghForBranch("ticket/code-04", 45),
      now: () => FIXED_NOW_MS,
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("missing-pr-log-entry");
    expect(result.stderr).toContain("PR #45");
  });

  test("G12 validates the current PR log entry for a regression-test ticket PR", async () => {
    const { fixture } = createRepoWithPages();
    fixture.write(".scratch/demo/spec.md", "# Demo Spec\n");
    fixture.write(
      ".scratch/demo/issues/01-task.md",
      "# 01: Regression\n\n**Status:** ready-for-agent\n\n**Kind:** regression-test\n",
    );
    fixture.write("test/app.test.ts", "export const baseline = true;\n");
    const baseSha = fixture.commit("add regression-test ticket");
    fixture.checkout("ticket/demo-01", true);
    fixture.write("test/app.test.ts", "export const regression = true;\n");
    fixture.write(
      ".scratch/demo/issues/01-task.md",
      "# 01: Regression\n\n**Status:** resolved\n\n**Kind:** regression-test\n",
    );
    fixture.commit("change only the regression test and ticket status");

    const missing = await run(["wiki", "check", "--base", baseSha, "--pr", "46"], {
      cwd: fixture.dir,
      host: ghForBranch("ticket/demo-01", 46),
      now: () => FIXED_NOW_MS,
    });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("missing-pr-log-entry");
    expect(missing.stderr).toContain("PR #46");

    fixture.write(
      "wiki/log.md",
      [
        "# Wiki Update Log",
        "",
        "## 2026-12-15",
        "",
        "- PR #46: regression-test ticket entry",
        "",
        "## 2026-12-01",
        "",
        "- PR #10: initial target and consumer wiki pages",
        "",
      ].join("\n"),
    );
    fixture.commit("record the current PR log entry");
    const present = await run(["wiki", "check", "--base", baseSha, "--pr", "46"], {
      cwd: fixture.dir,
      host: ghForBranch("ticket/demo-01", 46),
      now: () => FIXED_NOW_MS,
    });
    expect(present.code, present.stderr).toBe(0);
  });

  test("falls back to full validation when vault policy changes", async () => {
    const { fixture, baseSha } = createRepoWithPages();
    fixture.checkout("spec/vault-budget", true);
    const policy = readJsonFile<Record<string, unknown>>(join(fixture.dir, ".superman/vault/vault.json"));
    (policy.budgets_bytes as Record<string, number>).concept_or_candidate = 20_000;
    fixture.write(".superman/vault/vault.json", `${JSON.stringify(policy, null, 2)}\n`);
    fixture.write(
      "wiki/log.md",
      [
        "# Wiki Update Log",
        "",
        "## 2026-12-16",
        "",
        "- PR #46: increase concept page byte budget",
        "",
        "## 2026-12-15",
        "",
        "- PR #10: initial target and consumer wiki pages",
        "",
      ].join("\n"),
    );
    fixture.commit("update vault policy budget");

    const result = await run(["wiki", "check", "--base", baseSha, "--pr", "46"], {
      cwd: fixture.dir,
      host: ghForBranch("spec/vault-budget", 46),
      now: () => FIXED_NOW_MS,
    });

    expect(result.code, result.stderr).toBe(0);
    const rec = readJsonFile<{ wiki: WikiReceiptData }>(result.receipt as string);
    expect(rec.wiki.requestedMode).toBe("affected");
    expect(rec.wiki.actualMode).toBe("full");
    expect(rec.wiki.fallbackReason).toContain("vault policy changed");
  });

  test("falls back to full validation when history is shallow or has unrelated base", async () => {
    const { fixture } = createRepoWithPages();
    git(fixture.dir, "checkout", "-q", "--orphan", "orphan-base");
    fixture.write("README.md", "# Unrelated\n");
    const unrelatedSha = fixture.commit("unrelated history");
    fixture.checkout("main");

    const result = await run(["wiki", "check", "--base", unrelatedSha], {
      cwd: fixture.dir,
      host: nodeHost(),
      now: () => FIXED_NOW_MS,
    });

    expect(result.code, result.stderr).toBe(0);
    const rec = readJsonFile<{ wiki: WikiReceiptData }>(result.receipt as string);
    expect(rec.wiki.actualMode).toBe("full");
    expect(rec.wiki.fallbackReason).toContain("missing merge-base");
  });
});

describe("wiki profile, budgets, paths, and staleness rules", () => {
  test("fails when root index omits a wiki concept page", async () => {
    const { fixture, baseSha } = createRepoWithPages();
    fixture.checkout("chore/wiki-unindexed", true);
    fixture.write("wiki/orphan.md", "---\ntype: concept\n---\n\n# Orphan\n");
    fixture.write(
      "wiki/log.md",
      "# Wiki Update Log\n\n## 2026-12-16\n\n- PR #47: add unindexed page\n\n## 2026-12-15\n\n- PR #10: initial\n",
    );
    fixture.commit("add unindexed concept");

    const result = await run(["wiki", "check", "--base", baseSha, "--pr", "47"], {
      cwd: fixture.dir,
      host: ghForBranch("chore/wiki-unindexed", 47),
      now: () => FIXED_NOW_MS,
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("incomplete-index");
    expect(result.stderr).toContain("wiki/orphan.md");
  });

  test("rejects basename wikilink search when target lives in a subdirectory", async () => {
    const { fixture, baseSha } = createRepoWithPages();
    fixture.checkout("chore/wiki-basename", true);
    fixture.write("wiki/sub/nested.md", "---\ntype: concept\n---\n\n# Nested\n");
    fixture.write("wiki/caller.md", "---\ntype: concept\n---\n\nSee [[nested]].\n");
    fixture.write(
      "wiki/index.md",
      [
        "---",
        'okf_version: "0.2"',
        "---",
        "",
        "* [Update Log](log.md)",
        "* [Target](target.md)",
        "* [Consumer](consumer.md)",
        "* [Nested](sub/nested.md)",
        "* [Caller](caller.md)",
        "",
      ].join("\n"),
    );
    fixture.write(
      "wiki/log.md",
      "# Wiki Update Log\n\n## 2026-12-16\n\n- PR #48: basename wikilink test\n\n## 2026-12-15\n\n- PR #10: initial\n",
    );
    fixture.commit("add basename wikilink");

    const result = await run(["wiki", "check", "--base", baseSha, "--pr", "48"], {
      cwd: fixture.dir,
      host: ghForBranch("chore/wiki-basename", 48),
      now: () => FIXED_NOW_MS,
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("broken-link");
    expect(result.stderr).toContain("no basename search");
  });

  test.each([
    {
      label: "committed symlink",
      mutate: (fixture: ReturnType<typeof createRepoWithPages>["fixture"]) => {
        fixture.symlink("target.md", "wiki/sym.md");
      },
      expectedCode: "symlink",
    },
    {
      label: "executable file mode",
      mutate: (fixture: ReturnType<typeof createRepoWithPages>["fixture"]) => {
        fixture.write("wiki/exec.md", "---\ntype: concept\n---\n\n# Exec\n");
        chmodSync(join(fixture.dir, "wiki/exec.md"), 0o755);
      },
      expectedCode: "non-regular-file",
    },
    {
      label: "invalid UTF-8 bytes",
      mutate: (fixture: ReturnType<typeof createRepoWithPages>["fixture"]) => {
        fixture.write("wiki/bad-utf8.md", Uint8Array.from([0xff, 0xfe, 0x80]));
      },
      expectedCode: "invalid-utf8",
    },
  ])("rejects $label in governed roots", async ({ mutate, expectedCode }) => {
    const { fixture, baseSha } = createRepoWithPages();
    fixture.checkout("spec/path-safety", true);
    fixture.write(
      "wiki/log.md",
      "# Wiki Update Log\n\n## 2026-12-16\n\n- PR #49: bad path\n\n## 2026-12-15\n\n- PR #10: initial\n",
    );
    mutate(fixture);
    fixture.commit("add unsafe entry");

    const result = await run(["wiki", "check", "--base", baseSha, "--pr", "49"], {
      cwd: fixture.dir,
      host: ghForBranch("spec/path-safety", 49),
      now: () => FIXED_NOW_MS,
    });

    expect(result.code).toBe(1);
    const rec = readJsonFile<{ wiki: WikiReceiptData }>(result.receipt as string);
    expect(rec.wiki.failures.map((f: { code: string }) => f.code)).toContain(expectedCode);
  });

  test("rejects case-colliding path in index in governed roots", async () => {
    const { fixture, baseSha } = createRepoWithPages();
    fixture.checkout("spec/path-collision", true);
    fixture.write(
      "wiki/log.md",
      "# Wiki Update Log\n\n## 2026-12-16\n\n- PR #49: case collision\n\n## 2026-12-15\n\n- PR #10: initial\n",
    );
    git(fixture.dir, "add", "wiki/log.md");
    const targetOid = git(fixture.dir, "hash-object", "-w", "wiki/target.md");
    git(fixture.dir, "update-index", "--add", "--cacheinfo", `100644,${targetOid},wiki/TARGET.md`);
    git(fixture.dir, "commit", "-qm", "add unsafe entry");
    const treeEntries = git(fixture.dir, "ls-tree", "-r", "--name-only", "HEAD", "wiki").split("\n");
    expect(treeEntries).toContain("wiki/target.md");
    expect(treeEntries).toContain("wiki/TARGET.md");

    const result = await run(["wiki", "check", "--base", baseSha, "--pr", "49"], {
      cwd: fixture.dir,
      host: ghForBranch("spec/path-collision", 49),
      now: () => FIXED_NOW_MS,
    });

    expect(result.code).toBe(1);
    const rec = readJsonFile<{ wiki: WikiReceiptData }>(result.receipt as string);
    expect(rec.wiki.failures.map((f: { code: string }) => f.code)).toContain("path-collision");
  });

  test.each([
    {
      label: "concept page budget",
      mutate: (fixture: ReturnType<typeof createRepoWithPages>["fixture"]) => {
        fixture.write("wiki/big.md", `---\ntype: concept\n---\n\n${"x".repeat(200)}\n`);
      },
      expectedFile: "wiki/big.md",
    },
    {
      label: "root index budget",
      mutate: (fixture: ReturnType<typeof createRepoWithPages>["fixture"]) => {
        fixture.write(
          "wiki/index.md",
          `---\nokf_version: "0.2"\n---\n\n* [Log](log.md)\n* [Target](target.md)\n* [Consumer](consumer.md)\n${" ".repeat(100)}\n`,
        );
      },
      expectedFile: "wiki/index.md",
    },
    {
      label: "active log budget",
      mutate: (fixture: ReturnType<typeof createRepoWithPages>["fixture"]) => {
        fixture.write(
          "wiki/log.md",
          `# Wiki Update Log\n\n## 2026-12-16\n\n- PR #50: ${"z".repeat(120)}\n\n## 2026-12-15\n\n- PR #10: initial\n`,
        );
      },
      expectedFile: "wiki/log.md",
    },
    {
      label: "single raw source budget",
      mutate: (fixture: ReturnType<typeof createRepoWithPages>["fixture"]) => {
        fixture.write(
          ".superman/vault/raw/a.bin",
          Uint8Array.from({ length: 60 }, () => 65),
        );
      },
      expectedFile: ".superman/vault/raw/a.bin",
    },
    {
      label: "total raw sources budget",
      mutate: (fixture: ReturnType<typeof createRepoWithPages>["fixture"]) => {
        fixture.write(
          ".superman/vault/raw/a.bin",
          Uint8Array.from({ length: 45 }, () => 65),
        );
        fixture.write(
          ".superman/vault/raw/b.bin",
          Uint8Array.from({ length: 45 }, () => 66),
        );
      },
      expectedFile: ".superman/vault/raw",
    },
  ])("fails with budget-overflow when exceeding $label", async ({ mutate, expectedFile }) => {
    const { fixture, baseSha } = createRepoWithPages();
    fixture.checkout("spec/budgets", true);
    const policy = readJsonFile<{ budgets_bytes: Record<string, number> }>(
      join(fixture.dir, ".superman/vault/vault.json"),
    );
    policy.budgets_bytes.concept_or_candidate = 100;
    policy.budgets_bytes.index = 120;
    policy.budgets_bytes.active_log = 120;
    policy.budgets_bytes.raw_source = 50;
    policy.budgets_bytes.raw_total = 80;
    fixture.write(".superman/vault/vault.json", `${JSON.stringify(policy, null, 2)}\n`);
    fixture.write(
      "wiki/log.md",
      "# Wiki Update Log\n\n## 2026-12-16\n\n- PR #50: budget check\n\n## 2026-12-15\n\n- PR #10: initial\n",
    );
    mutate(fixture);
    fixture.commit("overflow budget");

    const result = await run(["wiki", "check", "--base", baseSha, "--pr", "50"], {
      cwd: fixture.dir,
      host: ghForBranch("spec/budgets", 50),
      now: () => FIXED_NOW_MS,
    });

    expect(result.code).toBe(1);
    const rec = readJsonFile<{ wiki: WikiReceiptData }>(result.receipt as string);
    expect(rec.wiki.failures).toContainEqual(expect.objectContaining({ file: expectedFile, code: "budget-overflow" }));
  });

  test("accepts indexed log archives and skips network checks on external URLs", async () => {
    const { fixture, baseSha } = createRepoWithPages();
    fixture.checkout("chore/wiki-archive", true);
    fixture.write(
      "wiki/external.md",
      "---\ntype: concept\n---\n\n# External\n\nExternal [ref](https://unreachable.example.invalid/spec) stays offline.\n",
    );
    fixture.write(
      "wiki/log-2026.md",
      ["---", "type: log-archive", "---", "", "# 2026 Archive", "", "## 2026-12-15", "", "- PR #10: initial", ""].join(
        "\n",
      ),
    );
    fixture.write(
      "wiki/index.md",
      [
        "---",
        'okf_version: "0.2"',
        "---",
        "",
        "* [Update Log](log.md)",
        "* [2026 Log Archive](log-2026.md)",
        "* [Target](target.md)",
        "* [Consumer](consumer.md)",
        "* [External](external.md)",
        "",
      ].join("\n"),
    );
    fixture.write(
      "wiki/log.md",
      "# Wiki Update Log\n\n## 2026-12-16\n\n- PR #51: archived PR #10 into wiki/log-2026.md\n",
    );
    fixture.commit("archive log and add offline external URL");

    const result = await run(["wiki", "check", "--base", baseSha, "--pr", "51"], {
      cwd: fixture.dir,
      host: ghForBranch("chore/wiki-archive", 51),
      now: () => FIXED_NOW_MS,
    });

    expect(result.code, result.stderr).toBe(0);
    const rec = readJsonFile<{ wiki: WikiReceiptData }>(result.receipt as string);
    expect(rec.wiki.warnings).toEqual([]);
  });

  test("warns on expired stale_after against injected clock without modifying the page", async () => {
    const { fixture, baseSha } = createRepoWithPages();
    fixture.checkout("chore/wiki-stale", true);
    const staleContent = "---\ntype: concept\nstale_after: 2026-12-01T00:00:00Z\n---\n\n# Stale\n";
    fixture.write("wiki/stale.md", staleContent);
    fixture.write(
      "wiki/index.md",
      '---\nokf_version: "0.2"\n---\n\n* [Update Log](log.md)\n* [Target](target.md)\n* [Consumer](consumer.md)\n* [Stale](stale.md)\n',
    );
    fixture.write(
      "wiki/log.md",
      "# Wiki Update Log\n\n## 2026-12-16\n\n- PR #52: add stale page\n\n## 2026-12-15\n\n- PR #10: initial\n",
    );
    fixture.commit("add stale page");

    const result = await run(["wiki", "check", "--base", baseSha, "--pr", "52"], {
      cwd: fixture.dir,
      host: ghForBranch("chore/wiki-stale", 52),
      now: () => FIXED_NOW_MS,
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("warning: freshness warning");
    expect(readFileSync(join(fixture.dir, "wiki/stale.md"), "utf8")).toBe(staleContent);
    const rec = readJsonFile<{ wiki: WikiReceiptData }>(result.receipt as string);
    expect(rec.wiki.warnings).toHaveLength(1);
    expect(rec.wiki.warnings[0]).toMatchObject({ file: "wiki/stale.md", staleAfter: "2026-12-01T00:00:00Z" });
  });
});

describe("wiki check CLI exit codes and gate stage integration", () => {
  test.each([
    { label: "unknown flag", args: ["--bogus"] },
    { label: "staged with base", args: ["--staged", "--base", "main"] },
    { label: "duplicate staged", args: ["--staged", "--staged"] },
    { label: "duplicate full", args: ["--full", "--full"] },
    { label: "non-numeric pr", args: ["--pr", "abc"] },
    { label: "zero pr", args: ["--pr", "0"] },
    { label: "missing base value", args: ["--base"] },
    { label: "flag-like receipt value", args: ["--receipt", "--full"] },
    { label: "positional argument", args: ["extra"] },
  ])("exits 2 on invalid CLI arguments $label", async ({ args }) => {
    expect(parseWikiCheckArgs(args)).toBeUndefined();
    const res = await run(["wiki", "check", ...args]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("usage: superman wiki check");
  });

  test("rejects unsafe receipt path outside .superman-ci and git receipts with exit 2", async () => {
    const { fixture, baseSha } = createRepoWithPages();
    const res = await run(["wiki", "check", "--base", baseSha, "--receipt", "wiki/escape.json"], {
      cwd: fixture.dir,
      host: nodeHost(),
      now: () => FIXED_NOW_MS,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("receipt path must reside inside");
  });

  test("staged pre-commit passes valid knowledge without requiring a PR number when G12 is enabled", async () => {
    const { fixture } = createRepoWithPages({ enableWikiGate: true });
    fixture.checkout("chore/wiki-staged", true);
    fixture.write("wiki/good.md", "---\ntype: concept\n---\n\n# Good\n\nSee [[target]].\n");
    fixture.write(
      "wiki/index.md",
      [
        "---",
        'okf_version: "0.2"',
        "---",
        "",
        "* [Update Log](log.md)",
        "* [Target](target.md)",
        "* [Consumer](consumer.md)",
        "* [Good](good.md)",
        "",
      ].join("\n"),
    );
    git(fixture.dir, "add", "wiki/good.md", "wiki/index.md");

    let tick = FIXED_NOW_MS;
    const passRes = await preCommit(fixture.dir, {
      host: gitOnlyStubHost(),
      now: () => {
        const current = tick;
        tick += 10;
        return new Date(current);
      },
    });
    expect(passRes.code, passRes.stderr).toBe(0);
    const passRec = readLatestPreCommitReceipt<{
      results: Array<{ gate: string; durationMs?: number; evidence?: { wiki?: WikiReceiptData } }>;
    }>(fixture.dir);
    const g12Pass = passRec.results.find((r) => r.gate === "G12");
    expect(g12Pass?.durationMs).toBeGreaterThan(0);
    expect(g12Pass?.durationMs).toBeLessThan(1000);
    expect(g12Pass?.evidence?.wiki?.requestedMode).toBe("affected");
  });

  test("staged pre-commit forwards change model force-full trigger into enabled G12", async () => {
    const { fixture } = createRepoWithPages({ enableWikiGate: true, enableAffected: true });
    fixture.write("package.json", '{"name":"fixture","private":true}\n');
    fixture.write("tsconfig.json", '{"compilerOptions":{"noEmit":true},"include":["src/**/*.ts"]}\n');
    fixture.write("src/index.ts", "export const ok = true;\n");
    fixture.write(".scratch/demo/spec.md", "# Demo Spec\n");
    fixture.write(".scratch/demo/issues/01-demo.md", "# Ticket 1\n\n**Kind:** behavior\n**Status:** ready-for-agent\n");
    const updatedBase = fixture.commit("add project layout");
    git(fixture.dir, "update-ref", "refs/remotes/origin/main", updatedBase);

    fixture.checkout("ticket/demo-01", true);
    fixture.write(".scratch/demo/issues/01-demo.md", "# Ticket 1\n\n**Kind:** behavior\n**Status:** resolved\n");
    fixture.write("misc/unclaimed.bin", "payload\n");
    git(fixture.dir, "add", ".scratch/demo/issues/01-demo.md", "misc/unclaimed.bin");

    const res = await preCommit(fixture.dir, {
      host: gitOnlyStubHost(),
      now: () => new Date(FIXED_NOW_MS),
    });
    expect(res.code, res.stderr).toBe(0);
    const rec = readLatestPreCommitReceipt<{
      results: Array<{ gate: string; evidence?: { wiki?: WikiReceiptData } }>;
    }>(fixture.dir);
    const g12 = rec.results.find((r) => r.gate === "G12");
    expect(g12?.evidence?.wiki?.actualMode).toBe("full");
    expect(g12?.evidence?.wiki?.fallbackReason).toContain("misc/unclaimed.bin");
  });

  test("staged pre-commit blocks broken wikilink with G12 diagnostic when enabled", async () => {
    const { fixture } = createRepoWithPages({ enableWikiGate: true });
    fixture.checkout("chore/wiki-staged-fail", true);
    fixture.write("wiki/good.md", "---\ntype: concept\n---\n\nSee [[missing-target]].\n");
    git(fixture.dir, "add", "wiki/good.md");
    const failRes = await preCommit(fixture.dir, {
      host: gitOnlyStubHost(),
      now: () => new Date(FIXED_NOW_MS),
    });
    expect(failRes.code).toBe(1);
    expect(failRes.stderr.startsWith("G12: ")).toBe(true);
    expect(failRes.stderr).toContain("broken-link");
  });

  test("staged pre-commit returns exit 2 when wiki check encounters a git tool error", async () => {
    const { fixture } = createRepoWithPages({ enableWikiGate: true });
    fixture.checkout("chore/wiki-tool-err", true);
    fixture.write("wiki/good.md", "---\ntype: concept\n---\n\n# Good\n");
    git(fixture.dir, "add", "wiki/good.md");

    const baseHost = gitOnlyStubHost();
    const failStub = responderHost([[() => true, { status: 1, stderr: "index unreadable" }]]).host;
    let lsFilesCalls = 0;
    const failingHost: ExecHost = {
      Command: class {
        private readonly inner: InstanceType<ExecHost["Command"]>;
        constructor(program: string, options: ConstructorParameters<ExecHost["Command"]>[1]) {
          const isLsFiles = program === "git" && options.args[0] === "ls-files";
          if (isLsFiles) lsFilesCalls += 1;
          this.inner =
            isLsFiles && lsFilesCalls === 2
              ? new failStub.Command(program, options)
              : new baseHost.Command(program, options);
        }
        spawn() {
          return this.inner.spawn();
        }
      } as unknown as ExecHost["Command"],
      kill: baseHost.kill,
      cwd: baseHost.cwd,
    };

    const res = await preCommit(fixture.dir, { host: failingHost, now: () => new Date(FIXED_NOW_MS) });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("cannot list staged index entries");
  });

  test("pre-commit refusal skips enabled G12 with refusal reason", async () => {
    const enabled = createRepoWithPages({ enableWikiGate: true });
    enabled.fixture.checkout("ticket/wiki-refuse-on", true);
    enabled.fixture.write(
      "superman.config.json",
      `${readFileSync(join(enabled.fixture.dir, "superman.config.json"), "utf8")} `,
    );
    git(enabled.fixture.dir, "add", "superman.config.json");
    const enabledRes = await preCommit(enabled.fixture.dir, {
      host: gitOnlyStubHost(),
      now: () => new Date(FIXED_NOW_MS),
    });
    expect(enabledRes.code).toBe(1);
    const enabledRec = readLatestPreCommitReceipt<{
      results: Array<{ gate: string; status: string; reason?: string }>;
    }>(enabled.fixture.dir);
    const g12On = enabledRec.results.find((r) => r.gate === "G12");
    expect(g12On).toMatchObject({ gate: "G12", status: "n/a" });
    expect(g12On?.reason).not.toBe("not installed");
  });

  test("pre-commit refusal records not installed for disabled G12", async () => {
    const disabled = createRepoWithPages({ enableWikiGate: false });
    disabled.fixture.checkout("ticket/wiki-refuse-off", true);
    disabled.fixture.write(
      "superman.config.json",
      `${readFileSync(join(disabled.fixture.dir, "superman.config.json"), "utf8")} `,
    );
    git(disabled.fixture.dir, "add", "superman.config.json");
    const disabledRes = await preCommit(disabled.fixture.dir, {
      host: gitOnlyStubHost(),
      now: () => new Date(FIXED_NOW_MS),
    });
    expect(disabledRes.code).toBe(1);
    const disabledRec = readLatestPreCommitReceipt<{
      results: Array<{ gate: string; status: string; reason?: string }>;
    }>(disabled.fixture.dir);
    expect(disabledRec.results.find((r) => r.gate === "G12")).toMatchObject({
      gate: "G12",
      status: "n/a",
      reason: "not installed",
    });
  });

  test("runs uncached full G12 inside gate nightly without requiring a PR number", async () => {
    const { fixture, baseSha } = createRepoWithPages({ enableWikiGate: true, enableAffected: true });
    fixture.write(
      ".superman/ci/tool-assets.json",
      readFileSync(new URL("../.superman/ci/tool-assets.json", import.meta.url), "utf8"),
    );
    const updatedBase = fixture.commit("add accepted tool-assets");
    git(fixture.dir, "update-ref", "refs/remotes/origin/main", updatedBase);

    const nightlyRes = await runStageGate({
      cwd: fixture.dir,
      stage: "nightly",
      base: baseSha,
      gate: "G12",
      host: nodeHost(),
      now: () => new Date(FIXED_NOW_MS),
    });
    expect(nightlyRes.code, nightlyRes.stderr).toBe(0);
    const nightlyRec = readJsonFile<{
      results: Array<{ gate: string; status: string; evidence?: { scope?: unknown; wiki?: WikiReceiptData } }>;
    }>(nightlyRes.receipt as string);
    expect(nightlyRec.results[0]).toMatchObject({ gate: "G12", status: "pass" });
    expect(nightlyRec.results[0]?.evidence?.wiki?.actualMode).toBe("full");
    expect(nightlyRec.results[0]?.evidence?.wiki?.cached).toBe(false);
    expect(nightlyRec.results[0]?.evidence?.wiki?.prIdentity.required).toBe(false);
  });

  test("runs fresh affected blocking G12 inside gate ci without consulting gate cache", async () => {
    const { fixture } = createRepoWithPages({ enableWikiGate: true, enableAffected: true });
    fixture.write("package.json", '{"name":"fixture","private":true}\n');
    fixture.write("tsconfig.json", '{"compilerOptions":{"noEmit":true},"include":["src/**/*.ts"]}\n');
    fixture.write("src/index.ts", "export const ok = true;\n");
    fixture.write(
      ".superman/ci/tool-assets.json",
      readFileSync(new URL("../.superman/ci/tool-assets.json", import.meta.url), "utf8"),
    );
    const updatedBase = fixture.commit("add accepted tool-assets");
    git(fixture.dir, "update-ref", "refs/remotes/origin/main", updatedBase);

    fixture.checkout("ticket/wiki-ci-1", true);
    fixture.write(
      "wiki/log.md",
      "# Wiki Update Log\n\n## 2026-12-16\n\n- PR #88: no-promotion CI verification\n\n## 2026-12-15\n\n- PR #10: initial\n",
    );
    const headSha = fixture.commit("log PR 88");
    git(fixture.dir, "checkout", "-q", "--detach", updatedBase);
    git(fixture.dir, "merge", "--no-ff", "--no-edit", "-q", headSha);
    const mergeSha = git(fixture.dir, "rev-parse", "HEAD");
    const eventPath = fixture.eventFile({
      pull_request: {
        number: 88,
        head: { sha: headSha, ref: "ticket/wiki-ci-1" },
        base: { sha: updatedBase, ref: "main" },
        merge_commit_sha: mergeSha,
      },
    });

    const ciEnv = cleanAffectedEnv({
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: mergeSha,
      HEAD_REF: "ticket/wiki-ci-1",
    });

    let cacheLookups = 0;
    const ciRes = await runStageGate({
      cwd: fixture.dir,
      stage: "ci",
      base: updatedBase,
      gate: "G12",
      affected: true,
      host: nodeHost(),
      cachedPasses: {
        lookup() {
          cacheLookups += 1;
          return { key: "sha256-stale", tier: "local" };
        },
      },
      env: ciEnv,
      now: () => new Date(FIXED_NOW_MS),
    });

    expect(ciRes.code, ciRes.stderr).toBe(0);
    expect(cacheLookups).toBe(0);
    const ciRec = readJsonFile<{
      results: Array<{ gate: string; status: string; cached?: unknown; evidence?: { wiki?: WikiReceiptData } }>;
    }>(ciRes.receipt as string);
    expect(ciRec.results[0]).toMatchObject({ gate: "G12", status: "pass" });
    expect(ciRec.results[0]?.cached).toBeUndefined();
    expect(ciRec.results[0]?.evidence?.wiki?.requestedMode).toBe("affected");
    expect(ciRec.results[0]?.evidence?.wiki?.actualMode).toBe("affected");
    expect(ciRec.results[0]?.evidence?.wiki?.prIdentity).toEqual({
      required: true,
      number: 88,
      source: "github-event",
      verified: true,
    });
  });

  test("runs full G12 mode inside gate ci when --affected is not requested", async () => {
    const { fixture } = createRepoWithPages({ enableWikiGate: true, enableAffected: true });
    fixture.write("package.json", '{"name":"fixture","private":true}\n');
    fixture.write("tsconfig.json", '{"compilerOptions":{"noEmit":true},"include":["src/**/*.ts"]}\n');
    fixture.write("src/index.ts", "export const ok = true;\n");
    fixture.write(
      ".superman/ci/tool-assets.json",
      readFileSync(new URL("../.superman/ci/tool-assets.json", import.meta.url), "utf8"),
    );
    const updatedBase = fixture.commit("add accepted tool-assets");
    git(fixture.dir, "update-ref", "refs/remotes/origin/main", updatedBase);

    fixture.checkout("ticket/wiki-ci-full", true);
    fixture.write(
      "wiki/log.md",
      "# Wiki Update Log\n\n## 2026-12-16\n\n- PR #89: full CI run\n\n## 2026-12-15\n\n- PR #10: initial\n",
    );
    const headSha = fixture.commit("log PR 89");
    git(fixture.dir, "checkout", "-q", "--detach", updatedBase);
    git(fixture.dir, "merge", "--no-ff", "--no-edit", "-q", headSha);
    const mergeSha = git(fixture.dir, "rev-parse", "HEAD");
    const eventPath = fixture.eventFile({
      pull_request: {
        number: 89,
        head: { sha: headSha, ref: "ticket/wiki-ci-full" },
        base: { sha: updatedBase, ref: "main" },
        merge_commit_sha: mergeSha,
      },
    });
    const ciRes = await runStageGate({
      cwd: fixture.dir,
      stage: "ci",
      base: updatedBase,
      gate: "G12",
      affected: false,
      host: nodeHost(),
      env: cleanAffectedEnv({
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_SHA: mergeSha,
        HEAD_REF: "ticket/wiki-ci-full",
      }),
      now: () => new Date(FIXED_NOW_MS),
    });

    expect(ciRes.code, ciRes.stderr).toBe(0);
    const ciRec = readJsonFile<{
      results: Array<{
        gate: string;
        status: string;
        evidence?: { scope?: { mode: string; cache: string }; wiki?: WikiReceiptData };
      }>;
    }>(ciRes.receipt as string);
    expect(ciRec.results[0]?.evidence?.wiki?.requestedMode).toBe("full");
    expect(ciRec.results[0]?.evidence?.wiki?.actualMode).toBe("full");
    expect(ciRec.results[0]?.evidence?.wiki?.fallbackReason).toBeNull();
    expect(ciRec.results[0]?.evidence?.scope).toMatchObject({ mode: "full", cache: "never" });
  });

  test("records full scope on G12 evidence when internal fallback overrides affected mode", async () => {
    const { fixture } = createRepoWithPages({ enableWikiGate: true, enableAffected: true });
    fixture.write("package.json", '{"name":"fixture","private":true}\n');
    fixture.write("tsconfig.json", '{"compilerOptions":{"noEmit":true},"include":["src/**/*.ts"]}\n');
    fixture.write("src/index.ts", "export const ok = true;\n");
    fixture.write(
      ".superman/ci/tool-assets.json",
      readFileSync(new URL("../.superman/ci/tool-assets.json", import.meta.url), "utf8"),
    );
    const updatedBase = fixture.commit("add accepted tool-assets");
    git(fixture.dir, "update-ref", "refs/remotes/origin/main", updatedBase);

    fixture.checkout("ticket/wiki-ci-fb", true);
    fixture.write("wiki/target.md", "---\ntype: [broken\n---\n");
    fixture.write(
      "wiki/log.md",
      "# Wiki Update Log\n\n## 2026-12-16\n\n- PR #90: malformed target\n\n## 2026-12-15\n\n- PR #10: initial\n",
    );
    const headSha = fixture.commit("malformed yaml");
    git(fixture.dir, "checkout", "-q", "--detach", updatedBase);
    git(fixture.dir, "merge", "--no-ff", "--no-edit", "-q", headSha);
    const mergeSha = git(fixture.dir, "rev-parse", "HEAD");
    const eventPath = fixture.eventFile({
      pull_request: {
        number: 90,
        head: { sha: headSha, ref: "ticket/wiki-ci-fb" },
        base: { sha: updatedBase, ref: "main" },
        merge_commit_sha: mergeSha,
      },
    });
    const ciRes = await runStageGate({
      cwd: fixture.dir,
      stage: "ci",
      base: updatedBase,
      gate: "G12",
      affected: true,
      host: nodeHost(),
      env: cleanAffectedEnv({
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_SHA: mergeSha,
        HEAD_REF: "ticket/wiki-ci-fb",
      }),
      now: () => new Date(FIXED_NOW_MS),
    });

    expect(ciRes.code).toBe(1);
    const ciRec = readJsonFile<{
      results: Array<{
        gate: string;
        evidence?: { scope?: { mode: string; cache: string; reason: string }; wiki?: WikiReceiptData };
      }>;
    }>(ciRes.receipt as string);
    expect(ciRec.results[0]?.evidence?.wiki?.actualMode).toBe("full");
    expect(ciRec.results[0]?.evidence?.scope).toMatchObject({
      mode: "full",
      cache: "never",
      reason: expect.stringContaining("malformed YAML frontmatter in wiki/target.md"),
    });
  });

  test("requests full G12 mode in gate pre-pr when affected mode is disabled", async () => {
    const fullFixture = createRepoWithPages({ enableWikiGate: true, enableAffected: false });
    fullFixture.fixture.write(
      ".superman/ci/tool-assets.json",
      readFileSync(new URL("../.superman/ci/tool-assets.json", import.meta.url), "utf8"),
    );
    const fullBase = fullFixture.fixture.commit("add tool-assets");
    git(fullFixture.fixture.dir, "update-ref", "refs/remotes/origin/main", fullBase);
    const prePrFullRes = await runStageGate({
      cwd: fullFixture.fixture.dir,
      stage: "pre-pr",
      base: fullBase,
      gate: "G12",
      host: nodeHost(),
      now: () => new Date(FIXED_NOW_MS),
    });
    expect(prePrFullRes.code, prePrFullRes.stderr).toBe(0);
    const prePrFullRec = readJsonFile<{
      results: Array<{ gate: string; status: string; evidence?: { scope?: unknown; wiki?: WikiReceiptData } }>;
    }>(prePrFullRes.receipt as string);
    expect(prePrFullRec.results[0]?.evidence?.scope).toBeUndefined();
    expect(prePrFullRec.results[0]?.evidence?.wiki?.requestedMode).toBe("full");
  });

  test("isolates wiki check and nightly stage gate from poisoned ambient CI and git env vars", async () => {
    await withAmbientProcessEnv(POISONED_AMBIENT_ENV, async () => {
      const { fixture, baseSha } = createRepoWithPages({ enableWikiGate: true, enableAffected: true });
      fixture.write(
        ".superman/ci/tool-assets.json",
        readFileSync(new URL("../.superman/ci/tool-assets.json", import.meta.url), "utf8"),
      );
      const updatedBase = fixture.commit("add accepted tool-assets");
      git(fixture.dir, "update-ref", "refs/remotes/origin/main", updatedBase);

      const checkRes = await run(["wiki", "check", "--base", baseSha], {
        cwd: fixture.dir,
        host: nodeHost(),
        now: () => FIXED_NOW_MS,
      });
      expect(checkRes.code, checkRes.stderr).toBe(0);

      const nightlyRes = await runStageGate({
        cwd: fixture.dir,
        stage: "nightly",
        base: baseSha,
        gate: "G12",
        host: nodeHost(),
        now: () => new Date(FIXED_NOW_MS),
      });
      expect(nightlyRes.code, nightlyRes.stderr).toBe(0);
    });
  });
});
