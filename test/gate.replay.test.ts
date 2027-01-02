import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { SupermanConfig } from "../src/config.ts";
import type { ExecHost } from "../src/exec.ts";
import {
  type BehaviorReplayInput,
  type BehaviorReplayResult,
  type RefactorReplayInput,
  type RefactorReplayResult,
  runBehaviorReplay,
  runRefactorReplay,
} from "../src/gates/replay.ts";
import { createReceipt, writeReceipt } from "../src/receipt.ts";
import { type Call, nodeHost, type Reply, type Row, responderHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

const directories: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const BASE = "a".repeat(40);
const CANDIDATE = "b".repeat(40);

function makeConfig(overrides?: {
  test?: string[];
  typecheck?: string[];
  tests?: string[];
  testSupport?: string[];
}): SupermanConfig {
  return {
    forge: { kind: "github", repo: "r3dlex/superman", baseBranch: "main", requiredChecks: [] },
    identity: { approvers: ["br4vesirrobin"], agent: { mode: "machine-user", login: "bot" } },
    paths: {
      whyAdrs: "docs/adr",
      glossary: "GLOSSARY.md",
      rules: ".archgate/adrs",
      tests: overrides?.tests ?? ["test/**/*.test.ts", "src/**/*.test.ts"],
      testSupport: overrides?.testSupport ?? ["test/**"],
      protected: [],
      protectedFields: [],
    },
    gates: {
      typecheck: overrides?.typecheck ?? ["pnpm", "exec", "tsrs", "--noEmit"],
      lint: ["pnpm", "exec", "biome", "ci"],
      test: overrides?.test ?? ["pnpm", "exec", "vitest", "run"],
    },
  };
}

type FakeAssertion = {
  ancestorTitles: string[];
  title: string;
  fullName: string;
  status: string;
  failureMessages: string[];
};

type FakeFileResult = {
  file: string;
  status: string;
  message?: string;
  assertions: FakeAssertion[];
};

function writeVitestReports(
  call: Call,
  files: FakeFileResult[],
  options: {
    exitCode?: number;
    suiteErrors?: number;
    unhandledErrors?: number;
    hookFailures?: number;
    unfinishedHooks?: number;
    reason?: string;
    stderr?: string;
    stdout?: string;
  } = {},
): Reply {
  const outputIdx = call.args.indexOf("--outputFile");
  const reportPath = outputIdx >= 0 ? call.args[outputIdx + 1] : undefined;
  const completionPath = call.env?.SUPERMAN_REPLAY_COMPLETION;
  const cwd = call.cwd ?? "";
  let passed = 0;
  let failed = 0;
  const suites = new Map<string, boolean>();
  const completionTests: { file: string; fullName: string; status: string }[] = [];
  const testResults = files.map((entry) => {
    const abs = join(cwd, entry.file);
    if (entry.assertions.length === 0) {
      suites.set(`${entry.file}#[]`, true);
    }
    for (const assertion of entry.assertions) {
      if (assertion.status === "passed") passed += 1;
      if (assertion.status === "failed") failed += 1;
      completionTests.push({ file: abs, fullName: assertion.fullName, status: assertion.status });
      for (let i = 0; i <= assertion.ancestorTitles.length; i += 1) {
        const key = `${entry.file}#${JSON.stringify(assertion.ancestorTitles.slice(0, i))}`;
        suites.set(key, suites.get(key) === true || assertion.status === "failed");
      }
    }
    return {
      name: abs,
      status: entry.status,
      message: entry.message ?? "",
      assertionResults: entry.assertions,
    };
  });
  const failedSuites = [...suites.values()].filter(Boolean).length;
  const passedSuites = suites.size - failedSuites;
  const success = failed === 0 && failedSuites === 0;
  if (reportPath) {
    writeFileSync(
      reportPath,
      JSON.stringify({
        numTotalTestSuites: suites.size,
        numPassedTestSuites: passedSuites,
        numFailedTestSuites: failedSuites,
        numPendingTestSuites: 0,
        numTotalTests: passed + failed,
        numPassedTests: passed,
        numFailedTests: failed,
        numPendingTests: 0,
        numTodoTests: 0,
        snapshot: {},
        startTime: 1,
        success,
        testResults,
      }),
    );
  }
  if (completionPath) {
    writeFileSync(
      completionPath,
      JSON.stringify({
        schema: 1,
        modules: files.length,
        tests: completionTests,
        suiteErrors: options.suiteErrors ?? 0,
        unhandledErrors: options.unhandledErrors ?? 0,
        hookFailures: options.hookFailures ?? 0,
        unfinishedHooks: options.unfinishedHooks ?? 0,
        reason: options.reason ?? (success ? "passed" : "failed"),
      }),
    );
  }
  return {
    status: options.exitCode ?? (success ? 0 : 1),
    stdout: options.stdout ?? (reportPath ? `JSON report written to ${reportPath}\n` : ""),
    stderr: options.stderr ?? "",
  };
}

function gitSnapshotRows(): Row[] {
  return [
    [(call) => call.program === "git" && call.args.includes("clone"), { status: 0 }],
    [(call) => call.program === "git" && call.args.includes("read-tree"), { status: 0 }],
    [(call) => call.program === "git" && call.args.includes("checkout-index"), { status: 0 }],
    [(call) => call.program === "git" && call.args.includes("update-ref"), { status: 0 }],
    [(call) => call.program === "git" && call.args.includes("restore"), { status: 0 }],
  ];
}

test("green behavior commit whose test fails with AssertionError on base and passes on candidate succeeds", async () => {
  const testFile = "test/feature.test.ts";
  const candidateBlob = `100644 blob ${"1".repeat(40)}`;
  const expectedHash = createHash("sha256")
    .update(JSON.stringify([[testFile, candidateBlob]]))
    .digest("hex");
  const { host, calls } = responderHost([
    ...gitSnapshotRows(),
    [
      (call) => call.program === "pnpm" && call.args.includes("vitest"),
      (call) => {
        const isBase = call.cwd?.endsWith("/base");
        return writeVitestReports(call, [
          {
            file: testFile,
            status: isBase ? "failed" : "passed",
            assertions: [
              {
                ancestorTitles: ["feature"],
                title: "returns expected value",
                fullName: "feature returns expected value",
                status: isBase ? "failed" : "passed",
                failureMessages: isBase ? ["AssertionError: expected 1 to be 2"] : [],
              },
            ],
          },
        ]);
      },
    ],
  ]);

  const result = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: ["src/feature.ts", testFile],
    baseTree: new Map([["src/feature.ts", `100644 blob ${"0".repeat(40)}`]]),
    candidateTree: new Map([
      ["src/feature.ts", `100644 blob ${"2".repeat(40)}`],
      [testFile, candidateBlob],
    ]),
    host,
    env: { PATH: "/usr/bin", TSRS_FAST: "1" },
  });

  expect(result.ok, result.reason).toBe(true);
  expect(result.behaviorReplay).toEqual({
    baseSha: BASE,
    candidateSha: CANDIDATE,
    tests: [testFile],
    testInputs: [testFile],
    testInputsHash: expectedHash,
    baseOutcome: {
      status: "feature-red",
      classification: "assertion",
      total: 1,
      passed: 0,
      failed: 1,
      skipped: 0,
      pending: 0,
      todo: 0,
      suites: 2,
      failedSuites: 2,
    },
    candidateOutcome: {
      status: "pass",
      total: 1,
      passed: 1,
      failed: 0,
      skipped: 0,
      pending: 0,
      todo: 0,
      suites: 2,
      failedSuites: 0,
    },
  });

  const vitestCalls = calls.filter((c) => c.program === "pnpm" && c.args.includes("vitest"));
  expect(vitestCalls).toHaveLength(2);
  for (const call of vitestCalls) {
    expect(call.args).toContain(`./${testFile}`);
    expect(call.args).toContain("--reporter=json");
    expect(call.args).toContain("--no-cache");
    expect(call.env?.CI).toBe("true");
    expect(call.env?.NO_COLOR).toBe("1");
    expect(call.env?.TSRS_FAST).toBeUndefined();
    expect(call.env?.SUPERMAN_REPLAY_COMPLETION).toBeTruthy();
  }

  const receipt = createReceipt(
    Object.assign(
      {
        kind: "gate.ci" as const,
        baseSha: BASE,
        headSha: CANDIDATE,
        testedMergeSha: CANDIDATE,
        evaluatedSha: CANDIDATE,
        results: [{ gate: "G9", status: "pass" as const }],
        startedAt: "2026-12-06T00:00:00.000Z",
        durationMs: 10,
      },
      { behaviorReplay: result.behaviorReplay },
    ),
  );
  expect(receipt.verdict).toBe("pass");
});

test("runBehaviorReplay fails closed when the changed behavior test passes on base", async () => {
  const testFile = "test/feature.test.ts";
  const tree = new Map([[testFile, `100644 blob ${"1".repeat(40)}`]]);
  const passOnBase = responderHost([
    ...gitSnapshotRows(),
    [
      (call) => call.program === "pnpm" && call.args.includes("vitest"),
      (call) =>
        writeVitestReports(call, [
          {
            file: testFile,
            status: "passed",
            assertions: [
              { ancestorTitles: [], title: "passes", fullName: "passes", status: "passed", failureMessages: [] },
            ],
          },
        ]),
    ],
  ]);
  const r1 = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: tree,
    host: passOnBase.host,
  });
  expect(r1.ok).toBe(false);
  expect(r1.reason).toContain("already pass on base");
  expect(r1.behaviorReplay?.baseOutcome.status).toBe("pass");
});

test("runBehaviorReplay reports base as blocked, not feature-red, when the changed behavior test throws a ReferenceError there", async () => {
  const testFile = "test/feature.test.ts";
  const tree = new Map([[testFile, `100644 blob ${"1".repeat(40)}`]]);
  const brokenOnBase = responderHost([
    ...gitSnapshotRows(),
    [
      (call) => call.program === "pnpm" && call.args.includes("vitest"),
      (call) =>
        writeVitestReports(call, [
          {
            file: testFile,
            status: "failed",
            assertions: [
              {
                ancestorTitles: [],
                title: "broken",
                fullName: "broken",
                status: "failed",
                failureMessages: ["ReferenceError: nope is not defined"],
              },
            ],
          },
        ]),
    ],
  ]);
  const r2 = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: tree,
    host: brokenOnBase.host,
  });
  expect(r2.ok).toBe(false);
  expect(r2.behaviorReplay?.baseOutcome.status).toBe("blocked");
});

test("runBehaviorReplay fails closed when the changed behavior test fails on candidate", async () => {
  const testFile = "test/feature.test.ts";
  const tree = new Map([[testFile, `100644 blob ${"1".repeat(40)}`]]);
  const failOnCandidate = responderHost([
    ...gitSnapshotRows(),
    [
      (call) => call.program === "pnpm" && call.args.includes("vitest"),
      (call) =>
        writeVitestReports(call, [
          {
            file: testFile,
            status: "failed",
            assertions: [
              {
                ancestorTitles: [],
                title: "fails everywhere",
                fullName: "fails everywhere",
                status: "failed",
                failureMessages: ["AssertionError: expected 1 to be 2"],
              },
            ],
          },
        ]),
    ],
  ]);
  const r3 = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: tree,
    host: failOnCandidate.host,
  });
  expect(r3.ok).toBe(false);
  expect(r3.reason).toContain("candidate tests failed");
  expect(r3.behaviorReplay?.candidateOutcome.status).toBe("feature-red");
});

test("runBehaviorReplay returns unimplemented for non-Vitest or unconfigured test runners", async () => {
  const unsupported: string[][] = [
    ["mix", "test"],
    ["cargo", "test"],
    ["pytest"],
    ["node", "tools/custom.mjs"],
    ["pnpm", "exec", "vitest", "related", "--run"],
    [],
  ];
  for (const runner of unsupported) {
    const { host, calls } = responderHost([]);
    const result = await runBehaviorReplay({
      cwd: "/repo",
      baseSha: BASE,
      candidateSha: CANDIDATE,
      config: makeConfig({ test: runner }),
      changedFiles: ["test/a.test.ts"],
      host,
    });
    expect(result.ok).toBe(false);
    expect(result.kind).toBe("unimplemented");
    expect(result.reason).toContain("G9: approved-base replay is not implemented for runner");
    expect(result.behaviorReplay).toBeUndefined();
    expect(calls).toHaveLength(0);

    const receipt = createReceipt({
      kind: "gate.ci",
      baseSha: BASE,
      headSha: CANDIDATE,
      testedMergeSha: CANDIDATE,
      evaluatedSha: CANDIDATE,
      results: [Object.assign({ gate: "G9", reason: result.reason }, { kind: result.kind })],
      startedAt: "2026-12-06T00:00:00.000Z",
      durationMs: 1,
    });
    expect(receipt.verdict).toBe("fail");
    expect(receipt.results[0]).toMatchObject({ gate: "G9", status: "fail", kind: "unimplemented" });
  }
});

test("runBehaviorReplay accepts valid Vitest runner argv shapes past runner validation", async () => {
  for (const runner of [
    ["vitest", "run"],
    ["./node_modules/.bin/vitest", "run"],
    ["node", "node_modules/vitest/vitest.mjs", "run"],
  ]) {
    const { host } = responderHost([]);
    const result = await runBehaviorReplay({
      cwd: "/repo",
      baseSha: BASE,
      candidateSha: CANDIDATE,
      config: makeConfig({ test: runner }),
      changedFiles: ["src/only.ts"],
      baseTree: new Map(),
      candidateTree: new Map([["src/only.ts", `100644 blob ${"1".repeat(40)}`]]),
      host,
    });
    expect(result.ok).toBe(false);
    expect(result.kind).toBeUndefined();
    expect(result.reason).toBe("G9: no added or changed test files");
  }
});

test("runBehaviorReplay discovers changed tests, includes deleted testSupport in testInputsHash, and loads trees via git", async () => {
  const testFile = "test/b.test.ts";
  const supportKeep = "test/support/helper.ts";
  const supportDel = "test/support/old.ts";
  const blobB = `100755 blob ${"3".repeat(40)}`;
  const blobHelp = `100644 blob ${"4".repeat(40)}`;
  const blobOld = `100644 blob ${"5".repeat(40)}`;

  const { host, calls } = responderHost([
    [
      (c) => c.program === "git" && c.args.includes("ls-tree") && c.args.includes(BASE),
      { stdout: `${blobOld}\t${supportDel}\0` },
    ],
    [
      (c) => c.program === "git" && c.args.includes("ls-tree") && c.args.includes(CANDIDATE),
      { stdout: `${blobB}\t${testFile}\0${blobHelp}\t${supportKeep}\0` },
    ],
    ...gitSnapshotRows(),
    [
      (call) => call.program === "pnpm" && call.args.includes("vitest"),
      (call) => {
        const isBase = call.cwd?.endsWith("/base");
        return writeVitestReports(call, [
          {
            file: testFile,
            status: isBase ? "failed" : "passed",
            assertions: [
              {
                ancestorTitles: [],
                title: "works",
                fullName: "works",
                status: isBase ? "failed" : "passed",
                failureMessages: isBase ? ["AssertionError: boom"] : [],
              },
            ],
          },
        ]);
      },
    ],
  ]);

  const result = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [supportDel, testFile, supportKeep, testFile],
    host,
  });

  expect(result.ok, result.reason).toBe(true);
  const expectedInputs = [testFile, supportKeep, supportDel];
  const expectedHash = createHash("sha256")
    .update(
      JSON.stringify([
        [testFile, blobB],
        [supportKeep, blobHelp],
        [supportDel, null],
      ]),
    )
    .digest("hex");
  expect(result.behaviorReplay?.testInputs).toEqual(expectedInputs);
  expect(result.behaviorReplay?.testInputsHash).toBe(expectedHash);

  const restoreCall = calls.find((c) => c.program === "git" && c.args.includes("restore"));
  expect(restoreCall?.args).toContain(testFile);
  expect(restoreCall?.args).toContain(supportKeep);
  expect(restoreCall?.args).not.toContain(supportDel);
});

test("runBehaviorReplay rejects a PR whose only test change is a deleted test file", async () => {
  const blobOld = `100644 blob ${"5".repeat(40)}`;
  const deletedOnly = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: ["test/deleted.test.ts"],
    baseTree: new Map([["test/deleted.test.ts", blobOld]]),
    candidateTree: new Map(),
    host: responderHost([]).host,
  });
  expect(deletedOnly.ok).toBe(false);
  expect(deletedOnly.reason).toBe("G9: no added or changed test files");
});

test("runBehaviorReplay fails closed on git ls-tree failure or malformed output", async () => {
  const testFile = "test/b.test.ts";
  const badLsTree = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    host: responderHost([[(c) => c.program === "git", { status: 128, stderr: "fatal" }]]).host,
  });
  expect(badLsTree.ok).toBe(false);
  expect(badLsTree.reason).toContain("cannot read");

  const malformedLsTree = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    host: responderHost([[(c) => c.program === "git" && c.args.includes("ls-tree"), { stdout: "corrupt\0" }]]).host,
  });
  expect(malformedLsTree.ok).toBe(false);
});

test("runBehaviorReplay rejects a symlinked test-support input on candidate", async () => {
  const testFile = "test/a.test.ts";
  const symlink = `120000 blob ${"2".repeat(40)}`;
  const symCand = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, symlink]]),
    host: responderHost([]).host,
  });
  expect(symCand.ok).toBe(false);
  expect(symCand.reason).toContain("regular files");
});

test("runBehaviorReplay rejects a submodule test-support input on base", async () => {
  const testFile = "test/a.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const submodule = `160000 commit ${"3".repeat(40)}`;
  const subBase = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile, "test/sub"],
    baseTree: new Map([["test/sub", submodule]]),
    candidateTree: new Map([
      [testFile, regular],
      ["test/sub", regular],
    ]),
    host: responderHost([]).host,
  });
  expect(subBase.ok).toBe(false);
  expect(subBase.reason).toContain("test/sub");
});

test("runBehaviorReplay resolves plain-OID candidateTree modes via git ls-tree and rejects symlinks", async () => {
  const testFile = "test/a.test.ts";
  const symlink = `120000 blob ${"2".repeat(40)}`;
  const plainOid = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, "1".repeat(40)]]),
    host: responderHost([
      [(c) => c.program === "git" && c.args.includes("ls-tree"), { stdout: `${symlink}\t${testFile}\0` }],
    ]).host,
  });
  expect(plainOid.ok).toBe(false);
  expect(plainOid.reason).toContain("regular files");
});

test("runBehaviorReplay fails closed when plain-OID mode lookup git ls-tree errors", async () => {
  const testFile = "test/a.test.ts";
  const plainOidErr = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, "1".repeat(40)]]),
    host: responderHost([[(c) => c.program === "git", { status: 1 }]]).host,
  });
  expect(plainOidErr.ok).toBe(false);
  expect(plainOidErr.reason).toContain("regular files");
});

test("runBehaviorReplay fails when a policyInput is modified between base and candidate", async () => {
  const testFile = "test/a.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const policyA = `100644 blob ${"a".repeat(40)}`;
  const policyB = `100644 blob ${"b".repeat(40)}`;
  const modified = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile, "vitest.config.ts"],
    baseTree: new Map([["vitest.config.ts", policyA]]),
    candidateTree: new Map([
      [testFile, regular],
      ["vitest.config.ts", policyB],
    ]),
    policyInputs: ["vitest.config.ts"],
    host: responderHost([]).host,
  });
  expect(modified.ok).toBe(false);
  expect(modified.reason).toContain("policy input");
});

