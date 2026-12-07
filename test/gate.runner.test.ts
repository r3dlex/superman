import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { runStageGate } from "../src/gates/gateRunner.ts";
import { configTemplate } from "../src/templates/config.ts";
import { nodeHost, type Reply, type Row, responderHost } from "./support/execHost.ts";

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
  gates.test = opts.testCmd ?? ["vitest", "run"];
  gates.typecheck = ["tsrs", "--noEmit"];
  if (opts.omitBranches) delete config.branches;
  if (opts.customBranches)
    config.branches = { ...(config.branches as Record<string, unknown>), ...opts.customBranches };
  writeFile(cwd, "superman.config.json", `${JSON.stringify(config, null, 2)}\n`);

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
    [({ program, args }) => program === "git" && args[1] === "--show-toplevel", { stdout: `${cwd}\n` }],
    [
      ({ program, args }) => program === "git" && args.includes("--absolute-git-dir"),
      opts.revParseMetaReply ?? { stdout: `${gitDir}\n${commonDir}\n${cwd}\n` },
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
    [({ program, args }) => program === "git" && args.includes("ls-files"), opts.lsFilesReply ?? { stdout: "" }],
    [
      ({ program, args }) => program === "git" && args[0] === "rev-list" && args.includes("--parents"),
      opts.parentsReply ?? { stdout: `${headSha} ${baseSha} ${HEAD_SHA}\n` },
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

describe("runStageGate — fast unit branch & mutant coverage via responderHost", () => {
  test("gitOut, base/HEAD resolution, custom base, env/now defaults, detached HEAD, and writeReceipt error", async () => {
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

    // Custom base, default env & default now, default receipt naming format
    const custom = setupVirtualRunner({ baseRef: "refs/heads/release" });
    const customRes = await runStageGate({
      cwd: custom.cwd,
      stage: "pre-pr",
      base: "refs/heads/release",
      gate: "G4",
      host: custom.host,
    });
    expect(customRes.code, customRes.stderr).toBe(0);
    expect(basename(customRes.receipt as string)).toMatch(
      new RegExp(`^gate\\.pre-pr-${HEAD_SHA}-\\d{4}-\\d{2}-\\d{2}T`),
    );
    expect(custom.calls.some((c) => c.env?.PATH === process.env.PATH)).toBe(true);

    // Custom clock: negative delta clamps to 0; fractional delta rounds accurately; empty HEAD_REF falls back to currentBranch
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

    // Detached HEAD (empty branch) omits `branch` from receipt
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

    // writeReceipt failure: `.superman-ci` is a file, so mkdirSync throws ENOTDIR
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

  test("safeReceiptPath covers gitDir receipts, external worktree gitDir, commonDir guard, nested dirs, symlinks, directories, ls-files errors, and regex boundaries", async () => {
    // 1. Metadata errors (git error & incomplete lines)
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

    // 2. Allowed receipt paths: nested .superman-ci, existing regular file overwrite, .git/receipt*.json, .git/superman/*.json, .git/superman/receipts/*.json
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
    // Overwriting an existing untracked regular file succeeds
    const overwrite = await runStageGate({
      cwd: okRepo.cwd,
      stage: "pre-pr",
      gate: "G4",
      receipt: ".superman-ci/deep/nested/out.json",
      host: okRepo.host,
      now: FIXED_NOW,
    });
    expect(overwrite.code).toBe(0);

    // 3. External linked worktree gitDir outside project (skips ls-files!)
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

    // 4. Rejections: existing directory, dangling symlink, parent symlink escape, bad gitDir/project paths, sibling prefix collision, commonDir containment, ls-files failure, tracked file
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

    // commonDir contains project (e.g. worktree inside commonDir): projectReceipt is rejected because it is inside commonDir && !gitReceipt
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

    // ls-files returning only whitespace is untracked (kills removing .trim() on tracked.stdout)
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

    // ls-files failure fails closed; tracked file in .superman-ci rejected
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

  test("CI H/B/M validation covers every trigger, event parse error, field mismatch, SHA-256, and merge-parent failure", async () => {
    const repo = setupVirtualRunner({ headSha: MERGE_SHA });
    const eventDir = mkdtempSync(join(tmpdir(), "superman-ci-events-"));
    directories.push(eventDir);

    // Trigger via stage="ci", GITHUB_ACTIONS="true", and GITHUB_EVENT_PATH on pre-pr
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

    // Unreadable JSON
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

    // Non-object JSON array and object without pull_request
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

    // Empty pull_request object reports all missing fields joined by "; "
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

    // Invalid non-empty head.sha (prefix/suffix/bad hex) and invalid merge_commit_sha string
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

    // SHA-256 head/base/merge + non-string merge_commit_sha: null -> passes!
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

    // rev-list failure and invalid parent shapes (1 parent, 3 parents, wrong p0, wrong p1)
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

  test("covers tree read failures, traceability/policy/citation branches, inventory snapshot loading, branch kinds, and G9 policyInputs + unimplemented refactor", async () => {
    // 1. lsTreeEntries failure on base and candidate
    for (const opts of [{ baseEntries: null }, { candidateEntries: null }]) {
      const r = setupVirtualRunner(opts);
      const res = await runStageGate({ cwd: r.cwd, stage: "pre-pr", gate: "G4", host: r.host, now: FIXED_NOW });
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("cannot read Git trees for base or candidate");
    }

    // 2. Traceability failure (missing ticket) sets prKind="ticket" and gate="G8"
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

    // 3. Policy failure with file paths (multiple findings joined by "\n")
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

    // 4. Spec PR introducing valid full inventory set from candidateEntries passes; symlink or unreadable blob fails closed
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

    // Spec PR deleting a valid base bootstrap.json still triggers validateSnapshotInventories via baseEntries.some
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

    // Ticket PR with bootstrap.json present in base/candidate does NOT trigger spec-only validateSnapshotInventories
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

    // 5. Changed ticket citations: valid link to .md anchor + non-.md file while another .md has broken link + unreadable .md; symlink target fails!
    const ticketGood =
      "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n\nSee [spec](../spec.md#demo-spec) and [code](../../../src/feature.ts).\n";
    const citePass = setupVirtualRunner({
      diffFiles: [".scratch/demo/issues/01-feature.md"],
      candidateEntries: [
        { path: ".scratch/demo/spec.md", content: "# Demo spec\n" },
        { path: ".scratch/demo/other.md", content: "Broken [x](./missing-other.md)\n" },
        { path: ".scratch/demo/unreadable.md", content: "x\n" },
        { path: ".scratch/demo/issues/01-feature.md", content: ticketGood },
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

    const citeSym = setupVirtualRunner({
      diffFiles: [".scratch/demo/issues/01-feature.md"],
      candidateEntries: [
        { path: ".scratch/demo/spec.md", content: "# Demo spec\n", mode: "120000" },
        { path: ".scratch/demo/issues/01-feature.md", content: ticketGood },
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

    // 6. Branch kinds & non-ticket G8/G9 n/a: chore (code 0), spec (code 0), main (code 1), omitted/custom config.branches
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

    // 7. G9 readBootstrapPolicyInputs (valid policyInputs fails on missing/changed policy file; non-string entry / non-object / malformed JSON ignored)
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

    // 8. G9 refactor failure via responderHost (no refactor commits between base and candidate)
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
});
