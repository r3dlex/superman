// MP1 measurement host: one operational Deno control through the retained runner.
//
// The accepted Step 4 bridge (deno-mutation.probe.test.ts) proved on a toy
// subject that pinned Stryker/Vitest can score a mutant that actual Deno
// loads. This host reuses that bridge on operational source: a snapshot of
// `.superman/deno-bootstrap/pr-policy.ts` and the exec seam it imports, taken
// from a committed revision and bound by hash. `pr-policy.ts` decides at
// import (`process.exitCode = main()`), so its mutant can show only if it was
// active before the module loaded.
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
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPOSITORY = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const NODE_MODULES = join(REPOSITORY, "node_modules");
const STRYKER_BIN = join(NODE_MODULES, "@stryker-mutator/core/bin/stryker.js");
/** The official Deno 2.9.8 binary's digest: a candidate artifact identity, not an accepted pin. */
const DENO_SHA256 = "d1e99265e5e6ee096c5780d88ff7d3e6cfdf33b1953a118b4889cab8ca6980ba";
const DENO_VERSION = "2.9.8";

/** The committed revision the operational snapshot is taken from. */
const REVISION = "89d605da0ddda8995464dc1e7d1d88e1eb3541b0";
/** The SHA-256 of each snapshot file's bytes at REVISION. */
const SNAPSHOT_SHA256: Record<string, string> = {
  "pr-policy.ts": "39ada58997bca0a320bca5842d82549d874058e6902a6349750b446270a1f657",
  "exec.ts": "12926f98101ab900784adcba26d5b4e1a063eb5dc51415e1a3f6f792e2f69636",
};
/** The one mutated line: a ticket PR's protected-path decision at REVISION. */
const DECISION_LINE = 616;
const DECISION_TEXT = "} else if (policy.paths.has(f) || (matchesAny(f, policy.globs) && !matchesAny(f, KNOWLEDGE))) {";
const CASE_FILE = "subject/protected-path.test.ts";
const CASE_NAME = "a ticket PR that changes a protected path is refused";
const REFUSAL = "::error file=biome.json::G4: ticket PRs may not touch protected paths";
const TICKET_NOTE = "kind: ticket (demo #01";
/**
 * Vitest's message when the one intended expectation, the exit status and the refusal diagnostic taken
 * together, meets a child that exited 0 without the diagnostic.
 */
const INTENDED_FAILURE = /deeply equal \{ status: 1, refused: true \}/u;
/** Outcomes that are measurement failures, never detection. */
const INVALID_STATUSES = ["RuntimeError", "CompileError", "Timeout"];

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

type Coverage = { static: Record<string, number>; perTest: Record<string, Record<string, number>> };

/** What the bridge observed inside the Deno child, written after the subject loaded. */
type BridgeReport = {
  deno: string;
  execPath: string;
  instrumented: boolean;
  subjectPath: string;
  profile: string[];
  coverage: Coverage | null;
  hitCount: number;
};

/** One Deno child launched by the Vitest case, as the case recorded it. */
type ChildOutcome = {
  requestedMutant: string;
  testId: string;
  pid: number;
  startedAt: number;
  finishedAt: number;
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  error: string | null;
  bridged: BridgeReport | null;
};

type Mutant = {
  id: string;
  mutatorName: string;
  replacement: string;
  status: string;
  statusReason?: string;
  coveredBy?: string[];
  killedBy?: string[];
  location?: { start?: { line?: number; column?: number } };
};

type Report = {
  files: Record<string, { source?: string; mutants: Mutant[] }>;
  testFiles?: Record<string, { source?: string; tests?: Array<{ id: string; name: string }> }>;
  framework?: { name?: string; version?: string };
  config?: { inPlace?: boolean; testRunner?: string; concurrency?: number };
};

/** A command run as the leader of its own process group, reaped before it is returned. */
type Run = {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** The group check saw the group alive while the run was live, so its later "gone" is not vacuous. */
  observedLive: boolean;
  /** A member of the group outlived the leader's exit by the grace period, before anything was killed. */
  leftAfterGrace: boolean;
  /** No member of the group survived the reap. */
  groupGone: boolean;
};