test("runBehaviorReplay fails when a policyInput is missing on base", async () => {
  const testFile = "test/a.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const policyA = `100644 blob ${"a".repeat(40)}`;
  const missingBase = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([
      [testFile, regular],
      ["tsconfig.json", policyA],
    ]),
    policyInputs: ["tsconfig.json"],
    host: responderHost([]).host,
  });
  expect(missingBase.ok).toBe(false);
  expect(missingBase.reason).toContain("tsconfig.json");
});

test("runBehaviorReplay rejects a symlinked policyInput even when unchanged", async () => {
  const testFile = "test/a.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const symlink = `120000 blob ${"c".repeat(40)}`;
  const aliased = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map([["tsconfig.json", symlink]]),
    candidateTree: new Map([
      [testFile, regular],
      ["tsconfig.json", symlink],
    ]),
    policyInputs: ["tsconfig.json"],
    host: responderHost([]).host,
  });
  expect(aliased.ok).toBe(false);
  expect(aliased.reason).toContain("tsconfig.json");
});

test("runBehaviorReplay rejects traversal and unsafe policyInput paths", async () => {
  const testFile = "test/a.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const policyA = `100644 blob ${"a".repeat(40)}`;
  for (const badPath of ["", "/etc/passwd", "../outside.json", "./tsconfig.json"]) {
    const invalid = await runBehaviorReplay({
      cwd: "/repo",
      baseSha: BASE,
      candidateSha: CANDIDATE,
      config: makeConfig(),
      changedFiles: [testFile],
      baseTree: new Map([[badPath, policyA]]),
      candidateTree: new Map([
        [testFile, regular],
        [badPath, policyA],
      ]),
      policyInputs: [badPath],
      host: responderHost([]).host,
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.reason).toContain("policy input");
  }
});

test("runBehaviorReplay passes when all regular policyInputs are unchanged", async () => {
  const testFile = "test/a.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const policyA = `100644 blob ${"a".repeat(40)}`;
  const okHost = responderHost([
    ...gitSnapshotRows(),
    [
      (call) => call.program === "pnpm" && call.args.includes("vitest"),
      (call) => {
        const isBase = call.cwd?.endsWith("/base");
        return writeVitestReports(call, [
          {
            file: testFile,
            status: isBase ? "failed" : "passed",
            assertions: [
              {
                ancestorTitles: [],
                title: "ok",
                fullName: "ok",
                status: isBase ? "failed" : "passed",
                failureMessages: isBase ? ["AssertionError: diff"] : [],
              },
            ],
          },
        ]);
      },
    ],
  ]).host;
  const ok = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map([["tsconfig.json", policyA]]),
    candidateTree: new Map([
      [testFile, regular],
      ["tsconfig.json", policyA],
    ]),
    policyInputs: ["tsconfig.json"],
    host: okHost,
  });
  expect(ok.ok, ok.reason).toBe(true);
});

test("compiler-confirmed TS2305 missing exported symbol classifies base as missing-symbol", async () => {
  const testFile = "test/sym.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const { host, calls } = responderHost([
    ...gitSnapshotRows(),
    [
      (call) => call.program === "pnpm" && call.args.includes("vitest"),
      (call) => {
        const isBase = call.cwd?.endsWith("/base");
        return writeVitestReports(call, [
          {
            file: testFile,
            status: isBase ? "failed" : "passed",
            assertions: [
              {
                ancestorTitles: [],
                title: "calls newHelper",
                fullName: "calls newHelper",
                status: isBase ? "failed" : "passed",
                failureMessages: isBase
                  ? ["TypeError: (0 , __vite_ssr_import_0__.newHelper) is not a function\n    at test/sym.test.ts:4:1"]
                  : [],
              },
            ],
          },
        ]);
      },
    ],
    [
      (call) => call.program === "pnpm" && call.args.includes("tsrs"),
      (call) =>
        call.cwd?.endsWith("/base")
          ? {
              status: 2,
              stdout: `${testFile}(1,10): error TS2305: Module '"../src/helper.ts"' has no exported member 'newHelper'.\n`,
            }
          : { status: 0, stdout: "" },
    ],
  ]);

  const result = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: ["src/helper.ts", testFile],
    baseTree: new Map([["src/helper.ts", regular]]),
    candidateTree: new Map([
      ["src/helper.ts", `100644 blob ${"2".repeat(40)}`],
      [testFile, regular],
    ]),
    host,
  });

  expect(result.ok, result.reason).toBe(true);
  expect(result.behaviorReplay?.baseOutcome).toMatchObject({
    status: "feature-red",
    classification: "missing-symbol",
    total: 1,
    passed: 0,
    failed: 1,
  });
  const tsrsCalls = calls.filter((c) => c.args.includes("tsrs"));
  expect(tsrsCalls).toHaveLength(2);
  expect(tsrsCalls[0].args).toContain("--pretty");
  expect(tsrsCalls[0].args).toContain("false");
});

test("compiler-confirmed TS2307 missing product module classifies base as missing-module and accounts for unrun tests", async () => {
  const testFile = "test/mod.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const { host } = responderHost([
    ...gitSnapshotRows(),
    [
      (call) => call.program === "pnpm" && call.args.includes("vitest"),
      (call) => {
        const isBase = call.cwd?.endsWith("/base");
        if (isBase) {
          return writeVitestReports(
            call,
            [
              {
                file: testFile,
                status: "failed",
                message: `Cannot find module '../src/newMod.ts' imported from '${join(call.cwd ?? "", testFile)}'`,
                assertions: [],
              },
            ],
            { suiteErrors: 1, exitCode: 1, reason: "failed" },
          );
        }
        return writeVitestReports(call, [
          {
            file: testFile,
            status: "passed",
            assertions: [
              { ancestorTitles: [], title: "case 1", fullName: "case 1", status: "passed", failureMessages: [] },
              { ancestorTitles: [], title: "case 2", fullName: "case 2", status: "passed", failureMessages: [] },
            ],
          },
        ]);
      },
    ],
    [
      (call) => call.program === "pnpm" && call.args.includes("tsrs"),
      (call) =>
        call.cwd?.endsWith("/base")
          ? {
              status: 2,
              stdout: `${testFile}(1,21): error TS2307: Cannot find module '../src/newMod.ts' or its corresponding type declarations.\n`,
            }
          : { status: 0, stdout: "" },
    ],
  ]);

  const result = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig({ typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "--pretty", "false"] }),
    changedFiles: ["src/newMod.ts", testFile],
    baseTree: new Map(),
    candidateTree: new Map([
      ["src/newMod.ts", regular],
      [testFile, regular],
    ]),
    host,
  });

  expect(result.ok, result.reason).toBe(true);
  expect(result.behaviorReplay?.baseOutcome).toMatchObject({
    status: "feature-red",
    classification: "missing-module",
    total: 2,
    passed: 0,
    failed: 2,
    suites: 1,
    failedSuites: 1,
  });
});

function catchReplayRejectionAsFailure(
  promise: ReturnType<typeof runBehaviorReplay>,
): Promise<Awaited<ReturnType<typeof runBehaviorReplay>>> {
  return promise.catch((error: unknown) => ({ ok: false, reason: String(error) }));
}

async function replayBehaviorWithTypecheckReplies(
  baseTypeReply: Reply | ((call: Call) => Reply),
  candTypeReply: Reply | ((call: Call) => Reply),
  options: {
    unloaded?: boolean;
    typecheck?: string[] | string[][];
    candidateTree?: Map<string, string>;
  } = {},
) {
  const testFile = "test/sym.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const reply = (chosen: Reply | ((call: Call) => Reply), call: Call) =>
    typeof chosen === "function" ? chosen(call) : chosen;
  const { host, calls } = responderHost([
    ...gitSnapshotRows(),
    [
      (call) => call.program === "pnpm" && call.args.includes("vitest"),
      (call) => {
        const isBase = call.cwd?.endsWith("/base");
        if (isBase && options.unloaded) {
          return writeVitestReports(
            call,
            [
              {
                file: testFile,
                status: "failed",
                message: `Cannot find module '../src/newMod.ts' imported from '${testFile}'`,
                assertions: [],
              },
            ],
            { suiteErrors: 1, exitCode: 1, reason: "failed" },
          );
        }
        return writeVitestReports(call, [
          {
            file: testFile,
            status: isBase ? "failed" : "passed",
            assertions: [
              {
                ancestorTitles: [],
                title: "t",
                fullName: "t",
                status: isBase ? "failed" : "passed",
                failureMessages: isBase ? ["TypeError: (0 , __vite_ssr_import_0__.missingFn) is not a function"] : [],
              },
            ],
          },
        ]);
      },
    ],
    [
      (call) => call.program === "pnpm" && call.args.includes("tsrs"),
      (call) => reply(call.cwd?.endsWith("/base") ? baseTypeReply : candTypeReply, call),
    ],
  ]);
  const config = makeConfig();
  if (options.typecheck) (config.gates as { typecheck: unknown }).typecheck = options.typecheck;
  const result = await catchReplayRejectionAsFailure(
    runBehaviorReplay({
      cwd: "/repo",
      baseSha: BASE,
      candidateSha: CANDIDATE,
      config,
      changedFiles: ["src/newMod.ts", testFile],
      baseTree: new Map(),
      candidateTree:
        options.candidateTree ??
        new Map([
          ["src/newMod.ts", regular],
          [testFile, regular],
        ]),
      host,
    }),
  );
  return { result, tsrs: calls.filter((call) => call.args.includes("tsrs")) };
}

test("a typecheck configured as a list compiles base and candidate with every command: one project's missing symbol is confirmed; a failing candidate project, a crash or stderr blocks", async () => {
  const list = [
    ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
    ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
  ];
  const missing = {
    status: 2,
    stdout: "test/sym.test.ts(1,1): error TS2305: Module '\"../src/newMod.ts\"' has no exported member 'missingFn'.\n",
  };
  const clean = { status: 0, stdout: "" };
  const replyByProjectConfig = (core: Reply, app: Reply) => (call: Call) =>
    call.args.includes("packages/core/tsconfig.json") ? core : app;

  const confirmed = await replayBehaviorWithTypecheckReplies(replyByProjectConfig(clean, missing), clean, {
    typecheck: list,
  });
  expect(confirmed.result.ok, confirmed.result.reason).toBe(true);
  expect(confirmed.result.behaviorReplay?.baseOutcome).toMatchObject({ classification: "missing-symbol" });
  expect(confirmed.tsrs.map((call) => call.args.join(" ")).sort()).toEqual([
    "exec tsrs --noEmit -p packages/app/tsconfig.json --pretty false",
    "exec tsrs --noEmit -p packages/app/tsconfig.json --pretty false",
    "exec tsrs --noEmit -p packages/core/tsconfig.json --pretty false",
    "exec tsrs --noEmit -p packages/core/tsconfig.json --pretty false",
  ]);

  for (const [label, base, candidate] of [
    [
      "a failing candidate project",
      replyByProjectConfig(clean, missing),
      replyByProjectConfig(clean, { status: 2, stdout: "x(1,1): error TS2322: bad\n" }),
    ],
    ["a base project that crashes", replyByProjectConfig({ status: 1, stdout: "" }, missing), clean],
    [
      "a base project with stderr",
      replyByProjectConfig({ status: 0, stdout: "", stderr: "warning\n" }, missing),
      clean,
    ],
  ] as const) {
    const blocked = await replayBehaviorWithTypecheckReplies(base, candidate, { typecheck: list });
    expect(blocked.result.ok, label).toBe(false);
    expect(blocked.result.reason, label).toContain(
      "missing symbol or module compiler evidence unavailable or candidate compilation failed",
    );
  }
});

test("a typecheck configured as a list compiles the base with every command before the candidate's first command", async () => {
  const list = [
    ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
    ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
  ];
  const missing = {
    status: 2,
    stdout: "test/sym.test.ts(1,1): error TS2305: Module '\"../src/newMod.ts\"' has no exported member 'missingFn'.\n",
  };
  const clean = { status: 0, stdout: "" };
  const { result, tsrs } = await replayBehaviorWithTypecheckReplies(
    (call) => (call.args.includes("packages/core/tsconfig.json") ? clean : missing),
    clean,
    { typecheck: list },
  );
  expect(result.ok, result.reason).toBe(true);
  expect(result.behaviorReplay?.baseOutcome).toMatchObject({ classification: "missing-symbol" });
  expect(tsrs.map((call) => `${call.cwd?.split("/").at(-1)} ${call.args[call.args.indexOf("-p") + 1]}`)).toEqual([
    "base packages/core/tsconfig.json",
    "base packages/app/tsconfig.json",
    "candidate packages/core/tsconfig.json",
    "candidate packages/app/tsconfig.json",
  ]);
});

test("a clean base typecheck is missing compiler evidence, never the fallback diagnostic refusal", async () => {
  const cleanBase = await replayBehaviorWithTypecheckReplies({ status: 0, stdout: "" }, { status: 0, stdout: "" });
  expect(cleanBase.result.ok).toBe(false);
  expect(cleanBase.result.reason).toContain("missing symbol or module compiler evidence unavailable");
  expect(cleanBase.result.reason).not.toContain("not a compiler-confirmed");
});

const runBehaviorReplayWithTypecheck = async (...args: Parameters<typeof replayBehaviorWithTypecheckReplies>) =>
  (await replayBehaviorWithTypecheckReplies(...args)).result;

test("runBehaviorReplay blocks when candidate typecheck fails", async () => {
  const testFile = "test/sym.test.ts";
  const candFail = await runBehaviorReplayWithTypecheck(
    {
      status: 2,
      stdout: `${testFile}(1,1): error TS2305: Module '"../src/newMod.ts"' has no exported member 'missingFn'.\n`,
    },
    { status: 2, stdout: "src/newMod.ts(1,1): error TS2322: bad\n" },
  );
  expect(candFail.ok).toBe(false);
  expect(candFail.behaviorReplay?.baseOutcome.status).toBe("blocked");
});

test("runBehaviorReplay blocks on unrelated base typecheck diagnostics such as TS2322", async () => {
  const testFile = "test/sym.test.ts";
  const unrelatedDiag = await runBehaviorReplayWithTypecheck(
    {
      status: 2,
      stdout: `${testFile}(1,1): error TS2305: Module '"../src/newMod.ts"' has no exported member 'missingFn'.\n${testFile}(2,1): error TS2322: Type 'number' is not assignable to type 'string'.\n`,
    },
    { status: 0, stdout: "" },
  );
  expect(unrelatedDiag.ok).toBe(false);
  expect(unrelatedDiag.behaviorReplay?.baseOutcome.status).toBe("blocked");
});

test("runBehaviorReplay blocks when TS2305 targets a non-src module", async () => {
  const testFile = "test/sym.test.ts";
  const nonProductSym = await runBehaviorReplayWithTypecheck(
    {
      status: 2,
      stdout: `${testFile}(1,1): error TS2305: Module '"./helper.ts"' has no exported member 'missingFn'.\n`,
    },
    { status: 0, stdout: "" },
  );
  expect(nonProductSym.ok).toBe(false);
  expect(nonProductSym.behaviorReplay?.baseOutcome.status).toBe("blocked");
});

test("runBehaviorReplay blocks when TS2305 names a different symbol than runtime", async () => {
  const testFile = "test/sym.test.ts";
  const wrongSym = await runBehaviorReplayWithTypecheck(
    {
      status: 2,
      stdout: `${testFile}(1,1): error TS2305: Module '"../src/newMod.ts"' has no exported member 'otherFn'.\n`,
    },
    { status: 0, stdout: "" },
  );
  expect(wrongSym.ok).toBe(false);
  expect(wrongSym.behaviorReplay?.baseOutcome.status).toBe("blocked");
});

test("runBehaviorReplay blocks when TS2307 targets a module absent from candidateTree", async () => {
  const testFile = "test/sym.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const missingInCand = await runBehaviorReplayWithTypecheck(
    {
      status: 2,
      stdout: `${testFile}(1,1): error TS2307: Cannot find module '../src/newMod.ts' or its corresponding type declarations.\n`,
    },
    { status: 0, stdout: "" },
    { unloaded: true, candidateTree: new Map([[testFile, regular]]) },
  );
  expect(missingInCand.ok).toBe(false);
  expect(missingInCand.behaviorReplay?.baseOutcome.status).toBe("blocked");
});

test("runBehaviorReplay blocks when TS2307 targets a src test file rather than product code", async () => {
  const testFile = "test/sym.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const srcTestTarget = await runBehaviorReplayWithTypecheck(
    {
      status: 2,
      stdout: `${testFile}(1,1): error TS2307: Cannot find module '../src/foo.test.ts' or its corresponding type declarations.\n`,
    },
    { status: 0, stdout: "" },
    {
      unloaded: true,
      candidateTree: new Map([
        ["src/foo.test.ts", regular],
        [testFile, regular],
      ]),
    },
  );
  expect(srcTestTarget.ok).toBe(false);
  expect(srcTestTarget.behaviorReplay?.baseOutcome.status).toBe("blocked");
});

test("runBehaviorReplay blocks when config.gates.typecheck is empty", async () => {
  const noTypecheck = await runBehaviorReplayWithTypecheck({ status: 0 }, { status: 0 }, { typecheck: [] });
  expect(noTypecheck.ok).toBe(false);
  expect(noTypecheck.behaviorReplay?.baseOutcome.status).toBe("blocked");
});

const runCustomBehaviorVitest = async (vitestHandler: (call: Call) => Reply) => {
  const testFile = "test/a.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const { host } = responderHost([
    ...gitSnapshotRows(),
    [(call) => call.program === "pnpm" && call.args.includes("vitest"), vitestHandler],
  ]);
  return runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, regular]]),
    host,
  });
};

test("runBehaviorReplay fails closed on Vitest ENOENT and missing JSON reports", async () => {
  const enoent = await runCustomBehaviorVitest(() => ({ throwNotFound: true }));
  expect(enoent.ok).toBe(false);
  expect(enoent.reason).toContain("tool failure");

  const noReport = await runCustomBehaviorVitest(() => ({ status: 1, stdout: "", stderr: "" }));
  expect(noReport.ok).toBe(false);
  expect(noReport.reason).toContain("missing JSON report");
});

test("runBehaviorReplay fails closed on noisy stderr even when tests pass and on unexpected stdout", async () => {
  const testFile = "test/a.test.ts";
  const noisyStderr = await runCustomBehaviorVitest((call) =>
    writeVitestReports(
      call,
      [
        {
          file: testFile,
          status: call.cwd?.endsWith("/base") ? "failed" : "passed",
          assertions: [
            {
              ancestorTitles: [],
              title: "t",
              fullName: "t",
              status: call.cwd?.endsWith("/base") ? "failed" : "passed",
              failureMessages: call.cwd?.endsWith("/base") ? ["AssertionError: x"] : [],
            },
          ],
        },
      ],
      { stderr: call.cwd?.endsWith("/candidate") ? "warning noise\n" : "" },
    ),
  );
  expect(noisyStderr.ok).toBe(false);
  expect(noisyStderr.reason).toContain("stderr");
  expect(noisyStderr.behaviorReplay?.candidateOutcome.status).toBe("blocked");

  const badStdout = await runCustomBehaviorVitest((call) =>
    writeVitestReports(
      call,
      [
        {
          file: testFile,
          status: "failed",
          assertions: [
            { ancestorTitles: [], title: "t", fullName: "t", status: "failed", failureMessages: ["AssertionError: x"] },
          ],
        },
      ],
      { stdout: "extra output\n" },
    ),
  );
  expect(badStdout.ok).toBe(false);
  expect(badStdout.reason).toContain("unknown tool output");
});

