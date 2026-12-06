import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  classifyBranch,
  evaluatePathPolicy,
  type PathPolicyFinding,
  type PathPolicyOptions,
  type TicketKind,
} from "../src/gates/pathPolicy.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function createPolicyRepo(baseFiles: Record<string, string> = {}) {
  const cwd = initRepo("superman-path-policy-");
  directories.push(cwd);
  const write = (file: string, content: string) => {
    const full = join(cwd, file);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  const defaults: Record<string, string> = {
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
    ...baseFiles,
  };
  for (const [file, content] of Object.entries(defaults)) write(file, content);
  git(cwd, "add", "--all");
  git(cwd, "commit", "-qm", "approved base");
  const baseSha = git(cwd, "rev-parse", "HEAD");
  return {
    cwd,
    baseSha,
    write,
    checkout(branch: string) {
      git(cwd, "switch", "-q", "-C", branch, baseSha);
    },
    commit(message = "candidate"): string {
      git(cwd, "add", "--all");
      git(cwd, "commit", "-q", "--allow-empty", "-m", message);
      return git(cwd, "rev-parse", "HEAD");
    },
    evaluate(
      branch: string,
      candidateSha: string,
      extra: Partial<Omit<PathPolicyOptions, "cwd" | "baseSha" | "candidateSha" | "branch">> = {},
    ) {
      return evaluatePathPolicy({
        cwd,
        baseSha,
        candidateSha,
        branch,
        target: nodeHost(),
        ...extra,
      });
    },
  };
}