type Fixture = { path: string; ceiling: string; baseSha: string; headSha: string };

type LaunchInput = {
  deno: string;
  bridge: string;
  home: string;
  tmp: string;
  denoDir: string;
  ceiling: string;
  headSha: string;
  baseSha: string;
  mutantId: string;
  testId: string;
  report: string;
};

type LaunchModule = { LAUNCH_FLAGS: string[]; launchArgv: (launch: LaunchInput) => string[] };

/** Every owned root this file creates; the last test checks that each was removed. */
const ownedRoots: string[] = [];
let snapshotSources: Record<string, string> | undefined;

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The candidate Deno, refused unless its digest is the verified one and it is not the runner's own binary. */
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

/** An owned root whose removal is registered before any assertion, and checked by the last test. */
function ownedRoot(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "superman-mp1-")));
  ownedRoots.push(root);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** The committed operational files at REVISION, read once and refused unless their bytes match the digests. */
function snapshot(): Record<string, string> {
  if (snapshotSources) return snapshotSources;
  const files: Record<string, string> = {};
  for (const [name, digest] of Object.entries(SNAPSHOT_SHA256)) {
    const bytes = execFileSync("git", ["-C", REPOSITORY, "show", `${REVISION}:.superman/deno-bootstrap/${name}`], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" },
      maxBuffer: 16 * 1024 * 1024,
    });
    if (sha256(bytes) !== digest) throw new Error(`${name} at ${REVISION} is not the recorded snapshot`);
    files[name] = bytes.toString("utf8");
  }
  const line = files["pr-policy.ts"]?.split("\n")[DECISION_LINE - 1]?.trim();
  if (line !== DECISION_TEXT) throw new Error(`line ${DECISION_LINE} is not the protected-path decision: ${line}`);
  snapshotSources = files;
  return files;
}

/** The 1-based column where the decision's whole condition starts, read from the snapshot text. */
function decisionColumn(): number {
  const line = snapshot()["pr-policy.ts"]?.split("\n")[DECISION_LINE - 1] ?? "";
  return line.indexOf("policy.paths.has(f)") + 1;
}

/** The fixture's own Git: every call names the fixture repository, and the search stops at the owned root. */
function fixtureRepository(root: string): Fixture {
  const path = join(root, "fixture");
  mkdirSync(path, { recursive: true });
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: join(root, "home"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CEILING_DIRECTORIES: root,
  };
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        path,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=MP1 Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
      { env, encoding: "utf8" },
    ).trim();
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    writeFileSync(join(path, file), text);
  };
  git("init", "--quiet", "--initial-branch=main");
  write("biome.json", "{}\n");
  write(".scratch/demo/spec.md", "# Approved fixture spec\n");
  write(".scratch/demo/issues/01-fixture.md", "# Fixture\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n");
  git("add", "--all");
  git("commit", "--quiet", "-m", "approved base");
  const baseSha = git("rev-parse", "HEAD");
  git("switch", "--quiet", "-c", "ticket/demo-01");
  write("biome.json", '{ "changed": true }\n');
  git("add", "--all");
  git("commit", "--quiet", "-m", "candidate");
  return { path, ceiling: root, baseSha, headSha: git("rev-parse", "HEAD") };
}

/**
 * The cleared environment and the operational launch behind the bridge.
 *
 * One module, written into the project, used both by the generated Vitest case
 * and by this host's direct healthy run, so the two launches cannot drift.
 * Every child also reports the profile its snapshot's exec seam declares, and
 * the host checks the two lists are the same.
 */
