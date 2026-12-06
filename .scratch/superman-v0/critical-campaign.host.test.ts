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
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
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
type ToolAssets = {
  deno?: {
    version?: unknown;
    [platform: string]: unknown;
  };
};

/** Resolve the pinned Deno version and host binary SHA-256 from `.superman/ci/tool-assets.json`. */
function resolveDenoAsset(
  root: string,
  platformKey: string = `${process.platform}-${process.arch}`,
): { version: string; binarySha256: string } {
  const assets = JSON.parse(readFileSync(join(root, ".superman/ci/tool-assets.json"), "utf8")) as ToolAssets;
  const version = assets.deno?.version;
  if (typeof version !== "string" || !version) throw new Error("tool-assets.json is missing deno.version");
  const entry = assets.deno?.[platformKey];
  if (!entry || typeof entry !== "object" || !("binarySha256" in entry))
    throw new Error(`tool-assets.json has no pinned deno entry for ${platformKey}`);
  const binarySha256 = (entry as { binarySha256?: unknown }).binarySha256;
  if (typeof binarySha256 !== "string" || !/^[0-9a-f]{64}$/u.test(binarySha256))
    throw new Error(`tool-assets.json has an invalid deno binarySha256 for ${platformKey}`);
  return { version, binarySha256 };
}

const { version: DENO_VERSION, binarySha256: DENO_SHA256 } = resolveDenoAsset(REPOSITORY);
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

/** A named fail-open fault: the mutant replacing `replaced` on its span, which `case` must kill. */
type Fault = { replaced: string; mutatorName: string; replacement: string; case: string };
type Span = { module: string; anchor: string; occurrence?: number; faults?: Fault[] };
type Group = { id: string; case: string; name: string; platform: string; spans: Span[] };
type Campaign = { version: number; root: string; groups: Group[] };

/**
 * The statusReason each declared fault's intended expectation produces when it
 * is the one that failed, keyed by group and the fault's replaced text. The
 * faults themselves (span, replaced text, mutator, replacement and killing
 * case) are declared in the protected campaign; these patterns are this
 * measurement's own check of which expectation did the kill. The key is the
 * fault's group, span index, mutator, replacement and replaced text.
 */
