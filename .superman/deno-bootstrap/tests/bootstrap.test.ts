// Public process suite for the operational Deno root's gate, replay, quality
// and helper boundary.
//
// The suite is Node-hosted on purpose: it drives the pinned Deno runtime as a
// child over isolated `mkdtempSync` fixtures; nothing is written into the
// repository tree.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertReplayTimeouts,
  fixture,
  fixtureEnvironment,
  forgeRunEnv,
  interceptPnpm,
  missingSymbol,
  REPLAY_CHILD_TIMEOUT,
  runOwned,
} from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, DENO_PERMISSIONS } from "../exec.ts";
import { parseNodeVersion, REPLAY_TIMEOUT_MS } from "../replay.ts";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const denoRoot = join(repository, ".superman/deno-bootstrap");
const isolated = fixtureEnvironment();

/** The explicit runtime identity. An implicit PATH lookup is not a launch. */
function explicitDeno(): string {
  const binary = process.env.SUPERMAN_DENO_BIN;
  if (!binary) throw new Error("explicit Deno path is required");
  if (binary === process.execPath) throw new Error("Node is not a Deno launch fallback");
  return binary;
}

/**
 * The reviewed permission profile of the collector and the gates.
 *
 * The grants are explicit classes, never a blanket grant, and the ambient
 * configuration and dependency discovery are neutralized. The profile is the
 * operational one the exec seam declares, so the harness and the module it
 * drives grant exactly the same capabilities.
 */
function denoProfile(): string[] {
  return [...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS];
}

/** The environment the fixture's own tools are found through. */
function fixtureEnv(root: string, branch: string, extra: Record<string, string | undefined> = {}) {
  return {
    ...isolated,
    PATH: `${join(root, ".tools")}${delimiter}${isolated.PATH}`,
    HEAD_REF: branch,
    // The test runner's own context is not part of the environment the gate
    // runs in: a child that inherits it reports as a test child instead of
    // running the case, and the declared critical cases would never execute.
    NODE_TEST_CONTEXT: undefined,
    ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
    ...extra,
  };
}

/** The sibling's own raw-gates entry point. */
const siblingEntry = join(denoRoot, "raw-gates.ts");

/** What one run of the Deno sibling needs. */
type DenoRun = {
  /** The entry the sibling runs: its own, or a copy of its own. */
  entry?: string;
  /** The gate the run selects. */
  gate: string;
  /** The branch the run is over. */
  branch: string;
  /** The environment the run adds to the fixture's own. */
  extra?: Record<string, string | undefined>;
  /** The arguments the run adds to the gate selection. */
  args?: string[];
  /** What runs before the receipt is read. */
  perturb?: (path: string) => void;
};

/**
 * Run the Deno sibling's raw gates over the fixture.
 *
 * The entry is the sibling's own entry point or a copy of it: a copy's G2
 * checks the copy's own operational graph, which is how a broken graph is
 * reached. The receipt is read before the next run overwrites it, so the Node
 * and the Deno receipts can be compared.
 */
function runDenoGate(repo: { root: string }, run: DenoRun) {
  const receiptPath = join(repo.root, ".git", "receipt-deno.json");
  const result = runOwned(
    explicitDeno(),
    [
      "run",
      ...denoProfile(),
      run.entry ?? siblingEntry,
      "--gate",
      run.gate,
      "--receipt",
      receiptPath,
      ...(run.args ?? []),
    ],
    {
      cwd: repo.root,
      env: fixtureEnv(repo.root, run.branch, run.extra ?? {}),
      encoding: "utf8",
      shell: false,
      timeout: 600_000,
    },
  );
  assert.ifError(result.error);
  // The perturbation runs before the receipt is read, so a guard can prove
  // that the comparison sees the sibling's own receipt.
  run.perturb?.(receiptPath);
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    receipt: existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, "utf8")) : undefined,
  };
}

/** What the Deno operational evaluator observed for a fixture. */
type Observed = {
  status: number | null;
  output: string;
  receipt: Record<string, unknown> | undefined;
};

/** Run the operational Deno raw-gates evaluator over the fixture. */
function observe(
  repo: ReturnType<typeof fixture>,
  gate: string,
  branch: string,
  extra: Record<string, string | undefined> = {},
  perturb?: (path: string) => void,
): Observed {
  return runDenoGate(repo, { gate, branch, extra, perturb });
}

/** What the Deno sibling's G2 records about its own graph check. */
type DenoCheck = {
  runtime?: { executable?: string; version?: string };
  entryPoints?: string[];
  modules?: string[];
  scope?: string;
};

/** One gate result of a receipt. */
function gateResult(receipt: Record<string, unknown> | undefined, index = 0) {
  const results = receipt?.results;
  if (!Array.isArray(results))
    return {} as { gate?: string; status?: string; reason?: string; kind?: string; denoCheck?: DenoCheck };
  return (results[index] ?? {}) as {
    gate?: string;
    status?: string;
    reason?: string;
    kind?: string;
    denoCheck?: DenoCheck;
  };
}

/** A candidate change that fails at the approved base and passes at the head. */
function regression(repo: { write: (file: string, content: string) => void }) {
  repo.write("src/value.ts", "export const value = 1;\n");
  repo.write(
    "test/value.test.ts",
    'import { expect, test } from "vitest"; import { value } from "../src/value.ts"; test("behavior", () => expect(value).toBe(1));\n',
  );
}

test("the Deno replay reads the Node runtime's version the way the runtime reports it", () => {
  assert.equal(parseNodeVersion("v26.5.0\n"), "26.5.0");
  // A version-manager shim can print its own log line on stdout before the
  // version, and the pin check must still read the runtime's own value.
  assert.equal(parseNodeVersion('{"level":"info","msg":"installing node"}\nv26.5.0\n'), "26.5.0");
  assert.equal(parseNodeVersion("v26.5.0\nv26.5.0\n"), "26.5.0");
  assert.throws(() => parseNodeVersion(""), /did not report a version/u);
});

