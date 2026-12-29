import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { type DirectGateContext, runG1Archgate } from "../src/gates/directGates.ts";
import { runStageGate } from "../src/gates/gateRunner.ts";
import { preCommit } from "../src/gates/preCommit.ts";
import { configTemplate } from "../src/templates/config.ts";
import { findArchgateNpmShim } from "../src/toolEnv.ts";
import { affectedTestConfig, cleanAffectedEnv } from "./support/affectedEnv.ts";
import { nodeHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const PINNED_ARCHGATE = (
  JSON.parse(readFileSync(new URL("../.superman/ci/bootstrap.json", import.meta.url), "utf8")) as {
    tools: { archgate: string };
  }
).tools.archgate;

const TOOL_ASSETS = new URL("../.superman/ci/tool-assets.json", import.meta.url);

const directories: string[] = [];

afterAll(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function nativeArchgate(): string {
  const searched = [...(process.env.PATH ?? "").split(delimiter), join(homedir(), ".archgate", "bin")];
  const candidates = [process.env.ARCHGATE_BIN?.trim(), ...searched.map((directory) => join(directory, "archgate"))];
  const native = candidates.find((path) => path && existsSync(path) && !findArchgateNpmShim(path, undefined, "/"));
  if (!native) throw new Error("tool error: no native archgate on ARCHGATE_BIN, PATH or in ~/.archgate/bin");
  return native;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content, "utf8");
  }
}

function adrForbidding(word: string, id: string, scope: { files: string; reads: string }): Record<string, string> {
  return {
    [`.archgate/adrs/${id}-fixture.md`]: `---\nid: ${id}\ntitle: No ${word}\ndomain: fixture\nrules: true\nfiles: ["${scope.files}"]\n---\n\nNo file says ${word}.\n`,
    [`.archgate/adrs/${id}-fixture.rules.ts`]: `/// <reference path="../rules.d.ts" />

export default {
  rules: {
    "no-${word}": {
      description: "No file says ${word}",
      async check(ctx) {
        for (const file of await ctx.glob("${scope.reads}")) {
          for (const hit of await ctx.grep(file, /${word}/u)) {
            ctx.report.violation({ message: "${id} forbids ${word}", file, line: hit.line });
          }
        }
      },
    },
  },
} satisfies RuleSet;
`,
  };
}

const TWO_RULES = {
  ".gitignore": ".archgate/rules.d.ts\nignored/\n",
  ".archgate/config.json": '{"domains":{"fixture":"FIX"},"baseBranch":"origin/main","strict":true}\n',
  ...adrForbidding("typo", "FIX-001", { files: "**", reads: "docs/**" }),
  ...adrForbidding("breach", "FIX-002", { files: ".archgate/adrs/*.rules.ts", reads: "docs/**" }),
  "docs/note.txt": "nothing wrong here\n",
  "src/a.ts": "export const breach = 1;\n",
};
const ONE_VIOLATION = {
  status: "fail",
  kind: "failed-command",
  reason: "G1: archgate check --strict reported pass=false, totalViolations=2",
};
const BREACH_IN_DOCS = { "docs/note.txt": "a breach\n" };
const RULE_OVER_SOURCE = adrForbidding("breach", "FIX-003", { files: "src/**", reads: "src/**" });

function repoWithTwoRules(): string {
  const root = initRepo("superman-archgate-rules-");
  directories.push(root);
  writeFiles(root, TWO_RULES);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "two rules hold");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  return root;
}

function commitFiles(root: string, files: Record<string, string>): void {
  writeFiles(root, files);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "the change under test");
}

function runG1(root: string, overrides: Partial<DirectGateContext> = {}) {
  return runG1Archgate({
    root,
    scanRoot: root,
    baseSha: "HEAD^",
    stage: "ci",
    leg: "darwin-arm64",
    host: nodeHost(),
    env: cleanAffectedEnv({ ARCHGATE_BIN: nativeArchgate() }),
    now: () => new Date("2026-12-22T12:00:00.000Z"),
    tools: { archgate: PINNED_ARCHGATE },
    g11Delegations: [],
    gateDeclarations: [],
    ...overrides,
  });
}

