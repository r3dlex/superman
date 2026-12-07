import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import { gen001AdrTemplate, gen001RulesTemplate } from "../src/templates/gen001.ts";
import { nodeHost } from "./support/execHost.ts";
import { APP_NOW, APP_PRIVATE_KEY, fakeAppHttp, VALID_CONFIG } from "./support/forgeFixture.ts";
import { git, initRepo } from "./support/git.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BOOTSTRAP = JSON.parse(readFileSync(join(REPO_ROOT, ".superman/ci/bootstrap.json"), "utf8")) as {
  tools: { archgate: string };
};

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeText(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function countLines(text: string): number {
  return text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
}

function readSkill(name: "ship" | "adr-rule"): string {
  const filePath = join(REPO_ROOT, "skills", name, "SKILL.md");
  expect(existsSync(filePath), `expected canonical overlay skill at skills/${name}/SKILL.md`).toBe(true);
  return readFileSync(filePath, "utf8");
}

function parseFrontmatter(text: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/u.exec(text);
  expect(match, "expected YAML frontmatter delimited by ---").not.toBeNull();
  const result: Record<string, string> = {};
  for (const line of (match?.[1] ?? "").split(/\r?\n/u)) {
    const entry = /^([A-Za-z0-9_-]+):\s*(.+)$/u.exec(line.trim());
    if (entry) result[entry[1] as string] = (entry[2] as string).trim();
  }
  return result;
}

function isNativeArchgate(candidate: string): boolean {
  if (!existsSync(candidate)) return false;
  try {
    const target = realpathSync(candidate);
    if (/\.(?:cjs|mjs|js)$/u.test(target)) return false;
    const fd = openSync(target, "r");
    try {
      const header = Buffer.alloc(2);
      const bytes = readSync(fd, header, 0, 2, 0);
      return bytes === 2 && header.toString("utf8") !== "#!";
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

function archgateEnv(isolatedHome: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: isolatedHome,
    TMPDIR: isolatedHome,
    ARCHGATE_TELEMETRY: "0",
    NO_COLOR: "1",
  };
}

function resolvePinnedArchgate(isolatedHome: string): string {
  const expected = BOOTSTRAP.tools.archgate;
  const binName = process.platform === "win32" ? "archgate.exe" : "archgate";
  const explicit = process.env.ARCHGATE_BIN;
  const pathCandidates = (process.env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, binName));
  if (process.env.HOME) pathCandidates.push(join(process.env.HOME, ".archgate", "bin", binName));
  const binary = explicit && existsSync(explicit) ? explicit : pathCandidates.find(isNativeArchgate);
  if (!binary) {
    throw new Error(`tool error: pinned archgate ${expected} binary unavailable on ARCHGATE_BIN or PATH`);
  }
  const probe = spawnSync(binary, ["--version"], {
    env: archgateEnv(isolatedHome),
    encoding: "utf8",
    timeout: 10_000,
  });
  if (probe.error || probe.signal || probe.status !== 0 || probe.stdout.trim() !== expected) {
    const detail = probe.error?.message ?? probe.signal ?? `${probe.stdout}${probe.stderr}`.trim();
    throw new Error(`tool error: pinned archgate ${expected} unavailable (${detail})`);
  }
  return binary;
}

type ArchgateRun = { status: number | null; stdout: string; stderr: string; output: string };

function runArchgate(cwd: string, args: string[]): ArchgateRun {
  const isolatedHome = makeTempDir("superman-archgate-home-");
  const binary = resolvePinnedArchgate(isolatedHome);
  const result = spawnSync(binary, args, {
    cwd,
    env: archgateEnv(isolatedHome),
    encoding: "utf8",
    timeout: 15_000,
  });
  if (result.error || result.signal) {
    const detail = result.error?.message ?? `killed by ${result.signal}`;
    throw new Error(`tool error: archgate failed (${detail})`);
  }
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: `${result.stdout}${result.stderr}`,
  };
}

function createSup004Fixture(): string {
  const root = initRepo("superman-sup004-");
  tempDirs.push(root);
  writeText(root, ".archgate/config.json", JSON.stringify({ domains: { superman: "SUP" }, strict: true }));
  writeText(root, "docs/adr/0007-overlay-context-budget.md", "# Fixture rationale\n");
  for (const suffix of ["md", "rules.ts"]) {
    const rel = `.archgate/adrs/SUP-004-skill-size.${suffix}`;
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    copyFileSync(join(REPO_ROOT, rel), join(root, rel));
  }
  return root;
}

function paddedSkill(name: string, totalLines: number, includeDisableFlag = true): string {
  const frontmatter = ["---", `name: ${name}`, "description: Fixture skill."];
  if (includeDisableFlag) frontmatter.push("disable-model-invocation: true");
  frontmatter.push("---");
  const bodyLines = Array.from({ length: totalLines - frontmatter.length }, () => "Step.");
  return `${[...frontmatter, ...bodyLines].join("\n")}\n`;
}

function textStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (text) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

type WalkthroughSpy = { host: ExecHost; ghCalls: string[][]; gitPushCalls: string[][] };

function answerWalkthroughGh(
  args: string[],
  expectedBranch: string,
  headSha: () => string,
  state: { createdPr: boolean },
): { stdout: string; code: number } {
  if (args[0] === "auth" && args[1] === "status") {
    return { stdout: "Logged in to github.com as r3dlex-superman-bot[bot]\n", code: 0 };
  }
  if (args[0] === "api" && args.at(-1)?.includes("/pulls?state=open")) {
    return { stdout: "[]\n", code: 0 };
  }
  if (args[0] === "pr" && args[1] === "create") {
    state.createdPr = true;
    return { stdout: "https://github.com/r3dlex/superman/pull/42\n", code: 0 };
  }
  if (args[0] === "pr" && args[1] === "view" && state.createdPr) {
    return {
      stdout: JSON.stringify({
        number: 42,
        url: "https://github.com/r3dlex/superman/pull/42",
        headRefOid: headSha(),
        isDraft: false,
        author: { login: "r3dlex-superman-bot[bot]" },
        headRefName: expectedBranch,
        headRepositoryOwner: { login: "r3dlex" },
      }),
      code: 0,
    };
  }
  return { stdout: "", code: 1 };
}

function walkthroughHost(expectedBranch: string, headSha: () => string): WalkthroughSpy {
  const real = nodeHost();
  const ghCalls: string[][] = [];
  const gitPushCalls: string[][] = [];
  const state = { createdPr: false };

  const fakeResult = (stdout: string, code: number) => ({
    pid: 1,
    stdout: textStream(stdout),
    stderr: textStream(""),
    status: Promise.resolve({ code, signal: null }),
    kill() {},
  });

  class Command {
    constructor(
      private readonly program: string,
      private readonly options: ConstructorParameters<ExecHost["Command"]>[1],
    ) {}
    spawn() {
      if (this.program === "gh") {
        ghCalls.push(this.options.args);
        const reply = answerWalkthroughGh(this.options.args, expectedBranch, headSha, state);
        return fakeResult(reply.stdout, reply.code);
      }
      if (this.program === "git" && this.options.args.includes("push")) {
        gitPushCalls.push(this.options.args);
        return fakeResult("", 0);
      }
      return new real.Command(this.program, this.options).spawn();
    }
  }

  return {
    ghCalls,
    gitPushCalls,
    host: { Command: Command as unknown as ExecHost["Command"], kill: real.kill, cwd: real.cwd },
  };
}

function setupTicketRepo(options: { withApprovedTicket: boolean }): {
  root: string;
  env: Record<string, string | undefined>;
} {
  const root = initRepo("superman-ship-walkthrough-");
  tempDirs.push(root);
  const keyPath = join(makeTempDir("superman-key-"), "app.pem");
  writeFileSync(keyPath, APP_PRIVATE_KEY);
  chmodSync(keyPath, 0o600);
  writeText(root, "superman.config.json", VALID_CONFIG);
  writeText(root, ".scratch/demo/spec.md", "# Demo Spec\n");
  if (options.withApprovedTicket) {
    writeText(
      root,
      ".scratch/demo/issues/01-feature.md",
      "# 01: Feature\n\n**Blocked by:** none\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    );
  }
  git(root, "add", "--all");
  git(root, "commit", "-q", "-m", "chore: seed base");
  git(root, "remote", "add", "origin", "https://github.com/r3dlex/superman.git");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  return {
    root,
    env: {
      PATH: process.env.PATH ?? "",
      SUPERMAN_APP_KEY_PATH: keyPath,
      ARCHGATE_TELEMETRY: "0",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  };
}

function addLinkedWorktree(root: string, branch: string): string {
  const worktreePath = join(makeTempDir("superman-wt-"), "branch");
  git(root, "worktree", "add", "-q", "-b", branch, worktreePath, "origin/main");
  return worktreePath;
}

const SAMPLE_WHY_DIR = "docs/architecture/adr";
const SAMPLE_ADR_MD = [
  "---",
  "id: SMP-001",
  "title: No console.log in product modules",
  "domain: sample",
  "rules: true",
  'files: ["src/**/*.ts"]',
  "---",
  "",
  `Source: ${SAMPLE_WHY_DIR}/0002-no-console-log.md`,
  "",
  "## Decision",
  "",
  "Product modules under `src/` must not call `console.log`.",
  "",
].join("\n");

const SAMPLE_ADR_RULE_TS = [
  '/// <reference path="../rules.d.ts" />',
  "export default {",
  "  rules: {",
  '    "no-console-log": {',
  '      description: "Product modules under src/ must not call console.log",',
  "      async check(ctx) {",
  "        for (const file of ctx.scopedFiles) {",
  "          const hits = await ctx.grep(file, /\\bconsole\\.log\\s*\\(/u);",
  "          for (const hit of hits) {",
  "            ctx.report.violation({",
  '              message: "console.log is forbidden in product modules",',
  "              file,",
  "              line: hit.line,",
  '              fix: "Return structured stdout/stderr text instead of calling console.log",',
  "            });",
  "          }",
  "        }",
  "      },",
  "    },",
  "  },",
  "} satisfies RuleSet;",
  "",
].join("\n");

function createSampleAdrRuleFixture(): string {
  const root = initRepo("superman-adr-rule-sample-");
  tempDirs.push(root);
  const config = JSON.parse(VALID_CONFIG) as { paths: { whyAdrs: string } };
  config.paths.whyAdrs = SAMPLE_WHY_DIR;
  writeText(root, "superman.config.json", `${JSON.stringify(config, null, 2)}\n`);
  writeText(
    root,
    ".archgate/config.json",
    JSON.stringify({ domains: { general: "GEN", sample: "SMP" }, strict: true }),
  );
  writeText(root, `${SAMPLE_WHY_DIR}/0001-record-decisions.md`, "---\nStatus: accepted\n---\n# Record decisions\n");
  writeText(root, ".archgate/adrs/GEN-001-adr-source.md", gen001AdrTemplate(SAMPLE_WHY_DIR));
  writeText(root, ".archgate/adrs/GEN-001-adr-source.rules.ts", gen001RulesTemplate(SAMPLE_WHY_DIR));
  writeText(
    root,
    `${SAMPLE_WHY_DIR}/0002-no-console-log.md`,
    "---\nStatus: accepted\n---\n\n# No console.log in product modules\n\nProduct modules return structured output instead of writing with console.log.\n",
  );
  writeText(root, ".archgate/adrs/SMP-001-no-console-log.md", SAMPLE_ADR_MD);
  writeText(root, ".archgate/adrs/SMP-001-no-console-log.rules.ts", SAMPLE_ADR_RULE_TS);
  return root;
}

test("ship and adr-rule exist under root skills/ within SUP-004 line budgets and user-invoked frontmatter", () => {
  const shipText = readSkill("ship");
  const adrRuleText = readSkill("adr-rule");
  const shipFm = parseFrontmatter(shipText);
  const adrFm = parseFrontmatter(adrRuleText);

  expect(shipFm.name).toBe("ship");
  expect(shipFm.description?.length).toBeGreaterThan(10);
  expect(shipFm["disable-model-invocation"]).toBe("true");
  expect(countLines(shipText)).toBeLessThanOrEqual(150);

  expect(adrFm.name).toBe("adr-rule");
  expect(adrFm.description?.length).toBeGreaterThan(10);
  expect(adrFm["disable-model-invocation"]).toBe("true");
  expect(countLines(adrRuleText)).toBeLessThanOrEqual(80);

  expect(countLines(shipText) + countLines(adrRuleText)).toBeLessThanOrEqual(470);

  const skillDirs = readdirSync(join(REPO_ROOT, "skills")).sort();
  expect(skillDirs).toEqual(["adr-rule", "ship"]);
});

test("pinned archgate SUP-004 passes on canonical skills/ and fails on 151-line or missing-flag fixtures", () => {
  readSkill("ship");
  readSkill("adr-rule");

  const passRoot = createSup004Fixture();
  cpSync(join(REPO_ROOT, "skills"), join(passRoot, "skills"), { recursive: true });
  const passRun = runArchgate(passRoot, ["check", "--adr", "SUP-004", "--strict", "--output", "json"]);
  expect(passRun.status, passRun.output).toBe(0);
  expect(JSON.parse(passRun.stdout)).toMatchObject({ pass: true, total: 1, passed: 1, failed: 0, errors: 0 });

  const oversizeShip = createSup004Fixture();
  writeText(oversizeShip, "skills/ship/SKILL.md", paddedSkill("ship", 151));
  const oversizeShipRun = runArchgate(oversizeShip, ["check", "--adr", "SUP-004", "--strict", "--output", "json"]);
  expect(oversizeShipRun.status, oversizeShipRun.output).toBe(1);
  expect(oversizeShipRun.output).toMatch(/ship has 151 lines; the budget is 150/u);

  const oversizeAdr = createSup004Fixture();
  writeText(oversizeAdr, "skills/adr-rule/SKILL.md", paddedSkill("adr-rule", 81));
  const oversizeAdrRun = runArchgate(oversizeAdr, ["check", "--adr", "SUP-004", "--strict", "--output", "json"]);
  expect(oversizeAdrRun.status, oversizeAdrRun.output).toBe(1);
  expect(oversizeAdrRun.output).toMatch(/adr-rule has 81 lines; the budget is 80/u);

  const missingFlag = createSup004Fixture();
  writeText(missingFlag, "skills/ship/SKILL.md", paddedSkill("ship", 10, false));
  const missingFlagRun = runArchgate(missingFlag, ["check", "--adr", "SUP-004", "--strict", "--output", "json"]);
  expect(missingFlagRun.status, missingFlagRun.output).toBe(1);
  expect(missingFlagRun.output).toMatch(/must set disable-model-invocation: true/u);
});

test("ship follows spec §6.1, preserves M7c handoff as not installed, and forbids bypasses and agent merge", () => {
  const ship = readSkill("ship");

  for (const required of [
    /superman doctor/u,
    /superman next/u,
    /superman claim/u,
    /brought ticket/iu,
    /worktree/iu,
    /archgate review-context --staged/u,
    /superman gate pre-commit/u,
    /superman pr open .*--draft/u,
    /wiki-ingest/u,
    /not installed/iu,
    /Status:\s*resolved/u,
    /only after (?:verified )?merge/iu,
    /Summary/u,
    /Evidence/u,
    /Merge Danger/u,
    /Rule conflict/u,
    /gh pr edit/u,
    /superman merge-ready/u,
    /--release/u,
    /(?:3|three)[×x]?\s*(?:times|failures|consecutive)/iu,
    /keeps? the claim visible|claim visible/iu,
  ]) {
    expect(ship).toMatch(required);
  }

  expect(ship).toMatch(/never.*red commit|no red commit|green[- ]only commit/iu);
  expect(ship).toMatch(/never.*(?:--no-verify|bypass.*hook)|hook bypass/iu);
  expect(ship).toMatch(/never.*(?:write|edit).*status.*directly to.*main|direct.*main.*status/iu);
  expect(ship).toMatch(/never approve.*never merge|never approve or merge/iu);
  expect(ship).not.toMatch(/git commit[^\n]*--no-verify/u);
  expect(ship).not.toMatch(/gh pr (?:review --approve|merge)/u);
  expect(ship).not.toMatch(/report wiki[- ]ingest(?:ion)? as completed/iu);
});

function commitGreenFeatureSlice(worktree: string): void {
  writeText(worktree, "src/feature.ts", "export const answer = () => 42;\n");
  writeText(
    worktree,
    "test/feature.test.ts",
    "import { answer } from '../src/feature.ts';\nif (answer() !== 42) throw new Error('red');\n",
  );
  writeText(
    worktree,
    ".scratch/demo/issues/01-feature.md",
    "# 01: Feature\n\n**Blocked by:** none\n\n**Status:** resolved\n\n**Kind:** behavior\n",
  );
  git(worktree, "add", "--all");
  git(worktree, "commit", "-q", "-m", "feat: green-only TDD slice for ticket 01");
}

test("walking ship against a claimed ticket fixture and linked worktree keeps claim on conflict and releases post-merge", async () => {
  readSkill("ship");
  const { root, env } = setupTicketRepo({ withApprovedTicket: true });
  const worktree = addLinkedWorktree(root, "ticket/demo-01");
  const spy = walkthroughHost("ticket/demo-01", () => git(worktree, "rev-parse", "HEAD"));
  const { http } = fakeAppHttp();
  const baseOpts = { cwd: root, host: spy.host, env, http, now: () => APP_NOW };
  const wtOpts = { ...baseOpts, cwd: worktree };

  const nextResult = await run(["next"], baseOpts);
  expect(nextResult.code, nextResult.stderr).toBe(0);
  expect(nextResult.stdout).toContain("01 .scratch/demo/issues/01-feature.md");

  const claimResult = await run(["claim", "01"], baseOpts);
  expect(claimResult.code, claimResult.stderr).toBe(0);
  const claimFile = join(root, ".git", "superman", "claims", "demo--01.json");
  expect(existsSync(claimFile)).toBe(true);

  const conflict = await run(["claim", "01"], wtOpts);
  expect(conflict.code).toBe(1);
  expect(existsSync(claimFile)).toBe(true);

  commitGreenFeatureSlice(worktree);
  expect(git(worktree, "show", "origin/main:.scratch/demo/issues/01-feature.md")).toContain(
    "**Status:** ready-for-agent",
  );

  const openResult = await run(["pr", "open", "01"], wtOpts);
  expect(openResult.code, openResult.stderr).toBe(0);
  expect(openResult.stdout).toContain("r3dlex/superman#42");
  expect(spy.gitPushCalls).toHaveLength(1);
  const createCall = spy.ghCalls.find((args) => args[0] === "pr" && args[1] === "create");
  expect(createCall?.[createCall.indexOf("--body") + 1]).toContain("**Status:** resolved");
  expect(spy.ghCalls.some((args) => args[0] === "pr" && (args[1] === "review" || args[1] === "merge"))).toBe(false);
  expect(existsSync(claimFile)).toBe(true);

  const releaseResult = await run(["claim", "01", "--release"], wtOpts);
  expect(releaseResult.code, releaseResult.stderr).toBe(0);
  expect(existsSync(claimFile)).toBe(false);
});

test("walking ship with a brought ticket takes the ticket from the PR head in a linked worktree without next", async () => {
  readSkill("ship");
  const { root, env } = setupTicketRepo({ withApprovedTicket: false });
  const worktree = addLinkedWorktree(root, "ticket/demo-02");
  const spy = walkthroughHost("ticket/demo-02", () => git(worktree, "rev-parse", "HEAD"));
  const { http } = fakeAppHttp();
  const baseOpts = { cwd: root, host: spy.host, env, http, now: () => APP_NOW };
  const wtOpts = { ...baseOpts, cwd: worktree };

  const nextResult = await run(["next"], baseOpts);
  expect(nextResult.code, nextResult.stderr).toBe(0);
  expect(nextResult.stdout).toContain("no eligible tickets");

  const claimResult = await run(["claim", "02"], wtOpts);
  expect(claimResult.code, claimResult.stderr).toBe(0);
  const claimPath = join(root, ".git", "superman", "claims", "02.json");
  expect(JSON.parse(readFileSync(claimPath, "utf8"))).toMatchObject({ number: 2, brought: true });

  writeText(
    worktree,
    ".scratch/demo/issues/02-bugfix.md",
    "# 02: Brought bugfix\n\n**Blocked by:** none\n\n**Status:** resolved\n\n**Kind:** behavior\n",
  );
  writeText(worktree, "src/fix.ts", "export const fixed = true;\n");
  git(worktree, "add", "--all");
  git(worktree, "commit", "-q", "-m", "fix: green-only fix bringing ticket 02");

  const openResult = await run(["pr", "open", "02"], wtOpts);
  expect(openResult.code, openResult.stderr).toBe(0);
  expect(openResult.stdout).toContain("r3dlex/superman#42");
  const createCall = spy.ghCalls.find((args) => args[0] === "pr" && args[1] === "create");
  expect(createCall?.[createCall.indexOf("--title") + 1]).toBe("02: Brought bugfix");
});

test("both overlay skills reference Pocock skills by installed names and copy zero Pocock text", () => {
  const ship = readSkill("ship");
  const adrRule = readSkill("adr-rule");

  for (const name of ["implement", "tdd", "code-review", "pr"]) {
    expect(ship).toMatch(new RegExp(`\\b${name}\\b`, "u"));
  }
  expect(ship).not.toMatch(/implement-spec/u);
  expect(adrRule).toMatch(/\bdomain-modeling\b/u);
  expect(adrRule).toMatch(/\bpr\b/u);

  const upstreamSnippets = [
    "Test only at pre-agreed seams.",
    "Work in **vertical slices** instead",
    "Two-axis review of the diff between `HEAD` and a fixed point",
    "Both axes run as **parallel sub-agents**",
    "Screenshots are S-tier",
    "You can walk back through two-way doors, but not one-way doors.",
    'Call the Skill tool with "tdd" where possible',
    'Once done, call the Skill tool with "code-review" to review the work.',
  ];
  for (const snippet of upstreamSnippets) {
    expect(ship).not.toContain(snippet);
    expect(adrRule).not.toContain(snippet);
  }
});

test("adr-rule uses configured local why-ADR paths and proves a sample rule fails before and passes after", () => {
  const adrRule = readSkill("adr-rule");
  expect(adrRule).toMatch(/paths\.whyAdrs/u);
  expect(adrRule).toMatch(/spec\/\*/u);
  expect(adrRule).toMatch(/not enforceable/iu);
  expect(adrRule).toMatch(/archgate adr create/u);
  expect(adrRule).toMatch(/Source:/u);
  expect(adrRule).toMatch(/archgate check --adr/u);

  const sampleRoot = createSampleAdrRuleFixture();
  writeText(sampleRoot, "src/sample.ts", 'export function greet(): void { console.log("hi"); }\n');
  const before = runArchgate(sampleRoot, ["check", "--adr", "SMP-001", "--strict", "--output", "json"]);
  expect(before.status, before.output).toBe(1);
  const beforeReport = JSON.parse(before.stdout) as {
    pass: boolean;
    failed: number;
    errors: number;
    results: {
      adrId: string;
      ruleId: string;
      violations: { message: string; file: string; line: number; fix?: string }[];
    }[];
  };
  expect(beforeReport).toMatchObject({ pass: false, failed: 1, errors: 1 });
  expect(beforeReport.results[0]).toMatchObject({ adrId: "SMP-001", ruleId: "no-console-log" });
  expect(beforeReport.results[0]?.violations[0]).toMatchObject({
    message: "console.log is forbidden in product modules",
    file: "src/sample.ts",
    line: 1,
  });
  expect(beforeReport.results[0]?.violations[0]?.fix).toBeTruthy();

  writeText(sampleRoot, "src/sample.ts", 'export function greet(): string { return "hi"; }\n');
  const after = runArchgate(sampleRoot, ["check", "--strict", "--output", "json"]);
  expect(after.status, after.output).toBe(0);
  expect(JSON.parse(after.stdout)).toMatchObject({ pass: true, total: 2, passed: 2, failed: 0, errors: 0 });
});

test("WORKFLOW.md replaces today-steps taken over by ship and adr-rule while retaining bootstrap pre-pr and ci", () => {
  const workflow = readFileSync(join(REPO_ROOT, "WORKFLOW.md"), "utf8");
  const statusLine = workflow.split("\n").find((line) => line.startsWith("**Status.**")) ?? "";
  expect(statusLine).toContain("`ship`");
  expect(statusLine).toContain("`adr-rule`");

  const bugfixStart = workflow.indexOf("### Bugfix");
  const changeStart = workflow.indexOf("### Change request");
  const workflowsStart = workflow.indexOf("## The workflows");
  expect(bugfixStart).toBeGreaterThan(-1);
  expect(changeStart).toBeGreaterThan(bugfixStart);
  expect(workflowsStart).toBeGreaterThan(changeStart);

  const bugfixSection = workflow.slice(bugfixStart, changeStart);
  const bugfixToday = bugfixSection.slice(0, bugfixSection.indexOf("With superman"));
  expect(bugfixToday).toMatch(/\bship\b/u);
  expect(bugfixToday).toContain("pre-pr");
  expect(bugfixSection).toContain("With superman");

  const changeSection = workflow.slice(changeStart, workflowsStart);
  const changeToday = changeSection.slice(0, changeSection.indexOf("With superman"));
  expect(changeToday).toMatch(/\badr-rule\b/u);
  expect(changeToday).toMatch(/\bship\b/u);
  expect(changeToday).toContain("pre-pr");
  expect(changeSection).toContain("With superman");
});
