// Process suite for `.superman/deno-bootstrap/{exec,evidence,provision-tools,archgate-arm64-build}.ts`.
//
// Exercises the remaining boundary paths of the four foundation/tool modules
// directly under the pinned Deno runtime with `DENO_COVERAGE_DIR` and `DENO_DIR`
// forwarded.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fixtureEnvironment, runOwned } from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, DENO_PERMISSIONS } from "../exec.ts";

const repository = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const denoRoot = realpathSync(join(repository, ".superman/deno-bootstrap"));
const isolated = fixtureEnvironment();

function explicitDeno(): string {
  const binary = process.env.SUPERMAN_DENO_BIN;
  if (!binary) throw new Error("explicit Deno path is required");
  if (binary === process.execPath) throw new Error("Node is not a Deno launch fallback");
  return binary;
}

function runDriver(t: { after: (fn: () => void) => void }, source: string, cwd?: string): Record<string, unknown> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "superman-deno-exec-tools-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const driver = join(dir, "driver.ts");
  writeFileSync(driver, source);
  const res = runOwned(explicitDeno(), ["run", ...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS, driver], {
    cwd: cwd ?? dir,
    env: {
      ...isolated,
      HOME: dir,
      TMPDIR: dir,
      ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
      ...(process.env.DENO_DIR ? { DENO_DIR: process.env.DENO_DIR } : {}),
    },
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
  const last = res.stdout.trim().split("\n").at(-1) ?? "";
  return JSON.parse(last) as Record<string, unknown>;
}

test("Deno exec seam validates shell/encoding guards, stdio modes, ENOENT, ENOBUFS, and signal termination", (t) => {
  const execUrl = pathToFileURL(join(denoRoot, "exec.ts")).href;
  const result = runDriver(
    t,
    `import { denoPermissions, execFileSync, spawn } from ${JSON.stringify(execUrl)};
const deno = ${JSON.stringify(explicitDeno())};
const catchMsg = async (fn: () => unknown) => {
  try { await fn(); return "ok"; } catch (e) { return e instanceof Error ? (e as { code?: string }).code ? ((e as { code?: string }).code + ":" + e.message) : e.message : String(e); }
};
const perms = denoPermissions({ read: [""], write: ["/tmp"], env: false });
const encRefused = await catchMsg(() => execFileSync(deno, ["--version"], { encoding: "ascii" as "utf8" }));
const ignored = await spawn(deno, ["eval", "console.log(1)"], { stdio: "ignore" });
const inherited = execFileSync(deno, ["eval", "console.log('hi')"], { stdio: "inherit" });
const syncIgnored = execFileSync(deno, ["eval", "console.log('hi')"], { stdio: "ignore" });
const enoentSync = await catchMsg(() => execFileSync("definitely-missing-sync-binary-xyz", []));
const enobufsSync = await catchMsg(() => execFileSync(deno, ["eval", "console.log('x'.repeat(2048))"], { maxBuffer: 64 }));
const sigSync = await catchMsg(() => execFileSync(deno, ["eval", "Deno.kill(Deno.pid, 'SIGTERM')"]));
console.log(JSON.stringify({
  perms,
  encRefused,
  ignoredOut: ignored.stdout,
  ignoredStatus: ignored.status,
  inherited: inherited.trim(),
  syncIgnored,
  enoentSync,
  enobufsSync,
  sigSync,
}));
`,
  );
  assert.deepEqual(result.perms, ["--allow-read", "--allow-write=/tmp"]);
  assert.match(String(result.encRefused), /unsupported encoding/u);
  assert.equal(result.ignoredOut, "");
  assert.equal(result.ignoredStatus, 0);
  assert.equal(result.inherited, "hi");
  assert.equal(result.syncIgnored, "");
  assert.match(String(result.enoentSync), /ENOENT/u);
  assert.match(String(result.enobufsSync), /ENOBUFS/u);
  assert.match(String(result.sigSync), /ETIMEDOUT/u);
});

test("Deno provision-tools and archgate-arm64-build refuse platform mismatch, missing asset, invalid identity, nonzero step, and missing output fragment", (t) => {
  const provUrl = pathToFileURL(join(denoRoot, "provision-tools.ts")).href;
  const buildUrl = pathToFileURL(join(denoRoot, "archgate-arm64-build.ts")).href;
  const result = runDriver(
    t,
    `import { provisionTools } from ${JSON.stringify(provUrl)};
import { archgateArm64BuildPlan, runArchgateArm64Build } from ${JSON.stringify(buildUrl)};
const catchMsg = async (fn: () => Promise<unknown>) => {
  try { await fn(); return "ok"; } catch (e) { return e instanceof Error ? e.message : String(e); }
};
const provDir = Deno.cwd() + "/prov";
const buildDir = Deno.cwd() + "/build";
const wrongPlatform = await catchMsg(() => provisionTools({
  expected: "linux-x64",
  platform: "darwin-arm64",
  tools: ["trivy"],
  policy: {},
  acquire: async () => new Uint8Array(),
  directory: provDir,
  env: {},
}));
const missingTrivy = await catchMsg(() => provisionTools({
  expected: "linux-arm64",
  platform: "linux-arm64",
  tools: ["trivy"],
  policy: { trivy: {} },
  acquire: async () => new Uint8Array(),
  directory: provDir,
  env: {},
}));
const badIdentity = await catchMsg(() => provisionTools({
  expected: "darwin-arm64",
  platform: "darwin-arm64",
  tools: ["trivy"],
  policy: { trivy: { "darwin-arm64": { url: "https://example.invalid/trivy.tar.gz", sha256: "short" } } },
  acquire: async () => new Uint8Array(),
  directory: provDir,
  env: {},
}));
const plan = archgateArm64BuildPlan(buildDir);
const failedStep = await catchMsg(() => runArchgateArm64Build({
  plan: [{ command: "uname", args: ["-m"], stdout: "aarch64" }],
  runner: async (command, args) => ({ command, args, status: 1, stdout: "", stderr: "boom" }),
  directory: buildDir,
}));
const failedStepStdout = await catchMsg(() => runArchgateArm64Build({
  plan: [{ command: "uname", args: ["-m"] }],
  runner: async (command, args) => ({ command, args, status: 2, stdout: "stdout boom", stderr: "" }),
  directory: buildDir,
}));
const missingContains = await catchMsg(() => runArchgateArm64Build({
  plan: [{ command: "sha256sum", args: ["-c", "x"], contains: "expected.zip" }],
  runner: async (command, args) => ({ command, args, status: 0, stdout: "other.zip: OK", stderr: "" }),
  directory: buildDir,
}));
console.log(JSON.stringify({ wrongPlatform, missingTrivy, badIdentity, planLen: plan.length, failedStep, failedStepStdout, missingContains }));
`,
  );
  assert.match(String(result.wrongPlatform), /Wrong runner platform: darwin-arm64/u);
  assert.match(String(result.missingTrivy), /reviewed, published trivy linux-arm64 asset\/checksum is missing/u);
  assert.match(String(result.badIdentity), /Invalid tool asset identity/u);
  assert.ok(Number(result.planLen) > 10);
  assert.match(String(result.failedStep), /uname failed \(1\): boom/u);
  assert.match(String(result.failedStepStdout), /uname failed \(2\): stdout boom/u);
  assert.match(String(result.missingContains), /sha256sum output does not contain expected\.zip/u);
});

test("Deno evidence detects missing files, symlinks, executable bit drift, whole-tree scope, and unreadable policy", (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "superman-deno-evidence-")));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const res = runOwned("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      env: isolated,
      encoding: "utf8",
      shell: false,
      timeout: 30_000,
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  mkdirSync(join(repo, ".superman/ci"), { recursive: true });
  writeFileSync(
    join(repo, ".superman/ci/bootstrap.json"),
    JSON.stringify({ test: { files: [], support: [] }, policyInputs: [] }),
  );
  writeFileSync(join(repo, "file.txt"), "hello\n");
  writeFileSync(join(repo, "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
  symlinkSync("file.txt", join(repo, "link.txt"));
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Evidence Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("add", "--all");
  git("commit", "--quiet", "-m", "initial");
  const sha = git("rev-parse", "HEAD");

  const evidenceUrl = pathToFileURL(join(denoRoot, "evidence.ts")).href;
  const cleanResult = runDriver(
    t,
    `import { changedEvidenceInputs, committedTreeMatches } from ${JSON.stringify(evidenceUrl)};
const root = ${JSON.stringify(repo)};
const sha = ${JSON.stringify(sha)};
const cleanTree = committedTreeMatches(root, sha);
const wholeClean = changedEvidenceInputs(root, sha, ["G1"], true);
console.log(JSON.stringify({ cleanTree, wholeClean }));
`,
    repo,
  );
  assert.equal(cleanResult.cleanTree, true);
  assert.deepEqual(cleanResult.wholeClean, { scope: "whole-tree", files: [] });

  // Mutate executable mode, replace symlink with regular file, remove file.txt, corrupt bootstrap.json
  chmodSync(join(repo, "run.sh"), 0o644);
  rmSync(join(repo, "link.txt"));
  writeFileSync(join(repo, "link.txt"), "not a symlink");
  rmSync(join(repo, "file.txt"));
  const dirtyResult = runDriver(
    t,
    `import { changedEvidenceInputs, committedTreeMatches } from ${JSON.stringify(evidenceUrl)};
const root = ${JSON.stringify(repo)};
const sha = ${JSON.stringify(sha)};
const dirtyTree = committedTreeMatches(root, sha);
const wholeDirty = changedEvidenceInputs(root, sha, ["G1"], true);
console.log(JSON.stringify({ dirtyTree, wholeDirty }));
`,
    repo,
  );
  assert.equal(dirtyResult.dirtyTree, false);
  assert.deepEqual(dirtyResult.wholeDirty, { scope: "whole-tree", files: ["file.txt", "link.txt", "run.sh"] });

  // Unreadable policy throws descriptive error
  writeFileSync(join(repo, ".superman/ci/bootstrap.json"), "{broken");
  const brokenPolicy = runDriver(
    t,
    `import { changedEvidenceInputs } from ${JSON.stringify(evidenceUrl)};
try {
  changedEvidenceInputs(${JSON.stringify(repo)}, ${JSON.stringify(sha)}, ["G1"]);
  console.log(JSON.stringify({ error: "none" }));
} catch (e) {
  console.log(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
}
`,
    repo,
  );
  assert.match(String(brokenPolicy.error), /The declared policy is unreadable/u);
});
