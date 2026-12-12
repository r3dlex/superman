// Ticket 38 AC3, AC4 & Ticket 07 carried requirement:
// §5.5/§8 execution identities, complete quality accounting, and §5.10 actual
// runtime identity validation in `merge-ready`.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { run as cliRun } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import { isCommitSha, isSha256Hex, isValidIso } from "../src/mergeReady/types.ts";

const directories: string[] = [];
afterAll(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const validConfig = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const REPO = "r3dlex/superman";
const PR = 42;
const BRANCH = "ticket/superman-v0-38";
const AGENT = "r3dlex-superman-bot[bot]";
const APPROVER = "br4vesirrobin";
const H = "a".repeat(40);
const B = "b".repeat(40);
const M = "c".repeat(40);
const RUN = 4242;
const WORKFLOW = ".github/workflows/superman.yml";
const NOW = 1_764_846_000_000;
const DENO_MAC_SHA = "1".repeat(64);
const DENO_X64_SHA = "2".repeat(64);
const ARCH_MAC_SHA = "3".repeat(64);
const ARCH_X64_SHA = "4".repeat(64);
const TRIVY_X64_SHA = "5".repeat(64);
const DIGEST_CONFIG = "a".repeat(64);
const DIGEST_CAPS = "b".repeat(64);
const DIGEST_ENV = "c".repeat(64);
const DIGEST_DECL = "d".repeat(64);
const PROFILE_HASH_MAC = "e".repeat(64);
const PROFILE_HASH_X64 = "f".repeat(64);
const PROFILE_HASH_SLOW = "7".repeat(64);
const IMAGE_DIGEST = `sha256:${"8".repeat(64)}`;
const DENORT_SHA = "9".repeat(64);
const COMPILED_ART_SHA = "6".repeat(64);
const RECIPE_SHA = "0".repeat(64);

type Json = Record<string, unknown>;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function encodeBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function baseBootstrap(): Json {
  return {
    version: 1,
    policyInputs: [],
    tools: {
      node: "26",
      pnpm: "12.16.1",
      archgate: "0.61.0",
      tsrs: "0.20.1-ts7.1.0-beta",
      typescript: "7.1.0-beta",
      biome: "2.6.4",
      vitest: "5.0.5",
      knip: "6.43.0",
      jscpd: "5.4.2",
      stryker: "10.1.1",
      trivy: "0.76.1",
    },
    stages: {
      "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G2", "G3", "G4", "G5", "G9", "G10"] },
      "pre-pr": {
        feedback: "full",
        scope: "full",
        gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
      },
      ci: {
        feedback: "full",
        scope: "full",
        gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
      },
      nightly: {
        feedback: "full",
        scope: "full",
        gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
      },
    },
    declarations: [],
    ruleDeclarations: [],
    delegations: {
      G11: {
        ci: {
          "macos-arm64": { delegatedTo: "linux-x64", reason: "G11 runs on linux-x64" },
        },
      },
    },
  };
}

function baseToolAssets(): Json {
  return {
    deno: {
      version: "2.9.8",
      status: "accepted",
      approval: "gate1-2026-11-28",
      entrypoint: "src/main.ts",
      "darwin-arm64": {
        url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-aarch64-apple-darwin.zip",
        sha256: DENO_MAC_SHA,
        binarySha256: DENO_MAC_SHA,
      },
      "linux-x64": {
        url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
        sha256: DENO_X64_SHA,
        binarySha256: DENO_X64_SHA,
      },
      digests: [
        { name: "runtime-config", path: ".superman/deno-bootstrap/runtime-config.json", sha256: DIGEST_CONFIG },
        {
          name: "runtime-capabilities",
          path: ".superman/deno-bootstrap/runtime-capabilities.json",
          sha256: DIGEST_CAPS,
        },
        { name: "runtime-env", path: ".superman/deno-bootstrap/runtime-env.json", sha256: DIGEST_ENV },
        { name: "runtime-declaration", path: ".superman/deno-bootstrap/runtime-declaration.json", sha256: DIGEST_DECL },
      ],
    },
    archgate: {
      version: "0.61.0",
      status: "accepted",
      approval: "gate1-2026-11-28",
      "darwin-arm64": {
        url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-darwin-arm64.tar.gz",
        sha256: ARCH_MAC_SHA,
      },
      "linux-x64": {
        url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-linux-x64.tar.gz",
        sha256: ARCH_X64_SHA,
      },
    },
    trivy: {
      version: "0.76.1",
      status: "accepted",
      approval: "gate1-2026-11-28",
      "linux-x64": {
        url: "https://github.com/aquasecurity/trivy/releases/download/v0.76.1/trivy_0.76.1_Linux-64bit.tar.gz",
        sha256: TRIVY_X64_SHA,
      },
    },
  };
}

function baseProfiles(): Json {
  return {
    version: 1,
    profiles: [
      {
        id: "mac-arm64-primary",
        jobs: ["gates (macos-15)"],
        platform: "macos-arm64",
        os: "macos",
        arch: "arm64",
        runnerGroup: "r3dlex-pr",
        runnerGroupId: 10,
        runsOn: ["self-hosted", "macOS", "ARM64", "r3dlex-org"],
        trustProfile: "pr-read-only",
        available: true,
        environmentKind: "existing-native",
        nativeInventory: { recordedAt: "2026-12-01", host: "mac-studio-arm64", runnerVersion: "2.338.2" },
        access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
        approvedRunners: [{ id: 101, name: "r3dlex-mac-1" }],
        profileHash: PROFILE_HASH_MAC,
      },
      {
        id: "linux-x64-primary",
        jobs: ["gates (ubuntu-24.04)"],
        platform: "linux-x64",
        os: "linux",
        arch: "x64",
        runnerGroup: "r3dlex-pr",
        runnerGroupId: 10,
        runsOn: ["self-hosted", "Linux", "X64", "r3dlex-org"],
        trustProfile: "pr-read-only",
        available: true,
        environmentKind: "existing-native",
        nativeInventory: { recordedAt: "2026-12-01", host: "linux-x64-host-1", runnerVersion: "2.338.2" },
        access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
        approvedRunners: [{ id: 102, name: "r3dlex-x64-1" }],
        profileHash: PROFILE_HASH_X64,
      },
    ],
  };
}

function makeReceipt(leg: "mac" | "x64"): Json {
  const isMac = leg === "mac";
  return {
    schema: "superman.receipt/1",
    kind: "gate.ci",
    stage: "ci",
    feedback: "full",
    satisfiesFullBar: true,
    branch: BRANCH,
    baseSha: B,
    headSha: H,
    testedMergeSha: M,
    evaluatedSha: M,
    inputIntegrity: { status: "pass", scope: "whole-tree" },
    scope: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
    results: [
      { gate: "G1", status: "pass" },
      { gate: "G2", status: "pass", evaluatedUnits: 20 },
      { gate: "G3", status: "pass" },
      { gate: "G4", status: "pass" },
      { gate: "G5", status: "pass" },
      { gate: "G6", status: "pass" },
      { gate: "G7", status: "pass" },
      { gate: "G8", status: "pass" },
      { gate: "G9", status: "pass" },
      { gate: "G10", status: "pass" },
      isMac
        ? { gate: "G11", status: "n/a", delegatedTo: "linux-x64", reason: "G11 runs on linux-x64" }
        : { gate: "G11", status: "pass" },
    ],
    verdict: "pass",
    behaviorReplay: {
      baseSha: B,
      candidateSha: M,
      tests: ["test/app.test.ts"],
      testInputsHash: "a".repeat(64),
      baseOutcome: { status: "feature-red" },
      candidateOutcome: { status: "pass" },
    },
    tools: {
      node: "26.0.0",
      pnpm: "12.16.1",
      archgate: "0.61.0",
      tsrs: "0.20.1-ts7.1.0-beta",
      typescript: "7.1.0-beta",
      biome: "2.6.4",
      vitest: "5.0.5",
      knip: "6.43.0",
      jscpd: "5.4.2",
      stryker: "10.1.1",
      ...(isMac ? {} : { trivy: "0.76.1" }),
    },
    executionIdentity: {
      profileId: isMac ? "mac-arm64-primary" : "linux-x64-primary",
      profileHash: isMac ? PROFILE_HASH_MAC : PROFILE_HASH_X64,
      workflow: WORKFLOW,
      job: isMac ? "gates (macos-15)" : "gates (ubuntu-24.04)",
      runId: RUN,
      attempt: 1,
      leg: isMac ? "macos-arm64" : "linux-x64",
      platform: isMac ? "macos-arm64" : "linux-x64",
      os: isMac ? "macos" : "linux",
      arch: isMac ? "arm64" : "x64",
      runsOn: isMac ? ["self-hosted", "macOS", "ARM64", "r3dlex-org"] : ["self-hosted", "Linux", "X64", "r3dlex-org"],
      runnerGroup: "r3dlex-pr",
      runnerGroupId: 10,
      runnerId: isMac ? 101 : 102,
      runnerName: isMac ? "r3dlex-mac-1" : "r3dlex-x64-1",
      trustProfile: "pr-read-only",
      environmentKind: "existing-native",
      nativeInventory: {
        recordedAt: "2026-12-01",
        host: isMac ? "mac-studio-arm64" : "linux-x64-host-1",
        runnerVersion: "2.338.2",
      },
      access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
    },
    runtimeIdentity: {
      host: "deno",
      denoVersion: "2.9.8",
      channel: "stable",
      v8: "14.2.231.9",
      typescript: "5.9.2",
      executableSha256: isMac ? DENO_MAC_SHA : DENO_X64_SHA,
      form: "source",
      standalone: false,
      mainModule: "file:///repo/src/main.ts",
      execPath: "/opt/deno/bin/deno",
      launchFlags: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
      nodeHost: { version: "v26.0.0", nodeDenoGlobal: "undefined" },
      digests: {
        "runtime-config": DIGEST_CONFIG,
        "runtime-capabilities": DIGEST_CAPS,
        "runtime-env": DIGEST_ENV,
        "runtime-declaration": DIGEST_DECL,
      },
    },
  };
}

type IdentityScenario = {
  configText?: string;
  branch?: string;
  ticketKind?: "behavior" | "refactor" | "knowledge";
  pullFiles?: Json[];
  bootstrap?: Json | null;
  toolAssets?: Json | null;
  profiles?: Json | null;
  coveragePolicy?: Json | null;
  rawPolicyFiles?: Record<string, string>;
  jobs?: Json[];
  artifacts?: Json[];
  receipts?: Record<string, Json>;
  checkApps?: Record<number, string>;
};

function defaultJobs(): Json[] {
  return [
    {
      id: 9000,
      name: "gates (macos-15)",
      conclusion: "success",
      run_attempt: 1,
      started_at: "2026-12-04T10:01:00Z",
      completed_at: "2026-12-04T10:25:00Z",
      labels: ["self-hosted", "macOS", "ARM64", "r3dlex-org"],
      runner_id: 101,
      runner_name: "r3dlex-mac-1",
      runner_group_id: 10,
      runner_group_name: "r3dlex-pr",
    },
    {
      id: 9001,
      name: "gates (ubuntu-24.04)",
      conclusion: "success",
      run_attempt: 1,
      started_at: "2026-12-04T10:01:00Z",
      completed_at: "2026-12-04T10:25:00Z",
      labels: ["self-hosted", "Linux", "X64", "r3dlex-org"],
      runner_id: 102,
      runner_name: "r3dlex-x64-1",
      runner_group_id: 10,
      runner_group_name: "r3dlex-pr",
    },
  ];
}

function defaultArtifacts(): Json[] {
  return [
    { id: 5, name: "gates-darwin-arm64", expired: false, created_at: "2026-12-04T10:20:00Z" },
    { id: 6, name: "gates-linux-x64", expired: false, created_at: "2026-12-04T10:21:00Z" },
  ];
}

async function runScenario(scenario: IdentityScenario = {}) {
  const root = mkdtempSync(join(tmpdir(), "superman-mr-id-"));
  directories.push(root);
  writeFileSync(join(root, "superman.config.json"), scenario.configText ?? validConfig);
  const bootstrap = scenario.bootstrap === undefined ? baseBootstrap() : scenario.bootstrap;
  const toolAssets = scenario.toolAssets === undefined ? baseToolAssets() : scenario.toolAssets;
  const profiles = scenario.profiles === undefined ? baseProfiles() : scenario.profiles;
  const policyContents: Record<string, string> = {};
  if (bootstrap !== null) policyContents[".superman/ci/bootstrap.json"] = JSON.stringify(bootstrap);
  if (toolAssets !== null) policyContents[".superman/ci/tool-assets.json"] = JSON.stringify(toolAssets);
  if (profiles !== null) policyContents[".superman/ci/execution-profiles.json"] = JSON.stringify(profiles);
  if (scenario.coveragePolicy) {
    policyContents[".superman/ci/coverage.json"] = JSON.stringify(scenario.coveragePolicy);
  }
  for (const [relPath, text] of Object.entries(scenario.rawPolicyFiles ?? {})) {
    policyContents[relPath] = text;
  }

  const branch = scenario.branch ?? BRANCH;
  const ticketKind = scenario.ticketKind ?? "behavior";
  const jobs = scenario.jobs ?? defaultJobs();
  const artifacts = scenario.artifacts ?? defaultArtifacts();
  const receipts = scenario.receipts ?? {
    "gates-darwin-arm64": makeReceipt("mac"),
    "gates-linux-x64": makeReceipt("x64"),
  };
  const baseFiles: Record<string, string> = {
    ".scratch/superman-v0/spec.md": "# Spec\n",
    ".scratch/superman-v0/issues/38-ticket.md": `# 38\n\n**Status:** ready-for-agent\n\n**Kind:** ${ticketKind}\n`,
    "src/app.ts": "export const x = 1;\n",
    "wiki/guide.md": "# Guide\n",
  };
  const headFiles: Record<string, string> = {
    ...baseFiles,
    "src/app.ts": "export const x = 2;\n",
    "wiki/guide.md": "# Updated\n",
  };
  const forgeBaseContents: Record<string, string> = { ...baseFiles, ...policyContents };
  const makeTree = (files: Record<string, string>, treeSha: string) => ({
    sha: treeSha,
    truncated: false,
    tree: Object.entries(files).map(([path, text]) => ({
      path,
      mode: "100644",
      type: "blob",
      sha: sha(text).slice(0, 40),
    })),
  });

  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });

  const answer = (program: string, args: string[]): { stdout: string; stderr?: string; code: number } => {
    if (program === "git" && args.join(" ") === "rev-parse --git-path superman/receipts") {
      return { stdout: ".git/superman/receipts\n", code: 0 };
    }
    if (program !== "gh") throw new Error(`unexpected ${program} ${args.join(" ")}`);
    if (args[0] === "run" && args[1] === "download") {
      const directory = args[args.indexOf("--dir") + 1] as string;
      const requested: string[] = [];
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--name" && args[i + 1]) requested.push(args[i + 1]);
      }
      for (const name of requested) {
        const body = receipts[name];
        if (!body) continue;
        mkdirSync(join(directory, name), { recursive: true });
        writeFileSync(join(directory, name, "receipt.json"), JSON.stringify(body));
      }
      return { stdout: "", code: 0 };
    }
    const target = args.find((a) => a.startsWith("repos/")) ?? "";
    const url = new URL(target, "https://api.github.com/");
    const rest = url.pathname.slice(`repos/${REPO}/`.length + 1);
    const wrap = (body: unknown) => ({ stdout: JSON.stringify(args.includes("--slurp") ? [body] : body), code: 0 });
    if (rest === `pulls/${PR}`) {
      return wrap({
        number: PR,
        state: "open",
        draft: false,
        mergeable: true,
        mergeable_state: "clean",
        changed_files: (scenario.pullFiles ?? [{ filename: "src/app.ts", status: "modified" }]).length,
        user: { login: AGENT, type: "Bot" },
        head: { ref: branch, sha: H, repo: { full_name: REPO } },
        base: { ref: "main", sha: B, repo: { full_name: REPO } },
      });
    }
    if (rest === `pulls/${PR}/reviews`) {
      return wrap([
        { id: 7, user: { login: APPROVER }, state: "APPROVED", commit_id: H, submitted_at: "2026-12-04T11:00:00Z" },
      ]);
    }
    if (rest === `pulls/${PR}/files`)
      return wrap(scenario.pullFiles ?? [{ filename: "src/app.ts", status: "modified" }]);
    if (rest === "branches/main") return wrap({ name: "main", commit: { sha: B } });
    if (rest === "rules/branches/main") {
      return wrap([{ type: "required_status_checks", parameters: { strict_required_status_checks_policy: true } }]);
    }
    if (rest === "actions/runs") {
      return wrap({
        total_count: 1,
        workflow_runs: [
          {
            id: RUN,
            path: WORKFLOW,
            event: "pull_request",
            status: "completed",
            conclusion: "success",
            run_attempt: 1,
            run_number: 7,
            head_sha: H,
            head_branch: branch,
          },
        ],
      });
    }
    if (rest === `actions/runs/${RUN}/jobs`) return wrap({ jobs });
    if (rest === `actions/runs/${RUN}/artifacts`) return wrap({ artifacts });
    if (rest.startsWith("check-runs/")) {
      const id = Number(rest.split("/")[1]);
      return wrap({ id, conclusion: "success", app: { slug: scenario.checkApps?.[id] ?? "github-actions" } });
    }
    if (rest.startsWith("git/commits/")) {
      return wrap({ sha: rest.slice("git/commits/".length), parents: [{ sha: B }, { sha: H }] });
    }
    if (rest === `git/trees/${B}`) return wrap(makeTree(baseFiles, B));
    if (rest === `git/trees/${H}`) return wrap(makeTree(headFiles, H));
    if (rest.startsWith("contents/")) {
      const path = rest
        .slice("contents/".length)
        .split("/")
        .map((s) => decodeURIComponent(s))
        .join("/");
      const ref = url.searchParams.get("ref");
      const content = (ref === B ? forgeBaseContents : headFiles)[path];
      if (content === undefined) return { stdout: "", stderr: "gh: Not Found (HTTP 404)\n", code: 1 };
      return wrap({ type: "file", encoding: "base64", content: encodeBase64(content) });
    }
    return { stdout: "", stderr: "gh: Not Found (HTTP 404)\n", code: 1 };
  };

  class FakeCommand {
    private readonly res: { stdout: string; stderr?: string; code: number };
    constructor(program: string, options: { args: string[] }) {
      this.res = answer(program, options.args);
    }
    spawn() {
      return {
        pid: 1,
        stdout: stream(this.res.stdout),
        stderr: stream(this.res.stderr ?? ""),
        status: Promise.resolve({ code: this.res.code, signal: null }),
        kill() {},
      };
    }
  }
  const host: ExecHost = { Command: FakeCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" };
  return cliRun(["merge-ready", String(PR)], { cwd: root, host, env: { PATH: "/bin" }, now: () => NOW });
}

