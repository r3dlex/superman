// Process test for the reviewed generated `.superman/hooks/pre-commit` asset
// under `.superman/deno-bootstrap/coverage.ts`.
import assert from "node:assert/strict";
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hookTemplate } from "../../../src/templates/runtime.ts";
import { fixtureEnvironment, runOwned } from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, DENO_PERMISSIONS } from "../exec.ts";

const repository = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const collectorPath = realpathSync(join(repository, ".superman/deno-bootstrap/coverage.ts"));
const rawFixturePath = realpathSync(join(repository, ".superman/ci/raw-fixture.ts"));
const isolated = fixtureEnvironment();
const denoFlags = [...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS];

function explicitDeno(): string {
  const binary = process.env.SUPERMAN_DENO_BIN;
  if (!binary || binary === process.execPath) throw new Error("SUPERMAN_DENO_BIN must name the pinned Deno binary");
  return binary;
}

function writeFileAt(root: string, file: string, content: string, mode?: number): void {
  const full = join(root, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, mode !== undefined ? { mode } : undefined);
}

function seedHookFixture(t: TestContext, hookContent: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "superman-hook-cov-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileAt(root, "lib/measured.ts", "export const ok = 1;\nconsole.log(ok);\n");
  writeFileAt(
    root,
    "lib/tests/measured.test.ts",
    [
      'import assert from "node:assert/strict";',
      'import { dirname, join } from "node:path";',
      'import { test } from "node:test";',
      'import { fileURLToPath } from "node:url";',
      `import { runOwned } from ${JSON.stringify(`file://${rawFixturePath}`)};`,
      'test("runs measured fixture", () => {',
      '  const deno = process.env.SUPERMAN_DENO_BIN ?? "";',
      "  const libDir = dirname(dirname(fileURLToPath(import.meta.url)));",
      `  const res = runOwned(deno, ["run", ...${JSON.stringify(denoFlags)}, join(libDir, "measured.ts")], {`,
      '    cwd: libDir, env: { ...process.env }, encoding: "utf8", shell: false, timeout: 60_000,',
      "  });",
      "  assert.equal(res.status, 0, res.stderr);",
      "});",
      "",
    ].join("\n"),
  );
  mkdirSync(join(root, ".superman/ci"), { recursive: true });
  copyFileSync(join(repository, ".superman/ci/bootstrap.json"), join(root, ".superman/ci/bootstrap.json"));
  copyFileSync(join(repository, "package.json"), join(root, "package.json"));
  symlinkSync(join(repository, "node_modules"), join(root, "node_modules"), "dir");
  writeFileAt(root, ".gitignore", ".superman-ci/\nnode_modules\n");
  const policy = JSON.parse(readFileSync(join(repository, ".superman/ci/coverage.json"), "utf8")) as Record<
    string,
    unknown
  >;
  policy.deno = {
    root: "lib",
    patterns: ["lib/**/*.ts"],
    members: ["lib/measured.ts"],
    collector: relative(root, collectorPath),
    receipt: ".superman-ci/coverage-deno-*/coverage-receipt.json",
  };
  writeFileAt(root, ".superman/ci/coverage.json", JSON.stringify(policy));
  writeFileAt(root, ".superman/hooks/pre-commit", hookContent, 0o755);
  return root;
}

function initFixtureGit(root: string): void {
  const git = (...args: string[]) => {
    const res = runOwned("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      env: isolated,
      encoding: "utf8",
      shell: false,
      timeout: 60_000,
    });
    assert.equal(res.status, 0, res.stderr);
  };
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Hook Coverage Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("add", "--all");
  git("commit", "--quiet", "-m", "initial");
}

function runCoverageWithHook(t: TestContext, hookContent: string) {
  const root = seedHookFixture(t, hookContent);
  initFixtureGit(root);
  const deno = explicitDeno();
  const res = runOwned(deno, ["run", ...denoFlags, collectorPath], {
    cwd: root,
    env: {
      ...isolated,
      SUPERMAN_DENO_BIN: deno,
      NODE_TEST_CONTEXT: undefined,
      ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
    },
    encoding: "utf8",
    shell: false,
    timeout: 120_000,
  });
  assert.ifError(res.error);
  const reportDir = existsSync(join(root, ".superman-ci"))
    ? readdirSync(join(root, ".superman-ci")).find((name) => name.startsWith("coverage-deno-"))
    : undefined;
  const receiptPath = reportDir ? join(root, ".superman-ci", reportDir, "coverage-receipt.json") : undefined;
  const receipt =
    receiptPath && existsSync(receiptPath)
      ? (JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown>)
      : undefined;
  return { status: res.status, output: `${res.stdout}${res.stderr}`, receipt };
}

test("reviewed generated pre-commit hook asset passes while tampered hook asset fails closed", async (t) => {
  assert.equal(
    readFileSync(join(repository, ".superman/hooks/pre-commit"), "utf8"),
    hookTemplate(),
    "tracked .superman/hooks/pre-commit must match hookTemplate()",
  );

  await t.test("exact reviewed .superman/hooks/pre-commit passes without modifying coverage.json", (t) => {
    const res = runCoverageWithHook(t, hookTemplate());
    assert.equal(res.status, 0, res.output);
    assert.equal(res.receipt?.verdict, "pass");
  });

  await t.test("tampered .superman/hooks/pre-commit fails closed as unmodeled runtime code", (t) => {
    const res = runCoverageWithHook(t, `${hookTemplate()}// unreviewed\n`);
    assert.equal(res.status, 1, res.output);
    assert.match(res.output, /Coverage scope does not model repository runtime code: \.superman\/hooks\/pre-commit/u);
    assert.equal(res.receipt, undefined);
  });
});