test("the Deno replay executes Vitest with Node's 90-second timeout while keeping tsrs at 20 seconds (decision 61)", (t) => {
  const repo = fixture(t, "ticket/demo-01");
  missingSymbol(repo);
  const head = repo.commit();
  const probeDir = mkdtempSync(join(tmpdir(), "superman-deno-replay-timeout-"));
  t.after(() => rmSync(probeDir, { recursive: true, force: true }));
  const probePath = join(probeDir, "probe.ts");
  const replayUrl = pathToFileURL(join(denoRoot, "replay.ts")).href;
  writeFileSync(
    probePath,
    `import { REPLAY_TIMEOUT_MS, replayBehavior, runOwned } from ${JSON.stringify(replayUrl)};
const observed: { command: string; args: string[]; timeout: number }[] = [];
const evidence: Record<string, unknown> = {};
const tools: Record<string, unknown> = {};
await replayBehavior(
  ${JSON.stringify(repo.root)},
  ${JSON.stringify(repo.baseSha)},
  ${JSON.stringify(head)},
  Deno.env.toObject(),
  evidence,
  tools,
  {
    execute: async (command, args, options) => {
      observed.push({ command, args, timeout: options.timeout });
      return await runOwned(command, args, options);
    },
  },
);
console.log(JSON.stringify({ replayTimeoutMs: REPLAY_TIMEOUT_MS, observed, evidence }));
`,
  );
  const result = runOwned(explicitDeno(), ["run", ...denoProfile(), probePath], {
    cwd: repo.root,
    env: fixtureEnv(repo.root, "ticket/demo-01"),
    encoding: "utf8",
    shell: false,
    timeout: REPLAY_CHILD_TIMEOUT,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  const payload = JSON.parse(result.stdout) as {
    replayTimeoutMs: number;
    observed: { command: string; args: string[]; timeout: number }[];
    evidence: Record<string, unknown>;
  };
  assert.equal(payload.replayTimeoutMs, REPLAY_TIMEOUT_MS);
  assert.equal(REPLAY_TIMEOUT_MS, 90_000);
  assertReplayTimeouts(payload.observed, payload.evidence, payload.replayTimeoutMs);
});

test("the Deno raw gates report spec-kind G9 as n/a", (t) => {
  const repo = fixture(t, "spec/demo");
  repo.commit();
  const observed = observe(repo, "G9", "spec/demo");
  assert.equal(observed.status, 0, observed.output);
  assert.equal(gateResult(observed.receipt).status, "n/a");
  assert.equal(gateResult(observed.receipt).reason, "spec-kind");
  assert.equal(observed.receipt?.verdict, "partial-feedback");
  assert.equal(observed.receipt?.satisfiesFullBar, false);
});

test("the Deno raw gates decide scheduled and dispatched runs by stage, branch, and event", async (t) => {
  // The forge starts the nightly by hand with the dispatch event. The evaluator
  // accepts a dispatched nightly on main as it accepts the scheduled one, and
  // refuses a dispatch reaching the CI stage or a nightly off main. The gate is
  // G9, which a nightly on main records as n/a.
  for (const [scenario, branch, stage, event, expectedStatus, outcome] of [
    ["a scheduled nightly on main", "main", "nightly", "schedule", 0, "nightly on main (no pull request to replay)"],
    [
      "a dispatched nightly on main",
      "main",
      "nightly",
      "workflow_dispatch",
      0,
      "nightly on main (no pull request to replay)",
    ],
    ["a dispatched CI stage", "main", "ci", "workflow_dispatch", 1, "G9: missing CI pull-request identity evidence"],
    [
      "a dispatched nightly off main",
      "ticket/demo-01",
      "nightly",
      "workflow_dispatch",
      1,
      "G9: the nightly stage runs on main, not ticket/demo-01",
    ],
    [
      "a dispatched nightly from a tag named main",
      "refs/tags/main",
      "nightly",
      "workflow_dispatch",
      1,
      "G9: the nightly stage runs on main, not refs/tags/main",
    ],
    [
      "a nightly on a pull-request event",
      "main",
      "nightly",
      "pull_request",
      1,
      "G9: the nightly stage runs on the schedule or workflow_dispatch event",
    ],
  ] as const) {
    await t.test(scenario, (t) => {
      const repo = fixture(t);
      if (branch === "main") repo.git("switch", "--quiet", "main");
      // The nightly compares its head with the main before it.
      repo.commit();
      const extra = forgeRunEnv(repo.root, event, branch);
      const deno = runDenoGate(repo, { gate: "G9", branch, extra, args: ["--stage", stage] });
      assert.equal(deno.status, expectedStatus, deno.output);
      assert.equal(gateResult(deno.receipt).reason, outcome, deno.output);
    });
  }
});

test("the Deno raw gates distinguish pass and missing-tool outcomes", (t) => {
  const repo = fixture(t, "ticket/demo-01");
  repo.commit();
  // Zero failures: the protected-input preflight passes.
  const passed = observe(repo, "G4", "ticket/demo-01");
  assert.equal(passed.status, 0, passed.output);
  assert.equal(gateResult(passed.receipt).status, "pass");
  assert.equal(passed.receipt?.verdict, "partial-feedback");
  // One failure, and the failure kind is the tool-failure distinction.
  const failed = observe(repo, "G11", "ticket/demo-01", {
    TRIVY_BIN: join(repo.root, ".tools", "absent-trivy"),
  });
  assert.equal(failed.status, 1, failed.output);
  assert.equal(gateResult(failed.receipt).status, "fail");
  assert.equal(gateResult(failed.receipt).kind, "missing-tool");
  assert.equal(failed.receipt?.verdict, "fail");
});

test("the Deno raw gates record a complete receipt for every selected gate", (t) => {
  const repo = fixture(t, "ticket/demo-01");
  repo.commit();
  const observed = observe(repo, "G4", "ticket/demo-01");
  assert.equal(observed.status, 0, observed.output);
  const scope = observed.receipt?.scope;
  const results = observed.receipt?.results;
  assert.ok(Array.isArray(scope));
  assert.ok(Array.isArray(results));
  assert.equal(results.length, scope.length);
  assert.equal(observed.receipt?.feedback, "scoped");
  assert.equal(observed.receipt?.satisfiesFullBar, false);
  assert.deepEqual(observed.receipt?.inputIntegrity, { scope: "gate-inputs", status: "pass" });
  assert.equal(typeof observed.receipt?.tools, "object");
  // The run profile binds driver, tools, and policy identities.
  const profile = observed.receipt?.profile as Record<string, string> | undefined;
  assert.ok(profile);
  assert.deepEqual(Object.keys(profile).sort(), ["driver", "policy", "tools"]);
  for (const key of ["driver", "policy", "tools"]) assert.match(profile[key] ?? "", /^[a-f0-9]{64}$/u);
});

test("the Deno replay distinguishes a completed behavior assertion from an approval", (t) => {
  const repo = fixture(t, "ticket/demo-01");
  regression(repo);
  repo.commit();
  const observed = observe(repo, "G9", "ticket/demo-01");
  assert.equal(observed.status, 0, observed.output);
  const replay = observed.receipt?.behaviorReplay as { baseOutcome?: unknown; candidateOutcome?: unknown } | undefined;
  assert.deepEqual(replay?.baseOutcome, {
    status: "fail",
    category: "assertion",
    testsCompleted: 1,
  });
  assert.deepEqual(replay?.candidateOutcome, { status: "pass", testsCompleted: 1 });
});

test("the Deno replay confirms a missing product symbol with the compiler evidence", (t) => {
  const repo = fixture(t, "ticket/demo-01");
  missingSymbol(repo);
  repo.commit();
  const observed = observe(repo, "G9", "ticket/demo-01");
  assert.equal(observed.status, 0, observed.output);
  const replay = observed.receipt?.behaviorReplay as
    | { baseOutcome?: { status?: string; category?: string }; candidateOutcome?: { status?: string } }
    | undefined;
  assert.equal(replay?.baseOutcome?.status, "fail");
  assert.equal(replay?.baseOutcome?.category, "missing-symbol");
  assert.equal(replay?.candidateOutcome?.status, "pass");
});

test("the Deno replay reads a brought ticket's Kind from the head", (t) => {
  // No ticket 02 is on the approved base, so the PR brings it (spec §5.4).
  const repo = fixture(t, "ticket/demo-02");
  repo.write(".scratch/demo/issues/02-fix.md", "# 02: Fix\n\n**Kind:** behavior\n");
  regression(repo);
  repo.commit();
  const observed = observe(repo, "G9", "ticket/demo-02");
  assert.equal(observed.status, 0, observed.output);
  assert.equal(gateResult(observed.receipt).status, "pass");
  const replay = observed.receipt?.behaviorReplay as
    | { baseOutcome?: { status?: string; category?: string }; candidateOutcome?: { status?: string } }
    | undefined;
  assert.equal(replay?.baseOutcome?.category, "assertion");
  assert.equal(replay?.candidateOutcome?.status, "pass");
});

test("the Deno replay ignores nested files under issues/ when counting ticket files", (t) => {
  // A knowledge file in a subdirectory of the base's issues is no ticket 02,
  // so G9 replays the brought ticket instead of reporting it n/a.
  const repo = fixture(t, "ticket/demo-02");
  repo.write(".scratch/demo/issues/02-notes/answer.md", "# Notes\n\n**Kind:** knowledge\n");
  repo.git("update-ref", "refs/remotes/origin/main", repo.commit());
  repo.write(".scratch/demo/issues/02-fix.md", "# 02: Fix\n\n**Kind:** behavior\n");
  regression(repo);
  repo.commit();
  const observed = observe(repo, "G9", "ticket/demo-02");
  assert.equal(observed.status, 0, observed.output);
  assert.equal(gateResult(observed.receipt).status, "pass");
  assert.equal(
    (observed.receipt?.behaviorReplay as { baseOutcome?: { category?: string } } | undefined)?.baseOutcome?.category,
    "assertion",
  );
});

test("the Deno replay keeps a brought refactor blocked", (t) => {
  // The head's Kind reaches G9's own refactor refusal. A brought knowledge
  // ticket never gets this far: the policy preflight refuses it.
  const repo = fixture(t, "ticket/demo-02");
  repo.write(".scratch/demo/issues/02-tidy.md", "# 02: Tidy\n\n**Kind:** refactor\n");
  repo.write("src/value.ts", "export const value = 0;\nexport const unchanged = value;\n");
  repo.commit();
  const observed = observe(repo, "G9", "ticket/demo-02");
  assert.equal(observed.status, 1, observed.output);
  assert.equal(gateResult(observed.receipt).status, "fail");
  assert.match(gateResult(observed.receipt).reason ?? "", /^G9: refactor blocked/u);
});

test("the Deno replay counts each Kind line whole", (t) => {
  // An approved-base ticket's first Kind line is valid, and a second one
  // carries more text. G8 reads only the first; G9 counts each Kind line,
  // read whole, and refuses the ticket before any replay.
  const repo = fixture(t, "ticket/demo-01");
  repo.write(
    ".scratch/demo/issues/01-feature.md",
    "# Reviewed ticket\n\n**Kind:** behavior\nKind: knowledge (content only)\n",
  );
  repo.git("update-ref", "refs/remotes/origin/main", repo.commit());
  regression(repo);
  repo.commit();
  const observed = observe(repo, "G9", "ticket/demo-01");
  assert.equal(observed.status, 1, observed.output);
  assert.equal(gateResult(observed.receipt).status, "fail");
  assert.match(gateResult(observed.receipt).reason ?? "", /^G9: missing or unknown ticket Kind/u);
});

test("the test harness reads the actual Deno receipt written on disk", (t) => {
  const repo = fixture(t, "ticket/demo-01");
  repo.commit();
  const diverge = (path: string) => {
    const receipt = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    receipt.feedback = "DIVERGED";
    writeFileSync(path, JSON.stringify(receipt));
  };
  const observed = observe(repo, "G4", "ticket/demo-01", {}, diverge);
  assert.equal(observed.receipt?.feedback, "DIVERGED");
});

/**
 * The version the pinned Deno reports.
 *
 * The gate binds the runtime it runs under, so the expectation is the
 * runtime's own version and not a literal that could drift.
 */
function denoVersion(): string {
  const result = runOwned(explicitDeno(), ["--version"], { encoding: "utf8", shell: false, timeout: 60_000 });
  assert.ifError(result.error);
  return /^deno (\d+\.\d+\.\d+)/mu.exec(result.stdout)?.[1] ?? "";
}

/** The green test the G2 fixture runs: the product source and its test. */
const GREEN_TEST =
  'import { expect, test } from "vitest";\nimport { value } from "../src/value.ts";\ntest("behavior", () => expect(value).toBe(0));\n';

/**
 * A fixture whose Deno root is a copy of the sibling's own.
 *
 * The copy is the sibling's own source root, so the copy's G2 checks the
 * copy's own operational graph. The copy lives outside the fixture's
 * repository, so the fixture stays the committed tree the gate reads.
 */
function denoRootFixture(t: TestContext, prepare?: (copy: string, ci: string) => void) {
  const repo = fixture(t, "ticket/demo-01");
  repo.write("test/value.test.ts", GREEN_TEST);
  repo.commit();
  const directory = mkdtempSync(join(tmpdir(), "superman-deno-root-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const copy = join(directory, "deno-bootstrap");
  const ci = join(directory, "ci");
  cpSync(denoRoot, copy, { recursive: true });
  mkdirSync(ci, { recursive: true });
  cpSync(join(repository, ".superman/ci/tool-assets.json"), join(ci, "tool-assets.json"));
  prepare?.(copy, ci);
  return { repo, copy };
}

test("the Deno sibling's G2 runs the Deno check over the whole operational graph", (t) => {
  // The input that reaches the guard: a G2 run over a green fixture. The
  // outcome it produces: the gate checked the Deno operational graph and
  // reported it, and the receipt names every module the check covered.
  const repo = fixture(t, "ticket/demo-01");
  repo.write("test/value.test.ts", GREEN_TEST);
  repo.commit();
  const observed = runDenoGate(repo, { gate: "G2", branch: "ticket/demo-01" });
  assert.equal(observed.status, 0, observed.output);
  const result = gateResult(observed.receipt);
  assert.equal(result.status, "pass");
  const check = result.denoCheck;
  assert.ok(check, "the G2 result does not report the Deno check");
  // The graph is complete: every operational module of the Deno root is
  // named, and the entry points are the modules no sibling module imports.
  assert.deepEqual(check.modules, [
    "archgate-arm64-build.ts",
    "archgate-linux-arm64-wizard.ts",
    "coverage.ts",
    "direct-gates.ts",
    "evidence.ts",
    "exec.ts",
    "fixture-env.ts",
    "pr-policy.ts",
    "provision-tools.ts",
    "quality.ts",
    "raw-gates.ts",
    "replay.ts",
  ]);
  assert.deepEqual(check.entryPoints, [
    "archgate-arm64-build.ts",
    "archgate-linux-arm64-wizard.ts",
    "coverage.ts",
    "pr-policy.ts",
    "provision-tools.ts",
    "raw-gates.ts",
  ]);
  assert.equal(check.scope, "the whole Deno operational graph");
  // The runtime identity is bound in the receipt, and the pin it was
  // compared against is the one the Deno root itself declares.
  const tools = observed.receipt?.tools as Record<string, { expected?: string; actual?: string; executable?: string }>;
  assert.equal(tools.deno?.expected, denoVersion());
  assert.equal(tools.deno?.actual, denoVersion());
  assert.equal(tools.deno?.executable, explicitDeno());
});

test("a failing Deno check fails the Deno sibling's G2 with the tool's own output", (t) => {
  // The input that reaches the guard: a type error in a module no entry
  // point imports, so only a complete-graph check finds it. The outcome it
  // produces: the gate fails with the checker's own diagnostic.
  const { repo, copy } = denoRootFixture(t, (root) => {
    const replay = join(root, "replay.ts");
    writeFileSync(replay, `${readFileSync(replay, "utf8")}\nexport const broken: string = 42;\n`);
  });
  const observed = runDenoGate(repo, { entry: join(copy, "raw-gates.ts"), gate: "G2", branch: "ticket/demo-01" });
  assert.equal(observed.status, 1, observed.output);
  const result = gateResult(observed.receipt);
  assert.equal(result.status, "fail");
  assert.equal(result.kind, "failed-command", observed.output);
  assert.match(result.reason ?? "", /TS2322/u);
  assert.match(result.reason ?? "", /Type 'number' is not assignable to type 'string'/u);
});

test("the Deno sibling refuses a Deno runtime whose version disagrees with the reviewed pin", (t) => {
  // The input that reaches the guard: tool-assets.json declaring another
  // pinned version. The outcome it produces: the gate refuses the runtime
  // instead of checking the graph under an unreviewed one.
  const { repo, copy } = denoRootFixture(t, (_root, ci) => {
    const assetsPath = join(ci, "tool-assets.json");
    const assets = JSON.parse(readFileSync(assetsPath, "utf8")) as { deno: { version: string } };
    assets.deno.version = "9.9.9";
    writeFileSync(assetsPath, JSON.stringify(assets));
  });
  const observed = runDenoGate(repo, { entry: join(copy, "raw-gates.ts"), gate: "G2", branch: "ticket/demo-01" });
  assert.equal(observed.status, 1, observed.output);
  const result = gateResult(observed.receipt);
  assert.equal(result.status, "fail");
  assert.equal(result.kind, "policy-refusal", observed.output);
  assert.match(result.reason ?? "", /Deno pin expected 9\.9\.9, actual \d+\.\d+\.\d+/u);
});

test("the Deno sibling refuses a Deno root that declares no pinned version", (t) => {
  // The input that reaches the guard: tool-assets.json is gone, so no
  // reviewed pin is declared. The outcome it produces: the gate refuses to
  // guess the pinned version.
  const { repo, copy } = denoRootFixture(t, (_root, ci) => {
    rmSync(join(ci, "tool-assets.json"), { force: true });
  });
  const observed = runDenoGate(repo, { entry: join(copy, "raw-gates.ts"), gate: "G2", branch: "ticket/demo-01" });
  assert.equal(observed.status, 1, observed.output);
  const result = gateResult(observed.receipt);
  assert.equal(result.status, "fail");
  assert.equal(result.kind, "policy-refusal", observed.output);
  assert.match(result.reason ?? "", /tool-assets\.json is missing/u);
});

test("the Deno sibling refuses an invalid pinned Deno version in tool-assets.json", (t) => {
  // The input that reaches the guard: tool-assets.json declaring a malformed
  // Deno version. The outcome it produces: the gate refuses the declaration.
  const { repo, copy } = denoRootFixture(t, (_root, ci) => {
    const assetsPath = join(ci, "tool-assets.json");
    const assets = JSON.parse(readFileSync(assetsPath, "utf8")) as { deno: { version: string } };
    assets.deno.version = "latest";
    writeFileSync(assetsPath, JSON.stringify(assets));
  });
  const observed = runDenoGate(repo, { entry: join(copy, "raw-gates.ts"), gate: "G2", branch: "ticket/demo-01" });
  assert.equal(observed.status, 1, observed.output);
  const result = gateResult(observed.receipt);
  assert.equal(result.status, "fail");
  assert.equal(result.kind, "policy-refusal", observed.output);
  assert.match(result.reason ?? "", /declares no valid pinned Deno version/u);
});

test("the Deno sibling refuses a runtime that is not a Deno", (t) => {
  // The input that reaches the guard: an environment that names a binary
  // which is not a Deno runtime. The outcome it produces: the gate reports
  // the failed identity probe instead of a check it could not run.
  const repo = fixture(t, "ticket/demo-01");
  repo.write("test/value.test.ts", GREEN_TEST);
  repo.commit();
  const observed = runDenoGate(repo, {
    gate: "G2",
    branch: "ticket/demo-01",
    extra: { SUPERMAN_DENO_BIN: process.execPath },
  });
  assert.equal(observed.status, 1, observed.output);
  const result = gateResult(observed.receipt);
  assert.equal(result.status, "fail");
  assert.equal(result.kind, "failed-command", observed.output);
  assert.match(result.reason ?? "", /the Deno runtime did not report a version/u);
});

test("the Deno sibling refuses a missing pinned Deno runtime", (t) => {
  // The input that reaches the guard: an environment that names a Deno
  // binary which is not there. The outcome it produces: the gate reports a
  // missing tool instead of a check it could not run.
  const repo = fixture(t, "ticket/demo-01");
  repo.write("test/value.test.ts", GREEN_TEST);
  repo.commit();
  const observed = runDenoGate(repo, {
    gate: "G2",
    branch: "ticket/demo-01",
    extra: { SUPERMAN_DENO_BIN: join(repo.root, ".tools", "absent-deno") },
  });
  assert.equal(observed.status, 1, observed.output);
  const result = gateResult(observed.receipt);
  assert.equal(result.status, "fail");
  assert.equal(result.kind, "missing-tool");
});

test("the Deno sibling refuses an operational graph it cannot cover", (t) => {
  // The input that reaches the guard: two modules that import each other, so
  // no entry point reaches them. The outcome it produces: the gate refuses
  // the graph instead of checking it in part.
  const { repo, copy } = denoRootFixture(t, (root) => {
    writeFileSync(join(root, "cycle-a.ts"), 'import "./cycle-b.ts";\nexport const a = 1;\n');
    writeFileSync(join(root, "cycle-b.ts"), 'import "./cycle-a.ts";\nexport const b = 1;\n');
  });
  const observed = runDenoGate(repo, { entry: join(copy, "raw-gates.ts"), gate: "G2", branch: "ticket/demo-01" });
  assert.equal(observed.status, 1, observed.output);
  const result = gateResult(observed.receipt);
  assert.equal(result.status, "fail");
  assert.equal(result.kind, "policy-refusal", observed.output);
  assert.match(result.reason ?? "", /the Deno operational graph does not cover cycle-a\.ts, cycle-b\.ts/u);
});

/**
 * A fixture whose approved base carries the given quality policy.
 *
 * The reviewed policy is committed at the approved base, so the gate reads the
 * declared policy from the base tree, exactly as the Node original does.
 */
function qualityFixture(t: TestContext, quality: Record<string, unknown>, extra?: Record<string, string>) {
  const repo = fixture(t, "ticket/demo-01");
  const policy = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8")) as Record<
    string,
    unknown
  >;
  policy.quality = quality;
  repo.write(".superman/ci/bootstrap.json", JSON.stringify(policy));
  for (const [file, content] of Object.entries(extra ?? {})) repo.write(file, content);
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.commit();
  return repo;
}

/** The decision both hosts made for one gate: the status and the failure kind. */
function decisions(receipt: Record<string, unknown> | undefined): { gate?: string; status?: string; kind?: string }[] {
  const results = receipt?.results;
  if (!Array.isArray(results)) return [];
  return results as { gate?: string; status?: string; kind?: string }[];
}

test("the Deno quality gate enforces the reviewed clone floors", (t) => {
  // A lowered clone floor is refused: the reviewed floors never move.
  const lowered = qualityFixture(t, { duplication: { corpus: "src/**/*.ts", minTokens: 20, minLines: 5 } });
  const loweredObserved = observe(lowered, "G5", "ticket/demo-01");
  assert.equal(loweredObserved.status, 1, loweredObserved.output);
  assert.match(loweredObserved.output, /G5: the declared clone floors changed/u);
  assert.equal(decisions(loweredObserved.receipt)[0]?.kind, "policy-refusal");
  assert.equal(decisions(loweredObserved.receipt)[0]?.status, "fail");
  // The reviewed floors are accepted, and the gate moves on to the next
  // decision instead: the same input with the reviewed floors refuses the
  // missing reviewed baseline.
  const reviewed = qualityFixture(t, { duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 } });
  const reviewedObserved = observe(reviewed, "G5", "ticket/demo-01");
  assert.equal(reviewedObserved.status, 1, reviewedObserved.output);
  assert.match(reviewedObserved.output, /G5: reviewed superman\.ratchet\.json is missing/u);
  assert.equal(decisions(reviewedObserved.receipt)[0]?.kind, "policy-refusal");
});

test("the Deno quality gate rejects an invalid proposed baseline over an empty source base", (t) => {
  const repo = qualityFixture(
    t,
    {
      duplication: { corpus: ".superman/ci/value.ts" },
      mutation: { scope: [".superman/ci/value.ts"] },
    },
    {
      ".jscpd.json": readFileSync(join(repository, ".jscpd.json"), "utf8"),
      "stryker.config.json": readFileSync(join(repository, "stryker.config.json"), "utf8"),
      "vitest.config.stryker.ts": readFileSync(join(repository, "vitest.config.stryker.ts"), "utf8"),
      "vitest.config.ts": "export default { test: { include: ['.superman/ci/critical/*.critical.test.ts'] } };\n",
    },
  );
  repo.git("switch", "--quiet", "-c", "spec/demo");
  repo.write(
    ".superman/ci/value.ts",
    `export function value(input: number) {\n${Array.from({ length: 15 }, (_, index) => `  input += ${index + 1};`).join("\n")}\n  return input;\n}\n`,
  );
  repo.write(
    ".superman/ci/critical/value.critical.test.ts",
    "import { test, expect } from 'vitest'; import { value } from '../value.ts'; test('value', () => expect(value(1)).toBe(121));\n",
  );
  repo.write("superman.ratchet.json", "{}\n");
  repo.commit();
  for (const gate of ["G5", "G6"]) {
    const observed = observe(repo, gate, "spec/demo", { HEAD_REF: "spec/demo" });
    assert.equal(observed.status, 1, observed.output);
    assert.match(observed.output, /invalid reviewed superman\.ratchet\.json/u);
    assert.equal(decisions(observed.receipt)[0]?.kind, "policy-refusal");
  }
});

/** The Deno quality baseline the cutover records; the fixture template holds it. */
const twinQualityBaseline = ".superman/deno-bootstrap/quality-baseline.json";

/** The quality policy inputs the sibling's gates require the fixture to hold. */
const twinQualityInputs = {
  ".jscpd.json": readFileSync(join(repository, ".jscpd.json"), "utf8"),
  "stryker.config.json": readFileSync(join(repository, "stryker.config.json"), "utf8"),
  "vitest.config.stryker.ts": readFileSync(join(repository, "vitest.config.stryker.ts"), "utf8"),
  "vitest.config.ts": "export default { test: { include: ['.superman/ci/critical/*.critical.test.ts'] } };\n",
};

test("the Deno sibling's quality gates report n/a until its own baseline is recorded", (t) => {
  // The cutover records the twin's own baseline; until then the twin measures
  // nothing against the reviewed ratchet, which holds the Node evaluator's
  // identity, not the twin's. The fixture's head removes the marker, so the
  // pre-cutover path is what the sibling evaluates. A spec-kind branch may
  // change the protected Deno root the marker sits in.
  const repo = qualityFixture(
    t,
    { duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 } },
    twinQualityInputs,
  );
  repo.git("switch", "--quiet", "-c", "spec/demo");
  repo.git("rm", "--quiet", "--", twinQualityBaseline);
  repo.commit();
  const observed = runDenoGate(repo, { gate: "G5", branch: "spec/demo" });
  assert.equal(observed.status, 0, observed.output);
  const result = gateResult(observed.receipt);
  assert.equal(result.status, "n/a");
  assert.match(result.reason ?? "", /quality-baseline integration is the Deno cutover's \(§17\)/u);
  assert.match(result.reason ?? "", /not yet recorded/u);
});

test("the Deno sibling's G6 n/a still executes the declared critical cases fresh", (t) => {
  // Owner-governed critical cases run before any baseline decision, and the
  // pre-cutover n/a does not skip them.
  const repo = qualityFixture(
    t,
    {
      mutation: {
        critical: [{ id: "live", module: "src/value.ts", case: "test/critical.test.ts", runner: "node-test" }],
      },
    },
    {
      ...twinQualityInputs,
      "test/critical.test.ts":
        'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("the declared critical case passes", () => {\n  assert.equal(1, 1);\n});\n',
    },
  );
  repo.git("switch", "--quiet", "-c", "spec/demo");
  repo.git("rm", "--quiet", "--", twinQualityBaseline);
  repo.commit();
  const observed = runDenoGate(repo, { gate: "G6", branch: "spec/demo" });
  assert.equal(observed.status, 0, observed.output);
  const result = gateResult(observed.receipt);
  assert.equal(result.status, "n/a");
  assert.match(result.reason ?? "", /not yet recorded/u);
  const evidence = (result as { evidence?: { criticalCases?: unknown[] } }).evidence;
  assert.ok(Array.isArray(evidence?.criticalCases) && evidence.criticalCases.length > 0, observed.output);
});

test("the recorded Deno quality baseline restores the sibling's identity refusal", (t) => {
  // With the twin's own baseline recorded (the post-cutover world), a ratchet
  // whose identity matches nothing still refuses; the pre-cutover n/a never
  // swallows that refusal.
  const repo = qualityFixture(
    t,
    { duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 } },
    twinQualityInputs,
  );
  repo.git("switch", "--quiet", "-c", "spec/demo");
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: "0".repeat(64) }),
  );
  repo.commit();
  const observed = runDenoGate(repo, { gate: "G5", branch: "spec/demo" });
  assert.equal(observed.status, 1, observed.output);
  assert.match(observed.output, /forged qualityInputsHash/u);
});