describe("merge-ready §5.5/§8 execution identities and complete quality accounting", () => {
  test("passes with verified self-hosted profiles, forge runner evidence, and complete accounting (no VM/App/publisher prerequisite)", async () => {
    const res = await runScenario();
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
    const receipt = JSON.parse(readFileSync(res.receipt ?? "", "utf8")) as {
      results: { gate: string; status: string }[];
    };
    expect(receipt.results.find((r: { gate: string }) => r.gate === "§5.5/§8 execution identities")?.status).toBe(
      "pass",
    );
    expect(receipt.results.find((r: { gate: string }) => r.gate === "§5.10 runtime identities")?.status).toBe("pass");
  });

  test("blocks missing, unknown, unapproved, or mismatched self-hosted profiles and missing policy files", async () => {
    const missingProfiles = await runScenario({ profiles: null });
    expect(missingProfiles.code).toBe(1);
    expect(missingProfiles.stderr).toContain("execution-profiles.json is missing");

    const missingIdentity = makeReceipt("x64");
    delete missingIdentity.executionIdentity;
    const noExecId = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": missingIdentity },
    });
    expect(noExecId.code).toBe(1);
    expect(noExecId.stderr).toContain("missing executionIdentity");

    const badProfile = makeReceipt("x64");
    (badProfile.executionIdentity as Json).profileId = "unreviewed-profile";
    const unknownProfile = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": badProfile },
    });
    expect(unknownProfile.code).toBe(1);
    expect(unknownProfile.stderr).toContain("unknown or unapproved profile");
    expect(unknownProfile.stderr).not.toContain("missing runtimeIdentity");
    expect(unknownProfile.stderr).not.toContain("has no pinned deno binary digest");
    expect(unknownProfile.stderr).not.toContain("job gates (ubuntu-24.04): G");

    const badHash = makeReceipt("x64");
    (badHash.executionIdentity as Json).profileHash = "0".repeat(64);
    const mismatchedHash = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": badHash },
    });
    expect(mismatchedHash.code).toBe(1);
    expect(mismatchedHash.stderr).toContain("profileHash disagrees");
  });

  test("rejects hosted substitutions, forged env-only identities, and labels-only proof without forge runner identity", async () => {
    const hostedJobs = defaultJobs();
    hostedJobs[1].labels = ["ubuntu-24.04"];
    const hostedSub = await runScenario({ jobs: hostedJobs });
    expect(hostedSub.code).toBe(1);
    expect(hostedSub.stderr).toContain("ran on hosted label ubuntu-24.04");

    const forgedEnv = makeReceipt("x64");
    (forgedEnv.executionIdentity as Json).source = "env-only";
    const envOnlyRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": forgedEnv },
    });
    expect(envOnlyRes.code).toBe(1);
    expect(envOnlyRes.stderr).toContain("forged environment-only");

    // Forge reports a different runner_id than the receipt claims (labels still match!)
    const rogueRunnerJobs = defaultJobs();
    rogueRunnerJobs[1].runner_id = 999;
    rogueRunnerJobs[1].runner_name = "rogue-box";
    const rogueRes = await runScenario({ jobs: rogueRunnerJobs });
    expect(rogueRes.code).toBe(1);
    expect(rogueRes.stderr).toContain("unapproved runner");
    expect(rogueRes.stderr).toContain("disagrees with forge job evidence");

    // Missing forge runner metadata: labels alone prove nothing
    const labelOnlyJobs = defaultJobs();
    delete labelOnlyJobs[1].runner_id;
    delete labelOnlyJobs[1].runner_name;
    const labelOnlyRes = await runScenario({ jobs: labelOnlyJobs });
    expect(labelOnlyRes.code).toBe(1);
    expect(labelOnlyRes.stderr).toContain("missing runner_id/runner_name");
  });

  test("validates existing-image immutable digests, access boundaries, GC05 candidate asset refusal, and historical/aggregator refusals", async () => {
    const imageProfiles = baseProfiles();
    const x64Profile = (imageProfiles.profiles as Json[])[1];
    x64Profile.environmentKind = "existing-image";
    delete x64Profile.nativeInventory;
    x64Profile.imageDigest = IMAGE_DIGEST;
    x64Profile.imageProvenance = "ghcr.io/r3dlex/ci-base@" + IMAGE_DIGEST;

    const okImageReceipt = makeReceipt("x64");
    const execId = okImageReceipt.executionIdentity as Json;
    execId.environmentKind = "existing-image";
    delete execId.nativeInventory;
    execId.imageDigest = IMAGE_DIGEST;
    execId.imageProvenance = "ghcr.io/r3dlex/ci-base@" + IMAGE_DIGEST;
    const okImage = await runScenario({
      profiles: imageProfiles,
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": okImageReceipt },
    });
    expect(okImage.stderr).toBe("");
    expect(okImage.code).toBe(0);

    const badTagReceipt = makeReceipt("x64");
    const badExec = badTagReceipt.executionIdentity as Json;
    badExec.environmentKind = "existing-image";
    delete badExec.nativeInventory;
    badExec.imageDigest = "ghcr.io/r3dlex/ci-base:latest";
    badExec.imageProvenance = "ghcr.io/r3dlex/ci-base:latest";
    const badImage = await runScenario({
      profiles: imageProfiles,
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": badTagReceipt },
    });
    expect(badImage.code).toBe(1);
    expect(badImage.stderr).toContain("execution identity:");

    const writeToken = makeReceipt("x64");
    ((writeToken.executionIdentity as Json).access as Json).tokenPermission = "write";
    const badAccess = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": writeToken },
    });
    expect(badAccess.code).toBe(1);
    expect(badAccess.stderr).toContain("execution identity:");

    const candidateAssets = baseToolAssets();
    (candidateAssets.archgate as Json).status = "candidate";
    const candidateRefused = await runScenario({ toolAssets: candidateAssets });
    expect(candidateRefused.code).toBe(1);
    expect(candidateRefused.stderr).toContain("candidate");

    const historicalReceipt = makeReceipt("x64");
    historicalReceipt.historical = true;
    const histRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": historicalReceipt },
    });
    expect(histRes.code).toBe(1);
    expect(histRes.stderr).toContain("historical");

    const aggReceipt = makeReceipt("x64");
    (aggReceipt.executionIdentity as Json).aggregator = true;
    const aggRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": aggReceipt },
    });
    expect(aggRes.code).toBe(1);
    expect(aggRes.stderr).toContain("aggregator");
  });

  test("enforces complete quality accounting: G1-G11 completeness, GC01 unarmed, GC02 G11 delegation, g6-slow resolution, coverage floor", async () => {
    const omittedGate = makeReceipt("x64");
    omittedGate.scope = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10"];
    omittedGate.results = (omittedGate.results as Json[]).filter((r) => r.gate !== "G11");
    const omittedRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": omittedGate },
    });
    expect(omittedRes.code).toBe(1);
    expect(omittedRes.stderr).toContain("G11");

    const undeclaredUnarmed = makeReceipt("x64");
    undeclaredUnarmed.results = (undeclaredUnarmed.results as Json[]).map((r) =>
      r.gate === "G7" ? { gate: "G7", status: "unarmed", reason: "skipped locally" } : r,
    );
    const unarmedRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": undeclaredUnarmed },
    });
    expect(unarmedRes.code).toBe(1);
    expect(unarmedRes.stderr).toContain("undeclared unarmed");

    const zeroTests = makeReceipt("x64");
    zeroTests.results = (zeroTests.results as Json[]).map((r) =>
      r.gate === "G2" ? { gate: "G2", status: "pass", evaluatedUnits: 0 } : r,
    );
    const zeroRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": zeroTests },
    });
    expect(zeroRes.code).toBe(1);
    expect(zeroRes.stderr).toContain("G2");

    // G6 deferred without g6-slow fails; with g6-slow passing it succeeds
    const deferredX64 = makeReceipt("x64");
    deferredX64.verdict = "deferred";
    deferredX64.results = (deferredX64.results as Json[]).map((r) =>
      r.gate === "G6" ? { gate: "G6", status: "deferred", reason: "slow lane" } : r,
    );
    const unresolvedSlow = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": deferredX64 },
    });
    expect(unresolvedSlow.code).toBe(1);
    expect(unresolvedSlow.stderr).toContain("g6-slow");

    const slowConfig = JSON.parse(validConfig) as Json;
    ((slowConfig.forge as Json).requiredChecks as Json[]).push({
      workflow: WORKFLOW,
      job: "g6-slow",
      app: "github-actions",
    });
    const slowProfiles = baseProfiles();
    (slowProfiles.profiles as Json[]).push({
      id: "linux-x64-slow",
      jobs: ["g6-slow"],
      platform: "linux-x64",
      os: "linux",
      arch: "x64",
      runnerGroup: "r3dlex-pr",
      runnerGroupId: 10,
      runsOn: ["self-hosted", "Linux", "X64", "r3dlex-org"],
      trustProfile: "pr-read-only",
      available: true,
      environmentKind: "existing-native",
      nativeInventory: { recordedAt: "2026-12-01", host: "linux-x64-host-1", runnerVersion: "2.338.2" },
      access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
      approvedRunners: [{ id: 102, name: "r3dlex-x64-1" }],
      profileHash: PROFILE_HASH_SLOW,
    });
    const slowReceipt = makeReceipt("x64");
    slowReceipt.scope = ["G6"];
    slowReceipt.results = [{ gate: "G6", status: "pass" }];
    (slowReceipt.executionIdentity as Json).profileId = "linux-x64-slow";
    (slowReceipt.executionIdentity as Json).profileHash = PROFILE_HASH_SLOW;
    (slowReceipt.executionIdentity as Json).job = "g6-slow";
    const resolvedSlow = await runScenario({
      configText: JSON.stringify(slowConfig),
      profiles: slowProfiles,
      jobs: [
        ...defaultJobs(),
        {
          id: 9002,
          name: "g6-slow",
          conclusion: "success",
          run_attempt: 1,
          started_at: "2026-12-04T10:01:00Z",
          completed_at: "2026-12-04T10:25:00Z",
          labels: ["self-hosted", "Linux", "X64", "r3dlex-org"],
          runner_id: 102,
          runner_name: "r3dlex-x64-1",
          runner_group_id: 10,
          runner_group_name: "r3dlex-pr",
        },
      ],
      artifacts: [
        ...defaultArtifacts(),
        { id: 7, name: "g6-slow-linux-x64", expired: false, created_at: "2026-12-04T10:22:00Z" },
      ],
      receipts: {
        "gates-darwin-arm64": makeReceipt("mac"),
        "gates-linux-x64": deferredX64,
        "g6-slow-linux-x64": slowReceipt,
      },
    });
    expect(resolvedSlow.stderr).toBe("");
    expect(resolvedSlow.code).toBe(0);

    // 4-metric coverage floor violation
    const lowCov = makeReceipt("x64");
    lowCov.coverage = {
      reusedFiles: 0,
      inventories: [
        {
          name: "product",
          expectedFiles: ["src/app.ts"],
          reportedFiles: ["src/app.ts"],
          totals: {
            lines: { total: 10, covered: 10, skipped: 0, pct: 100 },
            statements: { total: 10, covered: 10, skipped: 0, pct: 100 },
            branches: { total: 10, covered: 8, skipped: 0, pct: 80 },
            functions: { total: 10, covered: 10, skipped: 0, pct: 100 },
          },
        },
      ],
    };
    const lowCovRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": lowCov },
    });
    expect(lowCovRes.code).toBe(1);
    expect(lowCovRes.stderr).toContain("branches");
  });
});

