import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { configTemplate } from "../src/templates/config.ts";
import { vaultPolicyTemplate, wikiLogTemplate } from "../src/templates/vault.ts";
import { git, initRepo } from "./support/git.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WIKI_CLI_ENTRY = fileURLToPath(new URL("../src/wiki/cli.ts", import.meta.url));
const MAIN_ENTRY = fileURLToPath(new URL("../src/main.ts", import.meta.url));

type ProcessResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  receipt?: Record<string, unknown>;
};

type ConformanceEnv = {
  pinnedDeno: string;
  denoBin: string;
  owned: string;
  baseEnv: NodeJS.ProcessEnv;
  readRoots: string[];
  writeRoots: string[];
  templateDir: string;
  templateBaseSha: string;
};

type CiFixture = {
  dir: string;
  baseSha: string;
  env: NodeJS.ProcessEnv;
};

function resolveDenoBinaryPaths(denoBin: string, pathEnv: string | undefined): string[] {
  const candidates: string[] = [];
  if (denoBin.includes("/") || denoBin.includes("\\")) {
    candidates.push(denoBin);
  } else if (pathEnv) {
    for (const dir of pathEnv.split(delimiter)) {
      if (!dir) continue;
      const cand = join(dir, denoBin);
      if (existsSync(cand)) {
        candidates.push(cand);
        break;
      }
    }
  }
  const out = new Set<string>();
  for (const cand of candidates) {
    if (!existsSync(cand)) continue;
    out.add(cand);
    out.add(realpathSync(cand));
  }
  return [...out];
}

function probePinnedDeno(denoBin: string, pinned: string, env: NodeJS.ProcessEnv): void {
  const probe = spawnSync(denoBin, ["--version"], { encoding: "utf8", env, timeout: 15_000 });
  if (probe.error || /^deno (\S+) /u.exec(probe.stdout)?.[1] !== pinned) {
    const ended = probe.signal ? `killed by ${probe.signal}` : `exit ${probe.status}`;
    const reported = probe.error?.message ?? (probe.stdout.split("\n")[0] || ended);
    throw new Error(`tool error: ${denoBin} is not Deno ${pinned} (${reported})`);
  }
}

function writeRepoFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function buildConformanceRepo(ownedDir: string, name: string): { dir: string; baseSha: string } {
  const dir = initRepo(`superman-deno-wiki-${name}-`, { parent: ownedDir });
  const cfg = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo-approver",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates (linux)", app: "github-actions" }],
    }),
  ) as { gates: Record<string, unknown>; affected: Record<string, unknown> };
  cfg.gates.comments = { enabled: false };
  cfg.gates.wiki = { enabled: true };
  cfg.affected = { enabled: true, providers: "auto", typecheck: { mode: "verified-projects" } };
  writeRepoFile(dir, "superman.config.json", `${JSON.stringify(cfg, null, 2)}\n`);
  writeRepoFile(dir, ".superman/vault/vault.json", vaultPolicyTemplate());
  writeRepoFile(dir, ".superman/vault/raw/.gitkeep", "");
  writeRepoFile(dir, ".superman/vault/raw/source.md", "Reviewed raw source.\n");
  writeRepoFile(dir, ".superman/vault/candidates/.gitkeep", "");
  writeRepoFile(
    dir,
    ".superman/ci/tool-assets.json",
    readFileSync(join(REPO_ROOT, ".superman/ci/tool-assets.json"), "utf8"),
  );
  writeRepoFile(
    dir,
    "wiki/sub/target.md",
    [
      "---",
      "type: concept",
      "---",
      "",
      "# Café Target",
      "",
      "## Section A",
      "",
      "## Section A",
      "",
      "Body text.",
      "",
    ].join("\n"),
  );
  writeRepoFile(
    dir,
    "wiki/page.md",
    [
      "---",
      "type: custom-architecture",
      "actor: &alice human:alice",
      "stamp: &ts 2026-12-10T09:00:00+02:00",
      "generated:",
      "  by: *alice",
      "  at: *ts",
      "verified:",
      "  - by: *alice",
      "    at: 2026-12-11T10:30:00.500Z",
      "stale_after: 2020-01-01T00:00:00Z",
      "usage_window: { from: 2026-11-01T00:00:00Z, to: 2026-12-01T00:00:00Z }",
      "sources:",
      "  - ref: ../.superman/vault/raw/source.md",
      "    last_modified: 2026-12-09T00:00:00Z",
      "    usage_window:",
      "      from: 2026-10-01T00:00:00Z",
      "      to: 2026-11-01T00:00:00Z",
      "summary: |-",
      "  Multiline literal",
      "  description text",
      "tag_meta: !safe-note preserved",
      "unknown_ext: [1, true, { nested: ok }]",
      "---",
      "",
      "# Page Heading",
      "",
      "See [ref target][tref], [raw](../.superman/vault/raw/source.md), [[sub/target#section-a-1|Second]],",
      "and external [docs](https://example.invalid/offline).",
      "",
      "Inline `[ignored](missing.md)` and `[[ignored/id]]`.",
      "",
      "```md",
      "[fenced-ignored](missing.md)",
      "```",
      "",
      "[tref]: sub/target.md#caf%C3%A9-target",
      "",
    ].join("\n"),
  );
  writeRepoFile(
    dir,
    "wiki/index.md",
    [
      "---",
      'okf_version: "0.2"',
      "---",
      "",
      "# Wiki Index",
      "",
      "* [Log](log.md)",
      "* [Target](sub/target.md)",
      "* [Page](page.md)",
      "",
    ].join("\n"),
  );
  writeRepoFile(dir, "wiki/log.md", `${wikiLogTemplate()}## 2026-12-15\n\n- PR #10: baseline wiki\n`);
  writeRepoFile(dir, ".gitignore", ".superman-ci/\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "baseline conformance wiki");
  const baseSha = git(dir, "rev-parse", "HEAD");
  git(dir, "update-ref", "refs/remotes/origin/main", baseSha);
  return { dir, baseSha };
}

