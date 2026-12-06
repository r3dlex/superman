// Test-only bridge between a Vitest critical case and actual Deno.
//
// A critical case runs under Vitest, so under Node, and its subject is an
// operational Deno module. The bridge launches actual Deno through the owned
// child seam (`.superman/ci/raw-fixture.ts` `runOwned`; SUP-002 keeps
// `node:child_process` out of this root), with the operational launch flags.
// Inside the child a generated bridge program, written outside the Deno root,
// activates the mutant the runner asked for and arms Stryker's hit counter
// before it imports the subject: the subjects decide at import, so a mutant
// can show only if it was active before the module loaded. What the child
// observed (its hit count and its per-test coverage) is handed back to the
// runner's own namespace, so Stryker attributes and limits the mutant as if it
// had run in process.
//
// Not a gate and not an operational module: excluded from the coverage
// inventory, outside every mutation span.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { onTestFinished } from "vitest";
import { runOwned } from "../../ci/raw-fixture.ts";

/** The Deno root the case's subject belongs to: the snapshot's, when the runner measures one. */
export const DENO_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));

/** The operational launch, as direct-gates' `denoLaunch` passes it: neutralized discovery, explicit grants. */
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

type Coverage = { static: Record<string, number>; perTest: Record<string, Record<string, number>> };
type StrykerNamespace = {
  activeMutant?: string;
  currentTestId?: string;
  mutantCoverage?: Coverage;
  hitCount?: number;
  hitLimit?: number;
};

/** What the bridge program observed inside the Deno child, written after the subject loaded. */
export type BridgeReport = {
  deno: string;
  execPath: string;
  /** The Deno root's modules that carry Stryker's instrumentation. */
  instrumented: string[];
  subject: string;
  /** The launch profile the subject's own exec seam declares. */
  profile: string[];
  coverage: Coverage | null;
  hitCount: number;
  /** The subject's uncaught failure at import, if any; the child then exits as it would have alone. */
  threw: string | null;
};

/** One Deno child as the case ran it. */
export type DenoRun = { status: number | null; stdout: string; stderr: string; output: string };

/**
 * The bridge program. It takes its inputs from variables it removes before
 * the subject loads, so the subject sees only the environment the case gave
 * it, and its own arguments pass through to the subject untouched.
 */
const BRIDGE = `const take = (name: string): string => {
  const value = Deno.env.get(name) ?? "";
  Deno.env.delete(name);
  return value;
};
const subject = take("SUPERMAN_BRIDGE_SUBJECT");
const seamUrl = take("SUPERMAN_BRIDGE_SEAM");
const mutantId = take("SUPERMAN_BRIDGE_MUTANT");
const testId = take("SUPERMAN_BRIDGE_TEST");
const reportPath = take("SUPERMAN_BRIDGE_REPORT");
const hitLimit = take("SUPERMAN_BRIDGE_HIT_LIMIT");
type Coverage = { static: Record<string, number>; perTest: Record<string, Record<string, number>> };
type StrykerNamespace = {
  activeMutant?: string;
  currentTestId?: string;
  mutantCoverage?: Coverage;
  hitCount?: number;
  hitLimit?: number;
};
const host = globalThis as typeof globalThis & { __stryker__?: StrykerNamespace };
const ns: StrykerNamespace = host.__stryker__ ?? (host.__stryker__ = {});
ns.activeMutant = mutantId;
ns.hitCount = 0;
// The runner's hit limit applies inside the child too, so a mutant that loops ends as the runner's Timeout.
if (hitLimit !== "") ns.hitLimit = Number(hitLimit);
if (testId !== "") ns.currentTestId = testId;
const root = new URL("./", seamUrl);
const instrumented: string[] = [];
for (const entry of Deno.readDirSync(root)) {
  if (entry.isFile && entry.name.endsWith(".ts") && Deno.readTextFileSync(new URL(entry.name, root)).includes("stryMutAct_9fa48"))
    instrumented.push(entry.name);
}
let threw: unknown;
try {
  await import(subject);
} catch (error) {
  threw = error;
}
const seam = (await import(seamUrl)) as { DENO_LAUNCH_FLAGS: readonly string[]; DENO_PERMISSIONS: string[] };
Deno.writeTextFileSync(
  reportPath,
  JSON.stringify({
    deno: Deno.version.deno,
    execPath: Deno.execPath(),
    instrumented: instrumented.sort(),
    subject,
    profile: [...seam.DENO_LAUNCH_FLAGS, ...seam.DENO_PERMISSIONS],
    coverage: ns.mutantCoverage ?? null,
    hitCount: ns.hitCount,
    threw: threw === undefined ? null : String(threw instanceof Error ? threw.message : threw),
  }),
);
if (threw !== undefined) throw threw;
`;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

