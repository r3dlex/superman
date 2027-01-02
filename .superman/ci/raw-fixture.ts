import assert from "node:assert/strict";
import { execFileSync, type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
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

export function explicitDeno(): string {
  const binary = process.env.SUPERMAN_DENO_BIN;
  if (!binary) throw new Error("explicit Deno path is required");
  if (binary === process.execPath) throw new Error("Node is not a Deno launch fallback");
  return binary;
}

export function readRegularJson<T>(filePath: string): T {
  assert.equal(existsSync(filePath), true, `expected file to exist: ${filePath}`);
  const stat = lstatSync(filePath);
  assert.equal(stat.isSymbolicLink(), false, `expected non-symlink: ${filePath}`);
  assert.equal(stat.isFile(), true, `expected regular file: ${filePath}`);
  return JSON.parse(readFileSync(filePath, "utf8")) as T;
}

function linkSnapshotTools(root: string, path: string, binaries: Record<string, string>): void {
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
  linkSnapshotTools(root, path, binaries);
  return path;
}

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
export const GATE_CHILD_TIMEOUT = 45_000;
export const REPLAY_CHILD_TIMEOUT = 120_000;

const pins = {
  archgate: "0.63.1",
  tsrs: "7.1.0",
  typescript: "7.1.2",
  biome: "2.6.12",
  trivy: "0.77.0",
  pnpm: "12.30.1",
  node: "26",
  vitest: "5.1.2",
  knip: "6.58.0",
  jscpd: "5.4.4",
  stryker: "10.2.0",
};

type ApprovedBaseTemplate = { root: string; baseSha: string };
const approvedBaseTemplates = new Map<string, ApprovedBaseTemplate>();
const templateRoots: string[] = [];
process.on("exit", () => {
  for (const root of templateRoots) rmSync(root, { recursive: true, force: true });
});

function writeIn(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

export function runIsolatedGitIn(root: string, ...args: string[]): string {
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
      timeout: 30_000,
    },
  );
}

function buildApprovedBaseTemplate(kind: string): ApprovedBaseTemplate {
  const root = mkdtempSync(join(tmpdir(), "superman-raw-template-"));
  templateRoots.push(root);
  const write = (path: string, content: string) => writeIn(root, path, content);
  const git = (...args: string[]) => runIsolatedGitIn(root, ...args);
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Raw Gate Fixture");
  git("config", "user.email", "fixture@example.invalid");
  write(".gitignore", "node_modules\n.tools/\n");
  write(".npmrc", "ignore-scripts=true\nignore-pnpmfile=true\nverify-deps-before-run=false\n");
  write("pnpm-lock.yaml", readFileSync(resolve(here, "../../pnpm-lock.yaml"), "utf8"));
  write(".scratch/demo/spec.md", "# Approved spec\n");
  write(".scratch/demo/issues/01-feature.md", `# Ticket\n\n**Kind:** ${kind}\n`);
  write(
    "package.json",
    JSON.stringify({
      type: "module",
      packageManager: "pnpm@12.30.1",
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
  write(".superman/deno-bootstrap/quality-baseline.json", "{}\n");
  git("add", "--all");
  git("commit", "--quiet", "-m", "approved base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const built: ApprovedBaseTemplate = { root, baseSha: git("rev-parse", "HEAD").trim() };
  approvedBaseTemplates.set(kind, built);
  return built;
}

export function resolveDeveloperStorePnpm(version = pins.pnpm): string | undefined {
  if (process.env.SUPERMAN_TEST_PNPM && existsSync(process.env.SUPERMAN_TEST_PNPM)) {
    return process.env.SUPERMAN_TEST_PNPM;
  }
  const exePkg = `exe.${process.platform}-${process.arch}`;
  const exeLinksDir = join(homedir(), ".local/share/pnpm/package-manager-store/v11/links/@pnpm", exePkg, version);
  if (existsSync(exeLinksDir)) {
    for (const entry of readdirSync(exeLinksDir).sort()) {
      const candidate = join(exeLinksDir, entry, "node_modules/@pnpm", exePkg, "pnpm");
      const st = lstatSync(candidate, { throwIfNoEntry: false });
      if (st?.isFile() && (st.mode & 0o111) !== 0) return candidate;
    }
  }
  const legacyMjs = join(homedir(), ".local/share/pnpm/.tools/pnpm", version, "node_modules/pnpm/bin/pnpm.mjs");
  const legacyStat = lstatSync(legacyMjs, { throwIfNoEntry: false });
  return legacyStat?.isFile() ? legacyMjs : undefined;
}

export function fixture(t: TestContext, branch = "ticket/demo-01", kind = "behavior", modulesDir = modules) {
  const template = approvedBaseTemplates.get(kind) ?? buildApprovedBaseTemplate(kind);
  const root = mkdtempSync(join(tmpdir(), "superman-raw-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(template.root, root, { recursive: true, verbatimSymlinks: true });
  const write = (path: string, content: string) => writeIn(root, path, content);
  const git = (...args: string[]) => runIsolatedGitIn(root, ...args);
  const baseSha = template.baseSha;
  git("switch", "--quiet", "-c", branch);
  symlinkSync(modulesDir, join(root, "node_modules"), "dir");
  const pnpmCli =
    resolveDeveloperStorePnpm() ??
    execFileSync("which", ["pnpm"], { env: isolated, encoding: "utf8", shell: false }).trim();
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

export function missingSymbol(repo: { write: (file: string, content: string) => void }): void {
  repo.write("src/value.ts", "export const value = 0; export function newValue() { return 1; }\n");
  repo.write(
    "test/value.test.ts",
    'import { expect, test } from "vitest"; import { newValue } from "../src/value.ts"; test("new export", () => expect(newValue()).toBe(1));\n',
  );
}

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