const REASONS: Record<string, RegExp> = {
  'policy-selection-and-result-completeness#0#ConditionalExpression#true#declared.feedback === "full"':
    /^expected true to be false/u,
  "hbm-artifact-identity-and-receipt-safety#0#ConditionalExpression#false#parents.length !== 2 || parents[0] !== receipt.baseSha || parents[1] !== pr.head.sha":
    /deeply equal \{ refused: true, tested: null \}/u,
  'policy-preflight-and-tool-routing#0#ConditionalExpression#false#feedback === "partial" && scope !== "staged"':
    /deeply equal \{ kind: 'skipped-required-work'/u,
  "coverage-inventory-and-floor-safety#0#ConditionalExpression#false#!denoScope.members.includes(file)":
    /deeply equal \{ status: 1, refused: true \}/u,
  "coverage-inventory-and-floor-safety#1#ConditionalExpression#false#counts.covered * 100 < policy.minimum[metric] * counts.total":
    /to deeply equal \{ status: 1, verdict: 'fail'/u,
  "duplication-and-mutation-evidence#0#ConditionalExpression#false#minTokens !== 50 || minLines !== 5":
    /deeply equal \{ kind: 'policy-refusal'/u,
  "protected-path-and-traceability-policy#0#ConditionalExpression#false#policy.paths.has(f) || (matchesAny(f, policy.globs) && !matchesAny(f, KNOWLEDGE))":
    /deeply equal \{ status: 1, refused: true \}/u,
  'approval-and-credential-boundaries#0#ConditionalExpression#false#/^(?:GIT_|GITHUB_|GH_|SUPERMAN_APP_)/u.test(key) ||\n      ["HEAD_SHA", "BASE_SHA", "HEAD_REF", "BASE_REF"].includes(key)':
    /^expected \[ .+ \] to deeply equal \[\]/u,
  'approval-and-credential-boundaries#1#StringLiteral#""#"none"': /expected '' to be 'none'/u,
  'path-and-process-safety#0#BlockStatement#{}#{\n      Deno.kill(-result.pid, "SIGKILL");\n    }':
    /deeply equal \{ grandchildEnded: true \}/u,
};
/** A declared fault, with the index of the span that declares it. */
type NamedFault = Fault & { span: number };

/** A fault's key among the intended-expectation patterns: its group, span, mutator, replacement and replaced text. */
function reasonKey(group: Group, fault: NamedFault): string {
  return `${group.id}#${fault.span}#${fault.mutatorName}#${fault.replacement}#${fault.replaced}`;
}

/** The group's declared faults in declaration order; the first belongs to the group's named case. */
function declaredFaults(group: Group): NamedFault[] {
  return group.spans.flatMap((span, index) => (span.faults ?? []).map((fault) => ({ ...fault, span: index })));
}
/** The marker the named case carries above its intended expectation; the survivor control removes that statement. */
const INTENDED_MARKER = "The intended rejection assertion";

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
  if (digest !== DENO_SHA256)
    throw new Error(`SUPERMAN_DENO_BIN does not match pinned ${process.platform}-${process.arch} digest: ${digest}`);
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
 * The owned snapshot: the lane head's committed `.superman` tree and the two
 * root files its fixtures read, exported from HEAD (never the working copy),
 * with the installed modules linked. Every exported file's digest is kept, so
 * each group can check that no earlier run left a module changed.
 */
type Snapshot = { root: string; path: string; head: string; digest: string; files: Record<string, string> };

function takeSnapshot(root: string): Snapshot {
  const path = join(root, "snapshot");
  mkdirSync(path);
  const env = { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "" };
  const inputs = ["--", ".superman", "package.json", "pnpm-lock.yaml"];
  const head = execFileSync("git", ["-C", REPOSITORY, "rev-parse", "HEAD"], { encoding: "utf8", env }).trim();
  const archive = execFileSync("git", ["-C", REPOSITORY, "archive", "--format=tar", head, ...inputs], {
    env,
    maxBuffer: 256 * 1024 * 1024,
  });
  execFileSync("tar", ["-x", "-f", "-", "-C", path], { input: archive, env });
  const listed = execFileSync("git", ["-C", REPOSITORY, "ls-tree", "-r", "-z", "--name-only", head, ...inputs], {
    encoding: "utf8",
    env,
  })
    .split("\0")
    .filter(Boolean)
    .sort();
  const files = Object.fromEntries(listed.map((file) => [file, sha256(readFileSync(join(path, file)))]));
  const digest = sha256(listed.map((file) => `${file}\0${files[file]}\n`).join(""));
  symlinkSync(NODE_MODULES, join(path, "node_modules"), "dir");
  return { root, path, head, digest, files };
}

/** Every exported file still holds the bytes HEAD recorded: no earlier run left the snapshot changed. */
function assertSnapshotIntact(snapshot: Snapshot): void {
  for (const [file, digest] of Object.entries(snapshot.files))
    assert.equal(sha256(readFileSync(join(snapshot.path, file))), digest, `${file} changed in the snapshot`);
}

function loadCampaign(snapshot: string): Campaign {
  const campaign = JSON.parse(readFileSync(join(snapshot, ".superman/ci/critical-campaign.json"), "utf8")) as Campaign;
  assert.equal(campaign.version, 1);
  assert.equal(campaign.root, ".superman/deno-bootstrap");
  assert.equal(campaign.groups.length, 8);
  // The declaration's shape is exact: an unknown or misspelled key is refused, never ignored.
  const keys = (value: object) => Object.keys(value).sort();
  for (const group of campaign.groups) {
    assert.deepEqual(keys(group), ["case", "id", "name", "platform", "spans"], group.id);
    for (const span of group.spans) {
      for (const key of keys(span)) assert.ok(["anchor", "faults", "module", "occurrence"].includes(key), key);
      for (const fault of span.faults ?? []) {
        assert.deepEqual(keys(fault), ["case", "mutatorName", "replaced", "replacement"], group.id);
        for (const value of Object.values(fault)) assert.equal(typeof value, "string", group.id);
      }
    }
    // Every declared fault has exactly one intended-expectation pattern, and no pattern is left over.
    assert.deepEqual(
      declaredFaults(group)
        .map((fault) => reasonKey(group, fault))
        .sort(),
      Object.keys(REASONS)
        .filter((key) => key.startsWith(`${group.id}#`))
        .sort(),
      group.id,
    );
  }
  return campaign;
}

function lineColumn(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset).split("\n");
  return { line: before.length, column: (before.at(-1) ?? "").length };
}

/**
 * Resolve a text-anchored span against a module's text: refused when the text
 * is missing, or repeats without an occurrence index, or the index is out of
 * range. Stryker's mutate range takes a 1-based line and a 0-based column.
 */
function resolveSpan(text: string, root: string, span: Span): Resolved {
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
  return { ...span, start, end, range: `${root}/${span.module}:${from.line}:${from.column}-${to.line}:${to.column}` };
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

/** Every process group this host started and has not reaped yet; the final hook kills what is left. */
const liveGroups = new Set<number>();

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
  liveGroups.add(pgid);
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
  const groupGone = groupIsGone(pgid);
  if (groupGone) liveGroups.delete(pgid);
  return { status, signal, stdout, stderr, observedLive, leftAfterGrace, groupGone };
}

function assertReaped(run: Run, what: string): void {
  assert.equal(run.observedLive, true, `${what}: the group check never saw the run alive`);
  assert.equal(run.leftAfterGrace, false, `${what}: a process outlived the run's own exit`);
  assert.equal(run.groupGone, true, `${what}: a process survived the reap`);
}

const PNPM = join(homedir(), ".local/share/pnpm/.tools/pnpm/12.16.1/node_modules/pnpm/bin/pnpm.mjs");

/** The environment every run in the snapshot gets: nothing of the caller's beyond the named inputs. */
function runEnvironment(root: string, deno: string, outcomes?: string): NodeJS.ProcessEnv {
  for (const dir of ["home", "tmp"]) mkdirSync(join(root, dir), { recursive: true });
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: join(root, "home"),
    TMPDIR: join(root, "tmp"),
    CI: "true",
    SUPERMAN_DENO_BIN: deno,
    ...(existsSync(PNPM) ? { SUPERMAN_TEST_PNPM: PNPM } : {}),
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

function describeMutant(report: Report, item: Located): string {
  const { mutant } = item;
  const by = (mutant.killedBy ?? []).map((id) => testName(report, id)).join("|");
  return `${item.span.module}#${mutant.id}@${item.at}:${mutant.mutatorName}->${JSON.stringify(mutant.replacement)}=${mutant.status} by ${by} :: ${JSON.stringify(mutant.statusReason ?? "")}`;
}

/** The case file without its named case's intended expectation: the statement below the marker, removed. */
function withoutIntendedExpectation(source: string): string {
  const lines = source.split("\n");
  const marker = lines.findIndex((line) => line.includes(INTENDED_MARKER));
  assert.equal(marker >= 0, true, "the named case carries no intended-expectation marker");
  let end = marker + 1;
  while (end < lines.length && !(lines[end] ?? "").trimEnd().endsWith(");")) end += 1;
  assert.equal(end < lines.length, true, "the intended expectation has no end");
  return [...lines.slice(0, marker + 1), ...lines.slice(end + 1)].join("\n");
}

/** The healthy control: the group's case file passes, unmutated, through actual Deno. */
async function healthy(t: TestContext, deno: string, snapshot: string, group: Group): Promise<void> {
  const root = ownedRoot(t, "healthy");
  const output = join(root, "vitest.json");
  const run = await runReaped(
    process.execPath,
    [VITEST_BIN, "run", "--config", VITEST_CONFIG, "--reporter=json", `--outputFile=${output}`, group.case],
    { cwd: snapshot, env: runEnvironment(root, deno), timeoutMs: 600_000 },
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

type Located = { mutant: Mutant; at: number; span: Resolved; original: string };
type Measured = {
  spans: Resolved[];
  modules: string[];
  report: Report;
  reportSha256: string;
  outcomes: ChildOutcome[];
  located: Located[];
};

/** One Stryker run over the group's declared spans, in place in the snapshot; the mutated modules are checked restored. */
async function measureGroup(
  t: TestContext,
  deno: string,
  snapshot: Snapshot,
  campaign: Campaign,
  group: Group,
): Promise<Measured> {
  const root = ownedRoot(t, "stryker");
  const outcomesDir = join(root, "outcomes");
  const text = (module: string) => readFileSync(join(snapshot.path, campaign.root, module), "utf8");
  const spans = group.spans.map((span) => resolveSpan(text(span.module), campaign.root, span));
  const modules = [...new Set(spans.map((span) => span.module))];
  const run = await runReaped(
    process.execPath,
    [
      STRYKER_BIN,
      "run",
      STRYKER_CONFIG,
      "--allowConsoleColors",
      "false",
      "--mutate",
      spans.map((s) => s.range).join(","),
    ],
    { cwd: snapshot.path, env: runEnvironment(root, deno, outcomesDir), timeoutMs: 2_400_000 },
  );
  assertReaped(run, `${group.id} Stryker run`);
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  const reportBytes = readFileSync(join(snapshot.path, REPORT));
  rmSync(join(snapshot.path, REPORT));
  for (const module of modules)
    assert.equal(
      sha256(text(module)),
      snapshot.files[`${campaign.root}/${module}`],
      `${module} was not restored after the in-place run`,
    );
  const report = JSON.parse(reportBytes.toString("utf8")) as Report;
  const located = locate(report, campaign, spans, modules);
  return { spans, modules, report, reportSha256: sha256(reportBytes), outcomes: readOutcomes(outcomesDir), located };
}

/** Every reported mutant, placed on the declared span that contains it; one outside every span is refused. */
function locate(report: Report, campaign: Campaign, spans: Resolved[], modules: string[]): Located[] {
  const located: Located[] = [];
  for (const module of modules) {
    const file = report.files[`${campaign.root}/${module}`];
    const text = file?.source ?? "";
    for (const mutant of file?.mutants ?? []) {
      const where = offsets(text, mutant);
      const span = spans.find((item) => item.module === module && where.start >= item.start && where.end <= item.end);
      assert.ok(span, `${module} mutant ${mutant.id} lies outside every declared span`);
      located.push({ mutant, at: where.start - span.start, span, original: text.slice(where.start, where.end) });
    }
  }
  return located;
}

/** The report is the pinned runner's, over exactly the declared modules' snapshot bytes, with every case file. */
function assertReportShape(measured: Measured, campaign: Campaign, snapshot: Snapshot): void {
  const { report, modules, spans, located } = measured;
  assert.equal(report.framework?.name, "StrykerJS");
  assert.equal(report.framework?.version, "10.1.1");
  assert.equal(report.config?.inPlace, true);
  assert.equal(report.config?.testRunner, "vitest");
  assert.equal(report.config?.coverageAnalysis, "perTest");
  assert.deepEqual(Object.keys(report.files).sort(), modules.map((module) => `${campaign.root}/${module}`).sort());
  for (const module of modules)
    assert.equal(
      sha256(report.files[`${campaign.root}/${module}`]?.source ?? ""),
      snapshot.files[`${campaign.root}/${module}`],
    );
  // The whole critical suite stood against every mutant: the report ran each declared case file.
  assert.deepEqual(Object.keys(report.testFiles ?? {}).sort(), campaign.groups.map((item) => item.case).sort());
  // Every declared span produced mutants: a span with none was not discovered.
  for (const span of spans)
    assert.equal(
      located.some((item) => item.span === span),
      true,
      `${span.module}: no mutant discovered on ${JSON.stringify(span.anchor)}`,
    );
  for (const { mutant } of located)
    assert.equal(INVALID_STATUSES.includes(mutant.status), false, `${mutant.id}: ${mutant.status}`);
}

/** The named fault, found by its span, mutator, replacement and replaced text; exactly one must match. */
function namedFault(measured: Measured, named: NamedFault): Mutant {
  const span = measured.spans[named.span];
  const faults = measured.located.filter(
    (item) =>
      item.span === span &&
      item.original === named.replaced &&
      item.mutant.mutatorName === named.mutatorName &&
      item.mutant.replacement === named.replacement,
  );
  assert.equal(faults.length, 1, `expected one named fault ${JSON.stringify(named.replaced)}, found ${faults.length}`);
  return (faults[0] as Located).mutant;
}

/** Each child ran actual Deno over the instrumented modules; the dry run hit nothing; each mutant was active. */
function assertAttribution(measured: Measured, deno: string, label: string): void {
  const { outcomes, modules, located } = measured;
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
    const hits = runs.reduce((sum, child) => sum + (child.report?.hitCount ?? 0), 0);
    assert.equal(hits >= 1, true, `mutant ${mutant.id} was never active in a child`);
  }
  assert.equal(pidIsGone(process.pid), false, "the liveness check cannot see a live process");
  for (const child of outcomes) assert.equal(pidIsGone(child.pid), true, `worker ${child.pid} is still alive`);
  const mutantRuns = outcomes.filter((child) => child.requestedMutant !== "");
  for (const [i, a] of mutantRuns.entries())
    for (const b of mutantRuns.slice(i + 1))
      if (a.pid !== b.pid && a.startedAt < b.finishedAt && b.startedAt < a.finishedAt)
        overlaps.push(`${label}: ${a.pid}:${a.requestedMutant}~${b.pid}:${b.requestedMutant}`);
}

let snapshotState: Snapshot | undefined;

function sharedSnapshot(): Snapshot {
  if (snapshotState) return snapshotState;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "superman-mp2-snapshot-")));
  ownedRoots.push(root);
  snapshotState = takeSnapshot(root);
  return snapshotState;
}

test.after(() => {
  for (const pgid of liveGroups) killGroup(pgid);
  if (snapshotState) rmSync(snapshotState.root, { recursive: true, force: true });
});

const declaredGroups = JSON.parse(
  readFileSync(join(REPOSITORY, ".superman/ci/critical-campaign.json"), "utf8"),
) as Campaign;

test("the span resolver refuses a missing, a repeated and an out-of-range anchor", () => {
  const text = "a();\nb();\na();\n";
  assert.throws(() => resolveSpan(text, "root", { module: "m.ts", anchor: "c();" }), /the anchor text is missing/u);
  assert.throws(() => resolveSpan(text, "root", { module: "m.ts", anchor: "a();" }), /repeats 2 times/u);
  assert.throws(
    () => resolveSpan(text, "root", { module: "m.ts", anchor: "a();", occurrence: 2 }),
    /occurrence 2 is out of range/u,
  );
  const second = resolveSpan(text, "root", { module: "m.ts", anchor: "a();", occurrence: 1 });
  assert.deepEqual([second.start, second.end, second.range], [10, 14, "root/m.ts:3:0-3:4"]);
});

test("the Deno asset resolver reads pinned version and binarySha256 from tool-assets.json for every supported platform", () => {
  const assets = JSON.parse(readFileSync(join(REPOSITORY, ".superman/ci/tool-assets.json"), "utf8")) as {
    deno: {
      version: string;
      "darwin-arm64": { binarySha256: string };
      "linux-x64": { binarySha256: string };
      "linux-arm64": { binarySha256: string };
    };
  };
  for (const platformKey of ["darwin-arm64", "linux-x64", "linux-arm64"] as const) {
    assert.deepEqual(resolveDenoAsset(REPOSITORY, platformKey), {
      version: assets.deno.version,
      binarySha256: assets.deno[platformKey].binarySha256,
    });
  }
  assert.throws(() => resolveDenoAsset(REPOSITORY, "win32-x64"), /no pinned deno entry for win32-x64/u);
});

for (const declared of declaredGroups.groups) {
  test(`critical group ${declared.id}: healthy control, named kills, every mandatory mutant, survivor control`, {
    timeout: 6_000_000,
  }, async (t) => {
    const deno = requireDeno();
    requireToolIdentities();
    const snapshot = sharedSnapshot();
    assertSnapshotIntact(snapshot);
    assert.deepEqual(resolveDenoAsset(snapshot.path), { version: DENO_VERSION, binarySha256: DENO_SHA256 });
    const campaign = loadCampaign(snapshot.path);
    const group = campaign.groups.find((item) => item.id === declared.id) as Group;
    assert.ok(group, `${declared.id} is not declared in the snapshot`);
    const named = declaredFaults(group);
    assert.equal(named.length > 0, true, `${group.id} declares no named fault`);
    assert.equal(named[0]?.case, group.name, "the first declared fault belongs to the group's named case");
    t.diagnostic(`snapshot of HEAD ${snapshot.head}: ${snapshot.digest} (${Object.keys(snapshot.files).length} files)`);
    t.diagnostic(`pinned pnpm for the raw fixtures: ${existsSync(PNPM) ? PNPM : "absent"}`);
    t.diagnostic(`${group.id}: case sha256 ${snapshot.files[group.case]}`);
    await healthy(t, deno, snapshot.path, group);

    const measured = await measureGroup(t, deno, snapshot, campaign, group);
    t.diagnostic(`${group.id}: spans ${measured.spans.map((span) => span.range).join(" ")}`);
    t.diagnostic(`${group.id}: report sha256 ${measured.reportSha256}`);
    t.diagnostic(
      `${group.id}: mutants\n${measured.located.map((item) => describeMutant(measured.report, item)).join("\n")}`,
    );
    assertReportShape(measured, campaign, snapshot);
    for (const fault of named) {
      const mutant = namedFault(measured, fault);
      assert.equal(mutant.status, "Killed", `${group.id} named fault ${mutant.id}: ${mutant.status}`);
      assert.equal(testName(measured.report, mutant.killedBy?.[0] ?? ""), fault.case);
      const reason = REASONS[reasonKey(group, fault)];
      assert.ok(reason, `no intended-expectation pattern for ${group.id} ${JSON.stringify(fault.replaced)}`);
      assert.match(mutant.statusReason ?? "", reason);
    }
    // Every mandatory mutant is Killed: no outcome on a declared span is left undetected.
    for (const item of measured.located)
      assert.equal(
        item.mutant.status,
        "Killed",
        `unresolved mandatory mutant ${describeMutant(measured.report, item)}`,
      );
    assertAttribution(measured, deno, group.id);

    // The survivor control: without its intended expectation, the named case no longer kills the named fault.
    const casePath = join(snapshot.path, group.case);
    const original = readFileSync(casePath, "utf8");
    writeFileSync(casePath, withoutIntendedExpectation(original));
    let control: Measured;
    try {
      control = await measureGroup(t, deno, snapshot, campaign, group);
    } finally {
      writeFileSync(casePath, original);
    }
    assertSnapshotIntact(snapshot);
    t.diagnostic(`${group.id}: control report sha256 ${control.reportSha256}`);
    const fault = namedFault(control, named[0] as NamedFault);
    t.diagnostic(
      `${group.id}: control named fault ${describeMutant(control.report, control.located.find((item) => item.mutant === fault) as Located)}`,
    );
    for (const { mutant } of control.located)
      assert.equal(INVALID_STATUSES.includes(mutant.status), false, `control ${mutant.id}: ${mutant.status}`);
    assert.equal(
      fault.status === "Killed" && testName(control.report, fault.killedBy?.[0] ?? "") === group.name,
      false,
      "the named case still kills the named fault without its intended expectation",
    );
    assertAttribution(control, deno, `${group.id} control`);
    const killed = measured.located.filter((item) => item.mutant.status === "Killed").length;
    campaignSummary.push(
      `${group.id}: ${killed}/${measured.located.length} killed; control named fault ${fault.status} by ${(fault.killedBy ?? []).map((id) => testName(control.report, id)).join("|") || "none"}`,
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
