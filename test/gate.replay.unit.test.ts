import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { asConfig } from "../src/config.ts";
import { type BehaviorReplayInput, type BehaviorReplayResult, runBehaviorReplay } from "../src/gates/replay.ts";
import { type Call, type Reply, type Row, responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 150_000, hookTimeout: 150_000 });

const BASE = "a".repeat(40);
const CANDIDATE = "b".repeat(40);
const TEST_FILE = "test/sym.test.ts";
const REGULAR = `100644 blob ${"1".repeat(40)}`;
const SYMLINK = `120000 blob ${"1".repeat(40)}`;
const MISSING_CALL = "TypeError: (0 , __vite_ssr_import_0__.missingFn) is not a function";
const MISSING_FILE = `Cannot find module '../src/newMod.ts' imported from '${TEST_FILE}'`;
const UNCONFIRMED = "G9: failure is not a compiler-confirmed missing product symbol or module";

const noExport = (place = "(1,1)") =>
  `${TEST_FILE}${place}: error TS2305: Module '"../src/newMod.ts"' has no exported member 'missingFn'.`;
const noModule = (place = "(1,1)") =>
  `${TEST_FILE}${place}: error TS2307: Cannot find module '../src/newMod.ts' or its corresponding type declarations.`;

const CONFIG = asConfig({
  forge: { kind: "github", repo: "owner/name", baseBranch: "main", requiredChecks: [] },
  paths: { tests: ["test/**/*.test.ts"], testSupport: ["test/**"] },
  gates: { typecheck: ["pnpm", "exec", "tsrs"], lint: ["pnpm"], test: ["pnpm", "exec", "vitest", "run"] },
});

type BaseFailure = { callError?: string; loadError?: string };

function vitestReply(call: Call, failure: BaseFailure | undefined): Reply {
  const status = failure ? "failed" : "passed";
  const cases = failure?.loadError
    ? []
    : [
        {
          ancestorTitles: [],
          title: "t",
          fullName: "t",
          status,
          failureMessages: failure?.callError ? [failure.callError] : [],
        },
      ];
  const failed = failure ? cases.length : 0;
  const reportPath = call.args[call.args.indexOf("--outputFile") + 1];
  const name = join(call.cwd ?? "", TEST_FILE);
  writeFileSync(
    reportPath,
    JSON.stringify({
      numTotalTestSuites: 1,
      numPassedTestSuites: failure ? 0 : 1,
      numFailedTestSuites: failure ? 1 : 0,
      numPendingTestSuites: 0,
      numTotalTests: cases.length,
      numPassedTests: cases.length - failed,
      numFailedTests: failed,
      numPendingTests: 0,
      numTodoTests: 0,
      success: !failure,
      testResults: [{ name, status, message: failure?.loadError ?? "", assertionResults: cases }],
    }),
  );
  writeFileSync(
    call.env?.SUPERMAN_REPLAY_COMPLETION ?? "",
    JSON.stringify({
      schema: 1,
      modules: 1,
      tests: cases.map((entry) => ({ file: name, fullName: entry.fullName, status })),
      suiteErrors: failure?.loadError ? 1 : 0,
      unhandledErrors: 0,
      hookFailures: 0,
      unfinishedHooks: 0,
      reason: status,
    }),
  );
  return { status: failure ? 1 : 0, stdout: `JSON report written to ${reportPath}\n` };
}

