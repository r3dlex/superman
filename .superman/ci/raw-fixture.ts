// Shared fixtures exercise only the protected raw-gates process seam.
import assert from "node:assert/strict";
import { execFileSync, type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import {
  cpSync,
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
import { delimiter, dirname, join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

/** Fixtures must never inherit a caller's repository, index, config or templates. */
export function fixtureEnvironment(): Record<string, string | undefined> {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(?:GIT_|GITHUB_|GH_|SUPERMAN_APP_)/u.test(key) ||
      ["HEAD_SHA", "BASE_SHA", "HEAD_REF", "BASE_REF"].includes(key)
    )
      delete env[key];
  }
  return { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
}

/**
 * An owned child is always bounded: an unbounded child outlives the run that
 * started it, and the run cannot finish while it is alive. The bound is part
 * of the caller's contract, so every owned child is given one.
 */
export function runOwned(
  command: string,
  args: string[],
  options: SpawnSyncOptionsWithStringEncoding & { timeout: number },
) {
  const ownedOptions: SpawnSyncOptionsWithStringEncoding & { detached: boolean } = {
    ...options,
    detached: true,
    killSignal: "SIGKILL",
  };
  ownedOptions.timeout = options.timeout;
  const result = spawnSync(command, args, ownedOptions);
  if (result.pid) {
    try {
      process.kill(-result.pid, "SIGKILL");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ESRCH" && code !== "EPERM") throw error;
    }
  }
  return result;
}

/** Link the repository's installed modules and named binaries into an owned snapshot. */
function linkTools(root: string, path: string, binaries: Record<string, string>): void {
  const modulesDir = join(path, "node_modules");
  mkdirSync(modulesDir);
  for (const item of readdirSync(join(root, "node_modules"))) {
    if (!item.startsWith("."))
      symlinkSync(realpathSync(join(root, "node_modules", item)), join(modulesDir, item), "dir");
  }
  mkdirSync(join(modulesDir, ".bin"));
  const bin = join(root, "node_modules", ".bin");
  if (existsSync(bin)) {
    for (const command of readdirSync(bin)) {
      const link = join(modulesDir, ".bin", command);
      if (!existsSync(link)) symlinkSync(realpathSync(join(bin, command)), link);
    }
  }
  for (const [command, file] of Object.entries(binaries)) {
    const link = join(modulesDir, ".bin", command);
    rmSync(link, { force: true });
    symlinkSync(realpathSync(join(root, "node_modules", file)), link);
  }
}

/** Materialise an owned snapshot of one committed revision outside the caller's checkout. */
export function ownedSnapshot(
  root: string,
  temporary: string,
  name: string,
  sha: string,
  env: NodeJS.ProcessEnv,
  binaries: Record<string, string> = { vitest: "vitest/vitest.mjs", tsrs: "tsrs/bin/tsrs" },
): string {
  const path = join(temporary, name);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "init.templateDir=", ...args], {
      cwd: temporary,
      env,
      encoding: "utf8",
      shell: false,
      maxBuffer: 64 * 1024 * 1024,
    });
  git("clone", "--quiet", "--no-checkout", "--no-hardlinks", "--", root, path);
  git("-C", path, "read-tree", sha);
  git("-C", path, "checkout-index", "--all");
  git("-C", path, "update-ref", "--no-deref", "HEAD", sha);
  linkTools(root, path, binaries);
  return path;
}