/** An owned temporary directory, removed when the case finishes whatever it found. */
export function ownedDirectory(prefix: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), `superman-critical-${prefix}-`)));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

/** Write a file into a fixture root, creating the directories it needs. */
export function writeIn(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/**
 * A fixture repository's Git. The repository is named in the arguments, the
 * discovery stops above it, and no system or global configuration is read, so
 * a command can never reach the checkout under measurement.
 */
export function fixtureGit(root: string): (...args: string[]) => string {
  return (...args) => {
    const result = runOwned(
      "git",
      [
        "-C",
        root,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "init.templateDir=",
        "-c",
        "user.name=Critical Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
      {
        cwd: root,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: root,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CEILING_DIRECTORIES: dirname(root),
        },
        encoding: "utf8",
        shell: false,
        timeout: 60_000,
      },
    );
    if (result.error || result.status !== 0)
      throw new Error(`git ${args.join(" ")} failed: ${result.error?.message ?? result.stderr}`);
    return result.stdout.trim();
  };
}

/** The child's own home, temporary directory and Deno cache, inside an owned directory. */
export function childEnvironment(owned: string, extra: Record<string, string> = {}): Record<string, string> {
  for (const dir of ["home", "tmp", "deno-dir"]) mkdirSync(join(owned, dir), { recursive: true });
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: join(owned, "home"),
    TMPDIR: join(owned, "tmp"),
    DENO_DIR: join(owned, "deno-dir"),
    DENO_NO_UPDATE_CHECK: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    ...extra,
  };
}

/**
 * Run the twin's raw-gates entry behind the bridge over a fixture repository,
 * with the fixture's own tools first on PATH, and read the receipt it wrote.
 */
export function runRawGates(
  repo: { root: string },
  args: string[],
  extra: Record<string, string> = {},
): DenoRun & { receipt: Record<string, unknown> | undefined } {
  const owned = ownedDirectory("raw-gates");
  const receiptPath = join(repo.root, ".git", "receipt-critical.json");
  rmSync(receiptPath, { force: true });
  const env = childEnvironment(owned, {
    SUPERMAN_DENO_BIN: required("SUPERMAN_DENO_BIN"),
    GIT_CEILING_DIRECTORIES: dirname(repo.root),
    ...extra,
  });
  env.PATH = `${join(repo.root, ".tools")}:${env.PATH}`;
  const run = runDeno(join(DENO_ROOT, "raw-gates.ts"), [...args, "--receipt", receiptPath], { cwd: repo.root, env });
  let receipt: Record<string, unknown> | undefined;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown>;
  } catch {
    receipt = undefined;
  }
  return { ...run, receipt };
}

/** Add the child's counters to the runner's namespace; a case can run several children. */
function absorb(ns: StrykerNamespace, coverage: Coverage | null): void {
  if (!coverage) return;
  ns.mutantCoverage ??= { static: {}, perTest: {} };
  const target = ns.mutantCoverage;
  for (const [id, count] of Object.entries(coverage.static)) target.static[id] = (target.static[id] ?? 0) + count;
  for (const [test, counts] of Object.entries(coverage.perTest)) {
    target.perTest[test] ??= {};
    const into = target.perTest[test];
    for (const [id, count] of Object.entries(counts)) into[id] = (into[id] ?? 0) + count;
  }
}