async function replay(
  options: BaseFailure & { diagnostics?: string } & Partial<BehaviorReplayInput> = {},
  rows: readonly Row[] = [],
): Promise<BehaviorReplayResult> {
  const { callError = MISSING_CALL, loadError, diagnostics = noExport(), ...input } = options;
  const baseFailure = loadError ? { loadError } : { callError };
  const inBase = (call: Call) => call.cwd?.endsWith("/base") === true;
  const { host } = responderHost([
    ...rows,
    [(call) => call.args.includes("ls-tree"), { status: 1 }],
    [(call) => call.program === "git", { status: 0 }],
    [(call) => call.args.includes("vitest"), (call) => vitestReply(call, inBase(call) ? baseFailure : undefined)],
    [
      (call) => call.args.includes("tsrs"),
      (call) => (inBase(call) ? { status: 2, stdout: `${diagnostics}\n` } : { status: 0 }),
    ],
  ]);
  return runBehaviorReplay({
    cwd: "/repo",
    baseSha: BASE,
    candidateSha: CANDIDATE,
    config: CONFIG,
    changedFiles: ["src/newMod.ts", TEST_FILE],
    baseTree: new Map(),
    candidateTree: new Map([
      ["src/newMod.ts", REGULAR],
      [TEST_FILE, REGULAR],
    ]),
    host,
    env: {},
    ...input,
  });
}

const classificationOrReason = (result: BehaviorReplayResult) =>
  result.behaviorReplay?.baseOutcome.classification ?? result.reason;

test.each([
  [MISSING_CALL, noExport()],
  [`${MISSING_CALL}\n    at ${TEST_FILE}:4:1`, noExport("(12,34)")],
  ["TypeError: (0 , __vite_ssr_import_10__.missingFn) is not a function", noExport()],
])("a call of a missing export that the compiler confirms is feature-red: %j", async (callError, diagnostics) => {
  expect(classificationOrReason(await replay({ callError, diagnostics }))).toBe("missing-symbol");
});

test("a failure with text before the missing call is not a missing export", async () => {
  expect(classificationOrReason(await replay({ callError: `Error: ${MISSING_CALL}` }))).toMatch(
    /^G9: base failure is not a completed/u,
  );
});

test.each([`${noExport()}\nnote ${noExport("(2,1)")}`, `${noExport()}\n${noExport("(2,1)")} Did you mean 'other'?`])(
  "a missing-export diagnostic with text around it confirms nothing: %j",
  async (diagnostics) => {
    expect(classificationOrReason(await replay({ diagnostics }))).toBe(UNCONFIRMED);
  },
);

test.each([noModule(), noModule("(12,34)")])(
  "a missing file that the compiler confirms is feature-red: %j",
  async (diagnostics) => {
    expect(classificationOrReason(await replay({ loadError: MISSING_FILE, diagnostics }))).toBe("missing-module");
  },
);

test("a failure with text before the missing file is a setup failure", async () => {
  expect(
    classificationOrReason(await replay({ loadError: `Error: ${MISSING_FILE}`, diagnostics: noModule() })),
  ).toMatch(/setup\/import failure/u);
});

test.each([`${noModule()}\nnote ${noModule("(2,1)")}`, `${noModule()}\n${noModule("(2,1)")} See the log`])(
  "a missing-file diagnostic with text around it confirms nothing: %j",
  async (diagnostics) => {
    expect(classificationOrReason(await replay({ loadError: MISSING_FILE, diagnostics }))).toBe(UNCONFIRMED);
  },
);

const listed = (record: string): Row => [(call) => call.args.includes("ls-tree"), { stdout: `${record}\0` }];

test.each([`x${REGULAR}`, `${REGULAR}x`])(
  "a given tree record with text around it is read from Git instead: %j",
  async (record) => {
    const candidateTree = new Map([[TEST_FILE, record]]);
    const result = await replay({ candidateTree }, [listed(`${SYMLINK}\t${TEST_FILE}`)]);
    expect(result.reason).toBe(`G9: test-support inputs must be regular files: ${TEST_FILE}`);
  },
);

test("trees that are not given are read from Git", async () => {
  const rows = [listed(`${REGULAR}\t${TEST_FILE}`)];
  const result = await replay({ baseTree: undefined, candidateTree: undefined }, rows);
  expect(classificationOrReason(result)).toBe("missing-symbol");
});

test.each([`x${REGULAR}\t${TEST_FILE}`, `${REGULAR}\ttest/a\nb.test.ts`])(
  "a Git tree record that cannot be read whole refuses the tree: %j",
  async (record) => {
    const result = await replay({ baseTree: undefined }, [listed(record)]);
    expect(result.reason).toBe("G9: cannot read base tree");
  },
);