test("the Deno quality gate enforces declared critical-case policy and fresh execution", (t) => {
  // A declared critical case must declare its runner.
  const runnerless = qualityFixture(t, {
    mutation: { critical: [{ id: "absent", module: "src/value.ts", case: "test/value.test.ts" }] },
  });
  const runnerlessObserved = observe(runnerless, "G6", "ticket/demo-01");
  assert.equal(runnerlessObserved.status, 1, runnerlessObserved.output);
  assert.match(runnerlessObserved.output, /G6: declared critical case absent must declare its runner/u);
  assert.equal(decisions(runnerlessObserved.receipt)[0]?.kind, "policy-refusal");
  // A critical module the candidate deleted fails: it is a missing module,
  // not a surviving one.
  const deleted = qualityFixture(t, {
    mutation: { critical: [{ id: "gone", module: "src/gone.ts", case: "test/gone.test.ts", runner: "node-test" }] },
  });
  const deletedObserved = observe(deleted, "G6", "ticket/demo-01");
  assert.equal(deletedObserved.status, 1, deletedObserved.output);
  assert.match(deletedObserved.output, /G6: missing critical module src\/gone\.ts/u);
  assert.equal(decisions(deletedObserved.receipt)[0]?.kind, "skipped-required-work");
  // A declared critical case executes fresh with its declared runner, and a
  // failing case blocks.
  const failing = qualityFixture(
    t,
    {
      mutation: {
        critical: [{ id: "live", module: "src/value.ts", case: "test/critical.test.ts", runner: "node-test" }],
      },
    },
    {
      "test/critical.test.ts":
        'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("the declared critical case fails", () => {\n  assert.equal(1, 2);\n});\n',
    },
  );
  const failingObserved = observe(failing, "G6", "ticket/demo-01");
  assert.equal(failingObserved.status, 1, failingObserved.output);
  assert.match(
    failingObserved.output,
    /G6: declared critical case live failed \(test\/critical\.test\.ts, node-test\)/u,
  );
  assert.equal(decisions(failingObserved.receipt)[0]?.gate, "G6");
  assert.equal(decisions(failingObserved.receipt)[0]?.status, "fail");
  assert.equal(decisions(failingObserved.receipt)[0]?.kind, "failed-command");
});