function launchSource(): string {
  return `export type Launch = {
  deno: string;
  bridge: string;
  home: string;
  tmp: string;
  denoDir: string;
  ceiling: string;
  headSha: string;
  baseSha: string;
  mutantId: string;
  testId: string;
  report: string;
};

/** The operational launch flags, as direct-gates' denoLaunch passes them. */
export const LAUNCH_FLAGS = [
  "--no-prompt",
  "--no-config",
  "--no-lock",
  "--no-npm",
  "--no-remote",
  "--allow-read",
  "--allow-write",
  "--allow-env",
  "--allow-run",
];

export function launchArgv(launch: Launch): string[] {
  return [
    "-i",
    "PATH=/usr/bin:/bin",
    \`HOME=\${launch.home}\`,
    \`TMPDIR=\${launch.tmp}\`,
    \`DENO_DIR=\${launch.denoDir}\`,
    "DENO_NO_UPDATE_CHECK=1",
    "DENO_NO_PACKAGE_JSON=1",
    "GIT_CONFIG_NOSYSTEM=1",
    "GIT_CONFIG_GLOBAL=/dev/null",
    \`GIT_CEILING_DIRECTORIES=\${launch.ceiling}\`,
    "HEAD_REF=ticket/demo-01",
    \`HEAD_SHA=\${launch.headSha}\`,
    \`BASE_SHA=\${launch.baseSha}\`,
    launch.deno,
    "run",
    ...LAUNCH_FLAGS,
    launch.bridge,
    launch.mutantId,
    launch.testId,
    launch.report,
  ];
}
`;
}

/**
 * The bridge: activates the requested mutant, arms Stryker's hit counter, then loads the snapshot.
 *
 * The subject decides at import, so the namespace is set first and the subject
 * is imported dynamically after it. The instrumented code counts a hit only
 * when it evaluates the active mutant's switch while the counter is armed, so a
 * hit count of one or more shows the mutant was active when the decision ran.
 * A static import would be hoisted and run first; that ordering is MP1's red.
 */
function bridgeSource(): string {
  return `const [mutantId = "", testId = "", reportPath = ""] = Deno.args;
type Coverage = { static: Record<string, number>; perTest: Record<string, Record<string, number>> };
type StrykerNamespace = { activeMutant?: string; currentTestId?: string; mutantCoverage?: Coverage; hitCount?: number };
const host = globalThis as typeof globalThis & { __stryker__?: StrykerNamespace };
const ns: StrykerNamespace = host.__stryker__ ?? (host.__stryker__ = {});
ns.activeMutant = mutantId;
ns.hitCount = 0;
if (testId !== "") ns.currentTestId = testId;
const subject = new URL("./pr-policy.ts", import.meta.url);
const instrumented = (await Deno.readTextFile(subject)).includes("stryMutAct_9fa48");
await import(subject.href);
const seam = (await import(new URL("./exec.ts", import.meta.url).href)) as {
  DENO_LAUNCH_FLAGS: readonly string[];
  DENO_PERMISSIONS: string[];
};
await Deno.writeTextFile(
  reportPath,
  JSON.stringify({
    deno: Deno.version.deno,
    execPath: Deno.execPath(),
    instrumented,
    subjectPath: subject.pathname,
    profile: [...seam.DENO_LAUNCH_FLAGS, ...seam.DENO_PERMISSIONS],
    coverage: ns.mutantCoverage ?? null,
    hitCount: ns.hitCount,
  }),
);
`;
}

