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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { run } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import { gen001AdrTemplate, gen001RulesTemplate } from "../src/templates/gen001.ts";
import { nodeHost } from "./support/execHost.ts";
import { APP_NOW, APP_PRIVATE_KEY, fakeAppHttp, VALID_CONFIG } from "./support/forgeFixture.ts";
import { createDelayedExecutable, git, initRepo, readRecordedPidDead } from "./support/git.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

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

const ARCHGATE_VERSION_PROBE_TIMEOUT_MS = 120_000;
const ARCHGATE_CHECK_TIMEOUT_MS = 300_000;

function execArchgateSync(
  binary: string,
  args: readonly string[],
  options: { cwd?: string; isolatedHome: string; timeoutMs: number },
) {
  return spawnSync(binary, [...args], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: archgateEnv(options.isolatedHome),
    encoding: "utf8",
    timeout: options.timeoutMs,
    killSignal: "SIGKILL",
  });
}

function resolvePinnedArchgate(
  isolatedHome: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { timeoutMs?: number } = {},
): string {
  const expected = BOOTSTRAP.tools.archgate;
  const binName = process.platform === "win32" ? "archgate.exe" : "archgate";
  const explicit = env.ARCHGATE_BIN?.trim();
  const pathCandidates = (env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, binName));
  if (env.HOME) pathCandidates.push(join(env.HOME, ".archgate", "bin", binName));
  const binary = explicit && isNativeArchgate(explicit) ? explicit : pathCandidates.find(isNativeArchgate);
  if (!binary) {
    throw new Error(`tool error: pinned archgate ${expected} binary unavailable on ARCHGATE_BIN or PATH`);
  }
  const probe = execArchgateSync(binary, ["--version"], {
    isolatedHome,
    timeoutMs: options.timeoutMs ?? ARCHGATE_VERSION_PROBE_TIMEOUT_MS,
  });
  if (probe.error || probe.signal || probe.status !== 0 || probe.stdout.trim() !== expected) {
    const detail = probe.error?.message ?? probe.signal ?? `${probe.stdout}${probe.stderr}`.trim();
    throw new Error(`tool error: pinned archgate ${expected} unavailable (${detail})`);
  }
  return binary;
}

type ArchgateRun = { status: number | null; stdout: string; stderr: string; output: string };

