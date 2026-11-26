// MP2 measurement host: the bounded eight-group critical mutation campaign.
//
// For each group of `.superman/ci/critical-campaign.json` the host takes an
// owned snapshot of the lane's `.superman` tree, runs the group's Vitest case
// file there healthy, then runs pinned Stryker in place over the group's
// declared decision spans only, with every group's case file standing against
// each mutant. Each case drives actual Deno through the
// test-only bridge (`.superman/deno-bootstrap/critical/bridge.ts`), which
// activates the mutant before the operational module loads. The host checks
// what M03 names: the healthy behavior passes, the named fail-open fault is
// killed by its intended assertion, every mutant on a span is Killed, and the
// measurement itself is valid (declared files
// only, instrumented bytes, activation, attribution, cleanup).
//
// Not an operational launcher, not a gate, and not part of any mutation scope.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPOSITORY = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const NODE_MODULES = join(REPOSITORY, "node_modules");
const STRYKER_BIN = join(NODE_MODULES, "@stryker-mutator/core/bin/stryker.js");
const VITEST_BIN = join(NODE_MODULES, "vitest/vitest.mjs");
const CRITICAL = ".superman/deno-bootstrap/critical";
const STRYKER_CONFIG = `${CRITICAL}/stryker.config.json`;
const VITEST_CONFIG = `${CRITICAL}/vitest.config.mjs`;
const REPORT = ".superman-ci/critical-mutation.json";
/** The official Deno 2.9.8 binary's digest: a candidate artifact identity, not an accepted pin. */
const DENO_SHA256 = "d1e99265e5e6ee096c5780d88ff7d3e6cfdf33b1953a118b4889cab8ca6980ba";
const DENO_VERSION = "2.9.8";
/** Outcomes that are measurement failures, never detection or a valid undetected outcome. */
const INVALID_STATUSES = ["RuntimeError", "CompileError", "Timeout", "Ignored", "Pending"];
const TOOL_IDENTITIES = [
  { name: "vitest", version: "5.0.5", sha256: "d00333f3a13ed44fedc77184c8675bae45246534f06684d94cff5e4f8a9f7c10" },
  {
    name: "@stryker-mutator/core",
    version: "10.1.1",
    sha256: "1b4b304cebbc3927f5e5d93b8c2e4a21c23c64de48fe4ab22988d3fffadccba2",
  },
  {
    name: "@stryker-mutator/vitest-runner",
    version: "10.1.1",
    sha256: "6ca8b7ced2942f4e53f29ee8724b74fa4b07990c95f29df5fb57e5f3971e4230",
  },
];

type Span = { module: string; anchor: string; occurrence?: number };
type Group = { id: string; case: string; name: string; platform: string; spans: Span[] };
type Campaign = { version: number; root: string; groups: Group[] };

/**
 * The named fail-open fault of each group: its mutator, its replacement and
 * the exact source text it replaces inside the group's first span. `reason`
 * matches Stryker's statusReason when the intended expectation is the one
 * that failed.
 */
