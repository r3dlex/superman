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
import { dirname, join, resolve } from "node:path";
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
const modules = resolve(here, "../../node_modules");
const isolated = fixtureEnvironment();
export const GATE_CHILD_TIMEOUT = 45_000;

const pins = {
  archgate: "0.63.0",
  tsrs: "7.1.0-rc.4",
  typescript: "7.1.1-rc",
  biome: "2.6.11",
  trivy: "0.77.0",
  pnpm: "12.29.0",
  node: "26",
  vitest: "5.1.2",
  knip: "6.56.0",
  jscpd: "5.4.3",
  stryker: "10.1.1",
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

function runIsolatedGitIn(root: string, ...args: string[]): string {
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
      packageManager: "pnpm@12.29.0",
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
  const preferredDeveloperStorePnpm =
    process.env.SUPERMAN_TEST_PNPM ??
    join(homedir(), ".local/share/pnpm/.tools/pnpm/12.29.0/node_modules/pnpm/bin/pnpm.mjs");
  const pnpmCli = existsSync(preferredDeveloperStorePnpm)
    ? preferredDeveloperStorePnpm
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
  return {
    root,
    write,
    git,
    baseSha,
    commit() {
      git("add", "--all");
      git("commit", "--quiet", "--allow-empty", "-m", "candidate");
      return git("rev-parse", "HEAD").trim();
    },
  };
}
