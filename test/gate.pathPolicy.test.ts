import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  classifyBranch,
  evaluatePathPolicy,
  type PathPolicyFinding,
  type PathPolicyOptions,
  type TicketKind,
} from "../src/gates/pathPolicy.ts";
import { nodeHost, type Reply, responderHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

type FileSpec = { text: string; mode?: string };
type FileInput = string | FileSpec;

const COMMENT_BASELINE = ".superman/comment-baselines.json";
const REFERENCE_DIRECTIVE = {
  language: "typescript",
  pattern: "^///\\s*<reference",
  position: "top",
  allowTrailingText: false,
  reason: "Archgate rule file type reference",
};

function commentBaseline(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ version: 1, exclude: [], directives: [], counts: {}, ...overrides });
}

const DEFAULT_BASE_FILES: Record<string, string> = {
  ".scratch/demo/spec.md": "# Demo Spec\n",
  ".scratch/demo/issues/01-task.md": "# 01: Task\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
  ".superman/vault/vault.json": "{}\n",
  ".superman/vault/raw/source.md": "Reviewed source\n",
  "wiki/index.md": "# Index\n",
  "wiki/log.md": "# Log\n",
  "package.json": JSON.stringify({ name: "fixture", devDependencies: { vitest: "5.0.5", lefthook: "2.2.2" } }),
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "biome.json": "{}\n",
  "src/app.ts": "export const app = 1;\n",
};

function toFileSpec(value: FileInput): FileSpec {
  return typeof value === "string" ? { text: value } : value;
}

function buildNameStatusZ(baseTree: Record<string, FileSpec>, candTree: Record<string, FileSpec>): string {
  const removed = Object.keys(baseTree)
    .filter((file) => candTree[file] === undefined)
    .sort();
  const added = Object.keys(candTree)
    .filter((file) => baseTree[file] === undefined)
    .sort();
  const renamed = new Set<string>();
  const records: string[] = [];
  for (const from of removed) {
    const to = added.find((candidate) => !renamed.has(candidate) && candTree[candidate].text === baseTree[from].text);
    if (to === undefined) continue;
    renamed.add(from);
    renamed.add(to);
    records.push(`R100\0${from}\0${to}`);
  }
  for (const file of [...new Set([...Object.keys(baseTree), ...Object.keys(candTree)])].sort()) {
    if (renamed.has(file)) continue;
    const before = baseTree[file];
    const after = candTree[file];
    if (before === undefined) records.push(`A\0${file}`);
    else if (after === undefined) records.push(`D\0${file}`);
    else if (before.text !== after.text || (before.mode ?? "100644") !== (after.mode ?? "100644")) {
      records.push(`M\0${file}`);
    }
  }
  return records.length ? `${records.join("\0")}\0` : "";
}

function buildUnifiedZeroDiff(before: string | undefined, after: string | undefined): string {
  const oldLines = before === undefined ? [] : before.replace(/\n$/u, "").split("\n");
  const newLines = after === undefined ? [] : after.replace(/\n$/u, "").split("\n");
  const max = Math.max(oldLines.length, newLines.length);
  const hunks: string[] = [];
  for (let i = 0; i < max; i += 1) {
    if (oldLines[i] === newLines[i]) continue;
    const removed = oldLines[i] !== undefined ? `-${oldLines[i]}\n` : "";
    const added = newLines[i] !== undefined ? `+${newLines[i]}\n` : "";
    hunks.push(`@@ -${i + 1},1 +${i + 1},1 @@\n${removed}${added}`);
  }
  return hunks.join("");
}

function createVirtualPolicyRepo(baseOverrides: Record<string, FileInput> = {}) {
  const baseTree: Record<string, FileSpec> = {};
  for (const [file, text] of Object.entries(DEFAULT_BASE_FILES)) baseTree[file] = { text };
  for (const [file, spec] of Object.entries(baseOverrides)) baseTree[file] = toFileSpec(spec);

  function evaluate(
    branch: string,
    candidateChanges: Record<string, FileInput | undefined> = {},
    extra: Partial<Omit<PathPolicyOptions, "cwd" | "baseSha" | "candidateSha" | "branch">> = {},
    overrides: {
      baseTreeReply?: Reply;
      candTreeReply?: Reply;
      diffNameReply?: Reply;
      diffRenameReply?: Reply;
      diffFileReply?: Reply;
    } = {},
  ) {
    const candTree: Record<string, FileSpec> = { ...baseTree };
    for (const [file, value] of Object.entries(candidateChanges)) {
      if (value === undefined) delete candTree[file];
      else candTree[file] = toFileSpec(value);
    }

    const oids = new Map<string, string>();
    let seq = 1;
    const oidOf = (text: string) => {
      const existing = oids.get(text);
      if (existing) return existing;
      const next = String(seq++).padStart(40, "0");
      oids.set(text, next);
      return next;
    };

    const trees: Record<string, Record<string, FileSpec>> = { base: baseTree, cand: candTree };
    const allFiles = new Set([...Object.keys(baseTree), ...Object.keys(candTree)]);
    const changed: string[] = [];
    for (const file of allFiles) {
      const b = baseTree[file];
      const c = candTree[file];
      if (b?.text !== c?.text || (b?.mode ?? "100644") !== (c?.mode ?? "100644") || Boolean(b) !== Boolean(c)) {
        changed.push(file);
      }
    }

    const { host } = responderHost([
      [
        ({ args }) => args[0] === "ls-tree" && args[1] === "-r" && args[2] === "-z",
        ({ args }) => {
          const rev = args[3];
          if (rev === "base" && overrides.baseTreeReply) return overrides.baseTreeReply;
          if (rev === "cand" && overrides.candTreeReply) return overrides.candTreeReply;
          const tree = trees[rev];
          if (!tree) return { status: 128 };
          const records = Object.entries(tree).map(
            ([file, spec]) => `${spec.mode ?? "100644"} blob ${oidOf(spec.text)}\t${file}`,
          );
          return { stdout: records.length ? `${records.join("\0")}\0` : "" };
        },
      ],
      [
        ({ args }) => args[0] === "ls-tree" && args[1] === "-z" && args[3] === "--",
        ({ args }) => {
          const rev = args[2];
          const file = args[4];
          const spec = trees[rev]?.[file];
          return spec ? { stdout: `${spec.mode ?? "100644"} blob ${oidOf(spec.text)}\t${file}\0` } : { stdout: "" };
        },
      ],
      [
        ({ args }) => args[0] === "show" && args[1] !== undefined,
        ({ args }) => {
          const colon = args[1].indexOf(":");
          const rev = args[1].slice(0, colon);
          const file = args[1].slice(colon + 1);
          const spec = trees[rev]?.[file];
          return spec ? { stdout: spec.text } : { status: 128 };
        },
      ],
      [
        ({ args }) => args[0] === "diff" && args[1] === "--name-only",
        () => overrides.diffNameReply ?? { stdout: changed.length ? `${changed.join("\0")}\0` : "" },
      ],
      [
        ({ args }) => args[0] === "diff" && args[1] === "--name-status",
        () => overrides.diffRenameReply ?? { stdout: buildNameStatusZ(baseTree, candTree) },
      ],
      [
        ({ args }) => args[0] === "diff" && args[1] === "-U0",
        ({ args }) => {
          if (overrides.diffFileReply) return overrides.diffFileReply;
          const file = args[5];
          return { stdout: buildUnifiedZeroDiff(baseTree[file]?.text, candTree[file]?.text) };
        },
      ],
    ]);

    return evaluatePathPolicy({
      cwd: "/virtual-repo",
      baseSha: "base",
      candidateSha: "cand",
      branch,
      target: host,
      ...extra,
    });
  }

  return { evaluate };
}

const CUSTOM_CONFIG = {
  forge: { kind: "github", repo: "o/r", baseBranch: "main", requiredChecks: [] },
  identity: { approvers: ["a"], agent: { mode: "machine-user", login: "b" } },
  paths: {
    whyAdrs: "architecture/adrs",
    glossary: "docs/VOCAB.md",
    rules: ".arch/rules//",
    tests: ["test/**/*.test.ts"],
    testSupport: ["test/**"],
    protected: [],
    protectedFields: [],
  },
  gates: { typecheck: [], lint: [], test: [] },
} as NonNullable<PathPolicyOptions["config"]>;