describe("classifyBranch", () => {
  test("classifies main, spec, spec lanes, legacy double-hyphen lanes, ticket, chore/skills, and chore/wiki", () => {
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
    expect(classifyBranch("spec/superman-v0--legacy", { baseSpecSlugs: ["superman-v0"] })).toEqual({
      kind: "spec",
      slug: "superman-v0",
      rawName: "superman-v0--legacy",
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

    expect(classifyBranch("chore/skills-sync", { baseSpecSlugs: [] })).toEqual({ kind: "chore", subtype: "skills" });
    expect(classifyBranch("chore/wiki-lint", { baseSpecSlugs: [] })).toEqual({ kind: "chore", subtype: "wiki" });
  });

  test("returns a single deterministic 1-line refusal for unrecognized branch forms", () => {
    for (const bad of [
      "",
      "feature/foo",
      "chore/other-1",
      "chore/skills-",
      "chore/wiki-",
      "spec/",
      "spec/-bad",
      "ticket/demo-0",
      "ticket/demo-1",
      "ticket/demo-00",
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
  });
});

describe("evaluatePathPolicy (unknown, main, spec, chore/skills, chore/wiki)", () => {
  test("unknown branch fails with one deterministic line and main reports n/a", async () => {
    const repo = createPolicyRepo();
    repo.checkout("feature/unrecognized");
    const head = repo.commit();
    const unknown = await repo.evaluate("feature/unrecognized", head);
    expect(unknown.status).toBe("fail");
    expect(unknown.classification.kind).toBe("unknown");
    expect(unknown.findings).toHaveLength(1);
    expect(unknown.findings[0].message).toMatch(/Unknown PR kind/u);

    const nightly = await repo.evaluate("main", repo.baseSha);
    expect(nightly.status).toBe("n/a");
    expect(nightly.findings).toEqual([]);
    expect(nightly.notes.join("\n")).toMatch(/n\/a/u);
  });

  test("spec branches and lanes allow planning, protected, SPEC_EXTRA, and regular knowledge; forbid src, test, and foreign specs", async () => {
    const repo = createPolicyRepo({
      "tsconfig.json": '{"extends":"./cfg/ts-base.json"}',
      "cfg/ts-base.json": "{}",
    });
    repo.checkout("spec/demo-lane");
    repo.write(".scratch/demo/notes.md", "ok\n");
    repo.write("GLOSSARY.md", "# Glossary\n");
    repo.write("CONTEXT.md", "# Context\n");
    repo.write("README.md", "# Readme\n");
    repo.write("WORKFLOW.md", "# Workflow\n");
    repo.write("AGENTS.md", "# Agents\n");
    repo.write("docs/agents/domain.md", "# Domain\n");
    repo.write("package.json", JSON.stringify({ name: "fixture", devDependencies: { vitest: "5.0.6" } }));
    repo.write("biome.json", '{"formatter":{"indentWidth":2}}\n');
    repo.write("cfg/ts-base.json", '{"compilerOptions":{}}\n');
    repo.write("wiki/note.md", "# Note\n");
    repo.write(".superman/vault/candidates/c.md", "# Candidate\n");
    repo.write("superman.ratchet.json", JSON.stringify({ mutationScore: 90, jscpdPct: 0 }));
    const okHead = repo.commit();
    const ok = await repo.evaluate("spec/demo-lane", okHead);
    expect(ok.status, JSON.stringify(ok.findings)).toBe("pass");
    expect(ok.classification).toEqual({ kind: "spec", slug: "demo", rawName: "demo-lane" });

    // Legacy double-hyphen lane forbids src, test, and foreign spec dir.
    repo.checkout("spec/demo--legacy");
    repo.write("src/forbidden.ts", "export const x = 1;\n");
    repo.write("test/forbidden.test.ts", "export const t = 1;\n");
    repo.write(".scratch/other/spec.md", "# Foreign\n");
    repo.write("sub/README.md", "# Nested readme not in root SPEC_EXTRA\n");
    const badHead = repo.commit();
    const bad = await repo.evaluate("spec/demo--legacy", badHead);
    expect(bad.status).toBe("fail");
    expect(bad.findings.map((f) => f.file)).toEqual(
      expect.arrayContaining(["src/forbidden.ts", "test/forbidden.test.ts", ".scratch/other/spec.md", "sub/README.md"]),
    );
  });

  test("chore/skills-* allows only lock, skills, plugin manifests/catalogs, and regular wiki/log.md", async () => {
    const repo = createPolicyRepo();
    repo.checkout("chore/skills-sync");
    repo.write("superman.lock.json", "{}\n");
    repo.write("skills/ship/SKILL.md", "# Ship\n");
    repo.write(".claude-plugin/marketplace.json", "{}\n");
    repo.write(".codex-plugin/plugin.json", "{}\n");
    repo.write(".agents/plugins/marketplace.json", "{}\n");
    repo.write("wiki/log.md", "# Log\nEntry\n");
    const ok = await repo.evaluate("chore/skills-sync", repo.commit());
    expect(ok.status, JSON.stringify(ok.findings)).toBe("pass");

    repo.write("src/code.ts", "export const c = 1;\n");
    repo.write("wiki/other.md", "# Not log\n");
    repo.write(".claude/settings.json", "{}\n");
    repo.write(".codex-plugin/extra.txt", "disallowed\n");
    repo.write(".agents/plugins/extra.txt", "disallowed\n");
    const bad = await repo.evaluate("chore/skills-sync", repo.commit());
    expect(bad.status).toBe("fail");
    expect(bad.findings.map((f) => f.file)).toEqual(
      expect.arrayContaining([
        "src/code.ts",
        "wiki/other.md",
        ".claude/settings.json",
        ".codex-plugin/extra.txt",
        ".agents/plugins/extra.txt",
      ]),
    );
  });

  test("chore/wiki-* allows only regular Markdown under wiki and candidates, refusing vault.json, raw, non-md, symlinks, and code", async () => {
    const repo = createPolicyRepo();
    repo.checkout("chore/wiki-refresh");
    repo.write("wiki/topic.md", "# Topic\n");
    repo.write(".superman/vault/candidates/new.md", "# Candidate\n");
    const ok = await repo.evaluate("chore/wiki-refresh", repo.commit());
    expect(ok.status, JSON.stringify(ok.findings)).toBe("pass");

    repo.write(".superman/vault/vault.json", '{"changed":true}\n');
    repo.write(".superman/vault/raw/source.md", "Modified raw\n");
    repo.write("wiki/data.json", "{}\n");
    repo.write("src/code.ts", "export const x = 1;\n");
    symlinkSync("../.superman/vault/vault.json", join(repo.cwd, "wiki/link.md"));
    const bad = await repo.evaluate("chore/wiki-refresh", repo.commit());
    expect(bad.status).toBe("fail");
    const files = bad.findings.map((f) => f.file);
    expect(files).toEqual(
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
  test("allows code, tests, regular knowledge, neutral package.json metadata, Status-only own ticket, brought ticket, and ratchet tightening", async () => {
    const repo = createPolicyRepo({
      "superman.ratchet.json": JSON.stringify({ mutationScore: 90, jscpdPct: 2, qualityInputsHash: "abc" }),
    });
    repo.checkout("ticket/demo-01");
    repo.write("src/app.ts", "export const app = 2;\n");
    repo.write("test/app.test.ts", "export const ok = true;\n");
    repo.write("wiki/note.md", "# Note\n");
    repo.write(".superman/vault/candidates/c.md", "# Candidate\n");
    repo.write(
      "package.json",
      JSON.stringify({
        name: "fixture",
        description: "updated",
        devDependencies: { vitest: "5.0.5", lefthook: "2.2.2" },
      }),
    );
    repo.write(".scratch/demo/issues/01-task.md", "# 01: Task\n\n**Status:** resolved\n\n**Kind:** behavior\n");
    repo.write("superman.ratchet.json", JSON.stringify({ mutationScore: 92, jscpdPct: 1, qualityInputsHash: "abc" }));
    const res = await repo.evaluate("ticket/demo-01", repo.commit(), {
      ticketKind: "behavior",
      ticketPath: ".scratch/demo/issues/01-task.md",
    });
    expect(res.status, JSON.stringify(res.findings)).toBe("pass");

    // Brought ticket file is allowed on its own ticket branch.
    repo.checkout("ticket/demo-02");
    repo.write(".scratch/demo/issues/02-fix.md", "# 02: Fix\n\n**Kind:** behavior\n");
    repo.write("src/app.ts", "export const app = 3;\n");
    const broughtRes = await repo.evaluate("ticket/demo-02", repo.commit(), {
      ticketKind: "behavior",
      ticketPath: ".scratch/demo/issues/02-fix.md",
      broughtTicket: true,
    });
    expect(broughtRes.status, JSON.stringify(broughtRes.findings)).toBe("pass");
  });

  test("refuses protected paths, effective config closure, protected package/config fields, ratchet regression, and non-Status ticket edits", async () => {
    const repo = createPolicyRepo({
      "tsconfig.json": '{"extends":"./cfg/base.json"}',
      "cfg/base.json": "{}",
      "data.json": JSON.stringify({ "a/b": { "c~d": 1 }, free: "ok" }),
      "superman.config.json": JSON.stringify({
        paths: { protected: ["custom/**"], protectedFields: [{ file: "data.json", pointers: ["/a~1b/c~0d"] }] },
      }),
      "superman.ratchet.json": JSON.stringify({ mutationScore: 90, jscpdPct: 2 }),
    });
    repo.checkout("ticket/demo-01");
    repo.write("biome.json", '{"changed":true}\n');
    repo.write("cfg/base.json", '{"compilerOptions":{}}\n');
    repo.write("custom/file.txt", "blocked\n");
    repo.write(".superman/vault/vault.json", '{"hack":true}\n');
    repo.write(".superman/vault/raw/source.md", "tampered\n");
    repo.write("lefthook.yml", "min_version: 2.2.2\n");
    repo.write("data.json", JSON.stringify({ "a/b": { "c~d": 2 }, free: "ok" }));
    repo.write(
      "package.json",
      JSON.stringify({ name: "fixture", devDependencies: { vitest: "5.0.6", lefthook: "2.2.2" } }),
    );
    repo.write("superman.ratchet.json", JSON.stringify({ mutationScore: 85, jscpdPct: 3 }));
    repo.write(".scratch/demo/issues/01-task.md", "# 01: Edited title\n\n**Status:** resolved\n\n**Kind:** behavior\n");
    repo.write(".scratch/demo/spec.md", "# Tampered spec\n");

    const res = await repo.evaluate("ticket/demo-01", repo.commit(), {
      ticketKind: "behavior",
      ticketPath: ".scratch/demo/issues/01-task.md",
    });
    expect(res.status).toBe("fail");
    const files = res.findings.map((f) => f.file);
    expect(files).toEqual(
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
  });

  test("enforces base-declared Kind: knowledge strictly (wiki/candidates/Status-only; refuses code, tests, ratchet, package.json, self-reclassification)", async () => {
    const repo = createPolicyRepo({
      ".scratch/demo/issues/01-task.md": "# 01: Docs\n\n**Status:** ready-for-agent\n\n**Kind:** knowledge\n",
      "superman.ratchet.json": JSON.stringify({ mutationScore: 90, jscpdPct: 2 }),
    });
    repo.checkout("ticket/demo-01");
    repo.write("wiki/note.md", "# Updated knowledge\n");
    repo.write(".superman/vault/candidates/c.md", "# Candidate\n");
    repo.write(".scratch/demo/issues/01-task.md", "# 01: Docs\n\n**Status:** resolved\n\n**Kind:** knowledge\n");
    const ok = await repo.evaluate("ticket/demo-01", repo.commit(), {
      ticketKind: "knowledge",
      ticketPath: ".scratch/demo/issues/01-task.md",
    });
    expect(ok.status, JSON.stringify(ok.findings)).toBe("pass");

    // Attempted code, test, ratchet tightening, package.json metadata, raw, lock, and self-reclassification fail!
    repo.write("src/app.ts", "export const app = 2;\n");
    repo.write("test/app.test.ts", "export const t = 1;\n");
    repo.write("superman.ratchet.json", JSON.stringify({ mutationScore: 95, jscpdPct: 1 }));
    repo.write(
      "package.json",
      JSON.stringify({
        name: "fixture",
        description: "sneaky",
        devDependencies: { vitest: "5.0.5", lefthook: "2.2.2" },
      }),
    );
    repo.write(".scratch/demo/issues/01-task.md", "# 01: Docs\n\n**Status:** resolved\n\n**Kind:** behavior\n");
    const bad = await repo.evaluate("ticket/demo-01", repo.commit(), {
      ticketKind: "knowledge",
      ticketPath: ".scratch/demo/issues/01-task.md",
    });
    expect(bad.status).toBe("fail");
    expect(bad.findings.map((f) => f.file)).toEqual(
      expect.arrayContaining([
        "src/app.ts",
        "test/app.test.ts",
        "superman.ratchet.json",
        "package.json",
        ".scratch/demo/issues/01-task.md",
      ]),
    );

    // Brought ticket cannot declare Kind: knowledge.
    const badBrought = await repo.evaluate("ticket/demo-01", repo.baseSha, {
      ticketKind: "knowledge",
      broughtTicket: true,
    });
    expect(badBrought.status).toBe("fail");
    expect(badBrought.findings[0].message).toMatch(/brought ticket cannot declare Kind: knowledge/u);
  });

  test("rejects NFC lowercase path collisions, case/Unicode aliases of protected paths, and non-regular modes", async () => {
    // Case alias of protected path (use names absent from base so case-insensitive APFS keeps exact spelling)
    const aliasRepo = createPolicyRepo();
    aliasRepo.checkout("ticket/demo-01");
    aliasRepo.write("BIOME.jsonc", "{}\n");
    aliasRepo.write("codeowners", "* @approver\n");
    const aliasRes = await aliasRepo.evaluate("ticket/demo-01", aliasRepo.commit());
    expect(aliasRes.status).toBe("fail");
    expect(aliasRes.findings.map((f) => f.message).join("\n")).toMatch(
      /Case\/Unicode alias of a protected policy path/u,
    );
    expect(aliasRes.findings.map((f) => f.file)).toEqual(expect.arrayContaining(["BIOME.jsonc", "codeowners"]));

    // NFC lowercase tree collision (README.md + readme.md in git index)
    const colRepo = createPolicyRepo();
    colRepo.checkout("ticket/demo-01");
    const blob = git(colRepo.cwd, "rev-parse", "HEAD:wiki/index.md");
    git(
      colRepo.cwd,
      "update-index",
      "--add",
      "--cacheinfo",
      `100644,${blob},README.md`,
      "--cacheinfo",
      `100644,${blob},readme.md`,
    );
    git(colRepo.cwd, "commit", "-qm", "collision");
    const colSha = git(colRepo.cwd, "rev-parse", "HEAD");
    const colRes = await colRepo.evaluate("ticket/demo-01", colSha);
    expect(colRes.status).toBe("fail");
    expect(colRes.findings.map((f) => f.message).join("\n")).toMatch(/Case\/Unicode path collision/u);

    // Non-regular mode (symlink) on protected path
    const linkRepo = createPolicyRepo();
    linkRepo.checkout("spec/demo");
    mkdirSync(join(linkRepo.cwd, ".github/workflows"), { recursive: true });
    symlinkSync("../../src/app.ts", join(linkRepo.cwd, ".github/workflows/ci.yml"));
    const linkRes = await linkRepo.evaluate("spec/demo", linkRepo.commit());
    expect(linkRes.status).toBe("fail");
    expect(linkRes.findings.map((f) => f.message).join("\n")).toMatch(/regular files/u);

    // Unreadable git revisions fail closed.
    const { host } = responderHost([]);
    const failRes = await evaluatePathPolicy({
      cwd: aliasRepo.cwd,
      baseSha: "base",
      candidateSha: "head",
      branch: "ticket/demo-01",
      target: host,
    });
    expect(failRes.status).toBe("fail");
  });

  test("covers template edge cases, custom config paths, malformed protectedFields, onlyStatusChanged, spec ratchet, main errors, and live repo", async () => {
    // Malformed spec/ticket templates and custom ticket template digit guards.
    expect(classifyBranch("spec/demo", { baseSpecSlugs: [], specTemplate: "spec/no-placeholder" }).kind).toBe(
      "unknown",
    );
    expect(classifyBranch("ticket/demo-01", { baseSpecSlugs: [], ticketTemplate: "ticket/bad" }).kind).toBe("unknown");
    expect(classifyBranch("work/demo/1", { baseSpecSlugs: [], ticketTemplate: "work/{slug}/{nn}" }).kind).toBe(
      "unknown",
    );
    expect(classifyBranch("work/demo/00", { baseSpecSlugs: [], ticketTemplate: "work/{slug}/{nn}" }).kind).toBe(
      "unknown",
    );

    // Custom config paths (glossary, whyAdrs, rules) on a spec branch + invalid ratchet JSON on spec branch.
    const specRepo = createPolicyRepo();
    specRepo.checkout("spec/demo");
    specRepo.write("docs/VOCAB.md", "# Vocab\n");
    specRepo.write("architecture/adrs/0001.md", "# ADR\n");
    specRepo.write(".rules/r1.ts", "export const r = 1;\n");
    specRepo.write("superman.ratchet.json", "{broken");
    const customConfig = {
      forge: { kind: "github", repo: "o/r", baseBranch: "main", requiredChecks: [] },
      identity: { approvers: ["a"], agent: { mode: "machine-user", login: "b" } },
      paths: {
        whyAdrs: "architecture/adrs",
        glossary: "docs/VOCAB.md",
        rules: ".rules",
        tests: ["test/**/*.test.ts"],
        testSupport: ["test/**"],
        protected: [],
        protectedFields: [],
      },
      gates: { typecheck: [], lint: [], test: [] },
    } as NonNullable<PathPolicyOptions["config"]>;
    const specBadRatchet = await specRepo.evaluate("spec/demo", specRepo.commit(), { config: customConfig });
    expect(specBadRatchet.status).toBe("fail");
    expect(specBadRatchet.findings.map((f: PathPolicyFinding) => f.file)).toEqual(["superman.ratchet.json"]);

    // Malformed superman.config.json protectedFields + invalid pointer reason formatting + explicit onlyStatusChanged.
    const badCfgRepo = createPolicyRepo({
      "superman.config.json": JSON.stringify({
        paths: { protectedFields: [{ file: "data.json", pointers: ["/~2"] }] },
      }),
      "data.json": "{}",
    });
    badCfgRepo.checkout("ticket/demo-01");
    badCfgRepo.write(".scratch/demo/issues/01-task.md", "# Changed\n");
    const kind: TicketKind = "behavior";
    const badPtr = await badCfgRepo.evaluate("ticket/demo-01", badCfgRepo.commit(), {
      ticketKind: kind,
      ticketPath: ".scratch/demo/issues/01-task.md",
      onlyStatusChanged: true,
    });
    expect(badPtr.status).toBe("fail");
    expect(badPtr.findings.map((f) => f.message).join("\n")).toMatch(/invalid \(invalid JSON pointer\)/u);

    for (const badConfigText of [
      "[]",
      '{"paths":{"protectedFields":"nope"}}',
      '{"paths":{"protectedFields":[{}]}}',
      '{"paths":{}}',
    ]) {
      const r = createPolicyRepo({ "superman.config.json": badConfigText });
      r.checkout("ticket/demo-01");
      const out = await r.evaluate("ticket/demo-01", r.commit());
      if (badConfigText === '{"paths":{}}') expect(out.status).toBe("pass");
      else expect(out.status, badConfigText).toBe("fail");
    }

    // Main branch with symlink under wiki still fails closed; symlinked package.json on ticket fails closed.
    const mainLink = createPolicyRepo();
    symlinkSync("../package.json", join(mainLink.cwd, "wiki/bad.md"));
    const mainHead = mainLink.commit();
    const mainRes = await mainLink.evaluate("main", mainHead);
    expect(mainRes.status).toBe("fail");

    const pkgLink = createPolicyRepo();
    pkgLink.checkout("ticket/demo-01");
    pkgLink.write("real-pkg.json", "{}");
    rmSync(join(pkgLink.cwd, "package.json"));
    symlinkSync("real-pkg.json", join(pkgLink.cwd, "package.json"));
    const pkgLinkRes = await pkgLink.evaluate("ticket/demo-01", pkgLink.commit());
    expect(pkgLinkRes.status).toBe("fail");
    expect(pkgLinkRes.findings.map((f) => f.message).join("\n")).toMatch(/regular files|non-regular/u);

    // Live repository self-check on main -> n/a with zero findings!
    const head = git(process.cwd(), "rev-parse", "HEAD");
    const live = await evaluatePathPolicy({
      cwd: process.cwd(),
      baseSha: head,
      candidateSha: head,
      branch: "main",
      target: { host: nodeHost() },
    });
    expect(live.status, JSON.stringify(live.findings)).toBe("n/a");
    expect(live.findings).toEqual([]);
  });
});