describe("G1 with the real Archgate", () => {
  test("a commit that adds a rule which an unchanged file breaks fails G1", async () => {
    const root = repoWithTwoRules();
    commitFiles(root, RULE_OVER_SOURCE);

    expect(await runG1(root)).toMatchObject(ONE_VIOLATION);
  });

  test("a commit that changes only a file which a rule reads outside its ADR's globs fails G1", async () => {
    const root = repoWithTwoRules();
    commitFiles(root, BREACH_IN_DOCS);

    expect(await runG1(root)).toMatchObject(ONE_VIOLATION);
  });

  test("a commit that breaks no rule passes G1 with the number of rules in the repository", async () => {
    const root = repoWithTwoRules();
    commitFiles(root, { "docs/note.txt": "still nothing wrong here\n" });

    expect(await runG1(root)).toEqual({
      gate: "G1",
      status: "pass",
      toolVersion: PINNED_ARCHGATE,
      evidence: { rulesRun: 2 },
    });
  });

  test("an ADR that promises rules while its rules file holds none fails G1", async () => {
    const root = repoWithTwoRules();
    commitFiles(root, {
      ".archgate/adrs/FIX-002-fixture.rules.ts":
        '/// <reference path="../rules.d.ts" />\n\nexport default { rules: {} } satisfies RuleSet;\n',
    });

    expect(await runG1(root)).toMatchObject({
      status: "fail",
      kind: "incomplete-report",
      reason: "G1: archgate did not run the rules of FIX-002",
    });
  });

  test("a broken rule in a copy without Git fails G1 when the copy stands in an ignored folder of the checkout", async () => {
    const root = repoWithTwoRules();
    commitFiles(root, BREACH_IN_DOCS);
    const copy = join(root, "ignored", "copy");
    writeFiles(copy, { ...TWO_RULES, ...BREACH_IN_DOCS });

    expect(await runG1(root, { scanRoot: copy })).toMatchObject(ONE_VIOLATION);
  });

  test("a broken rule in a copy without Git fails G1 when the caller's GIT_DIR names the checkout at another commit", async () => {
    const root = repoWithTwoRules();
    commitFiles(root, BREACH_IN_DOCS);
    git(root, "checkout", "-q", "--detach", "origin/main");
    const copy = mkdtempSync(join(tmpdir(), "superman-archgate-copy-"));
    directories.push(copy);
    writeFiles(copy, { ...TWO_RULES, ...BREACH_IN_DOCS });
    const env = cleanAffectedEnv({ ARCHGATE_BIN: nativeArchgate(), GIT_DIR: join(root, ".git") });

    expect(await runG1(root, { scanRoot: copy, env })).toMatchObject(ONE_VIOLATION);
  });

  test("a rule that throws fails G1 as an incomplete report naming the rule and Archgate's error", async () => {
    const root = repoWithTwoRules();
    commitFiles(root, {
      ".archgate/adrs/FIX-002-fixture.rules.ts": `/// <reference path="../rules.d.ts" />

export default {
  rules: {
    "no-breach": {
      description: "No file says breach",
      async check() {
        throw new Error("rule exploded");
      },
    },
  },
} satisfies RuleSet;
`,
    });

    expect(await runG1(root)).toEqual({
      gate: "G1",
      status: "fail",
      kind: "incomplete-report",
      reason: "G1: archgate did not finish FIX-002/no-breach: rule exploded",
      toolVersion: PINNED_ARCHGATE,
    });
  });
});

describe("a whole stage with the real Archgate", () => {
  function repoWithRuleOnBranch(): { root: string; baseSha: string; headSha: string } {
    const root = repoWithTwoRules();
    commitFiles(root, {
      "superman.config.json": configTemplate({
        repoKind: "ts",
        repo: "acme/widgets",
        approver: "octo",
        appId: 42,
        appSlug: "acme-agent",
        requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
      }),
      ".superman/ci/tool-assets.json": readFileSync(TOOL_ASSETS, "utf8"),
    });
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    const baseSha = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "-qb", "spec/demo-rule");
    commitFiles(root, RULE_OVER_SOURCE);
    return { root, baseSha, headSha: git(root, "rev-parse", "HEAD") };
  }

  function g1Of(outcome: { receipt?: string }): unknown {
    const receipt = JSON.parse(readFileSync(outcome.receipt as string, "utf8")) as { results: { gate: string }[] };
    return receipt.results.find(({ gate }) => gate === "G1");
  }

  test("gate ci fails G1 on the merge commit of a pull request that adds a rule which main breaks", async () => {
    const { root, baseSha, headSha } = repoWithRuleOnBranch();
    git(root, "checkout", "-q", "--detach", baseSha);
    git(root, "merge", "-q", "--no-ff", "--no-edit", headSha);
    const mergeSha = git(root, "rev-parse", "HEAD");
    const events = mkdtempSync(join(tmpdir(), "superman-archgate-event-"));
    directories.push(events);
    const pullRequest = {
      head: { sha: headSha, ref: "spec/demo-rule" },
      base: { sha: baseSha },
      merge_commit_sha: mergeSha,
    };
    writeFiles(events, { "event.json": JSON.stringify({ pull_request: pullRequest }) });

    const outcome = await runStageGate({
      cwd: root,
      stage: "ci",
      gate: "G1",
      host: nodeHost(),
      env: cleanAffectedEnv({
        ARCHGATE_BIN: nativeArchgate(),
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: join(events, "event.json"),
        GITHUB_SHA: mergeSha,
        HEAD_REF: "spec/demo-rule",
      }),
    });

    expect(outcome.code).toBe(1);
    expect(g1Of(outcome)).toMatchObject(ONE_VIOLATION);
  });

  test("gate pre-pr fails G1 on a broken new rule when TMPDIR is an ignored folder of the checkout", async () => {
    const { root } = repoWithRuleOnBranch();
    const temporary = join(root, "ignored");
    mkdirSync(temporary);

    const outcome = await runStageGate({
      cwd: root,
      stage: "pre-pr",
      gate: "G1",
      host: nodeHost(),
      env: cleanAffectedEnv({ ARCHGATE_BIN: nativeArchgate(), TMPDIR: temporary }),
    });

    expect(outcome.code).toBe(1);
    expect(g1Of(outcome)).toMatchObject(ONE_VIOLATION);
  });
});