test("runBehaviorReplay fails closed on missing or corrupt completion evidence and malformed completion entries", async () => {
  const testFile = "test/a.test.ts";
  const noCompletion = await runCustomBehaviorVitest((call) => {
    const out = call.args[call.args.indexOf("--outputFile") + 1];
    writeFileSync(out, "{}");
    return { status: 1, stdout: `JSON report written to ${out}\n` };
  });
  expect(noCompletion.ok).toBe(false);
  expect(noCompletion.reason).toContain("missing completion evidence");

  const corruptComp = await runCustomBehaviorVitest((call) => {
    const out = call.args[call.args.indexOf("--outputFile") + 1];
    writeFileSync(out, "{}");
    writeFileSync(String(call.env?.SUPERMAN_REPLAY_COMPLETION), "{broken");
    return { status: 1, stdout: `JSON report written to ${out}\n` };
  });
  expect(corruptComp.ok).toBe(false);
  expect(corruptComp.reason).toContain("corrupt completion");

  const badCompEntry = await runCustomBehaviorVitest((call) => {
    const reply = writeVitestReports(call, [
      {
        file: testFile,
        status: "failed",
        assertions: [
          { ancestorTitles: [], title: "t", fullName: "t", status: "failed", failureMessages: ["AssertionError: x"] },
        ],
      },
    ]);
    writeFileSync(
      String(call.env?.SUPERMAN_REPLAY_COMPLETION),
      JSON.stringify({
        schema: 1,
        modules: 1,
        tests: [{ file: 123 }],
        suiteErrors: 0,
        unhandledErrors: 0,
        hookFailures: 0,
        unfinishedHooks: 0,
        reason: "failed",
      }),
    );
    return reply;
  });
  expect(badCompEntry.ok).toBe(false);
  expect(badCompEntry.reason).toContain("corrupt completion");
});

test("runBehaviorReplay fails closed on hookFailures, unfinishedHooks, unhandledErrors, and suiteErrors", async () => {
  const testFile = "test/a.test.ts";
  for (const [opts, expected] of [
    [{ hookFailures: 1 }, "fixture/hook failure"],
    [{ unfinishedHooks: 1 }, "fixture/hook failure"],
    [{ unhandledErrors: 1 }, "unhandled error"],
    [{ suiteErrors: 1 }, "fixture/setup or import failure"],
  ] as const) {
    const r = await runCustomBehaviorVitest((call) =>
      writeVitestReports(
        call,
        [
          {
            file: testFile,
            status: "failed",
            assertions: [
              {
                ancestorTitles: [],
                title: "t",
                fullName: "t",
                status: "failed",
                failureMessages: ["AssertionError: x"],
              },
            ],
          },
        ],
        opts,
      ),
    );
    expect(r.ok).toBe(false);
    expect(r.reason).toContain(expected);
  }
});

test("runBehaviorReplay fails closed on corrupt JSON reports and skipped, pending, or todo tests", async () => {
  const testFile = "test/a.test.ts";
  const corruptReport = await runCustomBehaviorVitest((call) => {
    const out = call.args[call.args.indexOf("--outputFile") + 1];
    writeFileSync(out, "not-json");
    writeFileSync(
      String(call.env?.SUPERMAN_REPLAY_COMPLETION),
      JSON.stringify({
        schema: 1,
        modules: 1,
        tests: [],
        suiteErrors: 0,
        unhandledErrors: 0,
        hookFailures: 0,
        unfinishedHooks: 0,
        reason: "failed",
      }),
    );
    return { status: 1, stdout: `JSON report written to ${out}\n` };
  });
  expect(corruptReport.ok).toBe(false);
  expect(corruptReport.reason).toContain("invalid report");

  for (const status of ["skipped", "pending", "todo"]) {
    const r = await runCustomBehaviorVitest((call) =>
      writeVitestReports(call, [
        {
          file: testFile,
          status: "passed",
          assertions: [{ ancestorTitles: [], title: "t", fullName: "t", status, failureMessages: [] }],
        },
      ]),
    );
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("skipped/pending/todo");
  }
});

test("runBehaviorReplay rejects assertion fullName mismatches, invalid file statuses, completion disagreements, and counter mismatches", async () => {
  const testFile = "test/a.test.ts";
  const badId = await runCustomBehaviorVitest((call) =>
    writeVitestReports(call, [
      {
        file: testFile,
        status: "failed",
        assertions: [
          {
            ancestorTitles: [],
            title: "t",
            fullName: "wrong",
            status: "failed",
            failureMessages: ["AssertionError: x"],
          },
        ],
      },
    ]),
  );
  expect(badId.ok).toBe(false);
  expect(badId.reason).toContain("unknown report test identity");

  const badFileStatus = await runCustomBehaviorVitest((call) =>
    writeVitestReports(call, [
      {
        file: testFile,
        status: "passed",
        assertions: [
          { ancestorTitles: [], title: "t", fullName: "t", status: "failed", failureMessages: ["AssertionError: x"] },
        ],
      },
    ]),
  );
  expect(badFileStatus.ok).toBe(false);
  expect(badFileStatus.reason).toContain("inconsistent report file status");

  const disagreeComp = await runCustomBehaviorVitest((call) => {
    const reply = writeVitestReports(call, [
      {
        file: testFile,
        status: "failed",
        assertions: [
          { ancestorTitles: [], title: "t", fullName: "t", status: "failed", failureMessages: ["AssertionError: x"] },
        ],
      },
    ]);
    writeFileSync(
      String(call.env?.SUPERMAN_REPLAY_COMPLETION),
      JSON.stringify({
        schema: 1,
        modules: 1,
        tests: [],
        suiteErrors: 0,
        unhandledErrors: 0,
        hookFailures: 0,
        unfinishedHooks: 0,
        reason: "failed",
      }),
    );
    return reply;
  });
  expect(disagreeComp.ok).toBe(false);
  expect(disagreeComp.reason).toContain("disagree with completion");

  const badCounter = await runCustomBehaviorVitest((call) => {
    const reply = writeVitestReports(call, [
      {
        file: testFile,
        status: "failed",
        assertions: [
          { ancestorTitles: [], title: "t", fullName: "t", status: "failed", failureMessages: ["AssertionError: x"] },
        ],
      },
    ]);
    const out = call.args[call.args.indexOf("--outputFile") + 1];
    writeFileSync(
      out,
      JSON.stringify({
        numTotalTestSuites: 1,
        numPassedTestSuites: 0,
        numFailedTestSuites: 1,
        numPendingTestSuites: 0,
        numTotalTests: 99,
        numPassedTests: 0,
        numFailedTests: 1,
        numPendingTests: 0,
        numTodoTests: 0,
        success: false,
        testResults: [
          {
            name: join(call.cwd ?? "", testFile),
            status: "failed",
            message: "",
            assertionResults: [
              {
                ancestorTitles: [],
                title: "t",
                fullName: "t",
                status: "failed",
                failureMessages: ["AssertionError: x"],
              },
            ],
          },
        ],
      }),
    );
    return reply;
  });
  expect(badCounter.ok).toBe(false);
  expect(badCounter.reason).toContain("inconsistent report counters");
});

test("runBehaviorReplay fails closed when base and candidate test identities diverge", async () => {
  const testFile = "test/a.test.ts";
  const idDrift = await runCustomBehaviorVitest((call) => {
    const isBase = call.cwd?.endsWith("/base");
    return writeVitestReports(call, [
      {
        file: testFile,
        status: isBase ? "failed" : "passed",
        assertions: [
          {
            ancestorTitles: [],
            title: isBase ? "test A" : "test B",
            fullName: isBase ? "test A" : "test B",
            status: isBase ? "failed" : "passed",
            failureMessages: isBase ? ["AssertionError: x"] : [],
          },
        ],
      },
    ]);
  });
  expect(idDrift.ok).toBe(false);
  expect(idDrift.reason).toContain("test identities differ");
});

test("runBehaviorReplay fails closed on snapshot and overlay git failures", async () => {
  const testFile = "test/a.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const candSnapFail = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, regular]]),
    host: responderHost([
      [(c) => c.program === "git" && c.args.some((a) => a.endsWith("/candidate")), { status: 1, stderr: "clone err" }],
      ...gitSnapshotRows(),
    ]).host,
  });
  expect(candSnapFail.ok).toBe(false);
  expect(candSnapFail.reason).toContain("candidate snapshot");

  const overlayFail = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, regular]]),
    host: responderHost([
      [(c) => c.program === "git" && c.args.includes("restore"), { status: 1 }],
      ...gitSnapshotRows(),
    ]).host,
  });
  expect(overlayFail.ok).toBe(false);
  expect(overlayFail.reason).toContain("overlay");
});

test("runRefactorReplay without a configured test runner and runBehaviorReplay with a non-Vitest runner return unimplemented", async () => {
  const c3 = "3".repeat(40);
  const unimplInput: RefactorReplayInput = {
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: c3,
    config: makeConfig({ test: [] }),
    host: responderHost([]).host,
  };
  const unimpl: RefactorReplayResult = await runRefactorReplay(unimplInput);
  expect(unimpl.ok).toBe(false);
  expect(unimpl.kind).toBe("unimplemented");
  expect(unimpl.reason).toContain("refactor replay");

  const sampleInput: BehaviorReplayInput = {
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig({ test: ["mix", "test"] }),
    changedFiles: [],
    host: responderHost([]).host,
  };
  const sampleRes: BehaviorReplayResult = await runBehaviorReplay(sampleInput);
  expect(sampleRes.kind).toBe("unimplemented");
});

test("runRefactorReplay fails closed on git rev-list errors and empty commit ranges", async () => {
  const c3 = "3".repeat(40);
  const revErr = await runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: c3,
    config: makeConfig(),
    host: responderHost([
      [(c) => c.program === "git" && c.args.includes("rev-list"), { status: 128, stderr: "bad range" }],
    ]).host,
  });
  expect(revErr.ok).toBe(false);
  expect(revErr.reason).toContain("bad range");

  const emptyRange = await runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: BASE,
    config: makeConfig(),
    host: responderHost([[(c) => c.program === "git" && c.args.includes("rev-list"), { stdout: "\n" }]]).host,
  });
  expect(emptyRange.ok).toBe(false);
  expect(emptyRange.reason).toContain("no refactor commits");
});

test("runRefactorReplay passes an all-green three-commit history with --no-cache, --testTimeout override, and sanitized env", async () => {
  const c1 = "1".repeat(40);
  const c2 = "2".repeat(40);
  const c3 = "3".repeat(40);
  const greenHost = responderHost([
    [(c) => c.program === "git" && c.args.includes("rev-list"), { stdout: `${c1}\n${c2}\n${c3}\n` }],
    ...gitSnapshotRows(),
    [(c) => c.program === "pnpm" && c.args.includes("vitest"), { status: 0 }],
  ]);
  const green = await runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: c3,
    config: makeConfig(),
    host: greenHost.host,
    env: { PATH: "/usr/bin", TSRS_FAST: "1" },
  });
  expect(green.ok, green.reason).toBe(true);
  expect(green.refactorReplay).toEqual({
    baseSha: BASE,
    candidateSha: c3,
    commits: [
      { sha: c1, status: "pass" },
      { sha: c2, status: "pass" },
      { sha: c3, status: "pass" },
    ],
  });
  const vitestRuns = greenHost.calls.filter((c) => c.program === "pnpm" && c.args.includes("vitest"));
  expect(vitestRuns).toHaveLength(3);
  expect(new Set(vitestRuns.map((run) => run.env?.HOME)).size).toBe(3);
  expect(new Set(vitestRuns.map((run) => run.env?.TMPDIR)).size).toBe(3);
  for (const [index, run] of vitestRuns.entries()) {
    expect(run.args).toEqual(["exec", "vitest", "run", "--no-cache", "--testTimeout=180000"]);
    expect(run.env?.CI).toBe("true");
    expect(run.env?.NO_COLOR).toBe("1");
    expect(run.env?.TSRS_FAST).toBeUndefined();
    expect(run.env?.TMPDIR).toBe(dirname(run.env?.HOME ?? ""));
    expect(basename(run.env?.HOME ?? "")).toBe("home");
    expect(basename(run.env?.TMPDIR ?? "")).toBe(String(index));
    expect(basename(dirname(run.env?.TMPDIR ?? ""))).toBe("runs");
    expect(run.env?.TEMP).toBe(run.env?.TMPDIR);
    expect(run.env?.TMP).toBe(run.env?.TMPDIR);
  }
  const receipt = createReceipt(
    Object.assign(
      {
        kind: "gate.ci" as const,
        baseSha: BASE,
        headSha: c3,
        testedMergeSha: c3,
        evaluatedSha: c3,
        results: [{ gate: "G9", status: "pass" as const }],
        startedAt: "2026-12-06T00:00:00.000Z",
        durationMs: 5,
      },
      { refactorReplay: green.refactorReplay },
    ),
  );
  expect(receipt.verdict).toBe("pass");
});

test("runRefactorReplay runs custom non-Vitest runners without appending --no-cache", async () => {
  const c1 = "1".repeat(40);
  const customHost = responderHost([
    [(c) => c.program === "git" && c.args.includes("rev-list"), { stdout: `${c1}\n` }],
    ...gitSnapshotRows(),
    [(c) => c.program === "cargo" && c.args[0] === "test", { status: 0 }],
  ]);
  const customOk = await runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: c1,
    config: makeConfig({ test: ["cargo", "test"] }),
    host: customHost.host,
  });
  expect(customOk.ok).toBe(true);
  expect(customHost.calls.find((c) => c.program === "cargo")?.args).toEqual(["test"]);
});

test("runRefactorReplay does not duplicate configured timeout flags", async () => {
  for (const timeoutFlag of ["--testTimeout=30000", "--test-timeout=30000"]) {
    const c1 = "1".repeat(40);
    const host = responderHost([
      [(c) => c.program === "git" && c.args.includes("rev-list"), { stdout: `${c1}\n` }],
      ...gitSnapshotRows(),
      [(c) => c.program === "pnpm" && c.args.includes("vitest"), { status: 0 }],
    ]);
    const result = await runRefactorReplay({
      cwd: "/repo",
      baseSha: BASE,
      candidateSha: c1,
      config: makeConfig({ test: ["pnpm", "exec", "vitest", "run", timeoutFlag] }),
      host: host.host,
    });
    expect(result.ok, result.reason).toBe(true);
    const vitestRun = host.calls.find((c) => c.program === "pnpm" && c.args.includes("vitest"));
    expect(vitestRun?.args).toEqual(["exec", "vitest", "run", timeoutFlag, "--no-cache"]);
  }
});

test("runRefactorReplay appends --testTimeout=180000 for vitest without existing timeout flag", async () => {
  const c1 = "1".repeat(40);
  const host = responderHost([
    [(c) => c.program === "git" && c.args.includes("rev-list"), { stdout: `${c1}\n` }],
    ...gitSnapshotRows(),
    [(c) => c.program === "pnpm" && c.args.includes("vitest"), { status: 0 }],
  ]);
  const result = await runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: c1,
    config: makeConfig({ test: ["pnpm", "exec", "vitest", "run", "--no-cache"] }),
    host: host.host,
  });
  expect(result.ok, result.reason).toBe(true);
  const vitestRun = host.calls.find((c) => c.program === "pnpm" && c.args.includes("vitest"));
  expect(vitestRun?.args).toEqual(["exec", "vitest", "run", "--no-cache", "--testTimeout=180000"]);
});

test("runRefactorReplay adds no --testTimeout for non-vitest runners", async () => {
  const c1 = "1".repeat(40);
  const host = responderHost([
    [(c) => c.program === "git" && c.args.includes("rev-list"), { stdout: `${c1}\n` }],
    ...gitSnapshotRows(),
    [(c) => c.program === "cargo" && c.args[0] === "test", { status: 0 }],
  ]);
  const result = await runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: c1,
    config: makeConfig({ test: ["cargo", "test"] }),
    host: host.host,
  });
  expect(result.ok, result.reason).toBe(true);
  const cargoRun = host.calls.find((c) => c.program === "cargo");
  expect(cargoRun?.args).toEqual(["test"]);
  expect(cargoRun?.args.some((arg) => arg.startsWith("--testTimeout") || arg.startsWith("--test-timeout"))).toBe(false);
});

test("runRefactorReplay stops on the first red intermediate commit and records its SHA", async () => {
  const c1 = "1".repeat(40);
  const c2 = "2".repeat(40);
  const c3 = "3".repeat(40);
  const redHost = responderHost([
    [(c) => c.program === "git" && c.args.includes("rev-list"), { stdout: `${c1}\n${c2}\n${c3}\n` }],
    ...gitSnapshotRows(),
    [
      (c) => c.program === "pnpm" && c.args.includes("vitest"),
      (c) => (c.cwd?.endsWith("/commit-1") ? { status: 1, stderr: "fail" } : { status: 0 }),
    ],
  ]);
  const red = await runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: c3,
    config: makeConfig({ test: ["pnpm", "exec", "vitest", "run", "--no-cache"] }),
    host: redHost.host,
  });
  expect(red.ok).toBe(false);
  expect(red.reason).toContain(c2);
  expect(red.refactorReplay).toEqual({
    baseSha: BASE,
    candidateSha: c3,
    commits: [
      { sha: c1, status: "pass" },
      { sha: c2, status: "fail", reason: "exit 1" },
    ],
  });
  expect(redHost.calls.filter((c) => c.program === "pnpm" && c.args.includes("vitest"))).toHaveLength(2);
});

test("runRefactorReplay fails closed with commit SHA and error details on ENOENT or snapshot clone failure", async () => {
  const c1 = "1".repeat(40);
  const enoentRef = await runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: c1,
    config: makeConfig(),
    host: responderHost([
      [(c) => c.program === "git" && c.args.includes("rev-list"), { stdout: `${c1}\n` }],
      ...gitSnapshotRows(),
      [(c) => c.program === "pnpm", { throwNotFound: true }],
    ]).host,
  });
  expect(enoentRef.ok).toBe(false);
  expect(enoentRef.reason).toContain(c1);
  expect(enoentRef.refactorReplay?.commits[0]).toMatchObject({ sha: c1, status: "fail" });
  expect(enoentRef.refactorReplay?.commits[0].reason).toContain("ENOENT");

  const snapFailRef = await runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: c1,
    config: makeConfig(),
    host: responderHost([
      [(c) => c.program === "git" && c.args.includes("rev-list"), { stdout: `${c1}\n` }],
      [(c) => c.program === "git" && c.args.includes("clone"), { status: 1, stderr: "clone boom" }],
    ]).host,
  });
  expect(snapFailRef.ok).toBe(false);
  expect(snapFailRef.reason).toContain(c1);
  expect(snapFailRef.refactorReplay?.commits).toEqual([
    { sha: c1, status: "fail", reason: "G9: failed to materialize commit-0 snapshot: clone boom" },
  ]);
});