type NamedFault = { mutator: string; replacement: string; original: string; reason: RegExp };
const NAMED: Record<string, NamedFault> = {
  "policy-selection-and-result-completeness": {
    mutator: "ConditionalExpression",
    replacement: "true",
    original: 'declared.feedback === "full"',
    reason: /^expected true to be false/u,
  },
  "hbm-artifact-identity-and-receipt-safety": {
    mutator: "ConditionalExpression",
    replacement: "false",
    original: "parents.length !== 2 || parents[0] !== receipt.baseSha || parents[1] !== pr.head.sha",
    reason: /deeply equal \{ refused: true, tested: null \}/u,
  },
  "policy-preflight-and-tool-routing": {
    mutator: "ConditionalExpression",
    replacement: "false",
    original: 'feedback === "partial" && scope !== "staged"',
    reason: /deeply equal \{ kind: 'skipped-required-work'/u,
  },
  "coverage-inventory-and-floor-safety": {
    mutator: "ConditionalExpression",
    replacement: "false",
    original: "!denoScope.members.includes(file)",
    reason: /deeply equal \{ status: 1, refused: true \}/u,
  },
  "duplication-and-mutation-evidence": {
    mutator: "ConditionalExpression",
    replacement: "false",
    original: "minTokens !== 50 || minLines !== 5",
    reason: /deeply equal \{ kind: 'policy-refusal'/u,
  },
  "protected-path-and-traceability-policy": {
    mutator: "ConditionalExpression",
    replacement: "false",
    original: "policy.paths.has(f) || (matchesAny(f, policy.globs) && !matchesAny(f, KNOWLEDGE))",
    reason: /deeply equal \{ status: 1, refused: true \}/u,
  },
  "approval-and-credential-boundaries": {
    mutator: "ConditionalExpression",
    replacement: "false",
    original:
      '/^(?:GIT_|GITHUB_|GH_|SUPERMAN_APP_)/u.test(key) ||\n      ["HEAD_SHA", "BASE_SHA", "HEAD_REF", "BASE_REF"].includes(key)',
    reason: /^expected \[ .+ \] to deeply equal \[\]/u,
  },
  "path-and-process-safety": {
    mutator: "BlockStatement",
    replacement: "{}",
    original: '{\n      Deno.kill(-result.pid, "SIGKILL");\n    }',
    reason: /deeply equal \{ grandchildEnded: true \}/u,
  },
};

type Mutant = {
  id: string;
  mutatorName: string;
  replacement: string;
  status: string;
  statusReason?: string;
  coveredBy?: string[];
  killedBy?: string[];
  location: { start: { line: number; column: number }; end: { line: number; column: number } };
};
type Report = {
  files: Record<string, { source?: string; mutants: Mutant[] }>;
  testFiles?: Record<string, { source?: string; tests?: Array<{ id: string; name: string }> }>;
  framework?: { name?: string; version?: string };
  config?: { inPlace?: boolean; testRunner?: string; concurrency?: number; coverageAnalysis?: string };
};
type Coverage = { static: Record<string, number>; perTest: Record<string, Record<string, number>> };
type ChildOutcome = {
  requestedMutant: string;
  testId: string;
  pid: number;
  startedAt: number;
  finishedAt: number;
  status: number | null;
  signal: string | null;
  error: string | null;
  report: {
    deno: string;
    execPath: string;
    instrumented: string[];
    coverage: Coverage | null;
    hitCount: number;
  } | null;
};
type Run = {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  observedLive: boolean;
  leftAfterGrace: boolean;
  groupGone: boolean;
};
/** A resolved span: absolute character offsets and Stryker's 1-based line, 0-based column range. */
type Resolved = Span & { start: number; end: number; range: string };

const ownedRoots: string[] = [];
const campaignSummary: string[] = [];
const overlaps: string[] = [];

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function requireDeno(): string {
  const path = process.env.SUPERMAN_DENO_BIN;
  if (!path) throw new Error("SUPERMAN_DENO_BIN is required");
  if (realpathSync(path) === realpathSync(process.execPath))
    throw new Error("SUPERMAN_DENO_BIN must not be the runner's binary");
  const digest = sha256(readFileSync(path));
  if (digest !== DENO_SHA256) throw new Error(`SUPERMAN_DENO_BIN is not the verified candidate: ${digest}`);
  return path;
}

function requireToolIdentities(): void {
  for (const tool of TOOL_IDENTITIES) {
    const bytes = readFileSync(join(NODE_MODULES, tool.name, "package.json"));
    const parsed = JSON.parse(bytes.toString("utf8")) as { version?: string };
    if (parsed.version !== tool.version) throw new Error(`${tool.name} is ${parsed.version}, not ${tool.version}`);
    if (sha256(bytes) !== tool.sha256) throw new Error(`${tool.name} package hash changed`);
  }
}

function ownedRoot(t: TestContext, prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `superman-mp2-${prefix}-`)));
  ownedRoots.push(root);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/**
 * The owned snapshot: the lane's `.superman` tree and the two root files its
 * fixtures read, copied from the working tree (tracked and unignored files),
 * with the installed modules linked. The digest binds every copied byte.
 */