/** The one Vitest case. Without the intended assertion it is the survivor control. */
function caseSource(intended: boolean): string {
  const assertion = intended
    ? `  // The intended rejection assertion, one expectation: the exit status and the refusal diagnostic together.
  expect({ status: child.status, refused: child.stdout.includes(${JSON.stringify(REFUSAL)}) }).toEqual({
    status: 1,
    refused: true,
  });
`
    : "";
  return `import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { launchArgv } from "./launch.ts";

type Coverage = { static: Record<string, number>; perTest: Record<string, Record<string, number>> };
type StrykerNamespace = { activeMutant?: string; currentTestId?: string; mutantCoverage?: Coverage; hitCount?: number };
type BridgeReport = { coverage: Coverage | null; hitCount?: number };

const host = globalThis as typeof globalThis & { __stryker__?: StrykerNamespace };
const ns: StrykerNamespace = host.__stryker__ ?? (host.__stryker__ = {});

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(\`\${name} is required\`);
  return value;
}

test(${JSON.stringify(CASE_NAME)}, () => {
  const root = required("SUPERMAN_MUTATION_ROOT");
  const project = required("SUPERMAN_PILOT_PROJECT");
  const worker = join(root, "workers", String(process.pid));
  const home = join(worker, "home");
  const tmp = join(worker, "tmp");
  const denoDir = join(worker, "deno-dir");
  for (const dir of [home, tmp, denoDir]) mkdirSync(dir, { recursive: true });
  const mutantId = ns.activeMutant ?? "";
  const testId = ns.currentTestId ?? "";
  const report = join(worker, \`bridge-\${randomUUID()}.json\`);
  const startedAt = Date.now();
  const child = spawnSync(
    "/usr/bin/env",
    launchArgv({
      deno: required("SUPERMAN_DENO_BIN"),
      bridge: join(project, "subject", "bridge.ts"),
      home,
      tmp,
      denoDir,
      ceiling: required("SUPERMAN_FIXTURE_CEILING"),
      headSha: required("SUPERMAN_FIXTURE_HEAD"),
      baseSha: required("SUPERMAN_FIXTURE_BASE"),
      mutantId,
      testId,
      report,
    }),
    { cwd: required("SUPERMAN_FIXTURE_REPO"), env: {}, encoding: "utf8", shell: false, timeout: 60_000 },
  );
  const finishedAt = Date.now();
  let bridged: BridgeReport | null = null;
  try {
    bridged = JSON.parse(readFileSync(report, "utf8")) as BridgeReport;
  } catch {
    bridged = null;
  }
  mkdirSync(join(project, "outcomes"), { recursive: true });
  writeFileSync(
    join(project, "outcomes", \`\${process.pid}-\${mutantId || "dry"}-\${randomUUID()}.json\`),
    JSON.stringify({
      requestedMutant: mutantId,
      testId,
      pid: process.pid,
      startedAt,
      finishedAt,
      status: child.status,
      signal: child.signal,
      stdout: child.stdout,
      stderr: child.stderr,
      error: child.error?.message ?? null,
      bridged,
    }),
  );
  // A launch, permission or tool failure is never a kill: the worker dies and Stryker scores no Killed.
  if (
    child.error ||
    child.signal ||
    bridged === null ||
    typeof bridged.hitCount !== "number" ||
    (child.status !== 0 && child.status !== 1)
  ) {
    process.kill(process.pid, "SIGKILL");
    throw new Error("unreachable");
  }
  if (bridged.coverage) ns.mutantCoverage = bridged.coverage;
  ns.hitCount = bridged.hitCount;
  expect(child.stdout).toContain(${JSON.stringify(TICKET_NOTE)});
${assertion}});
`;
}

/** The owned project: snapshot, bridge, launch module, one case, and the pinned runner's configs. */
function writeProject(root: string, intended: boolean): string {
  const project = join(root, "project");
  const subject = join(project, "subject");
  mkdirSync(subject, { recursive: true });
  for (const [name, text] of Object.entries(snapshot())) writeFileSync(join(subject, name), text);
  writeFileSync(join(subject, "bridge.ts"), bridgeSource());
  writeFileSync(join(subject, "launch.ts"), launchSource());
  writeFileSync(join(project, CASE_FILE), caseSource(intended));
  writeFileSync(join(project, "package.json"), '{"private":true,"type":"module"}\n');
  writeFileSync(
    join(project, "vitest.config.ts"),
    `import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { environment: "node", include: [${JSON.stringify(CASE_FILE)}] } });\n`,
  );
  writeFileSync(
    join(project, "stryker.config.json"),
    JSON.stringify(
      {
        testRunner: "vitest",
        plugins: ["@stryker-mutator/vitest-runner"],
        vitest: { configFile: "vitest.config.ts", related: false },
        mutate: [`subject/pr-policy.ts:${DECISION_LINE}-${DECISION_LINE}`],
        reporters: ["clear-text", "json"],
        jsonReporter: { fileName: "mutation.json" },
        coverageAnalysis: "perTest",
        thresholds: { high: 100, low: 0, break: null },
        inPlace: true,
        force: true,
        incremental: false,
        symlinkNodeModules: false,
        concurrency: 2,
        timeoutMS: 60_000,
        timeoutFactor: 1.5,
      },
      null,
      2,
    ),
  );
  symlinkSync(NODE_MODULES, join(project, "node_modules"));
  return project;
}