function delayedHost(
  onMatch: (call: Call) => boolean,
  delayMs: number,
  reply: Reply | ((call: Call) => Reply),
  extraRows: Row[] = [],
): ExecHost {
  const { host: baseHost } = responderHost([
    [(c) => c.program === "git" && c.args.includes("rev-list"), { stdout: `${"1".repeat(40)}\n` }],
    ...gitSnapshotRows(),
    ...extraRows,
  ]);
  return {
    cwd: baseHost.cwd,
    kill() {},
    Command: class {
      private readonly call: Call;
      constructor(
        private readonly program: string,
        private readonly options: { args: string[]; cwd?: string; env?: Record<string, string> },
      ) {
        this.call = { program, args: options.args, cwd: options.cwd, env: options.env };
      }
      spawn() {
        if (!onMatch(this.call)) {
          return new baseHost.Command(this.program, {
            ...this.options,
            stdin: "null",
            stdout: "piped",
            stderr: "piped",
            detached: false,
          }).spawn();
        }
        const resolved = typeof reply === "function" ? reply(this.call) : reply;
        let finish!: (res: { code: number; signal: string | null }) => void;
        const status = new Promise<{ code: number; signal: string | null }>((resolveStatus) => {
          finish = resolveStatus;
        });
        const timer = setTimeout(() => finish({ code: resolved.status ?? 0, signal: null }), delayMs);
        const makeStream = (text: string) =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              if (text) controller.enqueue(new TextEncoder().encode(text));
              controller.close();
            },
          });
        return {
          pid: 1,
          stdout: makeStream(resolved.stdout ?? ""),
          stderr: makeStream(resolved.stderr ?? ""),
          status,
          kill(signal: string) {
            clearTimeout(timer);
            finish({ code: 0, signal });
          },
        };
      }
    } as unknown as ExecHost["Command"],
  };
}

function signalHost(onProgram: string, signal: string): ExecHost {
  const { host: baseHost } = responderHost([
    [(c) => c.program === "git" && c.args.includes("rev-list"), { stdout: `${"1".repeat(40)}\n` }],
    ...gitSnapshotRows(),
  ]);
  return {
    cwd: baseHost.cwd,
    kill() {},
    Command: class {
      constructor(
        private readonly program: string,
        private readonly options: { args: string[]; cwd?: string; env?: Record<string, string> },
      ) {}
      spawn() {
        if (this.program !== onProgram) {
          return new baseHost.Command(this.program, {
            ...this.options,
            stdin: "null",
            stdout: "piped",
            stderr: "piped",
            detached: false,
          }).spawn();
        }
        const empty = () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          });
        return {
          pid: 1,
          stdout: empty(),
          stderr: empty(),
          status: Promise.resolve({ code: 0, signal }),
          kill() {},
        };
      }
    } as unknown as ExecHost["Command"],
  };
}

test("runBehaviorReplay treats incomplete Vitest runner prefixes as unimplemented", async () => {
  const testFile = "test/a.test.ts";
  for (const runner of [["pnpm", "exec"], ["node"]]) {
    const r = await runBehaviorReplay({
      cwd: "/repo",
      baseSha: BASE,
      candidateSha: CANDIDATE,
      config: makeConfig({ test: runner }),
      changedFiles: [testFile],
      host: responderHost([]).host,
    });
    expect(r.kind).toBe("unimplemented");
  }
});

test("runBehaviorReplay and runRefactorReplay fail closed on signal termination", async () => {
  const testFile = "test/a.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const sigBehavior = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, regular]]),
    host: signalHost("pnpm", "SIGKILL"),
  });
  expect(sigBehavior.ok).toBe(false);
  expect(sigBehavior.reason).toContain("signal SIGKILL");

  const sigRefactor = await runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    host: signalHost("pnpm", "SIGKILL"),
  });
  expect(sigRefactor.ok).toBe(false);
  expect(sigRefactor.reason).toContain("signal SIGKILL");
});

test("runBehaviorReplay rejects malformed ls-tree metadata when candidateTree is omitted, a plain-OID lookup that lists only another file, and an unsafe testSupport path", async () => {
  const testFile = "test/a.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const badMeta = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    host: responderHost([
      [(c) => c.program === "git" && c.args.includes("ls-tree"), { stdout: `badmeta\t${testFile}\0` }],
    ]).host,
  });
  expect(badMeta.ok).toBe(false);
  expect(badMeta.reason).toContain("cannot read candidate tree");

  const plainMissing = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, "1".repeat(40)]]),
    host: responderHost([
      [(c) => c.program === "git" && c.args.includes("ls-tree"), { stdout: `${regular}\ttest/other.test.ts\0` }],
    ]).host,
  });
  expect(plainMissing.ok).toBe(false);
  expect(plainMissing.reason).toContain("regular files");

  const unsafeSupport = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile, "test/../escape.ts"],
    baseTree: new Map(),
    candidateTree: new Map([
      [testFile, regular],
      ["test/../escape.ts", regular],
    ]),
    host: responderHost([]).host,
  });
  expect(unsafeSupport.ok).toBe(false);
  expect(unsafeSupport.reason).toContain("regular files");
});

test("runBehaviorReplay and runRefactorReplay surface base snapshot clone ENOENT and rev-list ENOENT or empty stderr", async () => {
  const testFile = "test/a.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const baseCloneEnoent = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, regular]]),
    host: responderHost([[(c) => c.program === "git" && c.args.includes("clone"), { throwNotFound: true }]]).host,
  });
  expect(baseCloneEnoent.ok).toBe(false);
  expect(baseCloneEnoent.reason).toContain("ENOENT");

  const revEmptyStderr = await runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    host: responderHost([[(c) => c.program === "git" && c.args.includes("rev-list"), { status: 1 }]]).host,
  });
  expect(revEmptyStderr.ok).toBe(false);
  expect(revEmptyStderr.reason).toContain("git rev-list failed");

  const revEnoent = await runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    host: responderHost([[(c) => c.program === "git", { throwNotFound: true }]]).host,
  });
  expect(revEnoent.ok).toBe(false);
  expect(revEnoent.reason).toContain("ENOENT");
});

test("runBehaviorReplay rejects array JSON, negative counters, non-boolean success, null completion items, a non-string file name, a file that failed to load, null failureMessages, and duplicate test identities", async () => {
  const testFile = "test/a.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const runReportCase = async (reportJson: string, completionJson: string, status = 1) => {
    const { host } = responderHost([
      ...gitSnapshotRows(),
      [
        (c) => c.program === "pnpm" && c.args.includes("vitest"),
        (c) => {
          const out = c.args[c.args.indexOf("--outputFile") + 1];
          writeFileSync(out, reportJson.replaceAll("$CWD", c.cwd ?? ""));
          writeFileSync(String(c.env?.SUPERMAN_REPLAY_COMPLETION), completionJson.replaceAll("$CWD", c.cwd ?? ""));
          return { status, stdout: `JSON report written to ${out}\n` };
        },
      ],
    ]);
    return runBehaviorReplay({
      cwd: "/repo",
      baseSha: BASE,
      candidateSha: CANDIDATE,
      config: makeConfig(),
      changedFiles: [testFile],
      baseTree: new Map(),
      candidateTree: new Map([[testFile, regular]]),
      host,
    });
  };

  const validComp = JSON.stringify({
    schema: 1,
    modules: 1,
    tests: [{ file: `$CWD/${testFile}`, fullName: "t", status: "failed" }],
    suiteErrors: 0,
    unhandledErrors: 0,
    hookFailures: 0,
    unfinishedHooks: 0,
    reason: "failed",
  });
  const baseObj = {
    numTotalTestSuites: 1,
    numPassedTestSuites: 0,
    numFailedTestSuites: 1,
    numPendingTestSuites: 0,
    numTotalTests: 1,
    numPassedTests: 0,
    numFailedTests: 1,
    numPendingTests: 0,
    numTodoTests: 0,
    success: false,
  };

  expect((await runReportCase("[]", validComp)).reason).toContain("invalid report");
  expect(
    (await runReportCase(JSON.stringify({ ...baseObj, numTotalTests: -1, testResults: [] }), validComp)).reason,
  ).toContain("invalid report");
  expect(
    (await runReportCase(JSON.stringify({ ...baseObj, success: "no", testResults: [] }), validComp)).reason,
  ).toContain("invalid report");
  expect((await runReportCase("{}", JSON.stringify({ tests: [null] }))).reason).toContain("corrupt completion");

  expect(
    (
      await runReportCase(
        JSON.stringify({
          ...baseObj,
          testResults: [{ name: 42, status: "failed", message: "", assertionResults: [] }],
        }),
        validComp,
      )
    ).reason,
  ).toContain("invalid report file entry");
  expect(
    (
      await runReportCase(
        JSON.stringify({
          ...baseObj,
          testResults: [{ name: `$CWD/${testFile}`, status: "failed", message: "SyntaxError", assertionResults: [] }],
        }),
        validComp,
      )
    ).reason,
  ).toContain("setup/import failure");
  expect(
    (
      await runReportCase(
        JSON.stringify({
          ...baseObj,
          testResults: [
            {
              name: `$CWD/${testFile}`,
              status: "failed",
              message: "",
              assertionResults: [
                { ancestorTitles: [], title: "t", fullName: "t", status: "failed", failureMessages: null },
              ],
            },
          ],
        }),
        validComp,
      )
    ).reason,
  ).toContain("not a completed behavior assertion");

  const dupComp = JSON.stringify({
    schema: 1,
    modules: 1,
    tests: [
      { file: `$CWD/${testFile}`, fullName: "dup", status: "failed" },
      { file: `$CWD/${testFile}`, fullName: "dup", status: "failed" },
    ],
    suiteErrors: 0,
    unhandledErrors: 0,
    hookFailures: 0,
    unfinishedHooks: 0,
    reason: "failed",
  });
  const dupRes = await runReportCase(
    JSON.stringify({
      ...baseObj,
      numTotalTests: 2,
      numFailedTests: 2,
      testResults: [
        {
          name: `$CWD/${testFile}`,
          status: "failed",
          message: "",
          assertionResults: [
            {
              ancestorTitles: [],
              title: "dup",
              fullName: "dup",
              status: "failed",
              failureMessages: ["AssertionError: 1"],
            },
            {
              ancestorTitles: [],
              title: "dup",
              fullName: "dup",
              status: "failed",
              failureMessages: ["AssertionError: 2"],
            },
          ],
        },
      ],
    }),
    dupComp,
  );
  expect(dupRes.ok).toBe(false);
  expect(dupRes.reason).toContain("inconsistent report counters");
});

test("runBehaviorReplay blocks when runtime reports a missing symbol but tsrs only confirms a different missing module", async () => {
  const testFile = "test/a.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const unconfirmedSym = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: ["src/a.ts", testFile],
    baseTree: new Map(),
    candidateTree: new Map([
      ["src/a.ts", regular],
      [testFile, regular],
    ]),
    host: responderHost([
      ...gitSnapshotRows(),
      [
        (c) => c.program === "pnpm" && c.args.includes("vitest"),
        (c) =>
          writeVitestReports(c, [
            {
              file: testFile,
              status: "failed",
              assertions: [
                {
                  ancestorTitles: [],
                  title: "t",
                  fullName: "t",
                  status: "failed",
                  failureMessages: ["TypeError: (0 , __vite_ssr_import_0__.missingFn) is not a function"],
                },
              ],
            },
          ]),
      ],
      [
        (c) => c.program === "pnpm" && c.args.includes("tsrs"),
        (c) =>
          c.cwd?.endsWith("/base")
            ? {
                status: 2,
                stdout: `${testFile}(1,1): error TS2307: Cannot find module '../src/a.ts' or its corresponding type declarations.\n`,
              }
            : { status: 0, stdout: "" },
      ],
    ]).host,
  });
  expect(unconfirmedSym.ok).toBe(false);
  expect(unconfirmedSym.reason).toContain("compiler-confirmed");
});

test("runBehaviorReplay enforces strict Vitest runner prefix detection and unsafe path rejection", async () => {
  const testFile = "test/a.test.ts";
  const oid = "1".repeat(40);
  const regular = `100644 blob ${oid}`;

  for (const runner of [
    ["yarn", "exec", "vitest"],
    ["pnpm", "run", "vitest"],
    ["python", "vitest"],
  ]) {
    const r = await runBehaviorReplay({
      cwd: "/repo",
      baseSha: BASE,
      candidateSha: CANDIDATE,
      config: makeConfig({ test: runner }),
      changedFiles: [testFile],
      host: responderHost([]).host,
    });
    expect(r.kind).toBe("unimplemented");
  }

  for (const badPath of ["test\\a.ts", "test/a/", "test//a.ts", "test/./a.ts"]) {
    const r = await runBehaviorReplay({
      cwd: "/repo",
      baseSha: BASE,
      candidateSha: CANDIDATE,
      config: makeConfig(),
      changedFiles: [testFile],
      baseTree: new Map([[badPath, regular]]),
      candidateTree: new Map([
        [testFile, regular],
        [badPath, regular],
      ]),
      policyInputs: [badPath],
      host: responderHost([]).host,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("policy input");
  }
});

test("runBehaviorReplay enforces anchored TREE_RECORD and TREE_META formats and plain-OID lookup fallback", async () => {
  const testFile = "test/a.test.ts";
  const oid = "1".repeat(40);
  const regular = `100644 blob ${oid}`;

  for (const badTree of [
    `x${regular}\t${testFile}\0`,
    `${regular}x\t${testFile}\0`,
    `${regular}\t${testFile}\ninjected\0`,
    `\t${testFile}\0`,
  ]) {
    const r = await runBehaviorReplay({
      cwd: "/repo",
      baseSha: BASE,
      candidateSha: CANDIDATE,
      config: makeConfig(),
      changedFiles: [testFile],
      host: responderHost([[(c) => c.program === "git" && c.args.includes("ls-tree"), { stdout: badTree }]]).host,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("G9: cannot read base tree");
  }

  for (const badMeta of [`x${regular}`, `${regular}x`]) {
    const r = await runBehaviorReplay({
      cwd: "/repo",
      baseSha: BASE,
      candidateSha: CANDIDATE,
      config: makeConfig(),
      changedFiles: [testFile],
      baseTree: new Map(),
      candidateTree: new Map([[testFile, badMeta]]),
      host: responderHost([
        [(c) => c.program === "git" && c.args.includes("ls-tree"), { stdout: `120000 blob ${oid}\t${testFile}\0` }],
      ]).host,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("regular files");
  }
});

test("runBehaviorReplay runs Git without user or system config, gives Vitest a temporary HOME, passes when the snapshot folder that node_modules is linked into is absent, and inherits PATH when env is omitted", async () => {
  const testFile = "test/a.test.ts";
  const oid = "1".repeat(40);
  const regular = `100644 blob ${oid}`;
  const fakeCwdWithModules = initRepo("superman-g9-mod-");
  directories.push(fakeCwdWithModules);
  mkdirSync(join(fakeCwdWithModules, "node_modules"), { recursive: true });
  let behaviorHome = "";
  const envCheck = responderHost([
    ...gitSnapshotRows(),
    [
      (c) => c.program === "git" && c.args.includes("ls-tree"),
      { stdout: `\x00100644 blob ${"9".repeat(40)}\tother.ts\0${regular}\t${testFile}\0` },
    ],
    [
      (c) => c.program === "pnpm" && c.args.includes("vitest"),
      (c) => {
        behaviorHome = c.env?.HOME ?? "";
        expect(existsSync(behaviorHome)).toBe(true);
        const isBase = c.cwd?.endsWith("/base");
        return writeVitestReports(
          c,
          [
            {
              file: testFile,
              status: isBase ? "failed" : "passed",
              assertions: isBase
                ? [
                    {
                      ancestorTitles: ["s"],
                      title: "z",
                      fullName: "s z",
                      status: "failed",
                      failureMessages: ["AssertionError: x"],
                    },
                    { ancestorTitles: ["s"], title: "a", fullName: "s a", status: "passed", failureMessages: [] },
                  ]
                : [
                    { ancestorTitles: ["s"], title: "a", fullName: "s a", status: "passed", failureMessages: [] },
                    { ancestorTitles: ["s"], title: "z", fullName: "s z", status: "passed", failureMessages: [] },
                  ],
            },
          ],
          { stderr: "   \n" },
        );
      },
    ],
  ]);
  const plainPass = await runBehaviorReplay({
    cwd: fakeCwdWithModules,
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map([[testFile, oid]]),
    candidateTree: new Map([[testFile, oid]]),
    host: envCheck.host,
    env: { PATH: "/custom/bin", CUSTOM_GIT: "yes" },
  });
  expect(plainPass.ok, plainPass.reason).toBe(true);
  expect(existsSync(dirname(behaviorHome))).toBe(false);
  const gitCall = envCheck.calls.find((c) => c.program === "git");
  expect(gitCall?.env?.GIT_CONFIG_GLOBAL).toBe("/dev/null");
  expect(gitCall?.env?.GIT_CONFIG_NOSYSTEM).toBe("1");
  expect(gitCall?.env?.CUSTOM_GIT).toBe("yes");

  const defaultEnvHost = responderHost([[(c) => c.program === "git", { status: 1 }]]);
  await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    host: defaultEnvHost.host,
  });
  expect(defaultEnvHost.calls[0]?.env?.PATH).toBe(process.env.PATH);
});

test("runBehaviorReplay sorts reversed completion test lists before comparing against report identities", async () => {
  const testFile = "test/a.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const reverseComp = responderHost([
    ...gitSnapshotRows(),
    [
      (c) => c.program === "pnpm" && c.args.includes("vitest"),
      (c) => {
        const isBase = c.cwd?.endsWith("/base");
        const reply = writeVitestReports(c, [
          {
            file: testFile,
            status: isBase ? "failed" : "passed",
            assertions: [
              {
                ancestorTitles: [],
                title: "z",
                fullName: "z",
                status: isBase ? "failed" : "passed",
                failureMessages: isBase ? ["AssertionError: x"] : [],
              },
              { ancestorTitles: [], title: "a", fullName: "a", status: "passed", failureMessages: [] },
            ],
          },
        ]);
        const abs = join(c.cwd ?? "", testFile);
        writeFileSync(
          String(c.env?.SUPERMAN_REPLAY_COMPLETION),
          JSON.stringify({
            schema: 1,
            modules: 1,
            tests: [
              { file: abs, fullName: "a", status: "passed" },
              { file: abs, fullName: "z", status: isBase ? "failed" : "passed" },
            ],
            suiteErrors: 0,
            unhandledErrors: 0,
            hookFailures: 0,
            unfinishedHooks: 0,
            reason: isBase ? "failed" : "passed",
          }),
        );
        return reply;
      },
    ],
  ]);
  expect(
    (
      await runBehaviorReplay({
        cwd: "/repo",
        baseSha: BASE,
        candidateSha: CANDIDATE,
        config: makeConfig(),
        changedFiles: [testFile],
        baseTree: new Map(),
        candidateTree: new Map([[testFile, regular]]),
        host: reverseComp.host,
      })
    ).ok,
  ).toBe(true);
});

test("runBehaviorReplay and runRefactorReplay format empty vs padded clone stderr, set refactor HOME, trim rev-list, and clean up temp dirs", async () => {
  const testFile = "test/a.test.ts";
  const oid = "1".repeat(40);
  const regular = `100644 blob ${oid}`;
  const emptyCloneErr = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, regular]]),
    host: responderHost([[(c) => c.program === "git" && c.args.includes("clone"), { status: 1, stderr: "" }]]).host,
  });
  expect(emptyCloneErr.reason).toBe("G9: failed to materialize base snapshot: git failed");

  const trimCloneErr = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, regular]]),
    host: responderHost([[(c) => c.program === "git" && c.args.includes("clone"), { status: 1, stderr: "  err  \n" }]])
      .host,
  });
  expect(trimCloneErr.reason).toBe("G9: failed to materialize base snapshot: err");

  const trimRevErr = await runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    host: responderHost([
      [(c) => c.program === "git" && c.args.includes("rev-list"), { status: 1, stderr: "  bad  \n" }],
    ]).host,
  });
  expect(trimRevErr.reason).toBe("G9: cannot enumerate refactor commits: bad");

  let refactorHome = "";
  const refClean = await runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: oid,
    config: makeConfig(),
    host: responderHost([
      [(c) => c.program === "git" && c.args.includes("rev-list"), { stdout: `  ${oid}  \n` }],
      ...gitSnapshotRows(),
      [
        (c) => c.program === "pnpm" && c.args.includes("vitest"),
        (c) => {
          refactorHome = c.env?.HOME ?? "";
          expect(existsSync(refactorHome)).toBe(true);
          return { status: 0 };
        },
      ],
    ]).host,
  });
  expect(refClean.ok).toBe(true);
  expect(refClean.refactorReplay?.commits[0].sha).toBe(oid);
  expect(existsSync(dirname(refactorHome))).toBe(false);
});