test("executeCriticalCases routes deno-bootstrap critical cases through their dedicated Vitest config and bootstrap.json points to them", (t) => {
  const repo = qualityFixture(
    t,
    {
      mutation: {
        critical: [
          {
            id: "deno-critical-routing",
            module: ".superman/deno-bootstrap/exec.ts",
            case: ".superman/deno-bootstrap/critical/demo.critical.test.ts",
            runner: "vitest",
          },
        ],
      },
    },
    {
      ...twinQualityInputs,
      "vitest.config.ts":
        'export default { test: { environment: "node", include: ["test/**/*.test.ts", "src/**/*.test.ts"], passWithNoTests: false } };\n',
      ".superman/deno-bootstrap/exec.ts": "export const ok = true;\n",
      ".superman/deno-bootstrap/critical/vitest.config.mjs":
        'export default { test: { environment: "node", include: [".superman/deno-bootstrap/critical/*.critical.test.ts"], passWithNoTests: false } };\n',
      ".superman/deno-bootstrap/critical/demo.critical.test.ts":
        'import { expect, test } from "vitest";\ntest("deno critical config routes this case", () => { expect(1).toBe(1); });\n',
    },
  );
  repo.git("switch", "--quiet", "-c", "spec/demo");
  repo.git("rm", "--quiet", "--", twinQualityBaseline);
  repo.commit();
  const observed = runDenoGate(repo, { gate: "G6", branch: "spec/demo" });
  assert.equal(observed.status, 0, observed.output);
  const result = gateResult(observed.receipt);
  const evidence = (result as { evidence?: { criticalCases?: Array<{ id: string; status: string }> } }).evidence;
  assert.deepEqual(evidence?.criticalCases, [
    {
      id: "deno-critical-routing",
      case: ".superman/deno-bootstrap/critical/demo.critical.test.ts",
      runner: "vitest",
      status: "pass",
    },
  ]);

  const rootVitestConfig = readFileSync(join(repository, "vitest.config.ts"), "utf8");
  assert.equal(
    rootVitestConfig.includes(".superman/ci/critical"),
    false,
    "vitest.config.ts must exclude retired .superman/ci/critical tests",
  );
  const liveBootstrap = JSON.parse(readFileSync(join(repository, ".superman/ci/bootstrap.json"), "utf8")) as {
    quality: { mutation: { critical: Array<{ id: string; module: string; case: string; runner: string }> } };
  };
  assert.equal(liveBootstrap.quality.mutation.critical.length, 8);
  for (const entry of liveBootstrap.quality.mutation.critical) {
    assert.ok(entry.module.startsWith(".superman/deno-bootstrap/"), `critical module not repointed: ${entry.module}`);
    assert.ok(
      entry.case.startsWith(".superman/deno-bootstrap/critical/"),
      `critical case not repointed: ${entry.case}`,
    );
    assert.equal(existsSync(join(repository, entry.module)), true, `missing critical module: ${entry.module}`);
    assert.equal(existsSync(join(repository, entry.case)), true, `missing critical case: ${entry.case}`);
  }
  const pathSafety = liveBootstrap.quality.mutation.critical.find((entry) => entry.id === "path-and-process-safety");
  assert.equal(pathSafety?.module, ".superman/deno-bootstrap/exec.ts");
});