// The fixture's own directory, read the way both runtimes read it: the
// Deno twin loads this module too, and under Deno the dirname is optional.
// The value is the same one the Node idiom names.
const here = dirname(fileURLToPath(import.meta.url));
const entrypoint = resolve(here, "../deno-bootstrap/raw-gates.ts");
const DENO_FLAGS = [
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
const modules = resolve(here, "../../node_modules");
const isolated = fixtureEnvironment();
/**
 * The bound a fixture's gate child runs under. It is below the suite's own
 * timeout on purpose: a child that outlives the suite makes the suite time
 * out, and a timeout is an ambiguous mutation outcome that the gate refuses.
 */
export const GATE_CHILD_TIMEOUT = 45_000;
/**
 * Child bound for G9 process-seam fixtures run under `node --test` (not Vitest):
 * leaves headroom above G9's 90-second Vitest replay timeout so the hang-cleanup
 * fixture observes G9's own timeout and process-group kill.
 */
export const REPLAY_CHILD_TIMEOUT = 120_000;

const pins = {
  archgate: "0.61.0",
  tsrs: "0.20.1-ts7.1.0-beta",
  typescript: "7.1.0-beta",
  biome: "2.6.10",
  trivy: "0.76.1",
  pnpm: "12.16.1",
  node: "26",
  vitest: "5.0.5",
  knip: "6.43.0",
  jscpd: "5.4.2",
  stryker: "10.1.1",
};

/**
 * The approved-base repository a fixture starts from.
 *
 * Every fixture begins from the same repository: the approved base commit, its
 * files and its Git identity. It is built once per ticket kind and copied into
 * each fixture, so a fixture costs a copy and a branch instead of a Git
 * process for every step of its setup. The copy is exact — the same commit,
 * the same tree and the same identity — under a fresh working directory.
 */
type Template = { root: string; baseSha: string };
const templates = new Map<string, Template>();
const templateRoots: string[] = [];
process.on("exit", () => {
  for (const root of templateRoots) rmSync(root, { recursive: true, force: true });
});

/** Write a file into a repository root, creating the directories it needs. */
function writeIn(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/**
 * Run a Git command in a repository root.
 *
 * The fixture's Git identity and its empty template directory are given to
 * every invocation. A commit needs an author, and an empty template keeps
 * `git init` from copying sample hooks the fixture never runs, so neither
 * costs a process of its own.
 *
 * The repository the command belongs to travels in the arguments, not only in
 * the working directory: `--git-dir` and `--work-tree` name the fixture's own
 * repository whichever directory the process happens to be in. A command that
 * lost its working directory would otherwise write into the repository under
 * test, which is the one repository a fixture must never touch.
 */
function gitIn(root: string, ...args: string[]): string {
  const repository = join(root, ".git");
  return execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "init.templateDir=",
      "-c",
      "user.name=Raw Gate Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "--git-dir",
      repository,
      "--work-tree",
      root,
      ...args,
    ],
    {
      cwd: root,
      env: isolated,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    },
  );
}