function takeSnapshot(root: string): { path: string; digest: string; files: number; clean: boolean } {
  const path = join(root, "snapshot");
  const listed = execFileSync(
    "git",
    [
      "-C",
      REPOSITORY,
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ".superman",
      "package.json",
      "pnpm-lock.yaml",
    ],
    { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "" } },
  )
    .split("\0")
    .filter((file) => file && existsSync(join(REPOSITORY, file)))
    .sort();
  const hash = createHash("sha256");
  for (const file of listed) {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    copyFileSync(join(REPOSITORY, file), join(path, file));
    hash.update(`${file}\0${sha256(readFileSync(join(path, file)))}\n`);
  }
  symlinkSync(NODE_MODULES, join(path, "node_modules"), "dir");
  const status = execFileSync("git", ["-C", REPOSITORY, "status", "--porcelain=v1", "--", ".superman"], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "" },
  });
  return { path, digest: hash.digest("hex"), files: listed.length, clean: status === "" };
}

function loadCampaign(snapshot: string): Campaign {
  const campaign = JSON.parse(readFileSync(join(snapshot, ".superman/ci/critical-campaign.json"), "utf8")) as Campaign;
  assert.equal(campaign.version, 1);
  assert.equal(campaign.root, ".superman/deno-bootstrap");
  assert.equal(campaign.groups.length, 8);
  return campaign;
}

function lineColumn(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset).split("\n");
  return { line: before.length, column: (before.at(-1) ?? "").length };
}

/**
 * Resolve a text-anchored span against the snapshot module: refused when the
 * text is missing, or repeats without an occurrence index, or the index is
 * out of range.
 */
function resolveSpan(snapshot: string, root: string, span: Span): Resolved {
  const text = readFileSync(join(snapshot, root, span.module), "utf8");
  const starts: number[] = [];
  for (let at = text.indexOf(span.anchor); at >= 0; at = text.indexOf(span.anchor, at + 1)) starts.push(at);
  if (!starts.length) throw new Error(`${span.module}: the anchor text is missing`);
  if (starts.length > 1 && span.occurrence === undefined)
    throw new Error(`${span.module}: the anchor text repeats ${starts.length} times without an occurrence index`);
  const start = starts[span.occurrence ?? 0];
  if (start === undefined) throw new Error(`${span.module}: occurrence ${span.occurrence} is out of range`);
  const end = start + span.anchor.length;
  const from = lineColumn(text, start);
  const to = lineColumn(text, end);
  return {
    ...span,
    start,
    end,
    range: `${root}/${span.module}:${from.line}:${from.column}-${to.line}:${to.column}`,
  };
}

/** A mutant's absolute character offsets in its module, from the report's 1-based line and column. */
function offsets(text: string, mutant: Mutant): { start: number; end: number } {
  const lines = text.split("\n");
  const at = (line: number, column: number) =>
    lines.slice(0, line - 1).reduce((sum, item) => sum + item.length + 1, 0) + column - 1;
  return {
    start: at(mutant.location.start.line, mutant.location.start.column),
    end: at(mutant.location.end.line, mutant.location.end.column),
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function groupIsGone(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ESRCH" || code === "EPERM";
  }
}

function pidIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ESRCH" || code === "EPERM";
  }
}