test("the Deno coverage collector refuses a missing and an extra inventory member", (t) => {
  const root = mkdtempSync(join(tmpdir(), "superman-deno-inventory-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // A tree with the collector's own inputs and a copy of the Deno root.
  mkdirSync(join(root, ".superman/ci"), { recursive: true });
  for (const file of [".superman/ci/coverage.json", ".superman/ci/bootstrap.json", "package.json", "pnpm-lock.yaml"])
    cpSync(join(repository, file), join(root, file));
  cpSync(denoRoot, join(root, ".superman/deno-bootstrap"), { recursive: true });
  symlinkSync(join(repository, "node_modules"), join(root, "node_modules"), "dir");
  const git = (...args: string[]) => {
    const result = runOwned("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      env: isolated,
      encoding: "utf8",
      shell: false,
      timeout: 60_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Inventory Fixture");
  git("config", "user.email", "fixture@example.invalid");
  const collect = () =>
    runOwned(explicitDeno(), ["run", ...denoProfile(), join(root, ".superman/deno-bootstrap/coverage.ts")], {
      cwd: root,
      env: fixtureEnv(root, "ticket/demo-01"),
      encoding: "utf8",
      shell: false,
      timeout: 600_000,
    });
  // An extra member in the root is refused by name.
  writeFileSync(join(root, ".superman/deno-bootstrap/extra.ts"), "export const extra = 1;\n");
  git("add", "--all");
  git("commit", "--quiet", "-m", "extra member");
  const extra = collect();
  assert.equal(extra.status, 1, `${extra.stdout}${extra.stderr}`);
  assert.match(
    `${extra.stdout}${extra.stderr}`,
    /Coverage scope does not model source file: \.superman\/deno-bootstrap\/extra\.ts/u,
  );
  // A missing member is refused by name.
  rmSync(join(root, ".superman/deno-bootstrap/extra.ts"));
  rmSync(join(root, ".superman/deno-bootstrap/archgate-linux-arm64-wizard.ts"));
  git("add", "--all");
  git("commit", "--quiet", "-m", "missing member");
  const missing = collect();
  assert.equal(missing.status, 1, `${missing.stdout}${missing.stderr}`);
  assert.match(
    `${missing.stdout}${missing.stderr}`,
    /Coverage Deno inventory is missing a declared member: \.superman\/deno-bootstrap\/archgate-linux-arm64-wizard\.ts/u,
  );
});

const HELPER_DRIVER = `import { provisionTools } from "PROVISION_URL";
import { archgateArm64BuildPlan, runArchgateArm64Build } from "BUILD_URL";
import { readFileSync } from "node:fs";

const root = Deno.env.get("SUPERMAN_DRIVER_ROOT")!;
const archive = Deno.env.get("SUPERMAN_DRIVER_ARCHIVE")!;
const digest = Deno.env.get("SUPERMAN_DRIVER_DIGEST")!;
const version = Deno.env.get("SUPERMAN_DRIVER_VERSION")!;
const report = (value: unknown) => console.log(JSON.stringify(value));

const policy = {
  archgate: {
    version,
    "darwin-arm64": { url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-darwin-arm64.tar.gz", sha256: digest },
  },
};
const authority = { environment: root + "/github-env", path: root + "/github-path" };

try {
  const provisioned = await provisionTools({
    expected: "darwin-arm64",
    platform: "darwin-arm64",
    tools: ["archgate"],
    policy,
    acquire: async () => readFileSync(archive),
    directory: root + "/tools",
    authority,
    env: { PATH: Deno.env.get("PATH") },
  });
  report({ provisioned, environment: readFileSync(authority.environment, "utf8"), path: readFileSync(authority.path, "utf8") });
} catch (error) {
  report({ error: error instanceof Error ? error.message : String(error) });
}

try {
  await provisionTools({
    expected: "darwin-arm64",
    platform: "darwin-arm64",
    tools: ["archgate"],
    policy: {
      archgate: {
        version,
        "darwin-arm64": { url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-darwin-arm64.tar.gz", sha256: "0".repeat(64) },
      },
    },
    acquire: async () => readFileSync(archive),
    directory: root + "/tools-mismatch",
    env: { PATH: Deno.env.get("PATH") },
  });
  report({ mismatch: "accepted" });
} catch (error) {
  report({ mismatch: error instanceof Error ? error.message : String(error) });
}

try {
  // The CI step reads the binary's version and prints it; it does not refuse
  // a version that differs from the declared one, and neither does this port.
  const other = await provisionTools({
    expected: "darwin-arm64",
    platform: "darwin-arm64",
    tools: ["archgate"],
    policy: {
      archgate: {
        version: "9.9.9",
        "darwin-arm64": {
          url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-darwin-arm64.tar.gz",
          sha256: digest,
        },
      },
    },
    acquire: async () => readFileSync(archive),
    directory: root + "/tools-version",
    env: { PATH: Deno.env.get("PATH") },
  });
  report({ otherVersion: other });
} catch (error) {
  report({ otherVersion: error instanceof Error ? error.message : String(error) });
}

try {
  await provisionTools({
    expected: "linux-arm64",
    platform: "linux-arm64",
    tools: ["archgate"],
    policy,
    acquire: async () => readFileSync(archive),
    directory: root + "/tools-missing",
    env: { PATH: Deno.env.get("PATH") },
  });
  report({ missing: "accepted" });
} catch (error) {
  report({ missing: error instanceof Error ? error.message : String(error) });
}

const plan = archgateArm64BuildPlan(root + "/build");
const commands = plan.map((step) => step.command + " " + step.args.join(" "));
try {
  const observed: { command: string; args: string[]; cwd: string | null }[] = [];
  const outcome = await runArchgateArm64Build({
    plan,
    runner: async (command, args, cwd) => {
      const step = plan.find((entry) => entry.command === command && entry.args.join(" ") === args.join(" "));
      observed.push({ command, args, cwd: cwd ?? null });
      return { command, args, status: 0, stdout: step?.stdout ?? step?.contains ?? "", stderr: "" };
    },
    directory: root + "/build",
    digest: "0".repeat(64),
  });
  report({
    build: outcome.version,
    archive: outcome.archive,
    digest: outcome.digest,
    commands: commands.length,
    steps: observed,
  });
} catch (error) {
  report({ build: error instanceof Error ? error.message : String(error) });
}

try {
  await runArchgateArm64Build({
    plan,
    runner: async (command, args) => {
      const step = plan.find((entry) => entry.command === command && entry.args.join(" ") === args.join(" "));
      const stdout =
        step?.stdout === "f65d99f56d02757cca94d53f6d717333770e0170"
          ? "0000000000000000000000000000000000000000"
          : (step?.stdout ?? step?.contains ?? "");
      return { command, args, status: 0, stdout, stderr: "" };
    },
    directory: root + "/build-wrong",
  });
  report({ wrongCommit: "accepted" });
} catch (error) {
  report({ wrongCommit: error instanceof Error ? error.message : String(error) });
}
`;

/**
 * The helper modules are driven under the pinned Deno runtime with fake
 * authority and fake tool fixtures, so no tool is installed, no build runs and
 * nothing is published.
 */
function driveHelpers(): Record<string, unknown>[] {
  const root = mkdtempSync(join(tmpdir(), "superman-deno-helpers-"));
  try {
    const toolDirectory = join(root, "tool");
    mkdirSync(toolDirectory, { recursive: true });
    const binary = join(toolDirectory, "archgate");
    writeFileSync(
      binary,
      `#!${process.execPath}\nconsole.log(process.argv.includes("--version") ? ${JSON.stringify("0.61.0")} : "");\n`,
      { mode: 0o755 },
    );
    const archive = join(root, "archgate.tar.gz");
    const archived = runOwned("tar", ["-czf", archive, "-C", toolDirectory, "archgate"], {
      encoding: "utf8",
      shell: false,
      timeout: 120_000,
    });
    assert.ifError(archived.error);
    assert.equal(archived.status, 0, archived.stderr);
    const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
    const driver = join(root, "driver.ts");
    writeFileSync(
      driver,
      HELPER_DRIVER.replaceAll("PROVISION_URL", `file://${join(denoRoot, "provision-tools.ts")}`).replaceAll(
        "BUILD_URL",
        `file://${join(denoRoot, "archgate-arm64-build.ts")}`,
      ),
    );
    const result = runOwned(explicitDeno(), ["run", ...denoProfile(), driver], {
      cwd: root,
      env: {
        PATH: isolated.PATH,
        HOME: root,
        TMPDIR: root,
        SUPERMAN_DRIVER_ROOT: root,
        SUPERMAN_DRIVER_ARCHIVE: archive,
        ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
        ...(process.env.DENO_DIR ? { DENO_DIR: process.env.DENO_DIR } : {}),
        SUPERMAN_DRIVER_DIGEST: digest,
        SUPERMAN_DRIVER_VERSION: "0.61.0",
      },
      encoding: "utf8",
      shell: false,
      timeout: 120_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    return result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * A tree both collectors can measure.
 *
 * The Deno root is copied in with its own suites replaced by one trivial
 * process test, the Node scope gets one trivial module and test, and the
 * reviewed coverage policy is used with an empty candidate scope. The tree is
 * a temporary root, so neither collector writes into the repository.
 */
function collectorTree(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), "superman-deno-collectors-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".superman/ci"), { recursive: true });
  mkdirSync(join(root, ".scratch/empty"), { recursive: true });
  cpSync(denoRoot, join(root, ".superman/deno-bootstrap"), { recursive: true });
  rmSync(join(root, ".superman/deno-bootstrap/tests"), { recursive: true, force: true });
  mkdirSync(join(root, ".superman/deno-bootstrap/tests"), { recursive: true });
  writeFileSync(
    join(root, ".superman/deno-bootstrap/tests/fixture.test.ts"),
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("the collector fixture measures a process test", () => {\n  assert.equal(1, 1);\n});\n',
  );
  writeFileSync(join(root, ".superman/ci/module.ts"), "export const measured = 1;\n");
  writeFileSync(
    join(root, ".superman/ci/fixture.test.ts"),
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { measured } from "./module.ts";\ntest("the collector fixture measures a process test", () => {\n  assert.equal(measured, 1);\n});\n',
  );
  // The reviewed policy, with the candidate scope emptied: the candidate
  // surface is measured by its own suites and is not part of this comparison.
  const policy = JSON.parse(readFileSync(join(repository, ".superman/ci/coverage.json"), "utf8")) as Record<
    string,
    unknown
  >;
  policy.candidate = { root: ".scratch/empty", patterns: [".scratch/empty/**/*.ts"], members: [], suites: [] };
  writeFileSync(join(root, ".superman/ci/coverage.json"), JSON.stringify(policy));
  cpSync(join(repository, ".superman/ci/bootstrap.json"), join(root, ".superman/ci/bootstrap.json"));
  cpSync(join(repository, "package.json"), join(root, "package.json"));
  symlinkSync(join(repository, "node_modules"), join(root, "node_modules"), "dir");
  // The collectors write their own output directory; it is ignored so that
  // the measured input set does not change under the run.
  writeFileSync(join(root, ".gitignore"), ".superman-ci/\n");
  const git = (...args: string[]) => {
    const result = runOwned("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      env: isolated,
      encoding: "utf8",
      shell: false,
      timeout: 60_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Collector Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("add", "--all");
  git("commit", "--quiet", "-m", "measured tree");
  return root;
}

/**
 * A tree the Deno collector measures above every floor.
 *
 * The measured scope is a narrow directory inside the Deno root: the
 * collector and the modules it imports sit outside the scope, so the
 * measured surface is one module. The scope's own process suite runs that
 * module under the Deno runtime, which is where the native V8 evidence comes
 * from, so the module is measured completely. Every floor is met, so the run
 * is green. The tree is a temporary root, so neither collector writes into
 * the repository.
 */
function passingTree(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), "superman-deno-passing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".superman/ci"), { recursive: true });
  cpSync(denoRoot, join(root, ".superman/deno-bootstrap"), { recursive: true });
  mkdirSync(join(root, ".superman/deno-bootstrap/scope/tests"), { recursive: true });
  writeFileSync(
    join(root, ".superman/deno-bootstrap/scope/measured.ts"),
    "export function measured(value: number): number {\n  return value > 0 ? value : -value;\n}\n\nconsole.log(measured(2), measured(-2));\n",
  );
  writeFileSync(
    join(root, ".superman/deno-bootstrap/scope/tests/measured.test.ts"),
    `import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runOwned } from "../../../ci/raw-fixture.ts";

test("the scope module is exercised completely", () => {
  const deno = process.env.SUPERMAN_DENO_BIN;
  assert.ok(deno, "the pinned Deno is required");
  const scope = dirname(dirname(fileURLToPath(import.meta.url)));
  const result = runOwned(
    deno,
    [
      "run",
      "--no-prompt",
      "--no-config",
      "--no-lock",
      "--no-npm",
      "--no-remote",
      "--allow-read",
      "--allow-write",
      "--allow-env",
      "--allow-run",
      join(scope, "measured.ts"),
    ],
    { cwd: scope, env: { ...process.env }, encoding: "utf8", shell: false, timeout: 600_000 },
  );
  assert.equal(result.status, 0, \`\${result.stdout}\${result.stderr}\`);
});
`,
  );
  for (const file of [
    ".superman/ci/coverage.json",
    ".superman/ci/bootstrap.json",
    ".superman/ci/raw-fixture.ts",
    "package.json",
  ])
    cpSync(join(repository, file), join(root, file));
  // The policy declares the scope, so the collector measures the declared
  // surface: one module its own suite exercises completely.
  const policy = JSON.parse(readFileSync(join(repository, ".superman/ci/coverage.json"), "utf8")) as Record<
    string,
    unknown
  >;
  delete policy.candidate;
  policy.node = [...(policy.node as string[]), ".superman/deno-bootstrap/*.ts"];
  policy.deno = {
    root: ".superman/deno-bootstrap/scope",
    patterns: [".superman/deno-bootstrap/scope/**/*.ts"],
    members: [".superman/deno-bootstrap/scope/measured.ts"],
    collector: ".superman/deno-bootstrap/coverage.ts",
    receipt: ".superman-ci/coverage-deno-*/coverage-receipt.json",
  };
  writeFileSync(join(root, ".superman/ci/coverage.json"), JSON.stringify(policy));
  symlinkSync(join(repository, "node_modules"), join(root, "node_modules"), "dir");
  // The collectors write their own output directory; it is ignored so that
  // the measured input set does not change under the run.
  writeFileSync(join(root, ".gitignore"), ".superman-ci/\n");
  const git = (...args: string[]) => {
    const result = runOwned("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      env: isolated,
      encoding: "utf8",
      shell: false,
      timeout: 60_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Passing Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("add", "--all");
  git("commit", "--quiet", "-m", "measured tree");
  return root;
}

/**
 * Run the Deno collector over a fixture tree and read its receipt.
 *
 * The receipt is the collector's own measurement: the run's status, the
 * output it printed and the receipt it wrote.
 */
function collectDeno(
  root: string,
  args: string[] = [],
): { status: number | null; output: string; receipt?: Record<string, unknown> } {
  const result = runOwned(
    explicitDeno(),
    ["run", ...denoProfile(), join(root, ".superman/deno-bootstrap/coverage.ts"), ...args],
    {
      cwd: root,
      env: fixtureEnv(root, "ticket/demo-01"),
      encoding: "utf8",
      shell: false,
      timeout: 600_000,
    },
  );
  const output = `${result.stdout}${result.stderr}`;
  const directories = existsSync(join(root, ".superman-ci"))
    ? readdirSync(join(root, ".superman-ci")).filter((entry) => entry.startsWith("coverage-deno-"))
    : [];
  const receiptPath = directories.length
    ? join(root, ".superman-ci", directories[directories.length - 1], "coverage-receipt.json")
    : undefined;
  const receipt =
    receiptPath && existsSync(receiptPath)
      ? (JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown>)
      : undefined;
  return { status: result.status, output, receipt };
}

/** Commit the fixture's tree, so the collector's inventory sees the change. */
function commitTree(root: string, message: string): void {
  for (const args of [
    ["add", "--all"],
    ["commit", "--quiet", "-m", message],
  ]) {
    const result = runOwned("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      env: isolated,
      encoding: "utf8",
      shell: false,
      timeout: 60_000,
    });
    assert.equal(result.status, 0, result.stderr);
  }
}

test("the Deno coverage collector publishes a complete superman.coverage/1 receipt", (t) => {
  const root = collectorTree(t);
  const deno = runOwned(explicitDeno(), ["run", ...denoProfile(), join(root, ".superman/deno-bootstrap/coverage.ts")], {
    cwd: root,
    env: fixtureEnv(root, "ticket/demo-01"),
    encoding: "utf8",
    shell: false,
    timeout: 600_000,
  });
  assert.equal(deno.status, 1, `${deno.stdout}${deno.stderr}`);
  const reports = readdirSync(join(root, ".superman-ci")).filter((entry) => entry.startsWith("coverage-"));
  const receipts = reports.flatMap((entry) => {
    const path = join(root, ".superman-ci", entry, "coverage-receipt.json");
    return existsSync(path) ? [JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>] : [];
  });
  assert.equal(receipts.length, 1, `expected one coverage receipt: ${deno.stdout}${deno.stderr}`);
  type CoverageReceipt = {
    schema?: string;
    verdict?: string;
    inventories?: { deno?: Record<string, unknown> };
    collector?: { file?: string; sha256?: string };
    total?: Record<string, Record<string, unknown>>;
    tools?: Record<string, unknown>;
    carriedObligations?: Array<{ inventory: string; binds: string }>;
  };
  const denoReceipt = receipts[0] as CoverageReceipt;
  assert.equal(denoReceipt.schema, "superman.coverage/1");
  assert.equal(denoReceipt.verdict, "fail");
  assert.equal(denoReceipt.collector?.file, ".superman/deno-bootstrap/coverage.ts");
  assert.match(denoReceipt.collector?.sha256 ?? "", /^[a-f0-9]{64}$/u);
  assert.ok(denoReceipt.tools && typeof denoReceipt.tools === "object");
  assert.ok(denoReceipt.inventories?.deno && typeof denoReceipt.inventories.deno === "object");
  for (const metric of ["lines", "statements", "branches", "functions"]) {
    const counts = denoReceipt.total?.[metric];
    assert.deepEqual(Object.keys(counts ?? {}).sort(), ["covered", "pct", "skipped", "total"]);
  }
  // Post-cutover, every active inventory is hard-enforced with zero carried obligations.
  assert.deepEqual(denoReceipt.carriedObligations, []);
});

test("the Deno coverage collector reports the shortfall it measured", (t) => {
  const root = collectorTree(t);
  const collected = collectDeno(root);
  // The fixture's Deno root is barely covered, so the receipt's verdict is
  // the truth about the measurement: the floor is missed, the verdict is a
  // failure, and the output never claims a pass it did not achieve.
  assert.equal(collected.status, 1, collected.output);
  assert.ok(collected.receipt, "the collector exited non-zero without writing a receipt");
  assert.equal(collected.receipt?.verdict, "fail");
  assert.doesNotMatch(collected.output, /Coverage: pass/u);
  assert.match(collected.output, /Coverage below 90%/u);
  // The receipt is still complete and attributable: the collector that wrote
  // it, the source it evaluated, the inputs it hashed, the inventories it
  // measured and the four metrics with their covered/total tuples.
  const receipt = collected.receipt;
  assert.equal((receipt.collector as { file?: string }).file, ".superman/deno-bootstrap/coverage.ts");
  assert.match(String(receipt.evaluatedSha), /^[0-9a-f]{40}$/u);
  assert.match(String(receipt.inputsHash), /^[0-9a-f]{64}$/u);
  const sources = receipt.sources as string[];
  const inventories = receipt.inventories as { deno: { files: number }; node: { files: number } };
  assert.equal(inventories.deno.files + inventories.node.files, sources.length);
  const total = receipt.total as Record<string, { covered: number; total: number }>;
  for (const metric of ["lines", "statements", "branches", "functions"]) {
    assert.equal(typeof total[metric]?.covered, "number");
    assert.equal(typeof total[metric]?.total, "number");
  }
  assert.deepEqual(collected.receipt?.carriedObligations, []);
});

test("the Deno coverage collector refuses an unreviewed exclusion, as the Node original does", (t) => {
  for (const change of ["add", "drop"]) {
    const root = collectorTree(t);
    const path = join(root, ".superman/ci/coverage.json");
    const policy = JSON.parse(readFileSync(path, "utf8")) as { exclude: string[] };
    if (change === "add") policy.exclude.push(".superman/ci/unloaded.ts");
    else policy.exclude = policy.exclude.filter((entry) => entry !== "**/*.d.ts");
    writeFileSync(path, JSON.stringify(policy));
    commitTree(root, `${change} an exclusion`);
    const collected = collectDeno(root);
    assert.equal(collected.status, 1, collected.output);
    assert.match(collected.output, /Coverage exclusions require reviewed test-only modeling/u);
    assert.equal(collected.receipt, undefined, "a refused policy cannot publish a receipt");
  }
});

test("the Deno coverage collector refuses a member that reaches runtime under test/ support, as the Node original does", (t) => {
  for (const reach of [
    "import { support } from '../../../test/support.ts';",
    "const support = () => import(`../../../test/support.ts`);",
  ]) {
    const root = passingTree(t);
    mkdirSync(join(root, "test"), { recursive: true });
    writeFileSync(join(root, "test/support.ts"), "export function support() {\n  return 'support';\n}\n");
    const member = join(root, ".superman/deno-bootstrap/scope/measured.ts");
    writeFileSync(member, `${reach}\n${readFileSync(member, "utf8")}`);
    commitTree(root, "a member reaches test support");
    const collected = collectDeno(root, ["--only", "deno"]);
    assert.equal(collected.status, 1, collected.output);
    assert.match(
      collected.output,
      /Coverage scope does not model runtime-reachable excluded module: test\/support\.ts/u,
    );
    assert.equal(collected.receipt, undefined, "a refused scope cannot publish a receipt");
  }
});

test("the Deno coverage collector refuses a member that reaches an excluded module of its own scope, which the Node original finds undeclared", (t) => {
  const root = passingTree(t);
  writeFileSync(
    join(root, ".superman/deno-bootstrap/scope/support.test.ts"),
    "export function support() {\n  return 'support';\n}\n",
  );
  const member = join(root, ".superman/deno-bootstrap/scope/measured.ts");
  writeFileSync(
    member,
    `import { support } from './support.test.ts';\nconsole.log(support());\n${readFileSync(member, "utf8")}`,
  );
  commitTree(root, "a member reaches an excluded module of its own scope");
  const collected = collectDeno(root, ["--only", "deno"]);
  assert.equal(collected.status, 1, collected.output);
  assert.match(
    collected.output,
    /Coverage scope does not model runtime-reachable excluded module: \.superman\/deno-bootstrap\/scope\/support\.test\.ts/u,
  );
  assert.equal(collected.receipt, undefined, "a refused scope cannot publish a receipt");
});

test("the Deno coverage collector accepts a member that reaches an excluded node or product module, which the Node original measures", (t) => {
  for (const [path, specifier] of [
    [".superman/ci/critical/fixture-context.ts", "../../ci/critical/fixture-context.ts"],
    ["src/support.test.ts", "../../../src/support.test.ts"],
  ]) {
    const root = passingTree(t);
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), "export function support() {\n  return 'support';\n}\n");
    const member = join(root, ".superman/deno-bootstrap/scope/measured.ts");
    writeFileSync(
      member,
      `import { support } from '${specifier}';\nconsole.log(support());\n${readFileSync(member, "utf8")}`,
    );
    commitTree(root, "a member reaches an excluded module the Node original measures");
    const collected = collectDeno(root, ["--only", "deno"]);
    assert.equal(collected.status, 0, collected.output);
  }
});

test("the Deno coverage collector exits zero when every floor is met", (t) => {
  const root = passingTree(t);
  const collected = collectDeno(root, ["--only", "deno"]);
  // The measured scope meets every floor, so the exit status is the truth
  // about that measurement: zero. The receipt says the same thing, and the
  // run claims no shortfall it did not measure. The reviewed policy it reads
  // includes the test/** support exclusion.
  assert.doesNotMatch(collected.output, /Coverage exclusions require reviewed test-only modeling/u);
  assert.equal(collected.status, 0, collected.output);
  assert.ok(collected.receipt, "the collector wrote no receipt");
  assert.equal(collected.receipt?.verdict, "pass");
  assert.match(collected.output, /Coverage: pass/u);
  assert.doesNotMatch(collected.output, /Coverage below 90%/u);
  assert.deepEqual(collected.receipt?.carriedObligations, []);
  // The floor was met by a measurement, not by an empty denominator: every
  // metric has a total and every total is covered.
  const total = collected.receipt?.total as Record<string, { covered: number; total: number }>;
  for (const metric of ["lines", "statements", "branches", "functions"]) {
    assert.ok((total[metric]?.total ?? 0) > 0, `${metric} measured an empty denominator`);
    assert.equal(total[metric]?.covered, total[metric]?.total);
  }
});

test("the Deno coverage receipt names the collector that wrote it", (t) => {
  const root = collectorTree(t);
  const collected = collectDeno(root);
  // The run is red, and the receipt that names the collector that wrote it is
  // still on disk: the exit status comes after the receipt, not instead of
  // it.
  assert.equal(collected.status, 1, collected.output);
  assert.ok(collected.receipt, "the collector exited non-zero without writing a receipt");
  const collector = collected.receipt?.collector as { file?: string; sha256?: string } | undefined;
  assert.equal(collector?.file, ".superman/deno-bootstrap/coverage.ts");
  assert.equal(
    collector?.sha256,
    createHash("sha256")
      .update(readFileSync(join(root, ".superman/deno-bootstrap/coverage.ts")))
      .digest("hex"),
  );
});

test("the Deno coverage collector takes its scope from the reviewed policy", (t) => {
  const root = collectorTree(t);
  // The policy's declaration is the scope: a member it drops is an
  // undeclared source file and is refused by name, and a member it adds is
  // measured. A collector that kept its own list would refuse the added
  // member instead, and the two declarations would drift silently.
  const policy = JSON.parse(readFileSync(join(root, ".superman/ci/coverage.json"), "utf8")) as {
    deno: { members: string[] };
  };
  const dropped = ".superman/deno-bootstrap/replay.ts";
  const added = ".superman/deno-bootstrap/added.ts";
  writeFileSync(join(root, added), "export const added = 1;\n");
  policy.deno.members = [...policy.deno.members.filter((member) => member !== dropped), added];
  writeFileSync(join(root, ".superman/ci/coverage.json"), JSON.stringify(policy));
  commitTree(root, "the policy is the scope");
  const collected = collectDeno(root);
  assert.equal(collected.status, 1, collected.output);
  assert.match(collected.output, /Coverage scope does not model source file: \.superman\/deno-bootstrap\/replay\.ts/u);
});

test("the Deno helpers provision, refuse and plan with fake authority and tool fixtures", () => {
  const [provisioned, mismatch, otherVersion, missing, build, wrongCommit] = driveHelpers();
  assert.equal(provisioned?.provisioned === undefined, false, JSON.stringify(provisioned));
  const provisionedTools = (provisioned?.provisioned ?? []) as { version: string }[];
  assert.match(String(provisionedTools[0]?.version), /^0\.61\.0$/u);
  assert.match(String(provisioned?.environment), /^ARCHGATE_BIN=/mu);
  assert.match(String(provisioned?.path), /superman-archgate/u);
  assert.equal(mismatch?.mismatch, "archgate checksum mismatch");
  const other = otherVersion?.otherVersion as { version: string; expected: string | null }[] | undefined;
  assert.equal(other?.[0]?.version, "0.61.0");
  assert.equal(other?.[0]?.expected, "9.9.9");
  assert.match(
    String(missing?.missing),
    /Gate 1 blocked: archgate has no reviewed, published linux-arm64 asset\/checksum/u,
  );
  assert.equal(build?.build, "0.61.0");
  assert.equal(build?.digest, "0".repeat(64));
  assert.match(String(wrongCommit?.wrongCommit), /git expected f65d99f56d02757cca94d53f6d717333770e0170/u);
  // The plan carries the workflow's platform assertion and the Bun archive
  // extraction, and every step the workflow runs inside the pinned source
  // checkout carries that working directory.
  const steps = build?.steps as { command: string; args: string[]; cwd: string | null }[] | undefined;
  assert.ok(Array.isArray(steps), JSON.stringify(build));
  assert.ok(
    steps.some((step) => step.command === "uname" && step.args.join(" ") === "-m"),
    "the plan has no platform assertion",
  );
  assert.ok(
    steps.some((step) => step.args.some((argument) => argument.includes("end-of-central-directory"))),
    "the plan has no Bun archive extraction",
  );
  assert.ok(
    steps.filter((step) => step.cwd === "archgate-src").length >= 8,
    "the plan's source-checkout steps carry no working directory",
  );
  assert.ok(
    steps.some((step) => step.command === "cp" && step.cwd === "archgate-src"),
    "the plan copies the license file outside the source checkout",
  );
});

test("the Deno wizard keeps the manual helper's stage order and saved values", (t) => {
  const root = mkdtempSync(join(tmpdir(), "superman-deno-wizard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const envFile = join(root, ".env");
  // The operator answers "no" at the first confirmation, so the helper stops
  // before anything is published.
  const result = runOwned(explicitDeno(), ["run", ...denoProfile(), join(denoRoot, "archgate-linux-arm64-wizard.ts")], {
    cwd: root,
    env: {
      PATH: isolated.PATH,
      HOME: root,
      TMPDIR: root,
      ENV_FILE: envFile,
      ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
      ...(process.env.DENO_DIR ? { DENO_DIR: process.env.DENO_DIR } : {}),
    },
    input: "n\n",
    encoding: "utf8",
    shell: false,
    timeout: 120_000,
  });
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /Stage 1\/7 · Commit the candidate workflow/u);
  assert.match(result.stdout, /Stop here\. Dispatch needs the workflow on the branch\./u);
  assert.equal(existsSync(envFile), false);
});

test("the Deno wizard clears the terminal with an escaped ANSI sequence", () => {
  // The sequence is written as an escape literal: a raw control byte in source
  // is invisible in editors and diffs.
  const sequence = '"\\u001b[2J\\u001b[3J\\u001b[H"';
  const denoSource = readFileSync(join(denoRoot, "archgate-linux-arm64-wizard.ts"), "utf8");
  assert.ok(denoSource.includes(sequence), "the Deno wizard does not write the escaped clear-terminal sequence");
  assert.equal(denoSource.includes("\u001b"), false, "the Deno wizard writes a raw escape byte");
});

/**
 * A fixture both hosts can measure with real pinned Stryker: the reviewed
 * quality policy inputs, and the given reviewed records registered among them,
 * at the approved base; then the given candidate files.
 */
function mutationFixture(t: TestContext, files: Record<string, string>, policy: Record<string, string> = {}) {
  const repo = fixture(t, "ticket/demo-01");
  for (const file of [".jscpd.json", "stryker.config.json", "vitest.config.stryker.ts", "pnpm-lock.yaml", ".npmrc"])
    repo.write(file, readFileSync(join(repository, file), "utf8"));
  const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
  config.policyInputs.push(".jscpd.json", "stryker.config.json", "vitest.config.stryker.ts", ...Object.keys(policy));
  repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  for (const [file, content] of Object.entries(policy)) repo.write(file, content);
  const pkg = JSON.parse(readFileSync(join(repository, "package.json"), "utf8"));
  repo.write(
    "package.json",
    JSON.stringify({
      name: "quality-fixture",
      type: "module",
      packageManager: pkg.packageManager,
      engines: pkg.engines,
      devDependencies: pkg.devDependencies,
    }),
  );
  repo.write(".gitignore", "node_modules\n.tools/\n.superman-ci/\n.stryker-tmp/\nstryker-setup-*.js\n");
  rmSync(join(repo.root, "src/value.ts"));
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const [file, content] of Object.entries(files)) repo.write(file, content);
  repo.commit();
  return repo;
}

const CRITICAL_SOURCE = "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n";
const CRITICAL_CASE =
  "import { expect, test } from 'vitest'; import { classify } from '../src/critical.ts'; test('signs', () => { expect(classify(1)).toBe('positive'); expect(classify(-1)).toBe('other'); });\n";
const CAMPAIGN = JSON.stringify({
  version: 1,
  root: "src",
  groups: [
    {
      id: "classification-decision",
      case: "test/critical.test.ts",
      name: "signs",
      platform: "canonical-linux-x64",
      spans: [{ module: "critical.ts", anchor: "value > 0" }],
    },
  ],
});

/**
 * One gate result's measured mutants, in identity order, without what differs
 * between two runs of the same measurement: Stryker's per-run mutant id and
 * report order, and the replay durations.
 */
function measuredMutants(receipt: Record<string, unknown> | undefined) {
  const result = gateResult(receipt) as { evidence?: { mutants?: Record<string, unknown>[] } };
  return (result.evidence?.mutants ?? [])
    .map(({ id: _id, replays, ...mutant }) => ({
      ...mutant,
      ...(Array.isArray(replays)
        ? { replays: replays.map(({ durationMs: _durationMs, ...replay }: Record<string, unknown>) => replay) }
        : {}),
    }))
    .sort((a, b) => String(a.identity).localeCompare(String(b.identity)));
}

test("the Deno quality gate refuses an unresolved mandatory critical outcome with function-bound identity", (t) => {
  const repo = mutationFixture(
    t,
    { "src/critical.ts": CRITICAL_SOURCE, "test/critical.test.ts": CRITICAL_CASE },
    { ".superman/ci/critical-campaign.json": CAMPAIGN },
  );
  const observed = observe(repo, "G6", "ticket/demo-01");
  assert.equal(observed.status, 1, observed.output);
  assert.equal(decisions(observed.receipt)[0]?.kind, "critical-survivor");
  assert.match(
    observed.output,
    /"identity":"EqualityOperator:function:[a-f0-9]{64}\+49:value > 0->value >= 0","status":"Survived"/u,
  );
});

test("the Deno quality gate resolves a reviewed equivalence and keeps its raw outcome", (t) => {
  const probe = mutationFixture(
    t,
    { "src/critical.ts": CRITICAL_SOURCE, "test/critical.test.ts": CRITICAL_CASE },
    { ".superman/ci/critical-campaign.json": CAMPAIGN },
  );
  const refused = runDenoGate(probe, { gate: "G6", branch: "ticket/demo-01" });
  const identity = /"identity":"([^"]*->value >= 0)"/u.exec(refused.output)?.[1];
  assert.ok(identity, refused.output);
  const dispositions = JSON.stringify({
    version: 1,
    dispositions: [
      {
        identity,
        file: "src/critical.ts",
        kind: "equivalent",
        status: "Survived",
        behaviour: "classify's returned label",
        domain: "value is never zero",
        argument: "value > 0 and value >= 0 differ only at 0",
        evidence: "the case asserts both signs",
        approved: "2026-11-26",
        assumptions: [
          { path: "test/critical.test.ts", sha256: createHash("sha256").update(CRITICAL_CASE).digest("hex") },
        ],
      },
    ],
  });
  const repo = mutationFixture(
    t,
    { "src/critical.ts": CRITICAL_SOURCE, "test/critical.test.ts": CRITICAL_CASE },
    { ".superman/ci/critical-campaign.json": CAMPAIGN, ".superman/ci/mutation-dispositions.json": dispositions },
  );
  const observed = observe(repo, "G6", "ticket/demo-01");
  assert.equal(observed.status, 0, observed.output);
  const metrics = ((gateResult(observed.receipt) as { metrics?: Record<string, unknown> }).metrics ?? {}) as {
    mutationScore?: number;
    totalMutants?: number;
    counts?: Record<string, number>;
  };
  assert.equal(typeof metrics.mutationScore, "number");
  assert.ok((metrics.totalMutants ?? 0) > 0);
  assert.equal(metrics.counts?.Survived, 1);
  const disposed = measuredMutants(observed.receipt).filter((mutant) => mutant.disposition);
  assert.deepEqual(
    disposed.map((mutant) => [mutant.identity, mutant.status, mutant.critical]),
    [[identity, "Survived", "classification-decision"]],
  );
});

test("the Deno quality gate confirms an induced loop only on Stryker's hit limit", (t) => {
  const repo = mutationFixture(t, {
    "src/countdown.ts":
      "export function countdown(start: number) { let left = start; while (left > 0) { left = left - 1; } return left; }\n",
    "test/countdown.test.ts":
      "import { expect, test } from 'vitest'; import { countdown } from '../src/countdown.ts'; test('counts down', () => { expect(countdown(3)).toBe(0); });\n",
  });
  const observed = observe(repo, "G6", "ticket/demo-01");
  assert.equal(observed.status, 0, observed.output);
  const mutants = measuredMutants(observed.receipt);
  const hangs = mutants.filter((mutant) => mutant.status === "Timeout");
  assert.equal(hangs.length, 2);
  for (const hang of hangs) {
    assert.equal(hang.nontermination, "confirmed");
    assert.match(String((hang.replays as { statusReason?: string }[])[0]?.statusReason), /^Hit limit reached/u);
  }
});

test("the Deno quality gate refuses a named fault that its declared case did not kill", (t) => {
  const source =
    "export function floors(a: number, b: number) { if (a !== 50 || b !== 5) return 'changed'; return 'reviewed'; }\n";
  const campaign = JSON.stringify({
    version: 1,
    root: "src",
    groups: [
      {
        id: "floors-decision",
        case: "test/critical.test.ts",
        name: "floors",
        platform: "canonical-linux-x64",
        spans: [
          {
            module: "critical.ts",
            anchor: "a !== 50 || b !== 5",
            faults: [
              {
                replaced: "a !== 50",
                mutatorName: "ConditionalExpression",
                replacement: "false",
                case: "another case",
              },
            ],
          },
        ],
      },
    ],
  });
  const repo = mutationFixture(
    t,
    {
      "src/critical.ts": source,
      "test/critical.test.ts":
        "import { expect, test } from 'vitest'; import { floors } from '../src/critical.ts'; test('floors', () => { expect(floors(51, 5)).toBe('changed'); expect(floors(50, 6)).toBe('changed'); expect(floors(50, 5)).toBe('reviewed'); });\n",
    },
    { ".superman/ci/critical-campaign.json": campaign },
  );
  const observed = observe(repo, "G6", "ticket/demo-01");
  assert.equal(observed.status, 1, observed.output);
  assert.equal(decisions(observed.receipt)[0]?.kind, "critical-survivor");
  assert.match(observed.output, /a !== 50->false","status":"Killed"/u);
});

/** Deno G6 over one measured source whose Stryker report the interceptor rewrites. */
function rewrittenReportRun(t: TestContext, rewrite: string): Observed {
  const repo = mutationFixture(t, {
    "src/classify.ts": "export function classify(value: number) { return value > 0 ? 'positive' : 'other'; }\n",
    "test/classify.test.ts":
      "import { expect, test } from 'vitest'; import { classify } from '../src/classify.ts'; test('sides', () => { expect(classify(1)).toBe('positive'); expect(classify(0)).toBe('other'); });\n",
  });
  interceptPnpm(
    repo.root,
    `if (args.includes('stryker') && args.includes('run') && !args.includes('--dryRunOnly')) { const path = process.cwd() + '/.superman-ci/mutation.json'; const report = JSON.parse(readFileSync(path, 'utf8')); ${rewrite} writeFileSync(path, JSON.stringify(report)); }`,
  );
  return observe(repo, "G6", "ticket/demo-01");
}

test("the Deno quality gate refuses an Ignored mutant no declared exclusion caused", (t) => {
  const observed = rewrittenReportRun(
    t,
    "const m = Object.values(report.files)[0].mutants.find((m) => m.replacement === 'value >= 0'); m.status = 'Ignored'; m.statusReason = 'Ignored because of excluded mutation \"EqualityOperator\"'; delete m.killedBy; delete m.coveredBy; delete m.testsCompleted;",
  );
  assert.equal(observed.status, 1, observed.output);
  assert.equal(decisions(observed.receipt)[0]?.kind, "policy-refusal");
  assert.match(observed.output, /incomplete or ambiguous mutation outcomes/u);
});

test("the Deno quality gate refuses a declared exclusion the report's configuration did not apply", (t) => {
  const observed = rewrittenReportRun(
    t,
    "report.config.mutator = { ...report.config.mutator, excludedMutations: [] };",
  );
  assert.equal(observed.status, 1, observed.output);
  assert.equal(decisions(observed.receipt)[0]?.kind, "incomplete-report");
  assert.match(observed.output, /Stryker ran a different excluded-mutator set/u);
});