describe("classifyBranch", () => {
  test("classifyBranch classifies main, spec, spec lanes, ticket, chore/skills, and chore/wiki branches", () => {
    expect(classifyBranch("main", { baseSpecSlugs: [] })).toEqual({ kind: "main" });
    expect(classifyBranch("trunk", { baseSpecSlugs: [], baseBranch: "trunk" })).toEqual({ kind: "main" });

    expect(classifyBranch("spec/superman-v0", { baseSpecSlugs: ["superman-v0"] })).toEqual({
      kind: "spec",
      slug: "superman-v0",
      rawName: "superman-v0",
    });
    expect(classifyBranch("spec/superman-v0-deno-cutover", { baseSpecSlugs: ["superman", "superman-v0"] })).toEqual({
      kind: "spec",
      slug: "superman-v0",
      rawName: "superman-v0-deno-cutover",
    });
    expect(classifyBranch("spec/demo2", { baseSpecSlugs: ["demo"] })).toEqual({
      kind: "spec",
      slug: "demo2",
      rawName: "demo2",
    });
    expect(classifyBranch("plan/demo-lane", { baseSpecSlugs: ["demo"], specTemplate: "plan/{slug}" })).toEqual({
      kind: "spec",
      slug: "demo",
      rawName: "demo-lane",
    });

    expect(classifyBranch("ticket/superman-v0-05", { baseSpecSlugs: [] })).toEqual({
      kind: "ticket",
      slug: "superman-v0",
      number: 5,
      rawNumber: "05",
    });
    expect(classifyBranch("ticket/demo-001", { baseSpecSlugs: [] })).toEqual({
      kind: "ticket",
      slug: "demo",
      number: 1,
      rawNumber: "001",
    });
    expect(classifyBranch("work/demo/09", { baseSpecSlugs: [], ticketTemplate: "work/{slug}/{nn}" })).toEqual({
      kind: "ticket",
      slug: "demo",
      number: 9,
      rawNumber: "09",
    });
    expect(classifyBranch("work/demo/01", { baseSpecSlugs: [], ticketTemplate: "work/{slug}/{nn}" })).toEqual({
      kind: "ticket",
      slug: "demo",
      number: 1,
      rawNumber: "01",
    });

    expect(classifyBranch("chore/skills-sync", { baseSpecSlugs: [] })).toEqual({ kind: "chore", subtype: "skills" });
    expect(classifyBranch("chore/wiki-lint", { baseSpecSlugs: [] })).toEqual({ kind: "chore", subtype: "wiki" });
  });

  test("classifyBranch splits double-hyphen spec lanes even when baseSpecSlugs is empty", () => {
    expect(classifyBranch("spec/superman-v0--legacy", { baseSpecSlugs: ["superman-v0"] })).toEqual({
      kind: "spec",
      slug: "superman-v0",
      rawName: "superman-v0--legacy",
    });
    expect(classifyBranch("spec/newspec--lane", { baseSpecSlugs: [] })).toEqual({
      kind: "spec",
      slug: "newspec",
      rawName: "newspec--lane",
    });
  });

  test("returns a single deterministic 1-line refusal for unrecognized branch forms and malformed templates", () => {
    for (const bad of [
      "",
      "feature/foo",
      "chore/other-1",
      "chore/skills-",
      "chore/wiki-",
      "x/chore/skills-a",
      "chore/skills-a/b",
      "x/chore/wiki-a",
      "chore/wiki-a/b",
      "spec/",
      "spec/-bad",
      "ticket/demo-0",
      "ticket/demo-1",
      "ticket/demo-00",
      "ticket/Demo-01",
      "ticket/-bad-01",
      "x/ticket/demo-01",
      "ticket/demo-01x",
    ]) {
      const result = classifyBranch(bad, { baseSpecSlugs: ["demo"] });
      expect(result.kind, bad).toBe("unknown");
      if (result.kind === "unknown") {
        expect(result.error).not.toContain("\n");
        expect(result.error).toContain("spec/<slug>");
        expect(result.error).toContain("ticket/<slug>-<nn>");
        expect(result.error).toContain("chore/skills-<name>");
        expect(result.error).toContain("chore/wiki-<name>");
      }
    }

    expect(classifyBranch("spec/demo", { baseSpecSlugs: [], specTemplate: "spec/no-placeholder" }).kind).toBe(
      "unknown",
    );
    expect(classifyBranch("ticket/demo-01", { baseSpecSlugs: [], ticketTemplate: "ticket/bad" }).kind).toBe("unknown");
    expect(classifyBranch("feature/foo", { baseSpecSlugs: [], ticketTemplate: "work/{slug}/{nn}" }).kind).toBe(
      "unknown",
    );
    expect(classifyBranch("work/demo/1", { baseSpecSlugs: [], ticketTemplate: "work/{slug}/{nn}" }).kind).toBe(
      "unknown",
    );
    expect(classifyBranch("work/demo/00", { baseSpecSlugs: [], ticketTemplate: "work/{slug}/{nn}" }).kind).toBe(
      "unknown",
    );
  });
});

describe("evaluatePathPolicy (unknown, main, spec, chore/skills, chore/wiki)", () => {
  test("unknown branch fails with one deterministic line, main reports n/a, and base spec anchors are strict", async () => {
    const repo = createVirtualPolicyRepo({
      "x/.scratch/fake/spec.md": "# Nested not base spec\n",
      ".scratch/fake2/spec.md.bak": "# Backup not base spec\n",
    });
    const unknown = await repo.evaluate("feature/unrecognized");
    expect(unknown.status).toBe("fail");
    expect(unknown.classification.kind).toBe("unknown");
    expect(unknown.findings).toHaveLength(1);
    expect(unknown.findings[0].message).toMatch(/Unknown PR kind/u);

    const nightly = await repo.evaluate("main");
    expect(nightly.status).toBe("n/a");
    expect(nightly.findings).toEqual([]);
    expect(nightly.notes.join("\n")).toMatch(/n\/a/u);

    const fake1 = await repo.evaluate("spec/fake-lane");
    expect(fake1.classification).toEqual({ kind: "spec", slug: "fake-lane", rawName: "fake-lane" });
    const fake2 = await repo.evaluate("spec/fake2-lane");
    expect(fake2.classification).toEqual({ kind: "spec", slug: "fake2-lane", rawName: "fake2-lane" });
  });

  test("evaluatePathPolicy allows planning, protected, SPEC_EXTRA, custom paths, and regular knowledge on spec branches", async () => {
    const repo = createVirtualPolicyRepo({
      "tsconfig.json": '{"extends":"./cfg/ts-base.json"}',
      "cfg/ts-base.json": "{}",
    });
    const ok = await repo.evaluate(
      "spec/demo-lane",
      {
        ".scratch/demo/notes.md": "ok\n",
        "GLOSSARY.md": "# Glossary\n",
        "CONTEXT.md": "# Context\n",
        "README.md": "# Readme\n",
        "WORKFLOW.md": "# Workflow\n",
        "AGENTS.md": "# Agents\n",
        "docs/agents/domain.md": "# Domain\n",
        "docs/VOCAB.md": "# Vocab\n",
        "architecture/adrs/0001.md": "# ADR\n",
        ".arch/rules/r1.ts": "export const r = 1;\n",
        "package.json": JSON.stringify({ name: "fixture", devDependencies: { vitest: "5.0.6" } }),
        "biome.json": '{"formatter":{"indentWidth":2}}\n',
        "cfg/ts-base.json": '{"compilerOptions":{}}\n',
        "wiki/note.md": "# Note\n",
        ".superman/vault/candidates/c.md": "# Candidate\n",
        "superman.ratchet.json": JSON.stringify({ mutationScore: 90, jscpdPct: 0 }),
      },
      { config: CUSTOM_CONFIG },
    );
    expect(ok.status, JSON.stringify(ok.findings)).toBe("pass");
    expect(ok.classification).toEqual({ kind: "spec", slug: "demo", rawName: "demo-lane" });
    expect(ok.notes).toEqual(["kind: spec (demo-lane)"]);
  });

  test("evaluatePathPolicy forbids src, test, foreign spec directories, and a nested README on a double-hyphen spec lane, and src and test even when protected globs match them", async () => {
    const repo = createVirtualPolicyRepo({
      "tsconfig.json": '{"extends":"./cfg/ts-base.json"}',
      "cfg/ts-base.json": "{}",
    });
    const bad = await repo.evaluate("spec/demo--legacy", {
      "src/forbidden.ts": "export const x = 1;\n",
      "test/forbidden.test.ts": "export const t = 1;\n",
      ".scratch/other/spec.md": "# Foreign\n",
      "sub/README.md": "# Nested readme not in root SPEC_EXTRA\n",
    });
    expect(bad.status).toBe("fail");
    expect(bad.findings.map((f: { file?: string }) => f.file)).toEqual(
      expect.arrayContaining(["src/forbidden.ts", "test/forbidden.test.ts", ".scratch/other/spec.md", "sub/README.md"]),
    );

    const codeProtectedConfig = {
      ...CUSTOM_CONFIG,
      paths: { ...CUSTOM_CONFIG.paths, protected: ["src", "src/**", "test", "test/**"] },
    };
    const badCode = await repo.evaluate(
      "spec/demo",
      {
        src: "root src\n",
        "src/code.ts": "export const a = 1;\n",
        test: "root test\n",
        "test/code.test.ts": "export const t = 1;\n",
      },
      { config: codeProtectedConfig },
    );
    expect(badCode.status).toBe("fail");
    expect(badCode.findings.map((f: { file?: string }) => f.file)).toEqual(
      expect.arrayContaining(["src", "src/code.ts", "test", "test/code.test.ts"]),
    );
  });

  test("evaluatePathPolicy validates superman.ratchet.json on a spec PR only when changed", async () => {
    const repo = createVirtualPolicyRepo({
      "tsconfig.json": '{"extends":"./cfg/ts-base.json"}',
      "cfg/ts-base.json": "{}",
    });
    const badRatchetRepo = createVirtualPolicyRepo({ "superman.ratchet.json": "{broken" });
    const untouchedRatchet = await badRatchetRepo.evaluate("spec/demo", { "README.md": "# Updated\n" });
    expect(untouchedRatchet.status, JSON.stringify(untouchedRatchet.findings)).toBe("pass");

    const touchedBadRatchet = await repo.evaluate("spec/demo", { "superman.ratchet.json": "{broken" });
    expect(touchedBadRatchet.status).toBe("fail");
    expect(touchedBadRatchet.findings.map((f: PathPolicyFinding) => f.file)).toEqual(["superman.ratchet.json"]);
  });

  test("chore/skills-* allows only lock, skills, plugin manifests/catalogs, and regular wiki/log.md", async () => {
    const repo = createVirtualPolicyRepo();
    const ok = await repo.evaluate("chore/skills-sync", {
      "superman.lock.json": "{}\n",
      "skills/ship/SKILL.md": "# Ship\n",
      ".claude-plugin/plugin.json": "{}\n",
      ".claude-plugin/marketplace.json": "{}\n",
      ".codex-plugin/plugin.json": "{}\n",
      ".agents/plugins/marketplace.json": "{}\n",
      ".github/plugin/marketplace.json": "{}\n",
      "wiki/log.md": "# Log\nEntry\n",
    });
    expect(ok.status, JSON.stringify(ok.findings)).toBe("pass");
    expect(ok.notes).toEqual(["kind: chore/skills"]);

    const copilotCatalogOnly = await repo.evaluate("chore/skills-copilot-catalog", {
      ".github/plugin/marketplace.json": '{"name":"superman"}\n',
    });
    expect(copilotCatalogOnly.status, JSON.stringify(copilotCatalogOnly.findings)).toBe("pass");
    expect(copilotCatalogOnly.notes).toEqual(["kind: chore/skills"]);

    const bad = await repo.evaluate("chore/skills-sync", {
      "src/code.ts": "export const c = 1;\n",
      "wiki/other.md": "# Not log\n",
      ".claude/settings.json": "{}\n",
      ".codex-plugin/extra.txt": "disallowed\n",
      ".agents/plugins/extra.txt": "disallowed\n",
      ".github/plugin/extra.json": "disallowed\n",
      ".github/copilot/settings.json": "disallowed\n",
      ".github/workflows/ci.yml": "disallowed\n",
      ".GITHUB/plugin/marketplace.json": "disallowed\n",
    });
    expect(bad.status).toBe("fail");
    expect(bad.findings.map((f: { file?: string }) => f.file)).toEqual(
      expect.arrayContaining([
        "src/code.ts",
        "wiki/other.md",
        ".claude/settings.json",
        ".codex-plugin/extra.txt",
        ".agents/plugins/extra.txt",
        ".github/plugin/extra.json",
        ".github/copilot/settings.json",
        ".github/workflows/ci.yml",
        ".GITHUB/plugin/marketplace.json",
      ]),
    );
  });

  test("chore/wiki-* allows only regular Markdown under wiki and candidates, refusing vault.json, raw, non-md, symlinks, and code", async () => {
    const repo = createVirtualPolicyRepo();
    const ok = await repo.evaluate("chore/wiki-refresh", {
      "wiki/topic.md": "# Topic\n",
      ".superman/vault/candidates/new.md": "# Candidate\n",
    });
    expect(ok.status, JSON.stringify(ok.findings)).toBe("pass");
    expect(ok.notes).toEqual(["kind: chore/wiki"]);

    const bad = await repo.evaluate("chore/wiki-refresh", {
      ".superman/vault/vault.json": '{"changed":true}\n',
      ".superman/vault/raw/source.md": "Modified raw\n",
      "wiki/data.json": "{}\n",
      "src/code.ts": "export const x = 1;\n",
      "wiki/link.md": { text: "../.superman/vault/vault.json", mode: "120000" },
    });
    expect(bad.status).toBe("fail");
    expect(bad.findings.map((f: { file?: string }) => f.file)).toEqual(
      expect.arrayContaining([
        ".superman/vault/vault.json",
        ".superman/vault/raw/source.md",
        "wiki/data.json",
        "src/code.ts",
        "wiki/link.md",
      ]),
    );
  });
});