test("runBehaviorReplay rejects candidate-missing, modified-unlisted, and plain-OID symlinked policyInputs and fails on plain-OID lookup errors", async () => {
  const testFile = "test/a.test.ts";
  const oid = "1".repeat(40);
  const regular = `100644 blob ${oid}`;

  const polMissCand = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map([["tsconfig.json", regular]]),
    candidateTree: new Map([[testFile, regular]]),
    policyInputs: ["tsconfig.json"],
    host: responderHost([]).host,
  });
  expect(polMissCand.ok).toBe(false);
  expect(polMissCand.reason).toContain("policy input");

  const polTreeDrift = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map([["tsconfig.json", regular]]),
    candidateTree: new Map([
      [testFile, regular],
      ["tsconfig.json", `100644 blob ${"9".repeat(40)}`],
    ]),
    policyInputs: ["tsconfig.json"],
    host: responderHost([]).host,
  });
  expect(polTreeDrift.ok).toBe(false);
  expect(polTreeDrift.reason).toContain("policy input");

  const polCandSym = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map([["tsconfig.json", oid]]),
    candidateTree: new Map([
      [testFile, regular],
      ["tsconfig.json", oid],
    ]),
    policyInputs: ["tsconfig.json"],
    host: responderHost([
      [
        (c) => c.program === "git" && c.args.includes("ls-tree") && c.args.includes(BASE),
        { stdout: `100644 blob ${oid}\ttsconfig.json\0` },
      ],
      [
        (c) => c.program === "git" && c.args.includes("ls-tree") && c.args.includes(CANDIDATE),
        { stdout: `120000 blob ${oid}\ttsconfig.json\0` },
      ],
    ]).host,
  });
  expect(polCandSym.ok).toBe(false);
  expect(polCandSym.reason).toContain("policy input");

  const plainStatusErr = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, oid]]),
    host: responderHost([
      [(c) => c.program === "git" && c.args.includes("ls-tree"), { status: 1, stdout: `${regular}\t${testFile}\0` }],
    ]).host,
  });
  expect(plainStatusErr.ok).toBe(false);
  expect(plainStatusErr.reason).toContain("regular files");

  const plainEnoent = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, oid]]),
    host: responderHost([[(c) => c.program === "git" && c.args.includes("ls-tree"), { throwNotFound: true }]]).host,
  });
  expect(plainEnoent.ok).toBe(false);
});

test("runBehaviorReplay and runRefactorReplay honor explicit timeoutMs including typecheck capping", async () => {
  const testFile = "test/a.test.ts";
  const oid = "1".repeat(40);
  const regular = `100644 blob ${oid}`;

  const timeoutBeh = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, regular]]),
    timeoutMs: 25,
    host: delayedHost((c) => c.program === "pnpm" && c.args.includes("vitest"), 120, { status: 0 }),
  });
  expect(timeoutBeh.ok).toBe(false);
  expect(timeoutBeh.reason).toContain("ETIMEDOUT");

  const timeoutRef = await runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: oid,
    config: makeConfig(),
    timeoutMs: 25,
    host: delayedHost((c) => c.program === "pnpm" && c.args.includes("vitest"), 120, { status: 0 }),
  });
  expect(timeoutRef.ok).toBe(false);
  expect(timeoutRef.reason).toContain("ETIMEDOUT");

  const timeoutTs = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: ["src/h.ts", testFile],
    baseTree: new Map([["src/h.ts", regular]]),
    candidateTree: new Map([
      ["src/h.ts", regular],
      [testFile, regular],
    ]),
    timeoutMs: 25,
    host: delayedHost(
      (c) => c.program === "pnpm" && c.args.includes("tsrs"),
      120,
      (c) =>
        c.cwd?.endsWith("/base")
          ? {
              status: 2,
              stdout: `${testFile}(1,1): error TS2305: Module '"../src/h.ts"' has no exported member 'fn'.\n`,
            }
          : { status: 0, stdout: "" },
      [
        [
          (c) => c.program === "pnpm" && c.args.includes("vitest"),
          (c) =>
            writeVitestReports(c, [
              {
                file: testFile,
                status: c.cwd?.endsWith("/base") ? "failed" : "passed",
                assertions: [
                  {
                    ancestorTitles: [],
                    title: "t",
                    fullName: "t",
                    status: c.cwd?.endsWith("/base") ? "failed" : "passed",
                    failureMessages: c.cwd?.endsWith("/base")
                      ? ["TypeError: (0 , __vite_ssr_import_0__.fn) is not a function"]
                      : [],
                  },
                ],
              },
            ]),
        ],
      ],
    ),
  });
  expect(timeoutTs.ok).toBe(false);
  expect(timeoutTs.reason).toContain("compiler evidence unavailable");
});

const createRawBehaviorReportHarness = () => {
  const testFile = "test/a.test.ts";
  const testFileB = "test/b.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;

  const runRaw = async (
    reportObj: unknown,
    compObj: unknown,
    options: { status?: number; stderr?: string; files?: string[] } = {},
  ) => {
    const files = options.files ?? [testFile];
    const { host } = responderHost([
      ...gitSnapshotRows(),
      [
        (c) => c.program === "pnpm" && c.args.includes("vitest"),
        (c) => {
          const out = c.args[c.args.indexOf("--outputFile") + 1];
          const repText = typeof reportObj === "string" ? reportObj : JSON.stringify(reportObj);
          const compText = typeof compObj === "string" ? compObj : JSON.stringify(compObj);
          writeFileSync(out, repText.replaceAll("$CWD", c.cwd ?? ""));
          writeFileSync(String(c.env?.SUPERMAN_REPLAY_COMPLETION), compText.replaceAll("$CWD", c.cwd ?? ""));
          return {
            status: options.status ?? 1,
            stdout: `JSON report written to ${out}\n`,
            stderr: options.stderr ?? "",
          };
        },
      ],
    ]);
    return runBehaviorReplay({
      cwd: "/repo",
      baseSha: BASE,
      candidateSha: CANDIDATE,
      config: makeConfig(),
      changedFiles: files,
      baseTree: new Map(),
      candidateTree: new Map(files.map((f) => [f, regular])),
      host,
      env: {},
    });
  };

  const okComp = {
    schema: 1,
    modules: 1,
    tests: [{ file: `$CWD/${testFile}`, fullName: "t", status: "failed" }],
    suiteErrors: 0,
    unhandledErrors: 0,
    hookFailures: 0,
    unfinishedHooks: 0,
    reason: "failed",
  };
  const okReport = {
    numTotalTestSuites: 1,
    numPassedTestSuites: 0,
    numFailedTestSuites: 1,
    numPendingTestSuites: 0,
    numTotalTests: 1,
    numPassedTests: 0,
    numFailedTests: 1,
    numPendingTests: 0,
    numTodoTests: 0,
    success: false,
    testResults: [
      {
        name: `$CWD/${testFile}`,
        status: "failed",
        message: "",
        assertionResults: [
          { ancestorTitles: [], title: "t", fullName: "t", status: "failed", failureMessages: ["AssertionError: x"] },
        ],
      },
    ],
  };

  return { testFile, testFileB, regular, runRaw, okComp, okReport };
};

test("runBehaviorReplay trims stderr in failure reasons and validates JSON primitives, report fields, completion entries, and assertion edges", async () => {
  const { runRaw, okComp, okReport } = createRawBehaviorReportHarness();

  expect((await runRaw(okReport, okComp, { stderr: "  boom  \n" })).reason).toBe(
    "G9: base stderr/unhandled error: boom",
  );

  for (const raw of ["null", "42", '"str"', "true"]) {
    expect((await runRaw(raw, okComp)).reason).toContain("invalid report");
  }
  for (const bad of [
    { ...okReport, numTotalTests: "1" },
    { ...okReport, numTotalTests: 1.5 },
    { ...okReport, numTotalTests: -1 },
    { ...okReport, success: "no" },
    { ...okReport, testResults: "x" },
    { ...okReport, testResults: [] },
  ]) {
    expect((await runRaw(bad, okComp)).reason).toContain("invalid report");
  }
  for (const badTests of [
    [[]],
    [{ file: 123, fullName: "t", status: "failed" }],
    [{ file: "a", fullName: 1, status: "failed" }],
    [{ file: "a", fullName: "t", status: 1 }],
  ]) {
    expect((await runRaw(okReport, { ...okComp, tests: badTests })).reason).toContain("corrupt completion");
  }
  for (const badComp of [
    { ...okComp, schema: 2 },
    { ...okComp, modules: 2 },
    { ...okComp, suiteErrors: "0" },
    { ...okComp, reason: "passed" },
  ]) {
    expect((await runRaw(okReport, badComp)).reason).toContain("incomplete execution");
  }

  for (const badAssert of [
    { ancestorTitles: "no", title: "t", fullName: "t", status: "failed", failureMessages: ["AssertionError: x"] },
    { ancestorTitles: [1], title: "t", fullName: "1 t", status: "failed", failureMessages: ["AssertionError: x"] },
    { ancestorTitles: [], title: ["a"], fullName: "a", status: "failed", failureMessages: ["AssertionError: x"] },
    { ancestorTitles: [], title: "", fullName: "", status: "failed", failureMessages: ["AssertionError: x"] },
  ]) {
    const r = await runRaw(
      { ...okReport, testResults: [{ ...okReport.testResults[0], assertionResults: [badAssert] }] },
      okComp,
    );
    expect(r.reason).toContain("unknown report test identity");
  }
  for (const badClass of [
    { ancestorTitles: [], title: "t", fullName: "t", status: "passed", failureMessages: ["AssertionError: x"] },
    { ancestorTitles: [], title: "t", fullName: "t", status: "weird", failureMessages: ["AssertionError: x"] },
    {
      ancestorTitles: [],
      title: "t",
      fullName: "t",
      status: "failed",
      failureMessages: ["AssertionError: x", "ReferenceError: y"],
    },
    {
      ancestorTitles: [],
      title: "t",
      fullName: "t",
      status: "passed",
      failureMessages: ["TypeError: (0 , __vite_ssr_import_0__.x) is not a function"],
    },
    {
      ancestorTitles: [],
      title: "t",
      fullName: "t",
      status: "failed",
      failureMessages: [
        "TypeError: (0 , __vite_ssr_import_0__.x) is not a function",
        "TypeError: (0 , __vite_ssr_import_0__.y) is not a function",
      ],
    },
    {
      ancestorTitles: [],
      title: "t",
      fullName: "t",
      status: "failed",
      failureMessages: [["TypeError: (0 , __vite_ssr_import_0__.x) is not a function"]],
    },
    {
      ancestorTitles: [],
      title: "t",
      fullName: "t",
      status: "failed",
      failureMessages: ["xTypeError: (0 , __vite_ssr_import_0__.x) is not a function"],
    },
  ]) {
    const r = await runRaw(
      { ...okReport, testResults: [{ ...okReport.testResults[0], assertionResults: [badClass] }] },
      okComp,
    );
    expect(r.reason).toContain("not a completed behavior assertion");
  }
});

test("runBehaviorReplay rejects malformed file-level report entries, candidate missing-symbol or unloaded-module errors, counter mismatches, and duplicate reported files", async () => {
  const { testFile, testFileB, regular, runRaw, okComp, okReport } = createRawBehaviorReportHarness();

  expect(
    (await runRaw({ ...okReport, testResults: [{ ...okReport.testResults[0], message: 123 }] }, okComp)).reason,
  ).toContain("invalid report file entry");
  for (const badFile of [
    {
      name: `$CWD/${testFile}`,
      status: "failed",
      message: "xCannot find module '../src/a.ts' imported from 'y'",
      assertionResults: [],
    },
    {
      name: `$CWD/${testFile}`,
      status: "passed",
      message: "Cannot find module '../src/a.ts' imported from 'y'",
      assertionResults: [],
    },
    {
      name: `$CWD/${testFile}`,
      status: "failed",
      message: "Cannot find module '../src/a.ts' imported from 'y'",
      assertionResults: okReport.testResults[0].assertionResults,
    },
    {
      name: "$CWD/test/other.test.ts",
      status: "failed",
      message: "",
      assertionResults: okReport.testResults[0].assertionResults,
    },
    { name: `$CWD/${testFile}`, status: "failed", message: "", assertionResults: "not-array" },
    { name: `$CWD/${testFile}`, status: "failed", message: "", assertionResults: [] },
  ]) {
    expect((await runRaw({ ...okReport, testResults: [badFile] }, okComp)).reason).toContain("setup/import failure");
  }

  const candMissingSym = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, regular]]),
    host: responderHost([
      ...gitSnapshotRows(),
      [
        (c) => c.program === "pnpm" && c.args.includes("vitest"),
        (c) =>
          writeVitestReports(c, [
            {
              file: testFile,
              status: "failed",
              assertions: [
                {
                  ancestorTitles: [],
                  title: "t",
                  fullName: "t",
                  status: "failed",
                  failureMessages: c.cwd?.endsWith("/base")
                    ? ["AssertionError: x"]
                    : ["TypeError: (0 , __vite_ssr_import_0__.fn) is not a function"],
                },
              ],
            },
          ]),
      ],
    ]).host,
  });
  expect(candMissingSym.ok).toBe(false);
  expect(candMissingSym.reason).toContain("not a completed behavior assertion");
  expect(candMissingSym.behaviorReplay?.candidateOutcome.status).toBe("blocked");

  const candUnloaded = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, regular]]),
    host: responderHost([
      ...gitSnapshotRows(),
      [
        (c) => c.program === "pnpm" && c.args.includes("vitest"),
        (c) =>
          c.cwd?.endsWith("/base")
            ? writeVitestReports(c, [
                {
                  file: testFile,
                  status: "failed",
                  assertions: [
                    {
                      ancestorTitles: [],
                      title: "t",
                      fullName: "t",
                      status: "failed",
                      failureMessages: ["AssertionError: x"],
                    },
                  ],
                },
              ])
            : writeVitestReports(
                c,
                [
                  {
                    file: testFile,
                    status: "failed",
                    message: "Cannot find module '../src/a.ts' imported from 'y'",
                    assertions: [],
                  },
                ],
                { suiteErrors: 1, exitCode: 1, reason: "failed" },
              ),
      ],
    ]).host,
  });
  expect(candUnloaded.ok).toBe(false);
  expect(candUnloaded.reason).toContain("setup/import failure");
  expect(candUnloaded.behaviorReplay?.candidateOutcome.status).toBe("blocked");

  for (const [override, exitStatus] of [
    [{ numTotalTestSuites: 2 }, 1],
    [{ numFailedTestSuites: 0 }, 1],
    [{ numPassedTestSuites: 1 }, 1],
    [{ numPendingTestSuites: 1 }, 1],
    [{ numPassedTests: 1 }, 1],
    [{ numFailedTests: 0 }, 1],
    [{ numPendingTests: 1 }, 1],
    [{ numTodoTests: 1 }, 1],
    [{ success: true }, 1],
    [{}, 2],
  ] as const) {
    const r = await runRaw({ ...okReport, ...override }, okComp, { status: exitStatus });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("inconsistent report counters");
  }

  const dupFile = await runRaw(
    {
      ...okReport,
      numTotalTestSuites: 1,
      numFailedTestSuites: 1,
      numTotalTests: 2,
      numFailedTests: 2,
      testResults: [
        okReport.testResults[0],
        {
          ...okReport.testResults[0],
          assertionResults: [
            {
              ancestorTitles: [],
              title: "t2",
              fullName: "t2",
              status: "failed",
              failureMessages: ["AssertionError: y"],
            },
          ],
        },
      ],
    },
    {
      ...okComp,
      modules: 2,
      tests: [
        { file: `$CWD/${testFile}`, fullName: "t", status: "failed" },
        { file: `$CWD/${testFile}`, fullName: "t2", status: "failed" },
      ],
    },
    { files: [testFile, testFileB] },
  );
  expect(dupFile.ok).toBe(false);
  expect(dupFile.reason).toContain("inconsistent report counters");
});