/**
 * A launch, permission or tool failure is never detection. Inside a mutant
 * run the worker is ended, so the runner scores no Killed for it; outside one
 * the case fails with the reason.
 */
function toolFailure(ns: StrykerNamespace, directory: string, reason: string): never {
  rmSync(directory, { recursive: true, force: true });
  if (ns.activeMutant) process.kill(process.pid, "SIGKILL");
  throw new Error(`critical bridge: ${reason}`);
}

/**
 * Run a Deno entry behind the bridge, with the operational launch flags.
 *
 * `entry` is an absolute module path: an operational module of the Deno
 * root, or a fixture driver that imports one. The child's arguments are the
 * entry's own; its environment is exactly `env` (nothing of the runner's).
 */
export function runDeno(
  entry: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; timeout?: number },
): DenoRun {
  const host = globalThis as typeof globalThis & { __stryker__?: StrykerNamespace };
  host.__stryker__ ??= {};
  const ns = host.__stryker__;
  const deno = required("SUPERMAN_DENO_BIN");
  const directory = mkdtempSync(join(tmpdir(), "superman-critical-bridge-"));
  try {
    const bridge = join(directory, "bridge.ts");
    const reportPath = join(directory, "report.json");
    writeFileSync(bridge, BRIDGE);
    const requestedMutant = ns.activeMutant ?? "";
    const testId = ns.currentTestId ?? "";
    const startedAt = Date.now();
    const child = runOwned(deno, ["run", ...LAUNCH_FLAGS, bridge, ...args], {
      cwd: options.cwd,
      env: {
        ...options.env,
        SUPERMAN_BRIDGE_SUBJECT: pathToFileURL(entry).href,
        SUPERMAN_BRIDGE_SEAM: pathToFileURL(join(DENO_ROOT, "exec.ts")).href,
        SUPERMAN_BRIDGE_MUTANT: requestedMutant,
        SUPERMAN_BRIDGE_TEST: testId,
        SUPERMAN_BRIDGE_REPORT: reportPath,
        SUPERMAN_BRIDGE_HIT_LIMIT: ns.hitLimit === undefined ? "" : String(ns.hitLimit),
      },
      encoding: "utf8",
      shell: false,
      timeout: options.timeout ?? 180_000,
    });
    const finishedAt = Date.now();
    let report: BridgeReport | null = null;
    try {
      report = JSON.parse(readFileSync(reportPath, "utf8")) as BridgeReport;
    } catch {
      report = null;
    }
    const outcomes = process.env.SUPERMAN_CRITICAL_OUTCOMES;
    if (outcomes) {
      mkdirSync(outcomes, { recursive: true });
      writeFileSync(
        join(outcomes, `${process.pid}-${requestedMutant || "dry"}-${randomUUID()}.json`),
        JSON.stringify({
          requestedMutant,
          testId,
          pid: process.pid,
          startedAt,
          finishedAt,
          entry,
          status: child.status,
          signal: child.signal,
          error: child.error?.message ?? null,
          stdout: child.stdout,
          stderr: child.stderr,
          report,
        }),
      );
    }
    if (child.error || child.signal)
      toolFailure(ns, directory, `${child.error?.message ?? child.signal}\n${child.stderr}`);
    if (report === null || typeof report.hitCount !== "number")
      toolFailure(ns, directory, `the bridge wrote no report (status ${child.status})\n${child.stdout}${child.stderr}`);
    if (JSON.stringify(report.profile) !== JSON.stringify(LAUNCH_FLAGS))
      toolFailure(ns, directory, `the exec seam declares ${report.profile.join(" ")}, not the launched profile`);
    absorb(ns, report.coverage);
    ns.hitCount = (ns.hitCount ?? 0) + report.hitCount;
    return {
      status: child.status,
      stdout: child.stdout,
      stderr: child.stderr,
      output: `${child.stdout}${child.stderr}`,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