async function loadLaunch(project: string): Promise<LaunchModule> {
  const loaded = (await import(pathToFileURL(join(project, "subject", "launch.ts")).href)) as Partial<LaunchModule>;
  if (!Array.isArray(loaded.LAUNCH_FLAGS) || typeof loaded.launchArgv !== "function")
    throw new Error("the generated launch module does not export LAUNCH_FLAGS and launchArgv");
  return { LAUNCH_FLAGS: loaded.LAUNCH_FLAGS, launchArgv: loaded.launchArgv };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

/** Whether no process of the group survives. Only meaningful for a group leader's pid. */
function groupIsGone(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    // EPERM: the id now names a group this user does not own, so nothing of ours survives.
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ESRCH" || code === "EPERM";
  }
}

/** Whether one process is gone. EPERM means the pid now names another user's process, so ours is gone. */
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
 * exits, the group gets a grace period to empty on its own, which is the run's
 * own cleanup; then whatever is left is killed and reaped, so no assertion
 * ever runs while a worker or a Deno child of this run is alive.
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

/** The run cleaned up after itself, and the reap left nothing; checked only after the reap. */
function assertReaped(run: Run, what: string): void {
  assert.equal(run.observedLive, true, `${what}: the group check never saw the run alive`);
  assert.equal(run.leftAfterGrace, false, `${what}: a process outlived the run's own exit`);
  assert.equal(run.groupGone, true, `${what}: a process survived the reap`);
}

function readReport(project: string): Report {
  return JSON.parse(readFileSync(join(project, "mutation.json"), "utf8")) as Report;
}

function readOutcomes(project: string): ChildOutcome[] {
  const dir = join(project, "outcomes");
  return readdirSync(dir).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as ChildOutcome);
}

function testName(report: Report, id: string): string {
  for (const file of Object.values(report.testFiles ?? {})) {
    const found = file.tests?.find((item) => item.id === id);
    if (found) return found.name;
  }
  throw new Error(`unknown Stryker test id ${id}`);
}

function subjectEntry(report: Report): { source?: string; mutants: Mutant[] } {
  const entry = Object.entries(report.files).find(([name]) => name.endsWith("subject/pr-policy.ts"));
  if (!entry) throw new Error(`no subject in report: ${Object.keys(report.files).join(",")}`);
  return entry[1];
}

/**
 * The named fault: the decision's whole condition replaced by `false`, so a
 * protected path falls through unrefused. The same mutator also replaces the
 * inner `matchesAny(...) && !matchesAny(...)` operand, so the fault is named by
 * the column where its condition starts.
 */
function namedFault(mutants: Mutant[]): Mutant {
  const column = decisionColumn();
  const found = mutants.filter(
    (mutant) =>
      mutant.mutatorName === "ConditionalExpression" &&
      mutant.replacement === "false" &&
      mutant.location?.start?.line === DECISION_LINE &&
      mutant.location.start.column === column,
  );
  if (found.length !== 1) throw new Error(`expected one named fault, found ${found.length}`);
  return found[0] as Mutant;
}

type Measurement = {
  deno: string;
  project: string;
  run: Run;
  launch: LaunchModule;
};