function killGroup(pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/**
 * Run a command as the leader of its own process group. After the leader
 * exits the group gets a grace period to empty on its own; then whatever is
 * left is killed and reaped, so no assertion runs while a process of the run
 * is alive.
 */
async function runReaped(
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<Run> {
  const child = spawn(file, args, {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  const closed = once(child, "close");
  const pgid = child.pid;
  if (pgid === undefined) throw new Error(`${file} did not start`);
  const observedLive = !groupIsGone(pgid);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const timer = setTimeout(() => killGroup(pgid), options.timeoutMs);
  const [status, signal] = (await exited) as [number | null, NodeJS.Signals | null];
  clearTimeout(timer);
  const grace = Date.now() + 5_000;
  while (!groupIsGone(pgid) && Date.now() < grace) await delay(50);
  const leftAfterGrace = !groupIsGone(pgid);
  killGroup(pgid);
  await closed;
  const deadline = Date.now() + 10_000;
  while (!groupIsGone(pgid) && Date.now() < deadline) await delay(50);
  return { status, signal, stdout, stderr, observedLive, leftAfterGrace, groupGone: groupIsGone(pgid) };
}

function assertReaped(run: Run, what: string): void {
  assert.equal(run.observedLive, true, `${what}: the group check never saw the run alive`);
  assert.equal(run.leftAfterGrace, false, `${what}: a process outlived the run's own exit`);
  assert.equal(run.groupGone, true, `${what}: a process survived the reap`);
}

/** The environment every run in the snapshot gets: nothing of the caller's beyond the named inputs. */
function runEnvironment(root: string, deno: string, outcomes?: string): NodeJS.ProcessEnv {
  for (const dir of ["home", "tmp"]) mkdirSync(join(root, dir), { recursive: true });
  const pnpm = join(homedir(), ".local/share/pnpm/.tools/pnpm/12.16.1/node_modules/pnpm/bin/pnpm.mjs");
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: join(root, "home"),
    TMPDIR: join(root, "tmp"),
    CI: "true",
    SUPERMAN_DENO_BIN: deno,
    ...(existsSync(pnpm) ? { SUPERMAN_TEST_PNPM: pnpm } : {}),
    ...(outcomes ? { SUPERMAN_CRITICAL_OUTCOMES: outcomes } : {}),
  };
}

function readOutcomes(dir: string): ChildOutcome[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as ChildOutcome);
}

function testName(report: Report, id: string): string {
  for (const file of Object.values(report.testFiles ?? {})) {
    const found = file.tests?.find((item) => item.id === id);
    if (found) return found.name;
  }
  throw new Error(`unknown Stryker test id ${id}`);
}

function describeMutant(mutant: Mutant, at: number): string {
  return `${mutant.id}@${at}:${mutant.mutatorName}->${JSON.stringify(mutant.replacement)}=${mutant.status}`;
}

/** The healthy control: the group's case file passes, unmutated, through actual Deno. */
async function healthy(t: TestContext, deno: string, snapshot: string, group: Group): Promise<void> {
  const root = ownedRoot(t, "healthy");
  const output = join(root, "vitest.json");
  const run = await runReaped(
    process.execPath,
    [VITEST_BIN, "run", "--config", VITEST_CONFIG, "--reporter=json", `--outputFile=${output}`, group.case],
    { cwd: snapshot, env: runEnvironment(root, deno), timeoutMs: 900_000 },
  );
  assertReaped(run, `${group.id} healthy run`);
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  const results = JSON.parse(readFileSync(output, "utf8")) as {
    testResults: Array<{ name: string; assertionResults: Array<{ title: string; status: string }> }>;
  };
  assert.deepEqual(
    results.testResults.map((file) => file.name),
    [join(snapshot, group.case)],
  );
  const titles = results.testResults.flatMap((file) => file.assertionResults);
  assert.equal(titles.length > 0, true);
  for (const item of titles) assert.equal(item.status, "passed", item.title);
  assert.equal(
    titles.some((item) => item.title === group.name),
    true,
    `the named case "${group.name}" did not run`,
  );
  t.diagnostic(`${group.id}: healthy ${titles.length} passed`);
}

/** One Stryker run over the group's declared spans, in place in the snapshot. */
async function measureGroup(t: TestContext, deno: string, snapshot: string, campaign: Campaign, group: Group) {
  const root = ownedRoot(t, "stryker");
  const outcomesDir = join(root, "outcomes");
  const spans = group.spans.map((span) => resolveSpan(snapshot, campaign.root, span));
  const modules = [...new Set(spans.map((span) => span.module))];
  const before = Object.fromEntries(
    modules.map((module) => [module, sha256(readFileSync(join(snapshot, campaign.root, module)))]),
  );
  const run = await runReaped(
    process.execPath,
    [
      STRYKER_BIN,
      "run",
      STRYKER_CONFIG,
      "--allowConsoleColors",
      "false",
      "--mutate",
      spans.map((span) => span.range).join(","),
    ],
    { cwd: snapshot, env: runEnvironment(root, deno, outcomesDir), timeoutMs: 3_600_000 },
  );
  assertReaped(run, `${group.id} Stryker run`);
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  const reportBytes = readFileSync(join(snapshot, REPORT));
  rmSync(join(snapshot, REPORT));
  const report = JSON.parse(reportBytes.toString("utf8")) as Report;
  const outcomes = readOutcomes(outcomesDir);
  // The in-place run restored every mutated module's bytes.
  for (const module of modules)
    assert.equal(sha256(readFileSync(join(snapshot, campaign.root, module))), before[module], `${module} not restored`);
  return { spans, modules, before, run, report, reportSha256: sha256(reportBytes), outcomes };
}

function assertGroup(
  group: Group,
  campaign: Campaign,
  measured: Awaited<ReturnType<typeof measureGroup>>,
  deno: string,
) {
  const { spans, modules, before, report, outcomes } = measured;
  assert.equal(report.framework?.name, "StrykerJS");
  assert.equal(report.framework?.version, "10.1.1");
  assert.equal(report.config?.inPlace, true);
  assert.equal(report.config?.testRunner, "vitest");
  assert.equal(report.config?.coverageAnalysis, "perTest");
  // Only the declared modules were mutated, and the report's own copy of each is the snapshot's bytes.
  assert.deepEqual(Object.keys(report.files).sort(), modules.map((module) => `${campaign.root}/${module}`).sort());
  for (const module of modules)
    assert.equal(sha256(report.files[`${campaign.root}/${module}`]?.source ?? ""), before[module]);
  // The whole critical suite stood against every mutant: the report ran each declared case file.
  assert.deepEqual(Object.keys(report.testFiles ?? {}).sort(), campaign.groups.map((item) => item.case).sort());
  const located: Array<{ mutant: Mutant; at: number; span: Resolved; original: string }> = [];
  for (const module of modules) {
    const text = report.files[`${campaign.root}/${module}`]?.source ?? "";
    for (const mutant of report.files[`${campaign.root}/${module}`]?.mutants ?? []) {
      const where = offsets(text, mutant);
      const span = spans.find((item) => item.module === module && where.start >= item.start && where.end <= item.end);
      assert.ok(span, `${module} mutant ${mutant.id} lies outside every declared span`);
      located.push({ mutant, at: where.start - span.start, span, original: text.slice(where.start, where.end) });
    }
  }
  // Every declared span produced mutants: a span with none was not discovered.
  for (const span of spans)
    assert.equal(
      located.some((item) => item.span === span),
      true,
      `${span.module}: no mutant discovered on ${JSON.stringify(span.anchor)}`,
    );
  for (const { mutant } of located)
    assert.equal(INVALID_STATUSES.includes(mutant.status), false, `${mutant.id}: ${mutant.status}`);

  // The named fail-open fault is killed by the named case's intended expectation.
  const named = NAMED[group.id];
  assert.ok(named, `no named fault for ${group.id}`);
  const first = spans[0] as Resolved;
  const faults = located.filter(
    (item) =>
      item.span === first &&
      item.original === named.original &&
      item.mutant.mutatorName === named.mutator &&
      item.mutant.replacement === named.replacement,
  );
  assert.equal(faults.length, 1, `expected one named fault, found ${faults.length}`);
  const fault = (faults[0] as { mutant: Mutant }).mutant;
  assert.equal(fault.status, "Killed", `${group.id} named fault ${fault.id}: ${fault.status}`);
  assert.equal(testName(report, fault.killedBy?.[0] ?? ""), group.name);
  assert.match(fault.statusReason ?? "", named.reason);

  // Every mandatory mutant is Killed: no outcome on a declared span is left undetected.
  for (const { mutant, at } of located)
    assert.equal(mutant.status, "Killed", `${group.id}: unresolved mandatory mutant ${describeMutant(mutant, at)}`);

  // Attribution and activation, read from every bridged child.
  assert.equal(outcomes.length > 0, true, "no child outcome was recorded");
  for (const child of outcomes) {
    assert.ok(child.report, `child of worker ${child.pid} wrote no bridge report`);
    assert.equal(child.report.deno, DENO_VERSION);
    assert.equal(realpathSync(child.report.execPath), realpathSync(deno));
    for (const module of modules) assert.equal(child.report.instrumented.includes(module), true, module);
  }
  const dry = outcomes.filter((child) => child.requestedMutant === "");
  assert.equal(dry.length > 0, true, "no dry-run child");
  for (const child of dry) {
    assert.equal(child.report?.hitCount, 0);
    assert.deepEqual(child.report?.coverage?.static ?? {}, {});
    for (const key of Object.keys(child.report?.coverage?.perTest ?? {}))
      assert.equal(key, child.testId, "a coverage key belongs to another test");
  }
  for (const { mutant } of located) {
    const runs = outcomes.filter((child) => child.requestedMutant === mutant.id);
    if (mutant.status === "NoCoverage") {
      assert.equal(runs.length, 0, `${mutant.id} is NoCoverage yet a child ran it`);
      continue;
    }
    assert.equal(runs.length > 0, true, `no child ran mutant ${mutant.id}`);
    const hits = runs.reduce((sum, child) => sum + (child.report?.hitCount ?? 0), 0);
    assert.equal(hits >= 1, true, `mutant ${mutant.id} was never active in a child`);
  }
  // Every worker that ran a child is gone.
  assert.equal(pidIsGone(process.pid), false, "the liveness check cannot see a live process");
  for (const child of outcomes) assert.equal(pidIsGone(child.pid), true, `worker ${child.pid} is still alive`);

  const mutantRuns = outcomes.filter((child) => child.requestedMutant !== "");
  for (const [i, a] of mutantRuns.entries())
    for (const b of mutantRuns.slice(i + 1))
      if (a.pid !== b.pid && a.startedAt < b.finishedAt && b.startedAt < a.finishedAt)
        overlaps.push(`${group.id}: ${a.pid}:${a.requestedMutant}~${b.pid}:${b.requestedMutant}`);
  return { located, fault };
}

let snapshotState: { root: string; path: string; digest: string; files: number; clean: boolean } | undefined;

function sharedSnapshot(): { path: string; digest: string; files: number; clean: boolean } {
  if (snapshotState) return snapshotState;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "superman-mp2-snapshot-")));
  ownedRoots.push(root);
  snapshotState = { root, ...takeSnapshot(root) };
  return snapshotState;
}