test("runBehaviorReplay confirms multi-symbol TS2305 diagnostics, sorts mixed unloaded and executed identities, and confirms combined TS2305 plus TS2307", async () => {
  const testFile = "test/a.test.ts";
  const testFileB = "test/b.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;

  const twoSym = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: ["src/h.ts", testFile],
    baseTree: new Map([["src/h.ts", regular]]),
    candidateTree: new Map([
      ["src/h.ts", regular],
      [testFile, regular],
    ]),
    host: responderHost([
      ...gitSnapshotRows(),
      [
        (c) => c.program === "pnpm" && c.args.includes("vitest"),
        (c) =>
          writeVitestReports(c, [
            {
              file: testFile,
              status: c.cwd?.endsWith("/base") ? "failed" : "passed",
              assertions: [
                {
                  ancestorTitles: [],
                  title: "a",
                  fullName: "a",
                  status: c.cwd?.endsWith("/base") ? "failed" : "passed",
                  failureMessages: c.cwd?.endsWith("/base")
                    ? ["TypeError: (0 , __vite_ssr_import_12__.fnA) is not a function"]
                    : [],
                },
                {
                  ancestorTitles: [],
                  title: "b",
                  fullName: "b",
                  status: c.cwd?.endsWith("/base") ? "failed" : "passed",
                  failureMessages: c.cwd?.endsWith("/base")
                    ? ["TypeError: (0 , __vite_ssr_import_13__.fnB) is not a function"]
                    : [],
                },
              ],
            },
          ]),
      ],
      [
        (c) => c.program === "pnpm" && c.args.includes("tsrs"),
        (c) =>
          c.cwd?.endsWith("/base")
            ? {
                status: 2,
                stdout: [
                  `${testFile}(12,10): error TS2305: Module '"../src/h.ts"' has no exported member 'fnA'.`,
                  `${testFile}(13,10): error TS2305: Module '"../src/h.ts"' has no exported member 'fnB'.`,
                  "",
                ].join("\n"),
              }
            : { status: 0, stdout: "" },
      ],
    ]).host,
  });
  expect(twoSym.ok, twoSym.reason).toBe(true);

  const mixedMod = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: ["src/m.ts", testFile, testFileB],
    baseTree: new Map(),
    candidateTree: new Map([
      ["src/m.ts", regular],
      [testFile, regular],
      [testFileB, regular],
    ]),
    host: responderHost([
      ...gitSnapshotRows(),
      [
        (c) => c.program === "pnpm" && c.args.includes("vitest"),
        (c) =>
          c.cwd?.endsWith("/base")
            ? writeVitestReports(
                c,
                [
                  {
                    file: testFile,
                    status: "failed",
                    message: `Cannot find module '../src/m.ts' imported from '${testFile}'`,
                    assertions: [],
                  },
                  {
                    file: testFileB,
                    status: "passed",
                    assertions: [
                      { ancestorTitles: [], title: "ok", fullName: "ok", status: "passed", failureMessages: [] },
                    ],
                  },
                ],
                { suiteErrors: 1, exitCode: 1, reason: "failed" },
              )
            : writeVitestReports(c, [
                {
                  file: testFile,
                  status: "passed",
                  assertions: [
                    { ancestorTitles: [], title: "mod", fullName: "mod", status: "passed", failureMessages: [] },
                  ],
                },
                {
                  file: testFileB,
                  status: "passed",
                  assertions: [
                    { ancestorTitles: [], title: "ok", fullName: "ok", status: "passed", failureMessages: [] },
                  ],
                },
              ]),
      ],
      [
        (c) => c.program === "pnpm" && c.args.includes("tsrs"),
        (c) =>
          c.cwd?.endsWith("/base")
            ? {
                status: 2,
                stdout: `${testFile}(12,10): error TS2307: Cannot find module '../src/m.ts' or its corresponding type declarations.\n`,
              }
            : { status: 0, stdout: "" },
      ],
    ]).host,
  });
  expect(mixedMod.ok, mixedMod.reason).toBe(true);
  expect(mixedMod.behaviorReplay?.baseOutcome).toMatchObject({
    total: 2,
    passed: 1,
    failed: 1,
    classification: "missing-module",
  });

  const combo = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: ["src/m.ts", "src/h.ts", testFile, testFileB],
    baseTree: new Map([["src/h.ts", regular]]),
    candidateTree: new Map([
      ["src/m.ts", regular],
      ["src/h.ts", regular],
      [testFile, regular],
      [testFileB, regular],
    ]),
    host: responderHost([
      ...gitSnapshotRows(),
      [
        (c) => c.program === "pnpm" && c.args.includes("vitest"),
        (c) =>
          c.cwd?.endsWith("/base")
            ? writeVitestReports(
                c,
                [
                  {
                    file: testFile,
                    status: "failed",
                    message: `Cannot find module '../src/m.ts' imported from '${testFile}'`,
                    assertions: [],
                  },
                  {
                    file: testFileB,
                    status: "failed",
                    assertions: [
                      {
                        ancestorTitles: [],
                        title: "sym",
                        fullName: "sym",
                        status: "failed",
                        failureMessages: ["TypeError: (0 , __vite_ssr_import_0__.fn0) is not a function"],
                      },
                    ],
                  },
                ],
                { suiteErrors: 1, exitCode: 1, reason: "failed" },
              )
            : writeVitestReports(c, [
                {
                  file: testFile,
                  status: "passed",
                  assertions: [
                    { ancestorTitles: [], title: "mod", fullName: "mod", status: "passed", failureMessages: [] },
                  ],
                },
                {
                  file: testFileB,
                  status: "passed",
                  assertions: [
                    { ancestorTitles: [], title: "sym", fullName: "sym", status: "passed", failureMessages: [] },
                  ],
                },
              ]),
      ],
      [
        (c) => c.program === "pnpm" && c.args.includes("tsrs"),
        (c) =>
          c.cwd?.endsWith("/base")
            ? {
                status: 2,
                stdout: [
                  `${testFileB}(12,10): error TS2305: Module '"../src/h.ts"' has no exported member 'fn0'.`,
                  `${testFile}(12,10): error TS2307: Cannot find module '../src/m.ts' or its corresponding type declarations.`,
                  "",
                ].join("\n"),
              }
            : { status: 0, stdout: "" },
      ],
    ]).host,
  });
  expect(combo.ok, combo.reason).toBe(true);
});

test("runBehaviorReplay enforces empty typecheck messaging, base/candidate typecheck failure and signal modes, TS2305/TS2307 regex anchors, partial confirmation rejection, whitespace-only stderr pass, and whitespace-only baseTypes stdout refusal", async () => {
  const testFile = "test/a.test.ts";
  const testFileB = "test/b.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;

  const runTsNeg = async (
    baseTs: Reply,
    candTs: Reply,
    opts: { unloaded?: boolean; files?: string[]; symCount?: number } = {},
  ) => {
    const files = opts.files ?? [testFile];
    const symCount = opts.symCount ?? 1;
    return runBehaviorReplay({
      cwd: "/repo",
      baseSha: BASE,
      candidateSha: CANDIDATE,
      config: makeConfig(),
      changedFiles: ["src/m.ts", "src/other.ts", ...files],
      baseTree: new Map(),
      candidateTree: new Map([
        ["src/m.ts", regular],
        ["src/other.ts", regular],
        ...files.map((f): [string, string] => [f, regular]),
      ]),
      host: responderHost([
        ...gitSnapshotRows(),
        [
          (c) => c.program === "pnpm" && c.args.includes("vitest"),
          (c) => {
            const isBase = c.cwd?.endsWith("/base");
            if (opts.unloaded) {
              return isBase
                ? writeVitestReports(
                    c,
                    files.map((f) => ({
                      file: f,
                      status: "failed",
                      message: `Cannot find module '../src/m.ts' imported from '${f}'`,
                      assertions: [],
                    })),
                    { suiteErrors: files.length, exitCode: 1, reason: "failed" },
                  )
                : writeVitestReports(
                    c,
                    files.map((f) => ({
                      file: f,
                      status: "passed",
                      assertions: [
                        { ancestorTitles: [], title: "ok", fullName: "ok", status: "passed", failureMessages: [] },
                      ],
                    })),
                  );
            }
            return writeVitestReports(c, [
              {
                file: testFile,
                status: isBase ? "failed" : "passed",
                assertions: Array.from({ length: symCount }, (_, idx) => ({
                  ancestorTitles: [],
                  title: `t${idx}`,
                  fullName: `t${idx}`,
                  status: isBase ? "failed" : "passed",
                  failureMessages: isBase
                    ? [`TypeError: (0 , __vite_ssr_import_${idx}__.fn${idx}) is not a function`]
                    : [],
                })),
              },
            ]);
          },
        ],
        [(c) => c.program === "pnpm" && c.args.includes("tsrs"), (c) => (c.cwd?.endsWith("/base") ? baseTs : candTs)],
      ]).host,
    });
  };

  const emptyTc = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig({ typecheck: [] }),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, regular]]),
    env: {},
    host: responderHost([
      ...gitSnapshotRows(),
      [
        (c) => c.program === "pnpm" && c.args.includes("vitest"),
        (c) =>
          writeVitestReports(c, [
            {
              file: testFile,
              status: "failed",
              assertions: [
                {
                  ancestorTitles: [],
                  title: "t",
                  fullName: "t",
                  status: "failed",
                  failureMessages: ["TypeError: (0 , __vite_ssr_import_0__.fn0) is not a function"],
                },
              ],
            },
          ]),
      ],
    ]).host,
  });
  expect(emptyTc.reason).toBe("G9: missing symbol or module compiler evidence unavailable");

  const validSymOut = `${testFile}(12,10): error TS2305: Module '"../src/m.ts"' has no exported member 'fn0'.\n`;
  const validModOut = `${testFile}(12,10): error TS2307: Cannot find module '../src/m.ts' or its corresponding type declarations.\n`;

  for (const [b, c] of [
    [{ throwNotFound: true }, { status: 0, stdout: "" }],
    [
      { status: 1, stdout: validSymOut },
      { status: 0, stdout: "" },
    ],
    [
      { status: 2, stdout: validSymOut, stderr: " warn\n" },
      { status: 0, stdout: "" },
    ],
    [
      { status: 2, stdout: "   \n" },
      { status: 0, stdout: "" },
    ],
    [{ status: 2, stdout: validSymOut }, { throwNotFound: true }],
    [
      { status: 2, stdout: validSymOut },
      { status: 1, stdout: "" },
    ],
    [
      { status: 2, stdout: validSymOut },
      { status: 0, stdout: "", stderr: " warn\n" },
    ],
    [
      { status: 2, stdout: validSymOut },
      { status: 0, stdout: " warn\n" },
    ],
  ] as const) {
    expect((await runTsNeg(b, c)).ok).toBe(false);
  }
  const makeTsSignalHost = (targetSide: "/base" | "/candidate") => {
    const base = responderHost([
      ...gitSnapshotRows(),
      [
        (c) => c.program === "pnpm" && c.args.includes("vitest"),
        (c) => {
          const isBase = c.cwd?.endsWith("/base");
          return writeVitestReports(c, [
            {
              file: testFile,
              status: isBase ? "failed" : "passed",
              assertions: [
                {
                  ancestorTitles: [],
                  title: "t",
                  fullName: "t",
                  status: isBase ? "failed" : "passed",
                  failureMessages: isBase ? ["TypeError: (0 , __vite_ssr_import_0__.fn0) is not a function"] : [],
                },
              ],
            },
          ]);
        },
      ],
      [
        (c) => c.program === "pnpm" && c.args.includes("tsrs"),
        (c) => (c.cwd?.endsWith("/base") ? { status: 2, stdout: validSymOut } : { status: 0, stdout: "" }),
      ],
    ]).host;
    return {
      cwd: base.cwd,
      kill() {},
      Command: class {
        constructor(
          private readonly program: string,
          private readonly options: { args: string[]; cwd?: string; env?: Record<string, string> },
        ) {}
        spawn() {
          if (this.program === "pnpm" && this.options.args.includes("tsrs") && this.options.cwd?.endsWith(targetSide)) {
            const empty = () =>
              new ReadableStream<Uint8Array>({
                start(ctrl) {
                  ctrl.close();
                },
              });
            return {
              pid: 1,
              stdout: empty(),
              stderr: empty(),
              status: Promise.resolve({ code: 0, signal: "SIGKILL" }),
              kill() {},
            };
          }
          return new base.Command(this.program, {
            ...this.options,
            stdin: "null",
            stdout: "piped",
            stderr: "piped",
            detached: false,
          }).spawn();
        }
      } as unknown as ExecHost["Command"],
    };
  };
  for (const side of ["/base", "/candidate"] as const) {
    const sigTs = await runBehaviorReplay({
      cwd: "/repo",
      baseSha: BASE,
      candidateSha: CANDIDATE,
      config: makeConfig(),
      changedFiles: ["src/m.ts", testFile],
      baseTree: new Map(),
      candidateTree: new Map([
        ["src/m.ts", regular],
        [testFile, regular],
      ]),
      host: makeTsSignalHost(side),
    });
    expect(sigTs.ok).toBe(false);
  }

  for (const badOut of [
    `prefix ${validSymOut}`,
    `${validSymOut.trim()} trailing\n`,
    `${validSymOut}${testFileB}(1,1): error TS2305: Module '"../src/m.ts"' has no exported member 'fn0'.\n`,
    `${validSymOut}${testFile}(2,1): error TS2305: Module '"../src/m.ts"' has no exported member 'other'.\n`,
  ]) {
    expect((await runTsNeg({ status: 2, stdout: badOut }, { status: 0, stdout: "" })).ok).toBe(false);
  }
  expect((await runTsNeg({ status: 2, stdout: validSymOut }, { status: 0, stdout: "" }, { symCount: 2 })).ok).toBe(
    false,
  );
  for (const badMod of [
    `prefix ${validModOut}`,
    `${validModOut.trim()} trailing\n`,
    `${validModOut}src/other.ts(1,1): error TS2307: Cannot find module './m.ts' or its corresponding type declarations.\n`,
    `${testFile}(12,10): error TS2307: Cannot find module '../src/other.ts' or its corresponding type declarations.\n`,
  ]) {
    expect((await runTsNeg({ status: 2, stdout: badMod }, { status: 0, stdout: "" }, { unloaded: true })).ok).toBe(
      false,
    );
  }
  expect(
    (
      await runTsNeg(
        { status: 2, stdout: validModOut },
        { status: 0, stdout: "" },
        { unloaded: true, files: [testFile, testFileB] },
      )
    ).ok,
  ).toBe(false);
  expect(
    (await runTsNeg({ status: 2, stdout: validSymOut, stderr: "   \n" }, { status: 0, stdout: "  \n", stderr: "  \n" }))
      .ok,
  ).toBe(true);
  expect((await runTsNeg({ status: 2, stdout: "   \n" }, { status: 0, stdout: "" })).reason).toContain(
    "compiler evidence unavailable",
  );
});

test("nodeHost real-git fixture isolates owned snapshots, overlays only testInputs (including deletions), and cleans up", async () => {
  const repo = initRepo("superman-g9-fixture-");
  directories.push(repo);
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "test", "support"), { recursive: true });
  mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });

  writeFileSync(join(repo, "tsconfig.json"), '{"compilerOptions":{"strict":true}}\n');
  writeFileSync(join(repo, "src", "math.ts"), "export const add = (a: number, _b: number) => a;\n");
  writeFileSync(join(repo, "test", "support", "stale.ts"), "export const stale = true;\n");
  git(repo, "add", "tsconfig.json", "src/math.ts", "test/support/stale.ts");
  git(repo, "commit", "-qm", "base");
  const baseSha = git(repo, "rev-parse", "HEAD");

  writeFileSync(join(repo, "src", "math.ts"), "export const add = (a: number, b: number) => a + b;\n");
  writeFileSync(join(repo, "test", "support", "helper.ts"), "export const helper = 42;\n");
  writeFileSync(join(repo, "test", "math.test.ts"), "export const spec = 'math';\n");
  rmSync(join(repo, "test", "support", "stale.ts"));
  git(repo, "add", "-A", "src/math.ts", "test");
  git(repo, "commit", "-qm", "candidate");
  const candidateSha = git(repo, "rev-parse", "HEAD");

  writeFileSync(join(repo, "src", "math.ts"), "BROKEN UNCOMMITTED WORKTREE\n");

  const observedDirs: string[] = [];
  const fakeVitest = [
    "#!/usr/bin/env node",
    'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "const args = process.argv.slice(2);",
    'const out = args[args.indexOf("--outputFile") + 1];',
    "const comp = process.env.SUPERMAN_REPLAY_COMPLETION;",
    "const cwd = process.cwd();",
    'const src = readFileSync(join(cwd, "src", "math.ts"), "utf8");',
    'const hasHelper = existsSync(join(cwd, "test", "support", "helper.ts"));',
    'const hasStale = existsSync(join(cwd, "test", "support", "stale.ts"));',
    'const hasTest = existsSync(join(cwd, "test", "math.test.ts"));',
    'if (!hasHelper || hasStale || !hasTest) { console.error("bad overlay"); process.exit(2); }',
    'const isCandidate = src.includes("a + b");',
    'const testPath = join(cwd, "test", "math.test.ts");',
    "const status = isCandidate ? 'passed' : 'failed';",
    "writeFileSync(out, JSON.stringify({",
    "  numTotalTestSuites: 1,",
    "  numPassedTestSuites: isCandidate ? 1 : 0,",
    "  numFailedTestSuites: isCandidate ? 0 : 1,",
    "  numPendingTestSuites: 0,",
    "  numTotalTests: 1,",
    "  numPassedTests: isCandidate ? 1 : 0,",
    "  numFailedTests: isCandidate ? 0 : 1,",
    "  numPendingTests: 0,",
    "  numTodoTests: 0,",
    "  snapshot: {},",
    "  startTime: 1,",
    "  success: isCandidate,",
    "  testResults: [{",
    "    name: testPath,",
    "    status,",
    '    message: "",',
    "    assertionResults: [{",
    "      ancestorTitles: [],",
    '      title: "adds",',
    '      fullName: "adds",',
    "      status,",
    '      failureMessages: isCandidate ? [] : ["AssertionError: expected 1 to be 3"],',
    "    }],",
    "  }],",
    "}));",
    "writeFileSync(comp, JSON.stringify({",
    "  schema: 1,",
    "  modules: 1,",
    '  tests: [{ file: testPath, fullName: "adds", status }],',
    "  suiteErrors: 0,",
    "  unhandledErrors: 0,",
    "  hookFailures: 0,",
    "  unfinishedHooks: 0,",
    '  reason: isCandidate ? "passed" : "failed",',
    "}));",
    'process.stdout.write("JSON report written to " + out + "\\n");',
    "process.exit(isCandidate ? 0 : 1);",
    "",
  ].join("\n");
  writeFileSync(join(repo, "node_modules", ".bin", "vitest"), fakeVitest, { mode: 0o755 });

  const recorded: string[] = [];
  const result = await runBehaviorReplay({
    cwd: repo,
    baseSha,
    candidateSha,
    config: makeConfig({ test: ["vitest", "run"] }),
    changedFiles: ["src/math.ts", "test/math.test.ts", "test/support/helper.ts", "test/support/stale.ts"],
    policyInputs: ["tsconfig.json"],
    host: nodeHost(recorded),
  });

  expect(result.ok, result.reason).toBe(true);
  expect(result.behaviorReplay?.baseOutcome.status).toBe("feature-red");
  expect(result.behaviorReplay?.candidateOutcome.status).toBe("pass");
  expect(result.behaviorReplay?.testInputs).toEqual([
    "test/math.test.ts",
    "test/support/helper.ts",
    "test/support/stale.ts",
  ]);

  const vitestCmd = recorded.find((cmd) => cmd.startsWith("vitest run "));
  expect(vitestCmd).toBeDefined();
  const outMatch = /--outputFile (\S+)/u.exec(vitestCmd ?? "");
  expect(outMatch?.[1]).toBeDefined();
  observedDirs.push(dirname(outMatch?.[1] ?? ""));
  expect(existsSync(observedDirs[0])).toBe(false);
});

function createRealGitRefactorFixtureRepo() {
  const repo = initRepo("superman-g9-refactor-fixture-");
  directories.push(repo);
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });

  const fakeRunner = [
    "#!/usr/bin/env node",
    'import { readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'const state = readFileSync(join(process.cwd(), "src", "state.txt"), "utf8").trim();',
    'process.exit(state === "green" ? 0 : 1);',
    "",
  ].join("\n");
  writeFileSync(join(repo, "node_modules", ".bin", "check-suite"), fakeRunner, { mode: 0o755 });

  writeFileSync(join(repo, "src", "state.txt"), "green\n");
  git(repo, "add", "-f", "node_modules/.bin/check-suite");
  git(repo, "add", "src/state.txt");
  git(repo, "commit", "-qm", "base");
  const baseSha = git(repo, "rev-parse", "HEAD");
  return { repo, baseSha };
}

test("runRefactorReplay catches a red intermediate commit in a real git repository", async () => {
  const { repo, baseSha } = createRealGitRefactorFixtureRepo();

  git(repo, "checkout", "-qb", "refactor-red");
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  git(repo, "add", "src/a.ts");
  git(repo, "commit", "-qm", "step 1 green");
  const step1 = git(repo, "rev-parse", "HEAD");

  writeFileSync(join(repo, "src", "state.txt"), "red\n");
  git(repo, "add", "src/state.txt");
  git(repo, "commit", "-qm", "step 2 red");
  const step2 = git(repo, "rev-parse", "HEAD");

  writeFileSync(join(repo, "src", "state.txt"), "green\n");
  git(repo, "add", "src/state.txt");
  git(repo, "commit", "-qm", "step 3 green");
  const step3 = git(repo, "rev-parse", "HEAD");

  const redResult = await runRefactorReplay({
    cwd: repo,
    baseSha,
    candidateSha: step3,
    config: makeConfig({ test: ["check-suite"] }),
    host: nodeHost(),
  });
  expect(redResult.ok).toBe(false);
  expect(redResult.reason).toContain(step2);
  expect(redResult.refactorReplay).toEqual({
    baseSha,
    candidateSha: step3,
    commits: [
      { sha: step1, status: "pass" },
      { sha: step2, status: "fail", reason: "exit 1" },
    ],
  });
});

