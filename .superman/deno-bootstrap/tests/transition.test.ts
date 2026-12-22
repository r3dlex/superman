import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { explicitDeno, fixture, fixtureEnvironment, runOwned } from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, denoPermissions } from "../exec.ts";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const denoRoot = join(repository, ".superman/deno-bootstrap");
const isolated = fixtureEnvironment();

const OPERATIONAL_PROFILE = { read: [] as string[], write: [] as string[], env: true, run: [] as string[] };
const REVIEWED_FLAGS = [...DENO_LAUNCH_FLAGS, ...denoPermissions(OPERATIONAL_PROFILE)];

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

type RunProfile = { driver?: string; tools?: string; policy?: string };

function profileFindings(expected: RunProfile | undefined, observed: RunProfile | undefined): string[] {
  const findings: string[] = [];
  if (!expected || !observed) return ["a receipt binds no run profile"];
  const expectedKeys = Object.keys(expected).sort();
  const observedKeys = Object.keys(observed).sort();
  if (JSON.stringify(expectedKeys) !== JSON.stringify(observedKeys))
    findings.push(`the profile shapes differ: ${observedKeys.join(", ")} against ${expectedKeys.join(", ")}`);
  if (observed.driver !== expected.driver)
    findings.push(`the driver identity differs: ${observed.driver} against ${expected.driver}`);
  if (observed.tools !== expected.tools)
    findings.push(`the reviewed tool identity differs: ${observed.tools} against ${expected.tools}`);
  if (observed.policy !== expected.policy)
    findings.push(`the reviewed policy identity differs: ${observed.policy} against ${expected.policy}`);
  return findings;
}

function expectedDenoProfile(root: string, stage: string): RunProfile {
  const bootstrap = JSON.parse(readFileSync(join(root, ".superman/ci/bootstrap.json"), "utf8")) as {
    tools?: unknown;
    quality?: unknown;
    stages?: Record<string, { gates?: unknown; feedback?: unknown }>;
  };
  const declaration = bootstrap.stages?.[stage] ?? null;
  const driver = ["direct-gates.ts", "raw-gates.ts", "quality.ts", "replay.ts"]
    .map((file) => `${file}:${sha256(readFileSync(join(denoRoot, file)))}`)
    .join("\n");
  return {
    driver: sha256(driver),
    tools: sha256(JSON.stringify(bootstrap.tools ?? null)),
    policy: sha256(
      JSON.stringify({
        quality: bootstrap.quality ?? null,
        gates: declaration?.gates ?? null,
        feedback: declaration?.feedback ?? null,
      }),
    ),
  };
}

// ---------------------------------------------------------------------------
// Fixtures.
// ---------------------------------------------------------------------------

function repositoryFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "superman-transition-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const git = (...args: string[]) => {
    const result = runOwned("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      env: isolated,
      encoding: "utf8",
      shell: false,
      timeout: 60_000,
    });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Transition Fixture");
  git("config", "user.email", "fixture@example.invalid");
  write(".gitignore", "node_modules\n");
  write("package.json", `${JSON.stringify({ name: "transition-fixture", type: "module" })}\n`);
  write(
    ".superman/ci/bootstrap.json",
    `${JSON.stringify({
      version: 1,
      tools: { node: "26" },
      stages: {
        "pre-pr": { feedback: "partial", scope: "staged", gates: ["G4"] },
        ci: { feedback: "partial", scope: "staged", gates: ["G4"] },
      },
    })}\n`,
  );
  git("add", "--all");
  git("commit", "--quiet", "-m", "approved base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("switch", "--quiet", "-c", "ticket/demo-01");
  write("README.md", "proposed documentation\n");
  git("add", "--all");
  git("commit", "--quiet", "-m", "candidate");
  const head = git("rev-parse", "HEAD");
  git("switch", "--quiet", "main");
  write("base.md", "independently advanced base\n");
  git("add", "--all");
  git("commit", "--quiet", "-m", "advanced base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("merge", "--quiet", "--no-ff", "-m", "test integration", "ticket/demo-01");
  const merge = git("rev-parse", "HEAD");
  return { root, git, write, base, head, merge };
}

function childEnvironment(repo: ReturnType<typeof repositoryFixture>, githubSha: string) {
  const eventPath = join(repo.root, ".git", "event.json");
  writeFileSync(
    eventPath,
    `${JSON.stringify({
      pull_request: {
        head: { sha: repo.head, ref: "ticket/demo-01" },
        base: { sha: repo.base },
        merge_commit_sha: repo.merge,
      },
    })}\n`,
  );
  const environment: Record<string, string | undefined> = {
    ...isolated,
    HEAD_REF: "ticket/demo-01",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_SHA: githubSha,
  };
  delete environment.NODE_TEST_CONTEXT;
  delete environment.DENO_COVERAGE_DIR;
  return environment;
}

function runRoute(
  repo: ReturnType<typeof repositoryFixture>,
  route: { command: string; args: string[]; receipt: string },
  environment: Record<string, string | undefined>,
) {
  const receiptPath = join(repo.root, ".git", route.receipt);
  const result = runOwned(route.command, [...route.args, "--receipt", receiptPath], {
    cwd: repo.root,
    env: environment,
    encoding: "utf8",
    shell: false,
    timeout: 600_000,
  });
  assert.ifError(result.error);
  return {
    status: result.status,
    receipt: existsSync(receiptPath) ? (JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown>) : {},
  };
}

function runDenoRoute(repo: ReturnType<typeof repositoryFixture>, githubSha: string) {
  const environment = childEnvironment(repo, githubSha);
  const candidate = runRoute(
    repo,
    {
      command: explicitDeno(),
      args: ["run", ...REVIEWED_FLAGS, join(denoRoot, "raw-gates.ts"), "--gate", "G4"],
      receipt: "receipt-deno.json",
    },
    environment,
  );
  return { environment, candidate };
}

// ---------------------------------------------------------------------------
// Tests.
// ---------------------------------------------------------------------------

test("the Deno policy scan accepts this repository's tree under the reviewed spec policy without errors", () => {
  const head = runOwned("git", ["rev-parse", "HEAD"], {
    cwd: repository,
    env: isolated,
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  const sha = head.stdout.trim();
  // Compare HEAD against itself so this repository-wide policy scan stays
  // branch-independent: on future ticket/* or chore/* PRs, scanning origin/main..HEAD
  // under HEAD_REF=spec/superman-v0 would falsely flag legitimate src/ and test/
  // changes while still validating the full effective policy closure, collisions,
  // aliases and knowledge roots on HEAD.
  const env = {
    ...isolated,
    HEAD_REF: "spec/superman-v0",
    HEAD_SHA: sha,
    BASE_SHA: sha,
  };
  const deno = runOwned(
    explicitDeno(),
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
      ".superman/deno-bootstrap/pr-policy.ts",
    ],
    { cwd: repository, env, encoding: "utf8", shell: false, timeout: 600_000 },
  );
  const findings = (deno.stdout ?? "")
    .split("\n")
    .filter((line) => line.startsWith("::error"))
    .sort();
  assert.equal(deno.status, 0, `${deno.stdout}${deno.stderr}`);
  assert.deepEqual(findings, []);
});

test("the Deno G1 gate refuses an Archgate binary that reports another version than the pinned one", (t) => {
  const repo = fixture(t, "spec/transition");
  const wrongArchgate = join(repo.root, ".tools/archgate-wrong-version");
  writeFileSync(
    wrongArchgate,
    `#!${process.execPath}\nif (process.argv.slice(2).join(" ") !== "--version") throw new Error("Unexpected Archgate execution");\nconsole.log("0.0.0");\n`,
    { mode: 0o755 },
  );
  repo.commit();
  const rejected = repo.runGate("G1", [], { ARCHGATE_BIN: wrongArchgate });
  assert.equal(rejected.status, 1, rejected.output);
  assert.equal(rejected.receipt.policyPreflight.status, "pass");
  assert.equal(rejected.receipt.results[0].gate, "G1");
  assert.equal(rejected.receipt.results[0].status, "fail");
  assert.equal(rejected.receipt.results[0].reason, "archgate executable version mismatch: 0.0.0");
  assert.equal(rejected.receipt.tools.archgate, undefined);
  assert.equal(rejected.receipt.inputIntegrity.status, "pass");
});

test("the expected forge evidence names the tested merge, never the head alone", (t) => {
  const repo = repositoryFixture(t);
  assert.deepEqual(repo.git("rev-list", "--parents", "-n", "1", repo.merge).split(" "), [
    repo.merge,
    repo.base,
    repo.head,
  ]);
  const tested = runDenoRoute(repo, repo.merge);
  assert.equal(tested.candidate.receipt.baseSha, repo.base);
  assert.equal(tested.candidate.receipt.headSha, repo.head);
  assert.equal(tested.candidate.receipt.evaluatedSha, repo.merge);
  assert.equal(tested.candidate.receipt.testedMergeSha, repo.merge);
  assert.equal(tested.candidate.receipt.eventMergeSha, repo.merge);
  assert.equal(tested.candidate.receipt.error, undefined);
  const expectedProfile = expectedDenoProfile(repo.root, "pre-pr");
  const candidateProfile = tested.candidate.receipt.profile as RunProfile | undefined;
  assert.deepEqual(profileFindings(expectedProfile, candidateProfile), []);

  repo.git("switch", "--quiet", "--detach", repo.head);
  const headOnly = runDenoRoute(repo, repo.head);
  assert.match(String(headOnly.candidate.receipt.error), /tested merge is not the recorded base\/head integration/u);
  assert.equal(headOnly.candidate.receipt.testedMergeSha, undefined);
});

test("the profile check detects drifted shape, tools, policy, and driver identities", (t) => {
  const repo = repositoryFixture(t);
  const tested = runDenoRoute(repo, repo.merge);
  const expectedProfile = expectedDenoProfile(repo.root, "pre-pr");
  const candidateProfile = tested.candidate.receipt.profile as RunProfile | undefined;
  assert.deepEqual(profileFindings(expectedProfile, candidateProfile), []);
  const policy = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8")) as {
    tools: unknown;
    stages: unknown;
    quality: unknown;
  };
  const preCorrection = {
    tools: sha256(JSON.stringify(policy.tools ?? null)),
    policy: sha256(JSON.stringify({ stages: policy.stages ?? null, quality: policy.quality ?? null })),
  };
  const findings = profileFindings(expectedProfile, preCorrection);
  assert.equal(findings.length, 3);
  assert.match(findings[0], /profile shapes differ/u);
  assert.match(findings[1], /driver identity differs/u);
  assert.match(findings[2], /reviewed policy identity differs/u);
  const driftedTools = { ...candidateProfile, tools: sha256("drifted") };
  assert.deepEqual(profileFindings(expectedProfile, driftedTools), [
    `the reviewed tool identity differs: ${driftedTools.tools} against ${expectedProfile.tools}`,
  ]);
  const driftedDriver = { ...candidateProfile, driver: sha256("drifted-driver") };
  assert.deepEqual(profileFindings(expectedProfile, driftedDriver), [
    `the driver identity differs: ${driftedDriver.driver} against ${expectedProfile.driver}`,
  ]);
});

test("the child environment carries no test-runner context", (t) => {
  const repo = repositoryFixture(t);
  const environment = childEnvironment(repo, repo.merge);
  assert.equal(environment.NODE_TEST_CONTEXT, undefined);
  assert.ok(process.env.NODE_TEST_CONTEXT, "the test runner marks its children");
  const root = mkdtempSync(join(tmpdir(), "superman-transition-context-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    join(root, "case.test.ts"),
    'import { test } from "node:test";\ntest("the case runs", () => {\n  console.log("CASE-RAN");\n});\n',
  );
  const inherited = runOwned(process.execPath, ["--test", "case.test.ts"], {
    cwd: root,
    env: { ...isolated },
    encoding: "utf8",
    shell: false,
    timeout: 600_000,
  });
  const cleaned = runOwned(process.execPath, ["--test", "case.test.ts"], {
    cwd: root,
    env: { ...isolated, NODE_TEST_CONTEXT: undefined },
    encoding: "utf8",
    shell: false,
    timeout: 600_000,
  });
  assert.ok(!inherited.stdout.includes("CASE-RAN"), "a child that inherits the marker reports as a test child");
  assert.ok(cleaned.stdout.includes("CASE-RAN"), "a child without the marker runs its case");
});

test("critical-campaign.host.test.ts parameterizes Deno identity from tool-assets.json and every declared span resolves uniquely", () => {
  const hostSource = readFileSync(join(repository, ".scratch/superman-v0/critical-campaign.host.test.ts"), "utf8");
  const assets = JSON.parse(readFileSync(join(repository, ".superman/ci/tool-assets.json"), "utf8")) as {
    deno: {
      version: string;
      "darwin-arm64": { binarySha256: string };
      "linux-x64": { binarySha256: string };
      "linux-arm64": { binarySha256: string };
    };
  };
  assert.equal(
    hostSource.includes(assets.deno["darwin-arm64"].binarySha256),
    false,
    "critical-campaign.host.test.ts must read Deno binarySha256 from tool-assets.json rather than hardcoding darwin-arm64",
  );
  assert.match(hostSource, /tool-assets\.json/u);
  assert.match(hostSource, /\$\{process\.platform\}-\$\{process\.arch\}/u);

  const campaign = JSON.parse(readFileSync(join(repository, ".superman/ci/critical-campaign.json"), "utf8")) as {
    root: string;
    groups: Array<{
      id: string;
      spans: Array<{ module: string; anchor: string; occurrence?: number }>;
    }>;
  };
  assert.equal(campaign.groups.length, 8);
  for (const group of campaign.groups) {
    for (const span of group.spans) {
      const text = readFileSync(join(repository, campaign.root, span.module), "utf8");
      const starts: number[] = [];
      for (let at = text.indexOf(span.anchor); at >= 0; at = text.indexOf(span.anchor, at + 1)) starts.push(at);
      assert.ok(starts.length > 0, `${group.id} ${span.module}: anchor missing`);
      if (span.occurrence === undefined) {
        assert.equal(starts.length, 1, `${group.id} ${span.module}: anchor repeats ${starts.length} times`);
      } else {
        assert.ok(starts[span.occurrence] !== undefined, `${group.id} ${span.module}: occurrence out of range`);
      }
    }
  }
});
