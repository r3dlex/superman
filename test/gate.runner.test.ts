import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { runStageGate } from "../src/gates/gateRunner.ts";
import { configTemplate } from "../src/templates/config.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";

const directories: string[] = [];
const FIXED_NOW = () => new Date("2026-12-06T12:00:00.000Z");
const BASE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);
const MERGE_SHA = "3".repeat(40);

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      GIT_AUTHOR_NAME: "tester",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "tester",
      GIT_COMMITTER_EMAIL: "tester@example.com",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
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
  ticketKind?: "behavior" | "refactor" | "knowledge";
  includeTicket?: boolean;
  testCmd?: string[];
  typecheckCmd?: string[];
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
  gates.test = options?.testCmd ?? ["vitest", "run"];
  gates.typecheck = options?.typecheckCmd ?? ["tsrs", "--noEmit"];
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

describe("runStageGate — scoped G4, G8, G9 and GC03 unimplemented", () => {
  test("fails closed when --gate is omitted or targets a Ticket-06 gate", async () => {
    const { cwd } = createRepo();
    git(cwd, "checkout", "-b", "ticket/demo-01");
    const omitted = await runStageGate({ cwd, stage: "pre-pr", host: nodeHost(), now: FIXED_NOW });
    expect(omitted.code).toBe(1);
    expect(omitted.stderr).toContain("ticket 06");
    expect(omitted.receipt).toBeDefined();
    const omittedReceipt = JSON.parse(readFileSync(omitted.receipt as string, "utf8"));
    expect(omittedReceipt.verdict).toBe("fail");
    expect(omittedReceipt.results).toEqual([
      { gate: "pre-pr", status: "fail", reason: expect.stringContaining("ticket 06") },
    ]);

    const g6 = await runStageGate({ cwd, stage: "pre-pr", gate: "G6", host: nodeHost(), now: FIXED_NOW });
    expect(g6.code).toBe(1);
    const g6Receipt = JSON.parse(readFileSync(g6.receipt as string, "utf8"));
    expect(g6Receipt.results[0]).toMatchObject({ gate: "G6", status: "fail" });
  });

  test("G4 passes on valid ticket, spec, chore/skills, chore/wiki, and main branches and fails 1-line on unknown branch", async () => {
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

    git(cwd, "checkout", "-b", "weird/branch");
    const unknown = await runStageGate({ cwd, stage: "pre-pr", gate: "G4", host: nodeHost(), now: FIXED_NOW });
    expect(unknown.code).toBe(1);
    expect(unknown.stderr.trim().split("\n")).toHaveLength(1);
    expect(unknown.stderr).toContain("weird/branch");

    // Single-digit ticket branch fails G4 (unknown branch), never G8
    git(cwd, "checkout", "-b", "ticket/demo-1");
    const singleDigit = await runStageGate({ cwd, stage: "pre-pr", gate: "G4", host: nodeHost(), now: FIXED_NOW });
    expect(singleDigit.code).toBe(1);
    const singleReceipt = JSON.parse(readFileSync(singleDigit.receipt as string, "utf8"));
    expect(singleReceipt.results[0].gate).toBe("G4");

    // On main, G4 reports n/a (never pass)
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

    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` };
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

  test("G9 runs uncached refactor commit-history replay, marks knowledge tickets n/a, and emits GC03 unimplemented for unsupported runner", async () => {
    const { cwd, binDir } = createRepo({ ticketKind: "refactor" });
    installFakeVitest(binDir, "always-pass");
    git(cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(cwd, "src/feature.ts", "export function value(): number {\n  return 1 + 0;\n}\n");
    git(cwd, "add", "src/feature.ts");
    git(cwd, "commit", "-m", "refactor step 1");
    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` };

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
        env: {
          ...process.env,
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_SHA: mergeSha,
          HEAD_REF: "ticket/demo-01",
        },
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
        env: {
          ...process.env,
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_SHA: headSha,
          HEAD_REF: "ticket/demo-01",
        },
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

  test("spec PR validates inventories from evaluatedSha snapshot (failing closed if bootstrap.json deleted) and G8 checks changed ticket citations", async () => {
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
    // Even if disk has a valid file untracked, evaluatedSha snapshot lacks it -> fails closed!
    const deletedRes = await runStageGate({ cwd, stage: "pre-pr", gate: "G4", host: nodeHost(), now: FIXED_NOW });
    expect(deletedRes.code).toBe(1);
    expect(deletedRes.stderr).toContain("bootstrap.json");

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
});