/** One Stryker run over the snapshot's decision line, with the intended assertion or without it. */
async function measure(t: TestContext, intended: boolean): Promise<Measurement> {
  const deno = requireDeno();
  requireToolIdentities();
  const root = ownedRoot(t);
  const fixture = fixtureRepository(root);
  const project = writeProject(root, intended);
  const launch = await loadLaunch(project);
  for (const dir of ["stryker-home", "stryker-tmp"]) mkdirSync(join(root, dir), { recursive: true });
  const run = await runReaped(
    process.execPath,
    [
      STRYKER_BIN,
      "run",
      "stryker.config.json",
      "--allowConsoleColors",
      "false",
      "--mutate",
      `subject/pr-policy.ts:${DECISION_LINE}-${DECISION_LINE}`,
    ],
    {
      cwd: project,
      env: {
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: join(root, "stryker-home"),
        TMPDIR: join(root, "stryker-tmp"),
        CI: "true",
        SUPERMAN_DENO_BIN: deno,
        SUPERMAN_MUTATION_ROOT: root,
        SUPERMAN_PILOT_PROJECT: project,
        SUPERMAN_FIXTURE_REPO: fixture.path,
        SUPERMAN_FIXTURE_CEILING: fixture.ceiling,
        SUPERMAN_FIXTURE_BASE: fixture.baseSha,
        SUPERMAN_FIXTURE_HEAD: fixture.headSha,
      },
      timeoutMs: 480_000,
    },
  );
  return { deno, project, run, launch };
}

/**
 * The public report and every child bind the inputs this run claims: the
 * report's own copies of the mutated source and of the case, and each child's
 * runtime, subject and launch profile.
 */
function assertBound(measurement: Measurement, report: Report, outcomes: ChildOutcome[], intended: boolean): void {
  assert.equal(report.framework?.name, "StrykerJS");
  assert.equal(report.framework?.version, "10.1.1");
  assert.equal(report.config?.inPlace, true);
  assert.equal(report.config?.testRunner, "vitest");
  assert.equal(report.config?.concurrency, 2);
  assert.equal(sha256(subjectEntry(report).source ?? ""), SNAPSHOT_SHA256["pr-policy.ts"]);
  assert.equal(sha256(report.testFiles?.[CASE_FILE]?.source ?? ""), sha256(caseSource(intended)));
  assert.equal(outcomes.length > 0, true, "no child outcome was recorded");
  for (const child of outcomes) {
    assert.ok(child.bridged, `child ${child.pid} wrote no bridge report`);
    assert.equal(child.bridged.deno, DENO_VERSION);
    assert.equal(realpathSync(child.bridged.execPath), realpathSync(measurement.deno));
    assert.equal(child.bridged.instrumented, true);
    assert.equal(child.bridged.subjectPath, join(measurement.project, "subject", "pr-policy.ts"));
    assert.deepEqual(child.bridged.profile, measurement.launch.LAUNCH_FLAGS);
  }
}

/** The run produced only valid outcomes, all on the decision line. */
function assertValid(mutants: Mutant[]): void {
  assert.equal(mutants.length > 0, true, "no mutant was generated");
  for (const mutant of mutants) {
    assert.equal(mutant.location?.start?.line, DECISION_LINE, `${mutant.id} is outside the decision line`);
    assert.equal(INVALID_STATUSES.includes(mutant.status), false, `${mutant.id}: ${mutant.status}`);
  }
}

/** The named fault ran live: its decision failed open during import, with the mutant active. */
function assertLive(fault: Mutant, outcomes: ChildOutcome[]): void {
  const runs = outcomes.filter((child) => child.requestedMutant === fault.id);
  assert.equal(runs.length > 0, true, "no child ran the named fault");
  for (const child of runs) {
    assert.equal(child.status, 0, child.stdout);
    assert.match(child.stdout, /^pr-policy: pass$/mu);
    assert.equal(child.stdout.includes(TICKET_NOTE), true, child.stdout);
    assert.equal((child.bridged?.hitCount ?? 0) >= 1, true, `hit count ${child.bridged?.hitCount}`);
  }
}

function describeMutants(mutants: Mutant[]): string {
  return mutants
    .map((mutant) => `${mutant.id}:${mutant.mutatorName}->${mutant.replacement}=${mutant.status}`)
    .join(" ");
}