describe("evaluatePathPolicy (ticket/* branches)", () => {
  test("evaluatePathPolicy allows code, tests, regular knowledge, neutral package.json, own Status-only edits, unprotected symlinks, and ratchet tightening on ticket branches", async () => {
    const repo = createVirtualPolicyRepo({
      "superman.ratchet.json": JSON.stringify({ mutationScore: 90, jscpdPct: 2, qualityInputsHash: "abc" }),
    });
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "src/app.ts": "export const app = 2;\n",
        "src/link.ts": { text: "app.ts", mode: "120000" },
        "sub/wiki/link.md": { text: "app.ts", mode: "120000" },
        "test/app.test.ts": "export const ok = true;\n",
        "wiki/note.md": "# Note\n",
        ".superman/vault/candidates/c.md": "# Candidate\n",
        "package.json": JSON.stringify({
          name: "fixture",
          description: "updated",
          devDependencies: { vitest: "5.0.5", lefthook: "2.2.2" },
        }),
        ".scratch/demo/issues/01-task.md": "# 01: Task\n\n**Status:** resolved\n\n**Kind:** behavior\n",
        "superman.ratchet.json": JSON.stringify({ mutationScore: 92, jscpdPct: 1, qualityInputsHash: "abc" }),
      },
      {
        ticketKind: "behavior",
        ticketPath: ".scratch/demo/issues/01-task.md",
      },
    );
    expect(res.status, JSON.stringify(res.findings)).toBe("pass");
    expect(res.notes).toEqual(["kind: ticket (demo #01)"]);
  });

  test("evaluatePathPolicy allows a brought ticket file on its own ticket branch while refusing foreign .scratch edits and foreign ticket Status edits", async () => {
    const repo = createVirtualPolicyRepo({
      "superman.ratchet.json": JSON.stringify({ mutationScore: 90, jscpdPct: 2, qualityInputsHash: "abc" }),
    });
    const broughtRes = await repo.evaluate(
      "ticket/demo-02",
      {
        ".scratch/demo/issues/02-fix.md": "# 02: Fix\n\n**Kind:** behavior\n",
        "src/app.ts": "export const app = 3;\n",
      },
      {
        ticketKind: "behavior",
        ticketPath: ".scratch/demo/issues/02-fix.md",
        broughtTicket: true,
      },
    );
    expect(broughtRes.status, JSON.stringify(broughtRes.findings)).toBe("pass");

    const broughtForeign = await repo.evaluate(
      "ticket/demo-02",
      { ".scratch/demo/spec.md": "# Tampered\n" },
      {
        ticketKind: "behavior",
        ticketPath: ".scratch/demo/issues/02-fix.md",
        broughtTicket: true,
      },
    );
    expect(broughtForeign.status).toBe("fail");
    expect(broughtForeign.findings.map((f: { file?: string }) => f.file)).toContain(".scratch/demo/spec.md");

    const foreignRepo = createVirtualPolicyRepo({
      ".scratch/demo/issues/02-other.md": "# 02: Other\n\n**Status:** ready-for-agent\n",
    });
    const foreignStatus = await foreignRepo.evaluate(
      "ticket/demo-01",
      { ".scratch/demo/issues/02-other.md": "# 02: Other\n\n**Status:** resolved\n" },
      { ticketKind: "behavior", ticketPath: ".scratch/demo/issues/01-task.md" },
    );
    expect(foreignStatus.status).toBe("fail");
    expect(foreignStatus.findings.map((f: { file?: string }) => f.file)).toContain(".scratch/demo/issues/02-other.md");
  });

  test("evaluatePathPolicy honors an explicit onlyStatusChanged override over diff inspection", async () => {
    const repo = createVirtualPolicyRepo({
      "superman.ratchet.json": JSON.stringify({ mutationScore: 90, jscpdPct: 2, qualityInputsHash: "abc" }),
    });
    const overrideTrue = await repo.evaluate(
      "ticket/demo-01",
      { ".scratch/demo/issues/01-task.md": "# Completely rewritten\n" },
      { ticketKind: "behavior", ticketPath: ".scratch/demo/issues/01-task.md", onlyStatusChanged: true },
    );
    expect(overrideTrue.status, JSON.stringify(overrideTrue.findings)).toBe("pass");

    const overrideFalse = await repo.evaluate(
      "ticket/demo-01",
      { ".scratch/demo/issues/01-task.md": "# 01: Task\n\n**Status:** resolved\n\n**Kind:** behavior\n" },
      { ticketKind: "behavior", ticketPath: ".scratch/demo/issues/01-task.md", onlyStatusChanged: false },
    );
    expect(overrideFalse.status).toBe("fail");
    expect(overrideFalse.findings.map((f: { file?: string }) => f.file)).toContain(".scratch/demo/issues/01-task.md");
  });

  test("evaluatePathPolicy refuses protected paths, effective-config closures, protected fields, ratchet regressions, and non-Status ticket edits", async () => {
    const repo = createVirtualPolicyRepo({
      "tsconfig.json": '{"extends":"./cfg/base.json"}',
      "cfg/base.json": "{}",
      "data.json": JSON.stringify({ "a/b": { "c~d": 1 }, free: "ok" }),
      "superman.config.json": JSON.stringify({
        paths: { protected: ["custom/**"], protectedFields: [{ file: "data.json", pointers: ["/a~1b/c~0d"] }] },
      }),
      "superman.ratchet.json": JSON.stringify({ mutationScore: 90, jscpdPct: 2 }),
    });
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "biome.json": '{"changed":true}\n',
        "cfg/base.json": '{"compilerOptions":{}}\n',
        "custom/file.txt": "blocked\n",
        ".superman/vault/vault.json": '{"hack":true}\n',
        ".superman/vault/raw/source.md": "tampered\n",
        "lefthook.yml": "min_version: 2.2.2\n",
        "data.json": JSON.stringify({ "a/b": { "c~d": 2 }, free: "ok" }),
        "package.json": JSON.stringify({ name: "fixture", devDependencies: { vitest: "5.0.6", lefthook: "2.2.2" } }),
        "superman.ratchet.json": JSON.stringify({ mutationScore: 85, jscpdPct: 3 }),
        ".scratch/demo/issues/01-task.md": "# 01: Edited title\n\n**Status:** resolved\n\n**Kind:** behavior\n",
        ".scratch/demo/spec.md": "# Tampered spec\n",
      },
      {
        ticketKind: "behavior",
        ticketPath: ".scratch/demo/issues/01-task.md",
      },
    );
    expect(res.status).toBe("fail");
    expect(res.findings.map((f: { file?: string }) => f.file)).toEqual(
      expect.arrayContaining([
        "biome.json",
        "cfg/base.json",
        "custom/file.txt",
        ".superman/vault/vault.json",
        ".superman/vault/raw/source.md",
        "lefthook.yml",
        "data.json",
        "package.json",
        "superman.ratchet.json",
        ".scratch/demo/issues/01-task.md",
        ".scratch/demo/spec.md",
      ]),
    );
    expect(res.findings.map((f: { message: string }) => f.message).join("\n")).toMatch(
      /Protected field \/a~1b\/c~0d added, removed or changed/u,
    );
  });

  test("evaluatePathPolicy allows neutral package.json edits when matched only by paths.protected globs but refuses them when package.json is in effective policyPaths", async () => {
    const pkgGlobRepo = createVirtualPolicyRepo({
      "superman.config.json": JSON.stringify({ paths: { protected: ["package.json"] } }),
    });
    const pkgNeutralAllowed = await pkgGlobRepo.evaluate("ticket/demo-01", {
      "package.json": JSON.stringify({
        name: "fixture",
        description: "neutral-still-ok",
        devDependencies: { vitest: "5.0.5", lefthook: "2.2.2" },
      }),
    });
    expect(pkgNeutralAllowed.status, JSON.stringify(pkgNeutralAllowed.findings)).toBe("pass");

    const pkgPolicyRepo = createVirtualPolicyRepo({
      ".superman/ci/bootstrap.json": JSON.stringify({ policyInputs: ["package.json"] }),
    });
    const pkgBlocked = await pkgPolicyRepo.evaluate("ticket/demo-01", {
      "package.json": JSON.stringify({
        name: "fixture",
        description: "neutral",
        devDependencies: { vitest: "5.0.5", lefthook: "2.2.2" },
      }),
    });
    expect(pkgBlocked.status).toBe("fail");
    expect(
      pkgBlocked.findings.some(
        (f: { file?: string; message: string }) => f.file === "package.json" && /protected paths/u.test(f.message),
      ),
    ).toBe(true);
  });

  test("evaluatePathPolicy surfaces effective-config parse errors as G4 findings", async () => {
    const badPolicyRepo = createVirtualPolicyRepo({ "tsconfig.json": "{ broken" });
    const badPolicyRes = await badPolicyRepo.evaluate("ticket/demo-01");
    expect(badPolicyRes.status).toBe("fail");
    expect(
      badPolicyRes.findings.some(
        (f: { file?: string; message: string }) =>
          f.file === "tsconfig.json" && /Cannot establish effective policy/u.test(f.message),
      ),
    ).toBe(true);
  });

  test("refuses a ticket PR that raises a comment baseline, naming the file and the raise", async () => {
    const baseline = (counts: Record<string, number>) =>
      JSON.stringify({ version: 1, exclude: [], directives: [], counts });
    const repo = createVirtualPolicyRepo({
      ".superman/comment-baselines.json": baseline({ "src/legacy.ts": 2 }),
    });
    const raised = await repo.evaluate(
      "ticket/demo-01",
      { ".superman/comment-baselines.json": baseline({ "src/legacy.ts": 3 }) },
      { ticketKind: "behavior" },
    );
    expect(raised.status).toBe("fail");
    const refusal = raised.findings.find((f: PathPolicyFinding) => f.file === ".superman/comment-baselines.json");
    expect(refusal?.message).toMatch(/src\/legacy\.ts/u);
    expect(refusal?.message).toMatch(/raised 2 -> 3/u);
  });

  test("enforces base-declared Kind: knowledge strictly (wiki/candidates/Status-only; refuses code, tests, ratchet, package.json, self-reclassification)", async () => {
    const repo = createVirtualPolicyRepo({
      ".scratch/demo/issues/01-task.md": "# 01: Docs\n\n**Status:** ready-for-agent\n\n**Kind:** knowledge\n",
      "superman.ratchet.json": JSON.stringify({ mutationScore: 90, jscpdPct: 2 }),
    });
    const ok = await repo.evaluate(
      "ticket/demo-01",
      {
        "wiki/note.md": "# Updated knowledge\n",
        ".superman/vault/candidates/c.md": "# Candidate\n",
        ".scratch/demo/issues/01-task.md": "# 01: Docs\n\n**Status:** resolved\n\n**Kind:** knowledge\n",
      },
      { ticketKind: "knowledge", ticketPath: ".scratch/demo/issues/01-task.md" },
    );
    expect(ok.status, JSON.stringify(ok.findings)).toBe("pass");

    const bad = await repo.evaluate(
      "ticket/demo-01",
      {
        "src/app.ts": "export const app = 2;\n",
        "test/app.test.ts": "export const t = 1;\n",
        "superman.ratchet.json": JSON.stringify({ mutationScore: 95, jscpdPct: 1 }),
        "package.json": JSON.stringify({
          name: "fixture",
          description: "sneaky",
          devDependencies: { vitest: "5.0.5", lefthook: "2.2.2" },
        }),
        ".scratch/demo/issues/01-task.md": "# 01: Docs\n\n**Status:** resolved\n\n**Kind:** behavior\n",
      },
      { ticketKind: "knowledge", ticketPath: ".scratch/demo/issues/01-task.md" },
    );
    expect(bad.status).toBe("fail");
    expect(bad.findings.map((f: { file?: string }) => f.file)).toEqual(
      expect.arrayContaining([
        "src/app.ts",
        "test/app.test.ts",
        "superman.ratchet.json",
        "package.json",
        ".scratch/demo/issues/01-task.md",
      ]),
    );

    const badBrought = await repo.evaluate("ticket/demo-01", {}, { ticketKind: "knowledge", broughtTicket: true });
    expect(badBrought.status).toBe("fail");
    expect(badBrought.findings[0].message).toMatch(/brought ticket cannot declare Kind: knowledge/u);
  });

  test("continues normal ticket checks after refusing a brought knowledge ticket", async () => {
    const repo = createVirtualPolicyRepo();
    const res = await repo.evaluate(
      "ticket/demo-01",
      { "biome.json": '{"formatter":{"indentWidth":2}}\n' },
      {
        ticketKind: "knowledge",
        ticketPath: ".scratch/demo/issues/01-task.md",
        broughtTicket: true,
        config: CUSTOM_CONFIG,
      },
    );
    expect(res.status).toBe("fail");
    expect(res.findings.map((finding) => finding.message)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/brought ticket cannot declare Kind: knowledge/u),
        expect.stringMatching(/protected paths/u),
      ]),
    );
  });

  const regressionTicketPath = ".scratch/demo/issues/01-task.md";
  const regressionTicket = (status: string, kind = "regression-test", title = "# 01: Regression") =>
    `${title}\n\n**Status:** ${status}\n\n**Kind:** ${kind}\n`;
  const regressionOptions = {
    ticketKind: "regression-test" as const,
    ticketPath: regressionTicketPath,
    config: CUSTOM_CONFIG,
  };
  const createRegressionPolicyRepo = (overrides: Record<string, FileInput> = {}) =>
    createVirtualPolicyRepo({
      [regressionTicketPath]: regressionTicket("ready-for-agent"),
      "test/app.test.ts": "export const baseline = 1;\n",
      "test/fixture.ts": "export const fixture = 1;\n",
      "wiki/log.md": "# Log\n",
      "superman.ratchet.json": JSON.stringify({ mutationScore: 90, jscpdPct: 2 }),
      ".superman/comment-baselines.json": commentBaseline({ counts: { "src/app.ts": 0 } }),
      ...overrides,
    });

  test("accepts a regression-test ticket diff when tests, wiki/log.md, and Status change", async () => {
    const repo = createRegressionPolicyRepo();
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "test/app.test.ts": "export const baseline = 2;\n",
        "wiki/log.md": "# Log\n\n- PR #1 entry\n",
        [regressionTicketPath]: regressionTicket("resolved"),
      },
      regressionOptions,
    );
    expect(res.status, JSON.stringify(res.findings)).toBe("pass");
  });

  test("allows test-support changes on a regression-test ticket when a test also changes", async () => {
    const repo = createRegressionPolicyRepo();
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "test/app.test.ts": "export const baseline = 2;\n",
        "test/fixture.ts": "export const fixture = 2;\n",
      },
      regressionOptions,
    );
    expect(res.status, JSON.stringify(res.findings)).toBe("pass");
  });

  test("allows wiki/log.md on a regression-test ticket when paths.protected matches wiki/**", async () => {
    const config = {
      ...CUSTOM_CONFIG,
      paths: { ...CUSTOM_CONFIG.paths, protected: ["wiki/**"] },
    };
    const repo = createRegressionPolicyRepo();
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "test/app.test.ts": "export const baseline = 2;\n",
        "wiki/log.md": "# Log\n\n- PR #1 entry\n",
        [regressionTicketPath]: regressionTicket("resolved"),
      },
      { ...regressionOptions, config },
    );
    expect(res.status, JSON.stringify(res.findings)).toBe("pass");
  });

  test("accepts configured paths.tests and paths.testSupport files on a regression-test ticket", async () => {
    const config = {
      ...CUSTOM_CONFIG,
      paths: { ...CUSTOM_CONFIG.paths, tests: ["tests/**/*.test.ts"], testSupport: ["tests/**"] },
    };
    const repo = createVirtualPolicyRepo({
      [regressionTicketPath]: regressionTicket("ready-for-agent"),
      "tests/app.test.ts": "export const baseline = 1;\n",
      "tests/helper.ts": "export const helper = 1;\n",
    });
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "tests/app.test.ts": "export const baseline = 2;\n",
        "tests/helper.ts": "export const helper = 2;\n",
        [regressionTicketPath]: regressionTicket("resolved"),
      },
      { ...regressionOptions, config },
    );
    expect(res.status, JSON.stringify(res.findings)).toBe("pass");
  });

  test("refuses a test file outside configured paths.tests on a regression-test ticket", async () => {
    const config = {
      ...CUSTOM_CONFIG,
      paths: { ...CUSTOM_CONFIG.paths, tests: ["tests/**/*.test.ts"], testSupport: ["tests/**"] },
    };
    const repo = createRegressionPolicyRepo();
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "test/app.test.ts": "export const baseline = 2;\n",
        [regressionTicketPath]: regressionTicket("resolved"),
      },
      { ...regressionOptions, config },
    );
    expect(res.status).toBe("fail");
    expect(
      res.findings.some((f: PathPolicyFinding) => f.file === "test/app.test.ts" && /only change/u.test(f.message)),
      JSON.stringify(res.findings),
    ).toBe(true);
  });

  test("refuses a regression-test ticket changing a configured comment baseline under testSupport", async () => {
    const baselinePath = "test/comment-baselines.json";
    const config = {
      ...CUSTOM_CONFIG,
      gates: { ...CUSTOM_CONFIG.gates, comments: { enabled: true, baseline: baselinePath } },
    };
    const repo = createRegressionPolicyRepo({
      [baselinePath]: commentBaseline({ counts: { "src/app.ts": 0 } }),
    });
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "test/app.test.ts": "export const baseline = 2;\n",
        [baselinePath]: commentBaseline({ counts: { "src/app.ts": 1 } }),
        [regressionTicketPath]: regressionTicket("resolved"),
      },
      { ...regressionOptions, config },
    );
    expect(res.status).toBe("fail");
    expect(
      res.findings.some(
        (finding: PathPolicyFinding) => finding.file === baselinePath && /comment baseline/u.test(finding.message),
      ),
      JSON.stringify(res.findings),
    ).toBe(true);
  });

  test("matches a slash-free paths.tests glob on a regression-test ticket", async () => {
    const config = {
      ...CUSTOM_CONFIG,
      paths: { ...CUSTOM_CONFIG.paths, tests: ["*.test.ts"], testSupport: [] },
    };
    const repo = createRegressionPolicyRepo();
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "test/app.test.ts": "export const baseline = 2;\n",
        [regressionTicketPath]: regressionTicket("resolved"),
      },
      { ...regressionOptions, config },
    );
    expect(res.status, JSON.stringify(res.findings)).toBe("pass");
  });

  test("refuses a regression-test ticket when configuration is absent", async () => {
    const repo = createRegressionPolicyRepo();
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "test/app.test.ts": "export const baseline = 2;\n",
        [regressionTicketPath]: regressionTicket("resolved"),
      },
      { ticketKind: "regression-test", ticketPath: regressionTicketPath },
    );
    expect(res.status).toBe("fail");
    expect(res.findings).toEqual([
      { message: "G4: regression-test tickets require configured paths.tests and paths.testSupport" },
    ]);
  });

  const regressionPathRefusals: readonly {
    name: string;
    file: string;
    changes: Record<string, FileInput | undefined>;
    pattern: RegExp;
  }[] = [
    {
      name: "a source file change",
      file: "src/app.ts",
      changes: { "src/app.ts": "export const app = 2;\n" },
      pattern: /only change/u,
    },
    {
      name: "a documentation file change",
      file: "docs/guide.md",
      changes: { "docs/guide.md": "# Guide\n" },
      pattern: /only change/u,
    },
    {
      name: "a non-log wiki page change",
      file: "wiki/other.md",
      changes: { "wiki/other.md": "# Other\n" },
      pattern: /only change/u,
    },
    {
      name: "a wiki index change alongside a valid log entry",
      file: "wiki/index.md",
      changes: { "wiki/log.md": "# Log\n\n- PR #1 entry\n", "wiki/index.md": "# Changed\n" },
      pattern: /only change/u,
    },
    {
      name: "a foreign tracker ticket change",
      file: ".scratch/demo/issues/02-other.md",
      changes: { ".scratch/demo/issues/02-other.md": "# 02\n" },
      pattern: /only change/u,
    },
    {
      name: "a config file change",
      file: "superman.config.json",
      changes: { "superman.config.json": "{}\n" },
      pattern: /protected paths/u,
    },
    {
      name: "a mutation ratchet change",
      file: "superman.ratchet.json",
      changes: { "superman.ratchet.json": JSON.stringify({ mutationScore: 91, jscpdPct: 2 }) },
      pattern: /protected paths/u,
    },
    {
      name: "a comment baseline change",
      file: ".superman/comment-baselines.json",
      changes: { ".superman/comment-baselines.json": commentBaseline({ counts: { "src/app.ts": 1 } }) },
      pattern: /protected paths/u,
    },
    {
      name: "a workflow file change",
      file: ".github/workflows/ci.yml",
      changes: { ".github/workflows/ci.yml": "name: ci\n" },
      pattern: /protected paths/u,
    },
    {
      name: "a case-variant protected path change",
      file: "BIOME.jsonc",
      changes: { "BIOME.jsonc": "{}\n" },
      pattern: /protected paths/u,
    },
    {
      name: "a nested tsconfig change",
      file: "test/tsconfig.json",
      changes: { "test/tsconfig.json": "{}\n" },
      pattern: /protected paths/u,
    },
    {
      name: "a nested gitignore change",
      file: "test/.gitignore",
      changes: { "test/.gitignore": "dist\n" },
      pattern: /protected paths/u,
    },
    {
      name: "a deleted test-support file",
      file: "test/fixture.ts",
      changes: { "test/fixture.ts": undefined },
      pattern: /delete/u,
    },
    {
      name: "a deleted test file",
      file: "test/app.test.ts",
      changes: { "test/app.test.ts": undefined },
      pattern: /delete/u,
    },
    {
      name: "a symlink test file",
      file: "test/app.test.ts",
      changes: { "test/app.test.ts": { text: "src/app.ts", mode: "120000" } },
      pattern: /regular files/u,
    },
    {
      name: "an executable test file",
      file: "test/app.test.ts",
      changes: { "test/app.test.ts": { text: "export const x = 1;\n", mode: "100755" } },
      pattern: /regular files/u,
    },
    {
      name: "a ticket body edit",
      file: regressionTicketPath,
      changes: {
        [regressionTicketPath]: regressionTicket("resolved", "regression-test", "# 01 edited"),
      },
      pattern: /Status line/u,
    },
    {
      name: "a ticket Kind edit",
      file: regressionTicketPath,
      changes: { [regressionTicketPath]: regressionTicket("resolved", "behavior") },
      pattern: /Status line/u,
    },
  ];

  test.each(regressionPathRefusals)("refuses $name on a regression-test ticket", async ({ file, changes, pattern }) => {
    const repo = createRegressionPolicyRepo();
    const res = await repo.evaluate(
      "ticket/demo-01",
      { "test/app.test.ts": "export const baseline = 3;\n", ...changes },
      regressionOptions,
    );
    expect(res.status, file).toBe("fail");
    expect(
      res.findings.some((f: PathPolicyFinding) => f.file === file && pattern.test(f.message)),
      JSON.stringify(res.findings),
    ).toBe(true);
  });

  test("refuses a policy input path on a regression-test ticket", async () => {
    const repo = createVirtualPolicyRepo({
      [regressionTicketPath]: regressionTicket("ready-for-agent"),
      "test/app.test.ts": "export const baseline = 1;\n",
      "package.json": JSON.stringify({ name: "fixture", description: "base" }),
      ".superman/ci/bootstrap.json": JSON.stringify({ policyInputs: ["package.json"] }),
    });
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "test/app.test.ts": "export const baseline = 2;\n",
        "package.json": JSON.stringify({ name: "fixture", description: "changed" }),
      },
      regressionOptions,
    );
    expect(res.status).toBe("fail");
    expect(
      res.findings.some((f: PathPolicyFinding) => f.file === "package.json" && /protected paths/u.test(f.message)),
    ).toBe(true);
  });

  test("refuses a regression-test ticket with only test-support changes", async () => {
    const repo = createRegressionPolicyRepo();
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "test/fixture.ts": "export const fixture = 2;\n",
        "wiki/log.md": "# Log\n\n- PR #1 entry\n",
        [regressionTicketPath]: regressionTicket("resolved"),
      },
      regressionOptions,
    );
    expect(res.status).toBe("fail");
    expect(res.findings.some((f: PathPolicyFinding) => /at least one changed regular test file/u.test(f.message))).toBe(
      true,
    );
  });

  test("accepts a regression-test ticket body edit when the Status check is overridden as passing", async () => {
    const repo = createRegressionPolicyRepo();
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "test/app.test.ts": "export const baseline = 2;\n",
        [regressionTicketPath]: regressionTicket("resolved", "regression-test", "# 01 edited"),
      },
      { ...regressionOptions, onlyStatusChanged: true },
    );
    expect(res.status, JSON.stringify(res.findings)).toBe("pass");
  });

  test("refuses a regression-test ticket Status edit when the Status check is overridden as failing", async () => {
    const repo = createRegressionPolicyRepo();
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "test/app.test.ts": "export const baseline = 2;\n",
        [regressionTicketPath]: regressionTicket("resolved"),
      },
      { ...regressionOptions, onlyStatusChanged: false },
    );
    expect(res.status).toBe("fail");
    expect(
      res.findings.some(
        (f: PathPolicyFinding) => f.file === regressionTicketPath && /only edit the Status line/u.test(f.message),
      ),
    ).toBe(true);
  });

  test("refuses a brought regression-test ticket and reports other G4 findings", async () => {
    const repo = createRegressionPolicyRepo();
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "test/app.test.ts": "export const baseline = 2;\n",
        "biome.json": '{"formatter":{"indentWidth":2}}\n',
      },
      {
        ticketKind: "regression-test",
        ticketPath: regressionTicketPath,
        broughtTicket: true,
        config: CUSTOM_CONFIG,
      },
    );
    expect(res.status).toBe("fail");
    expect(res.findings.map((finding: PathPolicyFinding) => finding.message)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/brought ticket cannot declare Kind: regression-test/u),
        expect.stringMatching(/protected paths/u),
      ]),
    );
  });

  test("evaluatePathPolicy rejects case-variant and NFD protected aliases and NFC lowercase tree collisions", async () => {
    const repo = createVirtualPolicyRepo();

    const aliasRes = await repo.evaluate("ticket/demo-01", {
      "BIOME.jsonc": "{}\n",
      codeowners: "* @approver\n",
      "cafe\u0301/tsconfig.json": "{}\n",
    });
    expect(aliasRes.status).toBe("fail");
    expect(
      aliasRes.findings.some(
        (f: { file?: string; message: string }) => f.file === "BIOME.jsonc" && /Case\/Unicode alias/u.test(f.message),
      ),
    ).toBe(true);
    expect(
      aliasRes.findings.some(
        (f: { file?: string; message: string }) =>
          f.file === "BIOME.jsonc" && /may not touch protected paths/u.test(f.message),
      ),
    ).toBe(true);
    expect(
      aliasRes.findings.some(
        (f: { file?: string; message: string }) => f.file === "codeowners" && /Case\/Unicode alias/u.test(f.message),
      ),
    ).toBe(true);
    expect(
      aliasRes.findings.some(
        (f: { file?: string; message: string }) =>
          f.file === "codeowners" && /may not touch protected paths/u.test(f.message),
      ),
    ).toBe(true);
    expect(
      aliasRes.findings.some(
        (f: { file?: string; message: string }) =>
          f.file === "cafe\u0301/tsconfig.json" && /Case\/Unicode alias/u.test(f.message),
      ),
    ).toBe(true);

    const colRes = await repo.evaluate("ticket/demo-01", { "README.md": "a\n", "readme.md": "b\n" });
    expect(colRes.status).toBe("fail");
    expect(colRes.findings.map((f: { message: string }) => f.message).join("\n")).toMatch(
      /Case\/Unicode path collision/u,
    );
  });

  test("evaluatePathPolicy rejects knowledge symlinks without duplicate findings and protected symlinks on spec branches", async () => {
    const repo = createVirtualPolicyRepo();

    const knowledgeLinks = await repo.evaluate("main", {
      wiki: { text: "src", mode: "120000" },
      ".superman/vault/candidates": { text: "src", mode: "120000" },
      ".SUPERMAN/vault/candidates/link.md": { text: "src", mode: "120000" },
    });
    expect(knowledgeLinks.status).toBe("fail");
    expect(
      knowledgeLinks.findings.some(
        (f: { file?: string; message: string }) =>
          f.file === "wiki" && /Knowledge paths must be regular files/u.test(f.message),
      ),
    ).toBe(true);
    expect(
      knowledgeLinks.findings.some(
        (f: { file?: string; message: string }) =>
          f.file === ".superman/vault/candidates" && /Knowledge paths must be regular files/u.test(f.message),
      ),
    ).toBe(true);
    const upperCandFindings = knowledgeLinks.findings.filter(
      (f: { file?: string }) => f.file === ".SUPERMAN/vault/candidates/link.md",
    );
    expect(
      upperCandFindings.some((f: { message: string }) => /Knowledge paths must be regular files/u.test(f.message)),
    ).toBe(true);
    expect(
      upperCandFindings.some((f: { message: string }) => /Protected paths must be regular files/u.test(f.message)),
    ).toBe(false);

    const specLinks = await repo.evaluate("spec/demo", {
      ".github/workflows/ci.yml": { text: "../../src/app.ts", mode: "120000" },
      "package.json": { text: "real.json", mode: "120000" },
      codeowners: { text: "src/app.ts", mode: "120000" },
    });
    expect(specLinks.status).toBe("fail");
    for (const f of [".github/workflows/ci.yml", "package.json", "codeowners"]) {
      expect(
        specLinks.findings.some(
          (x: { file?: string; message: string }) =>
            x.file === f && /Protected paths must be regular files/u.test(x.message),
        ),
        f,
      ).toBe(true);
    }
  });

  test("evaluatePathPolicy formats invalid protected-field pointer reasons and deduplicates malformed config pointers across base and candidate", async () => {
    const badPtrRepo = createVirtualPolicyRepo({
      "superman.config.json": JSON.stringify({
        paths: { protectedFields: [{ file: "data.json", pointers: ["/~2"] }] },
      }),
      "data.json": "{}",
    });
    const kind: TicketKind = "behavior";
    const badPtr = await badPtrRepo.evaluate("ticket/demo-01", {}, { ticketKind: kind });
    expect(badPtr.status).toBe("fail");
    expect(badPtr.findings.map((f: { message: string }) => f.message).join("\n")).toMatch(
      /invalid \(invalid JSON pointer\)/u,
    );

    for (const validCfg of ["{}", '{"paths":{}}']) {
      const r = createVirtualPolicyRepo({ "superman.config.json": validCfg });
      expect((await r.evaluate("ticket/demo-01")).status, validCfg).toBe("pass");
    }
    for (const badCfg of [
      "[]",
      '{"paths":{"protectedFields":""}}',
      '{"paths":{"protectedFields":[null]}}',
      '{"paths":{"protectedFields":[{"file":123,"pointers":["/a"]}]}}',
      '{"paths":{"protectedFields":[{"file":"a.json","pointers":"bad"}]}}',
      '{"paths":{"protectedFields":[{"file":"a.json","pointers":["/a",123]}]}}',
      '{"paths":{"protectedFields":[{"file":"a.json","pointers":["/a"]},null]}}',
    ]) {
      const r = createVirtualPolicyRepo({ "superman.config.json": badCfg });
      const out = await r.evaluate("ticket/demo-01");
      expect(out.status, badCfg).toBe("fail");
      const verifyFindings = out.findings.filter((f: { message: string }) =>
        /Cannot verify protected fields/u.test(f.message),
      );
      expect(verifyFindings, badCfg).toHaveLength(1);
    }
  });

  test("evaluatePathPolicy fails closed on individual git ls-tree and diff plumbing failures", async () => {
    const repo = createVirtualPolicyRepo();

    const failBase = await repo.evaluate(
      "ticket/demo-01",
      {},
      { config: CUSTOM_CONFIG },
      { baseTreeReply: { status: 128 } },
    );
    expect(failBase.status).toBe("fail");
    expect(failBase.findings[0].message).toMatch(/Cannot read Git revisions or diff/u);

    const failCand = await repo.evaluate("ticket/demo-01", {}, {}, { candTreeReply: { status: 128 } });
    expect(failCand.status).toBe("fail");

    const failDiffStatus = await repo.evaluate("ticket/demo-01", {}, {}, { diffNameReply: { status: 128 } });
    expect(failDiffStatus.status).toBe("fail");

    const failDiffErr = await repo.evaluate("ticket/demo-01", {}, {}, { diffNameReply: { throwNotFound: true } });
    expect(failDiffErr.status).toBe("fail");

    const failDiffOverflow = await repo.evaluate(
      "ticket/demo-01",
      {},
      {},
      { diffNameReply: { status: 0, stdout: "x".repeat(16 * 1024 * 1024 + 1) } },
    );
    expect(failDiffOverflow.status).toBe("fail");

    const failTicketDiff = await repo.evaluate(
      "ticket/demo-01",
      { ".scratch/demo/issues/01-task.md": "# 01: Task\n\n**Status:** resolved\n\n**Kind:** behavior\n" },
      { ticketKind: "behavior", ticketPath: ".scratch/demo/issues/01-task.md" },
      { diffFileReply: { status: 128 } },
    );
    expect(failTicketDiff.status).toBe("fail");
    expect(failTicketDiff.findings.map((f: { file?: string }) => f.file)).toContain(".scratch/demo/issues/01-task.md");
  });

  test("real git integration smoke test with nodeHost passes on a clean ticket commit", async () => {
    const cwd = initRepo("superman-path-policy-");
    directories.push(cwd);
    const write = (file: string, content: string) => {
      const full = join(cwd, file);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    };
    write(".scratch/demo/spec.md", "# Demo Spec\n");
    write(".scratch/demo/issues/01-task.md", "# 01: Task\n\n**Status:** ready-for-agent\n");
    write("src/app.ts", "export const app = 1;\n");
    git(cwd, "add", "--all");
    git(cwd, "commit", "-qm", "base");
    const baseSha = git(cwd, "rev-parse", "HEAD");
    git(cwd, "switch", "-q", "-C", "ticket/demo-01", baseSha);
    write("src/app.ts", "export const app = 2;\n");
    write(".scratch/demo/issues/01-task.md", "# 01: Task\n\n**Status:** resolved\n");
    git(cwd, "add", "--all");
    git(cwd, "commit", "-qm", "ticket");
    const candidateSha = git(cwd, "rev-parse", "HEAD");
    const res = await evaluatePathPolicy({
      cwd,
      baseSha,
      candidateSha,
      branch: "ticket/demo-01",
      ticketKind: "behavior",
      ticketPath: ".scratch/demo/issues/01-task.md",
      target: nodeHost(),
    });
    expect(res.status, JSON.stringify(res.findings)).toBe("pass");
  });

  test("dynamic policyInputs protect declared nested workspace manifests whole-file", async () => {
    const lock = [
      "lockfileVersion: '9.0'",
      "",
      "importers:",
      "",
      "  frontend:",
      "    devDependencies:",
      "      vitest:",
      "        specifier: 5.1.2",
      "        version: 5.1.2",
      "",
    ].join("\n");
    const repo = createVirtualPolicyRepo({
      ".superman/ci/bootstrap.json": JSON.stringify({
        version: 1,
        tools: { vitest: "5.1.2" },
        policyInputs: ["frontend/vitest.config.ts", "pnpm-workspace.yaml", "frontend/package.json", "pnpm-lock.yaml"],
      }),
      "pnpm-workspace.yaml": "packages:\n  - frontend\n",
      "frontend/package.json": JSON.stringify({
        name: "frontend",
        devDependencies: { vitest: "5.1.2" },
      }),
      "pnpm-lock.yaml": lock,
      "frontend/vitest.config.ts": 'import "vitest/config";\nexport default {};\n',
    });
    const changed = await repo.evaluate(
      "ticket/demo-01",
      {
        "frontend/package.json": JSON.stringify({
          name: "frontend",
          description: "tampered",
          devDependencies: { vitest: "5.1.2" },
        }),
      },
      { ticketKind: "behavior" },
    );
    expect(changed.status).toBe("fail");
    expect(
      changed.findings.some(
        (finding: PathPolicyFinding) =>
          finding.file === "frontend/package.json" && /protected paths/u.test(finding.message),
      ),
    ).toBe(true);
  });

  test("live repository self-check on main reports n/a with zero findings", async () => {
    const liveRoot = process.env.SUPERMAN_REPO_ROOT?.trim() || process.cwd();
    const head = git(liveRoot, "rev-parse", "HEAD");
    const live = await evaluatePathPolicy({
      cwd: liveRoot,
      baseSha: head,
      candidateSha: head,
      branch: "main",
      target: { host: nodeHost() },
    });
    expect(live.status, JSON.stringify(live.findings)).toBe("n/a");
    expect(live.findings).toEqual([]);
  });

  test("fixture self-check on main reports n/a with zero findings without reading live repository files", async () => {
    const repo = createVirtualPolicyRepo({
      ".superman/ci/bootstrap.json": JSON.stringify({
        version: 1,
        policyInputs: ["knip.json", ".superman/ci/mutation-dispositions.json"],
      }),
      "knip.json": JSON.stringify({ entry: ["src/app.ts"] }),
      ".superman/ci/mutation-dispositions.json": JSON.stringify({ version: 1, dispositions: [] }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "src/app.ts": "export const app = 1;\n",
    });
    const res = await repo.evaluate("main", {});
    expect(res.status, JSON.stringify(res.findings)).toBe("n/a");
    expect(res.findings).toEqual([]);
  });
});