test("runRefactorReplay passes an all-green refactor history in a real git repository", async () => {
  const { repo, baseSha } = createRealGitRefactorFixtureRepo();

  git(repo, "checkout", "-qb", "refactor-green", baseSha);
  writeFileSync(join(repo, "src", "b.ts"), "export const b = 1;\n");
  git(repo, "add", "src/b.ts");
  git(repo, "commit", "-qm", "clean step 1");
  const g1 = git(repo, "rev-parse", "HEAD");

  writeFileSync(join(repo, "src", "b.ts"), "export const b = 2;\n");
  git(repo, "add", "src/b.ts");
  git(repo, "commit", "-qm", "clean step 2");
  const g2 = git(repo, "rev-parse", "HEAD");

  const greenResult = await runRefactorReplay({
    cwd: repo,
    baseSha,
    candidateSha: g2,
    config: makeConfig({ test: ["check-suite"] }),
    host: nodeHost(),
  });
  expect(greenResult.ok, greenResult.reason).toBe(true);
  expect(greenResult.refactorReplay).toEqual({
    baseSha,
    candidateSha: g2,
    commits: [
      { sha: g1, status: "pass" },
      { sha: g2, status: "pass" },
    ],
  });
});

test("runBehaviorReplay validates Vitest JSON report, completion reporter, and receipt schema end-to-end", async () => {
  const repo = initRepo("superman-g9-vitest-e2e-");
  directories.push(repo);
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "test"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules"), join(repo, "node_modules"), "dir");

  writeFileSync(join(repo, "package.json"), '{"name":"e2e","type":"module"}\n');
  writeFileSync(
    join(repo, "vitest.config.ts"),
    'import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { environment: "node" } });\n',
  );
  writeFileSync(join(repo, "src", "calc.ts"), "export function double(n: number): number { return n; }\n");
  git(repo, "add", "package.json", "vitest.config.ts", "src/calc.ts");
  git(repo, "commit", "-qm", "base");
  const baseSha = git(repo, "rev-parse", "HEAD");

  writeFileSync(join(repo, "src", "calc.ts"), "export function double(n: number): number { return n * 2; }\n");
  writeFileSync(
    join(repo, "test", "calc.test.ts"),
    [
      'import { describe, expect, test } from "vitest";',
      'import { double } from "../src/calc.ts";',
      'describe("calc", () => {',
      '  test("doubles a number", () => {',
      "    expect(double(3)).toBe(6);",
      "  });",
      "});",
      "",
    ].join("\n"),
  );
  git(repo, "add", "src/calc.ts", "test/calc.test.ts");
  git(repo, "commit", "-qm", "candidate");
  const candidateSha = git(repo, "rev-parse", "HEAD");

  const result = await runBehaviorReplay({
    cwd: repo,
    baseSha,
    candidateSha,
    config: makeConfig({ test: ["vitest", "run"] }),
    changedFiles: ["src/calc.ts", "test/calc.test.ts"],
    policyInputs: ["vitest.config.ts"],
    host: nodeHost(),
  });

  expect(result.ok, result.reason).toBe(true);
  expect(result.behaviorReplay).toMatchObject({
    baseSha,
    candidateSha,
    tests: ["test/calc.test.ts"],
    testInputs: ["test/calc.test.ts"],
    baseOutcome: {
      status: "feature-red",
      classification: "assertion",
      total: 1,
      passed: 0,
      failed: 1,
      skipped: 0,
      pending: 0,
      todo: 0,
    },
    candidateOutcome: {
      status: "pass",
      total: 1,
      passed: 1,
      failed: 0,
      skipped: 0,
      pending: 0,
      todo: 0,
    },
  });

  const receiptPath = join(repo, "e2e-receipt.json");
  const receipt = writeReceipt(
    receiptPath,
    Object.assign(
      {
        kind: "gate.ci" as const,
        baseSha,
        headSha: candidateSha,
        testedMergeSha: candidateSha,
        evaluatedSha: candidateSha,
        results: [{ gate: "G9", status: "pass" as const }],
        startedAt: "2026-12-06T00:00:00.000Z",
        durationMs: 50,
      },
      { behaviorReplay: result.behaviorReplay },
    ),
  );
  expect(receipt.verdict).toBe("pass");
});

function emptyOrTextStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (text) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function spawnControlledChild(
  resolved: Reply,
  completeAfterMs: number | undefined,
  onKillReady: (kill: (signal: string) => void) => void,
) {
  let finish!: (res: { code: number; signal: string | null }) => void;
  const status = new Promise<{ code: number; signal: string | null }>((resolveStatus) => {
    finish = resolveStatus;
  });
  const timer =
    completeAfterMs !== undefined
      ? setTimeout(() => finish({ code: resolved.status ?? 0, signal: null }), completeAfterMs)
      : undefined;
  const kill = (signal: string) => {
    if (timer !== undefined) clearTimeout(timer);
    finish({ code: 0, signal });
  };
  onKillReady(kill);
  return {
    pid: 1,
    stdout: emptyOrTextStream(resolved.stdout ?? ""),
    stderr: emptyOrTextStream(resolved.stderr ?? ""),
    status,
    kill,
  };
}

type ControlledTimerOptions = {
  onMatch: (call: Call) => boolean;
  completeAfterMs?: number;
  reply?: Reply | ((call: Call) => Reply);
};

function controlledTimerHost(options: ControlledTimerOptions): {
  host: ExecHost;
  spawned: Promise<Call>;
  forceKill: (signal: string) => void;
} {
  const { host: baseHost } = responderHost([
    [(c) => c.program === "git" && c.args.includes("rev-list"), { stdout: `${"1".repeat(40)}\n` }],
    ...gitSnapshotRows(),
  ]);
  let resolveSpawned!: (call: Call) => void;
  const spawned = new Promise<Call>((resolveCall) => {
    resolveSpawned = resolveCall;
  });
  let activeKill: ((signal: string) => void) | undefined;
  const host: ExecHost = {
    cwd: baseHost.cwd,
    kill() {},
    Command: class {
      private readonly call: Call;
      constructor(
        private readonly program: string,
        private readonly commandOptions: { args: string[]; cwd?: string; env?: Record<string, string> },
      ) {
        this.call = { program, args: commandOptions.args, cwd: commandOptions.cwd, env: commandOptions.env };
      }
      spawn() {
        if (!options.onMatch(this.call)) {
          return new baseHost.Command(this.program, {
            ...this.commandOptions,
            stdin: "null",
            stdout: "piped",
            stderr: "piped",
            detached: false,
          }).spawn();
        }
        const resolved =
          typeof options.reply === "function" ? options.reply(this.call) : (options.reply ?? { status: 0 });
        resolveSpawned(this.call);
        return spawnControlledChild(resolved, options.completeAfterMs, (kill) => {
          activeKill = kill;
        });
      }
    } as unknown as ExecHost["Command"],
  };
  return {
    host,
    spawned,
    forceKill(signal: string) {
      activeKill?.(signal);
    },
  };
}

function assertReplayRunnerEnvParity(env: Record<string, string> | undefined): void {
  expect(env?.ARCHGATE_TELEMETRY).toBe("0");
  expect(env?.PNPM_CONFIG_IGNORE_PNPMFILE).toBe("true");
  expect(env?.PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN).toBe("false");
  expect(env?.PNPM_CONFIG_IGNORE_SCRIPTS).toBe("true");
  expect(env?.PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS).toBe("false");
}

test("runRefactorReplay default timeout allows full-suite runs completing at 95_000 ms", async () => {
  vi.useFakeTimers();
  const oid = "1".repeat(40);
  const controlled = controlledTimerHost({
    onMatch: (call) => call.program === "pnpm" && call.args.includes("vitest"),
    completeAfterMs: 95_000,
    reply: { status: 0 },
  });
  let settled = false;
  const resultPromise = runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: oid,
    config: makeConfig(),
    host: controlled.host,
  }).then((result) => {
    settled = true;
    return result;
  });
  try {
    await controlled.spawned;
    await vi.advanceTimersByTimeAsync(95_000);
    expect(settled).toBe(true);
    const result = await resultPromise;
    expect(result.ok, result.reason).toBe(true);
    expect(result.refactorReplay).toEqual({
      baseSha: BASE,
      candidateSha: oid,
      commits: [{ sha: oid, status: "pass" }],
    });
  } finally {
    if (!settled) {
      controlled.forceKill("SIGKILL");
      await resultPromise;
    }
    vi.useRealTimers();
  }
});

test("runRefactorReplay default timeout bounds hung full-suite runs at 600_000 ms", async () => {
  vi.useFakeTimers();
  const oid = "1".repeat(40);
  const controlled = controlledTimerHost({
    onMatch: (call) => call.program === "pnpm" && call.args.includes("vitest"),
  });
  let settled = false;
  const resultPromise = runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: oid,
    config: makeConfig(),
    host: controlled.host,
  }).then((result) => {
    settled = true;
    return result;
  });
  try {
    await controlled.spawned;
    await vi.advanceTimersByTimeAsync(599_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    const result = await resultPromise;
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("ETIMEDOUT");
  } finally {
    if (!settled) {
      controlled.forceKill("SIGKILL");
      await resultPromise;
    }
    vi.useRealTimers();
  }
});

test("runBehaviorReplay preserves the 90_000 ms default timeout", async () => {
  vi.useFakeTimers();
  const testFile = "test/a.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const controlled = controlledTimerHost({
    onMatch: (call) => call.program === "pnpm" && call.args.includes("vitest"),
  });
  let settled = false;
  const resultPromise = runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, regular]]),
    host: controlled.host,
  }).then((result) => {
    settled = true;
    return result;
  });
  try {
    await controlled.spawned;
    await vi.advanceTimersByTimeAsync(89_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    const result = await resultPromise;
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("ETIMEDOUT");
  } finally {
    if (!settled) {
      controlled.forceKill("SIGKILL");
      await resultPromise;
    }
    vi.useRealTimers();
  }
});

test("runRefactorReplay runnerEnv enforces ARCHGATE_TELEMETRY=0 and PNPM_CONFIG_IGNORE_PNPMFILE=true", async () => {
  const oid = "1".repeat(40);
  const { host, calls } = responderHost([
    [(call) => call.program === "git" && call.args.includes("rev-list"), { stdout: `${oid}\n` }],
    ...gitSnapshotRows(),
    [(call) => call.program === "pnpm" && call.args.includes("vitest"), { status: 0 }],
  ]);
  const result = await runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: oid,
    config: makeConfig(),
    host,
    env: { PATH: "/usr/bin", ARCHGATE_TELEMETRY: "1", PNPM_CONFIG_IGNORE_PNPMFILE: "false" },
  });
  expect(result.ok, result.reason).toBe(true);
  const vitestCall = calls.find((call) => call.program === "pnpm" && call.args.includes("vitest"));
  assertReplayRunnerEnvParity(vitestCall?.env);
});

test("runBehaviorReplay runnerEnv enforces ARCHGATE_TELEMETRY=0 and PNPM_CONFIG_IGNORE_PNPMFILE=true", async () => {
  const testFile = "test/a.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const { host, calls } = responderHost([
    ...gitSnapshotRows(),
    [
      (call) => call.program === "pnpm" && call.args.includes("vitest"),
      (call) => {
        const isBase = call.cwd?.endsWith("/base");
        return writeVitestReports(call, [
          {
            file: testFile,
            status: isBase ? "failed" : "passed",
            assertions: [
              {
                ancestorTitles: [],
                title: "env",
                fullName: "env",
                status: isBase ? "failed" : "passed",
                failureMessages: isBase ? ["AssertionError: base"] : [],
              },
            ],
          },
        ]);
      },
    ],
  ]);
  const result = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, regular]]),
    host,
    env: { PATH: "/usr/bin", ARCHGATE_TELEMETRY: "1", PNPM_CONFIG_IGNORE_PNPMFILE: "false" },
  });
  expect(result.ok, result.reason).toBe(true);
  const vitestCalls = calls.filter((call) => call.program === "pnpm" && call.args.includes("vitest"));
  expect(vitestCalls).toHaveLength(2);
  for (const call of vitestCalls) assertReplayRunnerEnvParity(call.env);
});

const DECLARING_CALLER = {
  PATH: "/usr/bin",
  DECLARED_SETTING: "declared value",
  CALLER_SETTING: "made-up",
  HOME: "/home/dev",
};
const ONE_NOT_PASSED_ON =
  "\n1 variable(s) of the caller were not passed on; declare a needed name in gates.env of superman.config.json";

function configDeclaring(name: string): SupermanConfig {
  const config = makeConfig();
  return { ...config, gates: { ...config.gates, env: [name] } };
}

function replayOneRefactorCommit(vitest: Reply) {
  const oid = "1".repeat(40);
  const { host, calls } = responderHost([
    [(call) => call.program === "git" && call.args.includes("rev-list"), { stdout: `${oid}\n` }],
    ...gitSnapshotRows(),
    [(call) => call.program === "pnpm" && call.args.includes("vitest"), vitest],
  ]);
  const replayed = runRefactorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: oid,
    config: configDeclaring("DECLARED_SETTING"),
    host,
    env: DECLARING_CALLER,
  });
  return { calls, replayed };
}

function replayOneBehaviorTest(outcomeOf: { base: "passed" | "failed"; candidate: "passed" | "failed" }) {
  const testFile = "test/a.test.ts";
  const { host, calls } = responderHost([
    ...gitSnapshotRows(),
    [
      (call) => call.program === "pnpm" && call.args.includes("vitest"),
      (call) => {
        const status = call.cwd?.endsWith("/base") ? outcomeOf.base : outcomeOf.candidate;
        const failureMessages = status === "failed" ? ["AssertionError: made up"] : [];
        const assertion = { ancestorTitles: [], title: "env", fullName: "env", status, failureMessages };
        return writeVitestReports(call, [{ file: testFile, status, assertions: [assertion] }]);
      },
    ],
  ]);
  const replayed = runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: configDeclaring("DECLARED_SETTING"),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, `100644 blob ${"1".repeat(40)}`]]),
    host,
    env: DECLARING_CALLER,
  });
  return { calls, replayed };
}

test("G9 hands a name in gates.env to the replayed tests of both kinds and keeps its closed environment", async () => {
  const refactor = replayOneRefactorCommit({ status: 0 });
  const behavior = replayOneBehaviorTest({ base: "failed", candidate: "passed" });
  expect((await refactor.replayed).ok).toBe(true);
  expect((await behavior.replayed).ok).toBe(true);

  const started = [...refactor.calls, ...behavior.calls].filter((call) => call.args.includes("vitest"));
  expect(started).toHaveLength(3);
  for (const { env } of started) {
    expect(env?.DECLARED_SETTING).toBe("declared value");
    expect(env).not.toHaveProperty("CALLER_SETTING");
    expect(env?.HOME).not.toBe("/home/dev");
  }
});

test("a failed replay tells how many variables of the caller were left out", async () => {
  const refactor = await replayOneRefactorCommit({ status: 1 }).replayed;
  const behavior = await replayOneBehaviorTest({ base: "failed", candidate: "failed" }).replayed;

  for (const { ok, reason } of [refactor, behavior]) {
    expect(ok).toBe(false);
    expect(reason?.slice(-ONE_NOT_PASSED_ON.length)).toBe(ONE_NOT_PASSED_ON);
  }
});

test("behavior replay attaches leftOut on status-0 tool error and omits it on clean status-0 block", async () => {
  const testFile = "test/a.test.ts";
  const candidateTree = new Map([[testFile, `100644 blob ${"1".repeat(40)}`]]);
  const cleanZeroHost = responderHost([
    ...gitSnapshotRows(),
    [(call) => call.program === "pnpm" && call.args.includes("vitest"), { status: 0, stdout: "", stderr: "" }],
  ]).host;
  const cleanZero = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: configDeclaring("DECLARED_SETTING"),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree,
    host: cleanZeroHost,
    env: DECLARING_CALLER,
  });
  expect(cleanZero.ok).toBe(false);
  expect(cleanZero.reason).not.toContain("not passed on");

  const baseHost = responderHost(gitSnapshotRows()).host;
  const overflowHost: ExecHost = {
    ...baseHost,
    Command: class {
      constructor(
        private readonly program: string,
        private readonly options: { args: string[]; cwd?: string; env?: Record<string, string> },
      ) {}
      spawn() {
        if (this.program === "pnpm" && this.options.args.includes("vitest")) {
          const chunk = new Uint8Array(1024 * 1024);
          let emitted = 0;
          return {
            pid: 99,
            stdout: new ReadableStream<Uint8Array>({
              pull(controller) {
                if (emitted < 17) {
                  emitted += 1;
                  controller.enqueue(chunk);
                } else {
                  controller.close();
                }
              },
            }),
            stderr: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
            status: Promise.resolve({ code: 0, signal: null }),
            kill() {},
          };
        }
        return new baseHost.Command(this.program, this.options as never).spawn();
      }
    } as unknown as ExecHost["Command"],
  };
  const overflowed = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: configDeclaring("DECLARED_SETTING"),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree,
    host: overflowHost,
    env: DECLARING_CALLER,
  });
  expect(overflowed.ok).toBe(false);
  expect(overflowed.reason).toContain("ENOBUFS");
  expect(overflowed.reason?.slice(-ONE_NOT_PASSED_ON.length)).toBe(ONE_NOT_PASSED_ON);
});