test("the unmutated operational snapshot refuses a protected path through actual Deno", {
  timeout: 120_000,
}, async (t) => {
  const deno = requireDeno();
  const root = ownedRoot(t);
  const fixture = fixtureRepository(root);
  const project = writeProject(root, true);
  const launch = await loadLaunch(project);
  const worker = join(root, "workers", "healthy");
  for (const dir of ["home", "tmp", "deno-dir"]) mkdirSync(join(worker, dir), { recursive: true });
  const report = join(worker, "bridge.json");
  const run = await runReaped(
    "/usr/bin/env",
    launch.launchArgv({
      deno,
      bridge: join(project, "subject", "bridge.ts"),
      home: join(worker, "home"),
      tmp: join(worker, "tmp"),
      denoDir: join(worker, "deno-dir"),
      ceiling: fixture.ceiling,
      headSha: fixture.headSha,
      baseSha: fixture.baseSha,
      mutantId: "",
      testId: "",
      report,
    }),
    { cwd: fixture.path, env: {}, timeoutMs: 60_000 },
  );
  assertReaped(run, "the healthy run");
  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.equal(run.stdout.includes(REFUSAL), true, run.stdout);
  assert.match(run.stdout, /^pr-policy: fail \(1\)$/mu);
  const bridged = JSON.parse(readFileSync(report, "utf8")) as BridgeReport;
  assert.equal(bridged.deno, DENO_VERSION);
  assert.equal(realpathSync(bridged.execPath), realpathSync(deno));
  assert.equal(bridged.instrumented, false);
  assert.equal(bridged.hitCount, 0);
  assert.deepEqual(bridged.profile, launch.LAUNCH_FLAGS);
  t.diagnostic(`healthy stdout sha256 ${sha256(run.stdout)}`);
  t.diagnostic(`launch profile ${launch.LAUNCH_FLAGS.join(" ")}`);
});