describe("gate pre-commit with the real Archgate and the real Biome", () => {
  const BIOME = join(import.meta.dirname, "..", "node_modules", ".bin", "biome");
  const BREAKS_RULE_AND_FORMAT = "export const breach=1";

  function repoWithCleanFileStaged(): string {
    const root = initRepo("superman-staged-index-");
    directories.push(root);
    const template = affectedTestConfig({ enabled: false });
    const gates = {
      ...template.gates,
      typecheck: ["true"],
      test: ["true"],
      testRelated: ["true"],
      lint: [BIOME, "ci"],
      lintStaged: [BIOME, "check", "--staged", "--no-errors-on-unmatched"],
      knip: { enabled: false },
      jscpd: { enabled: false },
      comments: { enabled: false },
      archgate: { strict: true },
    };
    writeFiles(root, {
      ".gitignore": ".archgate/rules.d.ts\n",
      ".archgate/config.json": TWO_RULES[".archgate/config.json"],
      ...adrForbidding("breach", "FIX-001", { files: "docs/**", reads: "docs/**" }),
      ".scratch/demo/spec.md": "# Demo\n",
      ".scratch/demo/issues/01-demo.md":
        "# 01: Demo\n\n**Kind:** behavior\n**Status:** ready-for-agent\n**Blocked by:** none\n",
      "superman.config.json": `${JSON.stringify({ ...template, gates }, null, 2)}\n`,
      "biome.json": JSON.stringify({ vcs: { enabled: true, clientKind: "git" } }),
      "src/clean.ts": "export const clean = 1;\n",
    });
    git(root, "add", "-A");
    git(root, "commit", "-qm", "the rule holds");
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(root, "checkout", "-qb", "ticket/demo-01");
    writeFiles(root, { "src/clean.ts": "export const clean = 2;\n", "docs/bad.ts": BREAKS_RULE_AND_FORMAT });
    git(root, "add", "src/clean.ts");
    return root;
  }

  async function failedGates(root: string, gitDir: string, named: Record<string, string>): Promise<string[]> {
    const env = cleanAffectedEnv({ ARCHGATE_BIN: nativeArchgate(), ...named });
    await preCommit(root, { host: nodeHost(), env });
    const receipts = join(gitDir, "superman", "receipts");
    const [receipt] = readdirSync(receipts);
    const { results } = JSON.parse(readFileSync(join(receipts, receipt), "utf8")) as {
      results: { gate: string; status: string }[];
    };
    return results.filter(({ status }) => status === "fail").map(({ gate }) => gate);
  }

  test("both pass when the index of the running commit holds only a clean file", async () => {
    const root = repoWithCleanFileStaged();

    expect(await failedGates(root, join(root, ".git"), {})).toEqual([]);
  });

  test("both fail on a file that only the index named by GIT_INDEX_FILE holds", async () => {
    const root = repoWithCleanFileStaged();
    const gitDir = join(root, ".git");
    const ordinaryIndex = join(gitDir, "index");
    const cleanIndex = join(gitDir, "index-with-clean-file");
    const indexOfCommit = join(gitDir, "index-of-the-running-commit");
    copyFileSync(ordinaryIndex, cleanIndex);
    git(root, "add", "docs/bad.ts");
    renameSync(ordinaryIndex, indexOfCommit);
    renameSync(cleanIndex, ordinaryIndex);

    expect(await failedGates(root, gitDir, { GIT_INDEX_FILE: indexOfCommit })).toEqual(["G1", "G10"]);
  });

  test("both fail in a checkout without .git whose Git directory only GIT_DIR names", async () => {
    const root = repoWithCleanFileStaged();
    git(root, "add", "docs/bad.ts");
    const elsewhere = mkdtempSync(join(tmpdir(), "superman-git-directory-"));
    directories.push(elsewhere);
    const gitDir = join(elsewhere, "repository.git");
    renameSync(join(root, ".git"), gitDir);

    const named = { GIT_DIR: gitDir, GIT_INDEX_FILE: join(gitDir, "index") };
    expect(await failedGates(root, gitDir, named)).toEqual(["G1", "G10"]);
  });
});