describe("evaluatePathPolicy (comment baseline ratchet)", () => {
  function baselineFinding(findings: readonly PathPolicyFinding[]): PathPolicyFinding | undefined {
    return findings.find((finding) => finding.file === COMMENT_BASELINE);
  }

  test("a ticket PR that lowers a file's baseline passes G4 and an unchanged one holds", async () => {
    const repo = createVirtualPolicyRepo({
      [COMMENT_BASELINE]: commentBaseline({ counts: { "src/app.ts": 3, "src/stable.ts": 2 } }),
    });
    const res = await repo.evaluate(
      "ticket/demo-01",
      { [COMMENT_BASELINE]: commentBaseline({ counts: { "src/app.ts": 2, "src/stable.ts": 2 } }) },
      { ticketKind: "behavior" },
    );
    expect(res.status, JSON.stringify(res.findings)).toBe("pass");
  });

  test("a ticket PR that raises or adds a baseline fails G4, naming the file and the change", async () => {
    const repo = createVirtualPolicyRepo({
      [COMMENT_BASELINE]: commentBaseline({ counts: { "src/app.ts": 2 } }),
    });
    const raised = await repo.evaluate(
      "ticket/demo-01",
      { [COMMENT_BASELINE]: commentBaseline({ counts: { "src/app.ts": 3 } }) },
      { ticketKind: "behavior" },
    );
    expect(raised.status).toBe("fail");
    expect(baselineFinding(raised.findings)?.message).toContain('"src/app.ts"');
    expect(baselineFinding(raised.findings)?.message).toMatch(/raised 2 -> 3/u);

    const added = await repo.evaluate(
      "ticket/demo-01",
      { [COMMENT_BASELINE]: commentBaseline({ counts: { "src/app.ts": 2, "src/new.ts": 1 } }) },
      { ticketKind: "behavior" },
    );
    expect(added.status).toBe("fail");
    expect(baselineFinding(added.findings)?.message).toContain('"src/new.ts"');
    expect(baselineFinding(added.findings)?.message).toMatch(/added \(1\)/u);
  });

  test("a ticket PR that removes a baseline passes for a deleted file, a file tightened to zero and a renamed file", async () => {
    const repo = createVirtualPolicyRepo({
      ".superman/comment-baselines.json": commentBaseline({
        counts: { "src/gone.ts": 2, "src/app.ts": 1, "src/old.ts": 4 },
      }),
      "src/gone.ts": "export const gone = 1;\n",
      "src/app.ts": "// prose\nexport const app = 1;\n",
      "src/old.ts": "// prose\nexport const old = 1;\n",
    });
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "src/gone.ts": undefined,
        "src/app.ts": "export const app = 1;\n",
        "src/old.ts": undefined,
        "src/new.ts": "export const old = 1;\n",
        [COMMENT_BASELINE]: commentBaseline(),
      },
      { ticketKind: "behavior" },
    );
    expect(res.status, JSON.stringify(res.findings)).toBe("pass");
  });

  test("a ticket PR may move a baseline with a Git-detected rename, unchanged or lowered, but not raised or to another path", async () => {
    const repo = createVirtualPolicyRepo({
      [COMMENT_BASELINE]: commentBaseline({ counts: { "src/old.ts": 4, "src/other.ts": 6 } }),
      "src/old.ts": "export const old = 1;\n",
      "src/other.ts": "export const other = 2;\n",
    });
    const moved = await repo.evaluate(
      "ticket/demo-01",
      {
        "src/old.ts": undefined,
        "src/new.ts": "export const old = 1;\n",
        [COMMENT_BASELINE]: commentBaseline({ counts: { "src/new.ts": 4 } }),
      },
      { ticketKind: "behavior" },
    );
    expect(moved.status, JSON.stringify(moved.findings)).toBe("pass");

    const lowered = await repo.evaluate(
      "ticket/demo-01",
      {
        "src/old.ts": undefined,
        "src/new.ts": "export const old = 1;\n",
        [COMMENT_BASELINE]: commentBaseline({ counts: { "src/new.ts": 3 } }),
      },
      { ticketKind: "behavior" },
    );
    expect(lowered.status, JSON.stringify(lowered.findings)).toBe("pass");

    const raised = await repo.evaluate(
      "ticket/demo-01",
      {
        "src/old.ts": undefined,
        "src/new.ts": "export const old = 1;\n",
        [COMMENT_BASELINE]: commentBaseline({ counts: { "src/new.ts": 5 } }),
      },
      { ticketKind: "behavior" },
    );
    expect(raised.status).toBe("fail");
    expect(baselineFinding(raised.findings)?.message).toContain('"src/new.ts"');
    expect(baselineFinding(raised.findings)?.message).toMatch(/moved from "src\/old\.ts" and raised 4 -> 5/u);

    const unrelated = await repo.evaluate(
      "ticket/demo-01",
      {
        "src/old.ts": undefined,
        "src/new.ts": "export const unrelated = 2;\n",
        [COMMENT_BASELINE]: commentBaseline({ counts: { "src/new.ts": 4 } }),
      },
      { ticketKind: "behavior" },
    );
    expect(unrelated.status).toBe("fail");
    expect(baselineFinding(unrelated.findings)?.message).toContain('"src/new.ts"');
    expect(baselineFinding(unrelated.findings)?.message).toMatch(/added \(4\)/u);

    const copied = await repo.evaluate(
      "ticket/demo-01",
      {
        "src/new.ts": "export const old = 1;\n",
        [COMMENT_BASELINE]: commentBaseline({ counts: { "src/old.ts": 4, "src/new.ts": 4 } }),
      },
      { ticketKind: "behavior" },
    );
    expect(copied.status).toBe("fail");
    expect(baselineFinding(copied.findings)?.message).toMatch(/added \(4\)/u);

    const twoRenames = await repo.evaluate(
      "ticket/demo-01",
      {
        "src/old.ts": undefined,
        "src/new.ts": "export const old = 1;\n",
        "src/other.ts": undefined,
        "src/renamed-other.ts": "export const other = 2;\n",
        [COMMENT_BASELINE]: commentBaseline({ counts: { "src/new.ts": 4, "src/renamed-other.ts": 6 } }),
      },
      { ticketKind: "behavior" },
    );
    expect(twoRenames.status, JSON.stringify(twoRenames.findings)).toBe("pass");
  });

  test("a rename does not invent a baseline for an origin the baseline never listed", async () => {
    const repo = createVirtualPolicyRepo({
      [COMMENT_BASELINE]: commentBaseline({ counts: { "src/keep.ts": 2 } }),
      "src/old.ts": "export const old = 1;\n",
    });
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "src/old.ts": undefined,
        "src/new.ts": "export const old = 1;\n",
        [COMMENT_BASELINE]: commentBaseline({ counts: { "src/keep.ts": 2, "src/new.ts": 1 } }),
      },
      { ticketKind: "behavior" },
    );
    expect(res.status).toBe("fail");
    expect(baselineFinding(res.findings)?.message).toMatch(/added \(1\)/u);
  });

  test("a copied file does not carry a baseline as a move", async () => {
    const repo = createVirtualPolicyRepo({
      [COMMENT_BASELINE]: commentBaseline({ counts: { "src/old.ts": 2 } }),
      "src/old.ts": "export const old = 1;\n",
    });
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "src/new.ts": "export const old = 1;\n",
        [COMMENT_BASELINE]: commentBaseline({ counts: { "src/new.ts": 2 } }),
      },
      { ticketKind: "behavior" },
      { diffRenameReply: { stdout: "C100\0src/old.ts\0src/new.ts\0" } },
    );
    expect(res.status).toBe("fail");
    expect(baselineFinding(res.findings)?.message).toMatch(/added \(2\)/u);
  });

  test("a ticket PR that drops a baseline when clearing all prose comments from a renamed file passes G4", async () => {
    const repo = createVirtualPolicyRepo({
      [COMMENT_BASELINE]: commentBaseline({ counts: { "src/old.ts": 1 } }),
      "src/old.ts": "// prose\nexport const old = 1;\n",
    });
    const res = await repo.evaluate(
      "ticket/demo-01",
      {
        "src/old.ts": undefined,
        "src/new.ts": "export const old = 1;\n",
        [COMMENT_BASELINE]: commentBaseline(),
      },
      { ticketKind: "behavior" },
    );
    expect(res.status, JSON.stringify(res.findings)).toBe("pass");
  });

  test("a ticket PR may not change a comment baseline's scope patterns, directive list or decision field", async () => {
    const base = commentBaseline({
      decision: "ADR-0021#1",
      exclude: ["pnpm-lock.yaml"],
      directives: [REFERENCE_DIRECTIVE],
      counts: { "src/app.ts": 2 },
    });
    const repo = createVirtualPolicyRepo({ [COMMENT_BASELINE]: base });
    const changes = [
      [
        "exclude patterns changed",
        commentBaseline({ decision: "ADR-0021#1", directives: [REFERENCE_DIRECTIVE], counts: { "src/app.ts": 2 } }),
      ],
      [
        "directive list changed",
        commentBaseline({ decision: "ADR-0021#1", exclude: ["pnpm-lock.yaml"], counts: { "src/app.ts": 2 } }),
      ],
      [
        "decision changed",
        commentBaseline({
          exclude: ["pnpm-lock.yaml"],
          directives: [REFERENCE_DIRECTIVE],
          counts: { "src/app.ts": 2 },
        }),
      ],
    ] as const;
    for (const [label, next] of changes) {
      const res = await repo.evaluate("ticket/demo-01", { [COMMENT_BASELINE]: next }, { ticketKind: "behavior" });
      expect(res.status, label).toBe("fail");
      expect(baselineFinding(res.findings)?.message, label).toContain(label);
    }
  });

  test("a ticket PR may not create or delete the baseline file", async () => {
    const empty = createVirtualPolicyRepo();
    const created = await empty.evaluate(
      "ticket/demo-01",
      { [COMMENT_BASELINE]: commentBaseline() },
      { ticketKind: "behavior" },
    );
    expect(created.status).toBe("fail");
    expect(baselineFinding(created.findings)?.message).toMatch(/may not add a baseline/u);

    const filled = createVirtualPolicyRepo({ [COMMENT_BASELINE]: commentBaseline({ counts: { "src/app.ts": 2 } }) });
    const deleted = await filled.evaluate(
      "ticket/demo-01",
      { [COMMENT_BASELINE]: undefined },
      { ticketKind: "behavior" },
    );
    expect(deleted.status).toBe("fail");
    expect(baselineFinding(deleted.findings)?.message).toMatch(/may only lower, remove or move a baseline/u);
  });

  test("a ticket PR whose Git rename detection cannot run fails G4", async () => {
    const repo = createVirtualPolicyRepo({
      [COMMENT_BASELINE]: commentBaseline({ counts: { "src/app.ts": 2 } }),
    });
    const res = await repo.evaluate(
      "ticket/demo-01",
      { [COMMENT_BASELINE]: commentBaseline({ counts: { "src/app.ts": 1 } }) },
      { ticketKind: "behavior" },
      { diffRenameReply: { status: 128 } },
    );
    expect(res.status).toBe("fail");
    expect(baselineFinding(res.findings)?.message).toMatch(/Cannot read Git rename detection/u);
  });

  test("a spec-kind PR may add, raise, remove, move and re-scope baselines and change directives when it cites a decision", async () => {
    const repo = createVirtualPolicyRepo({
      [COMMENT_BASELINE]: commentBaseline({ counts: { "src/keep.ts": 2, "src/old.ts": 3 } }),
    });
    const res = await repo.evaluate("spec/demo", {
      [COMMENT_BASELINE]: commentBaseline({
        decision: "ADR-0021#1",
        exclude: ["pnpm-lock.yaml"],
        directives: [REFERENCE_DIRECTIVE],
        counts: { "src/keep.ts": 5, "src/new.ts": 1 },
      }),
    });
    expect(res.status, JSON.stringify(res.findings)).toBe("pass");
  });

  test("a spec-kind PR may move a baseline with a rename without a decision when its count holds", async () => {
    const repo = createVirtualPolicyRepo({
      [COMMENT_BASELINE]: commentBaseline({ counts: { ".scratch/demo/legacy.ts": 2 } }),
      ".scratch/demo/legacy.ts": "export const legacy = 1;\n",
    });
    const moved = await repo.evaluate("spec/demo", {
      ".scratch/demo/legacy.ts": undefined,
      ".scratch/demo/renamed.ts": "export const legacy = 1;\n",
      [COMMENT_BASELINE]: commentBaseline({ counts: { ".scratch/demo/renamed.ts": 2 } }),
    });
    expect(moved.status, JSON.stringify(moved.findings)).toBe("pass");

    const raised = await repo.evaluate("spec/demo", {
      ".scratch/demo/legacy.ts": undefined,
      ".scratch/demo/renamed.ts": "export const legacy = 1;\n",
      [COMMENT_BASELINE]: commentBaseline({ counts: { ".scratch/demo/renamed.ts": 3 } }),
    });
    expect(raised.status).toBe("fail");
    expect(baselineFinding(raised.findings)?.message).toMatch(
      /moved from "\.scratch\/demo\/legacy\.ts" and raised 2 -> 3/u,
    );
  });

  test("a spec-kind PR that does not change the baseline does not run Git rename detection", async () => {
    const repo = createVirtualPolicyRepo();
    const res = await repo.evaluate(
      "spec/demo",
      { "README.md": "# Updated\n" },
      {},
      { diffRenameReply: { status: 128 } },
    );
    expect(res.status, JSON.stringify(res.findings)).toBe("pass");
  });

  test("a spec-kind PR that adds or raises a baseline without a decision citation fails G4", async () => {
    const repo = createVirtualPolicyRepo({
      [COMMENT_BASELINE]: commentBaseline({ counts: { "src/app.ts": 2 } }),
    });
    const raised = await repo.evaluate("spec/demo", {
      [COMMENT_BASELINE]: commentBaseline({ counts: { "src/app.ts": 3 } }),
    });
    expect(raised.status).toBe("fail");
    expect(baselineFinding(raised.findings)?.message).toContain('"src/app.ts"');
    expect(baselineFinding(raised.findings)?.message).toMatch(/raised 2 -> 3 without a decision citation/u);

    const added = await repo.evaluate("spec/demo", {
      [COMMENT_BASELINE]: commentBaseline({ counts: { "src/app.ts": 2, "src/new.ts": 1 } }),
    });
    expect(added.status).toBe("fail");
    expect(baselineFinding(added.findings)?.message).toContain('"src/new.ts"');
    expect(baselineFinding(added.findings)?.message).toMatch(/added \(1\) without a decision citation/u);

    const lowered = await repo.evaluate("spec/demo", {
      [COMMENT_BASELINE]: commentBaseline({ counts: { "src/app.ts": 1 } }),
    });
    expect(lowered.status, JSON.stringify(lowered.findings)).toBe("pass");
  });

  test("a spec-kind PR may create an empty baseline or delete the baseline file", async () => {
    const empty = createVirtualPolicyRepo();
    const created = await empty.evaluate("spec/demo", { [COMMENT_BASELINE]: commentBaseline() });
    expect(created.status, JSON.stringify(created.findings)).toBe("pass");

    const uncited = await empty.evaluate("spec/demo", {
      [COMMENT_BASELINE]: commentBaseline({ counts: { "src/app.ts": 1 } }),
    });
    expect(uncited.status).toBe("fail");

    const cited = await empty.evaluate("spec/demo", {
      [COMMENT_BASELINE]: commentBaseline({ decision: "ADR-0021#1", counts: { "src/app.ts": 1 } }),
    });
    expect(cited.status, JSON.stringify(cited.findings)).toBe("pass");

    const filled = createVirtualPolicyRepo({ [COMMENT_BASELINE]: commentBaseline({ counts: { "src/app.ts": 1 } }) });
    const deleted = await filled.evaluate("spec/demo", { [COMMENT_BASELINE]: undefined });
    expect(deleted.status, JSON.stringify(deleted.findings)).toBe("pass");
  });

  test("a spec-kind PR with a malformed base or proposed baseline fails G4", async () => {
    const badBase = createVirtualPolicyRepo({ [COMMENT_BASELINE]: "{broken" });
    const baseRes = await badBase.evaluate("spec/demo", { [COMMENT_BASELINE]: commentBaseline() });
    expect(baseRes.status).toBe("fail");
    expect(baselineFinding(baseRes.findings)?.message).toMatch(/Base comment baseline invalid/u);

    const badAfter = createVirtualPolicyRepo({ [COMMENT_BASELINE]: commentBaseline() });
    const afterRes = await badAfter.evaluate("spec/demo", { [COMMENT_BASELINE]: "{broken" });
    expect(afterRes.status).toBe("fail");
    expect(baselineFinding(afterRes.findings)?.message).toMatch(/Proposed comment baseline invalid/u);
  });

  test("G4 reads the comment baseline path from gates.comments.baseline", async () => {
    const config = {
      ...CUSTOM_CONFIG,
      gates: { ...CUSTOM_CONFIG.gates, comments: { enabled: true, baseline: "policy/comments.json" } },
    };
    const repo = createVirtualPolicyRepo({
      "policy/comments.json": commentBaseline({ counts: { "src/app.ts": 2 } }),
    });
    const lowered = await repo.evaluate(
      "ticket/demo-01",
      { "policy/comments.json": commentBaseline({ counts: { "src/app.ts": 1 } }) },
      { config, ticketKind: "behavior" },
    );
    expect(lowered.status, JSON.stringify(lowered.findings)).toBe("pass");

    const raised = await repo.evaluate(
      "ticket/demo-01",
      { "policy/comments.json": commentBaseline({ counts: { "src/app.ts": 3 } }) },
      { config, ticketKind: "behavior" },
    );
    expect(raised.status).toBe("fail");
    expect(raised.findings.find((finding: PathPolicyFinding) => finding.file === "policy/comments.json")).toBeDefined();
  });

  test("real Git rename detection moves a baseline at the default similarity", async () => {
    const cwd = initRepo("superman-path-policy-baseline-");
    directories.push(cwd);
    const write = (file: string, content: string) => {
      const full = join(cwd, file);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    };
    write(".superman/comment-baselines.json", commentBaseline({ counts: { "src/old.ts": 2 } }));
    write("src/old.ts", "export const old = 1;\n");
    git(cwd, "add", "--all");
    git(cwd, "commit", "-qm", "base");
    const baseSha = git(cwd, "rev-parse", "HEAD");
    git(cwd, "switch", "-q", "-C", "ticket/demo-01", baseSha);
    git(cwd, "mv", "src/old.ts", "src/new.ts");
    write(".superman/comment-baselines.json", commentBaseline({ counts: { "src/new.ts": 2 } }));
    git(cwd, "add", "--all");
    git(cwd, "commit", "-qm", "ticket");
    const candidateSha = git(cwd, "rev-parse", "HEAD");
    const res = await evaluatePathPolicy({
      cwd,
      baseSha,
      candidateSha,
      branch: "ticket/demo-01",
      ticketKind: "behavior",
      target: nodeHost(),
    });
    expect(res.status, JSON.stringify(res.findings)).toBe("pass");
  });
});