/** Build the approved-base repository a fixture of this ticket kind starts from. */
function buildTemplate(kind: string): Template {
  const root = mkdtempSync(join(tmpdir(), "superman-raw-template-"));
  templateRoots.push(root);
  const write = (path: string, content: string) => writeIn(root, path, content);
  const git = (...args: string[]) => gitIn(root, ...args);
  git("init", "--quiet", "--initial-branch=main");
  // The identity belongs to the repository, not to the commands the fixture
  // runs: a commit made inside a fixture by any other means needs an author
  // too, and it finds one here.
  git("config", "user.name", "Raw Gate Fixture");
  git("config", "user.email", "fixture@example.invalid");
  write(".gitignore", "node_modules\n.tools/\n");
  // The fixture's node_modules is the reviewed tree's, reached by a symlink.
  // A pnpm command that installed would rewrite that tree through the link,
  // so the fixture installs nothing: the reviewed tree's own script and
  // pnpmfile settings, and the dependency check that would start an install.
  write(".npmrc", "ignore-scripts=true\nignore-pnpmfile=true\nverify-deps-before-run=false\n");
  // Native pnpm 12's offline version probe also needs the provisioning lock.
  write("pnpm-lock.yaml", readFileSync(resolve(here, "../../pnpm-lock.yaml"), "utf8"));
  write(".scratch/demo/spec.md", "# Approved spec\n");
  write(".scratch/demo/issues/01-feature.md", `# Ticket\n\n**Kind:** ${kind}\n`);
  write(
    "package.json",
    JSON.stringify({
      type: "module",
      packageManager: "pnpm@12.16.1",
      devDependencies: JSON.parse(readFileSync(resolve(here, "../../package.json"), "utf8")).devDependencies,
    }),
  );
  write(
    "tsconfig.json",
    '{"compilerOptions":{"strict":true,"target":"ESNext","module":"NodeNext","noEmit":true,"allowImportingTsExtensions":true,"types":["node"]},"include":["src/**/*.ts","test/**/*.ts"]}\n',
  );
  write(
    "vitest.config.ts",
    "export default { test: { include: ['test/**/*.test.ts', 'src/**/*.test.ts'], testTimeout: 1000 } };\n",
  );
  write(
    ".superman/ci/bootstrap.json",
    JSON.stringify({
      version: 1,
      tools: pins,
      policyInputs: ["tsconfig.json", "vitest.config.ts"],
      test: { files: ["test/**/*.test.ts", "src/**/*.test.ts"], support: ["test/**"] },
    }),
  );
  write("src/value.ts", "export const value = 0;\n");
  // The Deno quality baseline the cutover records (§17). Every fixture holds
  // it, so the Deno sibling's quality gates exercise the post-cutover path
  // where its own baseline exists; tests of the pre-cutover n/a remove it in
  // a candidate commit. The marker is not a measurement input, so it is not
  // part of the sibling's measured identity, and the Node gates never read it.
  write(".superman/deno-bootstrap/quality-baseline.json", "{}\n");
  git("add", "--all");
  git("commit", "--quiet", "-m", "approved base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const built: Template = { root, baseSha: git("rev-parse", "HEAD").trim() };
  templates.set(kind, built);
  return built;
}

export function fixture(t: TestContext, branch = "ticket/demo-01", kind = "behavior", modulesDir = modules) {
  // The template is built once per ticket kind and kept for the rest of the
  // run. A miss builds it and stores it, so the second fixture of a kind
  // copies a repository instead of building one.
  const template = templates.get(kind) ?? buildTemplate(kind);
  const root = mkdtempSync(join(tmpdir(), "superman-raw-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // The copy is the approved base: the same commit, the same tree and the
  // same identity, under this fixture's own working directory.
  cpSync(template.root, root, { recursive: true, verbatimSymlinks: true });
  const write = (path: string, content: string) => writeIn(root, path, content);
  const git = (...args: string[]) => gitIn(root, ...args);
  const baseSha = template.baseSha;
  git("switch", "--quiet", "-c", branch);
  symlinkSync(modulesDir, join(root, "node_modules"), "dir");
  // A developer store is optional. CI puts the pinned pnpm on PATH; skipping the
  // shim left .tools absent and G11 died on ENOENT instead of the gate refusal.
  const preferred =
    process.env.SUPERMAN_TEST_PNPM ??
    join(homedir(), ".local/share/pnpm/.tools/pnpm/12.16.1/node_modules/pnpm/bin/pnpm.mjs");
  const pnpmCli = existsSync(preferred)
    ? preferred
    : execFileSync("which", ["pnpm"], { env: isolated, encoding: "utf8", shell: false }).trim();
  mkdirSync(join(root, ".tools"));
  const launch = pnpmCli.endsWith(".mjs")
    ? `spawnSync(process.execPath, [${JSON.stringify(pnpmCli)}, ...process.argv.slice(2)], {env:process.env,stdio:'inherit',shell:false})`
    : `spawnSync(${JSON.stringify(pnpmCli)}, process.argv.slice(2), {env:process.env,stdio:'inherit',shell:false})`;
  writeFileSync(
    join(root, ".tools/pnpm-real"),
    `#!${process.execPath}\nimport { spawnSync } from 'node:child_process';\nconst result = ${launch};\nif (result.error) throw result.error;\nprocess.exit(result.status ?? 1);\n`,
    { mode: 0o755 },
  );
  symlinkSync(join(root, ".tools/pnpm-real"), join(root, ".tools/pnpm"));
  const receiptPath = join(root, ".git", "receipt.json");
  const runGate = (
    gate: string,
    args: string[] = [],
    extraEnv: Record<string, string | undefined> = {},
    timeout = GATE_CHILD_TIMEOUT,
  ) => {
    const denoBin = process.env.SUPERMAN_DENO_BIN;
    if (!denoBin) throw new Error("SUPERMAN_DENO_BIN is required");
    if (denoBin === process.execPath) throw new Error("Node is not a Deno launch fallback");
    const result = runOwned(
      denoBin,
      ["run", ...DENO_FLAGS, entrypoint, "--gate", gate, "--receipt", receiptPath, ...args],
      {
        cwd: root,
        env: {
          ...isolated,
          PATH: `${join(root, ".tools")}${delimiter}${isolated.PATH}`,
          HEAD_REF: branch,
          NODE_TEST_CONTEXT: undefined,
          SUPERMAN_DENO_BIN: denoBin,
          ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
          ...(process.env.DENO_DIR ? { DENO_DIR: process.env.DENO_DIR } : {}),
          ...extraEnv,
        },
        encoding: "utf8",
        shell: false,
        timeout,
      },
    );
    assert.ifError(result.error);
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      receipt: existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, "utf8")) : undefined,
    };
  };
  return {
    root,
    write,
    git,
    baseSha,
    receiptPath,
    runGate,
    commit() {
      git("add", "--all");
      git("commit", "--quiet", "--allow-empty", "-m", "candidate");
      return git("rev-parse", "HEAD").trim();
    },
    run(args: string[] = [], extraEnv: Record<string, string | undefined> = {}) {
      return runGate("G9", args, extraEnv, REPLAY_CHILD_TIMEOUT);
    },
  };
}

