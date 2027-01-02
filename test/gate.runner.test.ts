import { createHash } from "node:crypto";
import {
  chmodSync,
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
import { basename, dirname, join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { runAudit } from "../src/audit.ts";
import { run } from "../src/cli.ts";
import { runStageGate as rawRunStageGate } from "../src/gates/gateRunner.ts";
import type { TicketKind } from "../src/gates/pathPolicy.ts";
import { runMergeReady } from "../src/merge-ready.ts";
import { configTemplate } from "../src/templates/config.ts";
import { RELEASE_VERSION } from "../src/version.ts";
import {
  cleanAffectedEnv,
  gitIn,
  POISONED_AMBIENT_ENV,
  runGitSync,
  SYNC_GIT_KILL_SIGNAL,
  SYNC_GIT_TIMEOUT_MS,
  type SyncGitOptions,
  withAmbientProcessEnv,
  withCleanAmbientProcessEnv,
} from "./support/affectedEnv.ts";
import { affectedBlock } from "./support/changeModel.ts";
import { nodeHost, type Reply, type Row, responderHost } from "./support/execHost.ts";
import { createDelayedExecutable, readRecordedPidDead, git as supportGit } from "./support/git.ts";

vi.setConfig({ testTimeout: 7_260_000, hookTimeout: 7_260_000 });

const directories: string[] = [];
const FIXED_NOW = () => new Date("2026-12-06T12:00:00.000Z");

function runStageGate(options: Parameters<typeof rawRunStageGate>[0]) {
  return rawRunStageGate({ ...options, env: options.env ?? cleanAffectedEnv() });
}
const NIGHTLY_STAGE = "nightly" as const;
const BASE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);
const MERGE_SHA = "3".repeat(40);

afterAll(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const RUNNER_GIT_ENV = {
  PATH: process.env.PATH,
  GIT_AUTHOR_NAME: "tester",
  GIT_AUTHOR_EMAIL: "tester@example.com",
  GIT_COMMITTER_NAME: "tester",
  GIT_COMMITTER_EMAIL: "tester@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, ...args: string[]): string;
function git(cwd: string, options: SyncGitOptions, ...args: string[]): string;
function git(cwd: string, first: string | SyncGitOptions, ...rest: string[]): string {
  const options = typeof first === "string" ? {} : first;
  const args = typeof first === "string" ? [first, ...rest] : rest;
  return runGitSync(cwd, args, { ...options, env: options.env ?? RUNNER_GIT_ENV }).trim();
}

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function makeFakeScript(dir: string, name: string, body: string): string {
  const script = join(dir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(script, `#!${process.execPath}\n${body}\n`, "utf8");
  chmodSync(script, 0o755);
  return script;
}

function createRepo(options?: {
  ticketKind?: TicketKind;
  includeTicket?: boolean;
  testCmd?: string[];
  typecheckCmd?: string[];
  affected?: Record<string, unknown>;
}): { cwd: string; baseSha: string; binDir: string } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-runner-"));
  const binDir = mkdtempSync(join(tmpdir(), "superman-runner-bin-"));
  directories.push(cwd, binDir);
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
  gates.test = options?.testCmd ?? ["vitest", "run"];
  gates.typecheck = options?.typecheckCmd ?? ["tsrs", "--noEmit"];
  if (options?.affected) config.affected = options.affected;
  writeFile(cwd, "superman.config.json", `${JSON.stringify(config, null, 2)}\n`);
  writeFile(cwd, ".scratch/demo/spec.md", "# Demo spec\n");
  if (options?.includeTicket !== false) {
    const kind = options?.ticketKind ?? "behavior";
    writeFile(
      cwd,
      ".scratch/demo/issues/01-feature.md",
      `# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** ${kind}\n`,
    );
  }
  writeFile(cwd, "src/feature.ts", "export function value(): number {\n  return 1;\n}\n");
  writeFile(cwd, "test/feature.test.ts", "export const baseline = true;\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "base");
  const baseSha = git(cwd, "rev-parse", "HEAD");
  git(cwd, "update-ref", "refs/remotes/origin/main", baseSha);
  return { cwd, baseSha, binDir };
}

function installFakeVitest(
  binDir: string,
  mode: "pass-on-candidate-red-on-base" | "always-pass" | "always-fail",
): void {
  makeFakeScript(
    binDir,
    "vitest",
    `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const outIdx = args.indexOf("--outputFile");
const reportPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
const completionPath = process.env.SUPERMAN_REPLAY_COMPLETION;
const src = readFileSync(join(process.cwd(), "src/feature.ts"), "utf8");
const isCandidate = src.includes("return 2;");
const mode = ${JSON.stringify(mode)};
const pass = mode === "always-pass" || (mode === "pass-on-candidate-red-on-base" && isCandidate);
if (reportPath) {
  const testFile = join(process.cwd(), "test/feature.test.ts");
  writeFileSync(reportPath, JSON.stringify({
    numTotalTestSuites: 1,
    numPassedTestSuites: pass ? 1 : 0,
    numFailedTestSuites: pass ? 0 : 1,
    numPendingTestSuites: 0,
    numTotalTests: 1,
    numPassedTests: pass ? 1 : 0,
    numFailedTests: pass ? 0 : 1,
    numPendingTests: 0,
    numTodoTests: 0,
    success: pass,
    testResults: [{
      name: testFile,
      status: pass ? "passed" : "failed",
      message: "",
      assertionResults: [{
        ancestorTitles: [],
        title: "returns 2",
        fullName: "returns 2",
        status: pass ? "passed" : "failed",
        failureMessages: pass ? [] : ["AssertionError: expected 1 to be 2"],
      }],
    }],
  }));
  process.stdout.write("JSON report written to " + reportPath + "\\n");
}
if (completionPath) {
  const testFile = join(process.cwd(), "test/feature.test.ts");
  writeFileSync(completionPath, JSON.stringify({
    schema: 1,
    modules: 1,
    tests: [{ file: testFile, fullName: "returns 2", status: pass ? "passed" : "failed" }],
    suiteErrors: 0,
    unhandledErrors: 0,
    hookFailures: 0,
    unfinishedHooks: 0,
    reason: pass ? "passed" : "failed",
  }));
}
process.exit(pass ? 0 : 1);
`,
  );
}

describe("runStageGate — scoped G4, G8, G9, and unsupported-runner refusals", () => {
  test("runs the full pre-pr quality portfolio when --gate is omitted and fails closed on missing tools/configs or unknown gates", async () => {
    const { cwd } = createRepo();
    git(cwd, "checkout", "-b", "ticket/demo-01");
    const { host } = responderHost([
      [
        ({ program }) => program === "git",
        ({ args, cwd: callCwd }) => {
          try {
            return {
              status: 0,
              stdout: runGitSync(callCwd ?? cwd, args, { env: cleanAffectedEnv() }),
              stderr: "",
            };
          } catch (err) {
            const e = err as { status?: number; stderr?: string };
            return { status: e.status ?? 1, stdout: "", stderr: String(e.stderr ?? "") };
          }
        },
      ],
      [() => true, { throwNotFound: true }],
    ]);
    const full = await runStageGate({ cwd, stage: "pre-pr", host, env: { PATH: "" }, now: FIXED_NOW });
    expect(full.code).toBe(1);
    expect(full.receipt).toBeDefined();
    const fullReceipt = JSON.parse(readFileSync(full.receipt as string, "utf8"));
    expect(fullReceipt.verdict).toBe("fail");
    expect(fullReceipt.feedback).toBe("full");
    expect(fullReceipt.results.map((r: { gate: string }) => r.gate)).toEqual([
      "G1",
      "G2",
      "G3",
      "G4",
      "G5",
      "G6",
      "G7",
      "G8",
      "G9",
      "G10",
      "G11",
      "G12",
    ]);

    const unknown = await runStageGate({ cwd, stage: "pre-pr", gate: "G99", host, env: { PATH: "" }, now: FIXED_NOW });
    expect(unknown.code).toBe(1);
    const unknownReceipt = JSON.parse(readFileSync(unknown.receipt as string, "utf8"));
    expect(unknownReceipt.results[0]).toMatchObject({ gate: "G99", status: "fail", kind: "policy-refusal" });
  });

  test("runStageGate G4 passes on a valid ticket branch and stamps prKind ticket", async () => {
    const { cwd } = createRepo();
    git(cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(cwd, "src/feature.ts", "export function value(): number {\n  return 2;\n}\n");
    git(cwd, "add", "src/feature.ts");
    git(cwd, "commit", "-m", "update feature");

    const ticketPass = await runStageGate({ cwd, stage: "pre-pr", gate: "G4", host: nodeHost(), now: FIXED_NOW });
    expect(ticketPass.code).toBe(0);
    expect(ticketPass.stdout).toContain("G4: pass");
    const receipt = JSON.parse(readFileSync(ticketPass.receipt as string, "utf8"));
    expect(receipt.verdict).toBe("pass");
    expect(receipt.prKind).toBe("ticket");
  });

  test("runStageGate G4 fails with one line that names a branch outside every branch template", async () => {
    const { cwd } = createRepo();
    git(cwd, "checkout", "-b", "weird/branch");
    writeFile(cwd, "src/feature.ts", "export function value(): number {\n  return 2;\n}\n");
    git(cwd, "add", "src/feature.ts");
    git(cwd, "commit", "-m", "update feature");

    const unknown = await runStageGate({ cwd, stage: "pre-pr", gate: "G4", host: nodeHost(), now: FIXED_NOW });
    expect(unknown.code).toBe(1);
    expect(unknown.stderr.trim().split("\n")).toHaveLength(1);
    expect(unknown.stderr).toContain("weird/branch");
  });

  test("runStageGate fails a ticket branch with a single-digit number under G4", async () => {
    const { cwd } = createRepo();
    git(cwd, "checkout", "-b", "ticket/demo-1");
    const singleDigit = await runStageGate({ cwd, stage: "pre-pr", gate: "G4", host: nodeHost(), now: FIXED_NOW });
    expect(singleDigit.code).toBe(1);
    const singleReceipt = JSON.parse(readFileSync(singleDigit.receipt as string, "utf8"));
    expect(singleReceipt.results[0].gate).toBe("G4");
  });

  test("runStageGate G4 reports n/a on main and exits 1 instead of passing", async () => {
    const { cwd } = createRepo();
    git(cwd, "checkout", "main");
    const onMain = await runStageGate({ cwd, stage: "pre-pr", gate: "G4", host: nodeHost(), now: FIXED_NOW });
    expect(onMain.code).toBe(1);
    const mainReceipt = JSON.parse(readFileSync(onMain.receipt as string, "utf8"));
    expect(mainReceipt.results).toEqual([{ gate: "G4", status: "n/a", reason: "post-merge run on main" }]);
  });

  test("G8 verifies approved-base ticket Status-only edits, brought tickets, and spec/chore n/a", async () => {
    const { cwd } = createRepo({ includeTicket: false });
    git(cwd, "checkout", "-b", "ticket/demo-02");
    writeFile(
      cwd,
      ".scratch/demo/issues/02-brought.md",
      "# 02: Brought\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n",
    );
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", "bring ticket 02");

    const broughtPass = await runStageGate({ cwd, stage: "pre-pr", gate: "G8", host: nodeHost(), now: FIXED_NOW });
    expect(broughtPass.code).toBe(0);
    expect(broughtPass.stdout).toContain("G8: pass");

    git(cwd, "checkout", "main");
    git(cwd, "checkout", "-b", "spec/demo-followup");
    writeFile(cwd, ".scratch/demo/notes.md", "notes\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", "spec note");

    const specNa = await runStageGate({ cwd, stage: "pre-pr", gate: "G8", host: nodeHost(), now: FIXED_NOW });
    expect(specNa.code).toBe(0);
    const specReceipt = JSON.parse(readFileSync(specNa.receipt as string, "utf8"));
    expect(specReceipt.results).toEqual([
      { gate: "G4", status: "pass" },
      { gate: "G8", status: "n/a", reason: "spec-kind" },
    ]);
  });

  test("G9 executes behavior replay, records behaviorReplay + H/B/M in receipt, and fails on passing-on-base", async () => {
    const { cwd, binDir } = createRepo({ ticketKind: "behavior" });
    installFakeVitest(binDir, "pass-on-candidate-red-on-base");
    git(cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(cwd, "src/feature.ts", "export function value(): number {\n  return 2;\n}\n");
    writeFile(cwd, "test/feature.test.ts", "export const updated = true;\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", "implement feature");

    const env = cleanAffectedEnv({ PATH: `${binDir}:${process.env.PATH ?? ""}` });
    const pass = await runStageGate({ cwd, stage: "pre-pr", gate: "G9", host: nodeHost(), env, now: FIXED_NOW });
    expect(pass.code, pass.stderr).toBe(0);
    expect(pass.stdout).toContain("G9: pass");
    const receipt = JSON.parse(readFileSync(pass.receipt as string, "utf8"));
    expect(receipt.verdict).toBe("pass");
    expect(receipt.behaviorReplay).toMatchObject({
      tests: ["test/feature.test.ts"],
      baseOutcome: { status: "feature-red", classification: "assertion" },
      candidateOutcome: { status: "pass" },
    });
    expect(receipt.behaviorReplay.testInputsHash).toMatch(/^[a-f0-9]{64}$/u);

    installFakeVitest(binDir, "always-pass");
    const redFail = await runStageGate({ cwd, stage: "pre-pr", gate: "G9", host: nodeHost(), env, now: FIXED_NOW });
    expect(redFail.code).toBe(1);
    expect(redFail.stderr).toContain("G9:");
  });

  test("runStageGate under --affected replays changed behavior tests fresh and in full even when the affected selection is empty", async () => {
    const { cwd, binDir } = createRepo({
      ticketKind: "behavior",
      affected: affectedBlock({ ignore: [".scratch/**", "src/feature.ts", "test/feature.test.ts"] }),
    });
    installFakeVitest(binDir, "pass-on-candidate-red-on-base");
    git(cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(cwd, "src/feature.ts", "export function value(): number {\n  return 2;\n}\n");
    writeFile(cwd, "test/feature.test.ts", "export const updated = true;\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", "implement feature");
    const env = cleanAffectedEnv({ PATH: `${binDir}:${process.env.PATH ?? ""}` });

    const run = await runStageGate({
      cwd,
      stage: "pre-pr",
      gate: "G9",
      affected: true,
      host: nodeHost(),
      env,
      now: FIXED_NOW,
    });

    expect(run.code, run.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(run.receipt as string, "utf8"));
    expect(receipt.affected).toMatchObject({ mode: "affected", forceFull: null, targets: [] });
    expect(receipt.behaviorReplay).toMatchObject({
      tests: ["test/feature.test.ts"],
      baseOutcome: { status: "feature-red", classification: "assertion" },
      candidateOutcome: { status: "pass" },
    });
    expect(receipt.results.at(-1)).toEqual({
      gate: "G9",
      status: "pass",
      evidence: {
        scope: {
          mode: "full",
          cache: "never",
          reason: "fresh policy, integrity, trace and replay checks are not narrowed by test selection",
        },
      },
    });
  });

  test("runStageGate G9 replays a refactor ticket's commits and fails when their tests fail, marks knowledge tickets n/a, and reports unimplemented for an unsupported runner", async () => {
    const { cwd, binDir } = createRepo({ ticketKind: "refactor" });
    installFakeVitest(binDir, "always-pass");
    git(cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(cwd, "src/feature.ts", "export function value(): number {\n  return 1 + 0;\n}\n");
    git(cwd, "add", "src/feature.ts");
    git(cwd, "commit", "-m", "refactor step 1");
    const env = cleanAffectedEnv({ PATH: `${binDir}:${process.env.PATH ?? ""}` });

    const refactorPass = await runStageGate({
      cwd,
      stage: "pre-pr",
      gate: "G9",
      host: nodeHost(),
      env,
      now: FIXED_NOW,
    });
    expect(refactorPass.code).toBe(0);
    const refReceipt = JSON.parse(readFileSync(refactorPass.receipt as string, "utf8"));
    expect(refReceipt.refactorReplay.commits).toHaveLength(1);
    expect(refReceipt.refactorReplay.commits[0].status).toBe("pass");

    installFakeVitest(binDir, "always-fail");
    const refactorFail = await runStageGate({
      cwd,
      stage: "pre-pr",
      gate: "G9",
      host: nodeHost(),
      env,
      now: FIXED_NOW,
    });
    expect(refactorFail.code).toBe(1);
    expect(refactorFail.stderr).toContain("G9:");

    const knowledgeRepo = createRepo({ ticketKind: "knowledge" });
    git(knowledgeRepo.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(knowledgeRepo.cwd, "wiki/topic.md", "# Topic\n");
    git(knowledgeRepo.cwd, "add", "wiki/topic.md");
    git(knowledgeRepo.cwd, "commit", "-m", "wiki entry");
    const knowledgeG9 = await runStageGate({
      cwd: knowledgeRepo.cwd,
      stage: "pre-pr",
      gate: "G9",
      host: nodeHost(),
      now: FIXED_NOW,
    });
    expect(knowledgeG9.code).toBe(0);
    const kReceipt = JSON.parse(readFileSync(knowledgeG9.receipt as string, "utf8"));
    expect(kReceipt.results).toEqual([
      { gate: "G4", status: "pass" },
      { gate: "G8", status: "pass" },
      { gate: "G9", status: "n/a", reason: "knowledge-only ticket" },
    ]);

    const unsupportedRepo = createRepo({ ticketKind: "behavior", testCmd: ["pytest"] });
    git(unsupportedRepo.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(unsupportedRepo.cwd, "test/feature.test.ts", "export const x = 2;\n");
    git(unsupportedRepo.cwd, "add", "test/feature.test.ts");
    git(unsupportedRepo.cwd, "commit", "-m", "change test");
    const unimpl = await runStageGate({
      cwd: unsupportedRepo.cwd,
      stage: "pre-pr",
      gate: "G9",
      host: nodeHost(),
      now: FIXED_NOW,
    });
    expect(unimpl.code).toBe(1);
    const uReceipt = JSON.parse(readFileSync(unimpl.receipt as string, "utf8"));
    expect(uReceipt.results.at(-1)).toMatchObject({ gate: "G9", status: "fail", kind: "unimplemented" });
  });

  test("runStageGate G9 replays a refactor merge commit from main with per-commit isolated HOME and TMPDIR", async () => {
    const { cwd, binDir } = createRepo({ ticketKind: "refactor", testCmd: ["fake-suite"] });
    makeFakeScript(
      binDir,
      "fake-suite",
      `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const homeMarker = join(process.env.HOME ?? "", "g9-replay-leak");
const tmpMarker = join(process.env.TMPDIR ?? "", "g9-replay-leak");
if (!existsSync(join(process.cwd(), "src", "main.txt"))) {
  writeFileSync(homeMarker, "leaked");
  writeFileSync(tmpMarker, "leaked");
  process.exit(0);
}
process.exit(existsSync(homeMarker) || existsSync(tmpMarker) ? 1 : 0);
`,
    );
    git(cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(cwd, "src/feature.ts", "export function value(): number {\n  return 1 + 0;\n}\n");
    git(cwd, "add", "src/feature.ts");
    git(cwd, "commit", "-m", "refactor step 1");
    const step1 = git(cwd, "rev-parse", "HEAD");
    git(cwd, "checkout", "main");
    writeFile(cwd, "src/main.txt", "main advance\n");
    git(cwd, "add", "src/main.txt");
    git(cwd, "commit", "-m", "main advance");
    const mainSha = git(cwd, "rev-parse", "HEAD");
    git(cwd, "update-ref", "refs/remotes/origin/main", mainSha);
    git(cwd, "checkout", "ticket/demo-01");
    git(cwd, "merge", "--no-ff", "--no-edit", "main");
    const mergeSha = git(cwd, "rev-parse", "HEAD");
    expect(git(cwd, "rev-list", "--parents", "-n", "1", mergeSha).split(" ")).toHaveLength(3);
    const env = cleanAffectedEnv({ PATH: `${binDir}:${process.env.PATH ?? ""}` });

    const result = await runStageGate({
      cwd,
      stage: "pre-pr",
      gate: "G9",
      host: nodeHost(),
      env,
      now: FIXED_NOW,
    });

    expect(result.code, result.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(result.receipt as string, "utf8"));
    expect(receipt.refactorReplay.commits).toEqual([
      { sha: step1, status: "pass" },
      { sha: mergeSha, status: "pass" },
    ]);
  });

  test("runStageGate G9 marks regression-test tickets n/a without replay, including with a configured Deno test command", async () => {
    const { cwd } = createRepo({ ticketKind: "regression-test", testCmd: ["deno", "test", "tests"] });
    git(cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(cwd, "test/feature.test.ts", "export const updated = true;\n");
    git(cwd, "add", "test/feature.test.ts");
    git(cwd, "commit", "-m", "add regression assertions");

    const regressionG9 = await runStageGate({
      cwd,
      stage: "pre-pr",
      gate: "G9",
      host: nodeHost(),
      now: FIXED_NOW,
    });
    expect(regressionG9.code, regressionG9.stderr).toBe(0);
    expect(regressionG9.stdout).toBe("G9: n/a (regression-test ticket)\n");
    expect(regressionG9.stderr).toBe("");
    const receipt = JSON.parse(readFileSync(regressionG9.receipt as string, "utf8"));
    expect(receipt.results).toEqual([
      { gate: "G4", status: "pass" },
      { gate: "G8", status: "pass" },
      { gate: "G9", status: "n/a", reason: "regression-test ticket" },
    ]);
    expect(receipt).not.toHaveProperty("behaviorReplay");
    expect(receipt).not.toHaveProperty("refactorReplay");
  });

  test("CI stage validates H/B/M pull_request event and tested merge parent pair", async () => {
    const { cwd, baseSha } = createRepo({ ticketKind: "behavior" });
    git(cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(cwd, "src/feature.ts", "export function value(): number {\n  return 2;\n}\n");
    git(cwd, "add", "src/feature.ts");
    git(cwd, "commit", "-m", "head commit");
    const headSha = git(cwd, "rev-parse", "HEAD");
    git(cwd, "checkout", "--detach", baseSha);
    git(cwd, "merge", "--no-ff", "--no-edit", headSha);
    const mergeSha = git(cwd, "rev-parse", "HEAD");

    const eventPath = join(cwd, "..", `event-${Date.now()}.json`);
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          head: { sha: headSha, ref: "ticket/demo-01" },
          base: { sha: baseSha },
          merge_commit_sha: mergeSha,
        },
      }),
    );
    try {
      const ciPass = await runStageGate({
        cwd,
        stage: "ci",
        gate: "G4",
        host: nodeHost(),
        now: FIXED_NOW,
        env: cleanAffectedEnv({
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_SHA: mergeSha,
          HEAD_REF: "ticket/demo-01",
        }),
      });
      expect(ciPass.code).toBe(0);
      const receipt = JSON.parse(readFileSync(ciPass.receipt as string, "utf8"));
      expect(receipt).toMatchObject({
        kind: "gate.ci",
        baseSha,
        headSha,
        testedMergeSha: mergeSha,
        evaluatedSha: mergeSha,
      });

      const ciMismatch = await runStageGate({
        cwd,
        stage: "ci",
        gate: "G4",
        host: nodeHost(),
        now: FIXED_NOW,
        env: cleanAffectedEnv({
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_SHA: headSha,
          HEAD_REF: "ticket/demo-01",
        }),
      });
      expect(ciMismatch.code).toBe(1);
      expect(ciMismatch.stderr).toContain("H/B/M");
      expect(ciMismatch.receipt).toBeDefined();
      const mismatchReceipt = JSON.parse(readFileSync(ciMismatch.receipt as string, "utf8"));
      expect(mismatchReceipt.verdict).toBe("fail");
      expect(mismatchReceipt.kind).toBe("gate.ci");
    } finally {
      rmSync(eventPath, { force: true });
    }
  });

  test("CI G8 requires the composed PR body sections and fails closed on a missing section", async () => {
    const { cwd, baseSha } = createRepo({ includeTicket: false });
    git(cwd, "checkout", "-b", "spec/demo-followup");
    writeFile(cwd, ".scratch/demo/notes.md", "notes\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", "spec note");
    const headSha = git(cwd, "rev-parse", "HEAD");
    git(cwd, "checkout", "--detach", baseSha);
    git(cwd, "merge", "--no-ff", "--no-edit", headSha);
    const mergeSha = git(cwd, "rev-parse", "HEAD");
    const eventPath = join(cwd, "..", `event-pr-body-${Date.now()}.json`);
    const env = cleanAffectedEnv({
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: mergeSha,
      HEAD_REF: "spec/demo-followup",
    });
    try {
      writeFileSync(
        eventPath,
        JSON.stringify({
          pull_request: {
            head: { sha: headSha, ref: "spec/demo-followup" },
            base: { sha: baseSha },
            merge_commit_sha: mergeSha,
            body: "## Summary\n\nOnly a summary.\n",
          },
        }),
      );
      const missing = await runStageGate({ cwd, stage: "ci", gate: "G8", host: nodeHost(), now: FIXED_NOW, env });
      expect(missing.code).toBe(1);
      expect(missing.stdout).toBe("");
      expect(missing.stderr).toContain(
        "G8: PR body is missing required sections: Agent's choices for review, Evidence, Merge Danger, Rule conflict",
      );

      writeFileSync(
        eventPath,
        JSON.stringify({
          pull_request: {
            head: { sha: headSha, ref: "spec/demo-followup" },
            base: { sha: baseSha },
            merge_commit_sha: mergeSha,
            body: [
              "## Summary",
              "",
              "A note.",
              "",
              "## Agent's choices for review",
              "",
              "none",
              "",
              "## Evidence",
              "",
              "Tests pass.",
              "",
              "## Merge Danger",
              "",
              "Low.",
              "",
              "## Rule conflict",
              "",
              "None.",
            ].join("\n"),
          },
        }),
      );
      const complete = await runStageGate({ cwd, stage: "ci", gate: "G8", host: nodeHost(), now: FIXED_NOW, env });
      expect(complete.code, complete.stderr).toBe(0);

      writeFileSync(
        eventPath,
        JSON.stringify({
          pull_request: {
            head: { sha: headSha, ref: "spec/demo-followup" },
            base: { sha: baseSha },
            merge_commit_sha: mergeSha,
          },
        }),
      );
      const absent = await runStageGate({ cwd, stage: "ci", gate: "G8", host: nodeHost(), now: FIXED_NOW, env });
      expect(absent.code).toBe(1);
      expect(absent.stdout).toBe("");
      expect(absent.stderr).toContain(
        "G8: PR body is missing required sections: Summary, Agent's choices for review, Evidence, Merge Danger, Rule conflict",
      );
    } finally {
      rmSync(eventPath, { force: true });
    }
  });

  test("G8 returns a structured failure and receipt when local PR event data cannot be read", async () => {
    const { cwd } = createRepo({ includeTicket: false });
    git(cwd, "checkout", "-b", "spec/demo-followup");
    writeFile(cwd, ".scratch/demo/notes.md", "notes\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", "spec note");

    const missingPath = await runStageGate({
      cwd,
      stage: "pre-pr",
      gate: "G8",
      host: nodeHost(),
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: "pull_request" },
    });
    expect(missingPath.code).toBe(1);
    expect(missingPath.stdout).toBe("");
    expect(missingPath.stderr).toContain("G8: cannot read PR body from GitHub event: GITHUB_EVENT_PATH is missing");
    expect(missingPath.receipt).toBeDefined();
    const missingReceipt = JSON.parse(readFileSync(missingPath.receipt as string, "utf8"));
    expect(missingReceipt.verdict).toBe("fail");
    expect(missingReceipt.results).toEqual([
      { gate: "G4", status: "pass" },
      {
        gate: "G8",
        status: "fail",
        reason: "G8: cannot read PR body from GitHub event: GITHUB_EVENT_PATH is missing",
      },
    ]);
  });

  test("validates --receipt path safety, rejecting tracked files, symlinks, and paths outside allowed roots", async () => {
    const { cwd } = createRepo();
    git(cwd, "checkout", "-b", "ticket/demo-01");
    const safePath = join(cwd, ".superman-ci", "g4-custom.json");
    const ok = await runStageGate({
      cwd,
      stage: "pre-pr",
      gate: "G4",
      receipt: safePath,
      host: nodeHost(),
      now: FIXED_NOW,
    });
    expect(ok.code).toBe(0);
    expect(existsSync(safePath)).toBe(true);

    const tracked = await runStageGate({
      cwd,
      stage: "pre-pr",
      gate: "G4",
      receipt: join(cwd, "src", "feature.ts"),
      host: nodeHost(),
      now: FIXED_NOW,
    });
    expect(tracked.code).toBe(2);
    expect(tracked.stderr).toContain("receipt");

    const link = join(cwd, ".superman-ci", "link.json");
    symlinkSync(join(cwd, "src", "feature.ts"), link);
    const linked = await runStageGate({
      cwd,
      stage: "pre-pr",
      gate: "G4",
      receipt: link,
      host: nodeHost(),
      now: FIXED_NOW,
    });
    expect(linked.code).toBe(2);
  });

  test("handles missing base ref and invalid CI event inputs via responderHost", async () => {
    const { cwd } = createRepo();
    const { host } = responderHost([
      [
        (call) => call.program === "git" && call.args[0] === "rev-parse" && call.args[1] === "--show-toplevel",
        { stdout: `${cwd}\n` },
      ],
      [
        (call) => call.program === "git" && call.args.includes("origin/main^{commit}"),
        { status: 128, stderr: "unknown rev\n" },
      ],
      [(call) => call.program === "git" && call.args.includes("HEAD^{commit}"), { stdout: `${MERGE_SHA}\n` }],
      [
        (call) => call.program === "git" && call.args[0] === "rev-list",
        { stdout: `${MERGE_SHA} ${BASE_SHA} ${HEAD_SHA}\n` },
      ],
    ]);
    const missing = await runStageGate({
      cwd,
      stage: "pre-pr",
      gate: "G4",
      host,
      now: FIXED_NOW,
    });
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("cannot resolve base");
  });

  test("runStageGate G4 fails a spec PR that deletes bootstrap.json", async () => {
    const { cwd } = createRepo({ includeTicket: false });
    writeFile(cwd, ".superman/ci/bootstrap.json", JSON.stringify({ version: 1 }));
    git(cwd, "add", ".superman/ci/bootstrap.json");
    git(cwd, "commit", "-m", "add invalid bootstrap");
    const baseSha = git(cwd, "rev-parse", "HEAD");
    git(cwd, "update-ref", "refs/remotes/origin/main", baseSha);

    git(cwd, "checkout", "-b", "spec/demo-inv");
    rmSync(join(cwd, ".superman/ci/bootstrap.json"));
    git(cwd, "add", "-u");
    git(cwd, "commit", "-m", "delete bootstrap");
    const deletedRes = await runStageGate({ cwd, stage: "pre-pr", gate: "G4", host: nodeHost(), now: FIXED_NOW });
    expect(deletedRes.code).toBe(1);
    expect(deletedRes.stderr).toContain("bootstrap.json");
  });

  test("runStageGate G8 fails when a changed ticket carries a broken Markdown citation", async () => {
    const citeRepo = createRepo({ includeTicket: false });
    git(citeRepo.cwd, "checkout", "-b", "ticket/demo-03");
    writeFile(
      citeRepo.cwd,
      ".scratch/demo/issues/03-bad-cite.md",
      "# 03: Bad Cite\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n\nSee [missing](../does-not-exist.md).\n",
    );
    git(citeRepo.cwd, "add", ".scratch/demo/issues/03-bad-cite.md");
    git(citeRepo.cwd, "commit", "-m", "bring ticket 03 with broken link");
    const badCite = await runStageGate({
      cwd: citeRepo.cwd,
      stage: "pre-pr",
      gate: "G8",
      host: nodeHost(),
      now: FIXED_NOW,
    });
    expect(badCite.code).toBe(1);
    expect(badCite.stderr).toContain("does-not-exist.md");
  });

  test("isolates runStageGate from poisoned ambient CI and git env vars", async () => {
    const res = await withAmbientProcessEnv(POISONED_AMBIENT_ENV, () => {
      const { cwd } = createRepo();
      git(cwd, "checkout", "-b", "ticket/demo-01");
      writeFile(cwd, "src/feature.ts", "export function value(): number {\n  return 2;\n}\n");
      git(cwd, "add", "src/feature.ts");
      git(cwd, "commit", "-m", "update feature");
      return runStageGate({ cwd, stage: "pre-pr", gate: "G4", host: nodeHost(), now: FIXED_NOW });
    });
    expect(res.code, res.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8"));
    expect(receipt.branch).toBe("ticket/demo-01");
  });
});

type VirtualTreeEntry = { path: string; content: string; mode?: string };
type VirtualRunnerOptions = {
  branch?: string;
  baseRef?: string;
  baseSha?: string;
  headSha?: string;
  baseReply?: Reply;
  headReply?: Reply;
  receiptDirReply?: Reply;
  revParseMetaReply?: Reply;
  lsFilesReply?: Reply;
  parentsReply?: Reply;
  baseEntries?: VirtualTreeEntry[] | null;
  candidateEntries?: VirtualTreeEntry[] | null;
  diffFiles?: string[];
  ticketDiff?: string;
  omitBranches?: boolean;
  customBranches?: { spec?: string; ticket?: string };
  testCmd?: string[];
  failShowBlobPaths?: ReadonlySet<string>;
  bootstrapBlobOverride?: string;
  externalGitDir?: string;
  commonDirOverride?: string;
  nightlyPrevReply?: Reply;
  diskFiles?: Record<string, string>;
  extraRows?: Row[];
};

function makeLsTree(entries: readonly VirtualTreeEntry[]): string {
  return entries
    .map(
      (e) =>
        `${e.mode ?? "100644"} blob ${createHash("sha1").update(`${e.path}\0${e.content}`).digest("hex")}\t${e.path}\0`,
    )
    .join("");
}

function makeVirtualInventoryFiles(): VirtualTreeEntry[] {
  const sample = "export function guard(x: number): boolean {\n  return x > 0;\n}\n";
  const hash = createHash("sha256").update(Buffer.from(sample, "utf8")).digest("hex");
  const fullGates = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];
  const bootstrap = {
    version: 1,
    policyInputs: [
      "tsconfig.json",
      "biome.json",
      ".superman/ci/coverage.json",
      ".superman/ci/critical-campaign.json",
      ".superman/ci/mutation-dispositions.json",
    ],
    stages: {
      "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G2", "G4", "G10"] },
      "pre-pr": { feedback: "full", scope: "full", gates: fullGates },
      ci: { feedback: "full", scope: "full", gates: fullGates },
      nightly: { feedback: "full", scope: "full", gates: fullGates },
    },
    quality: {
      advisories: { cognitiveComplexity: 15, functionLines: 50, parameters: 4 },
      duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
      mutation: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        critical: [
          {
            id: "guard-check",
            module: ".superman/deno-bootstrap/guard.ts",
            case: ".superman/deno-bootstrap/critical/guard.critical.test.ts",
            runner: "vitest",
          },
        ],
      },
    },
  };
  const campaign = {
    version: 1,
    root: ".superman/deno-bootstrap",
    groups: [
      {
        id: "guard-check",
        case: ".superman/deno-bootstrap/critical/guard.critical.test.ts",
        name: "guard checks positive",
        platform: "canonical-linux-x64",
        spans: [
          {
            module: "guard.ts",
            anchor: "return x > 0;",
            faults: [{ replaced: "x > 0", mutatorName: "ConditionalExpression", replacement: "true", case: "guard" }],
          },
        ],
      },
    ],
  };
  const dispositions = {
    version: 1,
    dispositions: [
      {
        identity: "ConditionalExpression:fn:abc+1:x > 0->true",
        file: "src/sample.ts",
        kind: "equivalent",
        status: "Survived",
        behaviour: "guard returns true",
        domain: "sample invariant",
        argument: "equivalent under caller precondition",
        evidence: "reviewed fixture",
        approved: "2026-12-06",
        assumptions: [{ path: "src/sample.ts", sha256: hash }],
      },
    ],
  };
  const coverage = {
    version: 1,
    minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
    target: 100,
    node: [".superman/ci/**/*.ts"],
    product: ["src/**/*.ts"],
    deno: {
      root: ".superman/deno-bootstrap",
      patterns: [".superman/deno-bootstrap/**/*.ts"],
      members: [".superman/deno-bootstrap/guard.ts", ".superman/deno-bootstrap/coverage.ts"],
      collector: ".superman/deno-bootstrap/coverage.ts",
    },
    exclude: ["**/*.test.ts"],
    tests: [".superman/ci/*.test.ts"],
  };
  const biome = {
    linter: {
      enabled: true,
      rules: {
        suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" },
        complexity: {
          noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 15 } },
          noExcessiveLinesPerFunction: {
            level: "info",
            options: { maxLines: 50, skipBlankLines: false, skipIifes: false },
          },
          useMaxParams: { level: "info", options: { max: 4 } },
        },
      },
    },
  };
  return [
    { path: "tsconfig.json", content: "{}\n" },
    { path: "src/sample.ts", content: sample },
    { path: ".superman/deno-bootstrap/guard.ts", content: sample },
    { path: ".superman/deno-bootstrap/coverage.ts", content: "export const ok = true;\n" },
    { path: ".superman/deno-bootstrap/critical/guard.critical.test.ts", content: "export const t = true;\n" },
    { path: ".superman/ci/bootstrap.json", content: JSON.stringify(bootstrap) },
    { path: ".superman/ci/critical-campaign.json", content: JSON.stringify(campaign) },
    { path: ".superman/ci/mutation-dispositions.json", content: JSON.stringify(dispositions) },
    { path: ".superman/ci/coverage.json", content: JSON.stringify(coverage) },
    { path: "biome.json", content: JSON.stringify(biome) },
  ];
}

function setupVirtualRunner(opts: VirtualRunnerOptions = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "superman-vrunner-"));
  directories.push(cwd);
  const gitDir = opts.externalGitDir ?? join(cwd, ".git");
  mkdirSync(gitDir, { recursive: true });
  const commonDir = opts.commonDirOverride ?? gitDir;
  mkdirSync(commonDir, { recursive: true });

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
  gates.test = opts.testCmd ?? ["vitest", "run"];
  gates.typecheck = ["tsrs", "--noEmit"];
  if (opts.omitBranches) delete config.branches;
  if (opts.customBranches)
    config.branches = { ...(config.branches as Record<string, unknown>), ...opts.customBranches };
  writeFile(cwd, "superman.config.json", `${JSON.stringify(config, null, 2)}\n`);
  for (const [rel, content] of Object.entries(opts.diskFiles ?? {})) writeFile(cwd, rel, content);

  const baseSha = opts.baseSha ?? BASE_SHA;
  const headSha = opts.headSha ?? HEAD_SHA;
  const baseRef = opts.baseRef ?? "origin/main";
  const branch = opts.branch ?? "ticket/demo-01";
  const defaultEntries: VirtualTreeEntry[] = [
    { path: ".scratch/demo/spec.md", content: "# Demo spec\n" },
    {
      path: ".scratch/demo/issues/01-feature.md",
      content: "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    },
    { path: "src/feature.ts", content: "export const v = 1;\n" },
  ];
  const baseEntries = opts.baseEntries === undefined ? defaultEntries : opts.baseEntries;
  const candidateEntries = opts.candidateEntries === undefined ? defaultEntries : opts.candidateEntries;
  const diffFiles = opts.diffFiles ?? ["src/feature.ts"];

  const baseMap = new Map((baseEntries ?? []).map((e) => [e.path, e.content]));
  const candMap = new Map((candidateEntries ?? []).map((e) => [e.path, e.content]));

  const rows: Row[] = [
    ...(opts.extraRows ?? []),
    [({ program, args }) => program === "git" && args[1] === "--show-toplevel", { stdout: `${cwd}\n` }],
    [
      ({ program, args }) => program === "git" && args.includes("--absolute-git-dir"),
      opts.revParseMetaReply ?? { stdout: `${gitDir}\n${commonDir}\n${cwd}\n` },
    ],
    [
      ({ program, args }) => program === "git" && args.includes("HEAD^1^{commit}"),
      opts.nightlyPrevReply ?? { status: 128, stderr: "no parent" },
    ],
    [
      ({ program, args }) => program === "git" && args.includes(`${baseRef}^{commit}`),
      opts.baseReply ?? { stdout: `${baseSha}\n` },
    ],
    [
      ({ program, args }) => program === "git" && args.includes("HEAD^{commit}"),
      opts.headReply ?? { stdout: `${headSha}\n` },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "symbolic-ref",
      branch ? { stdout: `${branch}\n` } : { status: 1, stderr: "" },
    ],
    [
      ({ program, args }) => program === "git" && args.includes("superman/receipts"),
      opts.receiptDirReply ?? { stdout: ".git/superman/receipts\n" },
    ],
    [({ program, args }) => program === "git" && args[0] === "status", { stdout: "" }],
    [({ program, args }) => program === "git" && args.includes("ls-files"), opts.lsFilesReply ?? { stdout: "" }],
    [
      ({ program, args }) => program === "git" && args[0] === "rev-list" && args.includes("--parents"),
      opts.parentsReply ?? { stdout: `${headSha} ${baseSha} ${HEAD_SHA}\n` },
    ],
    [
      ({ program, args }) =>
        program === "git" && args.includes("ls-tree") && args.includes("--name-only") && args.at(-1) === baseSha,
      baseEntries === null
        ? { status: 128, stderr: "bad base tree" }
        : { stdout: baseEntries.length ? `${baseEntries.map((e) => e.path).join("\0")}\0` : "" },
    ],
    [
      ({ program, args }) =>
        program === "git" && args.includes("ls-tree") && args.includes("--name-only") && args.at(-1) === headSha,
      candidateEntries === null
        ? { status: 128, stderr: "bad cand tree" }
        : { stdout: candidateEntries.length ? `${candidateEntries.map((e) => e.path).join("\0")}\0` : "" },
    ],
    [
      ({ program, args }) => program === "git" && args.includes("ls-tree") && args.at(-1) === baseSha,
      baseEntries === null ? { status: 128, stderr: "bad base tree" } : { stdout: makeLsTree(baseEntries) },
    ],
    [
      ({ program, args }) => program === "git" && args.includes("ls-tree") && args.at(-1) === headSha,
      candidateEntries === null ? { status: 128, stderr: "bad cand tree" } : { stdout: makeLsTree(candidateEntries) },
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
        if (opts.failShowBlobPaths?.has(path)) return { status: 128, stderr: "blob error" };
        if (path === ".superman/ci/bootstrap.json" && opts.bootstrapBlobOverride !== undefined) {
          return { stdout: opts.bootstrapBlobOverride };
        }
        const hit = (rev === baseSha ? baseMap : candMap).get(path);
        return hit !== undefined ? { stdout: hit } : { status: 128, stderr: "missing" };
      },
    ],
  ];
  const { host, calls } = responderHost(rows, cwd);
  return { cwd, gitDir, host, calls };
}

describe("runStageGate — unit branch coverage via responderHost", () => {
  test("runStageGate exits 2 when Git cannot resolve the base ref, HEAD, or the receipt directory", async () => {
    const errGit = setupVirtualRunner({ baseReply: { throwNotFound: true } });
    const errRes = await runStageGate({
      cwd: errGit.cwd,
      stage: "pre-pr",
      gate: "G4",
      host: errGit.host,
      now: FIXED_NOW,
    });
    expect(errRes.code).toBe(2);
    expect(errRes.stderr).toContain("ENOENT");

    const emptyStderr = setupVirtualRunner({ baseReply: { status: 128, stderr: "" } });
    const emptyRes = await runStageGate({
      cwd: emptyStderr.cwd,
      stage: "pre-pr",
      gate: "G4",
      host: emptyStderr.host,
      now: FIXED_NOW,
    });
    expect(emptyRes.code).toBe(2);
    expect(emptyRes.stderr).toContain("git exit 128");

    const headFail = setupVirtualRunner({ headReply: { status: 128, stderr: "  unborn head  \n" } });
    const headRes = await runStageGate({
      cwd: headFail.cwd,
      stage: "pre-pr",
      gate: "G4",
      host: headFail.host,
      now: FIXED_NOW,
    });
    expect(headRes.code).toBe(2);
    expect(headRes.stderr).toBe("gate pre-pr: cannot resolve HEAD: unborn head\n");

    const dirFail = setupVirtualRunner({ receiptDirReply: { status: 128, stderr: "no dir" } });
    const dirRes = await runStageGate({
      cwd: dirFail.cwd,
      stage: "pre-pr",
      gate: "G4",
      host: dirFail.host,
      now: FIXED_NOW,
    });
    expect(dirRes.code).toBe(2);
    expect(dirRes.stderr).toBe("gate pre-pr: cannot resolve the receipt directory\n");
  });

  test("runStageGate honors custom base refs, default env and clock, and default receipt naming", async () => {
    const custom = setupVirtualRunner({ baseRef: "refs/heads/release" });
    const customRes = await withAmbientProcessEnv(POISONED_AMBIENT_ENV, () =>
      withCleanAmbientProcessEnv(() =>
        rawRunStageGate({
          cwd: custom.cwd,
          stage: "pre-pr",
          base: "refs/heads/release",
          gate: "G4",
          host: custom.host,
        }),
      ),
    );
    expect(customRes.code, customRes.stderr).toBe(0);
    expect(basename(customRes.receipt as string)).toMatch(
      new RegExp(`^gate\\.pre-pr-${HEAD_SHA}-\\d{4}-\\d{2}-\\d{2}T`),
    );
    expect(custom.calls.some((c) => c.env?.PATH === process.env.PATH)).toBe(true);
  });

  test("runStageGate clamps a negative clock delta to zero, records a positive one as durationMs, names the receipt after the start time, and falls back from an empty HEAD_REF to the current branch", async () => {
    const custom = setupVirtualRunner({ baseRef: "refs/heads/release" });
    let tick = 0;
    const negClock = () => new Date(tick++ === 0 ? 1000 : 500);
    const negRes = await runStageGate({
      cwd: custom.cwd,
      stage: "pre-pr",
      base: "refs/heads/release",
      gate: "G4",
      host: custom.host,
      env: { HEAD_REF: "" },
      now: negClock,
    });
    expect(negRes.code).toBe(0);
    expect(JSON.parse(readFileSync(negRes.receipt as string, "utf8")).durationMs).toBe(0);

    let tick2 = 0;
    const posClock = () => new Date(tick2++ === 0 ? 1000 : 1124);
    const posRes = await runStageGate({
      cwd: custom.cwd,
      stage: "pre-pr",
      base: "refs/heads/release",
      gate: "G4",
      host: custom.host,
      now: posClock,
    });
    expect(JSON.parse(readFileSync(posRes.receipt as string, "utf8")).durationMs).toBe(124);
    expect(basename(posRes.receipt as string)).toBe(`gate.pre-pr-${HEAD_SHA}-1970-01-01T00-00-01-000Z.json`);
  });

  test("runStageGate omits branch on detached HEAD and reports writeReceipt ENOTDIR errors", async () => {
    const detached = setupVirtualRunner({ branch: "" });
    const detRes = await runStageGate({
      cwd: detached.cwd,
      stage: "pre-pr",
      gate: "G4",
      host: detached.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(detRes.code).toBe(1);
    const detReceipt = JSON.parse(readFileSync(detRes.receipt as string, "utf8"));
    expect(Object.hasOwn(detReceipt, "branch")).toBe(false);

    const writeErr = setupVirtualRunner();
    writeFileSync(join(writeErr.cwd, ".superman-ci"), "not-a-dir", "utf8");
    const weRes = await runStageGate({
      cwd: writeErr.cwd,
      stage: "pre-pr",
      gate: "G4",
      receipt: ".superman-ci/out.json",
      host: writeErr.host,
      now: FIXED_NOW,
    });
    expect(weRes.code).toBe(2);
    expect(weRes.stderr).toContain("gate pre-pr: cannot write receipt:");
  });

  test("runStageGate fails closed on git rev-parse metadata errors and incomplete lines", async () => {
    const metaErr = setupVirtualRunner({ revParseMetaReply: { status: 128, stderr: "meta fail" } });
    const metaErrRes = await runStageGate({
      cwd: metaErr.cwd,
      stage: "pre-pr",
      gate: "G4",
      receipt: ".superman-ci/a.json",
      host: metaErr.host,
      now: FIXED_NOW,
    });
    expect(metaErrRes.code).toBe(2);
    expect(metaErrRes.stderr).toContain("cannot resolve repository paths for receipt: meta fail");

    for (const badMeta of ["", "/a\n/b", "\n/b\n/c", "/a\n\n/c"]) {
      const inc = setupVirtualRunner({ revParseMetaReply: { stdout: `${badMeta}\n` } });
      const incRes = await runStageGate({
        cwd: inc.cwd,
        stage: "pre-pr",
        gate: "G4",
        receipt: ".superman-ci/a.json",
        host: inc.host,
        now: FIXED_NOW,
      });
      expect(incRes.code).toBe(2);
      expect(incRes.stderr).toBe("gate pre-pr: cannot resolve repository paths for receipt\n");
    }
  });

  test("runStageGate accepts allowed nested .superman-ci and .git receipt paths and overwrites existing untracked files", async () => {
    const okRepo = setupVirtualRunner();
    for (const rel of [
      ".superman-ci/deep/nested/out.json",
      ".git/receipt.json",
      ".git/receipt-extra.json",
      ".git/superman/out.json",
      ".git/superman/receipts/out.json",
    ]) {
      const res = await runStageGate({
        cwd: okRepo.cwd,
        stage: "pre-pr",
        gate: "G4",
        receipt: rel,
        host: okRepo.host,
        now: FIXED_NOW,
      });
      expect(res.code, `${rel}: ${res.stderr}`).toBe(0);
      expect(existsSync(join(okRepo.cwd, rel))).toBe(true);
    }
    const overwrite = await runStageGate({
      cwd: okRepo.cwd,
      stage: "pre-pr",
      gate: "G4",
      receipt: ".superman-ci/deep/nested/out.json",
      host: okRepo.host,
      now: FIXED_NOW,
    });
    expect(overwrite.code).toBe(0);
  });

  test("runStageGate skips ls-files for external linked-worktree gitDir receipt paths", async () => {
    const extGitDir = mkdtempSync(join(tmpdir(), "superman-ext-git-"));
    directories.push(extGitDir);
    const extRepo = setupVirtualRunner({
      externalGitDir: extGitDir,
      lsFilesReply: { status: 128, stderr: "must not be called" },
    });
    const extRes = await runStageGate({
      cwd: extRepo.cwd,
      stage: "pre-pr",
      gate: "G4",
      receipt: join(extGitDir, "receipt.json"),
      host: extRepo.host,
      now: FIXED_NOW,
    });
    expect(extRes.code, extRes.stderr).toBe(0);
    expect(extRepo.calls.some((c) => c.args.includes("ls-files"))).toBe(false);
  });

  test("runStageGate rejects directory, symlink, sibling-prefix, commonDir-containment, ls-files error, and tracked receipt paths while accepting whitespace-only ls-files output", async () => {
    const okRepo = setupVirtualRunner();
    const extGitDir = mkdtempSync(join(tmpdir(), "superman-ext-git-"));
    directories.push(extGitDir);
    const dirTarget = join(okRepo.cwd, ".superman-ci", "subdir");
    mkdirSync(dirTarget, { recursive: true });
    const dangling = join(okRepo.cwd, ".superman-ci", "dangling.json");
    symlinkSync(join(okRepo.cwd, "does-not-exist"), dangling);
    const escapeLink = join(okRepo.cwd, ".superman-ci", "escape");
    mkdirSync(join(okRepo.cwd, "src"), { recursive: true });
    symlinkSync(join(okRepo.cwd, "src"), escapeLink);
    const siblingDir = `${okRepo.cwd}-sibling`;
    mkdirSync(join(siblingDir, ".superman-ci"), { recursive: true });
    directories.push(siblingDir);

    for (const bad of [
      dirTarget,
      dangling,
      join(escapeLink, "out.json"),
      join(siblingDir, ".superman-ci", "out.json"),
      ".git/HEAD",
      ".git/other.json",
      ".git/nested/receipt.json",
      ".git/nested/superman/out.json",
      ".git/receipt/out.json",
      ".git/receipt.json.bak",
      ".git/superman/receipts/deep/out.json",
      ".superman-ci/out.txt",
      ".superman-ci/out.json.bak",
      "sub/.superman-ci/out.json",
    ]) {
      const res = await runStageGate({
        cwd: okRepo.cwd,
        stage: "pre-pr",
        gate: "G4",
        receipt: bad,
        host: okRepo.host,
        now: FIXED_NOW,
      });
      expect(res.code, `expected rejection for ${bad}`).toBe(2);
      expect(res.stderr).toContain("receipt cannot overwrite");
    }

    const nestedParent = mkdtempSync(join(tmpdir(), "superman-commondir-"));
    directories.push(nestedParent);
    const commonRepo = setupVirtualRunner({ externalGitDir: extGitDir, commonDirOverride: dirname(okRepo.cwd) });
    const commonReject = await runStageGate({
      cwd: commonRepo.cwd,
      stage: "pre-pr",
      gate: "G4",
      receipt: ".superman-ci/out.json",
      host: commonRepo.host,
      now: FIXED_NOW,
    });
    expect(commonReject.code).toBe(2);
    expect(commonReject.stderr).toContain("receipt cannot overwrite");

    const wsTracked = setupVirtualRunner({ lsFilesReply: { stdout: "\n" } });
    const wsRes = await runStageGate({
      cwd: wsTracked.cwd,
      stage: "pre-pr",
      gate: "G4",
      receipt: ".superman-ci/untracked.json",
      host: wsTracked.host,
      now: FIXED_NOW,
    });
    expect(wsRes.code, wsRes.stderr).toBe(0);

    for (const lsFilesReply of [{ status: 128, stderr: "ls-files err" }, { stdout: ".superman-ci/tracked.json\n" }]) {
      const tr = setupVirtualRunner({ lsFilesReply });
      const trRes = await runStageGate({
        cwd: tr.cwd,
        stage: "pre-pr",
        gate: "G4",
        receipt: ".superman-ci/tracked.json",
        host: tr.host,
        now: FIXED_NOW,
      });
      expect(trRes.code).toBe(2);
      expect(trRes.stderr).toContain("receipt cannot overwrite");
    }
  });

  test("runStageGate triggers CI H/B/M validation on stage ci, GITHUB_ACTIONS true, and pre-pr GITHUB_EVENT_PATH", async () => {
    const repo = setupVirtualRunner({ headSha: MERGE_SHA });
    const eventDir = mkdtempSync(join(tmpdir(), "superman-ci-events-"));
    directories.push(eventDir);

    const noEventCi = await runStageGate({
      cwd: repo.cwd,
      stage: "ci",
      gate: "G4",
      host: repo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(noEventCi.code).toBe(1);
    expect(noEventCi.stderr).toContain("missing CI pull-request identity evidence");

    const gaTrigger = await runStageGate({
      cwd: repo.cwd,
      stage: "pre-pr",
      gate: "G4",
      host: repo.host,
      env: { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request" },
      now: FIXED_NOW,
    });
    expect(gaTrigger.code).toBe(1);
    expect(gaTrigger.stderr).toContain("missing CI pull-request identity evidence");

    const pathTrigger = await runStageGate({
      cwd: repo.cwd,
      stage: "pre-pr",
      gate: "G4",
      host: repo.host,
      env: { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: join(eventDir, "missing.json") },
      now: FIXED_NOW,
    });
    expect(pathTrigger.code).toBe(1);
    expect(pathTrigger.stderr).toContain("missing CI pull-request identity evidence");
  });

  test("runStageGate fails closed on push-to-main GITHUB_SHA mismatch", async () => {
    const mainPushRepo = setupVirtualRunner({ branch: "main", headSha: MERGE_SHA });
    const pushMismatch = await runStageGate({
      cwd: mainPushRepo.cwd,
      stage: "ci",
      gate: "G4",
      host: mainPushRepo.host,
      env: { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_SHA: HEAD_SHA },
      now: FIXED_NOW,
    });
    expect(pushMismatch.code).toBe(1);
    expect(pushMismatch.stderr).toContain(`G9: CI push identity mismatch: GITHUB_SHA=${HEAD_SHA} != ${MERGE_SHA}`);
  });

  test("runStageGate fails closed on unreadable, non-object, missing-field, and malformed-SHA pull_request event JSON", async () => {
    const repo = setupVirtualRunner({ headSha: MERGE_SHA });
    const eventDir = mkdtempSync(join(tmpdir(), "superman-ci-events-"));
    directories.push(eventDir);

    const badJsonPath = join(eventDir, "bad.json");
    writeFileSync(badJsonPath, "{not-json", "utf8");
    const badJson = await runStageGate({
      cwd: repo.cwd,
      stage: "ci",
      gate: "G4",
      host: repo.host,
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: badJsonPath },
      now: FIXED_NOW,
    });
    expect(badJson.code).toBe(1);
    expect(badJson.stderr).toContain("unreadable pull_request event JSON");

    for (const payload of ["[]", "{}"]) {
      const p = join(eventDir, `no-pr-${payload.length}.json`);
      writeFileSync(p, payload, "utf8");
      const r = await runStageGate({
        cwd: repo.cwd,
        stage: "ci",
        gate: "G4",
        host: repo.host,
        env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: p },
        now: FIXED_NOW,
      });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("pull_request evidence missing");
    }

    const emptyPr = join(eventDir, "empty-pr.json");
    writeFileSync(emptyPr, JSON.stringify({ pull_request: {} }), "utf8");
    const emptyPrRes = await runStageGate({
      cwd: repo.cwd,
      stage: "ci",
      gate: "G4",
      host: repo.host,
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: emptyPr },
      now: FIXED_NOW,
    });
    expect(emptyPrRes.code).toBe(1);
    expect(emptyPrRes.stderr).toContain("head.sha=missing is not a commit id; base.sha=");
    expect(emptyPrRes.stderr).toContain("head.ref= != ticket/demo-01");
    expect(emptyPrRes.stderr).toContain(`GITHUB_SHA=undefined != ${MERGE_SHA}`);

    const badShaPath = join(eventDir, "bad-sha.json");
    writeFileSync(
      badShaPath,
      JSON.stringify({
        pull_request: {
          head: { sha: `x${HEAD_SHA}`, ref: "ticket/demo-01" },
          base: { sha: BASE_SHA },
          merge_commit_sha: `${MERGE_SHA}z`,
        },
      }),
      "utf8",
    );
    const badShaRes = await runStageGate({
      cwd: repo.cwd,
      stage: "ci",
      gate: "G4",
      host: repo.host,
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: badShaPath, GITHUB_SHA: MERGE_SHA },
      now: FIXED_NOW,
    });
    expect(badShaRes.code).toBe(1);
    expect(badShaRes.stderr).toContain(`head.sha=x${HEAD_SHA} is not a commit id`);
    expect(badShaRes.stderr).toContain(`merge_commit_sha=${MERGE_SHA}z is not a commit id`);
  });

  test("runStageGate accepts 64-character SHA-256 H/B/M values with null merge_commit_sha", async () => {
    const eventDir = mkdtempSync(join(tmpdir(), "superman-ci-events-"));
    directories.push(eventDir);
    const sha256Base = "a".repeat(64);
    const sha256Head = "b".repeat(64);
    const sha256Merge = "c".repeat(64);
    const sha256Repo = setupVirtualRunner({
      baseSha: sha256Base,
      headSha: sha256Merge,
      parentsReply: { stdout: `${sha256Merge} ${sha256Base} ${sha256Head}\n` },
    });
    const sha256Event = join(eventDir, "sha256.json");
    writeFileSync(
      sha256Event,
      JSON.stringify({
        pull_request: {
          head: { sha: sha256Head, ref: "ticket/demo-01" },
          base: { sha: sha256Base },
          merge_commit_sha: null,
        },
      }),
      "utf8",
    );
    const sha256Res = await runStageGate({
      cwd: sha256Repo.cwd,
      stage: "ci",
      gate: "G4",
      host: sha256Repo.host,
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: sha256Event, GITHUB_SHA: sha256Merge },
      now: FIXED_NOW,
    });
    expect(sha256Res.code, sha256Res.stderr).toBe(0);
  });

  test("runStageGate fails closed on git rev-list errors and mismatched merge parent shapes", async () => {
    const eventDir = mkdtempSync(join(tmpdir(), "superman-ci-events-"));
    directories.push(eventDir);
    const validEvent = join(eventDir, "valid.json");
    writeFileSync(
      validEvent,
      JSON.stringify({
        pull_request: {
          head: { sha: HEAD_SHA, ref: "ticket/demo-01" },
          base: { sha: BASE_SHA },
        },
      }),
      "utf8",
    );
    const revListFail = setupVirtualRunner({
      headSha: MERGE_SHA,
      parentsReply: { status: 128, stderr: "rev-list err" },
    });
    const rlRes = await runStageGate({
      cwd: revListFail.cwd,
      stage: "ci",
      gate: "G4",
      host: revListFail.host,
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: validEvent, GITHUB_SHA: MERGE_SHA },
      now: FIXED_NOW,
    });
    expect(rlRes.code).toBe(1);
    expect(rlRes.stderr).toContain("identity mismatch: rev-list err");

    for (const badParents of [
      `${MERGE_SHA} ${BASE_SHA}\n`,
      `${MERGE_SHA} ${BASE_SHA} ${HEAD_SHA} ${"9".repeat(40)}\n`,
      `${MERGE_SHA} ${"9".repeat(40)} ${HEAD_SHA}\n`,
      `${MERGE_SHA} ${BASE_SHA} ${"9".repeat(40)}\n`,
    ]) {
      const badP = setupVirtualRunner({ headSha: MERGE_SHA, parentsReply: { stdout: badParents } });
      const bpRes = await runStageGate({
        cwd: badP.cwd,
        stage: "ci",
        gate: "G4",
        host: badP.host,
        env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: validEvent, GITHUB_SHA: MERGE_SHA },
        now: FIXED_NOW,
      });
      expect(bpRes.code).toBe(1);
      expect(bpRes.stderr).toContain("tested merge is not the recorded base/head integration");
    }
  });

  test("runStageGate fails closed on base or candidate lsTreeEntries errors", async () => {
    for (const opts of [{ baseEntries: null }, { candidateEntries: null }]) {
      const r = setupVirtualRunner(opts);
      const res = await runStageGate({ cwd: r.cwd, stage: "pre-pr", gate: "G4", host: r.host, now: FIXED_NOW });
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("cannot read Git trees for base or candidate");
    }
  });

  test("runStageGate attributes missing-ticket failures to G8 and multi-path policy failures to G4", async () => {
    const missingTicket = setupVirtualRunner({ branch: "ticket/demo-99" });
    const mtRes = await runStageGate({
      cwd: missingTicket.cwd,
      stage: "pre-pr",
      gate: "G8",
      host: missingTicket.host,
      now: FIXED_NOW,
    });
    expect(mtRes.code).toBe(1);
    const mtReceipt = JSON.parse(readFileSync(mtRes.receipt as string, "utf8"));
    expect(mtReceipt.prKind).toBe("ticket");
    expect(mtReceipt.results[0].gate).toBe("G8");

    const protFail = setupVirtualRunner({
      diffFiles: ["CODEOWNERS", "tsconfig.json"],
      candidateEntries: [
        { path: ".scratch/demo/spec.md", content: "# Demo\n" },
        {
          path: ".scratch/demo/issues/01-feature.md",
          content: "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
        },
        { path: "CODEOWNERS", content: "* @alice\n" },
        { path: "tsconfig.json", content: "{}\n" },
      ],
    });
    const pfRes = await runStageGate({
      cwd: protFail.cwd,
      stage: "pre-pr",
      gate: "G4",
      host: protFail.host,
      now: FIXED_NOW,
    });
    expect(pfRes.code).toBe(1);
    expect(pfRes.stderr).toContain("CODEOWNERS: G4:");
    expect(pfRes.stderr).toContain("\ntsconfig.json: G4:");
  });

  test("runStageGate G4 checks a spec PR's inventories in the Git snapshot, not on disk: a full set passes, a deleted bootstrap.json and a symlinked or unreadable file fail, and a ticket PR skips the check", async () => {
    const invFiles = makeVirtualInventoryFiles();
    const specBase = [
      { path: ".scratch/demo/spec.md", content: "# Demo\n" },
      ...invFiles.filter((f) => f.path !== ".superman/ci/bootstrap.json"),
    ];
    const specCand = [{ path: ".scratch/demo/spec.md", content: "# Demo\n" }, ...invFiles];
    const specValid = setupVirtualRunner({
      branch: "spec/demo-inv",
      diffFiles: [".superman/ci/bootstrap.json"],
      baseEntries: specBase,
      candidateEntries: specCand,
    });
    const svRes = await runStageGate({
      cwd: specValid.cwd,
      stage: "pre-pr",
      gate: "G4",
      host: specValid.host,
      now: FIXED_NOW,
    });
    expect(svRes.code, svRes.stderr).toBe(0);
    expect(JSON.parse(readFileSync(svRes.receipt as string, "utf8")).prKind).toBe("spec");

    const specDeletedBootstrap = setupVirtualRunner({
      branch: "spec/demo-inv",
      diffFiles: [".superman/ci/bootstrap.json"],
      baseEntries: specCand,
      candidateEntries: specBase,
    });
    const sdRes = await runStageGate({
      cwd: specDeletedBootstrap.cwd,
      stage: "pre-pr",
      gate: "G4",
      host: specDeletedBootstrap.host,
      now: FIXED_NOW,
    });
    expect(sdRes.code).toBe(1);
    expect(sdRes.stderr).toContain(".superman/ci/bootstrap.json: missing required policy declaration");

    const ticketWithBootstrap = setupVirtualRunner({
      branch: "ticket/demo-01",
      diffFiles: ["src/feature.ts"],
      baseEntries: [
        { path: ".scratch/demo/spec.md", content: "# Demo\n" },
        {
          path: ".scratch/demo/issues/01-feature.md",
          content: "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
        },
        { path: "tsconfig.json", content: "{}\n" },
        { path: ".superman/ci/bootstrap.json", content: JSON.stringify({ policyInputs: ["tsconfig.json"] }) },
        { path: "src/feature.ts", content: "export const v = 1;\n" },
      ],
      candidateEntries: [
        { path: ".scratch/demo/spec.md", content: "# Demo\n" },
        {
          path: ".scratch/demo/issues/01-feature.md",
          content: "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
        },
        { path: "tsconfig.json", content: "{}\n" },
        { path: ".superman/ci/bootstrap.json", content: JSON.stringify({ policyInputs: ["tsconfig.json"] }) },
        { path: "src/feature.ts", content: "export const v = 2;\n" },
      ],
    });
    const twbRes = await runStageGate({
      cwd: ticketWithBootstrap.cwd,
      stage: "pre-pr",
      gate: "G4",
      host: ticketWithBootstrap.host,
      now: FIXED_NOW,
    });
    expect(twbRes.code, twbRes.stderr).toBe(0);

    const invWithSymlink = invFiles.map((f) => (f.path === "src/sample.ts" ? { ...f, mode: "120000" } : f));
    const specSym = setupVirtualRunner({
      branch: "spec/demo-inv",
      diffFiles: [".superman/ci/bootstrap.json"],
      baseEntries: specBase,
      candidateEntries: [{ path: ".scratch/demo/spec.md", content: "# Demo\n" }, ...invWithSymlink],
    });
    const ssRes = await runStageGate({
      cwd: specSym.cwd,
      stage: "pre-pr",
      gate: "G4",
      host: specSym.host,
      now: FIXED_NOW,
    });
    expect(ssRes.code).toBe(1);
    expect(ssRes.stderr).toContain("src/sample.ts");
    expect(specSym.calls.some((c) => c.args[0] === "show" && c.args[1]?.endsWith(":src/sample.ts"))).toBe(false);

    const specBlobErr = setupVirtualRunner({
      branch: "spec/demo-inv",
      diffFiles: [".superman/ci/bootstrap.json"],
      baseEntries: specBase,
      candidateEntries: specCand,
      failShowBlobPaths: new Set(["biome.json"]),
    });
    const sbRes = await runStageGate({
      cwd: specBlobErr.cwd,
      stage: "pre-pr",
      gate: "G4",
      host: specBlobErr.host,
      now: FIXED_NOW,
    });
    expect(sbRes.code).toBe(1);
    expect(sbRes.stderr).toContain("biome.json");
  });

  const ticketLinkingSpecAndCode =
    "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n\nSee [spec](../spec.md#demo-spec) and [code](../../../src/feature.ts).\n";

  test("runStageGate G8 checks only the changed ticket's links and passes when another file has a broken link and files are unreadable", async () => {
    const citePass = setupVirtualRunner({
      diffFiles: [".scratch/demo/issues/01-feature.md"],
      candidateEntries: [
        { path: ".scratch/demo/spec.md", content: "# Demo spec\n" },
        { path: ".scratch/demo/other.md", content: "Broken [x](./missing-other.md)\n" },
        { path: ".scratch/demo/unreadable.md", content: "x\n" },
        { path: ".scratch/demo/issues/01-feature.md", content: ticketLinkingSpecAndCode },
        { path: "src/feature.ts", content: "export const v = 1;\n" },
      ],
      failShowBlobPaths: new Set([".scratch/demo/unreadable.md", "src/feature.ts"]),
    });
    const cpRes = await runStageGate({
      cwd: citePass.cwd,
      stage: "pre-pr",
      gate: "G8",
      host: citePass.host,
      now: FIXED_NOW,
    });
    expect(cpRes.code, cpRes.stderr).toBe(0);
  });

  test("runStageGate G8 refuses a changed ticket whose link target is a symlink", async () => {
    const citeSym = setupVirtualRunner({
      diffFiles: [".scratch/demo/issues/01-feature.md"],
      candidateEntries: [
        { path: ".scratch/demo/spec.md", content: "# Demo spec\n", mode: "120000" },
        { path: ".scratch/demo/issues/01-feature.md", content: ticketLinkingSpecAndCode },
        { path: "src/feature.ts", content: "export const v = 1;\n" },
      ],
    });
    const csRes = await runStageGate({
      cwd: citeSym.cwd,
      stage: "pre-pr",
      gate: "G8",
      host: citeSym.host,
      now: FIXED_NOW,
    });
    expect(csRes.code).toBe(1);
    expect(csRes.stderr).toContain("G8: .scratch/demo/issues/01-feature.md:");
  });

  test("runStageGate passes G4 on a chore branch and reports G8 and G9 as n/a with exit 0", async () => {
    const choreRepo = setupVirtualRunner({
      branch: "chore/wiki-update",
      diffFiles: ["wiki/guide.md"],
      candidateEntries: [
        { path: ".scratch/demo/spec.md", content: "# Demo\n" },
        { path: "wiki/guide.md", content: "# Guide\n" },
      ],
    });
    const choreG4 = await runStageGate({
      cwd: choreRepo.cwd,
      stage: "pre-pr",
      gate: "G4",
      host: choreRepo.host,
      now: FIXED_NOW,
    });
    expect(choreG4.code, choreG4.stderr).toBe(0);
    expect(JSON.parse(readFileSync(choreG4.receipt as string, "utf8")).prKind).toBe("chore");
    const choreG8 = await runStageGate({
      cwd: choreRepo.cwd,
      stage: "pre-pr",
      gate: "G8",
      host: choreRepo.host,
      now: FIXED_NOW,
    });
    expect(choreG8.code).toBe(0);
    expect(choreG8.stdout).toBe("G8: n/a (chore-kind)\n");
    const choreG9 = await runStageGate({
      cwd: choreRepo.cwd,
      stage: "pre-pr",
      gate: "G9",
      host: choreRepo.host,
      now: FIXED_NOW,
    });
    expect(choreG9.code).toBe(0);
    expect(choreG9.stdout).toBe("G9: n/a (chore-kind)\n");
  });

  test("runStageGate reports G4, G8, and G9 as n/a on main and exits 1", async () => {
    const mainRepo = setupVirtualRunner({ branch: "main", diffFiles: ["src/feature.ts"] });
    const mainG4 = await runStageGate({
      cwd: mainRepo.cwd,
      stage: "pre-pr",
      gate: "G4",
      host: mainRepo.host,
      now: FIXED_NOW,
    });
    expect(mainG4.code).toBe(1);
    expect(mainG4.stderr).toBe("G4: n/a (post-merge run on main); no passing gate result\n");
    const mainG8 = await runStageGate({
      cwd: mainRepo.cwd,
      stage: "pre-pr",
      gate: "G8",
      host: mainRepo.host,
      now: FIXED_NOW,
    });
    expect(mainG8.code).toBe(1);
    expect(mainG8.stderr).toBe("G8: n/a (main-kind); no passing gate result\n");
    const mainG9 = await runStageGate({
      cwd: mainRepo.cwd,
      stage: "pre-pr",
      gate: "G9",
      host: mainRepo.host,
      now: FIXED_NOW,
    });
    expect(mainG9.code).toBe(1);
    expect(mainG9.stderr).toBe("G9: n/a (main-kind); no passing gate result\n");
  });

  test("runStageGate passes G4 on the default ticket branch when config.branches is omitted, and G8 on a branch of a configured ticket template", async () => {
    const omittedBr = setupVirtualRunner({ omitBranches: true });
    expect(
      (await runStageGate({ cwd: omittedBr.cwd, stage: "pre-pr", gate: "G4", host: omittedBr.host, now: FIXED_NOW }))
        .code,
    ).toBe(0);
    const customBr = setupVirtualRunner({
      branch: "work/demo-01",
      customBranches: { spec: "plan/{slug}", ticket: "work/{slug}-{nn}" },
    });
    const customBrRes = await runStageGate({
      cwd: customBr.cwd,
      stage: "pre-pr",
      gate: "G8",
      host: customBr.host,
      now: FIXED_NOW,
    });
    expect(customBrRes.code, customBrRes.stderr).toBe(0);
    expect(customBrRes.stdout).toBe("G8: pass\n");
  });

  test("runStageGate G9 fails when a policy input that bootstrap.json names is missing", async () => {
    const withPolicyInput = setupVirtualRunner({
      diffFiles: ["test/feature.test.ts"],
      bootstrapBlobOverride: JSON.stringify({ policyInputs: ["src/policy.ts"] }),
      candidateEntries: [
        { path: ".scratch/demo/spec.md", content: "# Demo\n" },
        {
          path: ".scratch/demo/issues/01-feature.md",
          content: "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
        },
        { path: "test/feature.test.ts", content: "export const t = 1;\n" },
      ],
    });
    const piRes = await runStageGate({
      cwd: withPolicyInput.cwd,
      stage: "pre-pr",
      gate: "G9",
      host: withPolicyInput.host,
      now: FIXED_NOW,
    });
    expect(piRes.code).toBe(1);
    expect(piRes.stderr).toContain("reviewed policy input missing, aliased or changed: src/policy.ts");
  });

  test("runStageGate G9 ignores the policyInputs of a bootstrap.json that is malformed, is no object, lacks the field, or lists a non-string entry", async () => {
    for (const bootstrapContent of [
      "{invalid",
      "[]",
      JSON.stringify({ policyInputs: ["src/policy.ts", 123] }),
      JSON.stringify({}),
    ]) {
      const ignoredPi = setupVirtualRunner({
        diffFiles: ["src/feature.ts"],
        bootstrapBlobOverride: bootstrapContent,
      });
      const res = await runStageGate({
        cwd: ignoredPi.cwd,
        stage: "pre-pr",
        gate: "G9",
        host: ignoredPi.host,
        now: FIXED_NOW,
      });
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("G9: no added or changed test files");
    }
  });

  test("runStageGate G9 fails a refactor ticket when Git cannot list its commits", async () => {
    const refEmpty = setupVirtualRunner({
      baseEntries: [
        { path: ".scratch/demo/spec.md", content: "# Demo\n" },
        {
          path: ".scratch/demo/issues/01-feature.md",
          content: "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** refactor\n",
        },
        { path: "src/feature.ts", content: "export const v = 1;\n" },
      ],
      candidateEntries: [
        { path: ".scratch/demo/spec.md", content: "# Demo\n" },
        {
          path: ".scratch/demo/issues/01-feature.md",
          content: "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** refactor\n",
        },
        { path: "src/feature.ts", content: "export const v = 2;\n" },
      ],
    });
    const reRes = await runStageGate({
      cwd: refEmpty.cwd,
      stage: "pre-pr",
      gate: "G9",
      host: refEmpty.host,
      now: FIXED_NOW,
    });
    expect(reRes.code).toBe(1);
    expect(reRes.stderr).toContain("G9:");
  });

  const nightlyPrevSha = "4".repeat(40);
  const nightlyValidToolAssets = JSON.stringify({
    deno: {
      version: "2.9.8",
      "linux-x64": {
        url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
        sha256: "a".repeat(64),
        binarySha256: "b".repeat(64),
        status: "accepted",
        approval: "gate1-preparation.md#64",
      },
    },
  });
  const nightlyValidBiome = JSON.stringify({
    linter: {
      enabled: true,
      rules: {
        suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" },
        complexity: {
          noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 15 } },
          noExcessiveLinesPerFunction: {
            level: "info",
            options: { maxLines: 50, skipBlankLines: false, skipIifes: false },
          },
          useMaxParams: { level: "info", options: { max: 4 } },
        },
      },
    },
  });
  const nightlyBiomePassRows: Row[] = [
    [({ args }) => args.includes("biome") && args.includes("--version"), { stdout: "Version: 2.4.10\n" }],
    [({ args }) => args.includes("biome") && args.includes("ci"), { stdout: JSON.stringify({ diagnostics: [] }) }],
  ];
  const nightlyBiomeFailRows: Row[] = [
    [({ args }) => args.includes("biome") && args.includes("--version"), { stdout: "Version: 2.4.10\n" }],
    [
      ({ args }) => args.includes("biome") && args.includes("ci"),
      {
        status: 1,
        stdout: JSON.stringify({
          diagnostics: [
            { severity: "error", category: "lint/suspicious/noExplicitAny", description: "Unexpected any" },
          ],
        }),
      },
    ],
  ];

  test("runStageGate nightly defaults base to HEAD^1^{commit} and forwards evaluation.tools", async () => {
    const nightlyPrev = setupVirtualRunner({
      branch: "main",
      baseSha: nightlyPrevSha,
      baseReply: { status: 128, stderr: "no origin/main" },
      nightlyPrevReply: { stdout: `${nightlyPrevSha}\n` },
      diskFiles: {
        ".superman/ci/tool-assets.json": nightlyValidToolAssets,
        ".superman/ci/bootstrap.json": JSON.stringify({ tools: { biome: "2.4.10" } }),
        "biome.json": nightlyValidBiome,
      },
      extraRows: nightlyBiomePassRows,
    });
    const npRes = await runStageGate({
      cwd: nightlyPrev.cwd,
      stage: NIGHTLY_STAGE,
      gate: "G10",
      host: nightlyPrev.host,
      env: { SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(npRes.code, npRes.stderr).toBe(0);
    const npReceipt = JSON.parse(readFileSync(npRes.receipt as string, "utf8"));
    expect(npReceipt.baseSha).toBe(nightlyPrevSha);
    expect(npReceipt.tools).toEqual({ superman: RELEASE_VERSION, node: process.versions.node, biome: "2.4.10" });
  });

  test("runStageGate nightly honors an explicit --base override", async () => {
    const nightlyExplicit = setupVirtualRunner({
      branch: "main",
      baseRef: "refs/heads/custom-base",
      baseSha: BASE_SHA,
      nightlyPrevReply: { stdout: `${nightlyPrevSha}\n` },
      diskFiles: {
        ".superman/ci/tool-assets.json": nightlyValidToolAssets,
        "biome.json": nightlyValidBiome,
      },
      extraRows: nightlyBiomePassRows,
    });
    const neRes = await runStageGate({
      cwd: nightlyExplicit.cwd,
      stage: NIGHTLY_STAGE,
      base: "refs/heads/custom-base",
      gate: "G10",
      host: nightlyExplicit.host,
      env: { SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(neRes.code, neRes.stderr).toBe(0);
    expect(JSON.parse(readFileSync(neRes.receipt as string, "utf8")).baseSha).toBe(BASE_SHA);
  });

  test("runStageGate nightly exits 2 when both HEAD^1^{commit} and HEAD^{commit} fail", async () => {
    const nightlyNoHead = setupVirtualRunner({
      branch: "main",
      nightlyPrevReply: { status: 128, stderr: "no parent" },
      headReply: { status: 128, stderr: "unborn" },
    });
    const nhRes = await runStageGate({
      cwd: nightlyNoHead.cwd,
      stage: NIGHTLY_STAGE,
      gate: "G10",
      host: nightlyNoHead.host,
      env: { SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(nhRes.code).toBe(2);
    expect(nhRes.stderr).toBe("gate nightly: cannot resolve nightly base: unborn\n");
  });

  test("runStageGate nightly routes scoped G4 through evaluateQualityDriver", async () => {
    const nightlyG4 = setupVirtualRunner({
      branch: "main",
      baseSha: nightlyPrevSha,
      nightlyPrevReply: { stdout: `${nightlyPrevSha}\n` },
      diskFiles: { ".superman/ci/tool-assets.json": nightlyValidToolAssets },
    });
    const ng4Res = await runStageGate({
      cwd: nightlyG4.cwd,
      stage: NIGHTLY_STAGE,
      gate: "G4",
      host: nightlyG4.host,
      env: { SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(ng4Res.code).toBe(1);
    const ng4Receipt = JSON.parse(readFileSync(ng4Res.receipt as string, "utf8"));
    expect(ng4Receipt.executionIdentity).toBeDefined();
    expect(ng4Receipt.results[0]).toMatchObject({ gate: "G4", status: "fail", kind: "policy-refusal" });
  });

  test("runStageGate CI rejects non-push events on main as missing PR evidence", async () => {
    const mainNonPush = setupVirtualRunner({ branch: "main", headSha: HEAD_SHA });
    const mnpRes = await runStageGate({
      cwd: mainNonPush.cwd,
      stage: "ci",
      gate: "G4",
      host: mainNonPush.host,
      env: { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request", GITHUB_SHA: HEAD_SHA },
      now: FIXED_NOW,
    });
    expect(mnpRes.code).toBe(1);
    expect(mnpRes.stderr).toContain("G9: missing CI pull-request identity evidence");
  });

  test("runStageGate emits GitHub Actions annotations only when GITHUB_ACTIONS is true and annotations are non-empty", async () => {
    const ciPassAnnot = setupVirtualRunner({
      branch: "main",
      diskFiles: { ".superman/ci/tool-assets.json": nightlyValidToolAssets, "biome.json": nightlyValidBiome },
      extraRows: nightlyBiomePassRows,
    });
    const ghaPass = await runStageGate({
      cwd: ciPassAnnot.cwd,
      stage: "ci",
      gate: "G10",
      host: ciPassAnnot.host,
      env: { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_SHA: HEAD_SHA, SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(ghaPass.code, ghaPass.stderr).toBe(0);
    expect(ghaPass.stderr).toBe("");

    const ciFailAnnot = setupVirtualRunner({
      branch: "main",
      diskFiles: { ".superman/ci/tool-assets.json": nightlyValidToolAssets, "biome.json": nightlyValidBiome },
      extraRows: nightlyBiomeFailRows,
    });
    const ghaFail = await runStageGate({
      cwd: ciFailAnnot.cwd,
      stage: "ci",
      gate: "G10",
      host: ciFailAnnot.host,
      env: { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_SHA: HEAD_SHA, SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(ghaFail.code).toBe(1);
    expect(ghaFail.stderr).toContain("::error title=G10 (linux-x64)::");

    const localFailAnnot = setupVirtualRunner({
      branch: "ticket/demo-01",
      diskFiles: { "biome.json": nightlyValidBiome },
      candidateEntries: [
        { path: ".scratch/demo/spec.md", content: "# Demo spec\n" },
        { path: "biome.json", content: nightlyValidBiome },
        { path: "src/feature.ts", content: "export const v = 1;\n" },
      ],
      extraRows: nightlyBiomeFailRows,
    });
    const nonGhaFail = await runStageGate({
      cwd: localFailAnnot.cwd,
      stage: "pre-pr",
      gate: "G10",
      host: localFailAnnot.host,
      env: { SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(nonGhaFail.code).toBe(1);
    expect(nonGhaFail.stderr).not.toContain("::error ");
  });

  const policyFullNightlyGates = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];
  const makePolicyStagesBootstrap = (gates: string[], declarations?: Record<string, unknown>[]) =>
    JSON.stringify({
      policyInputs: [],
      stages: {
        "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1"] },
        "pre-pr": { feedback: "partial", scope: "staged", gates },
        ci: { feedback: "partial", scope: "staged", gates },
        nightly: { feedback: "full", scope: "full", gates: policyFullNightlyGates },
      },
      ...(declarations ? { declarations } : {}),
    });
  const countPolicyLsTrees = (calls: { program: string; args: string[] }[]) =>
    calls.filter((c) => c.program === "git" && c.args[0] === "ls-tree" && !c.args.includes("--name-only")).length;
  const policyG4G8Bootstrap = makePolicyStagesBootstrap(["G4", "G8"]);
  const policyG4G8TicketEntries: VirtualTreeEntry[] = [
    { path: ".scratch/demo/spec.md", content: "# Demo spec\n" },
    {
      path: ".scratch/demo/issues/01-feature.md",
      content: "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    },
    { path: "src/feature.ts", content: "export const v = 1;\n" },
    { path: ".superman/ci/bootstrap.json", content: policyG4G8Bootstrap },
  ];
  const replayCloneRows: Row[] = [
    [
      ({ program, args }) => program === "git" && args.includes("clone"),
      ({ args }) => {
        const dest = args.at(-1) as string;
        mkdirSync(dest, { recursive: true });
        writeFile(dest, "test/feature.test.ts", "export const ok = true;\n");
        return { stdout: "" };
      },
    ],
    [
      ({ program, args }) =>
        program === "git" &&
        (args.includes("read-tree") ||
          args.includes("checkout-index") ||
          args.includes("update-ref") ||
          args.includes("restore")),
      { stdout: "" },
    ],
  ];

  test("runStageGate memoizes G4 and G8 from one policy-only evaluation and preserves prKind", async () => {
    const memoRepo = setupVirtualRunner({
      diskFiles: { ".superman/ci/bootstrap.json": policyG4G8Bootstrap },
      baseEntries: policyG4G8TicketEntries,
      candidateEntries: policyG4G8TicketEntries,
    });
    const memoRes = await runStageGate({
      cwd: memoRepo.cwd,
      stage: "pre-pr",
      host: memoRepo.host,
      env: { SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(memoRes.code, memoRes.stderr).toBe(0);
    const memoReceipt = JSON.parse(readFileSync(memoRes.receipt as string, "utf8"));
    expect(memoReceipt.prKind).toBe("ticket");
    expect(memoReceipt.results).toEqual([
      { gate: "G4", status: "pass" },
      { gate: "G8", status: "pass" },
    ]);
    expect(countPolicyLsTrees(memoRepo.calls)).toBe(10);
  });

  test("runStageGate avoids duplicate G8 evaluation when G4 path policy fails", async () => {
    const g4OnlyFail = setupVirtualRunner({
      diffFiles: ["CODEOWNERS"],
      diskFiles: { ".superman/ci/bootstrap.json": policyG4G8Bootstrap },
      baseEntries: policyG4G8TicketEntries,
      candidateEntries: [
        { path: ".scratch/demo/spec.md", content: "# Demo spec\n" },
        {
          path: ".scratch/demo/issues/01-feature.md",
          content: "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
        },
        { path: "CODEOWNERS", content: "* @alice\n" },
        { path: ".superman/ci/bootstrap.json", content: policyG4G8Bootstrap },
      ],
    });
    const g4OnlyRes = await runStageGate({
      cwd: g4OnlyFail.cwd,
      stage: "pre-pr",
      host: g4OnlyFail.host,
      env: { SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(g4OnlyRes.code).toBe(1);
    const g4OnlyReceipt = JSON.parse(readFileSync(g4OnlyRes.receipt as string, "utf8"));
    expect(g4OnlyReceipt.results[0]).toMatchObject({ gate: "G4", status: "fail" });
    expect(g4OnlyReceipt.results[1]).toEqual({ gate: "G8", status: "fail", reason: "G8: missing result" });
    expect(countPolicyLsTrees(g4OnlyFail.calls)).toBe(20);
  });

  test("runStageGate falls back cleanly to a missing G4 result when traceability fails on G4 pre-load", async () => {
    const traceFail = setupVirtualRunner({
      branch: "ticket/demo-99",
      diskFiles: { ".superman/ci/bootstrap.json": policyG4G8Bootstrap },
      baseEntries: policyG4G8TicketEntries,
      candidateEntries: policyG4G8TicketEntries,
    });
    const traceRes = await runStageGate({
      cwd: traceFail.cwd,
      stage: "pre-pr",
      host: traceFail.host,
      env: { SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(traceRes.code).toBe(1);
    const traceReceipt = JSON.parse(readFileSync(traceRes.receipt as string, "utf8"));
    expect(traceReceipt.results[0]).toEqual({ gate: "G4", status: "fail", reason: "G4: missing result" });
    expect(traceReceipt.results[1]).toMatchObject({ gate: "G8", status: "fail" });
  });

  test("runStageGate skips G8 pre-load for G9-only stages and propagates refactorReplay", async () => {
    const bootG9 = makePolicyStagesBootstrap(["G9"]);
    const refactorEntries: VirtualTreeEntry[] = [
      { path: ".scratch/demo/spec.md", content: "# Demo spec\n" },
      {
        path: ".scratch/demo/issues/01-feature.md",
        content: "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** refactor\n",
      },
      { path: "src/feature.ts", content: "export const v = 1;\n" },
      { path: ".superman/ci/bootstrap.json", content: bootG9 },
    ];
    const refactorRepo = setupVirtualRunner({
      diskFiles: { ".superman/ci/bootstrap.json": bootG9 },
      baseEntries: refactorEntries,
      candidateEntries: refactorEntries,
      extraRows: [
        [({ program, args }) => program === "git" && args.includes("--reverse"), { stdout: `${HEAD_SHA}\n` }],
        ...replayCloneRows,
        [({ program, args }) => program === "vitest" || args.includes("vitest"), { status: 0, stdout: "" }],
      ],
    });
    const refRes = await runStageGate({
      cwd: refactorRepo.cwd,
      stage: "pre-pr",
      host: refactorRepo.host,
      env: { SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(refRes.code, refRes.stderr).toBe(0);
    const refReceipt = JSON.parse(readFileSync(refRes.receipt as string, "utf8"));
    expect(refReceipt.results).toEqual([{ gate: "G9", status: "pass" }]);
    expect(refReceipt.refactorReplay).toEqual({
      baseSha: BASE_SHA,
      candidateSha: HEAD_SHA,
      commits: [{ sha: HEAD_SHA, status: "pass" }],
    });
    expect(countPolicyLsTrees(refactorRepo.calls)).toBe(10);
  });

  test("runStageGate propagates behaviorReplay on a G9-only stage for behavior tickets", async () => {
    const bootG9 = makePolicyStagesBootstrap(["G9"]);
    const behaviorBaseEntries: VirtualTreeEntry[] = [
      { path: ".scratch/demo/spec.md", content: "# Demo spec\n" },
      {
        path: ".scratch/demo/issues/01-feature.md",
        content: "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
      },
      { path: "src/feature.ts", content: "export const v = 1;\n" },
      { path: "test/feature.test.ts", content: "export const t = 1;\n" },
      { path: ".superman/ci/bootstrap.json", content: bootG9 },
    ];
    const behaviorCandEntries = behaviorBaseEntries.map((e) =>
      e.path === "test/feature.test.ts" ? { ...e, content: "export const t = 2;\n" } : e,
    );
    const behaviorRepo = setupVirtualRunner({
      diskFiles: { ".superman/ci/bootstrap.json": bootG9 },
      baseEntries: behaviorBaseEntries,
      candidateEntries: behaviorCandEntries,
      diffFiles: ["src/feature.ts", "test/feature.test.ts"],
      extraRows: [
        ...replayCloneRows,
        [
          ({ program, args }) => program === "vitest" || args.includes("vitest"),
          ({ args, cwd: callCwd, env: callEnv }) => {
            const outIdx = args.indexOf("--outputFile");
            const reportPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
            const completionPath = callEnv?.SUPERMAN_REPLAY_COMPLETION;
            const pass = Boolean(callCwd?.endsWith("/candidate"));
            const testFile = join(callCwd ?? "", "test/feature.test.ts");
            if (reportPath) {
              writeFileSync(
                reportPath,
                JSON.stringify({
                  numTotalTestSuites: 1,
                  numPassedTestSuites: pass ? 1 : 0,
                  numFailedTestSuites: pass ? 0 : 1,
                  numPendingTestSuites: 0,
                  numTotalTests: 1,
                  numPassedTests: pass ? 1 : 0,
                  numFailedTests: pass ? 0 : 1,
                  numPendingTests: 0,
                  numTodoTests: 0,
                  success: pass,
                  testResults: [
                    {
                      name: testFile,
                      status: pass ? "passed" : "failed",
                      message: "",
                      assertionResults: [
                        {
                          ancestorTitles: [],
                          title: "returns 2",
                          fullName: "returns 2",
                          status: pass ? "passed" : "failed",
                          failureMessages: pass ? [] : ["AssertionError: expected 1 to be 2"],
                        },
                      ],
                    },
                  ],
                }),
              );
            }
            if (completionPath) {
              writeFileSync(
                completionPath,
                JSON.stringify({
                  schema: 1,
                  modules: 1,
                  tests: [{ file: testFile, fullName: "returns 2", status: pass ? "passed" : "failed" }],
                  suiteErrors: 0,
                  unhandledErrors: 0,
                  hookFailures: 0,
                  unfinishedHooks: 0,
                  reason: pass ? "passed" : "failed",
                }),
              );
            }
            return {
              status: pass ? 0 : 1,
              stdout: reportPath ? `JSON report written to ${reportPath}\n` : "",
              stderr: "",
            };
          },
        ],
      ],
    });
    const behRes = await runStageGate({
      cwd: behaviorRepo.cwd,
      stage: "pre-pr",
      host: behaviorRepo.host,
      env: { SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(behRes.code, behRes.stderr).toBe(0);
    const behReceipt = JSON.parse(readFileSync(behRes.receipt as string, "utf8"));
    expect(behReceipt.results).toEqual([{ gate: "G9", status: "pass" }]);
    expect(behReceipt.behaviorReplay).toMatchObject({
      tests: ["test/feature.test.ts"],
      baseOutcome: { status: "feature-red", classification: "assertion" },
      candidateOutcome: { status: "pass" },
    });
  });

  test.each([
    {
      kind: "regression-test",
      gateReason: "regression-test ticket",
      changedPath: "test/feature.test.ts",
      candidateContent: "export const t = 2;\n",
    },
    {
      kind: "knowledge",
      gateReason: "knowledge-only ticket",
      changedPath: "wiki/topic.md",
      candidateContent: "Updated topic\n",
    },
  ])(
    "runStageGate full stage keeps the $kind G9 n/a reason through a bootstrap declaration",
    async ({ kind, gateReason, changedPath, candidateContent }) => {
      const boot = makePolicyStagesBootstrap(
        ["G4", "G5", "G9"],
        [
          {
            gate: "G5",
            stage: "pre-pr",
            leg: "linux-x64",
            status: "n/a",
            reason: "empty duplication corpus",
          },
          {
            gate: "G9",
            stage: "pre-pr",
            leg: "linux-x64",
            status: "n/a",
            reason: "non-code PR kind (spec/chore or knowledge-only ticket); no code replay applies",
          },
        ],
      );
      const ticketPath = ".scratch/demo/issues/01-feature.md";
      const baseEntries: VirtualTreeEntry[] = [
        { path: ".scratch/demo/spec.md", content: "# Demo spec\n" },
        {
          path: ticketPath,
          content: `# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** ${kind}\n`,
        },
        { path: "test/feature.test.ts", content: "export const t = 1;\n" },
        { path: "wiki/topic.md", content: "# Topic\n" },
        { path: ".superman/ci/bootstrap.json", content: boot },
      ];
      const candidateEntries = baseEntries.map((entry) => {
        if (entry.path === ticketPath) {
          return {
            ...entry,
            content: `# 01: Feature\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** ${kind}\n`,
          };
        }
        return entry.path === changedPath ? { ...entry, content: candidateContent } : entry;
      });
      const repo = setupVirtualRunner({
        diskFiles: { ".superman/ci/bootstrap.json": boot },
        baseEntries,
        candidateEntries,
        diffFiles: [ticketPath, changedPath],
      });
      const res = await runStageGate({
        cwd: repo.cwd,
        stage: "pre-pr",
        host: repo.host,
        env: { SUPERMAN_LEG: "linux-x64" },
        now: FIXED_NOW,
      });
      expect(res.code, res.stderr).toBe(0);
      const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8"));
      expect(receipt.results).toEqual([
        { gate: "G4", status: "pass" },
        { gate: "G5", status: "n/a", reason: "empty duplication corpus" },
        { gate: "G9", status: "n/a", reason: gateReason },
      ]);
      expect(receipt.declarations).toContainEqual({
        gate: "G5",
        stage: "pre-pr",
        leg: "linux-x64",
        status: "n/a",
        reason: "empty duplication corpus",
      });
      expect(receipt.declarations).toContainEqual({
        gate: "G9",
        stage: "pre-pr",
        leg: "linux-x64",
        status: "n/a",
        reason: gateReason,
      });
    },
  );

  test("runStageGate full stage keeps the declared G9 n/a reason for a non-base-only PR kind", async () => {
    const boot = makePolicyStagesBootstrap(
      ["G4", "G5", "G9"],
      [
        {
          gate: "G5",
          stage: "pre-pr",
          leg: "linux-x64",
          status: "n/a",
          reason: "empty duplication corpus",
        },
        {
          gate: "G9",
          stage: "pre-pr",
          leg: "linux-x64",
          status: "n/a",
          reason: "non-code PR kind (spec/chore or knowledge-only ticket); no code replay applies",
        },
      ],
    );
    const baseEntries: VirtualTreeEntry[] = [
      { path: "wiki/topic.md", content: "# Topic\n" },
      { path: ".superman/ci/bootstrap.json", content: boot },
    ];
    const candidateEntries = baseEntries.map((entry) =>
      entry.path === "wiki/topic.md" ? { ...entry, content: "# Topic\n\nUpdated.\n" } : entry,
    );
    const repo = setupVirtualRunner({
      branch: "chore/wiki-demo",
      diskFiles: { ".superman/ci/bootstrap.json": boot },
      baseEntries,
      candidateEntries,
      diffFiles: ["wiki/topic.md"],
    });
    const res = await runStageGate({
      cwd: repo.cwd,
      stage: "pre-pr",
      host: repo.host,
      env: { SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(res.code, res.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8"));
    expect(receipt.results).toEqual([
      { gate: "G4", status: "pass" },
      { gate: "G5", status: "n/a", reason: "empty duplication corpus" },
      {
        gate: "G9",
        status: "n/a",
        reason: "non-code PR kind (spec/chore or knowledge-only ticket); no code replay applies",
      },
    ]);
    expect(receipt.declarations).toContainEqual({
      gate: "G9",
      stage: "pre-pr",
      leg: "linux-x64",
      status: "n/a",
      reason: "non-code PR kind (spec/chore or knowledge-only ticket); no code replay applies",
    });
  });

  test("runStageGate full stage leaves an undeclared G9 failure reason unrewritten for regression-test tickets", async () => {
    const boot = makePolicyStagesBootstrap(
      ["G4", "G5", "G9"],
      [
        {
          gate: "G5",
          stage: "pre-pr",
          leg: "linux-x64",
          status: "n/a",
          reason: "empty duplication corpus",
        },
      ],
    );
    const ticketPath = ".scratch/demo/issues/01-feature.md";
    const baseEntries: VirtualTreeEntry[] = [
      { path: ".scratch/demo/spec.md", content: "# Demo spec\n" },
      {
        path: ticketPath,
        content: "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** regression-test\n",
      },
      { path: "test/feature.test.ts", content: "export const t = 1;\n" },
      { path: ".superman/ci/bootstrap.json", content: boot },
    ];
    const candidateEntries = baseEntries.map((entry) => {
      if (entry.path === ticketPath) {
        return {
          ...entry,
          content: "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** regression-test\n",
        };
      }
      return entry.path === "test/feature.test.ts" ? { ...entry, content: "export const t = 2;\n" } : entry;
    });
    const repo = setupVirtualRunner({
      diskFiles: { ".superman/ci/bootstrap.json": boot },
      baseEntries,
      candidateEntries,
      diffFiles: [ticketPath, "test/feature.test.ts"],
    });
    const res = await runStageGate({
      cwd: repo.cwd,
      stage: "pre-pr",
      host: repo.host,
      env: { SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(res.code).toBe(1);
    const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8"));
    const g9 = receipt.results.find((entry: { gate: string }) => entry.gate === "G9");
    expect(g9).toMatchObject({ gate: "G9", status: "fail" });
    expect(g9.reason).toContain("undeclared n/a");
    expect(g9.reason).not.toBe("regression-test ticket");
  });

  test("runStageGate resolves GITHUB_HEAD_REF, emits deno in tools, and marks scoped G4 receipts", async () => {
    const ghRefRepo = setupVirtualRunner({ branch: "" });
    const runtimeHolder = globalThis as Record<string, unknown>;
    const runtimeKey = `De${"no"}`;
    const prevRuntime = runtimeHolder[runtimeKey];
    try {
      runtimeHolder[runtimeKey] = { version: { deno: "2.9.8" } };
      const res = await runStageGate({
        cwd: ghRefRepo.cwd,
        stage: "pre-pr",
        gate: "G4",
        host: ghRefRepo.host,
        env: { GITHUB_HEAD_REF: "ticket/demo-01" },
        now: FIXED_NOW,
      });
      expect(res.code, res.stderr).toBe(0);
      const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8"));
      expect(receipt.branch).toBe("ticket/demo-01");
      expect(receipt.stage).toBe("scoped");
      expect(receipt.scope).toEqual(["G4"]);
      expect(receipt.satisfiesFullBar).toBe(false);
      expect(receipt.tools).toEqual({ superman: RELEASE_VERSION, deno: "2.9.8" });
      expect(Object.hasOwn(receipt.tools, "node")).toBe(false);
    } finally {
      if (prevRuntime === undefined) delete runtimeHolder[runtimeKey];
      else runtimeHolder[runtimeKey] = prevRuntime;
    }
  });

  test("runStageGate lazily loads referenced non-Markdown blobs for inline path:line citations without fetching unrelated files", async () => {
    const ticketWithLineCite =
      "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n\nSee `src/foo.ts:2`.\n";
    const threeLineRepo = setupVirtualRunner({
      diffFiles: [".scratch/demo/issues/01-feature.md"],
      candidateEntries: [
        { path: ".scratch/demo/spec.md", content: "# Demo\n" },
        { path: ".scratch/demo/issues/01-feature.md", content: ticketWithLineCite },
        { path: "src/foo.ts", content: "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n" },
        { path: "src/unrelated.ts", content: "export const u = 0;\n" },
      ],
    });
    const citeOk = await runStageGate({
      cwd: threeLineRepo.cwd,
      stage: "pre-pr",
      gate: "G8",
      host: threeLineRepo.host,
      now: FIXED_NOW,
    });
    expect(citeOk.code, citeOk.stderr).toBe(0);
    expect(
      threeLineRepo.calls.some(
        (c) => c.program === "git" && c.args[0] === "show" && c.args[1]?.endsWith(":src/unrelated.ts"),
      ),
    ).toBe(false);

    const oneLineRepo = setupVirtualRunner({
      diffFiles: [".scratch/demo/issues/01-feature.md"],
      candidateEntries: [
        { path: ".scratch/demo/spec.md", content: "# Demo\n" },
        { path: ".scratch/demo/issues/01-feature.md", content: ticketWithLineCite },
        { path: "src/foo.ts", content: "export const onlyOneLine = 1;" },
      ],
    });
    const citeOutOfRange = await runStageGate({
      cwd: oneLineRepo.cwd,
      stage: "pre-pr",
      gate: "G8",
      host: oneLineRepo.host,
      now: FIXED_NOW,
    });
    expect(citeOutOfRange.code).toBe(1);
    expect(citeOutOfRange.stderr).toContain("src/foo.ts:2 is out of range");
  });

  test("runStageGate forwards config.identity.approvers to nightly G6, falls back to HEAD^{commit}, handles missing repo config with exit 2, and records receipt.unarmed", async () => {
    const noConfigDir = mkdtempSync(join(tmpdir(), "superman-noconfig-"));
    directories.push(noConfigDir);
    const noCfgRes = await runStageGate({
      cwd: noConfigDir,
      stage: "pre-pr",
      gate: "G4",
      host: responderHost([[({ program }) => program === "git", { stdout: `${noConfigDir}\n` }]]).host,
      now: FIXED_NOW,
    });
    expect(noCfgRes.code).toBe(2);

    const nightlyApproverRepo = setupVirtualRunner({
      branch: "main",
      baseSha: HEAD_SHA,
      headSha: HEAD_SHA,
      diskFiles: {
        ".superman/ci/tool-assets.json": nightlyValidToolAssets,
        ".superman/ci/bootstrap.json": JSON.stringify({
          policyInputs: [],
          declarations: { G6: { nightly: { status: "n/a", reason: "daily-skip" } } },
          ruleDeclarations: [{ rule: "SUP-007", stage: "nightly", leg: "linux-x64", reason: "no trivyignore" }],
        }),
        ".superman/ci/broad-audit-state.json": JSON.stringify({
          version: 1,
          activatedAt: "2026-12-01T00:00:00.000Z",
          findings: [
            {
              id: "f-alice",
              kind: "noncritical-regression",
              severity: "noncritical",
              status: "triaged",
              owner: "alice",
              openedAt: "2026-12-05T00:00:00.000Z",
            },
          ],
        }),
      },
      extraRows: [
        [({ args }) => args.includes("archgate") && args.includes("--version"), { stdout: "0.28.4\n" }],
        [
          ({ args }) => args.includes("archgate") && args.includes("check"),
          { stdout: JSON.stringify({ pass: true, totalViolations: 0, results: [], unarmed: ["SUP-007"] }) },
        ],
      ],
    });
    const approverRes = await runStageGate({
      cwd: nightlyApproverRepo.cwd,
      stage: NIGHTLY_STAGE,
      gate: "G6",
      host: nightlyApproverRepo.host,
      env: { SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    const approverReceipt = JSON.parse(readFileSync(approverRes.receipt as string, "utf8"));
    expect(approverReceipt.baseSha).toBe(HEAD_SHA);
    expect(approverReceipt.broadAudit.clock.invalidOwnershipFindings).toEqual([]);
    expect(approverReceipt.broadAudit.clock.blocked).toBe(false);
    expect(approverReceipt.results[0]).toEqual({
      engine: "stryker",
      gate: "G6",
      leg: "linux-x64",
      reason: "daily-skip",
      selectionRule: "whole-scope",
      status: "n/a",
      version: "10.1.1",
    });

    const unarmedRes = await runStageGate({
      cwd: nightlyApproverRepo.cwd,
      stage: NIGHTLY_STAGE,
      gate: "G1",
      host: nightlyApproverRepo.host,
      env: { SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(unarmedRes.code, unarmedRes.stderr).toBe(0);
    const unarmedReceipt = JSON.parse(readFileSync(unarmedRes.receipt as string, "utf8"));
    expect(unarmedReceipt.unarmed).toEqual([{ rule: "SUP-007", reason: "no trivyignore" }]);
  });

  const createCiMergeReadyAuditHarness = () => {
    const eventDir = mkdtempSync(join(tmpdir(), "superman-e2e-ev-"));
    directories.push(eventDir);
    const fakeDenoBin = join(eventDir, "fake-deno");
    writeFileSync(fakeDenoBin, "fake-deno-2.9.8-binary", "utf8");
    const denoBinSha = createHash("sha256").update("fake-deno-2.9.8-binary").digest("hex");
    const runtimeConfigText = JSON.stringify({
      version: 1,
      runtime: "deno",
      denoVersion: "2.9.8",
      entrypoint: "src/main.ts",
      launchFlags: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
    });
    const digestVal = createHash("sha256").update(runtimeConfigText).digest("hex");
    const validToolAssets = JSON.stringify({
      deno: {
        version: "2.9.8",
        status: "accepted",
        approval: "gate1-preparation.md#64",
        entrypoint: "src/main.ts",
        "linux-x64": {
          url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
          sha256: "a".repeat(64),
          binarySha256: denoBinSha,
        },
        digests: [{ name: "runtime-config", path: ".superman/deno-bootstrap/runtime-config.json", sha256: digestVal }],
      },
      archgate: {
        version: "0.61.0",
        status: "accepted",
        approval: "gate1-preparation.md#64",
        "linux-x64": {
          url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-linux-x64.tar.gz",
          sha256: "c".repeat(64),
        },
      },
      trivy: {
        version: "0.76.1",
        status: "accepted",
        approval: "gate1-preparation.md#64",
        "linux-x64": {
          url: "https://github.com/aquasecurity/trivy/releases/download/v0.76.1/trivy_0.76.1_Linux-64bit.tar.gz",
          sha256: "d".repeat(64),
        },
      },
    });
    const validBiome = JSON.stringify({
      linter: {
        enabled: true,
        rules: {
          suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" },
          complexity: {
            noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 15 } },
            noExcessiveLinesPerFunction: {
              level: "info",
              options: { maxLines: 50, skipBlankLines: false, skipIifes: false },
            },
            useMaxParams: { level: "info", options: { max: 4 } },
          },
        },
      },
    });
    const fullNightly = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];
    const eventPath = join(eventDir, "pr.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          head: { sha: HEAD_SHA, ref: "ticket/demo-01" },
          base: { sha: BASE_SHA },
          merge_commit_sha: MERGE_SHA,
        },
      }),
      "utf8",
    );

    const emitCiReceipt = async (mode: "pass" | "deferred"): Promise<{ cwd: string; receiptJson: string }> => {
      const gates = mode === "pass" ? ["G10", "G11"] : ["G6", "G10", "G11"];
      const repo = setupVirtualRunner({
        branch: "ticket/demo-01",
        baseSha: BASE_SHA,
        headSha: MERGE_SHA,
        parentsReply: { stdout: `${MERGE_SHA} ${BASE_SHA} ${HEAD_SHA}\n` },
        diskFiles: {
          ".superman/ci/tool-assets.json": validToolAssets,
          ".superman/deno-bootstrap/runtime-config.json": runtimeConfigText,
          "biome.json": validBiome,
          "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
          "node_modules/archgate/package.json": JSON.stringify({ name: "archgate", version: "0.61.0" }),
          "node_modules/@stryker-mutator/core/package.json": JSON.stringify({
            name: "@stryker-mutator/core",
            version: "10.1.1",
          }),
          "stryker.config.json": JSON.stringify({
            testRunner: "vitest",
            incremental: false,
            mutator: { excludedMutations: ["StringLiteral"] },
          }),
          "src/feature.ts": "export const v = 2;\n",
          ".superman/ci/bootstrap.json": JSON.stringify({
            tools: { node: "26", biome: "2.4.10", stryker: "10.1.1", archgate: "0.61.0", trivy: "0.76.1" },
            stages: {
              "pre-commit": { feedback: "partial", scope: "staged", gates: ["G10"] },
              "pre-pr": { feedback: "partial", scope: "staged", gates },
              ci: { feedback: "partial", scope: "staged", gates },
              nightly: { feedback: "full", scope: "full", gates: fullNightly },
            },
            quality: { mutation: { scope: ["src/**/*.ts"], budget: 1, critical: [] } },
          }),
        },
        extraRows: [
          [({ program, args }) => program === "node" && args[0] === "--version", { stdout: "v26.0.0\n" }],
          [({ program, args }) => program === "node" && args[0] === "-p", { stdout: "undefined\n" }],
          [({ args }) => args.includes("biome") && args.includes("--version"), { stdout: "Version: 2.4.10\n" }],
          [
            ({ args }) => args.includes("biome") && args.includes("ci"),
            { stdout: JSON.stringify({ diagnostics: [] }) },
          ],
          [({ program, args }) => program === "trivy" && args[0] === "--version", { stdout: "Version: 0.76.1\n" }],
          [
            ({ program, args }) => program === "trivy" && args[0] === "fs",
            { stdout: JSON.stringify({ CreatedAt: FIXED_NOW().toISOString(), Results: [] }) },
          ],
          [
            ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
            { stdout: "Instrumented 1 source file(s) with 42 mutant(s)\n" },
          ],
        ],
      });
      const runtimeHolder = globalThis as unknown as Record<string, unknown>;
      const prevDeno = runtimeHolder.Deno;
      const savedPlatform = Object.getOwnPropertyDescriptor(process, "platform");
      const savedArch = Object.getOwnPropertyDescriptor(process, "arch");
      let ciOut: Awaited<ReturnType<typeof runStageGate>>;
      try {
        Object.defineProperty(process, "platform", { value: "linux", configurable: true });
        Object.defineProperty(process, "arch", { value: "x64", configurable: true });
        runtimeHolder.Deno = {
          version: { deno: "2.9.8", v8: "14.2.231.9", typescript: "5.9.2" },
          execPath: () => fakeDenoBin,
          mainModule: "file:///repo/src/main.ts",
          build: { standalone: false },
          permissions: {
            querySync: ({ name }: { name: string }) => ({
              state: name === "net" || name === "ffi" || name === "sys" ? "prompt" : "granted",
            }),
          },
        };
        ciOut = await runStageGate({
          cwd: repo.cwd,
          stage: "ci",
          host: repo.host,
          env: {
            GITHUB_ACTIONS: "true",
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_EVENT_PATH: eventPath,
            GITHUB_SHA: MERGE_SHA,
            GITHUB_RUN_ID: "42",
            GITHUB_RUN_ATTEMPT: "1",
            HEAD_REF: "ticket/demo-01",
            SUPERMAN_LEG: "linux-x64",
            SUPERMAN_WORKFLOW: ".github/workflows/ci.yml",
            SUPERMAN_JOB: "ci",
            RUNNER_NAME: "demo-x64-1",
            RUNNER_ENVIRONMENT: "self-hosted",
          },
          now: FIXED_NOW,
        });
      } finally {
        if (prevDeno === undefined) delete runtimeHolder.Deno;
        else runtimeHolder.Deno = prevDeno;
        if (savedPlatform) Object.defineProperty(process, "platform", savedPlatform);
        if (savedArch) Object.defineProperty(process, "arch", savedArch);
      }
      expect(ciOut.code, ciOut.stderr).toBe(0);
      const raw = readFileSync(ciOut.receipt as string, "utf8");
      const parsed = JSON.parse(raw);
      expect(parsed.verdict).toBe(mode);
      expect(parsed.stage).toBe("ci");
      expect(parsed.runtimeIdentity).toMatchObject({
        host: "deno",
        version: "2.9.8",
        denoVersion: "2.9.8",
        channel: "stable",
        v8: "14.2.231.9",
        typescript: "5.9.2",
        executableSha256: denoBinSha,
        form: "source",
        standalone: false,
        mainModule: "file:///repo/src/main.ts",
        execPath: fakeDenoBin,
        launchFlags: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
        nodeHost: { version: "v26.0.0", nodeDenoGlobal: "undefined" },
        digests: { "runtime-config": digestVal },
      });
      expect(parsed.tools).toMatchObject({
        deno: "2.9.8",
        node: "v26.0.0",
        biome: "2.4.10",
        stryker: "10.1.1",
        archgate: "0.61.0",
        trivy: "0.76.1",
      });
      expect(parsed.executionIdentity).toMatchObject({
        workflow: ".github/workflows/ci.yml",
        job: "ci",
        runId: 42,
        attempt: 1,
        leg: "linux-x64",
        platform: "linux-x64",
        os: "linux",
        arch: "x64",
        runnerName: "demo-x64-1",
        runnerEnvironment: "self-hosted",
      });
      return { cwd: repo.cwd, receiptJson: raw };
    };

    const squashSha = "8".repeat(40);
    const treeSha = "7".repeat(40);
    const profileHashCi = "e".repeat(64);
    const profileHashSlow = "f".repeat(64);
    const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
    const baseFiles: Record<string, string> = {
      ".scratch/demo/spec.md": "# Demo\n",
      ".scratch/demo/issues/01-task.md": "# 01\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
      "src/feature.ts": "export const v = 1;\n",
    };
    const headFiles: Record<string, string> = { ...baseFiles, "src/feature.ts": "export const v = 2;\n" };
    const makeTreeBody = (files: Record<string, string>, shaHex: string) => ({
      sha: shaHex,
      truncated: false,
      tree: Object.entries(files).map(([path], index) => ({
        path,
        mode: "100644",
        type: "blob",
        sha: `${String(index + 1).padStart(40, "0")}`,
      })),
    });

    const policyFiles: Record<string, string> = {
      ".superman/ci/bootstrap.json": JSON.stringify({
        version: 1,
        policyInputs: [],
        tools: { node: "26", biome: "2.4.10", stryker: "10.1.1", archgate: "0.61.0", trivy: "0.76.1" },
        stages: {
          "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G2", "G3", "G4", "G5", "G9", "G10"] },
          "pre-pr": { feedback: "full", scope: "full", gates: fullNightly },
          ci: { feedback: "full", scope: "full", gates: fullNightly },
          nightly: { feedback: "full", scope: "full", gates: fullNightly },
        },
      }),
      ".superman/ci/tool-assets.json": validToolAssets,
      ".superman/ci/execution-profiles.json": JSON.stringify({
        version: 1,
        profiles: [
          {
            id: "linux-x64-ci",
            jobs: ["ci"],
            platform: "linux-x64",
            os: "linux",
            arch: "x64",
            runnerGroup: "demo-pr",
            runnerGroupId: 10,
            runsOn: ["self-hosted", "Linux", "X64"],
            trustProfile: "pr-read-only",
            available: true,
            environmentKind: "existing-native",
            nativeInventory: { recordedAt: "2026-12-01", host: "demo-x64", runnerVersion: "2.338.2" },
            access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
            approvedRunners: [{ id: 102, name: "demo-x64-1" }],
            profileHash: profileHashCi,
          },
          {
            id: "linux-x64-slow",
            jobs: ["g6-slow"],
            platform: "linux-x64",
            os: "linux",
            arch: "x64",
            runnerGroup: "demo-pr",
            runnerGroupId: 10,
            runsOn: ["self-hosted", "Linux", "X64"],
            trustProfile: "pr-read-only",
            available: true,
            environmentKind: "existing-native",
            nativeInventory: { recordedAt: "2026-12-01", host: "demo-x64", runnerVersion: "2.338.2" },
            access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
            approvedRunners: [{ id: 102, name: "demo-x64-1" }],
            profileHash: profileHashSlow,
          },
        ],
      }),
    };
    Object.assign(baseFiles, policyFiles);
    Object.assign(headFiles, policyFiles);

    const configureMergeReady = (dir: string, withSlow: boolean) => {
      const cfg = JSON.parse(readFileSync(join(dir, "superman.config.json"), "utf8")) as {
        forge: { requiredChecks: { workflow: string; job: string; app: string }[] };
      };
      if (withSlow) {
        cfg.forge.requiredChecks.push({ workflow: ".github/workflows/ci.yml", job: "g6-slow", app: "github-actions" });
        writeFileSync(join(dir, "superman.config.json"), JSON.stringify(cfg));
      }
    };

    const attachOperatorRunnerProfileFields = (nativeExecId: Record<string, unknown>, jobName: "ci" | "g6-slow") => ({
      ...nativeExecId,
      ...(jobName === "g6-slow" ? { job: "g6-slow" } : {}),
      profileId: jobName === "g6-slow" ? "linux-x64-slow" : "linux-x64-ci",
      profileHash: jobName === "g6-slow" ? profileHashSlow : profileHashCi,
      runsOn: ["self-hosted", "Linux", "X64"],
      runnerGroup: "demo-pr",
      runnerGroupId: 10,
      runnerId: 102,
      trustProfile: "pr-read-only",
      environmentKind: "existing-native",
      nativeInventory: { recordedAt: "2026-12-01", host: "demo-x64", runnerVersion: "2.338.2" },
      access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
    });

    const bindRunnerIdentities = (
      rawReceiptJson: string,
      jobName: "ci" | "g6-slow",
      slowMode: "pass" | "na" | "bad-quality" = "pass",
    ) => {
      const parsed = JSON.parse(rawReceiptJson) as Record<string, unknown>;
      const realResults = (parsed.results as { gate: string; status: string; reason?: string }[]) ?? [];
      const byGate = new Map(realResults.map((entry) => [entry.gate, entry]));
      const slowG6 =
        slowMode === "na"
          ? { gate: "G6", status: "n/a", reason: "within fast-lane budget" }
          : { gate: "G6", status: "pass" };
      const results =
        jobName === "g6-slow"
          ? [slowG6]
          : fullNightly.map(
              (gate) => byGate.get(gate) ?? { gate, status: "pass", ...(gate === "G2" ? { evaluatedUnits: 5 } : {}) },
            );
      const nativeExecId = (parsed.executionIdentity as Record<string, unknown>) ?? {};
      return JSON.stringify({
        ...parsed,
        feedback: jobName === "g6-slow" ? "scoped" : "full",
        satisfiesFullBar: jobName === "g6-slow" ? false : parsed.satisfiesFullBar,
        verdict: jobName === "g6-slow" ? "partial-feedback" : parsed.verdict,
        scope: jobName === "g6-slow" ? ["G6"] : fullNightly,
        results,
        ...(jobName === "ci"
          ? {
              behaviorReplay: {
                baseSha: BASE_SHA,
                candidateSha: MERGE_SHA,
                tests: ["test/feature.test.ts"],
                testInputsHash: "a".repeat(64),
                baseOutcome: { status: "feature-red" },
                candidateOutcome: { status: "pass" },
              },
            }
          : slowMode === "bad-quality"
            ? { quality: { ratchetOk: false, criticalSurvivors: 3 } }
            : {}),
        executionIdentity: attachOperatorRunnerProfileFields(nativeExecId, jobName),
      });
    };

    const makeForgeHost = (
      cwd: string,
      receiptJson: string,
      withSlow: boolean,
      slowMode: "pass" | "na" | "bad-quality" = "pass",
    ) => {
      const ciArtifact = `superman-receipt-42-1-${MERGE_SHA}-linux-x64`;
      const slowArtifact = `superman-receipt-42-1-${MERGE_SHA}-g6-slow`;
      const ciBody = bindRunnerIdentities(receiptJson, "ci");
      const slowBody = bindRunnerIdentities(receiptJson, "g6-slow", slowMode);
      const jobsList = [
        {
          id: 501,
          name: "ci",
          conclusion: "success",
          run_attempt: 1,
          started_at: "2026-12-06T12:00:00Z",
          completed_at: "2026-12-06T12:02:00Z",
          labels: ["self-hosted", "Linux", "X64"],
          runner_id: 102,
          runner_name: "demo-x64-1",
          runner_group_id: 10,
          runner_group_name: "demo-pr",
        },
        ...(withSlow
          ? [
              {
                id: 502,
                name: "g6-slow",
                conclusion: "success",
                run_attempt: 1,
                started_at: "2026-12-06T12:00:00Z",
                completed_at: "2026-12-06T12:02:00Z",
                labels: ["self-hosted", "Linux", "X64"],
                runner_id: 102,
                runner_name: "demo-x64-1",
                runner_group_id: 10,
                runner_group_name: "demo-pr",
              },
            ]
          : []),
      ];
      const artifactsList = [
        { name: ciArtifact, created_at: "2026-12-06T12:01:00Z", expired: false },
        ...(withSlow ? [{ name: slowArtifact, created_at: "2026-12-06T12:01:30Z", expired: false }] : []),
      ];
      return responderHost(
        [
          [
            ({ program, args }) => program === "git" && args.includes("superman/receipts"),
            { stdout: ".git/superman/receipts\n" },
          ],
          [
            ({ program, args }) => program === "gh" && args[0] === "run" && args[1] === "download",
            ({ args }) => {
              const outDir = args[args.indexOf("--dir") + 1];
              if (withSlow) {
                mkdirSync(join(outDir, ciArtifact), { recursive: true });
                writeFileSync(join(outDir, ciArtifact, "receipt.json"), ciBody, "utf8");
                mkdirSync(join(outDir, slowArtifact), { recursive: true });
                writeFileSync(join(outDir, slowArtifact, "receipt.json"), slowBody, "utf8");
              } else {
                writeFileSync(join(outDir, "receipt.json"), ciBody, "utf8");
              }
              return { stdout: "" };
            },
          ],
          [
            ({ program, args }) => program === "gh" && args.includes("repos/r3dlex/demo/pulls/7"),
            {
              stdout: JSON.stringify({
                number: 7,
                state: "open",
                draft: false,
                mergeable: true,
                mergeable_state: "clean",
                changed_files: 1,
                user: { login: "demo-bot[bot]" },
                head: { sha: HEAD_SHA, ref: "ticket/demo-01", repo: { full_name: "r3dlex/demo" } },
                base: { ref: "main" },
                merged_at: "2026-12-06T12:10:00Z",
                merged_by: { login: "alice" },
                merge_commit_sha: squashSha,
              }),
            },
          ],
          [
            ({ program, args }) => program === "gh" && args.includes("repos/r3dlex/demo/pulls/7/files?per_page=100"),
            { stdout: JSON.stringify([[{ filename: "src/feature.ts", status: "modified" }]]) },
          ],
          [
            ({ program, args }) => program === "gh" && args.includes("repos/r3dlex/demo/pulls/7/reviews?per_page=100"),
            {
              stdout: JSON.stringify([
                [
                  {
                    id: 99,
                    state: "APPROVED",
                    commit_id: HEAD_SHA,
                    submitted_at: "2026-12-06T12:05:00Z",
                    user: { login: "alice" },
                  },
                ],
              ]),
            },
          ],
          [
            ({ program, args }) => program === "gh" && args.includes("repos/r3dlex/demo/branches/main"),
            { stdout: JSON.stringify({ commit: { sha: BASE_SHA } }) },
          ],
          [
            ({ program, args }) =>
              program === "gh" &&
              args.includes(`repos/r3dlex/demo/actions/runs?head_sha=${HEAD_SHA}&event=pull_request&per_page=100`),
            {
              stdout: JSON.stringify([
                {
                  workflow_runs: [
                    {
                      id: 42,
                      path: ".github/workflows/ci.yml",
                      head_branch: "ticket/demo-01",
                      run_number: 1,
                      run_attempt: 1,
                      created_at: "2026-12-06T12:00:00Z",
                    },
                  ],
                },
              ]),
            },
          ],
          [
            ({ program, args }) =>
              program === "gh" && args.includes("repos/r3dlex/demo/actions/runs/42/jobs?filter=latest&per_page=100"),
            { stdout: JSON.stringify([{ jobs: jobsList }]) },
          ],
          [
            ({ program, args }) =>
              program === "gh" &&
              (args.includes("repos/r3dlex/demo/check-runs/501") || args.includes("repos/r3dlex/demo/check-runs/502")),
            { stdout: JSON.stringify({ app: { slug: "github-actions" } }) },
          ],
          [
            ({ program, args }) =>
              program === "gh" && args.includes("repos/r3dlex/demo/actions/runs/42/artifacts?per_page=100"),
            { stdout: JSON.stringify([{ artifacts: artifactsList }]) },
          ],
          [
            ({ program, args }) => program === "gh" && args.includes(`repos/r3dlex/demo/git/commits/${MERGE_SHA}`),
            {
              stdout: JSON.stringify({
                parents: [{ sha: BASE_SHA }, { sha: HEAD_SHA }],
                tree: { sha: treeSha },
              }),
            },
          ],
          [
            ({ program, args }) => program === "gh" && args.includes(`repos/r3dlex/demo/git/commits/${squashSha}`),
            { stdout: JSON.stringify({ tree: { sha: treeSha } }) },
          ],
          [
            ({ program, args }) =>
              program === "gh" && args.includes(`repos/r3dlex/demo/git/trees/${BASE_SHA}?recursive=1`),
            { stdout: JSON.stringify(makeTreeBody(baseFiles, BASE_SHA)) },
          ],
          [
            ({ program, args }) =>
              program === "gh" && args.includes(`repos/r3dlex/demo/git/trees/${HEAD_SHA}?recursive=1`),
            { stdout: JSON.stringify(makeTreeBody(headFiles, HEAD_SHA)) },
          ],
          [
            ({ program, args }) => program === "gh" && args.some((a) => a.startsWith("repos/r3dlex/demo/contents/")),
            ({ args }) => {
              const target = args.find((a) => a.startsWith("repos/r3dlex/demo/contents/")) ?? "";
              const url = new URL(target, "https://api.github.com/");
              const rel = url.pathname
                .slice("/repos/r3dlex/demo/contents/".length)
                .split("/")
                .map((s) => decodeURIComponent(s))
                .join("/");
              const ref = url.searchParams.get("ref");
              const text = (ref === HEAD_SHA ? headFiles : baseFiles)[rel];
              if (text === undefined) return { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)\n" };
              return { stdout: JSON.stringify({ type: "file", encoding: "base64", content: b64(text) }) };
            },
          ],
          [
            ({ program, args }) => program === "gh" && args.includes("repos/r3dlex/demo/rules/branches/main"),
            { stdout: JSON.stringify([[]]) },
          ],
          [
            ({ program, args }) =>
              program === "gh" && args.some((a) => a.startsWith("repos/r3dlex/demo/pulls?state=closed")),
            {
              stdout: `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify([
                { number: 7, updated_at: "2026-12-06T12:10:00Z", merged_at: "2026-12-06T12:10:00Z" },
              ])}`,
            },
          ],
          [
            ({ program, args }) =>
              program === "gh" && args.some((a) => a.startsWith("repos/r3dlex/demo/activity?ref=refs/heads/main")),
            { stdout: "HTTP/1.1 200 OK\r\n\r\n[]" },
          ],
        ],
        cwd,
      ).host;
    };

    return { emitCiReceipt, configureMergeReady, makeForgeHost };
  };

  test("runStageGate CI pass and deferred receipts emit authentic runtimeIdentity, tools, and executionIdentity and pass runMergeReady and runAudit", async () => {
    const { emitCiReceipt, configureMergeReady, makeForgeHost } = createCiMergeReadyAuditHarness();
    for (const scenario of [
      { mode: "pass" as const, withSlow: false, slowMode: "pass" as const },
      { mode: "pass" as const, withSlow: true, slowMode: "na" as const },
      { mode: "deferred" as const, withSlow: true, slowMode: "pass" as const },
    ]) {
      const { cwd, receiptJson } = await emitCiReceipt(scenario.mode);
      if (scenario.mode === "deferred") {
        expect(JSON.parse(receiptJson).satisfiesFullBar).toBe(false);
      }
      configureMergeReady(cwd, scenario.withSlow);
      const forgeHost = makeForgeHost(cwd, receiptJson, scenario.withSlow, scenario.slowMode);
      const mr = await runMergeReady({
        cwd,
        pr: "7",
        host: forgeHost,
        env: {},
        now: () => FIXED_NOW().getTime(),
      });
      expect(mr.code, `${scenario.mode}/${scenario.slowMode} merge-ready: ${mr.stderr}`).toBe(0);
      const mrReceipt = JSON.parse(readFileSync(mr.receipt as string, "utf8"));
      expect(mrReceipt.verdict).toBe("pass");
      expect(mrReceipt.baseSha).toBe(BASE_SHA);
      expect(mrReceipt.testedMergeSha).toBe(MERGE_SHA);

      const aud = await runAudit({
        cwd,
        since: "2026-12-06",
        host: forgeHost,
        env: {},
      });
      expect(aud.code, `${scenario.mode}/${scenario.slowMode} audit: ${aud.stderr}`).toBe(0);
      expect(aud.incidentInputs?.[0]).toMatchObject({
        pr: 7,
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        testedMergeSha: MERGE_SHA,
        violations: [],
      });
    }
  });

  test("runMergeReady fails and names both when a g6-slow receipt reports a failed quality ratchet and critical survivors", async () => {
    const { emitCiReceipt, configureMergeReady, makeForgeHost } = createCiMergeReadyAuditHarness();
    const deferredBadSlow = await emitCiReceipt("deferred");
    configureMergeReady(deferredBadSlow.cwd, true);
    const badSlowMr = await runMergeReady({
      cwd: deferredBadSlow.cwd,
      pr: "7",
      host: makeForgeHost(deferredBadSlow.cwd, deferredBadSlow.receiptJson, true, "bad-quality"),
      env: {},
      now: () => FIXED_NOW().getTime(),
    });
    expect(badSlowMr.code).toBe(1);
    expect(badSlowMr.stderr).toContain("reports failed quality ratchet");
    expect(badSlowMr.stderr).toContain("reports 3 critical survivors");
  });
});

function mutationShardOption(shard: { shardIndex: number; shardCount: number }) {
  return { mutationShard: shard };
}

describe("runStageGate — nightly --mutation-shard validation and partial receipt forwarding", () => {
  test("refuses mutationShard on pre-pr and ci, invalid i/K bounds, and combinations with broadAudit or releaseRevision", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-runner-shard-"));
    directories.push(cwd);
    const validShard = { shardIndex: 0, shardCount: 6 };
    const { host } = responderHost([[() => true, { status: 128, stderr: "should not invoke git" }]], cwd);

    const onPrePr = await runStageGate({
      cwd,
      stage: "pre-pr",
      gate: "G4",
      ...mutationShardOption(validShard),
      host,
      now: FIXED_NOW,
    });
    expect(onPrePr.code).toBe(2);
    expect(onPrePr.stderr).toContain("--mutation-shard");

    const onCi = await runStageGate({
      cwd,
      stage: "ci",
      gate: "G4",
      ...mutationShardOption(validShard),
      host,
      now: FIXED_NOW,
    });
    expect(onCi.code).toBe(2);
    expect(onCi.stderr).toContain("--mutation-shard");

    for (const badShard of [
      { shardIndex: 6, shardCount: 6 },
      { shardIndex: -1, shardCount: 6 },
      { shardIndex: 0, shardCount: 0 },
      { shardIndex: 0.5, shardCount: 6 },
    ]) {
      const invalid = await runStageGate({
        cwd,
        stage: NIGHTLY_STAGE,
        gate: "G6",
        ...mutationShardOption(badShard),
        host,
        now: FIXED_NOW,
      });
      expect(invalid.code, JSON.stringify(badShard)).toBe(2);
      expect(invalid.stderr, JSON.stringify(badShard)).toContain("--mutation-shard");
    }

    const withBroad = await runStageGate({
      cwd,
      stage: NIGHTLY_STAGE,
      gate: "G6",
      ...mutationShardOption(validShard),
      broadAudit: true,
      host,
      now: FIXED_NOW,
    });
    expect(withBroad.code).toBe(2);
    expect(withBroad.stderr).toContain("--mutation-shard");

    const withRelease = await runStageGate({
      cwd,
      stage: NIGHTLY_STAGE,
      gate: "G6",
      ...mutationShardOption(validShard),
      releaseRevision: HEAD_SHA,
      host,
      now: FIXED_NOW,
    });
    expect(withRelease.code).toBe(2);
    expect(withRelease.stderr).toContain("--mutation-shard");
  });

  test("forwards valid mutationShard on nightly and writes partial gate.nightly receipt with satisfiesFullBar=false and feedback=partial", async () => {
    const srcA = "export function alpha(x: number): number {\n  return x + 1;\n}\n";
    const srcB = "export function beta(x: number): number {\n  return x + 2 + x + 3;\n}\n";
    const validToolAssets = JSON.stringify({
      deno: {
        version: "2.9.9",
        status: "accepted",
        approval: "gate1#1",
        "linux-x64": {
          url: "https://github.com/denoland/deno/releases/download/v2.9.9/deno.zip",
          sha256: "a".repeat(64),
        },
      },
    });
    const bootstrap = JSON.stringify({
      version: 1,
      tools: { stryker: "10.1.1", typescript: "5.9.3" },
      policyInputs: ["stryker.config.json"],
      stages: {
        "pre-commit": { feedback: "partial", scope: "staged", gates: ["G6"] },
        "pre-pr": { feedback: "partial", scope: "staged", gates: ["G6"] },
        ci: { feedback: "partial", scope: "staged", gates: ["G6"] },
        nightly: { feedback: "partial", scope: "staged", gates: ["G6"] },
      },
      quality: { mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] } },
    });
    const strykerCfg = JSON.stringify({
      testRunner: "vitest",
      incremental: false,
      mutator: { excludedMutations: ["StringLiteral"] },
    });
    const lsTreeLong = [
      `100644 blob ${HEAD_SHA} ${String(Buffer.byteLength(srcA)).padStart(7, " ")}\tsrc/a.ts`,
      `100644 blob ${HEAD_SHA} ${String(Buffer.byteLength(srcB)).padStart(7, " ")}\tsrc/b.ts`,
      "",
    ].join("\0");

    let repoCwd = "";
    const runner = setupVirtualRunner({
      branch: "main",
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      nightlyPrevReply: { stdout: `${BASE_SHA}\n` },
      candidateEntries: [
        { path: "src/a.ts", content: srcA },
        { path: "src/b.ts", content: srcB },
        { path: "stryker.config.json", content: strykerCfg },
      ],
      diskFiles: {
        ".superman/ci/tool-assets.json": validToolAssets,
        ".superman/ci/bootstrap.json": bootstrap,
        "stryker.config.json": strykerCfg,
        "src/a.ts": srcA,
        "src/b.ts": srcB,
      },
      extraRows: [
        [
          ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.includes("-l"),
          { stdout: lsTreeLong },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (call) => {
            const idx = call.args.indexOf("--mutate");
            const selectors = idx >= 0 ? call.args[idx + 1].split(",") : [];
            const filesMap: Record<string, unknown> = {};
            for (const file of selectors) {
              filesMap[file] = {
                language: "typescript",
                source: readFileSync(join(repoCwd, file), "utf8"),
                mutants: [
                  {
                    id: `m-${file}`,
                    mutatorName: "ArithmeticOperator",
                    replacement: "x - 1",
                    location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
                    status: "Killed",
                    killedBy: ["t1"],
                    testsCompleted: 1,
                  },
                ],
              };
            }
            writeFile(
              repoCwd,
              ".superman-ci/mutation.json",
              JSON.stringify({
                schemaVersion: "1.0",
                framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
                projectRoot: realpathSync(repoCwd),
                thresholds: { high: 80, low: 60, break: null },
                config: {
                  inPlace: true,
                  force: true,
                  incremental: false,
                  dryRunOnly: false,
                  testRunner: "vitest",
                  mutate: selectors,
                  mutator: { excludedMutations: ["StringLiteral"] },
                },
                testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "kills" }] } },
                files: filesMap,
              }),
            );
            return { status: 0, stdout: "", stderr: "" };
          },
        ],
      ],
    });
    repoCwd = runner.cwd;

    const unscopedNightlyShard = await runStageGate({
      cwd: runner.cwd,
      stage: NIGHTLY_STAGE,
      ...mutationShardOption({ shardIndex: 1, shardCount: 2 }),
      host: runner.host,
      env: { SUPERMAN_LEG: "linux-x64" },
      now: FIXED_NOW,
    });
    expect(unscopedNightlyShard.code, unscopedNightlyShard.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(unscopedNightlyShard.receipt as string, "utf8")) as {
      kind: string;
      feedback: string;
      satisfiesFullBar: boolean;
      verdict: string;
      quality?: { shard?: Record<string, unknown> };
      results: Array<{ gate: string; status: string; notMeasured?: string[] }>;
    };
    expect(receipt.kind).toBe("gate.nightly");
    expect(receipt.verdict).toBe("pass");
    expect(receipt.feedback).toBe("partial");
    expect(receipt.satisfiesFullBar).toBe(false);
    expect(receipt.quality?.shard).toMatchObject({
      algorithm: "lpt-blob-bytes/1",
      shardIndex: 1,
      shardCount: 2,
      leg: "linux-x64",
      wave: 0,
      ownedFiles: ["src/a.ts"],
      notMeasured: ["src/b.ts"],
      dryRunSkipped: true,
    });
    expect(receipt.results[0]).toMatchObject({ gate: "G6", status: "pass", notMeasured: ["src/b.ts"] });
  });
});

const SLOW_PLAN_FIXED_INPUTS = [
  ".superman/ci/bootstrap.json",
  "pnpm-lock.yaml",
  ".npmrc",
  ".jscpd.json",
  "stryker.config.json",
  "vitest.config.ts",
  "tsconfig.json",
] as const;

const SLOW_PLAN_TOOLS = { stryker: "10.1.1", typescript: "5.9.3" };

function slowPlanQualityInputsHash(params: {
  tracked: readonly string[];
  files: Record<string, string>;
  policyInputs: readonly string[];
  hasDeclaredPolicyInputs: boolean;
  scope: readonly string[];
  critical?: readonly unknown[];
  pullRequestSelection?: "changed-hunks" | "risk-affected";
}): string {
  const allTracked = new Set(params.tracked);
  const policies = new Set<string>();
  for (const fixed of SLOW_PLAN_FIXED_INPUTS) {
    if (allTracked.has(fixed)) policies.add(fixed);
  }
  for (const path of allTracked) {
    const base = basename(path);
    if (base === ".gitignore" || base === ".ignore") policies.add(path);
  }
  const nonRatchet = params.policyInputs.filter((path) => path !== "superman.ratchet.json");
  const declaredInputs = params.hasDeclaredPolicyInputs
    ? nonRatchet
    : nonRatchet.filter((path) => allTracked.has(path));
  for (const path of declaredInputs) policies.add(path);
  const identities = [...policies].sort().map((path) => {
    const text = params.files[path];
    if (text === undefined) throw new Error(`missing slow-plan policy file ${path}`);
    const bytes = Buffer.from(text, "utf8");
    const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    return [path, `100644 blob ${oid}\t${path}\0`];
  });
  return createHash("sha256")
    .update(
      JSON.stringify({
        schema: "superman.bootstrap-quality/4",
        tools: SLOW_PLAN_TOOLS,
        policies: identities,
        scopes: {
          duplication: ["src/**/*.ts"],
          mutation: params.scope,
          pullRequest: params.scope,
          pullRequestSelection: params.pullRequestSelection ?? "changed-files",
        },
        execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
        critical: params.critical ?? [],
      }),
    )
    .digest("hex");
}

function slowPlanRepoFiles(opts?: {
  ratchet?: (hash: string) => Record<string, unknown> | null;
  includeSrc?: boolean;
  policyInputs?: string[];
  critical?: Record<string, unknown>[];
  scope?: string[];
  extraFiles?: Record<string, string>;
}): { files: Record<string, string>; hash: string; bootstrapText: string; strykerText: string } {
  const scope = opts?.scope ?? ["src/**/*.ts", "!**/*.test.ts"];
  const policyInputs = opts?.policyInputs ?? ["stryker.config.json"];
  const critical = opts?.critical ?? [];
  const bootstrapText = JSON.stringify({
    version: 1,
    tools: SLOW_PLAN_TOOLS,
    policyInputs,
    quality: { mutation: { scope, critical } },
  });
  const strykerText = JSON.stringify({
    testRunner: "vitest",
    incremental: false,
    mutator: { excludedMutations: ["StringLiteral"] },
  });
  const configText = configTemplate({
    appId: 42,
    appSlug: "acme-agent",
    approver: "octo",
    repo: "acme/widgets",
    requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "g6-slow", app: "github-actions" }],
  });
  const srcFiles: Record<string, string> =
    opts?.includeSrc === false
      ? {}
      : {
          "src/a.ts": "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
          "src/b.ts": "export function mul(a: number, b: number): number {\n  return a * b;\n}\n",
        };
  const baseFiles: Record<string, string> = {
    "superman.config.json": configText,
    ".superman/ci/bootstrap.json": bootstrapText,
    "stryker.config.json": strykerText,
    ...srcFiles,
    ...(opts?.extraFiles ?? {}),
  };
  const tracked = [...Object.keys(baseFiles), "superman.ratchet.json"];
  const hash = slowPlanQualityInputsHash({
    tracked,
    files: baseFiles,
    policyInputs,
    hasDeclaredPolicyInputs: true,
    scope,
    critical,
  });
  const files = { ...baseFiles };
  const ratchet = opts?.ratchet?.(hash);
  if (ratchet) files["superman.ratchet.json"] = JSON.stringify(ratchet);
  return { files, hash, bootstrapText, strykerText };
}

function writeTree(cwd: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) writeFile(cwd, rel, content);
}

function slowPlanTwoCommitRepo(
  baseFiles: Record<string, string>,
  candidateFiles: Record<string, string>,
  branch = "main",
): { cwd: string; baseSha: string; headSha: string } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-slow-plan-"));
  directories.push(cwd);
  git(cwd, "init", "-b", "main");
  writeTree(cwd, baseFiles);
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "base");
  const baseSha = git(cwd, "rev-parse", "HEAD");
  git(cwd, "update-ref", "refs/remotes/origin/main", baseSha);
  if (branch !== "main") git(cwd, "checkout", "-b", branch);
  for (const rel of Object.keys(baseFiles)) {
    if (!Object.hasOwn(candidateFiles, rel)) rmSync(join(cwd, rel), { force: true });
  }
  writeTree(cwd, candidateFiles);
  git(cwd, "add", "-A");
  git(cwd, "commit", "--allow-empty", "-m", "candidate");
  const headSha = git(cwd, "rev-parse", "HEAD");
  return { cwd, baseSha, headSha };
}

function slowPlanCleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: process.env.PATH ?? "", ...extra };
}

const SLOW_PLAN_CLI_LEG = `${process.platform}-${process.arch}`;

function slowPlanCliLegOrder(): ["darwin-arm64" | "linux-x64" | "linux-arm64"] {
  return [
    SLOW_PLAN_CLI_LEG === "linux-x64" || SLOW_PLAN_CLI_LEG === "linux-arm64" ? SLOW_PLAN_CLI_LEG : "darwin-arm64",
  ];
}

function slowPlanCliSpoofLeg(): "darwin-arm64" | "linux-x64" | "linux-arm64" {
  return SLOW_PLAN_CLI_LEG === "linux-x64" ? "darwin-arm64" : "linux-x64";
}

function slowPlanToolAssets(): string {
  return JSON.stringify({
    deno: {
      version: "2.9.9",
      status: "accepted",
      approval: "gate1#1",
      "linux-x64": {
        url: "https://github.com/denoland/deno/releases/download/v2.9.9/deno.zip",
        sha256: "a".repeat(64),
      },
      "linux-arm64": {
        url: "https://github.com/denoland/deno/releases/download/v2.9.9/deno.zip",
        sha256: "a".repeat(64),
      },
      "darwin-arm64": {
        url: "https://github.com/denoland/deno/releases/download/v2.9.9/deno.zip",
        sha256: "a".repeat(64),
      },
    },
  });
}

describe("superman gate slow-plan — Git-blob-only planner", () => {
  test("writes no receipt, reads ratchet/policy/scope strictly from Git trees with zero disk fallback and zero pnpm/Vitest/Stryker spawns, and prints mode=sharded-refresh for a spec proposed refresh", async () => {
    const fixture = slowPlanRepoFiles();
    const baseFiles = {
      ...fixture.files,
      "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: "0".repeat(64) }),
    };
    const candidateFiles = {
      ...fixture.files,
      "superman.ratchet.json": JSON.stringify({
        jscpdPct: 0,
        mutationScore: 90,
        qualityInputsHash: fixture.hash,
        decision: "gate1#1",
      }),
    };
    const repo = slowPlanTwoCommitRepo(baseFiles, candidateFiles, "spec/demo-plan");
    writeFile(repo.cwd, "superman.ratchet.json", "{corrupt disk ratchet");
    rmSync(join(repo.cwd, "stryker.config.json"), { force: true });
    const spawned: string[] = [];
    const result = await run(["gate", "slow-plan", "--base", repo.baseSha], {
      cwd: repo.cwd,
      host: nodeHost(spawned),
      env: slowPlanCleanEnv(),
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("mode=sharded-refresh\n");
    expect(result.stderr).toBe("");
    expect(existsSync(join(repo.cwd, ".superman-ci"))).toBe(false);
    expect(spawned.length).toBeGreaterThan(0);
    for (const command of spawned) expect(command.startsWith("git "), command).toBe(true);
    expect(spawned.some((command) => /^(?:pnpm|vitest|stryker)\b/u.test(command))).toBe(false);
  });

  test("resolves CI branch/H/B/M via HEAD_REF or GITHUB_HEAD_REF, BASE_SHA, and validateCiHbm on detached HEAD", async () => {
    const fixture = slowPlanRepoFiles();
    const baseFiles = {
      ...fixture.files,
      "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: "0".repeat(64) }),
    };
    const candidateFiles = {
      ...fixture.files,
      "superman.ratchet.json": JSON.stringify({
        jscpdPct: 0,
        mutationScore: 90,
        qualityInputsHash: fixture.hash,
        decision: "gate1#1",
      }),
    };
    const repo = slowPlanTwoCommitRepo(baseFiles, candidateFiles, "spec/ci-plan");
    const headSha = repo.headSha;
    git(repo.cwd, "checkout", "--detach", repo.baseSha);
    git(repo.cwd, "merge", "--no-ff", "--no-edit", headSha);
    const mergeSha = git(repo.cwd, "rev-parse", "HEAD");
    const eventDir = mkdtempSync(join(tmpdir(), "superman-slow-event-"));
    directories.push(eventDir);
    const eventPath = join(eventDir, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          head: { sha: headSha, ref: "spec/ci-plan" },
          base: { sha: repo.baseSha },
          merge_commit_sha: mergeSha,
        },
      }),
    );
    const baseEnv = {
      PATH: process.env.PATH ?? "",
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: mergeSha,
      BASE_SHA: repo.baseSha,
    };
    for (const branchEnv of [{ HEAD_REF: "spec/ci-plan" }, { GITHUB_HEAD_REF: "spec/ci-plan" }]) {
      const result = await run(["gate", "slow-plan"], {
        cwd: repo.cwd,
        host: nodeHost(),
        env: { ...baseEnv, ...branchEnv },
      });
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toBe("mode=sharded-refresh\n");
    }
    const mismatch = await run(["gate", "slow-plan"], {
      cwd: repo.cwd,
      host: nodeHost(),
      env: { ...baseEnv, HEAD_REF: "spec/ci-plan", GITHUB_SHA: headSha },
    });
    expect(mismatch.code).toBe(1);
    expect(mismatch.stderr).toContain("H/B/M");
  });

  test("prints mode=sharded-refresh for first-baseline initialization and tightening, and mode=single for ordinary changed-line PRs", async () => {
    const initFixture = slowPlanRepoFiles({
      ratchet: (hash) => ({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: hash }),
    });
    const initBase = { ...initFixture.files };
    delete initBase["superman.ratchet.json"];
    const initRepo = slowPlanTwoCommitRepo(initBase, initFixture.files, "spec/demo-init");
    const initialized = await run(["gate", "slow-plan", "--base", initRepo.baseSha], {
      cwd: initRepo.cwd,
      host: nodeHost(),
      env: slowPlanCleanEnv(),
    });
    expect(initialized.code, initialized.stderr).toBe(0);
    expect(initialized.stdout).toBe("mode=sharded-refresh\n");

    const tightFixture = slowPlanRepoFiles();
    const tightBase = {
      ...tightFixture.files,
      "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: tightFixture.hash }),
    };
    const tightCandidate = {
      ...tightFixture.files,
      "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: tightFixture.hash }),
    };
    const tightRepo = slowPlanTwoCommitRepo(tightBase, tightCandidate, "ticket/demo-plan");
    const tightened = await run(["gate", "slow-plan", "--base", tightRepo.baseSha], {
      cwd: tightRepo.cwd,
      host: nodeHost(),
      env: slowPlanCleanEnv(),
    });
    expect(tightened.code, tightened.stderr).toBe(0);
    expect(tightened.stdout).toBe("mode=sharded-refresh\n");

    const sameBase = {
      ...tightFixture.files,
      "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: tightFixture.hash }),
    };
    const singleRepo = slowPlanTwoCommitRepo(sameBase, sameBase, "ticket/demo-plan");
    const single = await run(["gate", "slow-plan", "--base", singleRepo.baseSha], {
      cwd: singleRepo.cwd,
      host: nodeHost(),
      env: slowPlanCleanEnv(),
    });
    expect(single.code, single.stderr).toBe(0);
    expect(single.stdout).toBe("mode=single\n");
  });

  test("exits 1 on ratchet/policy refusals, empty scope on refresh/tightening, and symlink or mode violations", async () => {
    const fixture = slowPlanRepoFiles();
    const oldRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: "0".repeat(64) });
    const proposed = JSON.stringify({
      jscpdPct: 0,
      mutationScore: 90,
      qualityInputsHash: fixture.hash,
      decision: "gate1#1",
    });
    const cases: Array<{ name: string; branch: string; base: Record<string, string>; cand: Record<string, string> }> = [
      {
        name: "non-spec refresh",
        branch: "ticket/demo-plan",
        base: { ...fixture.files, "superman.ratchet.json": oldRatchet },
        cand: { ...fixture.files, "superman.ratchet.json": proposed },
      },
      {
        name: "missing decision citation",
        branch: "spec/demo-plan",
        base: { ...fixture.files, "superman.ratchet.json": oldRatchet },
        cand: {
          ...fixture.files,
          "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: fixture.hash }),
        },
      },
      {
        name: "unproposed hash mismatch",
        branch: "ticket/demo-plan",
        base: { ...fixture.files, "superman.ratchet.json": oldRatchet },
        cand: { ...fixture.files, "superman.ratchet.json": oldRatchet },
      },
      {
        name: "ratchet deletion",
        branch: "ticket/demo-plan",
        base: { ...fixture.files, "superman.ratchet.json": oldRatchet },
        cand: fixture.files,
      },
      {
        name: "malformed candidate ratchet",
        branch: "spec/demo-plan",
        base: { ...fixture.files, "superman.ratchet.json": oldRatchet },
        cand: { ...fixture.files, "superman.ratchet.json": "{bad" },
      },
    ];
    for (const testCase of cases) {
      const repo = slowPlanTwoCommitRepo(testCase.base, testCase.cand, testCase.branch);
      const result = await run(["gate", "slow-plan", "--base", repo.baseSha], {
        cwd: repo.cwd,
        host: nodeHost(),
        env: slowPlanCleanEnv(),
      });
      expect(result.code, testCase.name).toBe(1);
      expect(result.stdout, testCase.name).toBe("");
      expect(result.stderr.length, testCase.name).toBeGreaterThan(0);
    }

    const emptyRefresh = slowPlanRepoFiles({
      includeSrc: false,
      scope: ["empty/**/*.ts"],
      ratchet: (hash) => ({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: hash, decision: "gate1#1" }),
    });
    const emptyRefreshBase = {
      ...emptyRefresh.files,
      "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: "0".repeat(64) }),
    };
    const emptyRefreshRepo = slowPlanTwoCommitRepo(emptyRefreshBase, emptyRefresh.files, "spec/demo-empty");
    const emptyRefreshRes = await run(["gate", "slow-plan", "--base", emptyRefreshRepo.baseSha], {
      cwd: emptyRefreshRepo.cwd,
      host: nodeHost(),
      env: slowPlanCleanEnv(),
    });
    expect(emptyRefreshRes.code).toBe(1);
    expect(emptyRefreshRes.stderr).toContain("empty source scope");

    const emptyTight = slowPlanRepoFiles({ includeSrc: false, scope: ["empty/**/*.ts"] });
    const emptyTightBase = {
      ...emptyTight.files,
      "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: emptyTight.hash }),
    };
    const emptyTightCand = {
      ...emptyTight.files,
      "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: emptyTight.hash }),
    };
    const emptyTightRepo = slowPlanTwoCommitRepo(emptyTightBase, emptyTightCand, "ticket/demo-empty");
    const emptyTightRes = await run(["gate", "slow-plan", "--base", emptyTightRepo.baseSha], {
      cwd: emptyTightRepo.cwd,
      host: nodeHost(),
      env: slowPlanCleanEnv(),
    });
    expect(emptyTightRes.code).toBe(1);
    expect(emptyTightRes.stderr).toContain("empty source scope");

    const symlinkFixture = slowPlanRepoFiles();
    const symlinkBase = {
      ...symlinkFixture.files,
      "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: "0".repeat(64) }),
    };
    const symlinkRepo = slowPlanTwoCommitRepo(symlinkBase, symlinkBase, "spec/demo-link");
    symlinkSync("a.ts", join(symlinkRepo.cwd, "src", "link.ts"));
    git(symlinkRepo.cwd, "add", "src/link.ts");
    git(symlinkRepo.cwd, "commit", "-m", "symlink");
    writeFile(
      symlinkRepo.cwd,
      "superman.ratchet.json",
      JSON.stringify({
        jscpdPct: 0,
        mutationScore: 90,
        qualityInputsHash: symlinkFixture.hash,
        decision: "gate1#1",
      }),
    );
    git(symlinkRepo.cwd, "add", "superman.ratchet.json");
    git(symlinkRepo.cwd, "commit", "-m", "refresh");
    const symlinkRes = await run(["gate", "slow-plan", "--base", symlinkRepo.baseSha], {
      cwd: symlinkRepo.cwd,
      host: nodeHost(),
      env: slowPlanCleanEnv(),
    });
    expect(symlinkRes.code).toBe(1);
    expect(symlinkRes.stderr).toContain("symlink");
  });

  test("exits 2 on usage, Git errors, and unresolvable base or trees", async () => {
    const nonRepoHost = responderHost(
      [[() => true, { status: 128, stderr: "fatal: not a git repository\n" }]],
      "/nonexistent",
    ).host;
    expect(await run(["gate", "slow-plan", "--base"], { cwd: "/nonexistent", host: nonRepoHost })).toEqual({
      code: 2,
      stdout: "",
      stderr:
        "usage: superman --version | doctor | pr open <ticket> [--draft] [--body-file <path>] | init [--force] | gate pre-commit | gate pre-pr|ci|nightly [--base <ref>] [--gate <gate>] [--receipt <path>] [--mutation-lane <fast|slow>] [--incremental] [--affected] [--broad-audit] [--release-revision <sha>] | affected [--base <ref>] [--staged] [--json] | comments record | next | claim <ticket> [--release|--reclaim] | skills sync [--harness claude|codex|opencode|copilot] [--copy] | skills lock --pocock <sha> | skills verify [--ci] | merge-ready <pr> | audit [--since <date>] | wiki check [--base <ref>] [--staged] [--full] [--pr <number>] [--receipt <path>] | cache publish --policy <path> --artifacts <dir> --receipt <path>\n",
    });
    const notRepo = await run(["gate", "slow-plan"], { cwd: "/nonexistent", host: nonRepoHost });
    expect(notRepo.code).toBe(2);
    expect(notRepo.stderr).toBe("gate slow-plan: not a Git repository\n");

    const fixture = slowPlanRepoFiles();
    const repo = slowPlanTwoCommitRepo(fixture.files, fixture.files, "spec/demo-plan");
    const badBase = await run(["gate", "slow-plan", "--base", "does-not-exist"], {
      cwd: repo.cwd,
      host: nodeHost(),
      env: slowPlanCleanEnv(),
    });
    expect(badBase.code).toBe(2);
    expect(badBase.stderr).toContain("cannot resolve base does-not-exist");

    const treeFailHost = responderHost(
      [
        [({ program, args }) => program === "git" && args[0] === "ls-tree", { status: 128, stderr: "bad tree" }],
        [
          ({ program, args }) => program === "git",
          ({ args, cwd: callCwd }) => {
            try {
              return {
                status: 0,
                stdout: runGitSync(callCwd ?? repo.cwd, args, { env: slowPlanCleanEnv() }),
                stderr: "",
              };
            } catch (error) {
              const failed = error as { status?: number; stderr?: string };
              return { status: failed.status ?? 1, stdout: "", stderr: String(failed.stderr ?? "") };
            }
          },
        ],
      ],
      repo.cwd,
    );
    const treeError = await run(["gate", "slow-plan", "--base", repo.baseSha], {
      cwd: repo.cwd,
      host: treeFailHost.host,
      env: slowPlanCleanEnv(),
    });
    expect(treeError.code).toBe(2);
    expect(treeError.stderr).toContain("failed to read Git tree");
  });

  test("excludes negated scope paths from S so a proposed refresh over only excluded files reports empty source scope", async () => {
    const fixture = slowPlanRepoFiles({
      includeSrc: false,
      extraFiles: { "src/only.test.ts": "export const x = 1;\n" },
      ratchet: (hash) => ({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: hash, decision: "gate1#1" }),
    });
    const base = {
      ...fixture.files,
      "superman.ratchet.json": JSON.stringify({
        jscpdPct: 0,
        mutationScore: 50,
        qualityInputsHash: "0".repeat(64),
      }),
    };
    const repo = slowPlanTwoCommitRepo(base, fixture.files, "spec/demo-negated");
    const result = await run(["gate", "slow-plan", "--base", repo.baseSha], {
      cwd: repo.cwd,
      host: nodeHost(),
      env: slowPlanCleanEnv(),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("empty source scope");
  });

  test("prints mode=single when the effective mutation engine is not Stryker", async () => {
    const fixture = slowPlanRepoFiles({
      ratchet: (hash) => ({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: hash, decision: "gate1#1" }),
    });
    const config = JSON.parse(fixture.files["superman.config.json"] as string) as {
      gates: { mutation?: Record<string, unknown> };
    };
    config.gates.mutation = {
      ...(config.gates.mutation ?? {}),
      enabled: true,
      tool: "stryker",
      engines: [{ language: "ts", tool: "muex", scope: ["src/**/*.ts"], options: [] }],
    };
    const files = { ...fixture.files, "superman.config.json": JSON.stringify(config) };
    const base = {
      ...files,
      "superman.ratchet.json": JSON.stringify({
        jscpdPct: 0,
        mutationScore: 50,
        qualityInputsHash: "0".repeat(64),
      }),
    };
    const repo = slowPlanTwoCommitRepo(base, files, "spec/demo-non-stryker");
    const configured = await run(["gate", "slow-plan", "--base", repo.baseSha], {
      cwd: repo.cwd,
      host: nodeHost(),
      env: slowPlanCleanEnv(),
    });
    expect(configured.code).toBe(0);
    expect(configured.stdout).toBe("mode=single\n");
    const envRepo = slowPlanTwoCommitRepo(base, files, "spec/demo-env-non-stryker");
    const fromEnv = await run(["gate", "slow-plan", "--base", envRepo.baseSha], {
      cwd: envRepo.cwd,
      host: nodeHost(),
      env: slowPlanCleanEnv({ SUPERMAN_MUTATION_ENGINE: "muex" }),
    });
    expect(fromEnv.code).toBe(0);
    expect(fromEnv.stdout).toBe("mode=single\n");
  });
});

describe("runStageGate — sharded g6-slow CLI/runner validation, prKind, and receipts", () => {
  test("refuses --mutation-shard outside gate ci --gate G6 --mutation-lane slow, orphan flags, invalid specs, non-Stryker engines, and nightly shard-leg/weights", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-runner-d26-refuse-"));
    directories.push(cwd);
    const { host } = responderHost([[() => true, { status: 128, stderr: "should not invoke git" }]], cwd);
    const validShard = { shardIndex: 0, shardCount: 6 };
    const prePr = await runStageGate({
      cwd,
      stage: "pre-pr",
      gate: "G6",
      mutationShard: validShard,
      host,
      now: FIXED_NOW,
    });
    expect(prePr.code).toBe(2);
    expect(prePr.stderr).toContain("--mutation-shard");
    const ciNoGate = await runStageGate({
      cwd,
      stage: "ci",
      mutationLane: "slow",
      mutationShard: validShard,
      host,
      now: FIXED_NOW,
    });
    expect(ciNoGate.code).toBe(2);
    expect(ciNoGate.stderr).toContain("--gate G6");
    const ciFast = await runStageGate({
      cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "fast",
      mutationShard: validShard,
      host,
      now: FIXED_NOW,
    });
    expect(ciFast.code).toBe(2);
    expect(ciFast.stderr).toContain("--mutation-lane slow");
    for (const extra of [{ affected: true }, { incremental: true }, { broadAudit: true }]) {
      const refused = await runStageGate({
        cwd,
        stage: "ci",
        gate: "G6",
        mutationLane: "slow",
        mutationShard: validShard,
        ...extra,
        host,
        now: FIXED_NOW,
      });
      expect(refused.code, JSON.stringify(extra)).toBe(2);
      expect(refused.stderr, JSON.stringify(extra)).toContain("--mutation-shard");
    }
    const orphanLeg = await runStageGate({
      cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      shardLegOrder: ["linux-x64"],
      host,
      now: FIXED_NOW,
    } as unknown as Parameters<typeof rawRunStageGate>[0]);
    expect(orphanLeg.code).toBe(2);
    expect(orphanLeg.stderr).toContain("--shard-leg");
    const orphanWeights = await runStageGate({
      cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      shardWeights: [1, 2],
      host,
      now: FIXED_NOW,
    } as unknown as Parameters<typeof rawRunStageGate>[0]);
    expect(orphanWeights.code).toBe(2);
    expect(orphanWeights.stderr).toContain("--shard-weights");
    const badLeg = await runStageGate({
      cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      mutationShard: validShard,
      shardLegOrder: ["macos-arm64"],
      host,
      now: FIXED_NOW,
    } as unknown as Parameters<typeof rawRunStageGate>[0]);
    expect(badLeg.code).toBe(2);
    expect(badLeg.stderr).toContain("unknown mutation shard leg");
    const tooLongLegs = await runStageGate({
      cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      mutationShard: { shardIndex: 0, shardCount: 2 },
      shardLegOrder: ["darwin-arm64", "linux-x64", "linux-arm64"],
      host,
      now: FIXED_NOW,
    } as unknown as Parameters<typeof rawRunStageGate>[0]);
    expect(tooLongLegs.code).toBe(2);
    expect(tooLongLegs.stderr).toContain("exceeds shard count");
    const badWeights = await runStageGate({
      cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      mutationShard: { shardIndex: 0, shardCount: 2 },
      shardWeights: [1, 0],
      host,
      now: FIXED_NOW,
    } as unknown as Parameters<typeof rawRunStageGate>[0]);
    expect(badWeights.code).toBe(2);
    expect(badWeights.stderr).toContain("positive finite");
    const nonStrykerFlag = await runStageGate({
      cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      mutationShard: validShard,
      mutationEngine: "muex",
      host,
      now: FIXED_NOW,
    });
    expect(nonStrykerFlag.code).toBe(2);
    expect(nonStrykerFlag.stderr).toContain("Stryker");
    const nightlyLeg = await runStageGate({
      cwd,
      stage: NIGHTLY_STAGE,
      mutationShard: validShard,
      shardLegOrder: ["linux-x64"],
      host,
      now: FIXED_NOW,
    } as unknown as Parameters<typeof rawRunStageGate>[0]);
    expect(nightlyLeg.code).toBe(2);
    expect(nightlyLeg.stderr).toContain("--shard-leg");
    const nightlyWeights = await runStageGate({
      cwd,
      stage: NIGHTLY_STAGE,
      mutationShard: validShard,
      shardWeights: [1, 1, 1, 1, 1, 1],
      host,
      now: FIXED_NOW,
    } as unknown as Parameters<typeof rawRunStageGate>[0]);
    expect(nightlyWeights.code).toBe(2);
    expect(nightlyWeights.stderr).toContain("--shard-weights");
  });

  test("refuses non-Stryker engines selected by SUPERMAN_MUTATION_ENGINE or gates.mutation.engines", async () => {
    const { cwd } = createRepo();
    const envFast = { PATH: process.env.PATH ?? "", SUPERMAN_MUTATION_ENGINE: "muex" };
    const envRefused = await runStageGate({
      cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      mutationShard: { shardIndex: 0, shardCount: 2 },
      shardLegOrder: slowPlanCliLegOrder(),
      host: nodeHost(),
      env: envFast,
      now: FIXED_NOW,
    } as unknown as Parameters<typeof rawRunStageGate>[0]);
    expect(envRefused.code).toBe(2);
    expect(envRefused.stderr).toContain("Stryker");
    const config = JSON.parse(readFileSync(join(cwd, "superman.config.json"), "utf8")) as {
      gates: { mutation?: Record<string, unknown> };
    };
    config.gates.mutation = {
      ...(config.gates.mutation ?? {}),
      enabled: true,
      tool: "stryker",
      engines: [{ language: "ts", tool: "muex", scope: ["src/**/*.ts"], options: [] }],
    };
    writeFile(cwd, "superman.config.json", JSON.stringify(config));
    const configRefused = await runStageGate({
      cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      mutationShard: { shardIndex: 0, shardCount: 2 },
      shardLegOrder: slowPlanCliLegOrder(),
      host: nodeHost(),
      env: { PATH: process.env.PATH ?? "" },
      now: FIXED_NOW,
    } as unknown as Parameters<typeof rawRunStageGate>[0]);
    expect(configRefused.code).toBe(2);
    expect(configRefused.stderr).toContain("Stryker");
  });

  test("refuses sharded g6-slow on ordinary changed-line PRs with exit 2", async () => {
    const fixture = slowPlanRepoFiles();
    const ranchio = {
      ...fixture.files,
      ".superman/ci/bootstrap.json": fixture.bootstrapText,
      "stryker.config.json": fixture.strykerText,
      "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: fixture.hash }),
    };
    const candidateEntries = Object.entries(ranchio).map(([path, content]) => ({ path, content }));
    const lsTreeLong = candidateEntries
      .map(
        (entry) =>
          `100644 blob ${HEAD_SHA} ${String(Buffer.byteLength(entry.content)).padStart(7, " ")}\t${entry.path}`,
      )
      .concat("")
      .join("\0");
    const runner = setupVirtualRunner({
      branch: "ticket/demo-102",
      baseEntries: candidateEntries,
      candidateEntries,
      diffFiles: ["superman.ratchet.json"],
      diskFiles: {
        ".superman/ci/bootstrap.json": fixture.bootstrapText,
        "stryker.config.json": fixture.strykerText,
        "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: fixture.hash }),
      },
      extraRows: [
        [
          ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.includes("-l"),
          { stdout: lsTreeLong },
        ],
      ],
    });
    const eventDir = mkdtempSync(join(tmpdir(), "superman-d26-event-"));
    directories.push(eventDir);
    const eventPath = join(eventDir, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          head: { sha: HEAD_SHA, ref: "ticket/demo-102" },
          base: { sha: BASE_SHA },
          merge_commit_sha: HEAD_SHA,
        },
      }),
    );
    const result = await runStageGate({
      cwd: runner.cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      mutationShard: { shardIndex: 0, shardCount: 2 },
      shardLegOrder: slowPlanCliLegOrder(),
      host: runner.host,
      env: {
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_SHA: HEAD_SHA,
        HEAD_REF: "ticket/demo-102",
        SUPERMAN_WORKFLOW: ".github/workflows/ci.yml",
        SUPERMAN_JOB: "g6-slow-shard (0)",
        GITHUB_RUN_ID: "42",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_REPOSITORY: "r3dlex/demo",
      },
      now: FIXED_NOW,
    } as unknown as Parameters<typeof rawRunStageGate>[0]);
    expect(result.code).toBe(2);
    expect(result.receipt).toBeUndefined();
    expect(result.stderr).toContain("whole-scope");
  });

  test("runs a sharded whole-scope refresh via gate ci --gate G6 --mutation-lane slow, stamps prKind via classifyBranch, ignores SUPERMAN_LEG, and writes a partial gate.ci shard receipt", async () => {
    const fixture = slowPlanRepoFiles({
      ratchet: (hash) => ({
        jscpdPct: 0,
        mutationScore: 50,
        qualityInputsHash: hash,
        decision: "gate1#1",
      }),
    });
    const baseFiles = {
      ...fixture.files,
      "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: "1".repeat(64) }),
    };
    const baseEntries = Object.entries(baseFiles).map(([path, content]) => ({ path, content }));
    const candidateEntries = Object.entries(fixture.files).map(([path, content]) => ({ path, content }));
    const lsTreeLong = candidateEntries
      .map(
        (entry) =>
          `100644 blob ${HEAD_SHA} ${String(Buffer.byteLength(entry.content)).padStart(7, " ")}\t${entry.path}`,
      )
      .concat("")
      .join("\0");
    let repoCwd = "";
    const runner = setupVirtualRunner({
      branch: "spec/demo-102",
      baseEntries,
      candidateEntries,
      diffFiles: ["superman.ratchet.json"],
      diskFiles: {
        ".superman/ci/bootstrap.json": fixture.bootstrapText,
        ".superman/ci/tool-assets.json": slowPlanToolAssets(),
        "stryker.config.json": fixture.strykerText,
        "superman.ratchet.json": JSON.stringify({
          jscpdPct: 0,
          mutationScore: 50,
          qualityInputsHash: fixture.hash,
          decision: "gate1#1",
        }),
        "src/a.ts": fixture.files["src/a.ts"] as string,
        "src/b.ts": fixture.files["src/b.ts"] as string,
      },
      extraRows: [
        [
          ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.includes("-l"),
          { stdout: lsTreeLong },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (call) => {
            const idx = call.args.indexOf("--mutate");
            const selectors = idx >= 0 ? call.args[idx + 1].split(",") : [];
            const filesMap: Record<string, unknown> = {};
            for (const file of selectors) {
              filesMap[file] = {
                language: "typescript",
                source: readFileSync(join(repoCwd, file), "utf8"),
                mutants: [
                  {
                    id: `m-${file}`,
                    mutatorName: "ArithmeticOperator",
                    replacement: "a - b",
                    location: { start: { line: 1, column: 1 }, end: { line: 1, column: 10 } },
                    status: "Killed",
                    killedBy: ["t1"],
                    testsCompleted: 1,
                  },
                ],
              };
            }
            writeFile(
              repoCwd,
              ".superman-ci/mutation.json",
              JSON.stringify({
                schemaVersion: "1.0",
                framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
                projectRoot: realpathSync(repoCwd),
                thresholds: { high: 80, low: 60, break: null },
                config: {
                  inPlace: true,
                  force: true,
                  incremental: false,
                  dryRunOnly: false,
                  testRunner: "vitest",
                  mutate: selectors,
                  mutator: { excludedMutations: ["StringLiteral"] },
                },
                testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "kills" }] } },
                files: filesMap,
              }),
            );
            return { status: 0, stdout: "", stderr: "" };
          },
        ],
      ],
    });
    repoCwd = runner.cwd;
    const eventDir = mkdtempSync(join(tmpdir(), "superman-d26-success-event-"));
    directories.push(eventDir);
    const eventPath = join(eventDir, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          head: { sha: HEAD_SHA, ref: "spec/demo-102" },
          base: { sha: BASE_SHA },
          merge_commit_sha: HEAD_SHA,
        },
      }),
    );
    const spoofLeg = slowPlanCliSpoofLeg();
    const result = await runStageGate({
      cwd: runner.cwd,
      stage: "ci",
      base: "origin/main",
      gate: "G6",
      mutationLane: "slow",
      mutationShard: { shardIndex: 0, shardCount: 2 },
      shardLegOrder: slowPlanCliLegOrder(),
      shardWeights: [1, 1],
      receipt: ".superman-ci/slow-0.json",
      host: runner.host,
      env: {
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_SHA: HEAD_SHA,
        HEAD_REF: "spec/demo-102",
        SUPERMAN_WORKFLOW: ".github/workflows/ci.yml",
        SUPERMAN_JOB: "g6-slow-shard (0)",
        GITHUB_RUN_ID: "42",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_REPOSITORY: "r3dlex/demo",
        SUPERMAN_LEG: spoofLeg,
      },
      now: FIXED_NOW,
    } as unknown as Parameters<typeof rawRunStageGate>[0]);
    expect(result.code, result.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(result.receipt as string, "utf8")) as {
      kind: string;
      stage: string;
      scope: string[];
      feedback: string;
      satisfiesFullBar: boolean;
      verdict: string;
      prKind?: string;
      executionIdentity: { leg?: string };
      inputIntegrity: { status: string; scope: string };
      quality?: { lane?: string; shard?: Record<string, unknown> };
      results: Array<{ gate: string; status: string; notMeasured?: string[] }>;
    };
    expect(receipt).toMatchObject({
      kind: "gate.ci",
      stage: "ci",
      scope: ["G6"],
      feedback: "scoped",
      satisfiesFullBar: false,
      verdict: "partial-feedback",
      prKind: "spec",
      inputIntegrity: { status: "pass", scope: "whole-tree" },
    });
    expect(receipt.executionIdentity.leg).toBe(slowPlanCliLegOrder()[0]);
    expect(receipt.quality?.lane).toBe("slow");
    const shard = receipt.quality?.shard;
    expect(shard).toMatchObject({
      algorithm: "lpt-blob-bytes/1",
      shardIndex: 0,
      shardCount: 2,
      leg: slowPlanCliLegOrder()[0],
      shardWeights: [1, 1],
      qualityInputsHash: fixture.hash,
      deadlineMs: 7_200_000,
      jobCapMs: 8_100_000,
      dryRunSkipped: true,
    });
    const ownedFiles = (shard?.ownedFiles as string[] | undefined) ?? [];
    const notMeasured = (shard?.notMeasured as string[] | undefined) ?? [];
    expect([...ownedFiles, ...notMeasured].sort()).toEqual(["src/a.ts", "src/b.ts"]);
    expect(receipt.results[0]).toMatchObject({ gate: "G6", status: "pass", notMeasured });
    expect(
      runner.calls.filter((call) => call.args.includes("stryker") && call.args.includes("--dryRunOnly")),
    ).toHaveLength(0);
    expect(
      runner.calls.filter((call) => call.args.includes("stryker") && !call.args.includes("--dryRunOnly")),
    ).toHaveLength(1);
  });

  test("refuses sharded g6-slow with exit 2 when K exceeds declared scope |S|", async () => {
    const fixture = slowPlanRepoFiles({
      ratchet: (hash) => ({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: hash, decision: "gate1#1" }),
    });
    const baseFiles: Record<string, string> = {
      ...fixture.files,
      "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: "1".repeat(64) }),
    };
    const candidateFiles: Record<string, string> = { ...fixture.files };
    delete candidateFiles["src/b.ts"];
    delete baseFiles["src/b.ts"];
    const baseEntries = Object.entries(baseFiles).map(([path, content]) => ({ path, content }));
    const candidateEntries = Object.entries(candidateFiles).map(([path, content]) => ({ path, content }));
    const lsTreeLong = candidateEntries
      .map(
        (entry) =>
          `100644 blob ${HEAD_SHA} ${String(Buffer.byteLength(entry.content)).padStart(7, " ")}\t${entry.path}`,
      )
      .concat("")
      .join("\0");
    const runner = setupVirtualRunner({
      branch: "spec/demo-102",
      baseEntries,
      candidateEntries,
      diffFiles: ["superman.ratchet.json"],
      diskFiles: {
        ".superman/ci/bootstrap.json": fixture.bootstrapText,
        "stryker.config.json": fixture.strykerText,
        "superman.ratchet.json": JSON.stringify({
          jscpdPct: 0,
          mutationScore: 50,
          qualityInputsHash: fixture.hash,
          decision: "gate1#1",
        }),
        "src/a.ts": fixture.files["src/a.ts"] as string,
      },
      extraRows: [
        [
          ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.includes("-l"),
          { stdout: lsTreeLong },
        ],
      ],
    });
    const eventDir = mkdtempSync(join(tmpdir(), "superman-d26-k-event-"));
    directories.push(eventDir);
    const eventPath = join(eventDir, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          head: { sha: HEAD_SHA, ref: "spec/demo-102" },
          base: { sha: BASE_SHA },
          merge_commit_sha: HEAD_SHA,
        },
      }),
    );
    const result = await runStageGate({
      cwd: runner.cwd,
      stage: "ci",
      base: "origin/main",
      gate: "G6",
      mutationLane: "slow",
      mutationShard: { shardIndex: 0, shardCount: 2 },
      shardLegOrder: slowPlanCliLegOrder(),
      host: runner.host,
      env: {
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_SHA: HEAD_SHA,
        HEAD_REF: "spec/demo-102",
        GITHUB_RUN_ID: "42",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_REPOSITORY: "r3dlex/demo",
      },
      now: FIXED_NOW,
    } as unknown as Parameters<typeof rawRunStageGate>[0]);
    expect(result.code).toBe(2);
    expect(result.receipt).toBeUndefined();
    expect(result.stderr).toContain("exceeds declared scope size 1");
  });
});

function pullRequestEnv(branch: string, headSha = HEAD_SHA, baseSha = BASE_SHA): Record<string, string> {
  const eventDir = mkdtempSync(join(tmpdir(), "superman-pr-event-"));
  directories.push(eventDir);
  const eventPath = join(eventDir, "event.json");
  writeFileSync(
    eventPath,
    JSON.stringify({
      pull_request: {
        head: { sha: headSha, ref: branch },
        base: { sha: baseSha },
        merge_commit_sha: headSha,
      },
    }),
  );
  return {
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_SHA: headSha,
    HEAD_REF: branch,
    SUPERMAN_WORKFLOW: ".github/workflows/ci.yml",
    SUPERMAN_JOB: "g6",
    GITHUB_RUN_ID: "42",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_REPOSITORY: "r3dlex/demo",
  };
}

function slowPlanProposedRepo(mutation?: Record<string, unknown>): { cwd: string; baseSha: string } {
  const fixture = slowPlanRepoFiles({
    ratchet: (hash) => ({
      jscpdPct: 0,
      mutationScore: 90,
      qualityInputsHash: hash,
      decision: "gate1#1",
    }),
  });
  if (mutation !== undefined) {
    const config = JSON.parse(fixture.files["superman.config.json"] as string) as {
      gates: Record<string, unknown>;
    };
    config.gates.mutation = mutation;
    fixture.files["superman.config.json"] = JSON.stringify(config);
  }
  const base = {
    ...fixture.files,
    "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: "0".repeat(64) }),
  };
  const repo = slowPlanTwoCommitRepo(base, fixture.files, "spec/demo-engine");
  return { cwd: repo.cwd, baseSha: repo.baseSha };
}

describe("runStageGate — scoped prKind fallback and shard option validation branches", () => {
  test("unstamps prKind outside scoped ci G6 and classifies with configured ticket template inside scoped ci G6", async () => {
    const prePr = setupVirtualRunner({ branch: "ticket/demo-01" });
    const prePrRes = await runStageGate({
      cwd: prePr.cwd,
      stage: "pre-pr",
      gate: "G6",
      receipt: ".superman-ci/pre-pr-prkind.json",
      host: prePr.host,
      now: FIXED_NOW,
    });
    expect(prePrRes.receipt).toBeDefined();
    expect(JSON.parse(readFileSync(prePrRes.receipt as string, "utf8")).prKind).toBeUndefined();

    const g7 = setupVirtualRunner({ branch: "ticket/demo-01" });
    const g7Res = await runStageGate({
      cwd: g7.cwd,
      stage: "ci",
      gate: "G7",
      receipt: ".superman-ci/g7-prkind.json",
      host: g7.host,
      env: pullRequestEnv("ticket/demo-01"),
      now: FIXED_NOW,
    });
    expect(g7Res.receipt).toBeDefined();
    expect(JSON.parse(readFileSync(g7Res.receipt as string, "utf8")).prKind).toBeUndefined();

    const custom = setupVirtualRunner({
      branch: "work/demo-01",
      customBranches: { spec: "spec/{slug}", ticket: "work/{slug}-{nn}" },
    });
    const customRes = await runStageGate({
      cwd: custom.cwd,
      stage: "ci",
      gate: "G6",
      receipt: ".superman-ci/custom-prkind.json",
      host: custom.host,
      env: pullRequestEnv("work/demo-01"),
      now: FIXED_NOW,
    });
    expect(customRes.receipt).toBeDefined();
    expect(JSON.parse(readFileSync(customRes.receipt as string, "utf8")).prKind).toBe("ticket");
  });

  test("refuses pre-pr shards with the pre-pr message, ci shard releaseRevision combinations, and checks explicit engine only after leg and weight validation", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-runner-validation-"));
    directories.push(cwd);
    const { host } = responderHost([[() => true, { status: 128, stderr: "should not invoke git" }]], cwd);
    const validShard = { shardIndex: 0, shardCount: 2 };

    const prePr = await runStageGate({
      cwd,
      stage: "pre-pr",
      gate: "G6",
      mutationLane: "slow",
      ...mutationShardOption(validShard),
      host,
      now: FIXED_NOW,
    });
    expect(prePr.code).toBe(2);
    expect(prePr.stderr).toContain("only permitted on gate nightly");

    const release = await runStageGate({
      cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      ...mutationShardOption(validShard),
      releaseRevision: HEAD_SHA,
      host,
      now: FIXED_NOW,
    });
    expect(release.code).toBe(2);
    expect(release.stderr).toContain("--release-revision");

    const orderedInvalidEngine = await runStageGate({
      cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      ...mutationShardOption(validShard),
      shardLegOrder: ["linux-x64"],
      shardWeights: [1, 1],
      mutationEngine: "muex",
      host,
      now: FIXED_NOW,
    } as unknown as Parameters<typeof rawRunStageGate>[0]);
    expect(orderedInvalidEngine.code).toBe(2);
    expect(orderedInvalidEngine.stderr).toContain("requires the Stryker mutation engine");

    const invalidCiSpec = await runStageGate({
      cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      ...mutationShardOption({ shardIndex: 2, shardCount: 2 }),
      host,
      now: FIXED_NOW,
    });
    expect(invalidCiSpec.code).toBe(2);
    expect(invalidCiSpec.stderr).toContain("invalid --mutation-shard specification");

    const explicitStryker = await runStageGate({
      cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      ...mutationShardOption(validShard),
      mutationEngine: "stryker",
      host,
      now: FIXED_NOW,
    });
    expect(explicitStryker.code).toBe(2);
    expect(explicitStryker.stderr).toContain("not a Git repository");
    expect(explicitStryker.stderr).not.toContain("Stryker mutation engine");
  });

  test("validates sharded ci engine config only on ci with a shard", async () => {
    const { cwd } = createRepo();
    const config = JSON.parse(readFileSync(join(cwd, "superman.config.json"), "utf8")) as {
      gates: Record<string, unknown>;
    };
    config.gates.mutation = { enabled: true, tool: "muex" };
    writeFile(cwd, "superman.config.json", JSON.stringify(config));
    const { host } = responderHost(
      [[({ program, args }) => program === "git" && args.includes("--show-toplevel"), { stdout: `${cwd}\n` }]],
      cwd,
    );
    const ciNoShard = await runStageGate({
      cwd,
      stage: "ci",
      gate: "G4",
      host,
      now: FIXED_NOW,
    });
    expect(ciNoShard.code).toBe(2);
    expect(ciNoShard.stderr).toContain("cannot resolve base");

    const nightlyShard = await runStageGate({
      cwd,
      stage: NIGHTLY_STAGE,
      gate: "G6",
      ...mutationShardOption({ shardIndex: 0, shardCount: 2 }),
      host,
      now: FIXED_NOW,
    });
    expect(nightlyShard.code).toBe(2);
    expect(nightlyShard.stderr).toContain("cannot resolve nightly base");
  });

  test("validates sharded ci mutation engines across explicit, env, configured tool, declaration, and n/a entries", async () => {
    const { cwd } = createRepo();
    const baseConfig = JSON.parse(readFileSync(join(cwd, "superman.config.json"), "utf8")) as {
      gates: { mutation?: Record<string, unknown> };
    };
    const { host } = responderHost(
      [[({ program, args }) => program === "git" && args.includes("--show-toplevel"), { stdout: `${cwd}\n` }]],
      cwd,
    );
    const declaration = (tool: string, language = "ts") => ({
      language,
      tool,
      scope: ["src/**/*.ts"],
      options: [],
    });
    const runWith = async (
      mutation: Record<string, unknown> | undefined,
      env: Record<string, string> = {},
      options: Record<string, unknown> = {},
    ) => {
      const config = JSON.parse(JSON.stringify(baseConfig)) as {
        gates: { mutation?: Record<string, unknown> };
      };
      if (mutation !== undefined) config.gates.mutation = mutation;
      writeFile(cwd, "superman.config.json", JSON.stringify(config));
      return runStageGate({
        cwd,
        stage: "ci",
        gate: "G6",
        mutationLane: "slow",
        mutationShard: { shardIndex: 0, shardCount: 2 },
        host,
        env: cleanAffectedEnv(env),
        now: FIXED_NOW,
        ...options,
      });
    };
    const expectAccepted = (res: { code: number; stderr: string }, label: string) => {
      expect(res.code, label).toBe(2);
      expect(res.stderr, label).toContain("cannot resolve base");
    };
    const expectRefused = (res: { code: number; stderr: string }, message: string) => {
      expect(res.code, message).toBe(2);
      expect(res.stderr).toBe(`gate ci: ${message}\n`);
    };

    expectRefused(
      await runWith({ enabled: true, tool: "muex" }),
      "--mutation-shard requires the Stryker mutation engine, not configured muex",
    );
    expectRefused(
      await runWith({ enabled: true, tool: "muex", engines: [declaration("stryker", "rust")] }),
      "--mutation-shard requires the Stryker mutation engine, not configured muex",
    );
    expectAccepted(await runWith({ enabled: true, tool: "stryker" }), "tool stryker");
    expectRefused(
      await runWith({ enabled: true, tool: "stryker", engines: [declaration("muex")] }),
      "--mutation-shard requires the Stryker mutation engine, not configured muex",
    );
    expectAccepted(
      await runWith({ enabled: true, tool: "stryker", engines: [declaration("stryker")] }),
      "tool stryker with stryker declaration",
    );
    expectRefused(
      await runWith(undefined, { SUPERMAN_MUTATION_ENGINE: "muex" }),
      "--mutation-shard requires the Stryker mutation engine, not muex",
    );
    expectAccepted(await runWith(undefined, { SUPERMAN_MUTATION_ENGINE: "stryker" }), "env stryker");
    expectAccepted(await runWith(undefined, {}, { mutationEngine: "stryker" }), "explicit stryker");
    expectAccepted(
      await runWith({ enabled: true, engines: [declaration("stryker")] }, {}, { mutationEngine: "stryker" }),
      "explicit stryker with stryker declaration",
    );
    expectRefused(
      await runWith({ enabled: true, engines: [declaration("muex")] }, {}, { mutationEngine: "stryker" }),
      "--mutation-shard requires a Stryker declaration in gates.mutation.engines",
    );
    expectAccepted(await runWith({ enabled: true, engines: [declaration("stryker")] }), "engines stryker");
    expectAccepted(
      await runWith({ enabled: true, engines: [declaration("stryker", "ts"), declaration("muex", "elixir")] }),
      "mixed engines with stryker",
    );
    expectRefused(
      await runWith({ enabled: true, engines: [declaration("muex")] }),
      "--mutation-shard requires the Stryker mutation engine, not configured muex",
    );
    expectRefused(
      await runWith({
        enabled: true,
        engines: [declaration("muex", "ts"), declaration("cargo-mutants", "rust")],
      }),
      "--mutation-shard requires an effective Stryker mutation engine",
    );
    expectRefused(
      await runWith({
        enabled: true,
        engines: [declaration("muex", "ts"), { language: "rust", status: "n/a", reason: "not used" }],
      }),
      "--mutation-shard requires the Stryker mutation engine, not configured muex",
    );
    expectRefused(
      await runWith({
        enabled: false,
        engines: [{ language: "ts", status: "n/a", reason: "not used" }],
      }),
      "--mutation-shard requires an effective Stryker mutation engine",
    );
  });
});

describe("runStageGate — sharded slow-lane inspection fallback and error paths", () => {
  test("uses disk bootstrap fallback, surfaces tool errors, and lets policy refusals fall through to evaluation", async () => {
    const fixture = slowPlanRepoFiles();
    const entries = ["src/a.ts", "src/b.ts"].map((path) => ({
      path,
      content: fixture.files[path] as string,
    }));
    const lsTreeLong = entries
      .map(
        (entry) =>
          `100644 blob ${HEAD_SHA} ${String(Buffer.byteLength(entry.content)).padStart(7, " ")}\t${entry.path}`,
      )
      .concat("")
      .join("\0");
    const diskFallback = setupVirtualRunner({
      branch: "spec/demo-102",
      baseEntries: entries,
      candidateEntries: entries,
      diffFiles: [],
      diskFiles: { ".superman/ci/bootstrap.json": fixture.bootstrapText },
      extraRows: [
        [
          ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.includes("-l"),
          { stdout: lsTreeLong },
        ],
      ],
    });
    const fallbackRes = await runStageGate({
      cwd: diskFallback.cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      ...mutationShardOption({ shardIndex: 0, shardCount: 2 }),
      host: diskFallback.host,
      env: pullRequestEnv("spec/demo-102"),
      now: FIXED_NOW,
    });
    expect(fallbackRes.code).toBe(2);
    expect(fallbackRes.receipt).toBeUndefined();
    expect(fallbackRes.stderr).toContain("whole-scope");

    const toolError = setupVirtualRunner({ branch: "spec/demo-102", candidateEntries: null });
    const toolErrRes = await runStageGate({
      cwd: toolError.cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      ...mutationShardOption({ shardIndex: 0, shardCount: 2 }),
      host: toolError.host,
      env: pullRequestEnv("spec/demo-102"),
      now: FIXED_NOW,
    });
    expect(toolErrRes.code).toBe(2);
    expect(toolErrRes.receipt).toBeUndefined();
    expect(toolErrRes.stderr).toContain("failed to read Git tree");

    const policyRefusal = setupVirtualRunner({ branch: "spec/demo-102" });
    const policyRes = await runStageGate({
      cwd: policyRefusal.cwd,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      ...mutationShardOption({ shardIndex: 0, shardCount: 2 }),
      host: policyRefusal.host,
      env: pullRequestEnv("spec/demo-102"),
      now: FIXED_NOW,
    });
    expect(policyRes.code).toBe(1);
    expect(policyRes.receipt).toBeDefined();
    expect(JSON.parse(readFileSync(policyRes.receipt as string, "utf8")).verdict).toBe("fail");
  });
});

describe("superman gate slow-plan — engine selection, HEAD failures, and CI triggers", () => {
  test("chooses Stryker mode from env, configured tool, and engines declarations", async () => {
    const declaration = (tool: string, language = "ts") => ({
      language,
      tool,
      scope: ["src/**/*.ts"],
      options: [],
    });
    const cases: Array<{
      name: string;
      mutation?: Record<string, unknown>;
      env: Record<string, string>;
      expected: string;
    }> = [
      { name: "env muex", env: { SUPERMAN_MUTATION_ENGINE: "muex" }, expected: "mode=single\n" },
      { name: "env stryker", env: { SUPERMAN_MUTATION_ENGINE: "stryker" }, expected: "mode=sharded-refresh\n" },
      {
        name: "tool muex",
        mutation: { enabled: true, tool: "muex" },
        env: {},
        expected: "mode=single\n",
      },
      {
        name: "tool stryker",
        mutation: { enabled: true, tool: "stryker" },
        env: {},
        expected: "mode=sharded-refresh\n",
      },
      {
        name: "mixed engines",
        mutation: {
          enabled: true,
          engines: [declaration("muex", "ts"), declaration("stryker", "rust")],
        },
        env: {},
        expected: "mode=sharded-refresh\n",
      },
      {
        name: "stryker engine",
        mutation: { enabled: true, engines: [declaration("stryker")] },
        env: {},
        expected: "mode=sharded-refresh\n",
      },
    ];
    for (const testCase of cases) {
      const repo = slowPlanProposedRepo(testCase.mutation);
      const result = await run(["gate", "slow-plan", "--base", repo.baseSha], {
        cwd: repo.cwd,
        host: nodeHost(),
        env: slowPlanCleanEnv(testCase.env),
      });
      expect(result.code, testCase.name).toBe(0);
      expect(result.stdout, testCase.name).toBe(testCase.expected);
      expect(result.stderr, testCase.name).toBe("");
    }
  });

  test("reports HEAD resolution failure with exit 2", async () => {
    const fixture = slowPlanRepoFiles();
    const repo = slowPlanTwoCommitRepo(fixture.files, fixture.files, "spec/demo-head");
    const { host } = responderHost(
      [
        [({ program, args }) => program === "git" && args.includes("--show-toplevel"), { stdout: `${repo.cwd}\n` }],
        [
          ({ program, args }) => program === "git" && args.includes(`${repo.headSha}^{commit}`),
          { stdout: `${repo.headSha}\n` },
        ],
        [
          ({ program, args }) => program === "git" && args.includes("HEAD^{commit}"),
          { status: 128, stderr: "unborn head\n" },
        ],
      ],
      repo.cwd,
    );
    const result = await run(["gate", "slow-plan", "--base", repo.headSha], {
      cwd: repo.cwd,
      host,
      env: slowPlanCleanEnv(),
    });
    expect(result).toEqual({
      code: 2,
      stdout: "",
      stderr: "gate slow-plan: cannot resolve HEAD: unborn head\n",
    });
  });

  test("derives the push branch only for push events on detached HEAD", async () => {
    const fixture = slowPlanRepoFiles();
    const sameFiles = {
      ...fixture.files,
      "superman.ratchet.json": JSON.stringify({
        jscpdPct: 0,
        mutationScore: 90,
        qualityInputsHash: fixture.hash,
      }),
    };
    const pushRepo = slowPlanTwoCommitRepo(sameFiles, sameFiles, "main");
    git(pushRepo.cwd, "checkout", "--detach", pushRepo.headSha);
    const pushResult = await run(["gate", "slow-plan", "--base", pushRepo.baseSha], {
      cwd: pushRepo.cwd,
      host: nodeHost(),
      env: slowPlanCleanEnv({
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: pushRepo.headSha,
      }),
    });
    expect(pushResult.code, pushResult.stderr).toBe(0);
    expect(pushResult.stdout).toBe("mode=single\n");

    const proposedFixture = slowPlanRepoFiles({
      ratchet: (hash) => ({
        jscpdPct: 0,
        mutationScore: 90,
        qualityInputsHash: hash,
        decision: "gate1#1",
      }),
    });
    const proposedBase = {
      ...proposedFixture.files,
      "superman.ratchet.json": JSON.stringify({
        jscpdPct: 0,
        mutationScore: 90,
        qualityInputsHash: "0".repeat(64),
      }),
    };
    const specRepo = slowPlanTwoCommitRepo(proposedBase, proposedFixture.files, "spec/demo-push");
    git(specRepo.cwd, "checkout", "--detach", specRepo.headSha);
    const nonPushResult = await run(["gate", "slow-plan", "--base", specRepo.baseSha], {
      cwd: specRepo.cwd,
      host: nodeHost(),
      env: slowPlanCleanEnv({
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/spec/demo-push",
      }),
    });
    expect(nonPushResult.code).toBe(1);
    expect(nonPushResult.stdout).toBe("");
    expect(nonPushResult.stderr).toContain("only a spec-kind PR");
  });

  test("triggers CI identity validation from each individual CI environment signal", async () => {
    const repo = slowPlanProposedRepo();
    const triggers: Array<Record<string, string>> = [
      { GITHUB_ACTIONS: "true" },
      { GITHUB_EVENT_PATH: "/nonexistent/event.json" },
      { GITHUB_EVENT_NAME: "pull_request" },
      { GITHUB_EVENT_NAME: "push" },
    ];
    for (const trigger of triggers) {
      const result = await run(["gate", "slow-plan", "--base", repo.baseSha], {
        cwd: repo.cwd,
        host: nodeHost(),
        env: slowPlanCleanEnv(trigger),
      });
      expect(result.code, JSON.stringify(trigger)).toBe(1);
      expect(result.stdout, JSON.stringify(trigger)).toBe("");
      expect(result.stderr, JSON.stringify(trigger)).toContain("missing CI pull-request identity evidence");
    }
  });
});

describe("runStageGate — scoped ci policy gate leg and verdict", () => {
  test("uses SUPERMAN_LEG and marks a passing scoped ci policy gate as partial-feedback", async () => {
    const { cwd, baseSha } = createRepo({ ticketKind: "behavior" });
    git(cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(cwd, "src/feature.ts", "export function value(): number {\n  return 2;\n}\n");
    git(cwd, "add", "src/feature.ts");
    git(cwd, "commit", "-m", "head commit");
    const headSha = git(cwd, "rev-parse", "HEAD");
    git(cwd, "checkout", "--detach", baseSha);
    git(cwd, "merge", "--no-ff", "--no-edit", headSha);
    const mergeSha = git(cwd, "rev-parse", "HEAD");
    const eventDir = mkdtempSync(join(tmpdir(), "superman-pr-event-"));
    directories.push(eventDir);
    const eventPath = join(eventDir, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          head: { sha: headSha, ref: "ticket/demo-01" },
          base: { sha: baseSha },
          merge_commit_sha: mergeSha,
        },
      }),
    );
    const leg = slowPlanCliSpoofLeg();
    expect(leg).not.toBe(`${process.platform}-${process.arch}`);
    const result = await runStageGate({
      cwd,
      stage: "ci",
      gate: "G4",
      host: nodeHost(),
      now: FIXED_NOW,
      env: cleanAffectedEnv({
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_SHA: mergeSha,
        HEAD_REF: "ticket/demo-01",
        SUPERMAN_LEG: leg,
      }),
    });
    expect(result.code, result.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(result.receipt as string, "utf8")) as {
      verdict: string;
      executionIdentity: { leg?: string };
    };
    expect(receipt.verdict).toBe("partial-feedback");
    expect(receipt.executionIdentity.leg).toBe(leg);
  });

  test("ticket 109: slow-plan prints mode=single for a re-key, mode=sharded-refresh for a /4 refresh, and refuses a /3 refresh", async () => {
    const fixture = slowPlanRepoFiles();
    const hashV4 = fixture.hash;
    const identity = (path: string, text: string): [string, string] => {
      const bytes = Buffer.from(text, "utf8");
      const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      return [path, `100644 blob ${oid}\t${path}\0`];
    };
    const hashV3 = createHash("sha256")
      .update(
        JSON.stringify({
          schema: "superman.bootstrap-quality/3",
          tools: SLOW_PLAN_TOOLS,
          policies: [
            identity(".superman/ci/bootstrap.json", fixture.bootstrapText),
            identity("stryker.config.json", fixture.strykerText),
          ],
          scopes: {
            duplication: ["src/**/*.ts"],
            mutation: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequest: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequestSelection: "changed-files",
          },
          execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
          critical: [],
          checker: "superman-cli",
          snapshotRunner: "superman-cli",
        }),
      )
      .digest("hex");

    const rekeyRepo = slowPlanTwoCommitRepo(
      {
        ...fixture.files,
        "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: hashV3 }),
      },
      {
        ...fixture.files,
        "superman.ratchet.json": JSON.stringify({
          jscpdPct: 0,
          mutationScore: 90,
          qualityInputsHash: hashV4,
          decision: "spec#28",
        }),
      },
      "spec/superman-v0-quality-identity-rekey",
    );
    const rekeyRes = await run(["gate", "slow-plan", "--base", rekeyRepo.baseSha], {
      cwd: rekeyRepo.cwd,
      host: nodeHost(),
      env: slowPlanCleanEnv(),
    });
    expect(rekeyRes).toEqual({ code: 0, stdout: "mode=single\n", stderr: "" });

    const refreshV4Repo = slowPlanTwoCommitRepo(
      {
        ...fixture.files,
        "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: "0".repeat(64) }),
      },
      {
        ...fixture.files,
        "superman.ratchet.json": JSON.stringify({
          jscpdPct: 0,
          mutationScore: 90,
          qualityInputsHash: hashV4,
          decision: "spec#28",
        }),
      },
      "spec/superman-v0-refresh-v4",
    );
    const refreshV4Res = await run(["gate", "slow-plan", "--base", refreshV4Repo.baseSha], {
      cwd: refreshV4Repo.cwd,
      host: nodeHost(),
      env: slowPlanCleanEnv(),
    });
    expect(refreshV4Res).toEqual({ code: 0, stdout: "mode=sharded-refresh\n", stderr: "" });

    const refreshV3Repo = slowPlanTwoCommitRepo(
      {
        ...fixture.files,
        "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: "0".repeat(64) }),
      },
      {
        ...fixture.files,
        "superman.ratchet.json": JSON.stringify({
          jscpdPct: 0,
          mutationScore: 90,
          qualityInputsHash: hashV3,
          decision: "spec#28",
        }),
      },
      "spec/superman-v0-refresh-v3",
    );
    const refreshV3Res = await run(["gate", "slow-plan", "--base", refreshV3Repo.baseSha], {
      cwd: refreshV3Repo.cwd,
      host: nodeHost(),
      env: slowPlanCleanEnv(),
    });
    expect(refreshV3Res.code).toBe(1);
    expect(refreshV3Res.stderr).toContain(hashV4);

    const changedScoreRekeyRepo = slowPlanTwoCommitRepo(
      {
        ...fixture.files,
        "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: hashV3 }),
      },
      {
        ...fixture.files,
        "superman.ratchet.json": JSON.stringify({
          jscpdPct: 0,
          mutationScore: 91,
          qualityInputsHash: hashV4,
          decision: "spec#28",
        }),
      },
      "spec/superman-v0-rekey-score",
    );
    const changedScoreRes = await run(["gate", "slow-plan", "--base", changedScoreRekeyRepo.baseSha], {
      cwd: changedScoreRekeyRepo.cwd,
      host: nodeHost(),
      env: slowPlanCleanEnv(),
    });
    expect(changedScoreRes).toEqual({ code: 0, stdout: "mode=sharded-refresh\n", stderr: "" });
  });
});

describe("deterministic delayed-child synchronous Git timeouts", () => {
  test("gitIn, support git, and runner git fail with ETIMEDOUT before suite timeout and leave zero surviving child", () => {
    const dir = mkdtempSync(join(tmpdir(), "superman-sync-git-delay-"));
    const binDir = join(dir, "bin");
    const repoDir = join(dir, "repo");
    directories.push(dir);
    mkdirSync(binDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    const pidFile = join(dir, "git.pid");
    createDelayedExecutable(binDir, "git", pidFile);
    const delayedEnv = cleanAffectedEnv({ PATH: `${binDir}:${process.env.PATH ?? ""}` });

    expect(SYNC_GIT_TIMEOUT_MS).toBe(300_000);
    expect(SYNC_GIT_KILL_SIGNAL).toBe("SIGKILL");

    expect(() => gitIn(repoDir, { timeoutMs: 1_500, killSignal: "SIGKILL", env: delayedEnv }, "status")).toThrow(
      /ETIMEDOUT/u,
    );
    readRecordedPidDead(pidFile);

    expect(() => supportGit(repoDir, { timeoutMs: 1_500, killSignal: "SIGKILL", env: delayedEnv }, "status")).toThrow(
      /ETIMEDOUT/u,
    );
    readRecordedPidDead(pidFile);

    expect(() => git(repoDir, { timeoutMs: 1_500, killSignal: "SIGKILL", env: delayedEnv }, "status")).toThrow(
      /ETIMEDOUT/u,
    );
    readRecordedPidDead(pidFile);
  });
});