test.after(() => {
  if (snapshotState) rmSync(snapshotState.root, { recursive: true, force: true });
});

const declaredGroups = JSON.parse(
  readFileSync(join(REPOSITORY, ".superman/ci/critical-campaign.json"), "utf8"),
) as Campaign;

for (const declared of declaredGroups.groups) {
  test(`critical group ${declared.id}: healthy control, named kill and every mandatory mutant`, {
    timeout: 4_200_000,
  }, async (t) => {
    const deno = requireDeno();
    requireToolIdentities();
    const snapshot = sharedSnapshot();
    const campaign = loadCampaign(snapshot.path);
    const group = campaign.groups.find((item) => item.id === declared.id) as Group;
    assert.ok(group, `${declared.id} is not declared in the snapshot`);
    t.diagnostic(`snapshot ${snapshot.digest} (${snapshot.files} files, .superman clean: ${snapshot.clean})`);
    await healthy(t, deno, snapshot.path, group);
    const measured = await measureGroup(t, deno, snapshot.path, campaign, group);
    t.diagnostic(`${group.id}: spans ${measured.spans.map((span) => span.range).join(" ")}`);
    t.diagnostic(`${group.id}: report sha256 ${measured.reportSha256}`);
    t.diagnostic(`${group.id}: case sha256 ${sha256(readFileSync(join(snapshot.path, group.case)))}`);
    const all: string[] = [];
    for (const module of measured.modules) {
      const text = measured.report.files[`${campaign.root}/${module}`]?.source ?? "";
      for (const mutant of measured.report.files[`${campaign.root}/${module}`]?.mutants ?? []) {
        const span = measured.spans.find((item) => item.module === module);
        all.push(
          `${describeMutant(mutant, offsets(text, mutant).start - (span?.start ?? 0))} by ${(mutant.killedBy ?? []).map((id) => testName(measured.report, id)).join("|")} :: ${JSON.stringify(mutant.statusReason ?? "")}`,
        );
      }
    }
    t.diagnostic(`${group.id}: mutants\n${all.join("\n")}`);
    const { located, fault } = assertGroup(group, campaign, measured, deno);
    campaignSummary.push(
      `${group.id}: ${located.filter((item) => item.mutant.status === "Killed").length}/${located.length} killed; named ${fault.id} ${JSON.stringify(fault.statusReason)}`,
    );
  });
}

test("the campaign ran overlapping workers, and every owned root is removed", (t) => {
  t.diagnostic(`summary\n${campaignSummary.join("\n")}`);
  t.diagnostic(`overlaps ${overlaps.slice(0, 8).join(" ")}`);
  if (campaignSummary.length === declaredGroups.groups.length)
    assert.equal(overlaps.length > 0, true, "no two workers' children ran at the same time");
  for (const root of ownedRoots.filter((item) => item !== snapshotState?.root))
    assert.equal(existsSync(root), false, `${root} was left behind`);
});