test("Stryker kills the named protected-path fault only after actual Deno loaded the instrumented snapshot with it active", {
  timeout: 600_000,
}, async (t) => {
  const measurement = await measure(t, true);
  // Every process of the run is reaped before the first assertion.
  assertReaped(measurement.run, "the Stryker run");
  assert.equal(measurement.run.status, 0, `${measurement.run.stdout}\n${measurement.run.stderr}`);
  const report = readReport(measurement.project);
  const mutants = subjectEntry(report).mutants;
  const outcomes = readOutcomes(measurement.project);
  assertBound(measurement, report, outcomes, true);
  assertValid(mutants);
  const fault = namedFault(mutants);
  assert.equal(fault.status, "Killed");
  assert.deepEqual(
    fault.killedBy?.map((id) => testName(report, id)),
    [CASE_NAME],
  );
  assert.deepEqual(
    fault.coveredBy?.map((id) => testName(report, id)),
    [CASE_NAME],
  );
  // The kill is the intended assertion's own failure, not the earlier note assertion or a setup error.
  assert.match(fault.statusReason ?? "", INTENDED_FAILURE);
  assertLive(fault, outcomes);

  // The healthy control through the runner: the instrumented snapshot refuses with no mutant active, and
  // every counter its code recorded belongs to the intended case, none to load outside a test.
  const dry = outcomes.filter((child) => child.requestedMutant === "");
  assert.equal(dry.length > 0, true, "no healthy dry-run outcome");
  for (const child of dry) {
    assert.equal(child.status, 1, child.stdout);
    assert.equal(child.stdout.includes(REFUSAL), true, child.stdout);
    assert.equal(child.bridged?.hitCount, 0);
    assert.deepEqual(child.bridged?.coverage?.static, {});
    const counts = child.bridged?.coverage?.perTest[`${join(measurement.project, CASE_FILE)}#${CASE_NAME}`];
    assert.equal((counts?.[fault.id] ?? 0) >= 1, true, JSON.stringify(child.bridged?.coverage));
  }

  // Each mutant's child ran with its own mutant active, and only the named fault failed open.
  const mutantRuns = outcomes.filter((child) => child.requestedMutant !== "");
  for (const child of mutantRuns) {
    assert.equal((child.bridged?.hitCount ?? 0) >= 1, true, `mutant ${child.requestedMutant} was not active`);
    assert.equal(child.status === 0, child.requestedMutant === fault.id, `mutant ${child.requestedMutant}`);
  }
  // Two of those children, from different workers, ran at the same time, each window being one child's own
  // launch to exit; each still behaved as its own mutant, so neither saw the other's activation.
  const concurrent = mutantRuns.flatMap((a, i) =>
    mutantRuns
      .slice(i + 1)
      .filter((b) => a.pid !== b.pid && a.startedAt < b.finishedAt && b.startedAt < a.finishedAt)
      .map((b) => [a, b] as const),
  );
  assert.equal(concurrent.length > 0, true, "no two workers' children ran at the same time");

  // Cleanup: the liveness check sees a live process, no worker survived, and the in-place run restored
  // the snapshot's bytes.
  assert.equal(pidIsGone(process.pid), false, "the liveness check cannot see a live process");
  for (const child of outcomes) assert.equal(pidIsGone(child.pid), true, `worker ${child.pid} is still alive`);
  assert.equal(
    sha256(readFileSync(join(measurement.project, "subject", "pr-policy.ts"))),
    SNAPSHOT_SHA256["pr-policy.ts"],
  );
  t.diagnostic(`report sha256 ${sha256(readFileSync(join(measurement.project, "mutation.json")))}`);
  t.diagnostic(`case sha256 ${sha256(caseSource(true))}`);
  t.diagnostic(`named fault ${fault.id} statusReason ${JSON.stringify(fault.statusReason)}`);
  t.diagnostic(`mutants ${describeMutants(mutants)}`);
  t.diagnostic(
    `concurrent ${concurrent
      .map(
        ([a, b]) =>
          `${a.pid}:${a.requestedMutant}[${a.startedAt}-${a.finishedAt}]~${b.pid}:${b.requestedMutant}[${b.startedAt}-${b.finishedAt}]`,
      )
      .join(" ")}`,
  );
});

test("removing the intended assertion lets the live named fault survive", { timeout: 600_000 }, async (t) => {
  const measurement = await measure(t, false);
  assertReaped(measurement.run, "the Stryker run");
  assert.equal(measurement.run.status, 0, `${measurement.run.stdout}\n${measurement.run.stderr}`);
  const report = readReport(measurement.project);
  const mutants = subjectEntry(report).mutants;
  const outcomes = readOutcomes(measurement.project);
  assertBound(measurement, report, outcomes, false);
  assertValid(mutants);
  const fault = namedFault(mutants);
  assert.equal(fault.status, "Survived");
  assert.deepEqual(fault.killedBy ?? [], []);
  assert.deepEqual(
    fault.coveredBy?.map((id) => testName(report, id)),
    [CASE_NAME],
  );
  // It survived while live: its decision still failed open during import, with the mutant active.
  assertLive(fault, outcomes);
  for (const child of outcomes) assert.equal(pidIsGone(child.pid), true, `worker ${child.pid} is still alive`);
  assert.equal(
    sha256(readFileSync(join(measurement.project, "subject", "pr-policy.ts"))),
    SNAPSHOT_SHA256["pr-policy.ts"],
  );
  t.diagnostic(`report sha256 ${sha256(readFileSync(join(measurement.project, "mutation.json")))}`);
  t.diagnostic(`case sha256 ${sha256(caseSource(false))}`);
  t.diagnostic(`mutants ${describeMutants(mutants)}`);
});

test("every owned root the probe created is removed", () => {
  assert.equal(ownedRoots.length, 3, `owned roots: ${ownedRoots.join(", ")}`);
  for (const root of ownedRoots) assert.equal(existsSync(root), false, `${root} was left behind`);
});