describe("merge-ready §5.10 actual runtime identity validation", () => {
  test("blocks missing, non-deno, Node-compat-labeled, wrong-version, wrong-digest, and Deno-shim Node host evidence", async () => {
    const missingRt = makeReceipt("x64");
    delete missingRt.runtimeIdentity;
    const noRt = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": missingRt },
    });
    expect(noRt.code).toBe(1);
    expect(noRt.stderr).toContain("runtime identity:");

    const nodeCompat = makeReceipt("x64");
    (nodeCompat.runtimeIdentity as Json).host = "node";
    (nodeCompat.runtimeIdentity as Json).nodeCompat = true;
    const compatRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": nodeCompat },
    });
    expect(compatRes.code).toBe(1);
    expect(compatRes.stderr).toContain("runtime identity:");

    const wrongVer = makeReceipt("x64");
    (wrongVer.runtimeIdentity as Json).denoVersion = "2.8.0";
    const verRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": wrongVer },
    });
    expect(verRes.code).toBe(1);
    expect(verRes.stderr).toContain("2.9.8");

    const wrongBin = makeReceipt("x64");
    (wrongBin.runtimeIdentity as Json).executableSha256 = "0".repeat(64);
    const binRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": wrongBin },
    });
    expect(binRes.code).toBe(1);
    expect(binRes.stderr).toContain("executableSha256");

    const wrongDigest = makeReceipt("x64");
    ((wrongDigest.runtimeIdentity as Json).digests as Json)["runtime-capabilities"] = "0".repeat(64);
    const digRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": wrongDigest },
    });
    expect(digRes.code).toBe(1);
    expect(digRes.stderr).toContain("runtime-capabilities");

    const denoShimNode = makeReceipt("x64");
    ((denoShimNode.runtimeIdentity as Json).nodeHost as Json).nodeDenoGlobal = "object";
    const shimRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": denoShimNode },
    });
    expect(shimRes.code).toBe(1);
    expect(shimRes.stderr).toContain("shim");
  });

  test("rejects candidate assertions, blanket permission grants, grant boundary claims, and historical Node / SUP-005 fixture evidence", async () => {
    const candOnly = makeReceipt("x64");
    (candOnly.runtimeIdentity as Json).source = "candidate-assertion";
    const candRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": candOnly },
    });
    expect(candRes.code).toBe(1);
    expect(candRes.stderr).toContain("candidate");

    const allowAll = makeReceipt("x64");
    (allowAll.runtimeIdentity as Json).launchFlags = ["--allow-all", "--no-prompt"];
    const allowRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": allowAll },
    });
    expect(allowRes.code).toBe(1);
    expect(allowRes.stderr).toContain("--allow-all");

    const sandboxClaim = makeReceipt("x64");
    (sandboxClaim.runtimeIdentity as Json).claimsSandbox = true;
    const claimRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": sandboxClaim },
    });
    expect(claimRes.code).toBe(1);
    expect(claimRes.stderr).toContain("sandbox");

    const sup005 = makeReceipt("x64");
    (sup005.runtimeIdentity as Json).boundedFixture = "SUP-005";
    const supRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": sup005 },
    });
    expect(supRes.code).toBe(1);
    expect(supRes.stderr).toContain("SUP-005");
  });

  test("validates compiled runtime form only with accepted toolAssets.superman + denort provenance, compares executableSha256 against compiled binary, and makes v8/typescript optional on compiled binaries", async () => {
    const withCompiledAssets = (
      overrides: { superman?: Json; denort?: Json; supermanPlatform?: Json; denortPlatform?: Json } = {},
    ): Json => {
      const assets = baseToolAssets();
      assets.denort = {
        version: "2.9.8",
        status: "accepted",
        approval: "spec/superman-v0-release-assets",
        "linux-x64": {
          target: "x86_64-unknown-linux-gnu",
          url: "https://github.com/denoland/deno/releases/download/v2.9.8/denort-x86_64-unknown-linux-gnu.zip",
          sha256: DENORT_SHA,
          binarySha256: DENORT_SHA,
          ...(overrides.denortPlatform ?? {}),
        },
        ...(overrides.denort ?? {}),
      };
      assets.superman = {
        version: "0.1.0",
        status: "accepted",
        approval: "ticket-33",
        "linux-x64": {
          url: "https://github.com/r3dlex/superman/releases/download/v0.1.0/superman-linux-x64.tar.gz",
          sha256: COMPILED_ART_SHA,
          binarySha256: COMPILED_ART_SHA,
          buildRecipeSha256: RECIPE_SHA,
          ...(overrides.supermanPlatform ?? {}),
        },
        ...(overrides.superman ?? {}),
      };
      return assets;
    };

    const unapprovedCompiled = makeReceipt("x64");
    const uRt = unapprovedCompiled.runtimeIdentity as Json;
    uRt.form = "compiled";
    uRt.standalone = true;
    uRt.executableSha256 = COMPILED_ART_SHA;
    delete uRt.v8;
    delete uRt.typescript;
    uRt.mainModule = "/opt/superman/superman";
    uRt.execPath = "/opt/superman/superman";
    const unapprovedRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": unapprovedCompiled },
    });
    expect(unapprovedRes.code).toBe(1);
    expect(unapprovedRes.stderr).toContain("compiled runtime form is not admitted");
    // Unapproved compiled form must not also claim deno CLI digest mismatch or missing v8/typescript.
    expect(unapprovedRes.stderr).not.toContain("pinned linux-x64 deno binary");
    expect(unapprovedRes.stderr).not.toContain("V8 or bundled TypeScript");

    // Legacy toolAssets.deno[platform].compiled without toolAssets.superman + denort is rejected.
    const legacyCompiledAssets = baseToolAssets();
    ((legacyCompiledAssets.deno as Json)["linux-x64"] as Json).compiled = {
      status: "accepted",
      approval: "ticket-33",
      denortSha256: DENORT_SHA,
      artifactSha256: COMPILED_ART_SHA,
      buildRecipeSha256: RECIPE_SHA,
    };

    const compiledAssets = withCompiledAssets();
    const validCompiled = makeReceipt("x64");
    const vRt = validCompiled.runtimeIdentity as Json;
    vRt.form = "compiled";
    vRt.standalone = true;
    // Authentic compiled binary digest differs from deno CLI digest (DENO_X64_SHA) and omits v8/typescript.
    vRt.executableSha256 = COMPILED_ART_SHA;
    delete vRt.v8;
    delete vRt.typescript;
    vRt.mainModule = "/opt/superman/superman";
    vRt.execPath = "/opt/superman/superman";
    vRt.compiledProvenance = {
      compilerVersion: "2.9.8",
      denortSha256: DENORT_SHA,
      artifactSha256: COMPILED_ART_SHA,
      measuredSourceSha: M,
      buildRecipeSha256: RECIPE_SHA,
      nativeConformance: "pass",
    };

    const legacyRes = await runScenario({
      toolAssets: legacyCompiledAssets,
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": validCompiled },
    });
    expect(legacyRes.code).toBe(1);
    expect(legacyRes.stderr).toContain("compiled runtime form is not admitted");

    const approvedRes = await runScenario({
      toolAssets: compiledAssets,
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": validCompiled },
    });
    expect(approvedRes.stderr).toBe("");
    expect(approvedRes.code).toBe(0);

    // Compiled receipt claiming deno CLI digest (instead of compiled superman binary digest) MUST FAIL!
    const denoCliDigestOnCompiled = structuredClone(validCompiled);
    (denoCliDigestOnCompiled.runtimeIdentity as Json).executableSha256 = DENO_X64_SHA;
    const denoDigestRes = await runScenario({
      toolAssets: compiledAssets,
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": denoCliDigestOnCompiled },
    });
    expect(denoDigestRes.code).toBe(1);
    expect(denoDigestRes.stderr).toContain("executableSha256 does not match pinned linux-x64 compiled superman binary");

    // Source receipt claiming compiled superman binary digest MUST FAIL!
    const compiledDigestOnSource = makeReceipt("x64");
    (compiledDigestOnSource.runtimeIdentity as Json).executableSha256 = COMPILED_ART_SHA;
    const srcDigestRes = await runScenario({
      toolAssets: compiledAssets,
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": compiledDigestOnSource },
    });
    expect(srcDigestRes.code).toBe(1);
    expect(srcDigestRes.stderr).toContain("executableSha256 does not match pinned linux-x64 deno binary");

    const badDenort = structuredClone(validCompiled);
    ((badDenort.runtimeIdentity as Json).compiledProvenance as Json).denortSha256 = "1".repeat(64);
    const badDenortRes = await runScenario({
      toolAssets: compiledAssets,
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": badDenort },
    });
    expect(badDenortRes.code).toBe(1);
    expect(badDenortRes.stderr).toContain("denortSha256");

    // Cover remaining compiled provenance failures and invalid compiled policy in tool-assets
    for (const [label, patch, expected] of [
      ["missing executableSha256", { executableSha256: undefined }, "compiled superman binary"],
      ["missing standalone", { standalone: false }, "standalone=true"],
      ["missing compiledProvenance", { compiledProvenance: undefined }, "missing compiledProvenance"],
      [
        "wrong compilerVersion",
        { compiledProvenance: { ...(vRt.compiledProvenance as Json), compilerVersion: "2.9.0" } },
        "compilerVersion",
      ],
      [
        "wrong artifactSha256",
        { compiledProvenance: { ...(vRt.compiledProvenance as Json), artifactSha256: "1".repeat(64) } },
        "artifactSha256",
      ],
      [
        "wrong buildRecipeSha256",
        { compiledProvenance: { ...(vRt.compiledProvenance as Json), buildRecipeSha256: "1".repeat(64) } },
        "buildRecipeSha256",
      ],
      [
        "wrong measuredSourceSha",
        { compiledProvenance: { ...(vRt.compiledProvenance as Json), measuredSourceSha: H } },
        "measuredSourceSha",
      ],
      [
        "failed nativeConformance",
        { compiledProvenance: { ...(vRt.compiledProvenance as Json), nativeConformance: "fail" } },
        "nativeConformance",
      ],
    ] as [string, Json, string][]) {
      const mutated = structuredClone(validCompiled);
      Object.assign(mutated.runtimeIdentity as Json, patch);
      if (patch.compiledProvenance === undefined && "compiledProvenance" in patch) {
        delete (mutated.runtimeIdentity as Json).compiledProvenance;
      }
      if (patch.executableSha256 === undefined && "executableSha256" in patch) {
        delete (mutated.runtimeIdentity as Json).executableSha256;
      }
      const res = await runScenario({
        toolAssets: compiledAssets,
        receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": mutated },
      });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
    }

    // Platform-level approval/status inheritance on superman and denort (when root omits status/approval) passes!
    const platformScopedAssets = withCompiledAssets({
      superman: { status: undefined, approval: undefined },
      supermanPlatform: { status: "accepted", approval: "ticket-33-x64" },
      denort: { status: undefined, approval: undefined },
      denortPlatform: { status: "accepted", approval: "release-assets-x64" },
    });
    delete (platformScopedAssets.superman as Json).status;
    delete (platformScopedAssets.superman as Json).approval;
    delete (platformScopedAssets.denort as Json).status;
    delete (platformScopedAssets.denort as Json).approval;
    const platScopedRes = await runScenario({
      toolAssets: platformScopedAssets,
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": validCompiled },
    });
    expect(platScopedRes.stderr).toBe("");
    expect(platScopedRes.code).toBe(0);

    // Invalid/unaccepted superman or denort policies in tool-assets fail closed.
    for (const [label, badAssets] of [
      ["superman root candidate", withCompiledAssets({ superman: { status: "candidate" } })],
      [
        "superman root candidate overrides platform accepted",
        withCompiledAssets({ superman: { status: "candidate" }, supermanPlatform: { status: "accepted" } }),
      ],
      ["superman platform candidate", withCompiledAssets({ supermanPlatform: { status: "candidate" } })],
      ["superman missing binarySha256", withCompiledAssets({ supermanPlatform: { binarySha256: undefined } })],
      ["superman bad buildRecipeSha256", withCompiledAssets({ supermanPlatform: { buildRecipeSha256: "bad" } })],
      ["denort root candidate", withCompiledAssets({ denort: { status: "candidate" } })],
      ["denort platform candidate", withCompiledAssets({ denortPlatform: { status: "candidate" } })],
      ["denort wrong version", withCompiledAssets({ denort: { version: "2.9.7" } })],
      ["denort missing binarySha256", withCompiledAssets({ denortPlatform: { binarySha256: undefined } })],
      ["denort bad binarySha256", withCompiledAssets({ denortPlatform: { binarySha256: "bad" } })],
    ] as [string, Json][]) {
      for (const tool of ["superman", "denort"] as const) {
        const entry = (badAssets[tool] as Json)["linux-x64"] as Json;
        if (entry.binarySha256 === undefined) delete entry.binarySha256;
      }
      const res = await runScenario({
        toolAssets: badAssets,
        receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": validCompiled },
      });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain("compiled runtime form is not admitted");
    }
  });

  test("covers profile parsing, forge runner/env/tool mismatches, quality accounting, coverage, replay, and runtime edge cases", async () => {
    // 1. Missing/invalid bootstrap, toolAssets, executionProfiles schemas & profile fields
    expect((await runScenario({ bootstrap: null })).code).toBe(1);
    expect((await runScenario({ toolAssets: null })).code).toBe(1);
    expect((await runScenario({ profiles: { version: 2, profiles: [] } })).code).toBe(1);

    const badProfilesDoc = {
      version: 1,
      profiles: [
        { notAnId: true },
        { id: "p-missing-fields", jobs: [], runsOn: ["self-hosted"] },
        {
          id: "p-bad-platform",
          jobs: ["x"],
          runsOn: ["self-hosted"],
          runnerGroup: "g",
          runnerGroupId: 1,
          trustProfile: "t",
          profileHash: PROFILE_HASH_X64,
          platform: "win-x64",
        },
        {
          id: "p-bad-os",
          jobs: ["x"],
          runsOn: ["self-hosted"],
          runnerGroup: "g",
          runnerGroupId: 1,
          trustProfile: "t",
          profileHash: PROFILE_HASH_X64,
          platform: "linux-arm64",
          os: "macos",
          arch: "arm64",
        },
        {
          id: "p-bad-group-id",
          jobs: ["x"],
          runsOn: ["self-hosted"],
          runnerGroup: "g",
          runnerGroupId: 0,
          trustProfile: "t",
          profileHash: PROFILE_HASH_X64,
          platform: "linux-arm64",
          os: "linux",
          arch: "arm64",
        },
        {
          id: "p-nonint-group-id",
          jobs: ["x"],
          runsOn: ["self-hosted"],
          runnerGroup: "g",
          runnerGroupId: "1",
          trustProfile: "t",
          profileHash: PROFILE_HASH_X64,
          platform: "linux-arm64",
          os: "linux",
          arch: "arm64",
        },
        {
          id: "p-arm64-valid",
          jobs: ["arm64-leg"],
          runsOn: ["self-hosted", "Linux", "ARM64"],
          runnerGroup: "g",
          runnerGroupId: 1,
          trustProfile: "pr-read-only",
          profileHash: PROFILE_HASH_X64,
          platform: "linux-arm64",
          os: "linux",
          arch: "arm64",
          environmentKind: "existing-native",
          nativeInventory: { recordedAt: "2026-12-01", host: "arm-1", runnerVersion: "2.338.2" },
          access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
          approvedRunners: [{ id: 103, name: "arm-runner" }],
        },
        {
          id: "p-bad-hash-prefix",
          jobs: ["x"],
          runsOn: ["self-hosted"],
          runnerGroup: "g",
          runnerGroupId: 1,
          trustProfile: "t",
          profileHash: `x${PROFILE_HASH_X64}`,
          platform: "linux-x64",
          os: "linux",
          arch: "x64",
        },
        {
          id: "p-bad-hash-suffix",
          jobs: ["x"],
          runsOn: ["self-hosted"],
          runnerGroup: "g",
          runnerGroupId: 1,
          trustProfile: "t",
          profileHash: `${PROFILE_HASH_X64}x`,
          platform: "linux-x64",
          os: "linux",
          arch: "x64",
        },
        {
          id: "p-bad-image",
          jobs: ["x"],
          runsOn: ["self-hosted"],
          runnerGroup: "g",
          runnerGroupId: 1,
          trustProfile: "t",
          profileHash: PROFILE_HASH_X64,
          platform: "linux-x64",
          os: "linux",
          arch: "x64",
          environmentKind: "existing-image",
          imageDigest: "latest",
          access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
          approvedRunners: [],
        },
        {
          id: "p-bad-native",
          jobs: ["x"],
          runsOn: ["self-hosted"],
          runnerGroup: "g",
          runnerGroupId: 1,
          trustProfile: "t",
          profileHash: PROFILE_HASH_X64,
          platform: "linux-x64",
          os: "linux",
          arch: "x64",
          environmentKind: "existing-native",
          nativeInventory: { recordedAt: "bad-date", host: "", runnerVersion: "" },
          access: { tokenPermission: "write", persistedCredentials: true, privilegedSecrets: true },
          approvedRunners: [{ id: 0, name: "" }],
        },
        {
          id: "p-bad-envkind",
          jobs: ["x"],
          runsOn: ["self-hosted"],
          runnerGroup: "g",
          runnerGroupId: 1,
          trustProfile: "t",
          profileHash: PROFILE_HASH_X64,
          platform: "linux-x64",
          os: "linux",
          arch: "x64",
          environmentKind: "new-vm",
          access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
          approvedRunners: [{ id: 1, name: "r" }],
        },
      ],
    };
    const badProfRes = await runScenario({ profiles: badProfilesDoc });
    expect(badProfRes.code).toBe(1);
    expect(badProfRes.stderr).toContain("profile without id");
    expect(badProfRes.stderr).toContain("p-missing-fields");
    expect(badProfRes.stderr).toContain("p-bad-platform");
    expect(badProfRes.stderr).toContain("p-bad-os");
    expect(badProfRes.stderr).toContain("p-bad-group-id");
    expect(badProfRes.stderr).toContain("p-nonint-group-id");
    expect(badProfRes.stderr).toContain("p-bad-hash-prefix");
    expect(badProfRes.stderr).toContain("p-bad-hash-suffix");
    expect(badProfRes.stderr).toContain("p-bad-image");
    expect(badProfRes.stderr).toContain("p-bad-native");
    expect(badProfRes.stderr).toContain("p-bad-envkind");
    expect(badProfRes.stderr).not.toContain("p-arm64-valid");

    // 2. Forge runner evidence: missing labels, wrong label set size, missing runner_group, mismatched runner_group, receipt runner mismatch
    const noLabels = defaultJobs();
    delete noLabels[1].labels;
    expect((await runScenario({ jobs: noLabels })).stderr).toContain("missing runner labels");

    const extraLabel = defaultJobs();
    extraLabel[1].labels = ["self-hosted", "Linux", "X64"];
    expect((await runScenario({ jobs: extraLabel })).stderr).toContain("labels do not match");

    const noGroup = defaultJobs();
    delete noGroup[1].runner_group_id;
    expect((await runScenario({ jobs: noGroup })).stderr).toContain("missing runner_group");

    const wrongGroup = defaultJobs();
    wrongGroup[1].runner_group_name = "other-group";
    expect((await runScenario({ jobs: wrongGroup })).stderr).toContain("runner group does not match");

    // 3. Receipt executionIdentity mismatches: runId/workflow, platform/os, routing failure, trustProfile, envKind, imageDigest on native, nativeInventory, tools
    const badExecFields = makeReceipt("x64");
    const ex = badExecFields.executionIdentity as Json;
    ex.runId = 9999;
    ex.os = "macos";
    ex.trustProfile = "privileged";
    ex.continueOnError = true;
    ex.fallbackSemantics = "ordered-fallback";
    ex.environmentKind = "existing-image";
    badExecFields.tools = { node: "24.0.0", biome: "2.0.0", tsrs: "", unknownTool: "1.0.0" };
    const badExecRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": badExecFields },
    });
    expect(badExecRes.code).toBe(1);
    expect(badExecRes.stderr).toContain("workflow/job/runId/attempt");
    expect(badExecRes.stderr).toContain("platform/os/arch");
    expect(badExecRes.stderr).toContain("trustProfile");
    expect(badExecRes.stderr).toContain("environmentKind");
    expect(badExecRes.stderr).toContain("node version");
    expect(badExecRes.stderr).toContain("tool biome");

    const nativeWithImage = makeReceipt("x64");
    (nativeWithImage.executionIdentity as Json).imageDigest = IMAGE_DIGEST;
    (nativeWithImage.executionIdentity as Json).nativeInventory = {
      recordedAt: "2026-01-01",
      host: "other",
      runnerVersion: "1",
    };
    const natRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": nativeWithImage },
    });
    expect(natRes.stderr).toContain("cannot claim imageDigest");
    expect(natRes.stderr).toContain("nativeInventory");
  });

  test("covers quality accounting, coverage, and replay edge cases", async () => {
    // 4. Quality accounting edge cases: bootstrap declarations/ruleDeclarations/delegations invalid, G11 run-local n/a, wrong delegatedTo, missing delegation target pass, deferred non-G6, duplicate G12, feedback partial, unarmed rules, coverage policy + errors, behaviorReplay/refactorReplay/quality
    const badBootstrap = baseBootstrap();
    badBootstrap.declarations = "not-array";
    badBootstrap.ruleDeclarations = "not-array";
    badBootstrap.delegations = "not-object";
    expect((await runScenario({ bootstrap: badBootstrap })).code).toBe(1);

    const badBootstrapItems = baseBootstrap();
    badBootstrapItems.declarations = [{ gate: "G7", stage: "bogus", leg: "x", status: "unarmed", reason: "r" }];
    badBootstrapItems.ruleDeclarations = [
      { rule: "SUP-007", stage: "ci", leg: "linux-x64", reason: "no trivyignore" },
      { rule: "", stage: "bad", leg: "", reason: "" },
    ];
    badBootstrapItems.delegations = { G11: { ci: "bad", nightly: { "macos-arm64": { delegatedTo: "", reason: "" } } } };
    const badItemsRes = await runScenario({ bootstrap: badBootstrapItems });
    expect(badItemsRes.code).toBe(1);
    expect(badItemsRes.stderr).toContain("invalid gate declaration");
    expect(badItemsRes.stderr).toContain("invalid rule declaration");

    const g11DelegationErr = makeReceipt("mac");
    g11DelegationErr.results = (g11DelegationErr.results as Json[]).map((r) =>
      r.gate === "G11" ? { gate: "G11", status: "n/a", delegatedTo: "linux-arm64", reason: "wrong" } : r,
    );
    expect(
      (
        await runScenario({
          receipts: { "gates-darwin-arm64": g11DelegationErr, "gates-linux-x64": makeReceipt("x64") },
        })
      ).stderr,
    ).toContain("delegation target");

    const g11LocalNa = makeReceipt("x64");
    g11LocalNa.results = (g11LocalNa.results as Json[]).map((r) =>
      r.gate === "G11" ? { gate: "G11", status: "n/a", reason: "nope" } : r,
    );
    expect(
      (await runScenario({ receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": g11LocalNa } }))
        .stderr,
    ).toContain("cannot mark G11 n/a");

    const noDelegationBootstrap = baseBootstrap();
    delete noDelegationBootstrap.delegations;
    expect((await runScenario({ bootstrap: noDelegationBootstrap })).stderr).toContain("undeclared G11 delegation");

    // Partial feedback, duplicate G12, invalid unarmed, bad replay, bad quality, bad coverage
    const richErr = makeReceipt("x64");
    richErr.feedback = "partial";
    richErr.results = [
      ...(richErr.results as Json[]),
      { gate: "G12", status: "pass" },
      { gate: "G12", status: "pass" },
      { gate: "G5", status: "deferred", reason: "no" },
    ];
    richErr.unarmed = [{ rule: "SUP-999", reason: "undeclared" }, { rule: "" }];
    richErr.behaviorReplay = {
      baseSha: H,
      candidateSha: B,
      baseOutcome: { status: "pass" },
      candidateOutcome: { status: "fail" },
    };
    richErr.refactorReplay = { baseSha: H, candidateSha: B, commits: [{ sha: H, status: "fail" }] };
    richErr.quality = { ratchetOk: false, criticalSurvivors: 2 };
    richErr.coverage = {
      reusedFiles: 1,
      inventories: [
        { bad: true },
        {
          name: "product",
          expectedFiles: ["src/a.ts", "src/missing.ts"],
          reportedFiles: ["src/a.ts"],
          totals: {
            lines: { total: 0, covered: 0, skipped: 0, pct: 100 },
            statements: { total: 10, covered: 10, skipped: 1, pct: 100 },
            branches: { total: 10, covered: 10, skipped: 0, pct: 50 },
            functions: { total: 10, covered: 11, skipped: 0, pct: 100 },
          },
        },
        { name: "empty-totals" },
      ],
    };
    const richRes = await runScenario({
      coveragePolicy: {
        version: 1,
        target: 100,
        minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
        inventories: { product: ["src/**/*.ts"] },
        exclude: [],
      },
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": richErr },
    });
    expect(richRes.code).toBe(1);
    expect(richRes.stderr).toContain("duplicate gate result recorded: G12");
    expect(richRes.stderr).toContain("only G6 may defer");
    expect(richRes.stderr).toContain("SUP-999");
    expect(richRes.stderr).toContain("behaviorReplay");
    expect(richRes.stderr).toContain("refactorReplay");
    expect(richRes.stderr).toContain("ratchet");
    expect(richRes.stderr).toContain("critical survivors");
    expect(richRes.stderr).toContain("reusedFiles");
    expect(richRes.stderr).toContain("omitted inventoried file");
    expect(richRes.stderr).toContain("skipped statements");
    expect(richRes.stderr).toContain("pct disagrees");
    expect(richRes.stderr).toContain("invalid functions counts");
    expect(richRes.stderr).toContain("missing totals");
    expect(richRes.stderr).toContain("missing required coverage");

    // Non-object coverage & invalid coverage policy
    const badCovObj = makeReceipt("x64");
    badCovObj.coverage = "nope";
    expect(
      (
        await runScenario({
          coveragePolicy: { version: 2 },
          receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": badCovObj },
        })
      ).stderr,
    ).toContain("coverage accounting must be an object");

    const emptyCovInv = makeReceipt("x64");
    emptyCovInv.coverage = { reusedFiles: 0, inventories: [] };
    expect(
      (await runScenario({ receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": emptyCovInv } }))
        .stderr,
    ).toContain("must report inventories");

    const badUnarmedType = makeReceipt("x64");
    badUnarmedType.unarmed = "bad";
    expect(
      (await runScenario({ receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": badUnarmedType } }))
        .stderr,
    ).toContain("unarmed field must be an array");
  });

  test("covers runtime identity remaining edge cases", async () => {
    // 5. Runtime identity remaining edge cases
    const rtPolicyMissingDigests = baseToolAssets();
    delete (rtPolicyMissingDigests.deno as Json).digests;
    expect((await runScenario({ toolAssets: rtPolicyMissingDigests })).stderr).toContain("deno.digests");

    const rtPolicyEmptyDigests = baseToolAssets();
    (rtPolicyEmptyDigests.deno as Json).digests = [];
    expect((await runScenario({ toolAssets: rtPolicyEmptyDigests })).stderr).toContain("deno.digests");

    const rtPolicyNoNode = baseBootstrap();
    delete (rtPolicyNoNode.tools as Json).node;
    expect((await runScenario({ bootstrap: rtPolicyNoNode })).stderr).toContain("node tool-host pin");

    const rtPolicyNoBin = baseToolAssets();
    delete ((rtPolicyNoBin.deno as Json)["linux-x64"] as Json).binarySha256;
    expect((await runScenario({ toolAssets: rtPolicyNoBin })).stderr).toContain("no pinned deno binary");

    const rtBadCases: [string, (rt: Json) => void, string][] = [
      [
        "verifiedBy label",
        (rt: Json) => {
          rt.verifiedBy = "process.versions.node";
        },
        "Node-compatible labels",
      ],
      [
        "grantClaims array",
        (rt: Json) => {
          rt.grantClaims = ["credential-separation"];
        },
        "credential separation",
      ],
      [
        "allowAll boolean",
        (rt: Json) => {
          rt.allowAll = true;
        },
        "blanket",
      ],
      [
        "promptEnabled",
        (rt: Json) => {
          rt.promptEnabled = true;
        },
        "prompts",
      ],
      [
        "bad launchFlags",
        (rt: Json) => {
          rt.launchFlags = [123];
        },
        "string array",
      ],
      [
        "missing --no-prompt",
        (rt: Json) => {
          rt.launchFlags = ["--no-config"];
        },
        "--no-prompt",
      ],
      [
        "non-stable channel",
        (rt: Json) => {
          rt.channel = "canary";
        },
        "channel",
      ],
      [
        "missing v8",
        (rt: Json) => {
          delete rt.v8;
        },
        "V8",
      ],
      [
        "source standalone=true",
        (rt: Json) => {
          rt.standalone = true;
        },
        "source form requires standalone=false",
      ],
      [
        "missing execPath",
        (rt: Json) => {
          delete rt.execPath;
        },
        "mainModule and execPath",
      ],
      [
        "mainModule === execPath",
        (rt: Json) => {
          rt.mainModule = rt.execPath;
        },
        "cannot equal execPath",
      ],
      [
        "non-source ext",
        (rt: Json) => {
          rt.mainModule = "file:///repo/bin/superman";
        },
        "not a source file",
      ],
      [
        "wrong entrypoint",
        (rt: Json) => {
          rt.mainModule = "/repo/src/other.ts";
        },
        "does not match",
      ],
      [
        "malformed file URI",
        (rt: Json) => {
          rt.mainModule = "file:///%ZZ/src/main.ts";
        },
        "not a source file",
      ],
      [
        "remote https URI",
        (rt: Json) => {
          rt.mainModule = "https://evil.example/src/main.ts";
        },
        "not a source file",
      ],
      [
        "unknown form",
        (rt: Json) => {
          rt.form = "wasm";
        },
        "unknown runtime form",
      ],
      [
        "missing nodeHost",
        (rt: Json) => {
          delete rt.nodeHost;
        },
        "missing nodeHost",
      ],
      [
        "missing nodeHost.version",
        (rt: Json) => {
          (rt.nodeHost as Json).version = "";
        },
        "nodeHost.version",
      ],
      [
        "wrong nodeHost major",
        (rt: Json) => {
          (rt.nodeHost as Json).version = "v22.0.0";
        },
        "pinned major",
      ],
    ];
    for (const [label, mutate, expected] of rtBadCases) {
      const rec = makeReceipt("x64");
      mutate(rec.runtimeIdentity as Json);
      const res = await runScenario({ receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": rec } });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
    }

    // Unknown profile + missing runtimeIdentity still surfaces runtimeIdentity error (and skips quality accounting for unresolved leg)
    const noProfNoRt = makeReceipt("x64");
    (noProfNoRt.executionIdentity as Json).profileId = "unknown";
    delete noProfNoRt.runtimeIdentity;
    noProfNoRt.results = [];
    const noProfNoRtRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": noProfNoRt },
    });
    expect(noProfNoRtRes.stderr).toContain("missing runtimeIdentity");
    expect(noProfNoRtRes.stderr).not.toContain("missing required gate");
  });

  test("validates execution-profiles schema, sha256/positive-int/platform boundaries, and malformed policy files", async () => {
    // Malformed JSON for each protected policy file triggers status === "invalid"
    for (const [relPath, expected] of [
      [".superman/ci/execution-profiles.json", "not valid JSON"],
      [".superman/ci/tool-assets.json", "not valid JSON"],
      [".superman/ci/bootstrap.json", "not valid JSON"],
      [".superman/ci/coverage.json", "not valid JSON"],
    ] as [string, string][]) {
      const res = await runScenario({ rawPolicyFiles: { [relPath]: "{bad" } });
      expect(res.code, relPath).toBe(1);
      expect(res.stderr, relPath).toContain(expected);
    }

    // Absent tool-assets.json and bootstrap.json emit exact missing messages (and tool-assets schema errors surface)
    const absentAssets = await runScenario({ toolAssets: null });
    expect(absentAssets.code).toBe(1);
    expect(absentAssets.stderr).toContain("tool-assets.json is missing");
    expect(absentAssets.stderr).toContain("tool-assets.json and bootstrap.json are required");
    expect(absentAssets.stderr).not.toContain("job gates (ubuntu-24.04): tool");

    const absentBootstrap = await runScenario({ bootstrap: null });
    expect(absentBootstrap.code).toBe(1);
    expect(absentBootstrap.stderr).toContain("bootstrap.json is missing");

    const invalidToolAssets = await runScenario({ toolAssets: { deno: { version: "" } } });
    expect(invalidToolAssets.code).toBe(1);
    expect(invalidToolAssets.stderr).toContain("execution identity: tool-assets.json: deno.version");

    const invalidBootstrapStages = await runScenario({
      bootstrap: { ...baseBootstrap(), stages: { ci: { feedback: "partial", scope: "staged", gates: [] } } },
    });
    expect(invalidBootstrapStages.code).toBe(1);
    expect(invalidBootstrapStages.stderr).toContain("bootstrap.json:");
  });

  test("validates execution-profiles top-level and entry field mutations", async () => {
    // Profile top-level & entry validation
    for (const [label, profilesDoc, expected] of [
      ["bad version", { version: 2, profiles: baseProfiles().profiles }, "version 1"],
      ["non-array profiles", { version: 1, profiles: "bad" }, "non-empty profiles"],
      ["empty profiles", { version: 1, profiles: [] }, "non-empty profiles"],
      ["null profile entry", { version: 1, profiles: [null] }, "profile without id"],
      ["missing id", { version: 1, profiles: [{ platform: "linux-x64" }] }, "profile without id"],
    ] as [string, Json, string][]) {
      const res = await runScenario({ profiles: profilesDoc });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
    }

    const baseX64 = (baseProfiles().profiles as Json[])[1];
    const profileMutations: [string, (p: Json) => void, string][] = [
      [
        "empty jobs",
        (p: Json) => {
          p.jobs = [];
        },
        "missing required routing",
      ],
      [
        "non-array jobs",
        (p: Json) => {
          p.jobs = "bad";
        },
        "missing required routing",
      ],
      [
        "empty runsOn",
        (p: Json) => {
          p.runsOn = [];
        },
        "missing required routing",
      ],
      [
        "non-array runsOn",
        (p: Json) => {
          p.runsOn = "bad";
        },
        "missing required routing",
      ],
      [
        "missing runnerGroup",
        (p: Json) => {
          p.runnerGroup = "";
        },
        "missing required routing",
      ],
      [
        "missing trustProfile",
        (p: Json) => {
          p.trustProfile = "";
        },
        "missing required routing",
      ],
      [
        "missing profileHash",
        (p: Json) => {
          p.profileHash = "";
        },
        "missing required routing",
      ],
      [
        "sha256 prefix extra char",
        (p: Json) => {
          p.profileHash = `x${PROFILE_HASH_X64}`;
        },
        "missing required routing",
      ],
      [
        "sha256 suffix extra char",
        (p: Json) => {
          p.profileHash = `${PROFILE_HASH_X64}x`;
        },
        "missing required routing",
      ],
      [
        "invalid platform",
        (p: Json) => {
          p.platform = "windows-x64";
        },
        "invalid platform",
      ],
      [
        "wrong os",
        (p: Json) => {
          p.os = "macos";
        },
        "os/arch disagrees",
      ],
      [
        "wrong arch",
        (p: Json) => {
          p.arch = "arm64";
        },
        "os/arch disagrees",
      ],
      [
        "runnerGroupId zero",
        (p: Json) => {
          p.runnerGroupId = 0;
        },
        "positive integer runnerGroupId",
      ],
      [
        "runnerGroupId float",
        (p: Json) => {
          p.runnerGroupId = 1.5;
        },
        "positive integer runnerGroupId",
      ],
      [
        "missing access",
        (p: Json) => {
          delete p.access;
        },
        "read-only access",
      ],
      [
        "bad tokenPermission",
        (p: Json) => {
          (p.access as Json).tokenPermission = "write";
        },
        "read-only access",
      ],
      [
        "persistedCredentials true",
        (p: Json) => {
          (p.access as Json).persistedCredentials = true;
        },
        "read-only access",
      ],
      [
        "privilegedSecrets true",
        (p: Json) => {
          (p.access as Json).privilegedSecrets = true;
        },
        "read-only access",
      ],
      [
        "missing approvedRunners",
        (p: Json) => {
          delete p.approvedRunners;
        },
        "must declare approvedRunners",
      ],
      [
        "empty approvedRunners",
        (p: Json) => {
          p.approvedRunners = [];
        },
        "must declare approvedRunners",
      ],
      [
        "null approvedRunners entry",
        (p: Json) => {
          p.approvedRunners = [null];
        },
        "invalid approvedRunners entry",
      ],
      [
        "zero id approvedRunners",
        (p: Json) => {
          p.approvedRunners = [{ id: 0, name: "box" }];
        },
        "invalid approvedRunners entry",
      ],
      [
        "empty name approvedRunners",
        (p: Json) => {
          p.approvedRunners = [{ id: 102, name: "" }];
        },
        "invalid approvedRunners entry",
      ],
      [
        "existing-native missing inv",
        (p: Json) => {
          delete p.nativeInventory;
        },
        "dated nativeInventory",
      ],
      [
        "existing-native bad date",
        (p: Json) => {
          (p.nativeInventory as Json).recordedAt = "not-a-date";
        },
        "dated nativeInventory",
      ],
      [
        "existing-native empty host",
        (p: Json) => {
          (p.nativeInventory as Json).host = "";
        },
        "dated nativeInventory",
      ],
      [
        "existing-native empty runnerVersion",
        (p: Json) => {
          (p.nativeInventory as Json).runnerVersion = "";
        },
        "dated nativeInventory",
      ],
      [
        "existing-image missing digest",
        (p: Json) => {
          p.environmentKind = "existing-image";
          p.imageProvenance = "prov";
        },
        "imageDigest and imageProvenance",
      ],
      [
        "existing-image non-sha prefix",
        (p: Json) => {
          p.environmentKind = "existing-image";
          p.imageDigest = `md5:${"a".repeat(64)}`;
          p.imageProvenance = "prov";
        },
        "imageDigest and imageProvenance",
      ],
      [
        "existing-image bad hex",
        (p: Json) => {
          p.environmentKind = "existing-image";
          p.imageDigest = "sha256:bad";
          p.imageProvenance = "prov";
        },
        "imageDigest and imageProvenance",
      ],
      [
        "existing-image missing prov",
        (p: Json) => {
          p.environmentKind = "existing-image";
          p.imageDigest = `sha256:${"a".repeat(64)}`;
        },
        "imageDigest and imageProvenance",
      ],
      [
        "unsupported environmentKind",
        (p: Json) => {
          p.environmentKind = "ephemeral-vm";
        },
        "unsupported environmentKind",
      ],
      [
        "available false",
        (p: Json) => {
          p.available = false;
        },
        "execution identity:",
      ],
    ];
    for (const [label, mutate, expected] of profileMutations) {
      const clonedX64 = structuredClone(baseX64);
      mutate(clonedX64);
      const res = await runScenario({
        profiles: { version: 1, profiles: [(baseProfiles().profiles as Json[])[0], clonedX64] },
      });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
      if (label === "existing-native missing inv" || label === "empty approvedRunners") {
        expect(res.stderr, label).toContain("unknown or unapproved profile");
      }
    }
  });

  test("validates forge runner matching, receipt bindings, environments, tools, and routing options", async () => {
    // Non-hosted label containing "ubuntu-" mid-string is NOT treated as hosted; 2nd approvedRunner matches
    const customProfiles = baseProfiles();
    const x64Prof = (customProfiles.profiles as Json[])[1];
    x64Prof.runsOn = ["self-hosted", "Linux", "X64", "my-ubuntu-runner"];
    x64Prof.approvedRunners = [
      { id: 100, name: "other-box" },
      { id: 102, name: "r3dlex-x64-1" },
    ];
    const customJobs = defaultJobs();
    customJobs[1].labels = ["self-hosted", "Linux", "X64", "my-ubuntu-runner"];
    delete customJobs[1].run_attempt; // falls back to run.run_attempt
    const customX64Rec = makeReceipt("x64");
    (customX64Rec.executionIdentity as Json).runsOn = ["self-hosted", "Linux", "X64", "my-ubuntu-runner"];
    delete (customX64Rec.executionIdentity as Json).leg; // optional leg omitted
    const customOk = await runScenario({
      profiles: customProfiles,
      jobs: customJobs,
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": customX64Rec },
    });
    expect(customOk.stderr).toBe("");
    expect(customOk.code).toBe(0);

    // Same label count, one different label fails sameLabelSet
    const diffLabelJobs = defaultJobs();
    diffLabelJobs[1].labels = ["self-hosted", "Linux", "X64", "wrong-org"];
    const diffLabelRes = await runScenario({ jobs: diffLabelJobs });
    expect(diffLabelRes.code).toBe(1);
    expect(diffLabelRes.stderr).toContain("labels do not match");

    // Forge missing ONLY runner_id, ONLY runner_name, wrong runner_group_id ONLY, wrong runner_group_name ONLY, wrong runner id/name individually
    const jobBadCases: [string, (j: Json) => void, string][] = [
      [
        "missing runner_id only",
        (j: Json) => {
          delete j.runner_id;
        },
        "missing runner_id/runner_name",
      ],
      [
        "missing runner_name only",
        (j: Json) => {
          delete j.runner_name;
        },
        "missing runner_id/runner_name",
      ],
      [
        "wrong runner_group_id only",
        (j: Json) => {
          j.runner_group_id = 99;
        },
        "runner group does not match",
      ],
      [
        "wrong runner_group_name only",
        (j: Json) => {
          j.runner_group_name = "wrong";
        },
        "runner group does not match",
      ],
      [
        "unapproved runner id only",
        (j: Json) => {
          j.runner_id = 999;
        },
        "unapproved runner",
      ],
      [
        "unapproved runner name only",
        (j: Json) => {
          j.runner_name = "rogue";
        },
        "unapproved runner",
      ],
    ];
    for (const [label, mutate, expected] of jobBadCases) {
      const jobs = defaultJobs();
      mutate(jobs[1]);
      const res = await runScenario({ jobs });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
    }
  });

  test("validates receipt executionIdentity binding, environment, access, and tool mismatches", async () => {
    // Receipt runner/binding/env/access/historical/aggregator/routing individual mismatches
    const recBadCases: [string, (r: Json) => void, string][] = [
      [
        "execId.historical",
        (r: Json) => {
          (r.executionIdentity as Json).historical = true;
        },
        "historical",
      ],
      [
        "receipt.aggregator",
        (r: Json) => {
          r.aggregator = true;
        },
        "aggregator",
      ],
      [
        "execId.forged",
        (r: Json) => {
          (r.executionIdentity as Json).forged = true;
        },
        "forged",
      ],
      [
        "execId.candidateAsserted",
        (r: Json) => {
          (r.executionIdentity as Json).candidateAsserted = true;
        },
        "forged",
      ],
      [
        "runnerId mismatch",
        (r: Json) => {
          (r.executionIdentity as Json).runnerId = 999;
        },
        "disagrees with forge job evidence",
      ],
      [
        "runnerName mismatch",
        (r: Json) => {
          (r.executionIdentity as Json).runnerName = "wrong";
        },
        "disagrees with forge job evidence",
      ],
      [
        "runnerGroup mismatch",
        (r: Json) => {
          (r.executionIdentity as Json).runnerGroup = "wrong";
        },
        "disagrees with forge job evidence",
      ],
      [
        "runnerGroupId mismatch",
        (r: Json) => {
          (r.executionIdentity as Json).runnerGroupId = 99;
        },
        "disagrees with forge job evidence",
      ],
      [
        "workflow mismatch",
        (r: Json) => {
          (r.executionIdentity as Json).workflow = ".github/workflows/other.yml";
        },
        "binding disagrees",
      ],
      [
        "job mismatch",
        (r: Json) => {
          (r.executionIdentity as Json).job = "other-job";
        },
        "binding disagrees",
      ],
      [
        "attempt mismatch",
        (r: Json) => {
          (r.executionIdentity as Json).attempt = 9;
        },
        "binding disagrees",
      ],
      [
        "platform mismatch",
        (r: Json) => {
          (r.executionIdentity as Json).platform = "macos-arm64";
        },
        "platform/os/arch disagrees",
      ],
      [
        "arch mismatch",
        (r: Json) => {
          (r.executionIdentity as Json).arch = "arm64";
        },
        "platform/os/arch disagrees",
      ],
      [
        "leg mismatch",
        (r: Json) => {
          (r.executionIdentity as Json).leg = "macos-arm64";
        },
        "platform/os/arch disagrees",
      ],
      [
        "continueOnError true",
        (r: Json) => {
          (r.executionIdentity as Json).continueOnError = true;
        },
        "continue-on-error",
      ],
      [
        "requiresNewVmDelivery true",
        (r: Json) => {
          (r.executionIdentity as Json).requiresNewVmDelivery = true;
        },
        "VM",
      ],
      [
        "ordered-fallback",
        (r: Json) => {
          (r.executionIdentity as Json).fallbackSemantics = "ordered-fallback";
        },
        "fallback",
      ],
      [
        "missing nativeInventory",
        (r: Json) => {
          delete (r.executionIdentity as Json).nativeInventory;
        },
        "nativeInventory does not match",
      ],
      [
        "recordedAt mismatch",
        (r: Json) => {
          ((r.executionIdentity as Json).nativeInventory as Json).recordedAt = "2020-01-01";
        },
        "nativeInventory does not match",
      ],
      [
        "host mismatch",
        (r: Json) => {
          ((r.executionIdentity as Json).nativeInventory as Json).host = "other";
        },
        "nativeInventory does not match",
      ],
      [
        "runnerVersion mismatch",
        (r: Json) => {
          ((r.executionIdentity as Json).nativeInventory as Json).runnerVersion = "1.0.0";
        },
        "nativeInventory does not match",
      ],
      [
        "access persistedCredentials",
        (r: Json) => {
          ((r.executionIdentity as Json).access as Json).persistedCredentials = true;
        },
        "access boundary",
      ],
      [
        "access privilegedSecrets",
        (r: Json) => {
          ((r.executionIdentity as Json).access as Json).privilegedSecrets = true;
        },
        "access boundary",
      ],
      [
        "non-string tool version",
        (r: Json) => {
          (r.tools as Json).biome = 123;
        },
        "invalid tool version",
      ],
    ];
    for (const [label, mutate, expected] of recBadCases) {
      const rec = makeReceipt("x64");
      mutate(rec);
      const res = await runScenario({ receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": rec } });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
    }

    // Existing-image profile: digest mismatch alone AND provenance mismatch alone
    const imgProfiles = baseProfiles();
    const imgX64 = (imgProfiles.profiles as Json[])[1];
    delete imgX64.nativeInventory;
    imgX64.environmentKind = "existing-image";
    imgX64.imageDigest = `sha256:${"a".repeat(64)}`;
    imgX64.imageProvenance = "ghcr.io/r3dlex/runner@ok";
    for (const [label, field, value] of [
      ["digest mismatch", "imageDigest", `sha256:${"b".repeat(64)}`],
      ["provenance mismatch", "imageProvenance", "ghcr.io/r3dlex/runner@bad"],
    ] as [string, string, string][]) {
      const rec = makeReceipt("x64");
      const eid = rec.executionIdentity as Json;
      delete eid.nativeInventory;
      eid.environmentKind = "existing-image";
      eid.imageDigest = `sha256:${"a".repeat(64)}`;
      eid.imageProvenance = "ghcr.io/r3dlex/runner@ok";
      eid[field] = value;
      const res = await runScenario({
        profiles: imgProfiles,
        receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": rec },
      });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain("existing-image digest or provenance");
    }

    // G11 local requires trivy asset on linux-x64 (candidate trivy fails!), whereas macos-arm64 delegating G11 does not require darwin-arm64 trivy
    const candidateTrivy = baseToolAssets();
    (candidateTrivy.trivy as Json).status = "candidate";
    const trivyRes = await runScenario({ toolAssets: candidateTrivy });
    expect(trivyRes.code).toBe(1);
    expect(trivyRes.stderr).toContain("trivy");
  });

  test("validates quality accounting, declarations, G11 cross-leg proof, g6-slow, coverage boundaries, and replays", async () => {
    // Knowledge ticket dynamic declarations allow G6 & G9 n/a
    const knowledgeMac = makeReceipt("mac");
    const knowledgeX64 = makeReceipt("x64");
    for (const rec of [knowledgeMac, knowledgeX64]) {
      rec.results = (rec.results as Json[]).map((r: Json) =>
        r.gate === "G6" || r.gate === "G9" ? { gate: r.gate, status: "n/a", reason: "knowledge ticket" } : r,
      );
    }
    const knowledgeOk = await runScenario({
      ticketKind: "knowledge",
      pullFiles: [{ filename: "wiki/guide.md", status: "modified" }],
      receipts: { "gates-darwin-arm64": knowledgeMac, "gates-linux-x64": knowledgeX64 },
    });
    expect(knowledgeOk.stderr).toBe("");
    expect(knowledgeOk.code).toBe(0);

    // Valid ruleDeclarations allows matching unarmed rule in receipt
    const bsWithRuleDecl = baseBootstrap();
    bsWithRuleDecl.ruleDeclarations = [
      { rule: "SUP-001", stage: "ci", leg: "linux-x64", reason: "declared unarmed for test" },
    ];
    const x64WithUnarmed = makeReceipt("x64");
    x64WithUnarmed.unarmed = [{ rule: "SUP-001" }];
    const ruleDeclOk = await runScenario({
      bootstrap: bsWithRuleDecl,
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": x64WithUnarmed },
    });
    expect(ruleDeclOk.stderr).toBe("");
    expect(ruleDeclOk.code).toBe(0);

    // Optional G12 single entry passes when not in expectedGates
    const x64WithG12 = makeReceipt("x64");
    (x64WithG12.results as Json[]).push({ gate: "G12", status: "pass" });
    const g12SingleOk = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": x64WithG12 },
    });
    expect(g12SingleOk.stderr).toBe("");
    expect(g12SingleOk.code).toBe(0);

    // Bootstrap declaration & delegation parsing errors
    for (const [label, patch, expected] of [
      ["declarations non-array", { declarations: "bad" }, "declarations must be an array"],
      ["declaration null", { declarations: [null] }, "invalid gate declaration"],
      [
        "declaration bad status",
        { declarations: [{ gate: "G6", stage: "ci", leg: "linux-x64", status: "pass", reason: "r" }] },
        "invalid gate declaration",
      ],
      ["ruleDeclarations non-array", { ruleDeclarations: "bad" }, "ruleDeclarations must be an array"],
      ["ruleDeclaration null", { ruleDeclarations: [null] }, "invalid rule declaration"],
      [
        "ruleDeclaration missing rule",
        { ruleDeclarations: [{ rule: "", stage: "ci", leg: "linux-x64", reason: "r" }] },
        "invalid rule declaration",
      ],
      [
        "ruleDeclaration bad stage",
        { ruleDeclarations: [{ rule: "SUP-1", stage: "bad", leg: "linux-x64", reason: "r" }] },
        "invalid rule declaration",
      ],
      [
        "ruleDeclaration missing leg",
        { ruleDeclarations: [{ rule: "SUP-1", stage: "ci", leg: "", reason: "r" }] },
        "invalid rule declaration",
      ],
      [
        "ruleDeclaration missing reason",
        { ruleDeclarations: [{ rule: "SUP-1", stage: "ci", leg: "linux-x64", reason: "" }] },
        "invalid rule declaration",
      ],
      ["delegations non-object", { delegations: "bad" }, "delegations must be an object"],
      ["delegations.G11 non-object", { delegations: { G11: "bad" } }, "delegations must be an object"],
      [
        "delegations.G11.ci non-object",
        { delegations: { G11: { ci: "bad" } } },
        "delegations.G11.ci must be an object",
      ],
      ["delegation entry null", { delegations: { G11: { ci: { "macos-arm64": null } } } }, "invalid G11 delegation"],
      [
        "delegation missing target",
        { delegations: { G11: { ci: { "macos-arm64": { delegatedTo: "", reason: "r" } } } } },
        "invalid G11 delegation",
      ],
      [
        "delegation missing reason",
        { delegations: { G11: { ci: { "macos-arm64": { delegatedTo: "linux-x64", reason: "" } } } } },
        "invalid G11 delegation",
      ],
    ] as [string, Json, string][]) {
      const res = await runScenario({ bootstrap: { ...baseBootstrap(), ...patch } });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
    }

    // delegations: {} (no G11 key) -> macOS G11 n/a rejected as undeclared
    const emptyDelegations = await runScenario({ bootstrap: { ...baseBootstrap(), delegations: {} } });
    expect(emptyDelegations.code).toBe(1);
    expect(emptyDelegations.stderr).toContain("G11");

    // Cross-leg G11 proof: mac delegates G11 to linux-x64, but linux-x64 does NOT pass G11 -> fails!
    const bsNoG11Check = baseBootstrap();
    bsNoG11Check.declarations = [{ gate: "G11", stage: "ci", leg: "linux-x64", status: "unarmed", reason: "test" }];
    const x64UnarmedG11 = makeReceipt("x64");
    x64UnarmedG11.results = (x64UnarmedG11.results as Json[]).map((r: Json) =>
      r.gate === "G11" ? { gate: "G11", status: "unarmed", reason: "test" } : r,
    );
    const crossLegG11Fail = await runScenario({
      bootstrap: bsNoG11Check,
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": x64UnarmedG11 },
    });
    expect(crossLegG11Fail.code).toBe(1);
    expect(crossLegG11Fail.stderr).toContain("no required linux-x64 leg passed G11");

    // Receipt feedback / satisfiesFullBar / invalid result entry / invalid unarmed entry / missing gate
    for (const [label, mutate, expected] of [
      [
        "feedback partial",
        (r: Json) => {
          r.feedback = "partial";
        },
        "full CI feedback",
      ],
      [
        "satisfiesFullBar false",
        (r: Json) => {
          r.satisfiesFullBar = false;
        },
        "full CI feedback",
      ],
      [
        "invalid gate entry empty gate",
        (r: Json) => {
          (r.results as Json[]).push({ gate: "", status: "pass" });
        },
        "invalid gate result entry",
      ],
      [
        "invalid gate entry bad status",
        (r: Json) => {
          (r.results as Json[]).push({ gate: "G12", status: "bogus" });
        },
        "invalid gate result entry",
      ],
      [
        "invalid unarmed entry",
        (r: Json) => {
          r.unarmed = [{ rule: "" }];
        },
        "invalid unarmed rule entry",
      ],
      [
        "missing G10",
        (r: Json) => {
          r.results = (r.results as Json[]).filter((g: Json) => g.gate !== "G10");
          r.scope = (r.scope as string[]).filter((g: string) => g !== "G10");
        },
        "missing required gate",
      ],
      [
        "unexpected G99 gate",
        (r: Json) => {
          (r.results as Json[]).push({ gate: "G99", status: "pass" });
        },
        "unexpected",
      ],
      [
        "non-G6 deferred",
        (r: Json) => {
          (r.results as Json[])[0] = { gate: "G1", status: "deferred", reason: "nope" };
        },
        "only G6 may defer",
      ],
      [
        "non-array results",
        (r: Json) => {
          r.results = "bad";
        },
        "missing required gate",
      ],
      [
        "behavior ticket cannot mark G6 n/a",
        (r: Json) => {
          r.results = (r.results as Json[]).map((g: Json) =>
            g.gate === "G6" ? { gate: "G6", status: "n/a", reason: "skip" } : g,
          );
        },
        "G6",
      ],
    ] as [string, (r: Json) => void, string][]) {
      const rec = makeReceipt("x64");
      mutate(rec);
      const res = await runScenario({ receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": rec } });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
      if (label === "invalid gate entry empty gate") {
        expect(res.stderr, label).not.toContain("unexpected gate");
      }
      if (label === "non-G6 deferred") {
        expect(res.stderr, label).not.toContain("no matching g6-slow");
      }
    }

    // Passing spec PR and chore/wiki PR exercise dynamic G8/G9 n/a declarations; omitted bootstrap optional fields pass
    for (const [branch, changedFile] of [
      ["spec/superman-v0", ".scratch/superman-v0/spec.md"],
      ["chore/wiki-docs", "wiki/guide.md"],
    ] as [string, string][]) {
      const macRec = makeReceipt("mac");
      const x64Rec = makeReceipt("x64");
      for (const rec of [macRec, x64Rec]) {
        rec.branch = branch;
        rec.results = (rec.results as Json[]).map((g: Json) =>
          g.gate === "G8" || g.gate === "G9" ? { gate: g.gate, status: "n/a", reason: "non-ticket PR" } : g,
        );
      }
      const res = await runScenario({
        branch,
        pullFiles: [{ filename: changedFile, status: "modified" }],
        receipts: { "gates-darwin-arm64": macRec, "gates-linux-x64": x64Rec },
      });
      expect(res.stderr, branch).toBe("");
      expect(res.code, branch).toBe(0);
    }

    // Bootstrap omitting declarations, ruleDeclarations, and delegations (plus G11 pass on both legs & empty delegations: {})
    const minimalBs = baseBootstrap();
    delete minimalBs.declarations;
    delete minimalBs.ruleDeclarations;
    delete minimalBs.delegations;
    const bothAssets = baseToolAssets();
    (bothAssets.trivy as Json)["darwin-arm64"] = {
      url: "https://github.com/aquasecurity/trivy/releases/download/v0.76.1/trivy_0.76.1_macOS-ARM64.tar.gz",
      sha256: TRIVY_X64_SHA,
    };
    const macG11Pass = makeReceipt("mac");
    macG11Pass.results = (macG11Pass.results as Json[]).map((g: Json) =>
      g.gate === "G11" ? { gate: "G11", status: "pass" } : g,
    );
    (macG11Pass.tools as Json).trivy = "0.76.1";
    const minBsOk = await runScenario({
      bootstrap: minimalBs,
      toolAssets: bothAssets,
      receipts: { "gates-darwin-arm64": macG11Pass, "gates-linux-x64": makeReceipt("x64") },
    });
    expect(minBsOk.stderr).toBe("");
    expect(minBsOk.code).toBe(0);

    const emptyDelOk = await runScenario({
      bootstrap: { ...minimalBs, delegations: {} },
      toolAssets: bothAssets,
      receipts: { "gates-darwin-arm64": macG11Pass, "gates-linux-x64": makeReceipt("x64") },
    });
    expect(emptyDelOk.stderr).toBe("");
    expect(emptyDelOk.code).toBe(0);

    // Valid bootstrap.declarations (both n/a and unarmed) + expected G12 in stages.ci.gates + null entry in results filtered safely
    const declBs = baseBootstrap();
    declBs.declarations = [
      { gate: "G10", stage: "ci", leg: "linux-x64", status: "n/a", reason: "declared n/a" },
      { gate: "G7", stage: "ci", leg: "linux-x64", status: "unarmed", reason: "declared unarmed" },
    ];
    for (const stage of ["pre-pr", "ci", "nightly"]) {
      ((declBs.stages as Json)[stage] as Json).gates = [
        ...(((declBs.stages as Json)[stage] as Json).gates as string[]),
        "G12",
      ];
    }
    const declMac = makeReceipt("mac");
    (declMac.results as Json[]).push({ gate: "G12", status: "pass" });
    const declX64 = makeReceipt("x64");
    declX64.results = [
      null,
      ...(declX64.results as Json[]).map((g: Json) =>
        g.gate === "G10"
          ? { gate: "G10", status: "n/a", reason: "declared n/a" }
          : g.gate === "G7"
            ? { gate: "G7", status: "unarmed", reason: "declared unarmed" }
            : g,
      ),
      { gate: "G12", status: "pass" },
    ];
    const declOk = await runScenario({
      bootstrap: declBs,
      receipts: { "gates-darwin-arm64": declMac, "gates-linux-x64": declX64 },
    });
    expect(declOk.stderr).toBe("");
    expect(declOk.code).toBe(0);
  });

  test("validates g6-slow deferred lane resolution and SHA bindings", async () => {
    // Slow-lane g6-slow validation: G6 not pass, headSha/baseSha/testedMergeSha mismatches individually
    const cfgObj = JSON.parse(validConfig) as Json;
    ((cfgObj.forge as Json).requiredChecks as Json[]).push({
      workflow: WORKFLOW,
      job: "g6-slow",
      app: "github-actions",
    });
    const slowProfiles = baseProfiles();
    ((slowProfiles.profiles as Json[])[1].jobs as string[]).push("g6-slow");
    const slowJobs = [...defaultJobs(), { ...defaultJobs()[1], id: 9002, name: "g6-slow" }];
    const slowArtifacts = [
      ...defaultArtifacts(),
      { id: 7, name: "g6-slow", expired: false, created_at: "2026-12-04T10:22:00Z" },
    ];
    const deferredX64 = makeReceipt("x64");
    deferredX64.verdict = "deferred";
    deferredX64.results = (deferredX64.results as Json[]).map((r: Json) =>
      r.gate === "G6" ? { gate: "G6", status: "deferred", reason: "slow lane" } : r,
    );
    for (const [label, mutateSlow, expected] of [
      [
        "g6-slow unreasoned n/a G6",
        (r: Json) => {
          r.results = [
            { gate: "G1", status: "pass" },
            { gate: "G6", status: "n/a", reason: "   " },
          ];
        },
        "slow-lane job g6-slow must report G6 pass or reasoned n/a",
      ],
      [
        "g6-slow reasoned n/a cannot satisfy deferred G6",
        (r: Json) => {
          r.results = [
            { gate: "G1", status: "pass" },
            { gate: "G6", status: "n/a", reason: "within fast-lane budget" },
          ];
        },
        "no matching g6-slow receipt passed G6",
      ],
      [
        "g6-slow missing G6 completely",
        (r: Json) => {
          r.results = [{ gate: "G1", status: "pass" }];
        },
        "slow-lane job g6-slow must report G6 pass or reasoned n/a",
      ],
      [
        "g6-slow headSha mismatch",
        (r: Json) => {
          r.headSha = "0".repeat(40);
        },
        "no matching g6-slow receipt passed G6",
      ],
      [
        "g6-slow baseSha mismatch",
        (r: Json) => {
          r.baseSha = "0".repeat(40);
        },
        "no matching g6-slow receipt passed G6",
      ],
      [
        "g6-slow testedMergeSha mismatch",
        (r: Json) => {
          r.testedMergeSha = "0".repeat(40);
        },
        "no matching g6-slow receipt passed G6",
      ],
    ] as [string, (r: Json) => void, string][]) {
      const slowRec = makeReceipt("x64");
      (slowRec.executionIdentity as Json).job = "g6-slow";
      slowRec.results = [
        { gate: "G1", status: "pass" },
        { gate: "G6", status: "pass" },
      ];
      mutateSlow(slowRec);
      const res = await runScenario({
        configText: JSON.stringify(cfgObj),
        profiles: slowProfiles,
        jobs: slowJobs,
        artifacts: slowArtifacts,
        receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": deferredX64, "g6-slow": slowRec },
      });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
    }
  });

  test("validates coverage inventory policy and 4-metric boundary totals", async () => {
    // Coverage accounting: invalid coverage.json policy (even when receipts include valid coverage!), boundary totals, and failure cases
    const makeCov = (totals: Json, extraInv: Json = {}, extraCov: Json = {}): Json => ({
      reusedFiles: 0,
      inventories: [
        {
          name: "product",
          expectedFiles: ["src/a.ts"],
          reportedFiles: ["src/a.ts"],
          totals: {
            lines: { total: 10, covered: 9, skipped: 0, pct: 90 },
            statements: { total: 0, covered: 0, skipped: 0, pct: 100 },
            branches: { total: 10, covered: 9, skipped: 0, pct: 90.01 },
            functions: { total: 10, covered: 10, skipped: 0, pct: 100 },
            ...totals,
          },
          ...extraInv,
        },
      ],
      ...extraCov,
    });
    const covMacRec = makeReceipt("mac");
    covMacRec.coverage = makeCov({});
    const covOkRec = makeReceipt("x64");
    covOkRec.coverage = makeCov({});
    const badCovPolicy = await runScenario({
      coveragePolicy: { minimum: { lines: 200 } },
      receipts: { "gates-darwin-arm64": covMacRec, "gates-linux-x64": covOkRec },
    });
    expect(badCovPolicy.code).toBe(1);
    expect(badCovPolicy.stderr).toContain("coverage");

    const covOk = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": covOkRec },
    });
    expect(covOk.stderr).toBe("");
    expect(covOk.code).toBe(0);

    // Missing reportedFiles or expectedFiles fails closed (Finding 2)
    for (const [label, patch] of [
      ["missing reportedFiles", { expectedFiles: ["src/a.ts"], reportedFiles: undefined }],
      ["missing expectedFiles", { expectedFiles: undefined, reportedFiles: ["src/a.ts"] }],
    ] as [string, Json][]) {
      const covMissingFiles = makeReceipt("x64");
      covMissingFiles.coverage = makeCov({}, patch);
      const res = await runScenario({
        receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": covMissingFiles },
      });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain("must report expectedFiles and reportedFiles");
    }

    for (const [label, covObj, expected] of [
      ["reusedFiles non-zero", makeCov({}, {}, { reusedFiles: 1 }), "reusedFiles must be 0"],
      ["null inventory", { reusedFiles: 0, inventories: [null] }, "invalid inventory entry"],
      ["empty inventory name", { reusedFiles: 0, inventories: [{ name: "" }] }, "invalid inventory entry"],
      [
        "omitted expectedFile",
        makeCov({}, { expectedFiles: ["src/a.ts", "src/missing.ts"], reportedFiles: ["src/a.ts"] }),
        "omitted inventoried file src/missing.ts",
      ],
      ["missing metric counts", makeCov({ lines: null }), "invalid lines counts"],
      ["non-int total", makeCov({ lines: { total: 10.5, covered: 9, skipped: 0, pct: 90 } }), "invalid lines counts"],
      ["non-int covered", makeCov({ lines: { total: 10, covered: 9.5, skipped: 0, pct: 95 } }), "invalid lines counts"],
      ["non-int skipped", makeCov({ lines: { total: 10, covered: 9, skipped: 0.5, pct: 90 } }), "invalid lines counts"],
      ["non-finite pct", makeCov({ lines: { total: 10, covered: 9, skipped: 0, pct: "90" } }), "invalid lines counts"],
      [
        "negative covered",
        makeCov({ lines: { total: 10, covered: -1, skipped: 0, pct: -10 } }),
        "invalid lines counts",
      ],
      ["covered > total", makeCov({ lines: { total: 10, covered: 11, skipped: 0, pct: 110 } }), "invalid lines counts"],
      [
        "skipped non-zero",
        makeCov({ lines: { total: 10, covered: 9, skipped: 1, pct: 90 } }),
        "skipped lines counts are forbidden",
      ],
      [
        "pct drift > 0.01",
        makeCov({ lines: { total: 10, covered: 9, skipped: 0, pct: 90.02 } }),
        "pct disagrees with totals",
      ],
      ["below 90% floor", makeCov({ lines: { total: 10, covered: 8, skipped: 0, pct: 80 } }), "is below 90%"],
    ] as [string, Json, string][]) {
      const rec = makeReceipt("x64");
      rec.coverage = covObj;
      const res = await runScenario({ receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": rec } });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
    }
  });

  test("validates behaviorReplay, refactorReplay, and quality ratchet/survivor boundaries", async () => {
    // Behavior replay, refactor replay, and quality ratchet/criticalSurvivors pass & fail boundaries
    for (const candSha of [H, M]) {
      const passReplay = makeReceipt("x64");
      passReplay.behaviorReplay = {
        baseSha: B,
        candidateSha: candSha,
        tests: ["test/app.test.ts"],
        testInputsHash: "a".repeat(64),
        baseOutcome: { status: "feature-red" },
        candidateOutcome: { status: "pass" },
      };
      passReplay.refactorReplay = {
        baseSha: B,
        candidateSha: candSha,
        commits: [{ sha: H, status: "pass" }],
      };
      passReplay.quality = { ratchetOk: true, criticalSurvivors: candSha === H ? 0 : "2" };
      const res = await runScenario({
        receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": passReplay },
      });
      expect(res.stderr, candSha).toBe("");
      expect(res.code, candSha).toBe(0);
    }

    const validBehavior = {
      baseSha: B,
      candidateSha: H,
      tests: ["test/app.test.ts"],
      testInputsHash: "a".repeat(64),
      baseOutcome: { status: "feature-red" },
      candidateOutcome: { status: "pass" },
    };
    for (const [label, patch, expected] of [
      ["behavior non-object", { behaviorReplay: "fake" }, "behaviorReplay"],
      ["behavior bad baseSha", { behaviorReplay: { ...validBehavior, baseSha: "0".repeat(40) } }, "behaviorReplay"],
      [
        "behavior bad candidateSha",
        { behaviorReplay: { ...validBehavior, candidateSha: "0".repeat(40) } },
        "behaviorReplay",
      ],
      ["behavior empty tests", { behaviorReplay: { ...validBehavior, tests: [] } }, "behaviorReplay"],
      ["behavior bad tests", { behaviorReplay: { ...validBehavior, tests: [123] } }, "behaviorReplay"],
      ["behavior missing hash", { behaviorReplay: { ...validBehavior, testInputsHash: undefined } }, "behaviorReplay"],
      ["behavior invalid hash", { behaviorReplay: { ...validBehavior, testInputsHash: "short" } }, "behaviorReplay"],
      [
        "behavior bad baseOutcome",
        { behaviorReplay: { ...validBehavior, baseOutcome: { status: "pass" } } },
        "behaviorReplay",
      ],
      [
        "behavior bad candOutcome",
        { behaviorReplay: { ...validBehavior, candidateOutcome: { status: "fail" } } },
        "behaviorReplay",
      ],
      ["behavior null baseOutcome", { behaviorReplay: { ...validBehavior, baseOutcome: null } }, "behaviorReplay"],
      ["behavior null candOutcome", { behaviorReplay: { ...validBehavior, candidateOutcome: null } }, "behaviorReplay"],
      ["refactor non-object", { refactorReplay: "fake" }, "refactorReplay"],
      [
        "refactor bad baseSha",
        { refactorReplay: { baseSha: "0".repeat(40), candidateSha: H, commits: [{ sha: H, status: "pass" }] } },
        "refactorReplay",
      ],
      [
        "refactor bad candidateSha",
        { refactorReplay: { baseSha: B, candidateSha: "0".repeat(40), commits: [{ sha: H, status: "pass" }] } },
        "refactorReplay",
      ],
      ["refactor empty commits", { refactorReplay: { baseSha: B, candidateSha: H, commits: [] } }, "refactorReplay"],
      [
        "refactor invalid commit sha",
        { refactorReplay: { baseSha: B, candidateSha: H, commits: [{ sha: "not-a-sha", status: "pass" }] } },
        "refactorReplay",
      ],
      [
        "refactor array commit sha",
        { refactorReplay: { baseSha: B, candidateSha: H, commits: [{ sha: [H], status: "pass" }] } },
        "refactorReplay",
      ],
      [
        "refactor missing commit sha",
        { refactorReplay: { baseSha: B, candidateSha: H, commits: [{ status: "pass" }] } },
        "refactorReplay",
      ],
      [
        "refactor partial failing commit",
        {
          refactorReplay: {
            baseSha: B,
            candidateSha: H,
            commits: [
              { sha: H, status: "pass" },
              { sha: B, status: "fail" },
            ],
          },
        },
        "refactorReplay",
      ],
      ["refactor null commit", { refactorReplay: { baseSha: B, candidateSha: H, commits: [null] } }, "refactorReplay"],
      ["quality criticalSurvivors > 0", { quality: { ratchetOk: true, criticalSurvivors: 2 } }, "2 critical survivors"],
    ] as [string, Json, string][]) {
      const rec = makeReceipt("x64");
      Object.assign(rec, patch);
      const res = await runScenario({ receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": rec } });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
    }
  });

  test("validates runtimeIdentity policy parsing, source URI edge cases, compiled hashes, and all masquerade flags", async () => {
    // Missing deno block / empty deno / missing tools / invalid digest & binary entries
    const noDenoAssets = baseToolAssets();
    delete noDenoAssets.deno;
    expect((await runScenario({ toolAssets: noDenoAssets })).stderr).toContain("missing deno version");

    const emptyDenoAssets = baseToolAssets();
    emptyDenoAssets.deno = {};
    expect((await runScenario({ toolAssets: emptyDenoAssets })).stderr).toContain("missing deno version");

    const noToolsBs = baseBootstrap();
    delete noToolsBs.tools;
    expect((await runScenario({ bootstrap: noToolsBs })).stderr).toContain(
      "missing deno version or node tool-host pin",
    );

    const badBinaryAssets = baseToolAssets();
    ((badBinaryAssets.deno as Json)["linux-x64"] as Json).binarySha256 = "not-hex";
    expect((await runScenario({ toolAssets: badBinaryAssets })).stderr).toContain("no pinned deno binary digest");

    const missingBinaryAssets = baseToolAssets();
    delete ((missingBinaryAssets.deno as Json)["linux-x64"] as Json).binarySha256;
    expect((await runScenario({ toolAssets: missingBinaryAssets })).stderr).toContain("no pinned deno binary digest");

    const defaultEntryAssets = baseToolAssets();
    delete (defaultEntryAssets.deno as Json).entrypoint;
    const bareMainRec = makeReceipt("x64");
    (bareMainRec.runtimeIdentity as Json).mainModule = "src/main.ts";
    (bareMainRec.runtimeIdentity as Json).grantClaims = ["read"];
    const macQueryRec = makeReceipt("mac");
    (macQueryRec.runtimeIdentity as Json).mainModule = "file:///repo/src/main.ts?v=1";
    const rtFlexibleOk = await runScenario({
      toolAssets: defaultEntryAssets,
      receipts: { "gates-darwin-arm64": macQueryRec, "gates-linux-x64": bareMainRec },
    });
    expect(rtFlexibleOk.stderr).toBe("");
    expect(rtFlexibleOk.code).toBe(0);

    // Finding 7(d): ANY malformed deno.digests entry alongside valid entries MUST fail closed
    for (const [label, badDigest] of [
      ["null digest", null],
      ["empty name", { name: "", sha256: "a".repeat(64) }],
      ["missing sha256", { name: "extra" }],
      ["invalid sha256", { name: "extra", sha256: "INVALID" }],
    ] as [string, unknown][]) {
      const badDigestAssets = baseToolAssets();
      ((badDigestAssets.deno as Json).digests as unknown[]).push(badDigest);
      const res = await runScenario({ toolAssets: badDigestAssets });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain("invalid deno.digests entry");
    }
  });

  test("rejects missing or invalid compiled provenance hashes in tool-assets.json", async () => {
    // Missing denort, missing superman approval, or invalid/missing compiled hashes reject compiled form
    for (const [label, mutate] of [
      [
        "missing denort section",
        (ta: Json) => {
          delete ta.denort;
        },
      ],
      [
        "superman missing approval",
        (ta: Json) => {
          delete (ta.superman as Json).approval;
        },
      ],
      [
        "denort missing approval",
        (ta: Json) => {
          delete (ta.denort as Json).approval;
        },
      ],
      [
        "bad denort binarySha256",
        (ta: Json) => {
          ((ta.denort as Json)["linux-x64"] as Json).binarySha256 = "not-hex";
        },
      ],
      [
        "bad superman binarySha256",
        (ta: Json) => {
          ((ta.superman as Json)["linux-x64"] as Json).binarySha256 = "not-hex";
        },
      ],
      [
        "missing buildRecipeSha256",
        (ta: Json) => {
          delete ((ta.superman as Json)["linux-x64"] as Json).buildRecipeSha256;
        },
      ],
      [
        "bad buildRecipeSha256",
        (ta: Json) => {
          ((ta.superman as Json)["linux-x64"] as Json).buildRecipeSha256 = "not-hex";
        },
      ],
    ] as [string, (ta: Json) => void][]) {
      const ta = baseToolAssets();
      ta.denort = {
        version: "2.9.8",
        status: "accepted",
        approval: "gate1",
        "linux-x64": {
          url: "https://github.com/denoland/deno/releases/download/v2.9.8/denort-x86_64-unknown-linux-gnu.zip",
          sha256: "1".repeat(64),
          binarySha256: "1".repeat(64),
        },
      };
      ta.superman = {
        version: "0.1.0",
        status: "accepted",
        approval: "gate1",
        "linux-x64": {
          url: "https://github.com/r3dlex/superman/releases/download/v0.1.0/superman-linux-x64.tar.gz",
          sha256: "2".repeat(64),
          binarySha256: "2".repeat(64),
          buildRecipeSha256: "3".repeat(64),
        },
      };
      mutate(ta);
      const compiledRec = makeReceipt("x64");
      const rt = compiledRec.runtimeIdentity as Json;
      rt.form = "compiled";
      rt.standalone = true;
      rt.executableSha256 = "2".repeat(64);
      delete rt.v8;
      delete rt.typescript;
      rt.compiledProvenance = {
        compilerVersion: "2.9.8",
        denortSha256: "1".repeat(64),
        artifactSha256: "2".repeat(64),
        buildRecipeSha256: "3".repeat(64),
        measuredSourceSha: M,
        nativeConformance: "pass",
      };
      const res = await runScenario({
        toolAssets: ta,
        receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": compiledRec },
      });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain("compiled runtime form is not admitted");
    }
  });

  test("rejects all runtime masquerade, grant-claim, and nodeHost shim synonyms", async () => {
    // All masquerade/claim/nodeHost synonym flags + file://execPath + missing digests
    const synonymCases: [string, (rt: Json) => void, string][] = [
      [
        "candidateOnly",
        (rt: Json) => {
          rt.candidateOnly = true;
        },
        "candidate-only",
      ],
      [
        "labelOnly",
        (rt: Json) => {
          rt.labelOnly = true;
        },
        "label-only",
      ],
      [
        "historicalNodeEvidence",
        (rt: Json) => {
          rt.historicalNodeEvidence = true;
        },
        "historical Node",
      ],
      [
        "evidenceKind historical-node",
        (rt: Json) => {
          rt.evidenceKind = "historical-node";
        },
        "historical Node",
      ],
      [
        "evidenceKind sup-005-bounded-fixture",
        (rt: Json) => {
          rt.evidenceKind = "sup-005-bounded-fixture";
        },
        "SUP-005",
      ],
      [
        "verifiedBy node-compat-label",
        (rt: Json) => {
          rt.verifiedBy = "node-compat-label";
        },
        "Node-compatible labels",
      ],
      [
        "claimsCredentialSeparation",
        (rt: Json) => {
          rt.claimsCredentialSeparation = true;
        },
        "credential separation",
      ],
      [
        "claimsExactHeadApproval",
        (rt: Json) => {
          rt.claimsExactHeadApproval = true;
        },
        "exact-head approval",
      ],
      [
        "mainModule === file://execPath",
        (rt: Json) => {
          rt.mainModule = `file://${String(rt.execPath)}`;
        },
        "cannot equal execPath",
      ],
      [
        "nodeHost.shim",
        (rt: Json) => {
          (rt.nodeHost as Json).shim = true;
        },
        "deno shim",
      ],
      [
        "nodeHost.isDenoCompat",
        (rt: Json) => {
          (rt.nodeHost as Json).isDenoCompat = true;
        },
        "deno shim",
      ],
      [
        "missing digests object",
        (rt: Json) => {
          delete rt.digests;
        },
        "runtime digest",
      ],
    ];
    for (const [label, mutate, expected] of synonymCases) {
      const rec = makeReceipt("x64");
      mutate(rec.runtimeIdentity as Json);
      const res = await runScenario({ receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": rec } });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
    }
  });

  test("enforces Round-2 adversarial fixes: deferred ci / in-budget g6-slow, coverage inventories, runnerEnvironment/tools/profile routing, runtime schemes/flags/standalone/grantClaims/Polish-4, and G9 required replay", async () => {
    // Finding 1: real deferred ci (satisfiesFullBar: false) + g6-slow pass succeeds; in-budget ci + g6-slow reasoned n/a succeeds; bad satisfiesFullBar & bad g6-slow quality fail
    const cfgSlow = JSON.parse(validConfig) as Json;
    ((cfgSlow.forge as Json).requiredChecks as Json[]).push({
      workflow: WORKFLOW,
      job: "g6-slow",
      app: "github-actions",
    });
    const slowProfiles = baseProfiles();
    (slowProfiles.profiles as Json[]).push({
      ...(slowProfiles.profiles as Json[])[1],
      id: "linux-x64-slow",
      jobs: ["g6-slow"],
      profileHash: PROFILE_HASH_SLOW,
    });
    const slowJobs = [...defaultJobs(), { ...defaultJobs()[1], id: 9002, name: "g6-slow" }];
    const slowArtifacts = [
      ...defaultArtifacts(),
      { id: 7, name: "g6-slow", expired: false, created_at: "2026-12-04T10:22:00Z" },
    ];
    const makeSlowRec = (g6: Json, extra: Json = {}): Json => {
      const r = makeReceipt("x64");
      r.feedback = "scoped";
      r.satisfiesFullBar = false;
      r.verdict = "partial-feedback";
      r.scope = ["G6"];
      r.results = [g6];
      delete r.behaviorReplay;
      r.executionIdentity = {
        ...(r.executionIdentity as Json),
        profileId: "linux-x64-slow",
        profileHash: PROFILE_HASH_SLOW,
        job: "g6-slow",
      };
      return { ...r, ...extra };
    };

    // 1(a) Real deferred ci (satisfiesFullBar: false) + passing g6-slow -> PASS
    const realDeferredX64 = makeReceipt("x64");
    realDeferredX64.verdict = "deferred";
    realDeferredX64.satisfiesFullBar = false;
    realDeferredX64.results = (realDeferredX64.results as Json[]).map((r: Json) =>
      r.gate === "G6" ? { gate: "G6", status: "deferred", reason: "slow lane" } : r,
    );
    const deferredOk = await runScenario({
      configText: JSON.stringify(cfgSlow),
      profiles: slowProfiles,
      jobs: slowJobs,
      artifacts: slowArtifacts,
      receipts: {
        "gates-darwin-arm64": makeReceipt("mac"),
        "gates-linux-x64": realDeferredX64,
        "g6-slow": makeSlowRec({ gate: "G6", status: "pass" }),
      },
    });
    expect(deferredOk.stderr).toBe("");
    expect(deferredOk.code).toBe(0);

    // 1(b) Ordinary in-budget ci (G6: pass) + g6-slow (G6: n/a with reason) -> PASS
    const inBudgetOk = await runScenario({
      configText: JSON.stringify(cfgSlow),
      profiles: slowProfiles,
      jobs: slowJobs,
      artifacts: slowArtifacts,
      receipts: {
        "gates-darwin-arm64": makeReceipt("mac"),
        "gates-linux-x64": makeReceipt("x64"),
        "g6-slow": makeSlowRec({ gate: "G6", status: "n/a", reason: "within fast-lane budget" }),
      },
    });
    expect(inBudgetOk.stderr).toBe("");
    expect(inBudgetOk.code).toBe(0);

    // 1(c) g6-slow with failed quality ratchet and critical survivors -> FAIL
    const badSlowQuality = await runScenario({
      configText: JSON.stringify(cfgSlow),
      profiles: slowProfiles,
      jobs: slowJobs,
      artifacts: slowArtifacts,
      receipts: {
        "gates-darwin-arm64": makeReceipt("mac"),
        "gates-linux-x64": realDeferredX64,
        "g6-slow": makeSlowRec({ gate: "G6", status: "pass" }, { quality: { ratchetOk: false, criticalSurvivors: 3 } }),
      },
    });
    expect(badSlowQuality.code).toBe(1);
    expect(badSlowQuality.stderr).toContain("reports failed quality ratchet");
    expect(badSlowQuality.stderr).toContain("reports 3 critical survivors");

    // 1(d) satisfiesFullBar === false/undefined without valid G6 deferral -> FAIL
    for (const [label, mutate] of [
      [
        "omitted satisfiesFullBar on pass",
        (r: Json) => {
          delete r.satisfiesFullBar;
        },
      ],
      [
        "verdict pass with satisfiesFullBar false and G6 deferred",
        (r: Json) => {
          r.verdict = "pass";
          r.satisfiesFullBar = false;
          r.results = (r.results as Json[]).map((g: Json) =>
            g.gate === "G6" ? { gate: "G6", status: "deferred", reason: "slow" } : g,
          );
        },
      ],
      [
        "verdict deferred with G1 deferred instead of G6",
        (r: Json) => {
          r.verdict = "deferred";
          r.satisfiesFullBar = false;
          r.results = (r.results as Json[]).map((g: Json) =>
            g.gate === "G1" ? { gate: "G1", status: "deferred", reason: "bad" } : g,
          );
        },
      ],
      [
        "verdict deferred with G6 pass (not deferred)",
        (r: Json) => {
          r.verdict = "deferred";
          r.satisfiesFullBar = false;
        },
      ],
    ] as [string, (r: Json) => void][]) {
      const rec = makeReceipt("x64");
      mutate(rec);
      const res = await runScenario({ receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": rec } });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain("must report full CI feedback satisfying the full bar");
    }

    // Finding 2: exact 1:1 declared inventories, duplicate/unexpected/cross-inventory files, and 0/0 non-empty prohibition
    const fullCovPolicy: Json = {
      version: 1,
      target: 100,
      minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
      inventories: { node: ["scripts/**/*.ts"], product: ["src/**/*.ts"], deno: [".superman/deno-bootstrap/**/*.ts"] },
      exclude: [],
    };
    const mkTotals = (linesTotal = 10, stmtsTotal = 10): Json => ({
      lines: { total: linesTotal, covered: linesTotal, skipped: 0, pct: 100 },
      statements: { total: stmtsTotal, covered: stmtsTotal, skipped: 0, pct: 100 },
      branches: { total: 10, covered: 10, skipped: 0, pct: 100 },
      functions: { total: 10, covered: 10, skipped: 0, pct: 100 },
    });
    const fullCovObj: Json = {
      reusedFiles: 0,
      inventories: [
        { name: "node", expectedFiles: ["scripts/a.ts"], reportedFiles: ["scripts/a.ts"], totals: mkTotals(10, 0) },
        { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: mkTotals(0, 10) },
        { name: "deno", expectedFiles: [], reportedFiles: [], totals: mkTotals(0, 0) },
      ],
    };
    const macFullCov = makeReceipt("mac");
    macFullCov.coverage = fullCovObj;
    const x64FullCov = makeReceipt("x64");
    x64FullCov.coverage = fullCovObj;
    const fullCovOk = await runScenario({
      coveragePolicy: fullCovPolicy,
      receipts: { "gates-darwin-arm64": macFullCov, "gates-linux-x64": x64FullCov },
    });
    expect(fullCovOk.stderr).toBe("");
    expect(fullCovOk.code).toBe(0);

    for (const [label, covObj, expected] of [
      [
        "omitted declared inventories",
        {
          reusedFiles: 0,
          inventories: [
            { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: mkTotals() },
          ],
        },
        "omitted declared inventory deno",
      ],
      [
        "undeclared inventory",
        {
          reusedFiles: 0,
          inventories: [
            ...(fullCovObj.inventories as Json[]),
            { name: "bogus-empty", expectedFiles: [], reportedFiles: [], totals: mkTotals(0, 0) },
          ],
        },
        "reported undeclared inventory bogus-empty",
      ],
      [
        "duplicate inventory",
        {
          reusedFiles: 0,
          inventories: [
            ...(fullCovObj.inventories as Json[]),
            { name: "product", expectedFiles: ["src/b.ts"], reportedFiles: ["src/b.ts"], totals: mkTotals() },
          ],
        },
        "duplicate inventory product",
      ],
      [
        "duplicate reported file",
        {
          reusedFiles: 0,
          inventories: [
            {
              name: "node",
              expectedFiles: ["scripts/a.ts"],
              reportedFiles: ["scripts/a.ts", "scripts/a.ts"],
              totals: mkTotals(),
            },
            { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: mkTotals() },
            { name: "deno", expectedFiles: ["d/a.ts"], reportedFiles: ["d/a.ts"], totals: mkTotals() },
          ],
        },
        "duplicate reported file scripts/a.ts",
      ],
      [
        "unexpected reported file",
        {
          reusedFiles: 0,
          inventories: [
            {
              name: "node",
              expectedFiles: ["scripts/a.ts"],
              reportedFiles: ["scripts/a.ts", "scripts/extra.ts"],
              totals: mkTotals(),
            },
            { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: mkTotals() },
            { name: "deno", expectedFiles: ["d/a.ts"], reportedFiles: ["d/a.ts"], totals: mkTotals() },
          ],
        },
        "unexpected reported file scripts/extra.ts",
      ],
      [
        "duplicate file across inventories",
        {
          reusedFiles: 0,
          inventories: [
            { name: "node", expectedFiles: ["src/shared.ts"], reportedFiles: ["src/shared.ts"], totals: mkTotals() },
            { name: "product", expectedFiles: ["src/shared.ts"], reportedFiles: ["src/shared.ts"], totals: mkTotals() },
            { name: "deno", expectedFiles: ["d/a.ts"], reportedFiles: ["d/a.ts"], totals: mkTotals() },
          ],
        },
        "duplicate file across inventories: src/shared.ts",
      ],
      [
        "fabricated 0/0 on non-empty inventory",
        {
          reusedFiles: 0,
          inventories: [
            { name: "node", expectedFiles: ["scripts/a.ts"], reportedFiles: ["scripts/a.ts"], totals: mkTotals(0, 0) },
            { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: mkTotals() },
            { name: "deno", expectedFiles: ["d/a.ts"], reportedFiles: ["d/a.ts"], totals: mkTotals() },
          ],
        },
        "non-empty inventory cannot report 0 lines and 0 statements",
      ],
      [
        "0 lines with null statements on non-empty inventory",
        {
          reusedFiles: 0,
          inventories: [
            {
              name: "node",
              expectedFiles: ["scripts/a.ts"],
              reportedFiles: ["scripts/a.ts"],
              totals: { ...mkTotals(0, 10), statements: null },
            },
            { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: mkTotals() },
            { name: "deno", expectedFiles: ["d/a.ts"], reportedFiles: ["d/a.ts"], totals: mkTotals() },
          ],
        },
        "invalid statements counts",
      ],
    ] as [string, Json, string][]) {
      const badX64 = makeReceipt("x64");
      badX64.coverage = covObj;
      const res = await runScenario({
        coveragePolicy: fullCovPolicy,
        receipts: { "gates-darwin-arm64": macFullCov, "gates-linux-x64": badX64 },
      });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
    }

    // Finding 6: runnerEnvironment, hosted runner names, missing receipt.tools / missing pinned tools, invalid bootstrap tool pin, and unavailable sibling profile
    const selfHostedEnvRec = makeReceipt("x64");
    (selfHostedEnvRec.executionIdentity as Json).runnerEnvironment = "self-hosted";
    const selfHostedOk = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": selfHostedEnvRec },
    });
    expect(selfHostedOk.stderr).toBe("");
    expect(selfHostedOk.code).toBe(0);

    const hostedEnvRec = makeReceipt("x64");
    (hostedEnvRec.executionIdentity as Json).runnerEnvironment = "github-hosted";
    const hostedEnvFail = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": hostedEnvRec },
    });
    expect(hostedEnvFail.code).toBe(1);
    expect(hostedEnvFail.stderr).toContain("runnerEnvironment github-hosted is not self-hosted");

    for (const hostedName of ["GitHub Actions 2", "Hosted Agent 1"]) {
      const hostedProfiles = baseProfiles();
      ((hostedProfiles.profiles as Json[])[1].approvedRunners as Json[]).push({ id: 102, name: hostedName });
      const hostedJobs = defaultJobs();
      hostedJobs[1].runner_name = hostedName;
      const hostedRec = makeReceipt("x64");
      (hostedRec.executionIdentity as Json).runnerName = hostedName;
      const res = await runScenario({
        profiles: hostedProfiles,
        jobs: hostedJobs,
        receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": hostedRec },
      });
      expect(res.code, hostedName).toBe(1);
      expect(res.stderr, hostedName).toContain(`ran on hosted runner ${hostedName}`);
    }

    // Missing receipt.tools, empty tools, missing trivy on G11-local leg, wrong trivy on delegated mac leg, missing biome on mac leg, invalid bootstrap tool pin
    const noToolsRec = makeReceipt("x64");
    delete noToolsRec.tools;
    expect(
      (await runScenario({ receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": noToolsRec } }))
        .stderr,
    ).toContain("receipt is missing required tools versions");

    const missingTrivyX64 = makeReceipt("x64");
    delete (missingTrivyX64.tools as Json).trivy;
    expect(
      (
        await runScenario({
          receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": missingTrivyX64 },
        })
      ).stderr,
    ).toContain("missing or invalid tool version for trivy");

    const wrongTrivyMac = makeReceipt("mac");
    (wrongTrivyMac.tools as Json).trivy = "0.0.1";
    expect(
      (await runScenario({ receipts: { "gates-darwin-arm64": wrongTrivyMac, "gates-linux-x64": makeReceipt("x64") } }))
        .stderr,
    ).toContain("tool trivy version 0.0.1 disagrees");

    const missingBiomeMac = makeReceipt("mac");
    delete (missingBiomeMac.tools as Json).biome;
    expect(
      (
        await runScenario({
          receipts: { "gates-darwin-arm64": missingBiomeMac, "gates-linux-x64": makeReceipt("x64") },
        })
      ).stderr,
    ).toContain("missing or invalid tool version for biome");

    const badPinBs = baseBootstrap();
    (badPinBs.tools as Json).customTool = "";
    expect((await runScenario({ bootstrap: badPinBs })).stderr).toContain(
      "bootstrap.json has invalid tool pin for customTool",
    );

    // 6(c): unavailable Profile B (g6-slow, available: false) sharing (linux-x64, runnerGroup, runsOn) with available Profile A MUST fail!
    const unavailSlowProfiles = baseProfiles();
    (unavailSlowProfiles.profiles as Json[]).push({
      ...(unavailSlowProfiles.profiles as Json[])[1],
      id: "linux-x64-slow",
      jobs: ["g6-slow"],
      available: false,
      profileHash: PROFILE_HASH_SLOW,
    });
    const unavailSlowRes = await runScenario({
      configText: JSON.stringify(cfgSlow),
      profiles: unavailSlowProfiles,
      jobs: slowJobs,
      artifacts: slowArtifacts,
      receipts: {
        "gates-darwin-arm64": makeReceipt("mac"),
        "gates-linux-x64": makeReceipt("x64"),
        "g6-slow": makeSlowRec({ gate: "G6", status: "n/a", reason: "within fast-lane budget" }),
      },
    });
    expect(unavailSlowRes.code).toBe(1);
    expect(unavailSlowRes.stderr).toContain("g6-slow");
    expect(unavailSlowRes.stderr).toContain("unavailable");

    // Finding 7 + Polish 4: omitted launchFlags, non-file URI schemes (npm:, jsr:, data:, file:/), omitted standalone, non-array grantClaims, and bad-profile + host:"node"
    for (const [label, mutateRt, expected] of [
      [
        "omitted launchFlags",
        (rt: Json) => {
          delete rt.launchFlags;
        },
        "launchFlags must be a string array",
      ],
      [
        "npm: mainModule scheme",
        (rt: Json) => {
          rt.mainModule = "npm:evil-pkg/src/main.ts";
        },
        "not a source file",
      ],
      [
        "jsr: mainModule scheme",
        (rt: Json) => {
          rt.mainModule = "jsr:@evil/pkg/src/main.ts";
        },
        "not a source file",
      ],
      [
        "data: mainModule scheme",
        (rt: Json) => {
          rt.mainModule = "data:text/plain,src/main.ts";
        },
        "not a source file",
      ],
      [
        "single-slash file: scheme",
        (rt: Json) => {
          rt.mainModule = "file:/repo/src/main.ts";
        },
        "not a source file",
      ],
      [
        "omitted standalone on source form",
        (rt: Json) => {
          delete rt.standalone;
        },
        "source form requires standalone=false",
      ],
      [
        "non-array grantClaims string",
        (rt: Json) => {
          rt.grantClaims = "sandbox";
        },
        "grantClaims must be a string array",
      ],
    ] as [string, (rt: Json) => void, string][]) {
      const rec = makeReceipt("x64");
      mutateRt(rec.runtimeIdentity as Json);
      const res = await runScenario({ receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": rec } });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
    }

    // Polish 4: unknown profile + host:"node" MUST fail BOTH execution identities AND §5.10 runtime identities
    const badProfAndNode = makeReceipt("x64");
    (badProfAndNode.executionIdentity as Json).profileId = "unknown-profile";
    (badProfAndNode.runtimeIdentity as Json).host = "node";
    const polish4Fail = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": badProfAndNode },
    });
    expect(polish4Fail.code).toBe(1);
    expect(polish4Fail.stderr).toContain("uses unknown or unapproved profile");
    expect(polish4Fail.stderr).toContain("actual runtime host is node, expected deno");
    const polish4Receipt = JSON.parse(readFileSync(polish4Fail.receipt as string, "utf8")) as {
      results: { gate: string; status: string }[];
    };
    expect(polish4Receipt.results.find((r) => r.gate === "§5.10 runtime identities")?.status).toBe("fail");

    // Polish 4 (valid runtime on unknown profile still passes §5.10 runtime identities rather than crashing on undefined platform)
    const badProfValidRt = makeReceipt("x64");
    (badProfValidRt.executionIdentity as Json).profileId = "unknown-profile";
    const polish4ValidRt = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": badProfValidRt },
    });
    expect(polish4ValidRt.code).toBe(1);
    const polish4ValidRtReceipt = JSON.parse(readFileSync(polish4ValidRt.receipt as string, "utf8")) as {
      results: { gate: string; status: string }[];
    };
    expect(polish4ValidRtReceipt.results.find((r) => r.gate === "§5.10 runtime identities")?.status).toBe("pass");

    // Finding 8: behavior & refactor tickets require behaviorReplay / refactorReplay when G9 is pass
    const missingBehaviorRec = makeReceipt("x64");
    delete missingBehaviorRec.behaviorReplay;
    const missingBehaviorRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": missingBehaviorRec },
    });
    expect(missingBehaviorRes.code).toBe(1);
    expect(missingBehaviorRes.stderr).toContain("G9 passed for behavior ticket without behaviorReplay evidence");

    // Behavior ticket with G9 fail and omitted behaviorReplay does NOT emit spurious "G9 passed for behavior ticket"
    const g9FailNoReplay = makeReceipt("x64");
    delete g9FailNoReplay.behaviorReplay;
    g9FailNoReplay.results = (g9FailNoReplay.results as Json[]).map((g: Json) =>
      g.gate === "G9" ? { gate: "G9", status: "fail", reason: "replay failed" } : g,
    );
    const g9FailRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": g9FailNoReplay },
    });
    expect(g9FailRes.code).toBe(1);
    expect(g9FailRes.stderr).not.toContain("G9 passed for behavior ticket");

    // Refactor ticket with G9 pass: passes with valid refactorReplay, fails when refactorReplay omitted
    const refactorMac = makeReceipt("mac");
    const refactorX64 = makeReceipt("x64");
    for (const r of [refactorMac, refactorX64]) {
      delete r.behaviorReplay;
      r.refactorReplay = { baseSha: B, candidateSha: M, commits: [{ sha: H, status: "pass" }] };
    }
    const refactorOk = await runScenario({
      ticketKind: "refactor",
      receipts: { "gates-darwin-arm64": refactorMac, "gates-linux-x64": refactorX64 },
    });
    expect(refactorOk.stderr).toBe("");
    expect(refactorOk.code).toBe(0);

    const refactorMissing = makeReceipt("x64");
    delete refactorMissing.behaviorReplay;
    const refactorMissingRes = await runScenario({
      ticketKind: "refactor",
      receipts: { "gates-darwin-arm64": refactorMac, "gates-linux-x64": refactorMissing },
    });
    expect(refactorMissingRes.code).toBe(1);
    expect(refactorMissingRes.stderr).toContain("G9 passed for refactor ticket without refactorReplay evidence");
    // Finding 10 (producer/consumer contract alignment):
    // 1. Live macOS `gate ci` emits `executionIdentity.leg = "darwin-arm64"` with `platform = "macos-arm64"`,
    //    and real `.superman/ci/bootstrap.json` declares `darwin-arm64` in declarations, ruleDeclarations, and delegations.
    const darwinBootstrap = baseBootstrap();
    darwinBootstrap.declarations = [
      { gate: "G12", stage: "ci", leg: "darwin-arm64", status: "unarmed", reason: "wiki unarmed until ticket 28" },
      { gate: "G12", stage: "ci", leg: "linux-x64", status: "unarmed", reason: "wiki unarmed until ticket 28" },
    ];
    darwinBootstrap.ruleDeclarations = [
      { rule: "SUP-007", stage: "ci", leg: "darwin-arm64", reason: "no trivyignore" },
    ];
    darwinBootstrap.delegations = {
      G11: {
        ci: {
          "darwin-arm64": { delegatedTo: "linux-x64", reason: "G11 delegated from darwin-arm64 to linux-x64" },
        },
      },
    };
    const darwinMacRec = makeReceipt("mac");
    (darwinMacRec.executionIdentity as Json).leg = "darwin-arm64";
    (darwinMacRec.scope as string[]).push("G12");
    (darwinMacRec.results as Json[]).push({ gate: "G12", status: "unarmed", reason: "wiki unarmed until ticket 28" });
    darwinMacRec.unarmed = [{ rule: "SUP-007", reason: "no trivyignore" }];
    const darwinX64Rec = makeReceipt("x64");
    (darwinX64Rec.scope as string[]).push("G12");
    (darwinX64Rec.results as Json[]).push({ gate: "G12", status: "unarmed", reason: "wiki unarmed until ticket 28" });
    const darwinOk = await runScenario({
      bootstrap: darwinBootstrap,
      receipts: { "gates-darwin-arm64": darwinMacRec, "gates-linux-x64": darwinX64Rec },
    });
    expect(darwinOk.stderr).toBe("");
    expect(darwinOk.code).toBe(0);

    // Mismatched leg (e.g. linux-arm64 on macos-arm64 profile) is still strictly rejected.
    const badMacLeg = makeReceipt("mac");
    (badMacLeg.executionIdentity as Json).leg = "linux-arm64";
    const badMacLegRes = await runScenario({
      receipts: { "gates-darwin-arm64": badMacLeg, "gates-linux-x64": makeReceipt("x64") },
    });
    expect(badMacLegRes.code).toBe(1);
    expect(badMacLegRes.stderr).toContain("platform/os/arch disagrees");

    // 2. runtimeIdentity accepts `version` when `denoVersion` is omitted, accepts matching pair, and rejects conflicting pair.
    const versionOnlyRec = makeReceipt("x64");
    delete (versionOnlyRec.runtimeIdentity as Json).denoVersion;
    (versionOnlyRec.runtimeIdentity as Json).version = "2.9.8";
    const versionOnlyOk = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": versionOnlyRec },
    });
    expect(versionOnlyOk.stderr).toBe("");
    expect(versionOnlyOk.code).toBe(0);

    const matchingPairRec = makeReceipt("x64");
    (matchingPairRec.runtimeIdentity as Json).version = "2.9.8";
    const matchingPairOk = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": matchingPairRec },
    });
    expect(matchingPairOk.stderr).toBe("");
    expect(matchingPairOk.code).toBe(0);

    const conflictPairRec = makeReceipt("x64");
    (conflictPairRec.runtimeIdentity as Json).version = "2.9.7";
    const conflictPairRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": conflictPairRec },
    });
    expect(conflictPairRes.code).toBe(1);
    expect(conflictPairRes.stderr).toContain("denoVersion 2.9.8 disagrees with version 2.9.7");

    const badVersionOnlyRec = makeReceipt("x64");
    delete (badVersionOnlyRec.runtimeIdentity as Json).denoVersion;
    (badVersionOnlyRec.runtimeIdentity as Json).version = "2.9.7";
    const badVersionOnlyRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": badVersionOnlyRec },
    });
    expect(badVersionOnlyRes.code).toBe(1);
    expect(badVersionOnlyRes.stderr).toContain("deno version is 2.9.7, expected 2.9.8");

    // 3. Shared type guards reject coercible non-string values (array/number).
    expect(isSha256Hex(["a".repeat(64)])).toBe(false);
    expect(isCommitSha(["a".repeat(40)])).toBe(false);
    expect(isValidIso(2026)).toBe(false);
  });
});