function runDenoCli(params: {
  denoBin: string;
  cwd: string;
  args: string[];
  readRoots: readonly string[];
  writeRoots: readonly string[];
  env: NodeJS.ProcessEnv;
  receiptPath?: string;
}): ProcessResult {
  const result = spawnSync(
    params.denoBin,
    [
      "run",
      "--no-prompt",
      "--no-config",
      "--no-lock",
      "--no-npm",
      "--no-remote",
      `--allow-read=${[...new Set(params.readRoots)].join(",")}`,
      `--allow-write=${[...new Set(params.writeRoots)].join(",")}`,
      "--allow-env",
      "--allow-run=git,gh,node,pnpm",
      MAIN_ENTRY,
      ...params.args,
    ],
    {
      cwd: params.cwd,
      encoding: "utf8",
      env: params.env,
      timeout: 30_000,
    },
  );
  if (result.error || result.signal) {
    throw new Error(`tool error: deno failed (${result.error?.message ?? result.signal})`);
  }
  const receipt =
    params.receiptPath && existsSync(params.receiptPath)
      ? (JSON.parse(readFileSync(params.receiptPath, "utf8")) as Record<string, unknown>)
      : undefined;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, receipt };
}

describe("OKF wiki validator and G12 real pinned Deno CLI conformance", () => {
  let ctx: ConformanceEnv | undefined;
  let ownedDir: string | undefined;
  let ciFixture: CiFixture | undefined;

  beforeAll(() => {
    if (!existsSync(WIKI_CLI_ENTRY)) return;
    const pinnedDeno: string = JSON.parse(
      readFileSync(new URL("../.superman/ci/tool-assets.json", import.meta.url), "utf8"),
    ).deno.version;
    const denoBin = process.env.SUPERMAN_DENO_BIN || "deno";
    const owned = realpathSync(mkdtempSync(join(tmpdir(), "superman-wiki-deno-")));
    ownedDir = owned;

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: owned,
      TMPDIR: owned,
      DENO_DIR: join(owned, "deno-dir"),
      NO_COLOR: "1",
      DENO_NO_UPDATE_CHECK: "1",
      DENO_NO_PACKAGE_JSON: "1",
    };
    probePinnedDeno(denoBin, pinnedDeno, baseEnv);

    const denoPaths = resolveDenoBinaryPaths(denoBin, baseEnv.PATH);
    const readRoots = [REPO_ROOT, realpathSync(REPO_ROOT), owned, ...denoPaths];
    const writeRoots = [owned];
    const { dir: templateDir, baseSha: templateBaseSha } = buildConformanceRepo(owned, "template");

    ctx = {
      pinnedDeno,
      denoBin,
      owned,
      baseEnv,
      readRoots,
      writeRoots,
      templateDir,
      templateBaseSha,
    };
  }, 360_000);

  afterAll(() => {
    if (ownedDir) rmSync(ownedDir, { recursive: true, force: true });
  });

  function requireCtx(): ConformanceEnv {
    expect(existsSync(WIKI_CLI_ENTRY)).toBe(true);
    expect(ctx).toBeDefined();
    return ctx as ConformanceEnv;
  }

  function cloneConformanceRepo(envCtx: ConformanceEnv, label: string): { dir: string; baseSha: string } {
    const dir = mkdtempSync(join(envCtx.owned, `superman-deno-wiki-${label}-`));
    cpSync(envCtx.templateDir, dir, { recursive: true, verbatimSymlinks: true });
    return { dir, baseSha: envCtx.templateBaseSha };
  }

  function runAdversarial(label: string, mutate: (dir: string) => void): ProcessResult {
    const envCtx = requireCtx();
    const { dir, baseSha } = cloneConformanceRepo(envCtx, label);
    mutate(dir);
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", label);
    const receiptPath = join(dir, `.superman-ci/${label}.json`);
    return runDenoCli({
      denoBin: envCtx.denoBin,
      cwd: dir,
      args: ["wiki", "check", "--base", baseSha, "--full", "--receipt", `.superman-ci/${label}.json`],
      readRoots: envCtx.readRoots,
      writeRoots: envCtx.writeRoots,
      env: envCtx.baseEnv,
      receiptPath,
    });
  }

  function requireCiFixture(): CiFixture {
    if (ciFixture) return ciFixture;
    const envCtx = requireCtx();
    const { dir, baseSha } = cloneConformanceRepo(envCtx, "ci-gate");
    git(dir, "checkout", "-qb", "ticket/wiki-ci-03");
    writeRepoFile(
      dir,
      "wiki/log.md",
      "# Wiki Update Log\n\n## 2026-12-16\n\n- PR #64: no-promotion CI gate run\n\n## 2026-12-15\n\n- PR #10: baseline wiki\n",
    );
    git(dir, "add", "wiki/log.md");
    git(dir, "commit", "-qm", "PR 64 log");
    const ciHead = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "--detach", baseSha);
    git(dir, "merge", "--no-ff", "--no-edit", "-q", ciHead);
    const ciMerge = git(dir, "rev-parse", "HEAD");
    const ciEvent = join(envCtx.owned, "ci-event.json");
    writeFileSync(
      ciEvent,
      JSON.stringify({
        pull_request: {
          number: 64,
          head: { sha: ciHead, ref: "ticket/wiki-ci-03" },
          base: { sha: baseSha, ref: "main" },
          merge_commit_sha: ciMerge,
        },
      }),
    );
    ciFixture = {
      dir,
      baseSha,
      env: {
        ...envCtx.baseEnv,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: ciEvent,
        GITHUB_SHA: ciMerge,
        HEAD_REF: "ticket/wiki-ci-03",
      },
    };
    return ciFixture;
  }

  test("passes nontrivial YAML, Markdown, wikilinks, and timestamps under pinned Deno with runtime and asset identities", () => {
    const envCtx = requireCtx();
    const { dir: validDir, baseSha: validBase } = cloneConformanceRepo(envCtx, "valid");
    git(validDir, "checkout", "-qb", "ticket/wiki-valid-01");
    writeRepoFile(
      validDir,
      "wiki/log.md",
      "# Wiki Update Log\n\n## 2026-12-16\n\n- PR #61: no-promotion conformance check\n\n## 2026-12-15\n\n- PR #10: baseline wiki\n",
    );
    git(validDir, "add", "wiki/log.md");
    git(validDir, "commit", "-qm", "add PR 61 log");
    const validEvent = join(envCtx.owned, "valid-event.json");
    writeFileSync(validEvent, JSON.stringify({ pull_request: { number: 61 } }));
    const validReceipt = join(validDir, ".superman-ci/valid.json");
    const validCheck = runDenoCli({
      denoBin: envCtx.denoBin,
      cwd: validDir,
      args: ["wiki", "check", "--base", validBase, "--pr", "61", "--receipt", ".superman-ci/valid.json"],
      readRoots: envCtx.readRoots,
      writeRoots: envCtx.writeRoots,
      env: { ...envCtx.baseEnv, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: validEvent },
      receiptPath: validReceipt,
    });
    expect(validCheck.status, validCheck.stderr).toBe(0);
    expect(validCheck.stdout).toContain("warning: freshness warning");
    const receipt = validCheck.receipt as {
      verdict: string;
      runtimeIdentity: {
        host: string;
        version: string;
        v8: string;
        typescript: string;
        executableSha256: string;
        mainModule: string;
        schemaAssets: Record<string, string>;
      };
      wiki: { prIdentity: { number: number; verified: boolean }; warnings: unknown[]; cached: boolean };
    };
    expect(receipt.verdict).toBe("pass");
    expect(receipt.runtimeIdentity.host).toBe("deno");
    expect(receipt.runtimeIdentity.version).toBe(envCtx.pinnedDeno);
    expect(receipt.runtimeIdentity.v8.length).toBeGreaterThan(0);
    expect(receipt.runtimeIdentity.typescript.length).toBeGreaterThan(0);
    expect(receipt.runtimeIdentity.executableSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(receipt.runtimeIdentity.mainModule).toContain("src/main.ts");
    expect(receipt.runtimeIdentity.schemaAssets["schema/vault.v1.json"]).toMatch(/^[0-9a-f]{64}$/u);
    expect(receipt.wiki.prIdentity).toEqual({ required: true, number: 61, source: "github-event", verified: true });
    expect(receipt.wiki.warnings).toHaveLength(1);
    expect(receipt.wiki.cached).toBe(false);
  });

  test("fails in affected mode under pinned Deno when a target heading referenced by an unchanged page is renamed", () => {
    const envCtx = requireCtx();
    const { dir: renameDir, baseSha: renameBase } = cloneConformanceRepo(envCtx, "rename");
    git(renameDir, "checkout", "-qb", "ticket/wiki-rename-02");
    writeRepoFile(renameDir, "wiki/sub/target.md", "---\ntype: concept\n---\n\n# Renamed Heading\n\n## Section A\n");
    writeRepoFile(
      renameDir,
      "wiki/log.md",
      "# Wiki Update Log\n\n## 2026-12-16\n\n- PR #62: rename heading\n\n## 2026-12-15\n\n- PR #10: baseline wiki\n",
    );
    git(renameDir, "add", "-A");
    git(renameDir, "commit", "-qm", "rename heading");
    const renameEvent = join(envCtx.owned, "rename-event.json");
    writeFileSync(renameEvent, JSON.stringify({ pull_request: { number: 62 } }));
    const renameReceipt = join(renameDir, ".superman-ci/rename.json");
    const headingRenameAffected = runDenoCli({
      denoBin: envCtx.denoBin,
      cwd: renameDir,
      args: ["wiki", "check", "--base", renameBase, "--pr", "62", "--receipt", ".superman-ci/rename.json"],
      readRoots: envCtx.readRoots,
      writeRoots: envCtx.writeRoots,
      env: { ...envCtx.baseEnv, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: renameEvent },
      receiptPath: renameReceipt,
    });
    expect(headingRenameAffected.status).toBe(1);
    expect(headingRenameAffected.stderr).toContain("wiki/page.md");
    expect(headingRenameAffected.stderr).toContain("broken-fragment");
  });

  test("blocks billion-laughs YAML alias expansion under pinned Deno", () => {
    const yamlBombCheck = runAdversarial("bomb", (dir) => {
      writeRepoFile(
        dir,
        "wiki/page.md",
        [
          "---",
          "type: concept",
          "a: &a [x, x, x, x, x, x, x, x]",
          "b: &b [*a, *a, *a, *a, *a, *a, *a, *a]",
          "c: &c [*b, *b, *b, *b, *b, *b, *b, *b]",
          "d: &d [*c, *c, *c, *c, *c, *c, *c, *c]",
          "e: [*d, *d, *d, *d, *d, *d, *d, *d]",
          "---",
          "# Bomb",
        ].join("\n"),
      );
    });
    expect(yamlBombCheck.status).toBe(1);
    expect(yamlBombCheck.stderr).toContain("budget exceeded");
  });

  test("blocks executable YAML tags under pinned Deno", () => {
    const executableTagCheck = runAdversarial("exec-tag", (dir) => {
      writeRepoFile(dir, "wiki/page.md", '---\ntype: concept\nhook: !!js/function "()=>1"\n---\n# Tag\n');
    });
    expect(executableTagCheck.status).toBe(1);
    expect(executableTagCheck.stderr).toContain("unsafe executable YAML tag");
  });

  test("blocks duplicate YAML keys under pinned Deno", () => {
    const duplicateKeyCheck = runAdversarial("dup-key", (dir) => {
      writeRepoFile(dir, "wiki/page.md", '---\ntype: concept\n"type": override\n---\n# Dup\n');
    });
    expect(duplicateKeyCheck.status).toBe(1);
    expect(duplicateKeyCheck.stderr).toContain("duplicate YAML mapping key");
  });

  test("blocks __proto__ YAML frontmatter bypass under pinned Deno", () => {
    const protoPollutionCheck = runAdversarial("proto-bypass", (dir) => {
      writeRepoFile(
        dir,
        "wiki/page.md",
        '---\n__proto__:\n  type: concept\n  okf_version: "0.2"\n  stale_after: 2026-12-16\n---\n# Proto\n',
      );
    });
    expect(protoPollutionCheck.status).toBe(1);
    expect(protoPollutionCheck.stderr).toContain("okf-shape");
  });

  test("parses astral Unicode emojis inside flow sequences under pinned Deno", () => {
    const astralUnicodeCheck = runAdversarial("astral-unicode", (dir) => {
      writeRepoFile(dir, "wiki/page.md", "---\ntype: concept\ntags: [🚀, ok]\n---\n\n# Astral\n");
    });
    expect(astralUnicodeCheck.status, astralUnicodeCheck.stderr).toBe(0);
  });

  test("blocks date-only ISO timestamps under pinned Deno", () => {
    const dateOnlyTimestampCheck = runAdversarial("date-only", (dir) => {
      writeRepoFile(dir, "wiki/page.md", "---\ntype: concept\nstale_after: 2026-12-16\n---\n# DateOnly\n");
    });
    expect(dateOnlyTimestampCheck.status).toBe(1);
    expect(dateOnlyTimestampCheck.stderr).toContain("date-only");
  });

  test("blocks basename wikilink lookup under pinned Deno", () => {
    const brokenBasenameWikiCheck = runAdversarial("basename", (dir) => {
      writeRepoFile(dir, "wiki/page.md", "---\ntype: concept\n---\n\nSee [[target]].\n");
    });
    expect(brokenBasenameWikiCheck.status).toBe(1);
    expect(brokenBasenameWikiCheck.stderr).toContain("no basename search");
  });

  test("blocks fake future merge metadata in log entries under pinned Deno", () => {
    const fakeMergeLogCheck = runAdversarial("fake-merge", (dir) => {
      writeRepoFile(
        dir,
        "wiki/log.md",
        "# Wiki Update Log\n\n## 2026-12-16\n\n- PR #63: merged_at: 2026-12-16T12:00:00Z\n\n## 2026-12-15\n\n- PR #10: baseline wiki\n",
      );
    });
    expect(fakeMergeLogCheck.status).toBe(1);
    expect(fakeMergeLogCheck.stderr).toContain("fake-merge-metadata");
  });

  test("blocks multi-line fake future merge metadata in log sub-bullets under pinned Deno", () => {
    const multiLineFakeMergeCheck = runAdversarial("multi-fake-merge", (dir) => {
      writeRepoFile(
        dir,
        "wiki/log.md",
        "# Wiki Update Log\n\n## 2026-12-16\n\n- PR #65: prepare validator\n  - merged_at: 2026-12-17T00:00:00Z\n\n## 2026-12-15\n\n- PR #10: baseline wiki\n",
      );
    });
    expect(multiLineFakeMergeCheck.status).toBe(1);
    expect(multiLineFakeMergeCheck.stderr).toContain("fake-merge-metadata");
  });

  test("passes ordinary concept page mentioning a prior PR without duplicate-log false positive under pinned Deno", () => {
    const ordinaryConceptPrMentionCheck = runAdversarial("concept-pr-mention", (dir) => {
      writeRepoFile(
        dir,
        "wiki/page.md",
        "---\ntype: concept\n---\n\n# Architecture\n\n- PR #10 originally created the baseline wiki.\n",
      );
    });
    expect(ordinaryConceptPrMentionCheck.status, ordinaryConceptPrMentionCheck.stderr).toBe(0);
  });

  test("blocks duplicate PR numbers within the same indexed log archive under pinned Deno", () => {
    const sameArchiveDuplicateCheck = runAdversarial("same-archive-dup", (dir) => {
      writeRepoFile(
        dir,
        "wiki/log-2025.md",
        "---\ntype: log-archive\n---\n\n# 2025\n\n## 2025-12-01\n\n- PR #5: first\n- PR #5: duplicate\n",
      );
      writeRepoFile(
        dir,
        "wiki/index.md",
        '---\nokf_version: "0.2"\n---\n\n* [Update Log](log.md)\n* [2025 Archive](log-2025.md)\n* [Target](sub/target.md)\n* [Page](page.md)\n',
      );
    });
    expect(sameArchiveDuplicateCheck.status).toBe(1);
    expect(sameArchiveDuplicateCheck.stderr).toContain("duplicate-pr-log-entry");
  });

  test("blocks committed symlinks inside governed roots under pinned Deno", () => {
    const symlinkCheck = runAdversarial("symlink", (dir) => {
      symlinkSync("sub/target.md", join(dir, "wiki/escape-link.md"));
    });
    expect(symlinkCheck.status).toBe(1);
    expect(symlinkCheck.stderr).toContain("[symlink]");
  });

  test("executes full armed blocking G12 inside gate ci without --affected under pinned Deno", () => {
    const envCtx = requireCtx();
    const ci = requireCiFixture();
    const ciReceipt = join(ci.dir, ".superman-ci/ci-g12.json");
    const ciArmedGate = runDenoCli({
      denoBin: envCtx.denoBin,
      cwd: ci.dir,
      args: ["gate", "ci", "--base", ci.baseSha, "--gate", "G12", "--receipt", ".superman-ci/ci-g12.json"],
      readRoots: envCtx.readRoots,
      writeRoots: envCtx.writeRoots,
      env: ci.env,
      receiptPath: ciReceipt,
    });
    expect(ciArmedGate.status, ciArmedGate.stderr).toBe(0);
    const receipt = ciArmedGate.receipt as {
      kind: string;
      runtimeIdentity: { host: string; version: string };
      results: Array<{
        gate: string;
        status: string;
        evidence?: {
          scope?: { mode: string; cache: string };
          wiki?: { actualMode: string; prIdentity: { number: number } };
        };
      }>;
    };
    expect(receipt.kind).toBe("gate.ci");
    expect(receipt.runtimeIdentity).toMatchObject({ host: "deno", version: envCtx.pinnedDeno });
    expect(receipt.results[0]).toMatchObject({ gate: "G12", status: "pass" });
    expect(receipt.results[0]?.evidence?.wiki?.actualMode).toBe("full");
    expect(receipt.results[0]?.evidence?.scope).toMatchObject({ mode: "full", cache: "never" });
    expect(receipt.results[0]?.evidence?.wiki?.prIdentity.number).toBe(64);
  });

  test("executes affected armed blocking G12 inside gate ci --affected under pinned Deno", () => {
    const envCtx = requireCtx();
    const ci = requireCiFixture();
    const ciAffectedReceipt = join(ci.dir, ".superman-ci/ci-g12-affected.json");
    const ciAffectedGate = runDenoCli({
      denoBin: envCtx.denoBin,
      cwd: ci.dir,
      args: [
        "gate",
        "ci",
        "--affected",
        "--base",
        ci.baseSha,
        "--gate",
        "G12",
        "--receipt",
        ".superman-ci/ci-g12-affected.json",
      ],
      readRoots: envCtx.readRoots,
      writeRoots: envCtx.writeRoots,
      env: ci.env,
      receiptPath: ciAffectedReceipt,
    });
    expect(ciAffectedGate.status, ciAffectedGate.stderr).toBe(0);
    const receipt = ciAffectedGate.receipt as {
      results: Array<{
        gate: string;
        status: string;
        evidence?: {
          scope?: { mode: string; cache: string };
          wiki?: { actualMode: string; prIdentity: { number: number } };
        };
      }>;
    };
    expect(receipt.results[0]).toMatchObject({ gate: "G12", status: "pass" });
    expect(receipt.results[0]?.evidence?.wiki?.actualMode).toBe("affected");
    expect(receipt.results[0]?.evidence?.scope).toMatchObject({ mode: "affected", cache: "never" });
    expect(receipt.results[0]?.evidence?.wiki?.prIdentity.number).toBe(64);
  });

  test("fails closed on NaN injected clock under pinned Deno", () => {
    const envCtx = requireCtx();
    const clockProbeScript = join(envCtx.owned, "clock-probe.ts");
    writeFileSync(
      clockProbeScript,
      [
        `import { runWikiCheckCommand } from ${JSON.stringify(new URL("../src/wiki/cli.ts", import.meta.url).href)};`,
        `import { validateOkfFrontmatter } from ${JSON.stringify(new URL("../src/wiki/okf.ts", import.meta.url).href)};`,
        `const cliRes = await runWikiCheckCommand(["--staged"], { cwd: ${JSON.stringify(envCtx.templateDir)}, now: () => Number.NaN });`,
        `const okfRes = validateOkfFrontmatter({ file: "wiki/p.md", kind: "concept", hasFrontmatter: true, value: { type: "concept", stale_after: "2026-12-01T00:00:00Z" }, nowMs: Number.NaN, nowIso: "bad" });`,
        "console.log(JSON.stringify({ cliCode: cliRes.code, cliStderr: cliRes.stderr, okfFailures: okfRes.failures }));",
      ].join("\n"),
    );
    const clockRun = spawnSync(
      envCtx.denoBin,
      [
        "run",
        "--no-prompt",
        "--no-config",
        "--no-lock",
        "--no-npm",
        "--no-remote",
        `--allow-read=${envCtx.readRoots.join(",")}`,
        "--allow-env=__STRYKER_ACTIVE_MUTANT__",
        clockProbeScript,
      ],
      { cwd: envCtx.templateDir, env: envCtx.baseEnv, encoding: "utf8", timeout: 30_000 },
    );
    const invalidClockCheck: ProcessResult = {
      status: clockRun.status,
      stdout: clockRun.stdout,
      stderr: clockRun.stderr,
      receipt: clockRun.status === 0 ? (JSON.parse(clockRun.stdout) as Record<string, unknown>) : undefined,
    };
    expect(invalidClockCheck.status, invalidClockCheck.stderr).toBe(0);
    const probe = invalidClockCheck.receipt as {
      cliCode: number;
      cliStderr: string;
      okfFailures: Array<{ code: string }>;
    };
    expect(probe.cliCode).toBe(2);
    expect(probe.cliStderr).toContain("invalid clock");
    expect(probe.okfFailures).toContainEqual(expect.objectContaining({ code: "invalid-clock" }));
  });

  test("exits 2 on invalid wiki check CLI flags under pinned Deno", () => {
    const envCtx = requireCtx();
    const usageError = runDenoCli({
      denoBin: envCtx.denoBin,
      cwd: envCtx.templateDir,
      args: ["wiki", "check", "--bogus"],
      readRoots: envCtx.readRoots,
      writeRoots: envCtx.writeRoots,
      env: envCtx.baseEnv,
    });
    expect(usageError.status).toBe(2);
    expect(usageError.stderr).toContain("usage: superman wiki check");
  });
});