/**
 * The environment the forge gives a run that carries no pull request: the
 * event's name, the ref the run names, and the event payload the forge writes
 * for every run, whose ref is the run's and which names no pull request. A
 * branch is named bare, as `github.ref_name` names it; any other ref in full.
 * It also writes the payload beside the fixture's `.git/`, because the
 * evaluator reads the payload from `GITHUB_EVENT_PATH`, not from the air.
 */
export function forgeRunEnv(root: string, event: string, headRef: string): Record<string, string> {
  const payload = join(root, ".git", "event.json");
  const ref = headRef.startsWith("refs/") ? headRef : `refs/heads/${headRef}`;
  writeFileSync(payload, `${JSON.stringify({ ref, inputs: {} })}\n`);
  return { HEAD_REF: headRef, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: payload };
}

export function interceptPnpm(root: string, afterRun: string) {
  const executable = join(root, ".tools/pnpm");
  const actual = existsSync(executable)
    ? realpathSync(executable)
    : execFileSync("which", ["pnpm"], { env: isolated, encoding: "utf8" }).trim();
  rmSync(executable, { force: true });
  mkdirSync(dirname(executable), { recursive: true });
  writeFileSync(
    executable,
    `#!${process.execPath}\nimport { spawnSync } from 'node:child_process';\nimport { readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';\nconst args = process.argv.slice(2);\nconst result = spawnSync(${JSON.stringify(actual.endsWith(".mjs") ? process.execPath : actual)}, ${actual.endsWith(".mjs") ? `[${JSON.stringify(actual)}, ...args]` : "args"}, { env: process.env, encoding: 'utf8', shell: false });\nif (result.error) throw result.error;\nconst reportPath = args[args.indexOf('--outputFile') + 1];\n${afterRun}\nprocess.stdout.write(result.stdout ?? ''); process.stderr.write(result.stderr ?? ''); process.exit(result.status ?? 1);\n`,
    { mode: 0o755 },
  );
}

/** A candidate change whose base is missing a product symbol the test calls. */
export function missingSymbol(repo: { write: (file: string, content: string) => void }): void {
  repo.write("src/value.ts", "export const value = 0; export function newValue() { return 1; }\n");
  repo.write(
    "test/value.test.ts",
    'import { expect, test } from "vitest"; import { newValue } from "../src/value.ts"; test("new export", () => expect(newValue()).toBe(1));\n',
  );
}

/**
 * Verify the child timeouts and pass/fail outcomes recorded during a
 * missing-symbol G9 replay (decision 61).
 */
export function assertReplayTimeouts(
  observed: readonly { command: string; args: string[]; timeout: number }[],
  evidence: Record<string, unknown>,
  expectedVitestMs: number,
): void {
  const pnpmVersionTimeouts = observed.filter((call) => call.args.includes("--version")).map((call) => call.timeout);
  const vitestTimeouts = observed.filter((call) => call.args.includes("vitest")).map((call) => call.timeout);
  const tsrsTimeouts = observed.filter((call) => call.args.includes("tsrs")).map((call) => call.timeout);
  assert.deepEqual(pnpmVersionTimeouts, [10_000]);
  assert.deepEqual(vitestTimeouts, [expectedVitestMs, expectedVitestMs]);
  assert.deepEqual(tsrsTimeouts, [20_000, 20_000]);
  const baseOutcome = evidence.baseOutcome as { status?: string } | undefined;
  const candidateOutcome = evidence.candidateOutcome as { status?: string } | undefined;
  assert.equal(baseOutcome?.status, "fail");
  assert.equal(candidateOutcome?.status, "pass");
}