function runArchgate(cwd: string, args: string[], options: { binary?: string; timeoutMs?: number } = {}): ArchgateRun {
  const isolatedHome = makeTempDir("superman-archgate-home-");
  const binary = options.binary ?? resolvePinnedArchgate(isolatedHome);
  const result = execArchgateSync(binary, args, {
    cwd,
    isolatedHome,
    timeoutMs: options.timeoutMs ?? ARCHGATE_CHECK_TIMEOUT_MS,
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

type WalkthroughForge = {
  host: ExecHost;
  pushedBranches: Set<string>;
  openedPrs: number[];
  prTitle?: string;
  prBody?: string;
  prHeadSha?: string;
  approvedOrMerged: boolean;
  editedOrCommented: boolean;
};

function answerWalkthroughGh(
  args: string[],
  expectedBranch: string,
  headSha: () => string,
  forge: WalkthroughForge,
): { stdout: string; code: number } {
  if (args[0] === "pr" && (args[1] === "review" || args[1] === "merge")) {
    forge.approvedOrMerged = true;
    return { stdout: "", code: 1 };
  }
  if (args[0] === "pr" && (args[1] === "edit" || args[1] === "comment")) {
    forge.editedOrCommented = true;
    return { stdout: "", code: 1 };
  }
  const createdPr = forge.openedPrs.length > 0;
  if (args[0] === "api" && args.at(-1)?.includes("/pulls?state=open")) {
    if (!createdPr) return { stdout: "[]\n", code: 0 };
    return {
      stdout: `${JSON.stringify([
        {
          number: 42,
          draft: false,
          user: { login: "r3dlex-superman-bot[bot]" },
          head: { ref: expectedBranch, repo: { owner: { login: "r3dlex" } } },
        },
      ])}\n`,
      code: 0,
    };
  }
  if (args[0] === "pr" && args[1] === "create") {
    forge.openedPrs.push(42);
    forge.prTitle = args[args.indexOf("--title") + 1];
    forge.prBody = args[args.indexOf("--body") + 1];
    forge.prHeadSha = headSha();
    return { stdout: "https://github.com/r3dlex/superman/pull/42\n", code: 0 };
  }
  if (args[0] === "pr" && args[1] === "view" && createdPr) {
    const currentHead = headSha();
    forge.prHeadSha = currentHead;
    return {
      stdout: JSON.stringify({
        number: 42,
        url: "https://github.com/r3dlex/superman/pull/42",
        headRefOid: currentHead,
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

function walkthroughHost(expectedBranch: string, headSha: () => string): WalkthroughForge {
  const real = nodeHost();
  const forge: WalkthroughForge = {
    host: real,
    pushedBranches: new Set<string>(),
    openedPrs: [],
    approvedOrMerged: false,
    editedOrCommented: false,
  };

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
        const reply = answerWalkthroughGh(this.options.args, expectedBranch, headSha, forge);
        return fakeResult(reply.stdout, reply.code);
      }
      if (this.program === "git" && this.options.args.includes("push")) {
        const refspec = this.options.args.at(-1) ?? "";
        const targetBranch = refspec.includes(":") ? (refspec.split(":")[1] ?? refspec) : refspec;
        forge.pushedBranches.add(targetBranch);
        return fakeResult("", 0);
      }
      return new real.Command(this.program, this.options).spawn();
    }
  }

  forge.host = { Command: Command as unknown as ExecHost["Command"], kill: real.kill, cwd: real.cwd };
  return forge;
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
  expect(skillDirs).toContain("ship");
  expect(skillDirs).toContain("adr-rule");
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

test("ship skill defines the required ticket workflow commands, worktree handling, and uninstalled wiki-ingest boundary", () => {
  const ship = readSkill("ship");

  for (const required of [
    /superman doctor/u,
    /superman next/u,
    /superman claim/u,
    /brought ticket/iu,
    /\.scratch\/<spec-slug>\/issues\/<NN>-<ticket-slug>\.md/u,
    /100644/u,
    /no edits to any other `\.scratch\/` file|leaving every other `\.scratch\/` file untouched/iu,
    /worktree/iu,
    /archgate review-context --staged/u,
    /superman gate pre-commit/u,
    /superman gate pre-pr/u,
    /superman pr open .*--draft/u,
    /wiki-ingest/u,
    /not installed/iu,
    /Status:\s*resolved/u,
    /only after (?:verified )?merge/iu,
    /Summary/u,
    /Evidence/u,
    /Merge Danger/u,
    /Rule conflict/u,
    /superman merge-ready/u,
    /--release/u,
    /(?:3|three)[×x]?\s*(?:times|failures|consecutive)/iu,
    /keeps? the claim visible|claim visible/iu,
  ]) {
    expect(ship).toMatch(required);
  }
});

test("ship skill review loop section names superman pr open <ticket>", () => {
  const ship = readSkill("ship");
  const reviewSection = ship.slice(ship.indexOf("## 7."), ship.indexOf("## 8."));
  expect(reviewSection).toMatch(/superman pr open <ticket>/u);
});

test("ship skill enforces green-only commits and forbids hook bypasses, direct main status writes, bare gh commands, and agent merge", () => {
  const ship = readSkill("ship");

  expect(ship).toMatch(/never.*red commit|no red commit|green[- ]only commit/iu);
  expect(ship).toMatch(/never.*(?:--no-verify|bypass.*hook)|hook bypass/iu);
  expect(ship).toMatch(/never.*(?:write|edit).*status.*directly to.*main|direct.*main.*status/iu);
  expect(ship).toMatch(/never approve.*never merge|never approve(?:,)? merge/iu);
  expect(ship).toMatch(/never.*ambient personal `gh` credentials|never run bare `gh`/iu);
  expect(ship).not.toMatch(/gh pr edit/u);
  expect(ship).not.toMatch(/gh pr comment/u);
  expect(ship).not.toMatch(/request(?:ing)? (?:the )?approver(?:'s)? review/iu);
  expect(ship).not.toMatch(/\.scratch\/<slug>\/issues\/<NN>-<slug>\.md/u);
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

function commitReviewFollowUp(worktree: string): string {
  writeText(worktree, "src/feature.ts", "export const answer = () => 42;\nexport const reviewed = true;\n");
  git(worktree, "add", "--all");
  git(worktree, "commit", "-q", "-m", "fix: address review comment on ticket 01");
  return git(worktree, "rev-parse", "HEAD");
}

test("walking ship against a claimed ticket fixture and linked worktree keeps claim on conflict, updates idempotently, and releases post-merge", async () => {
  readSkill("ship");
  const { root, env } = setupTicketRepo({ withApprovedTicket: true });
  const worktree = addLinkedWorktree(root, "ticket/demo-01");
  const forge = walkthroughHost("ticket/demo-01", () => git(worktree, "rev-parse", "HEAD"));
  const baseOpts = { cwd: root, host: forge.host, env, http: fakeAppHttp().http, now: () => APP_NOW };
  const wtOpts = { ...baseOpts, cwd: worktree };

  const nextResult = await run(["next"], baseOpts);
  expect(nextResult.code, nextResult.stderr).toBe(0);
  expect(nextResult.stdout).toContain("01 .scratch/demo/issues/01-feature.md");

  const claimResult = await run(["claim", "01"], baseOpts);
  expect(claimResult.code, claimResult.stderr).toBe(0);
  const claimFile = join(root, ".git", "superman", "claims", "demo--01.json");
  expect(existsSync(claimFile)).toBe(true);
  expect((await run(["claim", "01"], wtOpts)).code).toBe(1);
  expect(existsSync(claimFile)).toBe(true);

  commitGreenFeatureSlice(worktree);
  const firstHead = git(worktree, "rev-parse", "HEAD");
  expect(git(worktree, "show", "origin/main:.scratch/demo/issues/01-feature.md")).toContain(
    "**Status:** ready-for-agent",
  );

  const openResult = await run(["pr", "open", "01"], wtOpts);
  expect(openResult.code, openResult.stderr).toBe(0);
  expect(openResult.stdout).toContain(`r3dlex/superman#42`);
  expect(openResult.stdout).toContain(`head=${firstHead}`);
  expect(forge.pushedBranches.has("ticket/demo-01")).toBe(true);
  expect(forge.openedPrs).toEqual([42]);
  expect(forge.prBody).toContain("**Status:** resolved");

  const updatedHead = commitReviewFollowUp(worktree);
  expect(updatedHead).not.toBe(firstHead);
  const updateResult = await run(["pr", "open", "01"], wtOpts);
  expect(updateResult.code, updateResult.stderr).toBe(0);
  expect(updateResult.stdout).toContain(`head=${updatedHead}`);
  expect(forge.openedPrs).toEqual([42]);
  expect(forge.prHeadSha).toBe(updatedHead);
  expect(forge.approvedOrMerged).toBe(false);
  expect(forge.editedOrCommented).toBe(false);
  expect(existsSync(claimFile)).toBe(true);

  const releaseResult = await run(["claim", "01", "--release"], wtOpts);
  expect(releaseResult.code, releaseResult.stderr).toBe(0);
  expect(existsSync(claimFile)).toBe(false);
});

test("walking ship with a brought ticket takes the ticket from the PR head in a linked worktree without next", async () => {
  readSkill("ship");
  const { root, env } = setupTicketRepo({ withApprovedTicket: false });
  const worktree = addLinkedWorktree(root, "ticket/demo-02");
  const forge = walkthroughHost("ticket/demo-02", () => git(worktree, "rev-parse", "HEAD"));
  const { http } = fakeAppHttp();
  const baseOpts = { cwd: root, host: forge.host, env, http, now: () => APP_NOW };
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
  expect(forge.pushedBranches.has("ticket/demo-02")).toBe(true);
  expect(forge.openedPrs).toEqual([42]);
  expect(forge.prTitle).toBe("02: Brought bugfix");
  expect(forge.approvedOrMerged).toBe(false);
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

test("adr-rule uses configured local why-ADR paths, requires accepted status, targets .archgate/adrs/, and proves a sample rule fails before and passes after", () => {
  const adrRule = readSkill("adr-rule");
  expect(adrRule).toMatch(/paths\.whyAdrs/u);
  expect(adrRule).toMatch(/\.archgate\/adrs\//u);
  expect(adrRule).toMatch(/Status:\s*accepted/u);
  expect(adrRule).toMatch(/proposed/iu);
  expect(adrRule).toMatch(/spec\/\*/u);
  expect(adrRule).toMatch(/not enforceable/iu);
  expect(adrRule).toMatch(/archgate adr create/u);
  expect(adrRule).toMatch(/Source:/u);
  expect(adrRule).toMatch(/archgate check --adr/u);
  expect(adrRule).not.toMatch(/paths\.rules|<rules>\//u);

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

test("resolvePinnedArchgate ignores a non-native .cjs shim in ARCHGATE_BIN and never executes it", () => {
  const isolatedHome = makeTempDir("superman-archgate-home-");
  const nativeBinary = resolvePinnedArchgate(isolatedHome);

  const shimDir = makeTempDir("superman-archgate-cjs-shim-");
  const marker = join(shimDir, "shim-executed.txt");
  const cjsShim = join(shimDir, "lib", "shims", "npm", "archgate.cjs");
  mkdirSync(dirname(cjsShim), { recursive: true });
  writeFileSync(
    cjsShim,
    `#!/usr/bin/env node\nconst fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(marker)}, "executed");\n`,
    { mode: 0o755 },
  );
  const shimBinDir = join(shimDir, "bin");
  mkdirSync(shimBinDir, { recursive: true });
  const shimLink = join(shimBinDir, process.platform === "win32" ? "archgate.exe" : "archgate");
  symlinkSync(cjsShim, shimLink);

  const emptyHome = makeTempDir("superman-archgate-empty-home-");
  const resolved = resolvePinnedArchgate(isolatedHome, {
    ARCHGATE_BIN: shimLink,
    PATH: `${shimBinDir}${delimiter}${dirname(nativeBinary)}`,
    HOME: emptyHome,
  });
  expect(resolved).not.toBe(shimLink);
  expect(isNativeArchgate(resolved)).toBe(true);
  expect(existsSync(marker)).toBe(false);

  expect(() =>
    resolvePinnedArchgate(isolatedHome, {
      ARCHGATE_BIN: shimLink,
      PATH: shimBinDir,
      HOME: emptyHome,
    }),
  ).toThrow(/binary unavailable on ARCHGATE_BIN or PATH/u);
  expect(existsSync(marker)).toBe(false);
});

test("deterministic delayed archgate child and delayed git fail with named tool errors before suite timeout and leave no survivor", () => {
  const dir = makeTempDir("superman-archgate-delay-");
  const pidFile = join(dir, "archgate.pid");
  const delayed = createDelayedExecutable(dir, "delayed-archgate", pidFile);

  expect(() => runArchgate(dir, [], { binary: delayed, timeoutMs: 1_500 })).toThrow(/tool error: archgate failed/u);
  readRecordedPidDead(pidFile);

  const probeHome = makeTempDir("superman-archgate-probe-delay-");
  const probe = execArchgateSync(delayed, ["--version"], { isolatedHome: probeHome, timeoutMs: 1_500 });
  expect(probe.error?.message).toMatch(/ETIMEDOUT/u);
  readRecordedPidDead(pidFile);
  expect(ARCHGATE_VERSION_PROBE_TIMEOUT_MS).toBe(120_000);
  expect(ARCHGATE_CHECK_TIMEOUT_MS).toBe(300_000);

  const gitBinDir = join(dir, "git-bin");
  mkdirSync(gitBinDir, { recursive: true });
  const gitPidFile = join(dir, "git.pid");
  createDelayedExecutable(gitBinDir, "git", gitPidFile);
  expect(() =>
    git(
      dir,
      { timeoutMs: 1_500, killSignal: "SIGKILL", env: { PATH: `${gitBinDir}:${process.env.PATH ?? ""}` } },
      "status",
    ),
  ).toThrow(/ETIMEDOUT/u);
  readRecordedPidDead(gitPidFile);
});