test("runBehaviorReplay enriches assertion-level non-assertion failure diagnostics with relPath, bounded detail, and hint", async () => {
  const testFile = "test/diag.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const runCase = async (assertion: Record<string, unknown>, candidateFailure = false) =>
    runBehaviorReplay({
      cwd: "/repo",
      baseSha: BASE,
      candidateSha: CANDIDATE,
      config: makeConfig(),
      changedFiles: [testFile],
      baseTree: new Map(),
      candidateTree: new Map([[testFile, regular]]),
      env: {},
      host: responderHost([
        ...gitSnapshotRows(),
        [
          (call) => call.program === "pnpm" && call.args.includes("vitest"),
          (call) => {
            const isBase = call.cwd?.endsWith("/base");
            const activeAssertion =
              candidateFailure && isBase
                ? {
                    ancestorTitles: [],
                    title: "diag",
                    fullName: "diag",
                    status: "failed",
                    failureMessages: ["AssertionError: base red"],
                  }
                : assertion;
            return writeVitestReports(call, [
              {
                file: testFile,
                status: "failed",
                assertions: [activeAssertion as FakeAssertion],
              },
            ]);
          },
        ],
      ]).host,
    });

  const refErr = await runCase({
    ancestorTitles: [],
    title: "diag",
    fullName: "diag",
    status: "failed",
    failureMessages: ["ReferenceError: candidateHelper is not defined\n    at test/diag.test.ts:12:3"],
  });
  expect(refErr.ok).toBe(false);
  expect(refErr.behaviorReplay?.baseOutcome.status).toBe("blocked");
  expect(refErr.reason).toBe(
    "G9: base failure is not a completed behavior assertion (test/diag.test.ts): ReferenceError: candidateHelper is not defined [hint: runtime error instead of AssertionError]",
  );

  const typeErr = await runCase({
    ancestorTitles: [],
    title: "diag",
    fullName: "diag",
    status: "failed",
    failureMessages: ["TypeError: Cannot read properties of undefined (reading 'bar')\n    at stack"],
  });
  expect(typeErr.ok).toBe(false);
  expect(typeErr.reason).toBe(
    "G9: base failure is not a completed behavior assertion (test/diag.test.ts): TypeError: Cannot read properties of undefined (reading 'bar') [hint: runtime error instead of AssertionError]",
  );

  const sanitized = await runCase({
    ancestorTitles: [],
    title: "diag",
    fullName: "diag",
    status: "failed",
    failureMessages: ["\n  \u0000\n  SyntaxError:\tUn\u0007expected   tok\u007fen  \r\nsecond line"],
  });
  expect(sanitized.ok).toBe(false);
  expect(sanitized.reason).toBe(
    "G9: base failure is not a completed behavior assertion (test/diag.test.ts): SyntaxError: Unexpected token [hint: runtime error instead of AssertionError]",
  );

  const bareCr = await runCase({
    ancestorTitles: [],
    title: "diag",
    fullName: "diag",
    status: "failed",
    failureMessages: ["RangeError: first\rsecond"],
  });
  expect(bareCr.ok).toBe(false);
  expect(bareCr.reason).toBe(
    "G9: base failure is not a completed behavior assertion (test/diag.test.ts): RangeError: first [hint: runtime error instead of AssertionError]",
  );

  const exact160 = `Error: ${"a".repeat(153)}`;
  const atLimit = await runCase({
    ancestorTitles: [],
    title: "diag",
    fullName: "diag",
    status: "failed",
    failureMessages: [exact160],
  });
  expect(atLimit.ok).toBe(false);
  expect(atLimit.reason).toBe(
    `G9: base failure is not a completed behavior assertion (test/diag.test.ts): ${exact160} [hint: runtime error instead of AssertionError]`,
  );

  const over160 = `Error: ${"b".repeat(154)}`;
  const truncated = await runCase({
    ancestorTitles: [],
    title: "diag",
    fullName: "diag",
    status: "failed",
    failureMessages: [over160],
  });
  expect(truncated.ok).toBe(false);
  expect(truncated.reason).toBe(
    `G9: base failure is not a completed behavior assertion (test/diag.test.ts): Error: ${"b".repeat(150)}... [hint: runtime error instead of AssertionError]`,
  );

  const mixed = await runCase({
    ancestorTitles: [],
    title: "diag",
    fullName: "diag",
    status: "failed",
    failureMessages: ["AssertionError: expected 1 to be 2", "ReferenceError: helper is not defined\n    at line"],
  });
  expect(mixed.ok).toBe(false);
  expect(mixed.reason).toBe(
    "G9: base failure is not a completed behavior assertion (test/diag.test.ts): ReferenceError: helper is not defined [hint: AssertionError mixed with non-assertion failure]",
  );

  const multiRuntime = await runCase({
    ancestorTitles: [],
    title: "diag",
    fullName: "diag",
    status: "failed",
    failureMessages: [
      "TypeError: (0 , __vite_ssr_import_0__.x) is not a function",
      "TypeError: (0 , __vite_ssr_import_0__.y) is not a function",
    ],
  });
  expect(multiRuntime.ok).toBe(false);
  expect(multiRuntime.reason).toBe(
    "G9: base failure is not a completed behavior assertion (test/diag.test.ts): TypeError: (0 , __vite_ssr_import_0__.x) is not a function [hint: multiple non-assertion failures (2)]",
  );

  const nonString = await runCase({
    ancestorTitles: [],
    title: "diag",
    fullName: "diag",
    status: "failed",
    failureMessages: ["AssertionError: x", 123],
  });
  expect(nonString.ok).toBe(false);
  expect(nonString.reason).toBe(
    'G9: base failure is not a completed behavior assertion (test/diag.test.ts): non-string failure message [hint: expected string failureMessages starting with "AssertionError:"]',
  );

  const emptyMsgs = await runCase({
    ancestorTitles: [],
    title: "diag",
    fullName: "diag",
    status: "failed",
    failureMessages: [],
  });
  expect(emptyMsgs.ok).toBe(false);
  expect(emptyMsgs.reason).toBe(
    "G9: base failure is not a completed behavior assertion (test/diag.test.ts): status=failed (no failure messages) [hint: failed test reported no AssertionError messages]",
  );

  const blankMsg = await runCase({
    ancestorTitles: [],
    title: "diag",
    fullName: "diag",
    status: "failed",
    failureMessages: ["   \n\u0000"],
  });
  expect(blankMsg.ok).toBe(false);
  expect(blankMsg.reason).toBe(
    "G9: base failure is not a completed behavior assertion (test/diag.test.ts): status=failed [hint: runtime error instead of AssertionError]",
  );

  const passedWithMsg = await runCase({
    ancestorTitles: [],
    title: "diag",
    fullName: "diag",
    status: "passed",
    failureMessages: ["AssertionError: x"],
  });
  expect(passedWithMsg.ok).toBe(false);
  expect(passedWithMsg.reason).toBe(
    "G9: base failure is not a completed behavior assertion (test/diag.test.ts): status=passed [hint: expected failed status with AssertionError messages]",
  );

  const blankStatus = await runCase({
    ancestorTitles: [],
    title: "diag",
    fullName: "diag",
    status: "   ",
    failureMessages: [],
  });
  expect(blankStatus.ok).toBe(false);
  expect(blankStatus.reason).toBe(
    "G9: base failure is not a completed behavior assertion (test/diag.test.ts): status=<empty> [hint: expected failed status with AssertionError messages]",
  );

  const nonStringStatus = await runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: makeConfig(),
    changedFiles: [testFile],
    baseTree: new Map(),
    candidateTree: new Map([[testFile, regular]]),
    env: {},
    host: responderHost([
      ...gitSnapshotRows(),
      [
        (call) => call.program === "pnpm" && call.args.includes("vitest"),
        (call) => {
          const outIdx = call.args.indexOf("--outputFile");
          const reportPath = call.args[outIdx + 1];
          const completionPath = call.env?.SUPERMAN_REPLAY_COMPLETION ?? "";
          const abs = join(call.cwd ?? "", testFile);
          writeFileSync(
            reportPath,
            JSON.stringify({
              numTotalTestSuites: 1,
              numPassedTestSuites: 0,
              numFailedTestSuites: 1,
              numPendingTestSuites: 0,
              numTotalTests: 1,
              numPassedTests: 0,
              numFailedTests: 1,
              numPendingTests: 0,
              numTodoTests: 0,
              success: false,
              testResults: [
                {
                  name: abs,
                  status: "failed",
                  message: "",
                  assertionResults: [
                    { ancestorTitles: [], title: "diag", fullName: "diag", status: 42, failureMessages: [] },
                  ],
                },
              ],
            }),
          );
          writeFileSync(
            completionPath,
            JSON.stringify({
              schema: 1,
              modules: 1,
              tests: [{ file: abs, fullName: "diag", status: "failed" }],
              suiteErrors: 0,
              unhandledErrors: 0,
              hookFailures: 0,
              unfinishedHooks: 0,
              reason: "failed",
            }),
          );
          return { status: 1, stdout: `JSON report written to ${reportPath}\n`, stderr: "" };
        },
      ],
    ]).host,
  });
  expect(nonStringStatus.ok).toBe(false);
  expect(nonStringStatus.reason).toBe(
    "G9: base failure is not a completed behavior assertion (test/diag.test.ts): status=unknown [hint: expected failed status with AssertionError messages]",
  );

  const candErr = await runCase(
    {
      ancestorTitles: [],
      title: "diag",
      fullName: "diag",
      status: "failed",
      failureMessages: ["TypeError: (0 , __vite_ssr_import_0__.fn) is not a function"],
    },
    true,
  );
  expect(candErr.ok).toBe(false);
  expect(candErr.behaviorReplay?.candidateOutcome.status).toBe("blocked");
  expect(candErr.reason).toBe(
    "G9: candidate failure is not a completed behavior assertion (test/diag.test.ts): TypeError: (0 , __vite_ssr_import_0__.fn) is not a function [hint: runtime error instead of AssertionError]",
  );
});

test("runBehaviorReplay enriches file-level setup, import, transform, and empty assertionResults diagnostics", async () => {
  const testFile = "test/diag.test.ts";
  const regular = `100644 blob ${"1".repeat(40)}`;
  const runFileCase = async (fileEntry: Record<string, unknown>) =>
    runBehaviorReplay({
      cwd: "/repo",
      baseSha: BASE,
      candidateSha: CANDIDATE,
      config: makeConfig(),
      changedFiles: [testFile],
      baseTree: new Map(),
      candidateTree: new Map([[testFile, regular]]),
      env: {},
      host: responderHost([
        ...gitSnapshotRows(),
        [
          (call) => call.program === "pnpm" && call.args.includes("vitest"),
          (call) => {
            const outIdx = call.args.indexOf("--outputFile");
            const reportPath = call.args[outIdx + 1];
            const completionPath = call.env?.SUPERMAN_REPLAY_COMPLETION ?? "";
            const cwd = call.cwd ?? "";
            const resolvedEntry = {
              ...fileEntry,
              name: String(fileEntry.name).replace("$CWD", cwd),
            };
            writeFileSync(
              reportPath,
              JSON.stringify({
                numTotalTestSuites: 1,
                numPassedTestSuites: 0,
                numFailedTestSuites: 1,
                numPendingTestSuites: 0,
                numTotalTests: 0,
                numPassedTests: 0,
                numFailedTests: 0,
                numPendingTests: 0,
                numTodoTests: 0,
                success: false,
                testResults: [resolvedEntry],
              }),
            );
            writeFileSync(
              completionPath,
              JSON.stringify({
                schema: 1,
                modules: 1,
                tests: [],
                suiteErrors: 1,
                unhandledErrors: 0,
                hookFailures: 0,
                unfinishedHooks: 0,
                reason: "failed",
              }),
            );
            return { status: 1, stdout: `JSON report written to ${reportPath}\n`, stderr: "" };
          },
        ],
      ]).host,
    });

  const syntaxErr = await runFileCase({
    name: `$CWD/${testFile}`,
    status: "failed",
    message: "SyntaxError: Unexpected token (3:10)\n  at transform",
    assertionResults: [],
  });
  expect(syntaxErr.ok).toBe(false);
  expect(syntaxErr.reason).toBe(
    "G9: base setup/import failure or unknown test file (test/diag.test.ts): SyntaxError: Unexpected token (3:10) [hint: file-level import/transform/setup error]",
  );

  const blankMessage = await runFileCase({
    name: `$CWD/${testFile}`,
    status: "failed",
    message: "  \n\u0000",
    assertionResults: [],
  });
  expect(blankMessage.ok).toBe(false);
  expect(blankMessage.reason).toBe(
    "G9: base setup/import failure or unknown test file (test/diag.test.ts): blank file message [hint: file-level import/transform/setup error]",
  );

  const emptyAssertions = await runFileCase({
    name: `$CWD/${testFile}`,
    status: "failed",
    message: "",
    assertionResults: [],
  });
  expect(emptyAssertions.ok).toBe(false);
  expect(emptyAssertions.reason).toBe(
    "G9: base setup/import failure or unknown test file (test/diag.test.ts): status=failed, no assertionResults [hint: test file produced no completed assertions]",
  );

  const emptyStatus = await runFileCase({
    name: `$CWD/${testFile}`,
    status: "",
    message: "",
    assertionResults: [],
  });
  expect(emptyStatus.ok).toBe(false);
  expect(emptyStatus.reason).toBe(
    "G9: base setup/import failure or unknown test file (test/diag.test.ts): status=<empty>, no assertionResults [hint: test file produced no completed assertions]",
  );

  const nonStringFileStatus = await runFileCase({
    name: `$CWD/${testFile}`,
    status: 99,
    message: "",
    assertionResults: [],
  });
  expect(nonStringFileStatus.ok).toBe(false);
  expect(nonStringFileStatus.reason).toBe(
    "G9: base setup/import failure or unknown test file (test/diag.test.ts): status=unknown, no assertionResults [hint: test file produced no completed assertions]",
  );

  const unknownFile = await runFileCase({
    name: "$CWD/test/other.test.ts",
    status: "failed",
    message: "",
    assertionResults: [
      {
        ancestorTitles: [],
        title: "t",
        fullName: "t",
        status: "failed",
        failureMessages: ["AssertionError: x"],
      },
    ],
  });
  expect(unknownFile.ok).toBe(false);
  expect(unknownFile.reason).toBe(
    "G9: base setup/import failure or unknown test file (test/other.test.ts): unexpected test file [hint: reported test file is not in changed tests]",
  );
});

test("runBehaviorReplay and runRefactorReplay isolate snapshot node_modules per entry so .vite writes never leak to repo", async () => {
  const storeRoot = mkdtempSync(join(tmpdir(), "superman-g9-nm-store-"));
  directories.push(storeRoot);
  const sourceNm = join(storeRoot, "node_modules");
  mkdirSync(join(sourceNm, ".pnpm", "demo-pkg@1.0.0", "node_modules", "demo-pkg"), { recursive: true });
  mkdirSync(join(sourceNm, "@scope", "pkg"), { recursive: true });
  mkdirSync(join(sourceNm, ".bin"), { recursive: true });
  mkdirSync(join(sourceNm, ".vitest-cache"), { recursive: true });
  writeFileSync(join(sourceNm, ".pnpm", "demo-pkg@1.0.0", "node_modules", "demo-pkg", "index.js"), "export {};\n");
  writeFileSync(join(sourceNm, ".modules.yaml"), "layoutVersion: 5\n");
  writeFileSync(join(sourceNm, ".vitest-cache", "old.json"), "{}\n");
  symlinkSync(join(".pnpm", "demo-pkg@1.0.0", "node_modules", "demo-pkg"), join(sourceNm, "demo-pkg"));
  symlinkSync(join(".pnpm", "missing@1.0.0", "node_modules", "missing"), join(sourceNm, "broken-pkg"));
  symlinkSync(join("..", ".pnpm", "missing@1.0.0", "cli.js"), join(sourceNm, ".bin", "broken-cli"));

  const repo = initRepo("superman-g9-nm-iso-");
  directories.push(repo);
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "test"), { recursive: true });
  symlinkSync(sourceNm, join(repo, "node_modules"), "dir");

  writeFileSync(join(repo, "src", "val.ts"), "export const val = 1;\n");
  git(repo, "add", "src/val.ts");
  git(repo, "commit", "-qm", "base");
  const baseSha = git(repo, "rev-parse", "HEAD");

  writeFileSync(join(repo, "src", "val.ts"), "export const val = 2;\n");
  writeFileSync(join(repo, "test", "val.test.ts"), "export const t = true;\n");
  git(repo, "add", "src/val.ts", "test/val.test.ts");
  git(repo, "commit", "-qm", "candidate");
  const candidateSha = git(repo, "rev-parse", "HEAD");

  const realSourceNm = realpathSync(sourceNm);
  const checkIsolationLines = [
    'import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "const cwd = process.cwd();",
    'const snapNm = join(cwd, "node_modules");',
    `const sourceNm = ${JSON.stringify(realSourceNm)};`,
    'if (!lstatSync(snapNm).isDirectory() || lstatSync(snapNm).isSymbolicLink()) { console.error("node_modules is not an isolated directory"); process.exit(2); }',
    'if (readlinkSync(join(snapNm, "demo-pkg")) !== realpathSync(join(sourceNm, "demo-pkg"))) { console.error("demo-pkg mismatch"); process.exit(2); }',
    'if (readlinkSync(join(snapNm, "@scope")) !== realpathSync(join(sourceNm, "@scope"))) { console.error("@scope mismatch"); process.exit(2); }',
    'if (readlinkSync(join(snapNm, ".pnpm")) !== realpathSync(join(sourceNm, ".pnpm"))) { console.error(".pnpm mismatch"); process.exit(2); }',
    'if (readdirSync(snapNm).includes("broken-pkg") || existsSync(join(snapNm, ".modules.yaml")) || existsSync(join(snapNm, ".vitest-cache"))) { console.error("leaked hidden or dangling entry"); process.exit(2); }',
    'const snapBin = join(snapNm, ".bin");',
    'if (!lstatSync(snapBin).isDirectory() || lstatSync(snapBin).isSymbolicLink() || readdirSync(snapBin).includes("broken-cli")) { console.error(".bin isolation failed"); process.exit(2); }',
    'mkdirSync(join(snapNm, ".vite"), { recursive: true });',
    'writeFileSync(join(snapNm, ".vite", "cache.json"), "{}");',
  ];

  const fakeVitest = [
    "#!/usr/bin/env node",
    ...checkIsolationLines,
    "const args = process.argv.slice(2);",
    'const out = args[args.indexOf("--outputFile") + 1];',
    "const comp = process.env.SUPERMAN_REPLAY_COMPLETION;",
    'const isCandidate = readFileSync(join(cwd, "src", "val.ts"), "utf8").includes("= 2");',
    'const testPath = join(cwd, "test", "val.test.ts");',
    'const status = isCandidate ? "passed" : "failed";',
    "writeFileSync(out, JSON.stringify({",
    "  numTotalTestSuites: 1, numPassedTestSuites: isCandidate ? 1 : 0, numFailedTestSuites: isCandidate ? 0 : 1, numPendingTestSuites: 0,",
    "  numTotalTests: 1, numPassedTests: isCandidate ? 1 : 0, numFailedTests: isCandidate ? 0 : 1, numPendingTests: 0, numTodoTests: 0,",
    '  snapshot: {}, startTime: 1, success: isCandidate, testResults: [{ name: testPath, status, message: "", assertionResults: [{ ancestorTitles: [], title: "val", fullName: "val", status, failureMessages: isCandidate ? [] : ["AssertionError: expected 1 to be 2"] }] }],',
    "}));",
    'writeFileSync(comp, JSON.stringify({ schema: 1, modules: 1, tests: [{ file: testPath, fullName: "val", status }], suiteErrors: 0, unhandledErrors: 0, hookFailures: 0, unfinishedHooks: 0, reason: isCandidate ? "passed" : "failed" }));',
    'process.stdout.write("JSON report written to " + out + "\\n");',
    "process.exit(isCandidate ? 0 : 1);",
    "",
  ].join("\n");
  writeFileSync(join(sourceNm, ".bin", "vitest"), fakeVitest, { mode: 0o755 });

  const fakeRefactorRunner = ["#!/usr/bin/env node", ...checkIsolationLines, "process.exit(0);", ""].join("\n");
  writeFileSync(join(sourceNm, ".bin", "check-iso"), fakeRefactorRunner, { mode: 0o755 });

  const beh = await runBehaviorReplay({
    cwd: repo,
    baseSha,
    candidateSha,
    config: makeConfig({ test: ["vitest", "run"] }),
    changedFiles: ["src/val.ts", "test/val.test.ts"],
    host: nodeHost(),
  });
  expect(beh.ok, beh.reason).toBe(true);
  expect(existsSync(join(sourceNm, ".vite"))).toBe(false);
  expect(readlinkSync(join(sourceNm, "demo-pkg"))).toBe(join(".pnpm", "demo-pkg@1.0.0", "node_modules", "demo-pkg"));

  const ref = await runRefactorReplay({
    cwd: repo,
    baseSha,
    candidateSha,
    config: makeConfig({ test: ["check-iso"] }),
    host: nodeHost(),
  });
  expect(ref.ok, ref.reason).toBe(true);
  expect(existsSync(join(sourceNm, ".vite"))).toBe(false);
});
