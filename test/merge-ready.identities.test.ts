import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { run as cliRun } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import { partitionMutationBlobs } from "../src/gates/mutationShard.ts";
import type { TicketKind } from "../src/gates/pathPolicy.ts";
import * as qualityAccounting from "../src/mergeReady/qualityAccounting.ts";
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
const SHARD_CRITICAL_IDS = [
  "critical-0",
  "critical-1",
  "critical-2",
  "critical-3",
  "critical-4",
  "critical-5",
  "critical-6",
  "critical-7",
];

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
    quality: {
      mutation: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        critical: SHARD_CRITICAL_IDS.map((id) => ({
          id,
          module: "src/app.ts",
          case: "test/app.test.ts",
          runner: "vitest",
        })),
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
  ticketKind?: TicketKind;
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
  baseFilesPatch?: Record<string, string | null>;
  headFilesPatch?: Record<string, string | null>;
  headTreeModes?: Record<string, string>;
  trees?: Record<string, Json>;
  contentsOverrides?: Record<string, Json>;
  contentFailures?: Record<string, { stdout: string; stderr?: string; code: number }>;
  mergeBaseSha?: string;
  mergeBaseFailure?: boolean;
  compareRaw?: Json;
  headTreeFailOnCall?: number;
  headTreeCallOverrides?: Record<number, unknown>;
  callLog?: string[];
  runAttempt?: number;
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
  for (const [path, text] of Object.entries(scenario.baseFilesPatch ?? {})) {
    if (text === null) delete baseFiles[path];
    else baseFiles[path] = text;
  }
  const headFiles: Record<string, string> = {
    ...baseFiles,
    "src/app.ts": "export const x = 2;\n",
    "wiki/guide.md": "# Updated\n",
  };
  for (const [path, text] of Object.entries(scenario.headFilesPatch ?? {})) {
    if (text === null) delete headFiles[path];
    else headFiles[path] = text;
  }
  const forgeBaseContents: Record<string, string> = { ...baseFiles, ...policyContents };
  const makeTree = (files: Record<string, string>, treeSha: string, modes?: Record<string, string>) => ({
    sha: treeSha,
    truncated: false,
    tree: Object.entries(files).map(([path, text]) => ({
      path,
      mode: modes?.[path] ?? "100644",
      type: "blob",
      size: Buffer.byteLength(text, "utf8"),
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

  let headTreeCalls = 0;
  const answer = (program: string, args: string[]): { stdout: string; stderr?: string; code: number } => {
    if (program === "git" && args.join(" ") === "rev-parse --git-path superman/receipts") {
      return { stdout: ".git/superman/receipts\n", code: 0 };
    }
    if (program !== "gh") throw new Error(`unexpected ${program} ${args.join(" ")}`);
    scenario.callLog?.push(args.join(" "));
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
            run_attempt: scenario.runAttempt ?? 1,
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
    if (rest.startsWith("compare/")) {
      if (scenario.mergeBaseFailure) return { stdout: "", stderr: "gh: HTTP 500\n", code: 1 };
      if (scenario.compareRaw !== undefined) return wrap(scenario.compareRaw);
      return wrap({ merge_base_commit: { sha: scenario.mergeBaseSha ?? B } });
    }
    const treeMatch = /^git\/trees\/([0-9a-f]{40}|[0-9a-f]{64})$/u.exec(rest);
    if (treeMatch) {
      const treeSha = treeMatch[1] as string;
      if (scenario.trees && Object.hasOwn(scenario.trees, treeSha)) return wrap(scenario.trees[treeSha]);
      if (treeSha === B) return wrap(makeTree(baseFiles, B));
      if (treeSha === H) {
        headTreeCalls += 1;
        if (scenario.headTreeFailOnCall === headTreeCalls) return { stdout: "", stderr: "gh: HTTP 500\n", code: 1 };
        const override = scenario.headTreeCallOverrides?.[headTreeCalls];
        if (override !== undefined) return wrap(override);
        return wrap(
          makeTree({ ...headFiles, "src/head-only.ts": "export const headOnly = 1;\n" }, H, scenario.headTreeModes),
        );
      }
      if (treeSha === M) return wrap(makeTree(headFiles, M));
    }
    if (rest.startsWith("contents/")) {
      const path = rest
        .slice("contents/".length)
        .split("/")
        .map((s) => decodeURIComponent(s))
        .join("/");
      const ref = url.searchParams.get("ref") ?? "";
      const key = `${ref}:${path}`;
      if (scenario.contentFailures && Object.hasOwn(scenario.contentFailures, key)) {
        const failure = scenario.contentFailures[key];
        return { stdout: failure.stdout, stderr: failure.stderr ?? "", code: failure.code };
      }
      if (scenario.contentsOverrides && Object.hasOwn(scenario.contentsOverrides, key)) {
        return wrap(scenario.contentsOverrides[key]);
      }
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

describe("merge-ready execution identities and complete quality accounting", () => {
  test("passes with verified self-hosted profiles, forge runner evidence, and complete accounting (no VM/App/publisher prerequisite, no darwin-arm64 trivy asset while macos-arm64 delegates G11)", async () => {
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

  test("merge-ready rejects hosted runner substitutions and forged env-only runner identities", async () => {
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
  });

  test("merge-ready rejects a receipt whose runner_id disagrees with forge runner evidence even when labels match", async () => {
    const rogueRunnerJobs = defaultJobs();
    rogueRunnerJobs[1].runner_id = 999;
    rogueRunnerJobs[1].runner_name = "rogue-box";
    const rogueRes = await runScenario({ jobs: rogueRunnerJobs });
    expect(rogueRes.code).toBe(1);
    expect(rogueRes.stderr).toContain("unapproved runner");
    expect(rogueRes.stderr).toContain("disagrees with forge job evidence");
  });

  test("merge-ready rejects jobs with matching labels when forge runner metadata is absent", async () => {
    const labelOnlyJobs = defaultJobs();
    delete labelOnlyJobs[1].runner_id;
    delete labelOnlyJobs[1].runner_name;
    const labelOnlyRes = await runScenario({ jobs: labelOnlyJobs });
    expect(labelOnlyRes.code).toBe(1);
    expect(labelOnlyRes.stderr).toContain("missing runner_id/runner_name");
  });

  test("validates existing-image immutable digests, access boundaries, candidate asset refusal, and historical or aggregator refusals", async () => {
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

  test("merge-ready rejects a linux-x64 receipt that leaves G11 out of G1–G11 while macos-arm64 delegates G11 to it", async () => {
    const omittedGate = makeReceipt("x64");
    omittedGate.scope = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10"];
    omittedGate.results = (omittedGate.results as Json[]).filter((r) => r.gate !== "G11");
    const omittedRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": omittedGate },
    });
    expect(omittedRes.code).toBe(1);
    expect(omittedRes.stderr).toContain("G11");
  });

  test("merge-ready rejects an unarmed gate that bootstrap does not declare", async () => {
    const undeclaredUnarmed = makeReceipt("x64");
    undeclaredUnarmed.results = (undeclaredUnarmed.results as Json[]).map((r) =>
      r.gate === "G7" ? { gate: "G7", status: "unarmed", reason: "skipped locally" } : r,
    );
    const unarmedRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": undeclaredUnarmed },
    });
    expect(unarmedRes.code).toBe(1);
    expect(unarmedRes.stderr).toContain("undeclared unarmed");
  });

  test("merge-ready rejects a G2 pass with zero evaluated units", async () => {
    const zeroTests = makeReceipt("x64");
    zeroTests.results = (zeroTests.results as Json[]).map((r) =>
      r.gate === "G2" ? { gate: "G2", status: "pass", evaluatedUnits: 0 } : r,
    );
    const zeroRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": zeroTests },
    });
    expect(zeroRes.code).toBe(1);
    expect(zeroRes.stderr).toContain("G2");
  });

  test("merge-ready fails deferred G6 without g6-slow and passes when g6-slow resolves G6", async () => {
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
  });

  test("merge-ready fails when branches alone, one of the four coverage metrics, drops below the floor", async () => {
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

describe("merge-ready actual runtime identity validation", () => {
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

  function withCompiledAssets(
    overrides: { superman?: Json; denort?: Json; supermanPlatform?: Json; denortPlatform?: Json } = {},
  ): Json {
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
  }

  function makeValidCompiledReceipt(): Json {
    const validCompiled = makeReceipt("x64");
    const vRt = validCompiled.runtimeIdentity as Json;
    vRt.form = "compiled";
    vRt.standalone = true;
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
    return validCompiled;
  }

  test("merge-ready rejects unapproved compiled form without emitting spurious deno digest or v8/typescript errors", async () => {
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
    expect(unapprovedRes.stderr).not.toContain("pinned linux-x64 deno binary");
    expect(unapprovedRes.stderr).not.toContain("V8 or bundled TypeScript");
  });

  test("merge-ready rejects legacy toolAssets.deno compiled entries lacking superman and denort provenance", async () => {
    const legacyCompiledAssets = baseToolAssets();
    ((legacyCompiledAssets.deno as Json)["linux-x64"] as Json).compiled = {
      status: "accepted",
      approval: "ticket-33",
      denortSha256: DENORT_SHA,
      artifactSha256: COMPILED_ART_SHA,
      buildRecipeSha256: RECIPE_SHA,
    };
    const legacyRes = await runScenario({
      toolAssets: legacyCompiledAssets,
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": makeValidCompiledReceipt() },
    });
    expect(legacyRes.code).toBe(1);
    expect(legacyRes.stderr).toContain("compiled runtime form is not admitted");
  });

  test("merge-ready admits an approved compiled binary matching superman artifactSha256 without v8 or typescript fields", async () => {
    const approvedRes = await runScenario({
      toolAssets: withCompiledAssets(),
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": makeValidCompiledReceipt() },
    });
    expect(approvedRes.stderr).toBe("");
    expect(approvedRes.code).toBe(0);
  });

  test("merge-ready rejects a compiled receipt claiming the deno CLI digest instead of the compiled binary digest", async () => {
    const denoCliDigestOnCompiled = makeValidCompiledReceipt();
    (denoCliDigestOnCompiled.runtimeIdentity as Json).executableSha256 = DENO_X64_SHA;
    const denoDigestRes = await runScenario({
      toolAssets: withCompiledAssets(),
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": denoCliDigestOnCompiled },
    });
    expect(denoDigestRes.code).toBe(1);
    expect(denoDigestRes.stderr).toContain("executableSha256 does not match pinned linux-x64 compiled superman binary");
  });

  test("merge-ready rejects a source receipt claiming the compiled superman binary digest", async () => {
    const compiledAssets = withCompiledAssets();
    const compiledDigestOnSource = makeReceipt("x64");
    (compiledDigestOnSource.runtimeIdentity as Json).executableSha256 = COMPILED_ART_SHA;
    const srcDigestRes = await runScenario({
      toolAssets: compiledAssets,
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": compiledDigestOnSource },
    });
    expect(srcDigestRes.code).toBe(1);
    expect(srcDigestRes.stderr).toContain("executableSha256 does not match pinned linux-x64 deno binary");
  });

  test("merge-ready rejects a compiled receipt with a missing executableSha256 or compiledProvenance, standalone false, or a mismatched compilerVersion, denortSha256, artifactSha256, buildRecipeSha256, measuredSourceSha, or nativeConformance", async () => {
    const compiledAssets = withCompiledAssets();
    const badDenort = makeValidCompiledReceipt();
    ((badDenort.runtimeIdentity as Json).compiledProvenance as Json).denortSha256 = "1".repeat(64);
    const badDenortRes = await runScenario({
      toolAssets: compiledAssets,
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": badDenort },
    });
    expect(badDenortRes.code).toBe(1);
    expect(badDenortRes.stderr).toContain("denortSha256");

    const validCompiled = makeValidCompiledReceipt();
    const vRt = validCompiled.runtimeIdentity as Json;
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
  });

  test("merge-ready admits compiled form when superman and denort approval and status are inherited at platform level", async () => {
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
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": makeValidCompiledReceipt() },
    });
    expect(platScopedRes.stderr).toBe("");
    expect(platScopedRes.code).toBe(0);
  });

  test("merge-ready rejects unaccepted or malformed superman and denort policy entries in tool-assets.json", async () => {
    const validCompiled = makeValidCompiledReceipt();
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

  test("merge-ready rejects a missing bootstrap.json, a missing tool-assets.json, and an execution-profiles.json with version 2 and no profiles", async () => {
    expect((await runScenario({ bootstrap: null })).code).toBe(1);
    expect((await runScenario({ toolAssets: null })).code).toBe(1);
    expect((await runScenario({ profiles: { version: 2, profiles: [] } })).code).toBe(1);
  });

  test("merge-ready names every invalid execution-profiles.json entry and leaves out the valid one", async () => {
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
  });

  test("merge-ready rejects forge jobs with missing labels, a mismatched label count, missing runner_group metadata, or a mismatched runner_group_name", async () => {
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
  });

  test("merge-ready rejects receipt mismatches in runId, os, trustProfile, environmentKind, nativeInventory, node version, and biome version, and an imageDigest claimed by an existing-native receipt", async () => {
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

  test("merge-ready rejects bootstrap declarations, ruleDeclarations, and delegations of the wrong type, and invalid gate and rule declaration entries", async () => {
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
  });

  test("merge-ready rejects a G11 delegation target that bootstrap does not name, a G11 n/a on the target leg itself, and a G11 delegation that bootstrap does not declare", async () => {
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
  });

  test("merge-ready reports a duplicate G12, a non-G6 deferral, an undeclared unarmed rule, invalid replay, quality, and coverage fields, and a leg without required coverage from one run", async () => {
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
  });

  test("merge-ready rejects non-object receipt coverage beside an invalid coverage.json policy, and receipt coverage without inventories", async () => {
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
  });

  test("merge-ready rejects a receipt whose unarmed field is not an array", async () => {
    const badUnarmedType = makeReceipt("x64");
    badUnarmedType.unarmed = "bad";
    expect(
      (await runScenario({ receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": badUnarmedType } }))
        .stderr,
    ).toContain("unarmed field must be an array");
  });

  test("merge-ready rejects a policy with missing or empty deno.digests, no node tool-host pin, or no linux-x64 deno binary digest", async () => {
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
  });

  test("merge-ready rejects invalid mainModule URI forms, forbidden permission flags, and malformed runtimeIdentity fields", async () => {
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
  });

  test("merge-ready reports missing runtimeIdentity and skips quality accounting for a leg whose executionIdentity references an unknown profile", async () => {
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

  test("merge-ready fails and reports invalid JSON when any of the four protected policy files is malformed", async () => {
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
  });

  test("merge-ready reports absent tool-assets.json and bootstrap.json as missing and surfaces schema errors of both files", async () => {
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

  test("merge-ready accepts a non-hosted runner label containing ubuntu- mid-string, a runner matching the second approvedRunners entry, the run.run_attempt fallback, and an omitted optional leg", async () => {
    const customProfiles = baseProfiles();
    const x64Prof = (customProfiles.profiles as Json[])[1];
    x64Prof.runsOn = ["self-hosted", "Linux", "X64", "my-ubuntu-runner"];
    x64Prof.approvedRunners = [
      { id: 100, name: "other-box" },
      { id: 102, name: "r3dlex-x64-1" },
    ];
    const customJobs = defaultJobs();
    customJobs[1].labels = ["self-hosted", "Linux", "X64", "my-ubuntu-runner"];
    delete customJobs[1].run_attempt;
    const customX64Rec = makeReceipt("x64");
    (customX64Rec.executionIdentity as Json).runsOn = ["self-hosted", "Linux", "X64", "my-ubuntu-runner"];
    delete (customX64Rec.executionIdentity as Json).leg;
    const customOk = await runScenario({
      profiles: customProfiles,
      jobs: customJobs,
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": customX64Rec },
    });
    expect(customOk.stderr).toBe("");
    expect(customOk.code).toBe(0);
  });

  test("merge-ready rejects a runner label set with the same length but a differing label", async () => {
    const diffLabelJobs = defaultJobs();
    diffLabelJobs[1].labels = ["self-hosted", "Linux", "X64", "wrong-org"];
    const diffLabelRes = await runScenario({ jobs: diffLabelJobs });
    expect(diffLabelRes.code).toBe(1);
    expect(diffLabelRes.stderr).toContain("labels do not match");
  });

  test("merge-ready rejects forge jobs missing runner_id or runner_name or mismatching runner_group_id, runner_group_name, runner id, or runner name individually", async () => {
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

  test("merge-ready rejects each receipt mismatch on its own: historical, aggregator, forged identity, runner, binding, platform, routing, nativeInventory, access, and tool version", async () => {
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
  });

  test("merge-ready rejects existing-image profiles on digest mismatch alone and on provenance mismatch alone", async () => {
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
  });

  test("merge-ready rejects a candidate trivy asset when the linux-x64 leg runs G11 itself", async () => {
    const candidateTrivy = baseToolAssets();
    (candidateTrivy.trivy as Json).status = "candidate";
    const trivyRes = await runScenario({ toolAssets: candidateTrivy });
    expect(trivyRes.code).toBe(1);
    expect(trivyRes.stderr).toContain("trivy");
  });

  test("merge-ready allows G6 and G9 n/a under dynamic declarations for a knowledge ticket PR", async () => {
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
  });

  test("merge-ready allows G6 and G9 n/a under dynamic declarations for a regression-test ticket without replay evidence", async () => {
    const regressionMac = makeReceipt("mac");
    const regressionX64 = makeReceipt("x64");
    for (const rec of [regressionMac, regressionX64]) {
      rec.results = (rec.results as Json[]).map((r: Json) =>
        r.gate === "G6"
          ? { gate: "G6", status: "n/a", reason: "no changed product mutation scope" }
          : r.gate === "G9"
            ? { gate: "G9", status: "n/a", reason: "regression-test ticket" }
            : r,
      );
      delete rec.behaviorReplay;
      delete rec.refactorReplay;
    }
    const regressionOk = await runScenario({
      ticketKind: "regression-test",
      baseFilesPatch: { "test/app.test.ts": "export const appTest = 1;\n" },
      headFilesPatch: { "test/app.test.ts": "export const appTest = 2;\n" },
      pullFiles: [{ filename: "test/app.test.ts", status: "modified" }],
      receipts: { "gates-darwin-arm64": regressionMac, "gates-linux-x64": regressionX64 },
    });
    expect(regressionOk.stderr).toBe("");
    expect(regressionOk.code).toBe(0);
  });

  test("merge-ready allows a matching unarmed rule when declared in bootstrap ruleDeclarations", async () => {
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
  });

  test("merge-ready accepts an optional single G12 entry when omitted from expectedGates", async () => {
    const x64WithG12 = makeReceipt("x64");
    (x64WithG12.results as Json[]).push({ gate: "G12", status: "pass" });
    const g12SingleOk = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": x64WithG12 },
    });
    expect(g12SingleOk.stderr).toBe("");
    expect(g12SingleOk.code).toBe(0);
  });

  test("merge-ready rejects invalid bootstrap declaration and delegation shapes", async () => {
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
  });

  test("merge-ready rejects macOS G11 n/a as undeclared when bootstrap delegations is empty", async () => {
    const emptyDelegations = await runScenario({ bootstrap: { ...baseBootstrap(), delegations: {} } });
    expect(emptyDelegations.code).toBe(1);
    expect(emptyDelegations.stderr).toContain("G11");
  });

  test("merge-ready rejects delegated G11 when the target linux-x64 leg does not pass G11", async () => {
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
  });

  test("merge-ready rejects partial feedback, satisfiesFullBar false, invalid result and unarmed entries, missing and unexpected gates, a non-G6 deferral, and G6 n/a on a behavior ticket", async () => {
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
  });

  test("merge-ready allows dynamic G8 and G9 n/a declarations for spec and chore/wiki PRs", async () => {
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
  });

  test("merge-ready passes when both legs pass G11 and bootstrap omits declarations, ruleDeclarations, and delegations or declares empty delegations", async () => {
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
  });

  test("merge-ready accepts declared n/a and unarmed gates, expected G12 in stages.ci.gates, and filters null result entries", async () => {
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

  function makeCoverageSummary(totals: Json, extraInv: Json = {}, extraCov: Json = {}): Json {
    return {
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
    };
  }

  test("merge-ready rejects an invalid coverage.json policy even when both receipts carry valid coverage", async () => {
    const covMacRec = makeReceipt("mac");
    covMacRec.coverage = makeCoverageSummary({});
    const covOkRec = makeReceipt("x64");
    covOkRec.coverage = makeCoverageSummary({});
    const badCovPolicy = await runScenario({
      coveragePolicy: { minimum: { lines: 200 } },
      receipts: { "gates-darwin-arm64": covMacRec, "gates-linux-x64": covOkRec },
    });
    expect(badCovPolicy.code).toBe(1);
    expect(badCovPolicy.stderr).toContain("coverage");
  });

  test("merge-ready passes lines and branches at exactly the 90% floor, an empty statements total, and a pct 0.01 above the computed one", async () => {
    const covOkRec = makeReceipt("x64");
    covOkRec.coverage = makeCoverageSummary({});
    const covOk = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": covOkRec },
    });
    expect(covOk.stderr).toBe("");
    expect(covOk.code).toBe(0);
  });

  test("merge-ready rejects reused files, invalid inventory entries, omitted files, invalid or skipped lines counts, a pct drift above 0.01, and lines below the 90% floor", async () => {
    for (const [label, covObj, expected] of [
      ["reusedFiles non-zero", makeCoverageSummary({}, {}, { reusedFiles: 1 }), "reusedFiles must be 0"],
      ["null inventory", { reusedFiles: 0, inventories: [null] }, "invalid inventory entry"],
      ["empty inventory name", { reusedFiles: 0, inventories: [{ name: "" }] }, "invalid inventory entry"],
      [
        "omitted expectedFile",
        makeCoverageSummary({}, { expectedFiles: ["src/a.ts", "src/missing.ts"], reportedFiles: ["src/a.ts"] }),
        "omitted inventoried file src/missing.ts",
      ],
      ["missing metric counts", makeCoverageSummary({ lines: null }), "invalid lines counts"],
      [
        "non-int total",
        makeCoverageSummary({ lines: { total: 10.5, covered: 9, skipped: 0, pct: 90 } }),
        "invalid lines counts",
      ],
      [
        "non-int covered",
        makeCoverageSummary({ lines: { total: 10, covered: 9.5, skipped: 0, pct: 95 } }),
        "invalid lines counts",
      ],
      [
        "non-int skipped",
        makeCoverageSummary({ lines: { total: 10, covered: 9, skipped: 0.5, pct: 90 } }),
        "invalid lines counts",
      ],
      [
        "non-finite pct",
        makeCoverageSummary({ lines: { total: 10, covered: 9, skipped: 0, pct: "90" } }),
        "invalid lines counts",
      ],
      [
        "negative covered",
        makeCoverageSummary({ lines: { total: 10, covered: -1, skipped: 0, pct: -10 } }),
        "invalid lines counts",
      ],
      [
        "covered > total",
        makeCoverageSummary({ lines: { total: 10, covered: 11, skipped: 0, pct: 110 } }),
        "invalid lines counts",
      ],
      [
        "skipped non-zero",
        makeCoverageSummary({ lines: { total: 10, covered: 9, skipped: 1, pct: 90 } }),
        "skipped lines counts are forbidden",
      ],
      [
        "pct drift > 0.01",
        makeCoverageSummary({ lines: { total: 10, covered: 9, skipped: 0, pct: 90.02 } }),
        "pct disagrees with totals",
      ],
      [
        "below 90% floor",
        makeCoverageSummary({ lines: { total: 10, covered: 8, skipped: 0, pct: 80 } }),
        "is below 90%",
      ],
    ] as [string, Json, string][]) {
      const rec = makeReceipt("x64");
      rec.coverage = covObj;
      const res = await runScenario({ receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": rec } });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
    }
  });

  test("merge-ready fails closed when coverage inventory omits reportedFiles or expectedFiles", async () => {
    for (const [label, patch] of [
      ["missing reportedFiles", { expectedFiles: ["src/a.ts"], reportedFiles: undefined }],
      ["missing expectedFiles", { expectedFiles: undefined, reportedFiles: ["src/a.ts"] }],
    ] as [string, Json][]) {
      const covMissingFiles = makeReceipt("x64");
      covMissingFiles.coverage = makeCoverageSummary({}, patch);
      const res = await runScenario({
        receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": covMissingFiles },
      });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain("must report expectedFiles and reportedFiles");
    }
  });

  test("validates behaviorReplay, refactorReplay, and quality ratchet/survivor boundaries", async () => {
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

  test("merge-ready rejects a missing or empty deno policy block, missing bootstrap tools, and a malformed or missing deno binary digest", async () => {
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
  });

  test("merge-ready accepts a bare src/main.ts and a file:// URI with a query as mainModule when deno.entrypoint is missing, and a read grantClaim", async () => {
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
  });

  test("merge-ready fails closed when any malformed deno.digests entry sits alongside valid entries", async () => {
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

  test("rejects runtime masquerade, grant-claim, and nodeHost shim synonyms, file:// execPath, and missing digests", async () => {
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

  function makeSlowLaneContext() {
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
    const realDeferredX64 = makeReceipt("x64");
    realDeferredX64.verdict = "deferred";
    realDeferredX64.satisfiesFullBar = false;
    realDeferredX64.results = (realDeferredX64.results as Json[]).map((r: Json) =>
      r.gate === "G6" ? { gate: "G6", status: "deferred", reason: "slow lane" } : r,
    );
    return { cfgSlow, slowProfiles, slowJobs, slowArtifacts, makeSlowRec, realDeferredX64 };
  }

  test("merge-ready passes when deferred ci with satisfiesFullBar false pairs with a passing g6-slow receipt", async () => {
    const { cfgSlow, slowProfiles, slowJobs, slowArtifacts, makeSlowRec, realDeferredX64 } = makeSlowLaneContext();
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
  });

  test("merge-ready passes when in-budget ci passes G6 and g6-slow records reasoned n/a", async () => {
    const { cfgSlow, slowProfiles, slowJobs, slowArtifacts, makeSlowRec } = makeSlowLaneContext();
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
  });

  test("merge-ready fails when g6-slow reports a failed quality ratchet and critical survivors", async () => {
    const { cfgSlow, slowProfiles, slowJobs, slowArtifacts, makeSlowRec, realDeferredX64 } = makeSlowLaneContext();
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
  });

  test("merge-ready fails when satisfiesFullBar is false or omitted without a valid G6 deferral", async () => {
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
  });

  test("merge-ready enforces exact 1:1 declared coverage inventories and forbids duplicate, unexpected, cross-inventory, and 0/0 non-empty entries", async () => {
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
  });

  test("merge-ready validates runnerEnvironment and rejects hosted runner names", async () => {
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
  });

  test("merge-ready rejects missing receipt tools, a missing trivy version on the G11-local leg, a wrong trivy or missing biome version on the delegating leg, and an invalid bootstrap tool pin", async () => {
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
  });

  test("merge-ready fails when an unavailable g6-slow profile shares platform, runnerGroup, and runsOn with an available profile", async () => {
    const { cfgSlow, slowJobs, slowArtifacts, makeSlowRec } = makeSlowLaneContext();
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
  });

  test("merge-ready rejects omitted launchFlags, npm:, jsr:, data:, and single-slash file: mainModule URIs, omitted standalone, and non-array grantClaims", async () => {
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
  });

  test("merge-ready fails both execution identities and runtime identities when an unknown profile reports host node", async () => {
    const badProfAndNode = makeReceipt("x64");
    (badProfAndNode.executionIdentity as Json).profileId = "unknown-profile";
    (badProfAndNode.runtimeIdentity as Json).host = "node";
    const unknownProfileOnNode = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": badProfAndNode },
    });
    expect(unknownProfileOnNode.code).toBe(1);
    expect(unknownProfileOnNode.stderr).toContain("uses unknown or unapproved profile");
    expect(unknownProfileOnNode.stderr).toContain("actual runtime host is node, expected deno");
    const unknownProfileOnNodeReceipt = JSON.parse(readFileSync(unknownProfileOnNode.receipt as string, "utf8")) as {
      results: { gate: string; status: string }[];
    };
    expect(unknownProfileOnNodeReceipt.results.find((r) => r.gate === "§5.10 runtime identities")?.status).toBe("fail");
  });

  test("merge-ready keeps runtime identity validation passing without crashing when an unknown profile carries a valid Deno runtime", async () => {
    const badProfValidRt = makeReceipt("x64");
    (badProfValidRt.executionIdentity as Json).profileId = "unknown-profile";
    const unknownProfileValidRuntime = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": badProfValidRt },
    });
    expect(unknownProfileValidRuntime.code).toBe(1);
    const unknownProfileValidRuntimeReceipt = JSON.parse(
      readFileSync(unknownProfileValidRuntime.receipt as string, "utf8"),
    ) as {
      results: { gate: string; status: string }[];
    };
    expect(unknownProfileValidRuntimeReceipt.results.find((r) => r.gate === "§5.10 runtime identities")?.status).toBe(
      "pass",
    );
  });

  test("merge-ready requires behaviorReplay for behavior tickets with passing G9, omits spurious replay errors when G9 fails, and requires refactorReplay for refactor tickets", async () => {
    const missingBehaviorRec = makeReceipt("x64");
    delete missingBehaviorRec.behaviorReplay;
    const missingBehaviorRes = await runScenario({
      receipts: { "gates-darwin-arm64": makeReceipt("mac"), "gates-linux-x64": missingBehaviorRec },
    });
    expect(missingBehaviorRes.code).toBe(1);
    expect(missingBehaviorRes.stderr).toContain("G9 passed for behavior ticket without behaviorReplay evidence");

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
  });

  test("merge-ready accepts darwin-arm64, the leg name gate ci derives on macOS, on a macos-arm64 profile with bootstrap entries keyed by it, and rejects leg linux-arm64", async () => {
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

    const badMacLeg = makeReceipt("mac");
    (badMacLeg.executionIdentity as Json).leg = "linux-arm64";
    const badMacLegRes = await runScenario({
      receipts: { "gates-darwin-arm64": badMacLeg, "gates-linux-x64": makeReceipt("x64") },
    });
    expect(badMacLegRes.code).toBe(1);
    expect(badMacLegRes.stderr).toContain("platform/os/arch disagrees");
  });

  test("merge-ready accepts runtimeIdentity version alone or equal to denoVersion and rejects a conflicting pair or an unpinned version", async () => {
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
  });

  test("isSha256Hex, isCommitSha, and isValidIso reject array and number values", () => {
    expect(isSha256Hex(["a".repeat(64)])).toBe(false);
    expect(isCommitSha(["a".repeat(40)])).toBe(false);
    expect(isValidIso(2026)).toBe(false);
  });
});

type SlowScenarioOptions = {
  shardCount?: number;
  legOrder?: string[];
  shardWeights?: number[];
  mode?: "proposed" | "tightening";
  carriedAttempt?: boolean;
  counts?: Json[];
  profiles?: Json;
  jobs?: Json[];
  artifacts?: Json[];
  checkApps?: Record<number, string>;
  trees?: Record<string, Json>;
  contentsOverrides?: Record<string, Json>;
  contentFailures?: Record<string, { stdout: string; stderr?: string; code: number }>;
  headFilesPatch?: Record<string, string>;
  temporalFiles?: string[];
  bootstrap?: Json;
  toolAssets?: Json;
};

function slowConfigText(): string {
  const config = JSON.parse(validConfig) as Json;
  ((config.forge as Json).requiredChecks as Json[]).push({
    workflow: WORKFLOW,
    job: "g6-slow",
    app: "github-actions",
  });
  return JSON.stringify(config);
}

function slowProfiles(shardCount: number): Json {
  const profiles = baseProfiles();
  const baseX64 = (profiles.profiles as Json[])[1] as Json;
  (profiles.profiles as Json[]).push({
    ...baseX64,
    id: "linux-x64-slow",
    jobs: ["g6-slow", ...Array.from({ length: shardCount }, (_, index) => `g6-slow-shard (${index})`)],
    profileHash: PROFILE_HASH_SLOW,
  });
  return profiles;
}

function slowJobs(shardCount: number, carried: boolean): Json[] {
  const gates = defaultJobs().map((job) =>
    carried
      ? {
          ...job,
          run_attempt: 2,
          started_at: "2026-12-04T11:00:00Z",
          completed_at: "2026-12-04T11:20:00Z",
        }
      : job,
  );
  const slow = {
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
  };
  const shards = Array.from({ length: shardCount }, (_, index) => ({
    ...slow,
    id: 9100 + index,
    name: `g6-slow-shard (${index})`,
  }));
  return [...gates, slow, ...shards];
}

function slowArtifacts(carried: boolean): Json[] {
  const gates = defaultArtifacts().map((artifact) =>
    carried ? { ...artifact, created_at: "2026-12-04T11:15:00Z" } : artifact,
  );
  return [...gates, { id: 7, name: "g6-slow", expired: false, created_at: "2026-12-04T10:22:00Z" }];
}

function slowBaseReceipts(carried: boolean): Record<string, Json> {
  const mac = makeReceipt("mac");
  const x64 = makeReceipt("x64");
  if (carried) {
    for (const receipt of [mac, x64]) {
      receipt.executionIdentity = { ...(receipt.executionIdentity as Json), attempt: 2 };
    }
  }
  return { "gates-darwin-arm64": mac, "gates-linux-x64": x64 };
}

function slowCount(killed: number, survived: number): Json {
  return {
    Killed: killed,
    Survived: survived,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 0,
    totalMutants: killed + survived,
  };
}

function defaultSlowCounts(shardCount: number): Json[] {
  if (shardCount === 1) return [slowCount(4, 1)];
  if (shardCount === 2) return [slowCount(4, 1), slowCount(5, 0)];
  return Array.from({ length: shardCount }, (_, index) => slowCount(index === 0 ? 4 : 5, 0));
}

function slowScopeFiles(headFilesPatch: Record<string, string>): Record<string, string> {
  return { "src/app.ts": "export const x = 2;\n", ...headFilesPatch };
}

function slowPartition(
  shardCount: number,
  legOrder: string[],
  shardWeights: number[],
  headFilesPatch: Record<string, string>,
  temporalFiles: string[],
) {
  const files = slowScopeFiles(headFilesPatch);
  const blobs = Object.entries(files)
    .filter(([path]) => /^src\/.*\.ts$/u.test(path) && !/\.test\.ts$/u.test(path))
    .map(([path, text]) => ({ path, size: Buffer.byteLength(text, "utf8") }));
  const result = partitionMutationBlobs({
    blobs,
    temporalFiles,
    evaluatedSha: M,
    shardCount,
    legOrder,
    shardWeights,
  });
  if (!result.ok) throw new Error(result.reason);
  return result.partition;
}

function slowMetadata(
  partition: { partitionDigest: string; shards: { leg: string; files: string[] }[] },
  countsList: Json[],
  mode: "proposed" | "tightening",
): Json {
  const shards = partition.shards.map((shard, index) => {
    const base = makeReceipt("x64");
    const counts = countsList[index] as Json;
    const executionIdentity = {
      ...(base.executionIdentity as Json),
      profileId: "linux-x64-slow",
      profileHash: PROFILE_HASH_SLOW,
      job: `g6-slow-shard (${index})`,
      leg: shard.leg,
    };
    return {
      shardIndex: index,
      job: `g6-slow-shard (${index})`,
      leg: shard.leg,
      headSha: H,
      baseSha: B,
      testedMergeSha: M,
      evaluatedSha: M,
      runId: RUN,
      attempt: 1,
      executionIdentity,
      runtimeIdentity: base.runtimeIdentity,
      inputIntegrity: { status: "pass", scope: "whole-tree" },
      tools: base.tools,
      ownedFiles: [...shard.files],
      counts,
      totalMutants: counts.totalMutants,
      excluded: counts.excluded,
      criticalCaseIds: [...SHARD_CRITICAL_IDS],
      ...(mode === "tightening"
        ? {
            changedLineChecked: true,
            changedOwnedFiles: [],
            newOwnedFiles: [...shard.files],
            changedLineBlockingSurvivors: 0,
          }
        : {}),
    };
  });
  const summed = {
    Killed: 0,
    Survived: 0,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 0,
    totalMutants: 0,
  };
  for (const shard of shards) {
    for (const key of Object.keys(summed) as (keyof typeof summed)[]) {
      summed[key] += ((shard.counts as Json)[key] as number) ?? 0;
    }
  }
  const score = summed.totalMutants > 0 ? (100 * summed.Killed) / summed.totalMutants : 0;
  return {
    algorithm: "lpt-blob-bytes/1",
    shardCount: partition.shards.length,
    partitionDigest: partition.partitionDigest,
    shardWeights: partition.shards.map((_, index) => slowWeightsForTest[index]),
    legOrder: partition.shards.length > 0 ? [...new Set(partition.shards.map((shard) => shard.leg))] : [],
    qualityInputsHash: "b".repeat(64),
    headSha: H,
    baseSha: B,
    testedMergeSha: M,
    evaluatedSha: M,
    prKind: "ticket",
    runId: RUN,
    attempt: 1,
    repository: REPO,
    workflow: WORKFLOW,
    mode,
    counts: summed,
    totalMutants: summed.totalMutants,
    excluded: summed.excluded,
    mutationScore: score,
    shards,
  };
}

const slowWeightsForTest = [1, 1];

function slowMergedReceipt(metadata: Json, carried: boolean): Json {
  const receipt = makeReceipt("x64");
  receipt.feedback = "scoped";
  receipt.satisfiesFullBar = false;
  receipt.verdict = "partial-feedback";
  receipt.scope = ["G6"];
  receipt.results = [{ gate: "G6", status: "pass" }];
  receipt.executionIdentity = {
    ...(receipt.executionIdentity as Json),
    profileId: "linux-x64-slow",
    profileHash: PROFILE_HASH_SLOW,
    job: "g6-slow",
    attempt: 1,
  };
  const counts = metadata.counts as Json;
  receipt.quality = {
    lane: "slow",
    mode: metadata.mode,
    ratchetOk: true,
    criticalSurvivors: 0,
    score: metadata.mutationScore,
    totalMutants: metadata.totalMutants,
    counts: {
      Killed: counts.Killed,
      Survived: counts.Survived,
      NoCoverage: counts.NoCoverage,
      Timeout: counts.Timeout,
      CompileError: counts.CompileError,
      RuntimeError: counts.RuntimeError,
      Ignored: counts.Ignored,
      Pending: counts.Pending,
    },
    shardMerge: metadata,
  };
  if (carried) receipt.executionIdentity = { ...(receipt.executionIdentity as Json), attempt: 1 };
  return receipt;
}

function setSlowReceipt(scenario: IdentityScenario, metadata: Json, mutate?: (receipt: Json) => void): void {
  const receipt = slowMergedReceipt(metadata, scenario.runAttempt === 2);
  mutate?.(receipt);
  scenario.receipts = { ...(scenario.receipts ?? {}), "g6-slow": receipt };
}

function slowScenario(options: SlowScenarioOptions = {}) {
  const shardCount = options.shardCount ?? 2;
  const legOrder = options.legOrder ?? ["linux-x64"];
  const shardWeights = options.shardWeights ?? Array.from({ length: shardCount }, () => 1);
  const headFilesPatch = options.headFilesPatch ?? (shardCount >= 2 ? { "src/b.ts": "export const y = 3;\n" } : {});
  const temporalFiles = options.temporalFiles ?? [];
  const partition = slowPartition(shardCount, legOrder, shardWeights, headFilesPatch, temporalFiles);
  const metadata = slowMetadata(partition, options.counts ?? defaultSlowCounts(shardCount), options.mode ?? "proposed");
  metadata.shardWeights = shardWeights;
  metadata.legOrder = legOrder;
  const carried = options.carriedAttempt === true;
  const scenario: IdentityScenario = {
    configText: slowConfigText(),
    bootstrap: options.bootstrap,
    toolAssets: options.toolAssets,
    profiles: options.profiles ?? slowProfiles(shardCount),
    jobs: options.jobs ?? slowJobs(shardCount, carried),
    artifacts: options.artifacts ?? slowArtifacts(carried),
    receipts: { ...slowBaseReceipts(carried), "g6-slow": slowMergedReceipt(metadata, carried) },
    checkApps: options.checkApps,
    headFilesPatch,
    trees: options.trees,
    contentsOverrides: options.contentsOverrides,
    contentFailures: options.contentFailures,
    runAttempt: carried ? 2 : 1,
  };
  return { scenario, metadata };
}

function slowTreeEntries(files: Record<string, string>): Json[] {
  return Object.entries(files).map(([path, text]) => ({
    path,
    mode: "100644",
    type: "blob",
    size: Buffer.byteLength(text, "utf8"),
    sha: sha(text).slice(0, 40),
  }));
}

function multiLegSlowScenario(): IdentityScenario {
  const shardCount = 3;
  const legOrder = ["linux-x64", "darwin-arm64"];
  const headFilesPatch = {
    "src/b.ts": "export const y = 3;\n",
    "src/c.ts": "export const z = 4;\n",
  };
  const { scenario, metadata } = slowScenario({ shardCount, legOrder, headFilesPatch });
  const profiles = structuredClone(scenario.profiles as Json);
  const mac = (profiles.profiles as Json[])[0] as Json;
  (profiles.profiles as Json[]).push({
    ...mac,
    id: "macos-arm64-slow",
    jobs: ["g6-slow-shard (1)"],
    profileHash: PROFILE_HASH_MAC,
  });
  scenario.profiles = profiles;
  const shards = metadata.shards as Json[];
  for (const [index, shard] of shards.entries()) {
    if (shard.leg !== "darwin-arm64") continue;
    const macReceipt = makeReceipt("mac");
    shard.executionIdentity = {
      ...(macReceipt.executionIdentity as Json),
      profileId: "macos-arm64-slow",
      profileHash: PROFILE_HASH_MAC,
      job: `g6-slow-shard (${index})`,
      leg: "darwin-arm64",
    };
    shard.runtimeIdentity = macReceipt.runtimeIdentity;
  }
  scenario.jobs = (scenario.jobs as Json[]).map((job) => {
    const darwinShard = shards.some((shard) => shard.job === job.name && shard.leg === "darwin-arm64");
    if (!darwinShard) return job;
    return {
      ...job,
      labels: ["self-hosted", "macOS", "ARM64", "r3dlex-org"],
      runner_id: 101,
      runner_name: "r3dlex-mac-1",
    };
  });
  setSlowReceipt(scenario, metadata);
  return scenario;
}

describe("merge-ready Forge shard jobs, baseSha profiles/runtime/tools, and quality.shardMerge", () => {
  test("passes with verified shard Forge jobs, baseSha profiles/runtime/tools, HTTP 404 dispositions, partition digest, counts, and critical cases", async () => {
    const { scenario } = slowScenario();
    const res = await runScenario(scenario);
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
  });

  test("passes tightening mode with changed-line provenance fields", async () => {
    const { scenario } = slowScenario({ mode: "tightening" });
    const res = await runScenario(scenario);
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
  });

  test("passes with K>2 shards and a cyclic multi-leg legOrder", async () => {
    const res = await runScenario(multiLegSlowScenario());
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
  });

  test("reads the evaluatedSha Git tree rather than the head tree", async () => {
    const { scenario } = slowScenario();
    const res = await runScenario(scenario);
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
  });

  test("ignores skipped g6-slow-shard jobs", async () => {
    const { scenario } = slowScenario();
    const shardZero = (scenario.jobs as Json[]).find((job) => job.name === "g6-slow-shard (0)") as Json;
    scenario.jobs = [
      ...(scenario.jobs as Json[]),
      { ...shardZero, id: 9196, name: "g6-slow-shard (2)", conclusion: "skipped" },
    ];
    const res = await runScenario(scenario);
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
  });

  test("does not demand quality.shardMerge for shard jobs from another attempt when g6-slow is unsharded", async () => {
    const { scenario, metadata } = slowScenario();
    const receipt = slowMergedReceipt(metadata, false);
    delete (receipt.quality as Json).shardMerge;
    scenario.receipts = { ...(scenario.receipts as Record<string, Json>), "g6-slow": receipt };
    scenario.jobs = (scenario.jobs as Json[]).map((job) =>
      job.name === "g6-slow-shard (0)" || job.name === "g6-slow-shard (1)" ? { ...job, run_attempt: 2 } : job,
    );
    const res = await runScenario(scenario);
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
  });

  test("passes carried-over passing attempt-1 sharded g6-slow after only bootstrap legs reran on attempt 2", async () => {
    const { scenario } = slowScenario({ carriedAttempt: true });
    const res = await runScenario(scenario);
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
  });

  test("reads temporal dispositions at evaluatedSha and partitions with them", async () => {
    const big = `export const big = '${"x".repeat(80)}';\n`;
    const { scenario } = slowScenario({
      headFilesPatch: { "src/big.ts": big },
      temporalFiles: ["src/app.ts"],
      contentsOverrides: {
        [`${M}:.superman/ci/mutation-dispositions.json`]: {
          type: "file",
          encoding: "base64",
          content: encodeBase64(
            JSON.stringify({ version: 1, dispositions: [{ kind: "temporal", file: "src/app.ts" }] }),
          ),
        },
      },
    });
    const res = await runScenario(scenario);
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
  });

  test("rejects missing, failed, non-github-actions, duplicate, extra, malformed, and wrong-attempt shard jobs", async () => {
    const missing = slowScenario();
    missing.scenario.jobs = (missing.scenario.jobs as Json[]).filter((job) => job.name !== "g6-slow-shard (1)");
    const missingRes = await runScenario(missing.scenario);
    expect(missingRes.code).toBe(1);
    expect(missingRes.stderr).toContain("no g6-slow-shard job g6-slow-shard (1)");

    const failed = slowScenario();
    failed.scenario.jobs = (failed.scenario.jobs as Json[]).map((job) =>
      job.name === "g6-slow-shard (0)" ? { ...job, conclusion: "failure" } : job,
    );
    const failedRes = await runScenario(failed.scenario);
    expect(failedRes.code).toBe(1);
    expect(failedRes.stderr).toContain("concluded failure");

    const wrongApp = slowScenario({ checkApps: { 9100: "impostor-app" } });
    const wrongAppRes = await runScenario(wrongApp.scenario);
    expect(wrongAppRes.code).toBe(1);
    expect(wrongAppRes.stderr).toContain("impostor-app");

    const duplicate = slowScenario();
    const shardZero = (duplicate.scenario.jobs as Json[]).find((job) => job.name === "g6-slow-shard (0)");
    duplicate.scenario.jobs = [...(duplicate.scenario.jobs as Json[]), { ...(shardZero as Json), id: 9199 }];
    const duplicateRes = await runScenario(duplicate.scenario);
    expect(duplicateRes.code).toBe(1);
    expect(duplicateRes.stderr).toContain("duplicated");

    const extra = slowScenario();
    extra.scenario.jobs = [
      ...(extra.scenario.jobs as Json[]),
      { ...(shardZero as Json), id: 9198, name: "g6-slow-shard (2)" },
    ];
    const extraRes = await runScenario(extra.scenario);
    expect(extraRes.code).toBe(1);
    expect(extraRes.stderr).toContain("malformed or unexpected");

    const malformed = slowScenario();
    malformed.scenario.jobs = [
      ...(malformed.scenario.jobs as Json[]),
      { ...(shardZero as Json), id: 9197, name: "g6-slow-shard bad" },
    ];
    const malformedRes = await runScenario(malformed.scenario);
    expect(malformedRes.code).toBe(1);
    expect(malformedRes.stderr).toContain("malformed or unexpected");

    const wrongAttempt = slowScenario();
    wrongAttempt.scenario.jobs = (wrongAttempt.scenario.jobs as Json[]).map((job) =>
      job.name === "g6-slow-shard (0)" ? { ...job, run_attempt: 2 } : job,
    );
    const wrongAttemptRes = await runScenario(wrongAttempt.scenario);
    expect(wrongAttemptRes.code).toBe(1);
    expect(wrongAttemptRes.stderr).toContain("no g6-slow-shard job g6-slow-shard (0)");
  });

  test("fails closed when non-skipped shard jobs exist without valid quality.shardMerge or while g6-slow reports G6 n/a", async () => {
    const noMerge = slowScenario();
    setSlowReceipt(noMerge.scenario, noMerge.metadata, (receipt) => {
      delete (receipt.quality as Json).shardMerge;
    });
    const noMergeRes = await runScenario(noMerge.scenario);
    expect(noMergeRes.code).toBe(1);
    expect(noMergeRes.stderr).toContain("lacks valid quality.shardMerge");

    const g6Na = slowScenario();
    setSlowReceipt(g6Na.scenario, g6Na.metadata, (receipt) => {
      receipt.results = [{ gate: "G6", status: "n/a", reason: "within budget" }];
    });
    const g6NaRes = await runScenario(g6Na.scenario);
    expect(g6NaRes.code).toBe(1);
    expect(g6NaRes.stderr).toContain("G6 n/a");
  });

  test("rejects hosted runners/labels, unapproved runners, wrong groups, profile hash mismatches, and profile platform leg mismatches", async () => {
    const hostedLabel = slowScenario();
    hostedLabel.scenario.jobs = (hostedLabel.scenario.jobs as Json[]).map((job) =>
      job.name === "g6-slow-shard (0)" ? { ...job, labels: ["self-hosted", "ubuntu-24.04"] } : job,
    );
    const hostedLabelRes = await runScenario(hostedLabel.scenario);
    expect(hostedLabelRes.code).toBe(1);
    expect(hostedLabelRes.stderr).toContain("hosted label");

    const hostedRunner = slowScenario();
    hostedRunner.scenario.jobs = (hostedRunner.scenario.jobs as Json[]).map((job) =>
      job.name === "g6-slow-shard (0)" ? { ...job, runner_name: "GitHub Actions 31" } : job,
    );
    const hostedRunnerMetadata = structuredClone(hostedRunner.metadata);
    ((hostedRunnerMetadata.shards as Json[])[0] as Json).executionIdentity = {
      ...(((hostedRunnerMetadata.shards as Json[])[0] as Json).executionIdentity as Json),
      runnerName: "GitHub Actions 31",
    };
    setSlowReceipt(hostedRunner.scenario, hostedRunnerMetadata);
    const hostedRunnerRes = await runScenario(hostedRunner.scenario);
    expect(hostedRunnerRes.code).toBe(1);
    expect(hostedRunnerRes.stderr).toContain("hosted runner");

    const unapproved = slowScenario();
    unapproved.scenario.jobs = (unapproved.scenario.jobs as Json[]).map((job) =>
      job.name === "g6-slow-shard (0)" ? { ...job, runner_id: 999, runner_name: "rogue-box" } : job,
    );
    const unapprovedMetadata = structuredClone(unapproved.metadata);
    ((unapprovedMetadata.shards as Json[])[0] as Json).executionIdentity = {
      ...(((unapprovedMetadata.shards as Json[])[0] as Json).executionIdentity as Json),
      runnerId: 999,
      runnerName: "rogue-box",
    };
    setSlowReceipt(unapproved.scenario, unapprovedMetadata);
    const unapprovedRes = await runScenario(unapproved.scenario);
    expect(unapprovedRes.code).toBe(1);
    expect(unapprovedRes.stderr).toContain("unapproved runner");

    const wrongGroup = slowScenario();
    wrongGroup.scenario.jobs = (wrongGroup.scenario.jobs as Json[]).map((job) =>
      job.name === "g6-slow-shard (0)" ? { ...job, runner_group_name: "other-group" } : job,
    );
    const wrongGroupMetadata = structuredClone(wrongGroup.metadata);
    ((wrongGroupMetadata.shards as Json[])[0] as Json).executionIdentity = {
      ...(((wrongGroupMetadata.shards as Json[])[0] as Json).executionIdentity as Json),
      runnerGroup: "other-group",
    };
    setSlowReceipt(wrongGroup.scenario, wrongGroupMetadata);
    const wrongGroupRes = await runScenario(wrongGroup.scenario);
    expect(wrongGroupRes.code).toBe(1);
    expect(wrongGroupRes.stderr).toContain("runner group does not match");

    const badHash = slowScenario();
    const badHashMetadata = structuredClone(badHash.metadata);
    ((badHashMetadata.shards as Json[])[0] as Json).executionIdentity = {
      ...(((badHashMetadata.shards as Json[])[0] as Json).executionIdentity as Json),
      profileHash: "0".repeat(64),
    };
    setSlowReceipt(badHash.scenario, badHashMetadata);
    const badHashRes = await runScenario(badHash.scenario);
    expect(badHashRes.code).toBe(1);
    expect(badHashRes.stderr).toContain("profileHash");

    const wrongLeg = slowScenario({ legOrder: ["linux-arm64"] });
    const wrongLegRes = await runScenario(wrongLeg.scenario);
    expect(wrongLegRes.code).toBe(1);
    expect(wrongLegRes.stderr).toContain("approved profile platform");
  });

  test("rejects per-shard runtimeIdentity and tools mismatches against baseSha", async () => {
    const runtimeCases: [string, (rt: Json) => void, string][] = [
      ["deno version", (rt) => (rt.denoVersion = "2.8.0"), "2.9.8"],
      ["executable digest", (rt) => (rt.executableSha256 = "0".repeat(64)), "executableSha256"],
      ["nodeDenoGlobal shim", (rt) => ((rt.nodeHost as Json).nodeDenoGlobal = "object"), "shim"],
      ["node major", (rt) => ((rt.nodeHost as Json).version = "v22.0.0"), "pinned major"],
      ["allow-all flag", (rt) => (rt.launchFlags = ["-A", "--no-prompt"]), "-A"],
      ["missing no-prompt", (rt) => (rt.launchFlags = ["--no-config"]), "--no-prompt"],
      ["wrong entrypoint", (rt) => (rt.mainModule = "file:///repo/src/other.ts"), "does not match"],
      ["not source", (rt) => (rt.mainModule = "file:///repo/bin/superman"), "not a source file"],
      ["candidate-only", (rt) => (rt.candidateOnly = true), "candidate-only"],
    ];
    for (const [label, mutate, expected] of runtimeCases) {
      const { scenario, metadata } = slowScenario();
      const changed = structuredClone(metadata);
      mutate(((changed.shards as Json[])[0] as Json).runtimeIdentity as Json);
      setSlowReceipt(scenario, changed);
      const res = await runScenario(scenario);
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
    }

    const toolCases: [string, (tools: Json) => void, string][] = [
      ["wrong stryker", (tools) => (tools.stryker = "0.0.1"), "tool stryker version"],
      ["missing biome", (tools) => delete tools.biome, "missing or invalid tool version for biome"],
      ["wrong node major", (tools) => (tools.node = "24.0.0"), "node version"],
      ["missing coverageV8 pin", (tools) => delete tools.coverageV8, "coverageV8"],
    ];
    for (const [label, mutate, expected] of toolCases) {
      const { scenario, metadata } = slowScenario();
      if (label === "missing coverageV8 pin") {
        const bootstrap = baseBootstrap();
        (bootstrap.tools as Json).coverageV8 = "5.1.2";
        for (const receipt of Object.values(scenario.receipts as Record<string, Json>)) {
          (receipt.tools as Json).coverageV8 = "5.1.2";
        }
        scenario.bootstrap = bootstrap;
      }
      const changed = structuredClone(metadata);
      mutate(((changed.shards as Json[])[0] as Json).tools as Json);
      setSlowReceipt(scenario, changed);
      const res = await runScenario(scenario);
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
    }
  });

  test("rejects truncated trees, symlink and submodule scope entries, invalid sizes, and malformed dispositions", async () => {
    const base = slowScenario();
    const normalTree = {
      sha: M,
      truncated: false,
      tree: slowTreeEntries(slowScopeFiles({ "src/b.ts": "export const y = 3;\n" })),
    };

    const truncated = slowScenario({ trees: { [M]: { ...normalTree, truncated: true } } });
    const truncatedRes = await runScenario(truncated.scenario);
    expect(truncatedRes.code).toBe(1);
    expect(truncatedRes.stderr).toContain("truncated");

    const symlink = slowScenario({
      trees: {
        [M]: {
          sha: M,
          truncated: false,
          tree: [
            { path: "src/app.ts", mode: "120000", type: "blob", size: 10, sha: "a".repeat(40) },
            ...normalTree.tree.slice(1),
          ],
        },
      },
    });
    const symlinkRes = await runScenario(symlink.scenario);
    expect(symlinkRes.code).toBe(1);
    expect(symlinkRes.stderr).toContain("symlink");

    const submodule = slowScenario({
      trees: {
        [M]: {
          sha: M,
          truncated: false,
          tree: [
            { path: "src/app.ts", mode: "160000", type: "commit", sha: "a".repeat(40) },
            ...normalTree.tree.slice(1),
          ],
        },
      },
    });
    const submoduleRes = await runScenario(submodule.scenario);
    expect(submoduleRes.code).toBe(1);
    expect(submoduleRes.stderr).toContain("submodule");

    const negativeSize = slowScenario({
      trees: {
        [M]: {
          sha: M,
          truncated: false,
          tree: [{ ...(normalTree.tree[0] as Json), size: -1 }, ...normalTree.tree.slice(1)],
        },
      },
    });
    const negativeSizeRes = await runScenario(negativeSize.scenario);
    expect(negativeSizeRes.code).toBe(1);
    expect(negativeSizeRes.stderr).toContain("size");

    const nonIntegerSize = slowScenario({
      trees: {
        [M]: {
          sha: M,
          truncated: false,
          tree: [{ ...(normalTree.tree[0] as Json), size: 1.5 }, ...normalTree.tree.slice(1)],
        },
      },
    });
    const nonIntegerSizeRes = await runScenario(nonIntegerSize.scenario);
    expect(nonIntegerSizeRes.code).toBe(1);
    expect(nonIntegerSizeRes.stderr).toContain("size");

    const dispositionsKey = `${M}:.superman/ci/mutation-dispositions.json`;
    const non404 = slowScenario({
      contentFailures: { [dispositionsKey]: { stdout: "", stderr: "gh: Server Error (HTTP 500)\n", code: 1 } },
    });
    const non404Res = await runScenario(non404.scenario);
    expect(non404Res.code).toBe(1);
    expect(non404Res.stderr).toContain("mutation-dispositions.json");

    const malformedJson = slowScenario({
      contentsOverrides: {
        [dispositionsKey]: { type: "file", encoding: "base64", content: encodeBase64("{bad") },
      },
    });
    const malformedJsonRes = await runScenario(malformedJson.scenario);
    expect(malformedJsonRes.code).toBe(1);
    expect(malformedJsonRes.stderr).toContain("mutation-dispositions.json");

    const symlinkContent = slowScenario({
      contentsOverrides: { [dispositionsKey]: { type: "symlink", target: "x" } },
    });
    const symlinkContentRes = await runScenario(symlinkContent.scenario);
    expect(symlinkContentRes.code).toBe(1);
    expect(symlinkContentRes.stderr).toContain("mutation-dispositions.json");

    const nonBase64 = slowScenario({
      contentsOverrides: {
        [dispositionsKey]: { type: "file", encoding: "base64", content: "!!!!" },
      },
    });
    const nonBase64Res = await runScenario(nonBase64.scenario);
    expect(nonBase64Res.code).toBe(1);
    expect(nonBase64Res.stderr).toContain("mutation-dispositions.json");

    const malformedShape = slowScenario({
      contentsOverrides: {
        [dispositionsKey]: {
          type: "file",
          encoding: "base64",
          content: encodeBase64(JSON.stringify({ version: 1, dispositions: "bad" })),
        },
      },
    });
    const malformedShapeRes = await runScenario(malformedShape.scenario);
    expect(malformedShapeRes.code).toBe(1);
    expect(malformedShapeRes.stderr).toContain("mutation-dispositions.json");

    const truncatedK = slowScenario({
      trees: {
        [M]: {
          sha: M,
          truncated: false,
          tree: normalTree.tree.slice(0, 1),
        },
      },
    });
    const truncatedKRes = await runScenario(truncatedK.scenario);
    expect(truncatedKRes.code).toBe(1);
    expect(truncatedKRes.stderr).toContain("exceeds declared scope size");
  });

  test("rejects forged partitionDigest, ownedFiles, shardWeights, and aggregate count sums", async () => {
    const digest = slowScenario();
    const digestMetadata = structuredClone(digest.metadata);
    digestMetadata.partitionDigest = "f".repeat(64);
    setSlowReceipt(digest.scenario, digestMetadata);
    const digestRes = await runScenario(digest.scenario);
    expect(digestRes.code).toBe(1);
    expect(digestRes.stderr).toContain("partitionDigest");

    const owned = slowScenario();
    const ownedMetadata = structuredClone(owned.metadata);
    ((ownedMetadata.shards as Json[])[0] as Json).ownedFiles = ["src/b.ts"];
    setSlowReceipt(owned.scenario, ownedMetadata);
    const ownedRes = await runScenario(owned.scenario);
    expect(ownedRes.code).toBe(1);
    expect(ownedRes.stderr).toContain("ownedFiles");

    const overlap = slowScenario();
    const overlapMetadata = structuredClone(overlap.metadata);
    ((overlapMetadata.shards as Json[])[0] as Json).ownedFiles = ["src/app.ts", "src/b.ts"];
    ((overlapMetadata.shards as Json[])[1] as Json).ownedFiles = ["src/b.ts"];
    setSlowReceipt(overlap.scenario, overlapMetadata);
    const overlapRes = await runScenario(overlap.scenario);
    expect(overlapRes.code).toBe(1);
    expect(overlapRes.stderr).toContain("ownedFiles");

    const weights = slowScenario({
      headFilesPatch: { "src/b.ts": "export const y = 3;\n", "src/c.ts": "x" },
    });
    const weightMetadata = structuredClone(weights.metadata);
    weightMetadata.shardWeights = [1, 2];
    setSlowReceipt(weights.scenario, weightMetadata);
    const weightRes = await runScenario(weights.scenario);
    expect(weightRes.code).toBe(1);
    expect(weightRes.stderr).toContain("partitionDigest");

    const invalidWeights = slowScenario();
    const invalidWeightMetadata = structuredClone(invalidWeights.metadata);
    invalidWeightMetadata.shardWeights = [0, 1];
    setSlowReceipt(invalidWeights.scenario, invalidWeightMetadata);
    const invalidWeightRes = await runScenario(invalidWeights.scenario);
    expect(invalidWeightRes.code).toBe(1);
    expect(invalidWeightRes.stderr).toContain("shardWeights");

    const outerTotal = slowScenario();
    setSlowReceipt(outerTotal.scenario, outerTotal.metadata, (receipt) => {
      (receipt.quality as Json).totalMutants = 11;
    });
    const outerTotalRes = await runScenario(outerTotal.scenario);
    expect(outerTotalRes.code).toBe(1);
    expect(outerTotalRes.stderr).toContain("quality.totalMutants");

    const outerKilled = slowScenario();
    setSlowReceipt(outerKilled.scenario, outerKilled.metadata, (receipt) => {
      ((receipt.quality as Json).counts as Json).Killed = 10;
    });
    const outerKilledRes = await runScenario(outerKilled.scenario);
    expect(outerKilledRes.code).toBe(1);
    expect(outerKilledRes.stderr).toContain("quality.counts.Killed");

    const score = slowScenario();
    const scoreMetadata = structuredClone(score.metadata);
    scoreMetadata.mutationScore = 91;
    setSlowReceipt(score.scenario, scoreMetadata);
    const scoreRes = await runScenario(score.scenario);
    expect(scoreRes.code).toBe(1);
    expect(scoreRes.stderr).toContain("mutationScore");

    const invalidating = slowScenario();
    const invalidatingMetadata = structuredClone(invalidating.metadata);
    (((invalidatingMetadata.shards as Json[])[0] as Json).counts as Json).CompileError = 1;
    setSlowReceipt(invalidating.scenario, invalidatingMetadata);
    const invalidatingRes = await runScenario(invalidating.scenario);
    expect(invalidatingRes.code).toBe(1);
    expect(invalidatingRes.stderr).toContain("invalidating");

    const missingCritical = slowScenario();
    const missingCriticalMetadata = structuredClone(missingCritical.metadata);
    ((missingCriticalMetadata.shards as Json[])[1] as Json).criticalCaseIds = SHARD_CRITICAL_IDS.slice(0, 7);
    setSlowReceipt(missingCritical.scenario, missingCriticalMetadata);
    const missingCriticalRes = await runScenario(missingCritical.scenario);
    expect(missingCriticalRes.code).toBe(1);
    expect(missingCriticalRes.stderr).toContain("criticalCaseIds");
  });

  test("rejects shard-entry and outer shardMerge H/B/M, runId, attempt, repository, and workflow mismatches", async () => {
    for (const [field, value] of [
      ["headSha", "d".repeat(40)],
      ["baseSha", "e".repeat(40)],
      ["testedMergeSha", "f".repeat(40)],
      ["evaluatedSha", "1".repeat(40)],
      ["runId", RUN + 1],
      ["attempt", 2],
    ] as [string, unknown][]) {
      const { scenario, metadata } = slowScenario();
      const changed = structuredClone(metadata);
      ((changed.shards as Json[])[0] as Json)[field] = value;
      setSlowReceipt(scenario, changed);
      const res = await runScenario(scenario);
      expect(res.code, `shard ${field}`).toBe(1);
      expect(res.stderr, `shard ${field}`).toContain(`shard 0 ${field}`);
    }

    for (const [field, value] of [
      ["headSha", "d".repeat(40)],
      ["baseSha", "e".repeat(40)],
      ["testedMergeSha", "f".repeat(40)],
      ["evaluatedSha", "1".repeat(40)],
      ["runId", RUN + 1],
      ["attempt", 2],
      ["repository", "other/repo"],
      ["workflow", ".github/workflows/other.yml"],
    ] as [string, unknown][]) {
      const { scenario, metadata } = slowScenario();
      const changed = structuredClone(metadata);
      changed[field] = value;
      setSlowReceipt(scenario, changed);
      const res = await runScenario(scenario);
      expect(res.code, `outer ${field}`).toBe(1);
      expect(res.stderr, `outer ${field}`).toContain(`quality.shardMerge ${field}`);
    }
  });

  test("rejects extra or missing shardMerge fields and wrong-typed shard fields", async () => {
    const cases: [string, (metadata: Json) => void][] = [
      ["missing shardMerge field", (metadata) => delete metadata.qualityInputsHash],
      ["extra shardMerge field", (metadata) => (metadata.extra = 1)],
      ["missing shard entry field", (metadata) => delete ((metadata.shards as Json[])[0] as Json).inputIntegrity],
      ["extra shard entry field", (metadata) => (((metadata.shards as Json[])[0] as Json).extra = true)],
      ["wrong-typed shard entry counts", (metadata) => (((metadata.shards as Json[])[0] as Json).counts = "bad")],
      [
        "tightening missing changedLineChecked",
        (metadata) => {
          metadata.mode = "tightening";
          delete ((metadata.shards as Json[])[0] as Json).changedLineChecked;
          delete ((metadata.shards as Json[])[1] as Json).changedLineChecked;
        },
      ],
    ];
    for (const [label, mutate] of cases) {
      const { scenario, metadata } = slowScenario();
      const changed = structuredClone(metadata);
      mutate(changed);
      setSlowReceipt(scenario, changed);
      const res = await runScenario(scenario);
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain("quality.shardMerge");
    }
  });

  test("rejects missing or tampered outer quality score and missing outer invalidating count keys", async () => {
    const fallbackScore = slowScenario();
    setSlowReceipt(fallbackScore.scenario, fallbackScore.metadata, (receipt) => {
      const quality = receipt.quality as Json;
      quality.mutationScore = quality.score;
      delete quality.score;
    });
    const fallbackRes = await runScenario(fallbackScore.scenario);
    expect(fallbackRes.code).toBe(1);
    expect(fallbackRes.stderr).toContain("outer g6-slow quality.score must be a finite number");

    const tamperedScore = slowScenario();
    setSlowReceipt(tamperedScore.scenario, tamperedScore.metadata, (receipt) => {
      (receipt.quality as Json).score = 99;
    });
    const tamperedRes = await runScenario(tamperedScore.scenario);
    expect(tamperedRes.code).toBe(1);
    expect(tamperedRes.stderr).toContain("outer g6-slow quality.score disagrees with the conservative shard sum");

    const missingInvalidating = slowScenario();
    setSlowReceipt(missingInvalidating.scenario, missingInvalidating.metadata, (receipt) => {
      delete ((receipt.quality as Json).counts as Json).CompileError;
    });
    const missingInvalidatingRes = await runScenario(missingInvalidating.scenario);
    expect(missingInvalidatingRes.code).toBe(1);
    expect(missingInvalidatingRes.stderr).toContain("outer g6-slow quality.counts.CompileError is missing");
  });

  test("rejects wrong, duplicate, missing, and short critical case declarations", async () => {
    const wrong = slowScenario();
    const wrongMetadata = structuredClone(wrong.metadata);
    for (const shard of wrongMetadata.shards as Json[]) {
      shard.criticalCaseIds = SHARD_CRITICAL_IDS.map((_, index) => `wrong-${index}`);
    }
    setSlowReceipt(wrong.scenario, wrongMetadata);
    const wrongRes = await runScenario(wrong.scenario);
    expect(wrongRes.code).toBe(1);
    expect(wrongRes.stderr).toContain("criticalCaseIds do not account");

    const duplicateEntry = slowScenario();
    const duplicateEntryMetadata = structuredClone(duplicateEntry.metadata);
    ((duplicateEntryMetadata.shards as Json[])[0] as Json).criticalCaseIds = [
      ...SHARD_CRITICAL_IDS.slice(0, 7),
      "critical-0",
    ];
    setSlowReceipt(duplicateEntry.scenario, duplicateEntryMetadata);
    const duplicateEntryRes = await runScenario(duplicateEntry.scenario);
    expect(duplicateEntryRes.code).toBe(1);
    expect(duplicateEntryRes.stderr).toContain("criticalCaseIds contains duplicate entries");

    const duplicateBootstrap = baseBootstrap();
    const duplicatedCritical = ((duplicateBootstrap.quality as Json).mutation as Json).critical as Json[];
    duplicatedCritical[7] = { ...duplicatedCritical[7], id: "critical-0" };
    const duplicateOuterRes = await runScenario(slowScenario({ bootstrap: duplicateBootstrap }).scenario);
    expect(duplicateOuterRes.code).toBe(1);
    expect(duplicateOuterRes.stderr).toContain("8 unique ids");

    const missingBootstrap = baseBootstrap();
    delete ((missingBootstrap.quality as Json).mutation as Json).critical;
    const missingCriticalRes = await runScenario(slowScenario({ bootstrap: missingBootstrap }).scenario);
    expect(missingCriticalRes.code).toBe(1);
    expect(missingCriticalRes.stderr).toContain("declare 8 critical cases");

    const shortBootstrap = baseBootstrap();
    ((shortBootstrap.quality as Json).mutation as Json).critical = SHARD_CRITICAL_IDS.slice(0, 7).map((id) => ({
      id,
    }));
    const shortCriticalRes = await runScenario(slowScenario({ bootstrap: shortBootstrap }).scenario);
    expect(shortCriticalRes.code).toBe(1);
    expect(shortCriticalRes.stderr).toContain("declare 8 critical cases");
  });

  test("rejects unsafe and duplicate tree paths, malformed tree metadata, missing sizes, and malformed dispositions", async () => {
    const baseTree = slowTreeEntries(slowScopeFiles({ "src/b.ts": "export const y = 3;\n" }));
    const cases: [string, Json[], string][] = [
      ["unsafe path", [{ ...(baseTree[0] as Json), path: "../escape.ts" }, ...baseTree.slice(1)], "unsafe path"],
      ["duplicate path", [baseTree[0] as Json, baseTree[0] as Json, ...baseTree.slice(1)], "duplicate path"],
      ["malformed mode", [{ ...(baseTree[0] as Json), mode: "10064" }, ...baseTree.slice(1)], "malformed mode"],
      ["malformed type", [{ ...(baseTree[0] as Json), type: "bad" }, ...baseTree.slice(1)], "malformed type"],
      ["malformed sha", [{ ...(baseTree[0] as Json), sha: "" }, ...baseTree.slice(1)], "malformed sha"],
    ];
    for (const [label, tree, expected] of cases) {
      const { scenario } = slowScenario({ trees: { [M]: { sha: M, truncated: false, tree } } });
      const res = await runScenario(scenario);
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
    }
    const missingSize = { ...(baseTree[0] as Json) };
    delete missingSize.size;
    const missingSizeRes = await runScenario(
      slowScenario({
        trees: { [M]: { sha: M, truncated: false, tree: [missingSize, ...baseTree.slice(1)] } },
      }).scenario,
    );
    expect(missingSizeRes.code).toBe(1);
    expect(missingSizeRes.stderr).toContain("missing a valid blob size");

    const dispositionsKey = `${M}:.superman/ci/mutation-dispositions.json`;
    const malformedDisposition = slowScenario({
      contentsOverrides: {
        [dispositionsKey]: {
          type: "file",
          encoding: "base64",
          content: encodeBase64(JSON.stringify({ version: 1, dispositions: [{ file: "src/app.ts", kind: "bogus" }] })),
        },
      },
    });
    const malformedDispositionRes = await runScenario(malformedDisposition.scenario);
    expect(malformedDispositionRes.code).toBe(1);
    expect(malformedDispositionRes.stderr).toContain("malformed disposition");

    const malformedVersion = slowScenario({
      contentsOverrides: {
        [dispositionsKey]: {
          type: "file",
          encoding: "base64",
          content: encodeBase64(JSON.stringify({ version: 2, dispositions: [] })),
        },
      },
    });
    const malformedVersionRes = await runScenario(malformedVersion.scenario);
    expect(malformedVersionRes.code).toBe(1);
    expect(malformedVersionRes.stderr).toContain("mutation-dispositions.json");
    expect(malformedVersionRes.stderr).toContain("malformed");
  });
});

type ShardTreeTestEvidence =
  | { status: "absent" }
  | { status: "loaded"; blobs: { path: string; size: number }[]; temporalFiles: string[] }
  | { status: "invalid"; reasons: string[] };

type ShardValidationResult = { ok: true; metadata: Json } | { ok: false; reasons: string[] };

function candidateShardMergeValidator(): (raw: unknown) => ShardValidationResult {
  const validator = (qualityAccounting as unknown as Record<string, unknown>).validateShardMergeMetadata;
  expect(typeof validator).toBe("function");
  return validator as (raw: unknown) => ShardValidationResult;
}

function shardEntry(metadata: Json, index = 0): Json {
  return (metadata.shards as Json[])[index] as Json;
}

function slowTreeTestEvidence(
  headFilesPatch: Record<string, string>,
  temporalFiles: string[] = [],
): ShardTreeTestEvidence {
  const files = slowScopeFiles(headFilesPatch);
  const blobs = Object.entries(files)
    .filter(([path]) => /^src\/.*\.ts$/u.test(path) && !/\.test\.ts$/u.test(path))
    .map(([path, text]) => ({ path, size: Buffer.byteLength(text, "utf8") }));
  return { status: "loaded", blobs, temporalFiles };
}

function qualityAccountingReasons(
  metadata: Json,
  options: {
    bootstrap?: Json;
    tree?: ShardTreeTestEvidence;
    omitTree?: boolean;
    mutateReceipt?: (receipt: Json) => void;
  } = {},
): string[] {
  const receipt = slowMergedReceipt(metadata, false);
  options.mutateReceipt?.(receipt);
  const pairedJob = {
    workflow: WORKFLOW,
    check: { workflow: WORKFLOW, job: "g6-slow", app: "github-actions" },
    run: { id: RUN, path: WORKFLOW, head_branch: BRANCH, run_number: 7, run_attempt: 1 },
    job: {
      id: 9002,
      name: "g6-slow",
      conclusion: "success",
      started_at: "2026-12-04T10:01:00Z",
      completed_at: "2026-12-04T10:25:00Z",
    },
    artifact: "",
    receipt,
  };
  const context = {
    bootstrap: options.bootstrap ?? baseBootstrap(),
    coveragePolicy: { status: "absent" as const },
    paired: [pairedJob],
    legPlatforms: new Map([["g6-slow", "linux-x64" as const]]),
    tree:
      options.omitTree === true
        ? undefined
        : (options.tree ?? slowTreeTestEvidence({ "src/b.ts": "export const y = 3;\n" })),
  };
  return qualityAccounting.evaluateQualityAccounting(context);
}

describe("merge-ready quality accounting shard-merge validation", () => {
  test("validates shardMerge metadata boundaries, field checks, and shard-entry constraints", () => {
    const validate = candidateShardMergeValidator();
    const { metadata } = slowScenario();
    expect(validate("bad")).toEqual({ ok: false, reasons: ["quality.shardMerge must be an object"] });
    expect(validate(metadata).ok).toBe(true);
    const withReason = structuredClone(metadata);
    shardEntry(withReason).inputIntegrity = { status: "pass", scope: "whole-tree", reason: "explained" };
    expect(validate(withReason).ok).toBe(true);
    const proposedWithTightening = structuredClone(metadata);
    Object.assign(shardEntry(proposedWithTightening), {
      changedLineChecked: true,
      changedOwnedFiles: [],
      newOwnedFiles: ["src/app.ts"],
      changedLineBlockingSurvivors: 0,
    });
    expect(validate(proposedWithTightening).ok).toBe(true);
    expect(validate(slowScenario({ mode: "tightening" }).metadata).ok).toBe(true);

    const topLevelCases: [string, (changed: Json) => void, string][] = [
      [
        "algorithm",
        (changed) => (changed.algorithm = "other"),
        "quality.shardMerge.algorithm must be lpt-blob-bytes/1",
      ],
      [
        "shardCount",
        (changed) => (changed.shardCount = 0),
        "quality.shardMerge.shardCount must be a positive safe integer",
      ],
      [
        "partitionDigest",
        (changed) => (changed.partitionDigest = "bad"),
        "quality.shardMerge.partitionDigest must be sha256 hex",
      ],
      [
        "shardWeights array",
        (changed) => (changed.shardWeights = "bad"),
        "quality.shardMerge.shardWeights must be an array",
      ],
      [
        "shardWeights length",
        (changed) => (changed.shardWeights = [1]),
        "quality.shardMerge.shardWeights length must equal shardCount",
      ],
      ["legOrder array", (changed) => (changed.legOrder = "bad"), "quality.shardMerge.legOrder must be an array"],
      ["legOrder empty", (changed) => (changed.legOrder = []), "quality.shardMerge.legOrder must not be empty"],
      [
        "legOrder too long",
        (changed) => (changed.legOrder = ["linux-x64", "linux-x64", "linux-x64"]),
        "quality.shardMerge.legOrder length must not exceed shardCount",
      ],
      [
        "legOrder non-canonical",
        (changed) => (changed.legOrder = ["linux-x64", "bogus"]),
        "quality.shardMerge.legOrder contains a non-canonical leg",
      ],
      [
        "legOrder non-string",
        (changed) => (changed.legOrder = ["linux-x64", 42]),
        "quality.shardMerge.legOrder contains a non-canonical leg",
      ],
      [
        "qualityInputsHash",
        (changed) => (changed.qualityInputsHash = "bad"),
        "quality.shardMerge.qualityInputsHash must be sha256 hex",
      ],
      [
        "prKind string",
        (changed) => (changed.prKind = "other"),
        "quality.shardMerge.prKind must be spec, ticket or chore",
      ],
      ["prKind type", (changed) => (changed.prKind = 42), "quality.shardMerge.prKind must be spec, ticket or chore"],
      ["runId", (changed) => (changed.runId = 0), "quality.shardMerge.runId must be a positive safe integer"],
      ["attempt", (changed) => (changed.attempt = 0), "quality.shardMerge.attempt must be a positive safe integer"],
      [
        "repository",
        (changed) => (changed.repository = ""),
        "quality.shardMerge.repository must be a non-empty string",
      ],
      ["workflow", (changed) => (changed.workflow = ""), "quality.shardMerge.workflow must be a non-empty string"],
      ["mode value", (changed) => (changed.mode = "other"), "quality.shardMerge.mode must be proposed or tightening"],
      ["mode type", (changed) => (changed.mode = 42), "quality.shardMerge.mode must be proposed or tightening"],
      ["counts object", (changed) => (changed.counts = "bad"), "quality.shardMerge.counts must be an object"],
      [
        "counts missing key",
        (changed) => delete (changed.counts as Json).Killed,
        "quality.shardMerge.counts is missing field Killed",
      ],
      [
        "counts extra key",
        (changed) => ((changed.counts as Json).extra = 1),
        "quality.shardMerge.counts has unexpected field extra",
      ],
      [
        "totalMutants negative",
        (changed) => (changed.totalMutants = -1),
        "quality.shardMerge.totalMutants must be a non-negative safe integer",
      ],
      [
        "totalMutants type",
        (changed) => (changed.totalMutants = "10"),
        "quality.shardMerge.totalMutants must be a non-negative safe integer",
      ],
      [
        "excluded negative",
        (changed) => (changed.excluded = -1),
        "quality.shardMerge.excluded must be a non-negative safe integer",
      ],
      [
        "excluded fractional",
        (changed) => (changed.excluded = 1.5),
        "quality.shardMerge.excluded must be a non-negative safe integer",
      ],
      [
        "excluded coercible",
        (changed) => (changed.excluded = "1"),
        "quality.shardMerge.excluded must be a non-negative safe integer",
      ],
      [
        "mutationScore type",
        (changed) => (changed.mutationScore = "90"),
        "quality.shardMerge.mutationScore must be a finite number",
      ],
      [
        "mutationScore infinite",
        (changed) => (changed.mutationScore = Number.POSITIVE_INFINITY),
        "quality.shardMerge.mutationScore must be a finite number",
      ],
      [
        "mutationScore NaN",
        (changed) => (changed.mutationScore = Number.NaN),
        "quality.shardMerge.mutationScore must be a finite number",
      ],
      ["shards array", (changed) => (changed.shards = "bad"), "quality.shardMerge.shards must be an array"],
      ["shards empty", (changed) => (changed.shards = []), "quality.shardMerge.shards must not be empty"],
      [
        "shards count",
        (changed) => (changed.shards = [shardEntry(changed)]),
        "quality.shardMerge.shards length must equal shardCount",
      ],
      [
        "missing field",
        (changed) => delete changed.qualityInputsHash,
        "quality.shardMerge is missing field qualityInputsHash",
      ],
      ["unexpected field", (changed) => (changed.extra = 1), "quality.shardMerge has unexpected field extra"],
    ];
    for (const key of ["headSha", "baseSha", "testedMergeSha", "evaluatedSha"] as const) {
      topLevelCases.push([
        `outer ${key}`,
        (changed) => (changed[key] = "bad"),
        `quality.shardMerge.${key} must be a commit SHA`,
      ]);
    }
    for (const weight of [0, -1, "1", Number.POSITIVE_INFINITY, Number.NaN] as const) {
      topLevelCases.push([
        `shardWeights entry ${String(weight)}`,
        (changed) => (changed.shardWeights = [weight, weight]),
        "quality.shardMerge.shardWeights entries must be positive finite numbers",
      ]);
    }
    for (const value of [-1, 1.5, "1"] as const) {
      topLevelCases.push([
        `counts value ${String(value)}`,
        (changed) => ((changed.counts as Json).Killed = value),
        "quality.shardMerge.counts.Killed must be a non-negative safe integer",
      ]);
    }
    for (const [label, mutate, expected] of topLevelCases) {
      const changed = structuredClone(metadata);
      mutate(changed);
      const result = validate(changed);
      expect(result.ok, label).toBe(false);
      if (!result.ok) expect(result.reasons, label).toContain(expected);
    }

    const entryPrefix = "quality.shardMerge.shards[0]";
    const entryCases: [string, (changed: Json) => void, string][] = [
      ["entry object", (changed) => ((changed.shards as unknown[])[0] = "bad"), `${entryPrefix} must be an object`],
      [
        "entry leg string",
        (changed) => (shardEntry(changed).leg = "bogus"),
        `${entryPrefix}.leg must be a canonical mutation shard leg`,
      ],
      [
        "entry leg type",
        (changed) => (shardEntry(changed).leg = 42),
        `${entryPrefix}.leg must be a canonical mutation shard leg`,
      ],
      [
        "inputIntegrity object",
        (changed) => (shardEntry(changed).inputIntegrity = "bad"),
        `${entryPrefix}.inputIntegrity must be an object`,
      ],
      [
        "inputIntegrity missing scope",
        (changed) => (shardEntry(changed).inputIntegrity = { status: "pass" }),
        `${entryPrefix}.inputIntegrity is missing field scope`,
      ],
      [
        "inputIntegrity scope",
        (changed) => (shardEntry(changed).inputIntegrity = { status: "pass", scope: "partial" }),
        `${entryPrefix}.inputIntegrity must record status pass and scope whole-tree`,
      ],
      [
        "inputIntegrity status",
        (changed) => (shardEntry(changed).inputIntegrity = { status: "fail", scope: "whole-tree" }),
        `${entryPrefix}.inputIntegrity must record status pass and scope whole-tree`,
      ],
      [
        "inputIntegrity empty reason",
        (changed) => (shardEntry(changed).inputIntegrity = { status: "pass", scope: "whole-tree", reason: "" }),
        `${entryPrefix}.inputIntegrity.reason must be a non-empty string when present`,
      ],
      [
        "ownedFiles array",
        (changed) => (shardEntry(changed).ownedFiles = ["ok", ""]),
        `${entryPrefix}.ownedFiles must be an array of non-empty strings`,
      ],
      ["counts object", (changed) => (shardEntry(changed).counts = "bad"), `${entryPrefix}.counts must be an object`],
      [
        "counts missing key",
        (changed) => delete (shardEntry(changed).counts as Json).Killed,
        `${entryPrefix}.counts is missing field Killed`,
      ],
      [
        "counts extra key",
        (changed) => ((shardEntry(changed).counts as Json).extra = 1),
        `${entryPrefix}.counts has unexpected field extra`,
      ],
      [
        "totalMutants",
        (changed) => (shardEntry(changed).totalMutants = -1),
        `${entryPrefix}.totalMutants must be a non-negative safe integer`,
      ],
      [
        "excluded",
        (changed) => (shardEntry(changed).excluded = -1),
        `${entryPrefix}.excluded must be a non-negative safe integer`,
      ],
      [
        "criticalCaseIds",
        (changed) => (shardEntry(changed).criticalCaseIds = "bad"),
        `${entryPrefix}.criticalCaseIds must be an array of non-empty strings`,
      ],
      [
        "changedLineChecked",
        (changed) => (shardEntry(changed).changedLineChecked = false),
        `${entryPrefix}.changedLineChecked must be true`,
      ],
      [
        "changedOwnedFiles",
        (changed) => (shardEntry(changed).changedOwnedFiles = "bad"),
        `${entryPrefix}.changedOwnedFiles must be an array of non-empty strings`,
      ],
      [
        "newOwnedFiles",
        (changed) => (shardEntry(changed).newOwnedFiles = "bad"),
        `${entryPrefix}.newOwnedFiles must be an array of non-empty strings`,
      ],
      [
        "changedLineBlockingSurvivors",
        (changed) => (shardEntry(changed).changedLineBlockingSurvivors = 1),
        `${entryPrefix}.changedLineBlockingSurvivors must be 0`,
      ],
    ];
    for (const key of ["headSha", "baseSha", "testedMergeSha", "evaluatedSha"] as const) {
      entryCases.push([
        `entry ${key}`,
        (changed) => (shardEntry(changed)[key] = "bad"),
        `${entryPrefix}.${key} must be a commit SHA`,
      ]);
    }
    entryCases.push(
      [
        "entry runId",
        (changed) => (shardEntry(changed).runId = 0),
        `${entryPrefix}.runId must be a positive safe integer`,
      ],
      [
        "entry attempt",
        (changed) => (shardEntry(changed).attempt = 0),
        `${entryPrefix}.attempt must be a positive safe integer`,
      ],
    );
    for (const value of [-1, 1.5, "1"] as const) {
      entryCases.push([
        `shard count Killed ${String(value)}`,
        (changed) => ((shardEntry(changed).counts as Json).Killed = value),
        `${entryPrefix}.counts.Killed must be a non-negative safe integer`,
      ]);
    }
    for (const [label, mutate, expected] of entryCases) {
      const changed = structuredClone(metadata);
      mutate(changed);
      const result = validate(changed);
      expect(result.ok, label).toBe(false);
      if (!result.ok) expect(result.reasons, label).toContain(expected);
    }
  });

  test("reports shard, aggregate, outer, score, mode, critical, and tree accounting disagreements", () => {
    const prefix = "execution identity: job g6-slow: quality.shardMerge";
    const { metadata } = slowScenario();
    const countCases: [string, (changed: Json) => void, string][] = [
      [
        "shard totalMutants",
        (changed) => (shardEntry(changed).totalMutants = 999),
        `${prefix} shard 0 totalMutants disagrees with counts.totalMutants`,
      ],
      [
        "shard excluded",
        (changed) => (shardEntry(changed).excluded = 2),
        `${prefix} shard 0 excluded disagrees with counts.excluded`,
      ],
      [
        "shard scored",
        (changed) => ((shardEntry(changed).counts as Json).Killed = 3),
        `${prefix} shard 0 scored counts do not sum to totalMutants`,
      ],
      [
        "aggregate Killed",
        (changed) => ((changed.counts as Json).Killed = 10),
        `${prefix} counts.Killed disagrees with the sum across shards`,
      ],
      [
        "aggregate totalMutants vs counts",
        (changed) => ((changed.counts as Json).totalMutants = 11),
        `${prefix} totalMutants disagrees with counts.totalMutants`,
      ],
      [
        "aggregate excluded vs counts",
        (changed) => ((changed.counts as Json).excluded = 1),
        `${prefix} excluded disagrees with counts.excluded`,
      ],
      [
        "aggregate totalMutants vs sum",
        (changed) => (changed.totalMutants = 11),
        `${prefix} totalMutants disagrees with the sum across shards`,
      ],
      [
        "aggregate excluded vs sum",
        (changed) => (changed.excluded = 1),
        `${prefix} excluded disagrees with the sum across shards`,
      ],
    ];
    for (const [label, mutate, expected] of countCases) {
      const changed = structuredClone(metadata);
      mutate(changed);
      expect(qualityAccountingReasons(changed), label).toContain(expected);
    }

    const firstCounts = slowCount(4, 2);
    firstCounts.NoCoverage = 2;
    firstCounts.Timeout = 1;
    firstCounts.totalMutants = 9;
    const positiveCounts = slowScenario({ counts: [firstCounts, slowCount(5, 0)] });
    expect(qualityAccountingReasons(positiveCounts.metadata)).toEqual([]);

    const zeroCounts = slowScenario({ counts: [slowCount(0, 0), slowCount(0, 0)] });
    expect(qualityAccountingReasons(zeroCounts.metadata)).toEqual([
      `${prefix} totalMutants across shards must be positive`,
      `${prefix} outer g6-slow quality.totalMutants must be positive`,
    ]);

    const outerCases: [string, (receipt: Json) => void, string][] = [
      [
        "outer counts missing",
        (receipt) => delete (receipt.quality as Json).counts,
        `${prefix} outer g6-slow quality.counts is missing`,
      ],
      [
        "outer count invalid scalar",
        (receipt) => (((receipt.quality as Json).counts as Json).Killed = -1),
        `${prefix} outer g6-slow quality.counts.Killed must be a non-negative safe integer`,
      ],
      [
        "outer count invalid type",
        (receipt) => (((receipt.quality as Json).counts as Json).Survived = "1"),
        `${prefix} outer g6-slow quality.counts.Survived must be a non-negative safe integer`,
      ],
      [
        "outer count disagrees",
        (receipt) => (((receipt.quality as Json).counts as Json).Killed = 10),
        `${prefix} outer g6-slow quality.counts.Killed disagrees with the sum across shards`,
      ],
      [
        "outer invalidating count",
        (receipt) => (((receipt.quality as Json).counts as Json).CompileError = 1),
        `${prefix} outer g6-slow quality.counts.CompileError must be zero`,
      ],
      [
        "outer totalMutants type",
        (receipt) => ((receipt.quality as Json).totalMutants = "10"),
        `${prefix} outer g6-slow quality.totalMutants must be a non-negative safe integer`,
      ],
      [
        "outer totalMutants negative",
        (receipt) => ((receipt.quality as Json).totalMutants = -1),
        `${prefix} outer g6-slow quality.totalMutants must be a non-negative safe integer`,
      ],
      [
        "outer totalMutants zero",
        (receipt) => ((receipt.quality as Json).totalMutants = 0),
        `${prefix} outer g6-slow quality.totalMutants must be positive`,
      ],
      [
        "outer totalMutants disagrees",
        (receipt) => ((receipt.quality as Json).totalMutants = 11),
        `${prefix} outer g6-slow quality.totalMutants disagrees with the sum across shards`,
      ],
    ];
    for (const [label, mutateReceipt, expected] of outerCases) {
      expect(qualityAccountingReasons(metadata, { mutateReceipt }), label).toContain(expected);
    }

    const finiteScoreMessage = `${prefix} outer g6-slow quality.score must be a finite number`;
    const invalidScores: [string, (receipt: Json) => void][] = [
      ["missing score", (receipt) => delete (receipt.quality as Json).score],
      ["string score", (receipt) => ((receipt.quality as Json).score = "90")],
      ["infinite score", (receipt) => ((receipt.quality as Json).score = Number.POSITIVE_INFINITY)],
      ["NaN score", (receipt) => ((receipt.quality as Json).score = Number.NaN)],
    ];
    for (const [label, mutateReceipt] of invalidScores) {
      expect(qualityAccountingReasons(metadata, { mutateReceipt }), label).toContain(finiteScoreMessage);
    }
    expect(
      qualityAccountingReasons(metadata, { mutateReceipt: (receipt) => ((receipt.quality as Json).score = 99) }),
    ).toContain(`${prefix} mutationScore disagrees with outer g6-slow quality.score`);

    const scoreVsMutation = `${prefix} outer g6-slow quality.score disagrees with quality.mutationScore`;
    expect(
      qualityAccountingReasons(metadata, {
        mutateReceipt: (receipt) => {
          const quality = receipt.quality as Json;
          quality.score = 90;
          quality.mutationScore = 80;
        },
      }),
    ).toEqual([scoreVsMutation]);
    expect(
      qualityAccountingReasons(metadata, {
        mutateReceipt: (receipt) => {
          const quality = receipt.quality as Json;
          quality.score = 90;
          quality.mutationScore = 90;
        },
      }),
    ).toEqual([]);
    expect(
      qualityAccountingReasons(metadata, {
        mutateReceipt: (receipt) => {
          const quality = receipt.quality as Json;
          delete quality.score;
          quality.mutationScore = 80;
        },
      }),
    ).toEqual([finiteScoreMessage]);

    const modeMessage = `${prefix} mode disagrees with outer g6-slow quality.mode`;
    expect(
      qualityAccountingReasons(metadata, {
        mutateReceipt: (receipt) => ((receipt.quality as Json).mode = "tightening"),
      }),
    ).toEqual([modeMessage]);
    expect(
      qualityAccountingReasons(metadata, {
        mutateReceipt: (receipt) => delete (receipt.quality as Json).mode,
      }),
    ).toEqual([]);

    const declareMessage = `${prefix} requires bootstrap.json quality.mutation.critical to declare 8 critical cases`;
    const uniqueMessage = `${prefix} requires bootstrap.json quality.mutation.critical to contain 8 unique ids`;
    const missingQualityBootstrap = baseBootstrap();
    missingQualityBootstrap.quality = {};
    expect(qualityAccountingReasons(metadata, { bootstrap: missingQualityBootstrap })).toEqual([declareMessage]);
    const shortCriticalBootstrap = baseBootstrap();
    ((shortCriticalBootstrap.quality as Json).mutation as Json).critical = SHARD_CRITICAL_IDS.slice(0, 7).map((id) => ({
      id,
    }));
    expect(qualityAccountingReasons(metadata, { bootstrap: shortCriticalBootstrap })).toEqual([declareMessage]);
    const malformedCriticalBootstrap = baseBootstrap();
    ((malformedCriticalBootstrap.quality as Json).mutation as Json).critical = [
      ...SHARD_CRITICAL_IDS.slice(0, 7).map((id) => ({ id })),
      42,
    ];
    expect(qualityAccountingReasons(metadata, { bootstrap: malformedCriticalBootstrap })).toEqual([uniqueMessage]);
    const duplicateCriticalBootstrap = baseBootstrap();
    const duplicatedCritical = ((duplicateCriticalBootstrap.quality as Json).mutation as Json).critical as Json[];
    duplicatedCritical[7] = { ...duplicatedCritical[7], id: "critical-0" };
    expect(qualityAccountingReasons(metadata, { bootstrap: duplicateCriticalBootstrap })).toEqual([uniqueMessage]);

    const extraCritical = structuredClone(metadata);
    shardEntry(extraCritical).criticalCaseIds = [...SHARD_CRITICAL_IDS, "critical-extra"];
    const accountMessage = `${prefix} shard 0 criticalCaseIds do not account for all declared critical cases`;
    expect(qualityAccountingReasons(extraCritical)).toEqual([accountMessage]);
    const wrongCritical = structuredClone(metadata);
    shardEntry(wrongCritical).criticalCaseIds = [...SHARD_CRITICAL_IDS.slice(0, 7), "wrong-7"];
    expect(qualityAccountingReasons(wrongCritical)).toEqual([accountMessage]);

    expect(
      qualityAccountingReasons(metadata, {
        mutateReceipt: (receipt) => ((receipt.quality as Json).shard = undefined),
      }),
    ).toEqual([]);
    expect(
      qualityAccountingReasons(metadata, {
        mutateReceipt: (receipt) => ((receipt.quality as Json).shardMerge = undefined),
      }),
    ).toEqual([]);

    const requiresG6 = "execution identity: job g6-slow quality.shardMerge requires G6 pass, not G6 ";
    const g6Cases: [string, Json[], string][] = [
      ["missing", [], `${requiresG6}missing`],
      ["null status", [{ gate: "G6", status: null }], `${requiresG6}missing`],
      ["falsy status", [{ gate: "G6", status: false }], `${requiresG6}false`],
      ["n/a", [{ gate: "G6", status: "n/a", reason: "within budget" }], `${requiresG6}n/a`],
      ["fail", [{ gate: "G6", status: "fail", reason: "broken" }], `${requiresG6}fail`],
    ];
    for (const [label, results, expected] of g6Cases) {
      const reasons = qualityAccountingReasons(metadata, {
        mutateReceipt: (receipt) => (receipt.results = results),
      });
      expect(reasons, label).toContain(expected);
    }

    const patch = { "src/b.ts": "export const y = 3;\n" };
    const treeScenario = slowScenario({ headFilesPatch: patch });
    const tree = slowTreeTestEvidence(patch);
    expect(qualityAccountingReasons(treeScenario.metadata)).toEqual([]);
    expect(qualityAccountingReasons(treeScenario.metadata, { tree: { status: "absent" } })).toEqual([
      `${prefix} requires loaded Forge Git-tree evidence`,
    ]);
    expect(qualityAccountingReasons(treeScenario.metadata, { omitTree: true })).toEqual([
      `${prefix} requires loaded Forge Git-tree evidence`,
    ]);
    expect(qualityAccountingReasons(treeScenario.metadata, { tree })).toEqual([]);
    expect(
      qualityAccountingReasons(treeScenario.metadata, {
        tree: { status: "invalid", reasons: ["tree boom"] },
      }),
    ).toEqual([`${prefix} tree boom`]);

    const ownedMismatch = structuredClone(treeScenario.metadata);
    shardEntry(ownedMismatch).ownedFiles = ["src/b.ts"];
    expect(qualityAccountingReasons(ownedMismatch, { tree })).toContain(
      `${prefix} shard 0 ownedFiles disagree with evaluatedSha Git tree partition`,
    );

    const legMismatch = structuredClone(treeScenario.metadata);
    shardEntry(legMismatch).leg = "linux-arm64";
    expect(qualityAccountingReasons(legMismatch, { tree })).toContain(
      `${prefix} shard 0 leg disagrees with evaluatedSha Git tree partition`,
    );

    const overlap = structuredClone(treeScenario.metadata);
    shardEntry(overlap).ownedFiles = ["src/app.ts", "src/b.ts"];
    shardEntry(overlap, 1).ownedFiles = ["src/b.ts"];
    expect(qualityAccountingReasons(overlap, { tree })).toContain(`${prefix} shard 1 ownedFiles overlap on src/b.ts`);

    const outOfScope = structuredClone(treeScenario.metadata);
    shardEntry(outOfScope).ownedFiles = ["src/extra.ts"];
    expect(qualityAccountingReasons(outOfScope, { tree })).toContain(
      `${prefix} shard 0 ownedFiles contain out-of-scope src/extra.ts`,
    );

    const omitted = structuredClone(treeScenario.metadata);
    shardEntry(omitted, 1).ownedFiles = [];
    expect(qualityAccountingReasons(omitted, { tree })).toContain(`${prefix} shards omit scope file src/b.ts`);
  });
});

type ForgeReply = {
  stdout?: string;
  stderr?: string;
  code?: number | null;
  chunks?: string[];
  throwError?: Error;
};

type ForgeTreeEvidenceShape =
  | { status: "absent" }
  | { status: "loaded"; blobs: { path: string; size: number }[]; temporalFiles: string[] }
  | { status: "invalid"; reasons: string[] };

type ForgeTreeLoader = (
  context: { cwd: string; host: ExecHost; env: Record<string, string | undefined>; repo: string },
  evaluatedSha: string,
  bootstrap: Record<string, unknown> | undefined,
) => Promise<ForgeTreeEvidenceShape>;

const dispositionsPathForTests = ".superman/ci/mutation-dispositions.json";
const scopedBootstrapForTests: Json = {
  quality: { mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"] } },
};

async function requireForgeTreeLoader(): Promise<ForgeTreeLoader> {
  let loaded: unknown;
  try {
    loaded = await import("../src/mergeReady/qualityAccounting.ts");
  } catch {
    loaded = undefined;
  }
  const moduleRecord = typeof loaded === "object" && loaded !== null ? (loaded as Record<string, unknown>) : undefined;
  const loader = moduleRecord?.loadShardTreeEvidence;
  expect(typeof loader).toBe("function");
  return loader as ForgeTreeLoader;
}

function forgeTreeContext(handler: (args: string[]) => ForgeReply) {
  class ForgeCommand {
    private readonly reply: ForgeReply;
    constructor(program: string, options: { args: string[] }) {
      this.reply = handler([program, ...options.args]);
      if (this.reply.throwError) throw this.reply.throwError;
    }
    spawn() {
      const chunks = this.reply.chunks ?? [this.reply.stdout ?? ""];
      const makeStream = (values: string[]) =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const value of values) {
              if (value) controller.enqueue(new TextEncoder().encode(value));
            }
            controller.close();
          },
        });
      return {
        pid: 1,
        stdout: makeStream(chunks),
        stderr: makeStream([this.reply.stderr ?? ""]),
        status: Promise.resolve({ code: this.reply.code ?? 0, signal: null }),
        kill() {},
      };
    }
  }
  const host: ExecHost = {
    Command: ForgeCommand as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
  };
  return { cwd: "/fake", host, env: { PATH: "/bin" }, repo: REPO };
}

function forgeTreeReply(tree: unknown): ForgeReply {
  return { stdout: JSON.stringify(tree), stderr: "", code: 0 };
}

function githubContentsReply(text: string): ForgeReply {
  return {
    stdout: JSON.stringify({ type: "file", encoding: "base64", content: encodeBase64(text) }),
    stderr: "",
    code: 0,
  };
}

function treeEntryForTests(overrides: Json = {}): Json {
  return {
    path: "src/a.ts",
    mode: "100644",
    type: "blob",
    size: 10,
    sha: "a".repeat(40),
    ...overrides,
  };
}

function treeDocForTests(entries: unknown[], extra: Json = {}): Json {
  return { sha: M, truncated: false, tree: entries, ...extra };
}

async function loadForgeTreeEvidenceForTests(options: {
  loader: ForgeTreeLoader;
  treeReply: ForgeReply;
  dispositionsReply?: ForgeReply;
  bootstrap?: Record<string, unknown> | undefined;
  sha?: string;
}): Promise<ForgeTreeEvidenceShape> {
  const dispositions = options.dispositionsReply ?? {
    stdout: "",
    stderr: "gh: Not Found (HTTP 404)\n",
    code: 1,
  };
  const context = forgeTreeContext((args) =>
    args.some((arg) => arg.includes("/git/trees/")) ? options.treeReply : dispositions,
  );
  return options.loader(context, options.sha ?? M, options.bootstrap);
}

async function loadTreeForTests(
  loader: ForgeTreeLoader,
  tree: unknown,
  options: {
    bootstrap?: Record<string, unknown> | undefined;
    dispositionsReply?: ForgeReply;
    treeReply?: ForgeReply;
  } = {},
): Promise<ForgeTreeEvidenceShape> {
  return loadForgeTreeEvidenceForTests({
    loader,
    treeReply: options.treeReply ?? forgeTreeReply(tree),
    dispositionsReply: options.dispositionsReply,
    bootstrap: "bootstrap" in options ? options.bootstrap : scopedBootstrapForTests,
  });
}

type ExecutionIdentityResultShape = {
  reasons: string[];
  legPlatforms: Map<string, string>;
  shardRuntime: { jobName: string; evaluatedSha: unknown; runtimeIdentity: unknown; platform?: string }[];
};

type ExecutionIdentityEvaluator = (input: Record<string, unknown>) => ExecutionIdentityResultShape;

async function requireExecutionIdentityEvaluator(): Promise<ExecutionIdentityEvaluator> {
  const loaded: unknown = await import("../src/mergeReady/executionIdentities.ts");
  const evaluator = (loaded as Record<string, unknown>).evaluateExecutionIdentities;
  expect(typeof evaluator).toBe("function");
  return evaluator as ExecutionIdentityEvaluator;
}

async function requireClaimsSlowJob(): Promise<(item: Record<string, unknown>) => boolean> {
  const loaded: unknown = await import("../src/mergeReady/types.ts");
  const claims = (loaded as Record<string, unknown>).claimsSlowJob;
  expect(typeof claims).toBe("function");
  return claims as (item: Record<string, unknown>) => boolean;
}

function executionIdentityBundle(profiles: Json): Json {
  return {
    bootstrap: { status: "absent" },
    toolAssets: { status: "absent" },
    executionProfiles: { status: "ok", source: "forge", data: profiles },
    coverage: { status: "absent" },
    broadAuditState: { status: "absent" },
  };
}

function identitySlowJobForTests(name = "g6-slow", id = 9002, overrides: Json = {}): Json {
  return {
    id,
    name,
    conclusion: "success",
    run_attempt: 1,
    started_at: "2026-12-04T10:01:00Z",
    completed_at: "2026-12-04T10:25:00Z",
    labels: ["self-hosted", "Linux", "X64", "r3dlex-org"],
    runner_id: 102,
    runner_name: "r3dlex-x64-1",
    runner_group_id: 10,
    runner_group_name: "r3dlex-pr",
    ...overrides,
  };
}

type IdentityPairedOptions = {
  metadata?: Json;
  checkJob?: string;
  jobName?: string;
  jobOverrides?: Json;
  receiptMutate?: (receipt: Json) => void;
};

function identityPairedItem(options: IdentityPairedOptions = {}): Json {
  const metadata = options.metadata ?? slowScenario().metadata;
  const checkJob = options.checkJob ?? "g6-slow";
  const jobName = options.jobName ?? "g6-slow";
  const receipt = slowMergedReceipt(metadata, false);
  (receipt.executionIdentity as Json).job = jobName;
  options.receiptMutate?.(receipt);
  return {
    workflow: WORKFLOW,
    check: { workflow: WORKFLOW, job: checkJob, app: "github-actions" },
    run: { id: RUN, path: WORKFLOW, head_branch: BRANCH, run_number: 7, run_attempt: 1 },
    job: identitySlowJobForTests(jobName, 9002, options.jobOverrides),
    artifact: "",
    receipt,
  };
}

function identityShardJobsForTests(metadata: Json, omit: string[] = []): Json[] {
  const jobs = slowJobs(metadata.shardCount as number, false) as Json[];
  return jobs
    .filter((job) => typeof job.name === "string" && (job.name as string).startsWith("g6-slow-shard"))
    .filter((job) => !omit.includes(job.name as string))
    .map((job) => ({ job, checkRunApp: "github-actions" }));
}

function identitySlowJobsForTests(metadata: Json): Json[] {
  return (slowJobs(metadata.shardCount as number, false) as Json[]).filter((job) => job.name === "g6-slow");
}

function identityShardForTests(
  metadata: Json,
  options: { shardJobs?: Json[]; slowJobs?: Json[]; runAttempt?: number } = {},
): Json {
  return {
    workflow: WORKFLOW,
    repository: REPO,
    run: {
      id: RUN,
      path: WORKFLOW,
      head_branch: BRANCH,
      run_number: 7,
      run_attempt: options.runAttempt ?? 1,
    },
    slowJobs: options.slowJobs ?? identitySlowJobsForTests(metadata),
    shardJobs: options.shardJobs ?? identityShardJobsForTests(metadata),
  };
}

function identityInputForTests(options: {
  metadata?: Json;
  paired?: Json[];
  prKind?: "spec" | "ticket" | "chore";
  profiles?: Json;
  shard?: Json | undefined;
  receiptMutate?: (receipt: Json) => void;
}): Record<string, unknown> {
  const metadata = options.metadata ?? slowScenario().metadata;
  const profiles = options.profiles ?? slowProfiles(metadata.shardCount as number);
  const paired = options.paired ?? [identityPairedItem({ metadata, receiptMutate: options.receiptMutate })];
  const shard = "shard" in options ? options.shard : identityShardForTests(metadata);
  const input: Record<string, unknown> = {
    bundle: executionIdentityBundle(profiles),
    commentsConfig: undefined,
    paired,
    shard,
  };
  if (options.prKind !== undefined) input.prKind = options.prKind;
  return input;
}

describe("merge-ready forge tree scope, metadata, and disposition loading", () => {
  test("loads tree scope defaults, custom includes, exclusions, and validates bootstrap scope", async () => {
    const loader = await requireForgeTreeLoader();
    expect(await loadTreeForTests(loader, treeDocForTests([treeEntryForTests()]), { bootstrap: undefined })).toEqual({
      status: "invalid",
      reasons: ["protected .superman/ci/bootstrap.json is unavailable for evaluated tree scope"],
    });

    const defaultTree = treeDocForTests([
      treeEntryForTests({ path: "src/a.ts", size: 10 }),
      treeEntryForTests({ path: "src/app.test.ts", size: 20 }),
      treeEntryForTests({ path: "docs/readme.md", size: 30 }),
    ]);
    for (const bootstrap of [{}, { quality: {} }, { quality: { mutation: {} } }]) {
      expect(await loadTreeForTests(loader, defaultTree, { bootstrap })).toEqual({
        status: "loaded",
        blobs: [{ path: "src/a.ts", size: 10 }],
        temporalFiles: [],
      });
    }

    const excludedTree = treeDocForTests([
      treeEntryForTests({ path: "src/a.ts", size: 10 }),
      treeEntryForTests({ path: "src/secret.ts", size: 20 }),
    ]);
    expect(
      await loadTreeForTests(loader, excludedTree, {
        bootstrap: { quality: { mutation: { scope: ["src/**/*.ts", "!src/secret.ts"] } } },
      }),
    ).toEqual({
      status: "loaded",
      blobs: [{ path: "src/a.ts", size: 10 }],
      temporalFiles: [],
    });

    const customTree = treeDocForTests([
      treeEntryForTests({ path: "lib/x.ts", size: 5 }),
      treeEntryForTests({ path: "src/a.ts", size: 10 }),
    ]);
    expect(
      await loadTreeForTests(loader, customTree, {
        bootstrap: { quality: { mutation: { scope: ["lib/**/*.ts"] } } },
      }),
    ).toEqual({
      status: "loaded",
      blobs: [{ path: "lib/x.ts", size: 5 }],
      temporalFiles: [],
    });

    const invalidScopeReason = "bootstrap.json quality.mutation.scope must be a non-empty string array";
    for (const scope of ["bad", [], 42]) {
      const result = await loadTreeForTests(loader, defaultTree, {
        bootstrap: { quality: { mutation: { scope } } },
      });
      expect(result, JSON.stringify(scope)).toEqual({
        status: "invalid",
        reasons: [invalidScopeReason],
      });
    }
    for (const scope of [
      ["src/**/*.ts", ""],
      ["src/**/*.ts", 42],
    ]) {
      const result = await loadTreeForTests(loader, defaultTree, {
        bootstrap: { quality: { mutation: { scope } } },
      });
      expect(result, JSON.stringify(scope)).toEqual({
        status: "invalid",
        reasons: ["bootstrap.json quality.mutation.scope contains an invalid pattern"],
      });
    }
    expect(
      await loadTreeForTests(loader, defaultTree, {
        bootstrap: { quality: { mutation: { scope: ["src/**/*.ts", "!"] } } },
      }),
    ).toEqual({
      status: "invalid",
      reasons: ["bootstrap.json quality.mutation.scope contains an empty exclusion"],
    });
    expect(
      await loadTreeForTests(loader, defaultTree, {
        bootstrap: { quality: { mutation: { scope: ["!src/secret.ts"] } } },
      }),
    ).toEqual({
      status: "invalid",
      reasons: ["bootstrap.json quality.mutation.scope has no inclusion pattern"],
    });
  });

  test("validates tree metadata, paths, modes, types, shas, sizes, and blob order", async () => {
    const loader = await requireForgeTreeLoader();
    expect(await loadTreeForTests(loader, treeDocForTests([treeEntryForTests()]))).toEqual({
      status: "loaded",
      blobs: [{ path: "src/a.ts", size: 10 }],
      temporalFiles: [],
    });
    expect(await loadTreeForTests(loader, null)).toEqual({
      status: "invalid",
      reasons: ["evaluatedSha Git tree response must be an object"],
    });
    expect(await loadTreeForTests(loader, { sha: M, tree: [treeEntryForTests()] })).toEqual({
      status: "loaded",
      blobs: [{ path: "src/a.ts", size: 10 }],
      temporalFiles: [],
    });
    expect(await loadTreeForTests(loader, treeDocForTests([treeEntryForTests()], { truncated: true }))).toEqual({
      status: "invalid",
      reasons: ["evaluatedSha Git tree is truncated"],
    });
    expect(await loadTreeForTests(loader, treeDocForTests([treeEntryForTests()], { truncated: "yes" }))).toEqual({
      status: "invalid",
      reasons: ["evaluatedSha Git tree truncated flag must be a boolean"],
    });
    expect(await loadTreeForTests(loader, { sha: M, truncated: false, tree: "bad" })).toEqual({
      status: "invalid",
      reasons: ["evaluatedSha Git tree response must contain a tree array"],
    });
    expect(await loadTreeForTests(loader, treeDocForTests([null, treeEntryForTests()]))).toEqual({
      status: "invalid",
      reasons: ["evaluatedSha Git tree contains a non-object entry"],
    });

    for (const path of ["../escape.ts", "src/\u0001a.ts", "src/\u001f.ts", "src/\u007f.ts", "src\\bad.ts"]) {
      const result = await loadTreeForTests(loader, treeDocForTests([treeEntryForTests({ path })]));
      expect(result, path).toEqual({
        status: "invalid",
        reasons: [`evaluatedSha Git tree contains an unsafe path ${String(path)}`],
      });
    }

    expect(await loadTreeForTests(loader, treeDocForTests([treeEntryForTests(), treeEntryForTests()]))).toEqual({
      status: "invalid",
      reasons: ["evaluatedSha Git tree contains duplicate path src/a.ts"],
    });

    for (const mode of ["10064", "1006440", "100644x", "x100644", "abcdef", "100648", "10066a", 100644]) {
      const result = await loadTreeForTests(loader, treeDocForTests([treeEntryForTests({ mode })]));
      expect(result, String(mode)).toEqual({
        status: "invalid",
        reasons: ["evaluatedSha Git tree entry src/a.ts has a malformed mode"],
      });
    }
    for (const type of ["tag", "bad", ""]) {
      const result = await loadTreeForTests(loader, treeDocForTests([treeEntryForTests({ type })]));
      expect(result, type).toEqual({
        status: "invalid",
        reasons: ["evaluatedSha Git tree entry src/a.ts has a malformed type"],
      });
    }

    for (const entry of [
      treeEntryForTests({ mode: "160000", type: "blob" }),
      treeEntryForTests({ mode: "100644", type: "commit" }),
    ]) {
      expect(await loadTreeForTests(loader, treeDocForTests([entry])), JSON.stringify(entry)).toEqual({
        status: "invalid",
        reasons: ["evaluatedSha Git tree scope entry src/a.ts is a submodule"],
      });
    }
    for (const entry of [
      treeEntryForTests({ type: "tree", mode: "100644" }),
      treeEntryForTests({ type: "blob", mode: "100664" }),
    ]) {
      expect(await loadTreeForTests(loader, treeDocForTests([entry])), JSON.stringify(entry)).toEqual({
        status: "invalid",
        reasons: ["evaluatedSha Git tree scope entry src/a.ts is not a regular file"],
      });
    }

    const entryWithoutSha = treeEntryForTests();
    delete entryWithoutSha.sha;
    expect(await loadTreeForTests(loader, treeDocForTests([entryWithoutSha]))).toEqual({
      status: "loaded",
      blobs: [{ path: "src/a.ts", size: 10 }],
      temporalFiles: [],
    });
    for (const entrySha of ["", 123, null]) {
      const result = await loadTreeForTests(loader, treeDocForTests([treeEntryForTests({ sha: entrySha })]));
      expect(result, JSON.stringify(entrySha)).toEqual({
        status: "invalid",
        reasons: ["evaluatedSha Git tree entry src/a.ts has a malformed sha"],
      });
    }

    const entryWithoutSize = treeEntryForTests();
    delete entryWithoutSize.size;
    expect(await loadTreeForTests(loader, treeDocForTests([entryWithoutSize]))).toEqual({
      status: "invalid",
      reasons: ["evaluatedSha Git tree scope entry src/a.ts is missing a valid blob size"],
    });
    expect(
      await loadTreeForTests(loader, treeDocForTests([treeEntryForTests({ path: "src/empty.ts", size: 0 })])),
    ).toEqual({
      status: "loaded",
      blobs: [{ path: "src/empty.ts", size: 0 }],
      temporalFiles: [],
    });
    for (const size of [-1, 1.5, "10", null, 9007199254740992]) {
      const entry = treeEntryForTests({ path: "docs/readme.md", size });
      const result = await loadTreeForTests(loader, treeDocForTests([entry]));
      expect(result, JSON.stringify(size)).toEqual({
        status: "invalid",
        reasons: ["evaluatedSha Git tree entry docs/readme.md has an invalid size"],
      });
    }

    for (const paths of [
      ["src/z.ts", "src/a.ts", "src/m.ts"],
      ["src/a.ts", "src/b.ts", "src/c.ts"],
      ["src/c.ts", "src/b.ts", "src/a.ts"],
    ]) {
      const entries = paths.map((path, index) => treeEntryForTests({ path, size: index + 1 }));
      const expected = [...paths].sort().map((path) => ({ path, size: paths.indexOf(path) + 1 }));
      expect(await loadTreeForTests(loader, treeDocForTests(entries)), paths.join(",")).toEqual({
        status: "loaded",
        blobs: expected,
        temporalFiles: [],
      });
    }
    const mixedPaths = [
      "src/z.ts",
      "src/Z.ts",
      "src/0.ts",
      "src/Z9.ts",
      "src/a.b.ts",
      "src/a/b.ts",
      "src/_x.ts",
      "src/A-1.ts",
    ];
    const mixedExpected = [
      "src/0.ts",
      "src/A-1.ts",
      "src/Z.ts",
      "src/Z9.ts",
      "src/_x.ts",
      "src/a.b.ts",
      "src/a/b.ts",
      "src/z.ts",
    ];
    expect(
      await loadTreeForTests(
        loader,
        treeDocForTests(mixedPaths.map((path, index) => treeEntryForTests({ path, size: index + 1 }))),
      ),
    ).toEqual({
      status: "loaded",
      blobs: mixedExpected.map((path) => ({ path, size: mixedPaths.indexOf(path) + 1 })),
      temporalFiles: [],
    });
  });

  test("loads, sorts, and deduplicates temporal dispositions and rejects malformed or undecodable documents", async () => {
    const loader = await requireForgeTreeLoader();
    const what = `${dispositionsPathForTests} at ${M}`;
    const tree = treeDocForTests([treeEntryForTests()]);
    const validDispositions = JSON.stringify({
      version: 1,
      dispositions: [
        { file: "src/z.ts", kind: "temporal" },
        { file: "src/a.ts", kind: "temporal" },
        { file: "src/b.ts", kind: "equivalent" },
        { file: "src/z.ts", kind: "temporal" },
      ],
    });
    expect(
      await loadForgeTreeEvidenceForTests({
        loader,
        treeReply: forgeTreeReply(tree),
        dispositionsReply: githubContentsReply(validDispositions),
        bootstrap: scopedBootstrapForTests,
      }),
    ).toEqual({
      status: "loaded",
      blobs: [{ path: "src/a.ts", size: 10 }],
      temporalFiles: ["src/a.ts", "src/z.ts"],
    });

    const invalidCases: [string, ForgeReply, string][] = [
      ["malformed json", githubContentsReply("{bad"), `${what} is not valid JSON`],
      ["null root", githubContentsReply("null"), `${what} is malformed`],
      ["wrong version", githubContentsReply(JSON.stringify({ version: 2, dispositions: [] })), `${what} is malformed`],
      [
        "non-array dispositions",
        githubContentsReply(JSON.stringify({ version: 1, dispositions: "bad" })),
        `${what} is malformed`,
      ],
    ];
    for (const [label, reply, expected] of invalidCases) {
      expect(
        await loadForgeTreeEvidenceForTests({
          loader,
          treeReply: forgeTreeReply(tree),
          dispositionsReply: reply,
          bootstrap: scopedBootstrapForTests,
        }),
        label,
      ).toEqual({ status: "invalid", reasons: [expected] });
    }

    const malformedEntries: unknown[] = [
      [null],
      [42],
      ["bad"],
      [{}],
      [{ file: "", kind: "equivalent" }],
      [{ file: "   ", kind: "equivalent" }],
      [{ file: "../escape.ts", kind: "equivalent" }],
      [{ file: "src/a.ts", kind: "bogus" }],
      [{ file: "src/a.ts" }],
      [{ file: "src/a.ts", kind: 42 }],
    ];
    for (const dispositions of malformedEntries) {
      const text = JSON.stringify({ version: 1, dispositions });
      expect(
        await loadForgeTreeEvidenceForTests({
          loader,
          treeReply: forgeTreeReply(tree),
          dispositionsReply: githubContentsReply(text),
          bootstrap: scopedBootstrapForTests,
        }),
        text,
      ).toEqual({
        status: "invalid",
        reasons: [`${what} contains a malformed disposition`],
      });
    }

    const replyCases: [string, ForgeReply, string][] = [
      ["raw invalid json", { stdout: "{not-json", stderr: "", code: 0 }, `cannot parse ${what}`],
      [
        "symlink content",
        { stdout: JSON.stringify({ type: "symlink", target: "x" }), stderr: "", code: 0 },
        `${what} is not a base64 regular file`,
      ],
      ["overflow result", { chunks: ["x".repeat(1_048_577)], stderr: "", code: 0 }, `cannot read ${what}`],
    ];
    for (const [label, reply, expected] of replyCases) {
      expect(
        await loadForgeTreeEvidenceForTests({
          loader,
          treeReply: forgeTreeReply(tree),
          dispositionsReply: reply,
          bootstrap: scopedBootstrapForTests,
        }),
        label,
      ).toEqual({ status: "invalid", reasons: [expected] });
    }
  });

  test("wraps forge tree read failures and rethrows unexpected transport errors", async () => {
    const loader = await requireForgeTreeLoader();
    const enoent = Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
    expect(
      await loadTreeForTests(loader, null, {
        treeReply: { throwError: enoent },
      }),
    ).toEqual({
      status: "invalid",
      reasons: [`cannot read evaluated ${M}'s Git tree`],
    });
    await expect(
      loadTreeForTests(loader, null, {
        treeReply: { throwError: new Error("tree transport exploded") },
      }),
    ).rejects.toThrow("tree transport exploded");
  });
});

describe("merge-ready shard execution identity and slow-job claim validation", () => {
  test("rejects shard prKind disagreements with pull request kind and receipt", async () => {
    const evaluate = await requireExecutionIdentityEvaluator();
    const metadata = slowScenario().metadata;
    const pullMismatch = evaluate(identityInputForTests({ metadata, prKind: "spec" }));
    expect(pullMismatch.reasons).toContain(
      "execution identity: quality.shardMerge prKind disagrees with the pull request kind",
    );
    const pullMatch = evaluate(identityInputForTests({ metadata, prKind: "ticket" }));
    expect(pullMatch.reasons).not.toContain(
      "execution identity: quality.shardMerge prKind disagrees with the pull request kind",
    );
    const pullUndefined = evaluate(identityInputForTests({ metadata }));
    expect(pullUndefined.reasons).not.toContain(
      "execution identity: quality.shardMerge prKind disagrees with the pull request kind",
    );
    const receiptMismatch = evaluate(
      identityInputForTests({
        metadata,
        receiptMutate: (receipt) => {
          receipt.prKind = "spec";
        },
      }),
    );
    expect(receiptMismatch.reasons).toContain(
      "execution identity: quality.shardMerge prKind disagrees with the g6-slow receipt",
    );
    const receiptMatch = evaluate(
      identityInputForTests({
        metadata,
        receiptMutate: (receipt) => {
          receipt.prKind = "ticket";
        },
      }),
    );
    expect(receiptMatch.reasons).not.toContain(
      "execution identity: quality.shardMerge prKind disagrees with the g6-slow receipt",
    );
    const receiptNonString = evaluate(
      identityInputForTests({
        metadata,
        receiptMutate: (receipt) => {
          receipt.prKind = 42;
        },
      }),
    );
    expect(receiptNonString.reasons).not.toContain(
      "execution identity: quality.shardMerge prKind disagrees with the g6-slow receipt",
    );
  });

  test("refuses duplicate g6-slow receipt claims before shard validation", async () => {
    const evaluate = await requireExecutionIdentityEvaluator();
    const metadata = slowScenario().metadata;
    const item = identityPairedItem({ metadata });
    const result = evaluate(identityInputForTests({ metadata, paired: [item, item], shard: undefined }));
    expect(result.reasons).toContain("execution identity: duplicate g6-slow receipt claims are refused");
    expect(result.shardRuntime).toEqual([]);
  });

  test("requires both check and job slow names and finds the slow job fallback", async () => {
    const evaluate = await requireExecutionIdentityEvaluator();
    const metadata = slowScenario().metadata;
    const lacks =
      "execution identity: job g6-slow lacks valid quality.shardMerge (no G6 pass) while non-skipped g6-slow-shard jobs exist at attempt 1";
    const checkOnly = evaluate(
      identityInputForTests({
        metadata,
        paired: [identityPairedItem({ metadata, checkJob: "g6-slow", jobName: "g6-slow-shard (0)" })],
      }),
    );
    expect(checkOnly.reasons).toContain(lacks);
    const jobOnly = evaluate(
      identityInputForTests({
        metadata,
        paired: [identityPairedItem({ metadata, checkJob: "gates (ubuntu-24.04)", jobName: "g6-slow" })],
      }),
    );
    expect(jobOnly.reasons).toContain(lacks);

    const fallbackPaired = identityPairedItem({
      metadata,
      checkJob: "other-check",
      jobName: "other-job",
      receiptMutate: (receipt) => {
        (receipt.executionIdentity as Json).job = "g6-slow";
      },
    });
    const fallbackShard = identityShardForTests(metadata, {
      slowJobs: [
        identitySlowJobForTests("slow-other", 9101, { run_attempt: 7 }),
        identitySlowJobForTests("g6-slow", 9102, { run_attempt: 2 }),
      ],
      shardJobs: [
        {
          job: identitySlowJobForTests("g6-slow-shard (0)", 9100, { run_attempt: 2 }),
          checkRunApp: "github-actions",
        },
      ],
      runAttempt: 1,
    });
    const fallback = evaluate(
      identityInputForTests({
        metadata,
        paired: [fallbackPaired],
        shard: fallbackShard,
      }),
    );
    expect(fallback.reasons).toContain(
      "execution identity: job g6-slow lacks valid quality.shardMerge (no G6 pass) while non-skipped g6-slow-shard jobs exist at attempt 2",
    );
  });

  test("filters receipt results, selects the G6 entry, and requires a G6 pass", async () => {
    const evaluate = await requireExecutionIdentityEvaluator();
    const metadata = slowScenario().metadata;
    const prefix = "execution identity: job g6-slow lacks valid quality.shardMerge";
    const filtered = evaluate(
      identityInputForTests({
        metadata,
        receiptMutate: (receipt) => {
          receipt.quality = {};
          receipt.results = [null, { gate: "G6", status: "pass" }];
        },
      }),
    );
    expect(filtered.reasons).toContain(`${prefix} (G6 pass) while non-skipped g6-slow-shard jobs exist at attempt 1`);
    const selected = evaluate(
      identityInputForTests({
        metadata,
        receiptMutate: (receipt) => {
          receipt.quality = {};
          receipt.results = [
            { gate: "G5", status: "fail" },
            { gate: "G6", status: "pass" },
          ];
        },
      }),
    );
    expect(selected.reasons).toContain(`${prefix} (G6 pass) while non-skipped g6-slow-shard jobs exist at attempt 1`);
    const failed = evaluate(
      identityInputForTests({
        metadata,
        receiptMutate: (receipt) => {
          receipt.results = [{ gate: "G6", status: "fail" }];
        },
      }),
    );
    expect(failed.reasons).toContain(`${prefix} (G6 fail) while non-skipped g6-slow-shard jobs exist at attempt 1`);
  });

  test("computes shard runtime via profile fallback and rejects unapproved profile matches", async () => {
    const evaluate = await requireExecutionIdentityEvaluator();
    const metadata = slowScenario().metadata;
    const profiles = slowProfiles(2);
    const decoy = structuredClone((profiles.profiles as Json[])[0]) as Json;
    decoy.id = "decoy-profile";
    decoy.jobs = ["g6-slow-shard (0)"];
    (profiles.profiles as Json[]).unshift(decoy);
    const shard = identityShardForTests(metadata, {
      shardJobs: identityShardJobsForTests(metadata, ["g6-slow-shard (0)"]),
    });
    const result = evaluate(identityInputForTests({ metadata, profiles, shard }));
    const shards = metadata.shards as Json[];
    expect(result.shardRuntime).toEqual([
      {
        jobName: "g6-slow-shard (0)",
        evaluatedSha: M,
        runtimeIdentity: shards[0].runtimeIdentity,
        platform: "linux-x64",
      },
      {
        jobName: "g6-slow-shard (1)",
        evaluatedSha: M,
        runtimeIdentity: shards[1].runtimeIdentity,
        platform: "linux-x64",
      },
    ]);

    const unknownMetadata = slowScenario().metadata;
    const unknownEntry = (unknownMetadata.shards as Json[])[0] as Json;
    delete (unknownEntry.executionIdentity as Json).profileId;
    const unknownResult = evaluate(
      identityInputForTests({
        metadata: unknownMetadata,
        profiles: slowProfiles(2),
        shard: identityShardForTests(unknownMetadata, {
          shardJobs: identityShardJobsForTests(unknownMetadata, ["g6-slow-shard (0)"]),
        }),
      }),
    );
    const unknownShards = unknownMetadata.shards as Json[];
    expect(unknownResult.shardRuntime).toEqual([
      {
        jobName: "g6-slow-shard (0)",
        evaluatedSha: M,
        runtimeIdentity: unknownShards[0].runtimeIdentity,
        platform: undefined,
      },
      {
        jobName: "g6-slow-shard (1)",
        evaluatedSha: M,
        runtimeIdentity: unknownShards[1].runtimeIdentity,
        platform: "linux-x64",
      },
    ]);
  });

  test("ignores duplicate shard job evidence when selecting the profile and rejects duplicate jobs", async () => {
    const evaluate = await requireExecutionIdentityEvaluator();
    const metadata = slowScenario().metadata;
    const shardJobs = identityShardJobsForTests(metadata);
    const firstEntry = shardJobs[0] as Json;
    (firstEntry.job as Json).conclusion = "failure";
    shardJobs.push({
      job: identitySlowJobForTests("g6-slow-shard (0)", 9150),
      checkRunApp: "github-actions",
    });
    const result = evaluate(
      identityInputForTests({
        metadata,
        shard: identityShardForTests(metadata, { shardJobs }),
      }),
    );
    expect(result.reasons).toContain("condition 4: shard job g6-slow-shard (0) is duplicated at attempt 1");
    expect(result.reasons).not.toContain("condition 4: shard job g6-slow-shard (0) concluded failure, not success");
  });

  test("claimsSlowJob checks check.job, job.name, and receipt execution identity independently", async () => {
    const claimsSlowJob = await requireClaimsSlowJob();
    const makeItem = (checkSlow: boolean, jobSlow: boolean, receiptSlow: boolean | undefined) => ({
      check: { job: checkSlow ? "g6-slow" : "other-check" },
      job: { name: jobSlow ? "g6-slow" : "other-job" },
      receipt: receiptSlow === undefined ? {} : { executionIdentity: { job: receiptSlow ? "g6-slow" : "other-job" } },
    });
    for (const checkSlow of [false, true]) {
      for (const jobSlow of [false, true]) {
        for (const receiptSlow of [false, true]) {
          expect(
            claimsSlowJob(makeItem(checkSlow, jobSlow, receiptSlow)),
            `${String(checkSlow)}/${String(jobSlow)}/${String(receiptSlow)}`,
          ).toBe(checkSlow || jobSlow || receiptSlow);
        }
      }
    }
    expect(claimsSlowJob(makeItem(false, false, undefined))).toBe(false);
    expect(
      claimsSlowJob({
        check: {},
        job: {},
        receipt: { executionIdentity: "not-an-object" },
      }),
    ).toBe(false);
  });
});

describe("merge-ready retired coverage inventories", () => {
  const SPEC_BRANCH = "spec/superman-v0-deno-retire";
  const totals = (linesTotal = 10, statementsTotal = 10): Json => ({
    lines: { total: linesTotal, covered: linesTotal, skipped: 0, pct: 100 },
    statements: { total: statementsTotal, covered: statementsTotal, skipped: 0, pct: 100 },
    branches: { total: 10, covered: 10, skipped: 0, pct: 100 },
    functions: { total: 10, covered: 10, skipped: 0, pct: 100 },
  });
  const basePolicy = (): Json => ({
    version: 1,
    target: 100,
    minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
    node: ["scripts/**/*.ts"],
    product: ["src/**/*.ts"],
    deno: {
      root: ".superman/deno-bootstrap",
      patterns: [".superman/deno-bootstrap/**/*.ts"],
      members: [".superman/deno-bootstrap/coverage.ts", ".superman/deno-bootstrap/exec.ts"],
      collector: ".superman/deno-bootstrap/coverage.ts",
    },
    exclude: [
      "**/*.test.ts",
      "test/**",
      ".superman/deno-bootstrap/critical/bridge.ts",
      ".superman/deno-bootstrap/critical/vitest.config.mjs",
    ],
  });
  const retiredHeadPolicy = (): Json => ({
    version: 1,
    target: 100,
    minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
    node: ["scripts/**/*.ts"],
    product: ["src/**/*.ts"],
    exclude: ["**/*.test.ts", "test/**"],
  });
  const encodedPolicy = (value: Json): Json => ({
    type: "file",
    encoding: "base64",
    content: encodeBase64(JSON.stringify(value)),
  });
  const nodeInventory = (): Json => ({
    name: "node",
    expectedFiles: ["scripts/a.ts"],
    reportedFiles: ["scripts/a.ts"],
    totals: totals(10, 0),
  });
  const productInventory = (totalsValue: Json = totals(0, 10)): Json => ({
    name: "product",
    expectedFiles: ["src/a.ts"],
    reportedFiles: ["src/a.ts"],
    totals: totalsValue,
  });
  const denoInventory = (totalsValue: Json = totals()): Json => ({
    name: "deno",
    expectedFiles: [".superman/deno-bootstrap/old.ts"],
    reportedFiles: [".superman/deno-bootstrap/old.ts"],
    totals: totalsValue,
  });
  const coverageObject = (inventories: Json[] = [nodeInventory(), productInventory()]): Json => ({
    reusedFiles: 0,
    inventories,
  });
  const receiptsFor = (coverage: Json, branch = SPEC_BRANCH): Record<string, Json> => {
    const mac = makeReceipt("mac");
    mac.branch = branch;
    mac.coverage = coverage;
    const x64 = makeReceipt("x64");
    x64.branch = branch;
    x64.coverage = coverage;
    return { "gates-darwin-arm64": mac, "gates-linux-x64": x64 };
  };
  const retireReceipts = (branch = SPEC_BRANCH): Record<string, Json> => receiptsFor(coverageObject(), branch);
  const denoFiles: Record<string, string> = {
    ".superman/deno-bootstrap/coverage.ts": "export const coverage = 1;\n",
    ".superman/deno-bootstrap/exec.ts": "export const execFile = 1;\n",
    ".superman/deno-bootstrap/tests/old.test.ts": "export const oldTest = 1;\n",
  };
  const deletedDenoFiles = Object.fromEntries(Object.keys(denoFiles).map((path) => [path, null]));
  const deletedDenoExcept = (kept: readonly string[]): Record<string, string | null> => ({
    ".scratch/superman-v0/spec.md": "# Spec retired\n",
    ...Object.fromEntries(
      Object.keys(denoFiles)
        .filter((path) => !kept.includes(path))
        .map((path) => [path, null]),
    ),
  });
  const retirementScenario = (overrides: Partial<IdentityScenario> = {}): IdentityScenario => ({
    branch: SPEC_BRANCH,
    pullFiles: [{ filename: ".scratch/superman-v0/spec.md", status: "modified" }],
    coveragePolicy: basePolicy(),
    baseFilesPatch: denoFiles,
    headFilesPatch: { ".scratch/superman-v0/spec.md": "# Spec retired\n", ...deletedDenoFiles },
    receipts: retireReceipts(),
    contentsOverrides: { [`${H}:.superman/ci/coverage.json`]: encodedPolicy(retiredHeadPolicy()) },
    ...overrides,
  });

  test("accepts a spec PR that retires a base-declared inventory with its files, declaration and dropped exclusions", async () => {
    const res = await runScenario(retirementScenario());
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
  });

  test("refuses a missing inventory when the branch is ticket or chore", async () => {
    const ticket = await runScenario(
      retirementScenario({
        branch: "ticket/superman-v0-38",
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" }],
        headFilesPatch: {
          ".scratch/superman-v0/issues/38-ticket.md": "# 38\n\n**Status:** resolved\n\n**Kind:** behavior\n",
          ...deletedDenoFiles,
        },
        receipts: retireReceipts("ticket/superman-v0-38"),
      }),
    );
    expect(ticket.code).toBe(1);
    expect(ticket.stderr).toContain("coverage omitted declared inventory deno");
    expect(ticket.stderr).toContain(
      "coverage inventory deno cannot be retired: condition 1: PR kind is ticket, not spec",
    );

    const chore = await runScenario(
      retirementScenario({
        branch: "chore/wiki-deno-retire",
        pullFiles: [{ filename: "wiki/guide.md", status: "modified" }],
        headFilesPatch: { "wiki/guide.md": "# Updated\n", ...deletedDenoFiles },
        receipts: retireReceipts("chore/wiki-deno-retire"),
      }),
    );
    expect(chore.code).toBe(1);
    expect(chore.stderr).toContain("coverage omitted declared inventory deno");
    expect(chore.stderr).toContain(
      "coverage inventory deno cannot be retired: condition 1: PR kind is chore, not spec",
    );
  });

  test("refuses a missing inventory when the head does not contain the base commit", async () => {
    const mergeBaseShas = "d".repeat(40);
    const res = await runScenario(retirementScenario({ mergeBaseSha: mergeBaseShas }));
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("coverage omitted declared inventory deno");
    expect(res.stderr).toContain(
      `coverage inventory deno cannot be retired: condition 2: merge base ${mergeBaseShas} is not the base ${B}`,
    );
  });

  test("refuses a missing inventory when the head coverage policy still declares it, is absent, or is invalid", async () => {
    const policyKey = `${H}:.superman/ci/coverage.json`;
    const cases: [string, Record<string, Json>, string][] = [
      ["still declares", { [policyKey]: encodedPolicy(basePolicy()) }, "still declares inventory deno"],
      ["absent", {}, `is absent at ${H}`],
      [
        "invalid JSON",
        { [policyKey]: { type: "file", encoding: "base64", content: encodeBase64("{") } },
        "is invalid: .superman/ci/coverage.json is not valid JSON",
      ],
      ["invalid policy", { [policyKey]: encodedPolicy({ version: 2 }) }, "is invalid: coverage: version must be 1"],
    ];
    for (const [label, contentsOverrides, expected] of cases) {
      const res = await runScenario(retirementScenario({ contentsOverrides }));
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain("coverage omitted declared inventory deno");
      expect(res.stderr, label).toContain("coverage inventory deno cannot be retired: condition 3:");
      expect(res.stderr, label).toContain(expected);
    }
  });

  test("refuses a missing inventory when a covered file, covered test, or covered symlink remains in the head tree", async () => {
    const covered = await runScenario(
      retirementScenario({ headFilesPatch: deletedDenoExcept([".superman/deno-bootstrap/coverage.ts"]) }),
    );
    expect(covered.code).toBe(1);
    expect(covered.stderr).toContain("coverage omitted declared inventory deno");
    expect(covered.stderr).toContain(
      "coverage inventory deno cannot be retired: condition 4: head tree entry .superman/deno-bootstrap/coverage.ts matches the base patterns for deno",
    );

    const coveredTest = await runScenario(
      retirementScenario({ headFilesPatch: deletedDenoExcept([".superman/deno-bootstrap/tests/old.test.ts"]) }),
    );
    expect(coveredTest.code).toBe(1);
    expect(coveredTest.stderr).toContain("coverage omitted declared inventory deno");
    expect(coveredTest.stderr).toContain(
      "coverage inventory deno cannot be retired: condition 4: head tree entry .superman/deno-bootstrap/tests/old.test.ts matches the base patterns for deno",
    );

    const coveredSymlink = await runScenario(
      retirementScenario({
        baseFilesPatch: { ...denoFiles, ".superman/deno-bootstrap/link.ts": "target\n" },
        headTreeModes: { ".superman/deno-bootstrap/link.ts": "120000" },
      }),
    );
    expect(coveredSymlink.code).toBe(1);
    expect(coveredSymlink.stderr).toContain("coverage omitted declared inventory deno");
    expect(coveredSymlink.stderr).toContain(
      "coverage inventory deno cannot be retired: condition 4: head tree entry .superman/deno-bootstrap/link.ts matches the base patterns for deno",
    );
  });

  test("refuses a missing inventory when the head tree listing is truncated", async () => {
    const res = await runScenario(
      retirementScenario({
        headTreeCallOverrides: { 2: { sha: H, truncated: true, tree: [] } },
      }),
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("coverage omitted declared inventory deno");
    expect(res.stderr).toContain(
      `coverage inventory deno cannot be retired: condition 4: head Git tree at ${H} is truncated`,
    );
  });

  test("rejects malformed head Git tree payloads as tool failures", async () => {
    const entry = (overrides: Json = {}): Json => ({
      path: "src/app.ts",
      mode: "100644",
      type: "blob",
      sha: "e".repeat(40),
      size: 12,
      ...overrides,
    });
    const acceptedWithoutTruncated = await runScenario(
      retirementScenario({
        headTreeCallOverrides: {
          2: {
            sha: H,
            tree: [
              entry({ size: 0 }),
              entry({ path: "src/dir", mode: "040000", type: "tree", size: undefined }),
              entry({ path: "src/sub", mode: "160000", type: "commit", size: undefined }),
            ],
          },
        },
      }),
    );
    expect(acceptedWithoutTruncated.code).toBe(0);
    expect(acceptedWithoutTruncated.stderr).toBe("");
    const cases: [string, unknown][] = [
      ["null payload", null],
      ["string payload", "nope"],
      ["missing tree", { sha: H, truncated: false }],
      ["non-array tree", { sha: H, truncated: false, tree: {} }],
      ["non-boolean truncated", { sha: H, truncated: "no", tree: [] }],
      ["non-object entry", { sha: H, truncated: false, tree: [null] }],
      ["scalar entry", { sha: H, truncated: false, tree: ["src/app.ts"] }],
      ["missing path", { sha: H, truncated: false, tree: [entry({ path: undefined })] }],
      ["non-string path", { sha: H, truncated: false, tree: [entry({ path: 42 })] }],
      ["empty path", { sha: H, truncated: false, tree: [entry({ path: "" })] }],
      ["traversal path", { sha: H, truncated: false, tree: [entry({ path: "../escape.ts" })] }],
      ["absolute path", { sha: H, truncated: false, tree: [entry({ path: "/abs.ts" })] }],
      ["backslash path", { sha: H, truncated: false, tree: [entry({ path: "src\\app.ts" })] }],
      ["empty segment path", { sha: H, truncated: false, tree: [entry({ path: "src//app.ts" })] }],
      ["control character path", { sha: H, truncated: false, tree: [entry({ path: "src/\u001fapp.ts" })] }],
      ["delete character path", { sha: H, truncated: false, tree: [entry({ path: "src/\u007fapp.ts" })] }],
      ["duplicate path", { sha: H, truncated: false, tree: [entry(), entry()] }],
      ["malformed mode", { sha: H, truncated: false, tree: [entry({ mode: "bad" })] }],
      ["mode with leading garbage", { sha: H, truncated: false, tree: [entry({ mode: "x100644" })] }],
      ["mode with trailing garbage", { sha: H, truncated: false, tree: [entry({ mode: "100644x" })] }],
      ["out of range mode", { sha: H, truncated: false, tree: [entry({ mode: "100648" })] }],
      ["non-string mode", { sha: H, truncated: false, tree: [entry({ mode: 100644 })] }],
      ["malformed type", { sha: H, truncated: false, tree: [entry({ type: "symlink" })] }],
      ["missing type", { sha: H, truncated: false, tree: [entry({ type: undefined })] }],
      ["non-string type", { sha: H, truncated: false, tree: [entry({ type: 42 })] }],
      ["malformed sha", { sha: H, truncated: false, tree: [entry({ sha: "not-a-sha" })] }],
      ["missing sha", { sha: H, truncated: false, tree: [entry({ sha: undefined })] }],
      ["negative size", { sha: H, truncated: false, tree: [entry({ size: -1 })] }],
      ["fractional size", { sha: H, truncated: false, tree: [entry({ size: 1.5 })] }],
      ["non-string size", { sha: H, truncated: false, tree: [entry({ size: "12" })] }],
      ["missing blob size", { sha: H, truncated: false, tree: [entry({ size: undefined })] }],
    ];
    for (const [label, raw] of cases) {
      const res = await runScenario(retirementScenario({ headTreeCallOverrides: { 2: raw } }));
      expect(res.code, label).toBe(2);
      expect(res.stderr, label).toContain(`cannot parse head ${H}'s Git tree`);
    }
  });

  test("skips retirement decisions for receipts with absent, empty, or malformed coverage", async () => {
    const receiptsWithCoverageMutation = (mutate: (receipt: Json) => void): Record<string, Json> => {
      const mac = makeReceipt("mac");
      mac.branch = SPEC_BRANCH;
      mutate(mac);
      const x64 = makeReceipt("x64");
      x64.branch = SPEC_BRANCH;
      mutate(x64);
      return { "gates-darwin-arm64": mac, "gates-linux-x64": x64 };
    };
    const cases: [string, (receipt: Json) => void, string][] = [
      [
        "absent",
        (receipt) => {
          delete receipt.coverage;
        },
        "receipt is missing required coverage accounting",
      ],
      [
        "non-object",
        (receipt) => {
          receipt.coverage = "nope";
        },
        "coverage accounting must be an object",
      ],
      [
        "null",
        (receipt) => {
          receipt.coverage = null;
        },
        "coverage accounting must be an object",
      ],
      [
        "non-array inventories",
        (receipt) => {
          receipt.coverage = { reusedFiles: 0, inventories: { length: 1 } };
        },
        "must report inventories",
      ],
      [
        "empty inventories",
        (receipt) => {
          receipt.coverage = { reusedFiles: 0, inventories: [] };
        },
        "must report inventories",
      ],
      [
        "malformed inventory entry",
        (receipt) => {
          receipt.coverage = { reusedFiles: 0, inventories: [{ bad: true }] };
        },
        "invalid inventory entry",
      ],
      [
        "null inventory entry",
        (receipt) => {
          receipt.coverage = { reusedFiles: 0, inventories: [null] };
        },
        "invalid inventory entry",
      ],
      [
        "scalar inventory entry",
        (receipt) => {
          receipt.coverage = { reusedFiles: 0, inventories: ["bad"] };
        },
        "invalid inventory entry",
      ],
    ];
    for (const [label, mutate, expected] of cases) {
      const callLog: string[] = [];
      const res = await runScenario(
        retirementScenario({
          callLog,
          receipts: receiptsWithCoverageMutation(mutate),
          contentsOverrides: {},
        }),
      );
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain(expected);
      expect(res.stderr, label).not.toContain("cannot be retired");
      expect(
        callLog.filter((entry) => entry.includes("/compare/")),
        label,
      ).toEqual([]);
      expect(
        callLog.filter((entry) => entry.includes(`contents/.superman/ci/coverage.json?ref=${H}`)),
        label,
      ).toEqual([]);
    }
  });

  test("orders multiple missing inventories deterministically", async () => {
    const multiBasePolicy: Json = {
      version: 1,
      target: 100,
      minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
      inventories: {
        zeta: ["zeta/**/*.ts"],
        alpha: ["alpha/**/*.ts"],
        beta: ["beta/**/*.ts"],
        middle: ["middle/**/*.ts"],
      },
      exclude: [],
    };
    const middleInventory: Json = {
      name: "middle",
      expectedFiles: ["middle/a.ts"],
      reportedFiles: ["middle/a.ts"],
      totals: totals(),
    };
    const res = await runScenario(
      retirementScenario({
        coveragePolicy: multiBasePolicy,
        receipts: receiptsFor(coverageObject([middleInventory])),
        contentsOverrides: {},
      }),
    );
    expect(res.code).toBe(1);
    const names = ["alpha", "beta", "zeta"];
    const positions = names.map((name) => res.stderr.indexOf(`coverage omitted declared inventory ${name}`));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
    const refusalPositions = names.map((name) => res.stderr.indexOf(`coverage inventory ${name} cannot be retired`));
    expect(refusalPositions.every((position) => position >= 0)).toBe(true);
    expect(refusalPositions).toEqual([...refusalPositions].sort((left, right) => left - right));

    const unsortedMalformed = receiptsFor(coverageObject([{ reusedFiles: 0, inventories: [{ bad: true }] }]));
    const fallback = await runScenario(
      retirementScenario({
        coveragePolicy: multiBasePolicy,
        receipts: unsortedMalformed,
      }),
    );
    expect(fallback.code).toBe(1);
    const fallbackNames = ["alpha", "beta", "middle", "zeta"];
    const fallbackPositions = fallbackNames.map((name) =>
      fallback.stderr.indexOf(`coverage omitted declared inventory ${name}`),
    );
    expect(fallbackPositions.every((position) => position >= 0)).toBe(true);
    expect(fallbackPositions).toEqual([...fallbackPositions].sort((left, right) => left - right));
  });

  test("refuses a missing inventory when the head exclude adds an entry", async () => {
    const headWithNewExclude: Json = {
      ...retiredHeadPolicy(),
      exclude: ["**/*.test.ts", "test/**", "src/generated/**"],
    };
    const res = await runScenario(
      retirementScenario({
        contentsOverrides: {
          [`${H}:.superman/ci/coverage.json`]: encodedPolicy(headWithNewExclude),
        },
      }),
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("coverage omitted declared inventory deno");
    expect(res.stderr).toContain(
      "coverage inventory deno cannot be retired: condition 5: head exclude adds src/generated/**",
    );
  });

  test("one retired inventory excuses only itself and a renamed inventory is still undeclared", async () => {
    const missingProductReceipts = receiptsFor(coverageObject([nodeInventory()]));
    const missingProduct = await runScenario(retirementScenario({ receipts: missingProductReceipts }));
    expect(missingProduct.code).toBe(1);
    expect(missingProduct.stderr).not.toContain("coverage omitted declared inventory deno");
    expect(missingProduct.stderr).toContain("coverage omitted declared inventory product");
    expect(missingProduct.stderr).toContain("coverage inventory product cannot be retired: condition 3:");

    const renamedHeadPolicy: Json = {
      ...retiredHeadPolicy(),
      inventories: {
        node: ["scripts/**/*.ts"],
        product: ["src/**/*.ts"],
        "deno-next": [".superman/deno-next/**/*.ts"],
      },
    };
    const renamedReceipts = receiptsFor(
      coverageObject([
        nodeInventory(),
        productInventory(),
        {
          name: "deno-next",
          expectedFiles: [".superman/deno-next/a.ts"],
          reportedFiles: [".superman/deno-next/a.ts"],
          totals: totals(),
        },
      ]),
    );
    const renamed = await runScenario(
      retirementScenario({
        receipts: renamedReceipts,
        contentsOverrides: {
          [`${H}:.superman/ci/coverage.json`]: encodedPolicy(renamedHeadPolicy),
        },
      }),
    );
    expect(renamed.code).toBe(1);
    expect(renamed.stderr).not.toContain("coverage omitted declared inventory deno");
    expect(renamed.stderr).toContain("reported undeclared inventory deno-next");
  });

  test("one decision holds across legs whether one leg still reports the inventory or falls below a floor", async () => {
    const mac = makeReceipt("mac");
    mac.branch = SPEC_BRANCH;
    mac.coverage = coverageObject();
    const x64 = makeReceipt("x64");
    x64.branch = SPEC_BRANCH;
    x64.coverage = coverageObject([nodeInventory(), productInventory(), denoInventory()]);
    const accepted = await runScenario(
      retirementScenario({ receipts: { "gates-darwin-arm64": mac, "gates-linux-x64": x64 } }),
    );
    expect(accepted.stderr).toBe("");
    expect(accepted.code).toBe(0);

    const belowFloorTotals: Json = {
      lines: { total: 10, covered: 8, skipped: 0, pct: 80 },
      statements: { total: 10, covered: 10, skipped: 0, pct: 100 },
      branches: { total: 10, covered: 10, skipped: 0, pct: 100 },
      functions: { total: 10, covered: 10, skipped: 0, pct: 100 },
    };
    const belowMac = makeReceipt("mac");
    belowMac.branch = SPEC_BRANCH;
    belowMac.coverage = coverageObject();
    const belowX64 = makeReceipt("x64");
    belowX64.branch = SPEC_BRANCH;
    belowX64.coverage = coverageObject([nodeInventory(), productInventory(), denoInventory(belowFloorTotals)]);
    const below = await runScenario(
      retirementScenario({ receipts: { "gates-darwin-arm64": belowMac, "gates-linux-x64": belowX64 } }),
    );
    expect(below.code).toBe(1);
    expect(below.stderr).not.toContain("coverage omitted declared inventory deno");
    expect(below.stderr).toContain("coverage (deno) lines 8/10 is below 90%");
  });

  test("keeps base floors for every remaining inventory when the head policy lowers them", async () => {
    const basePolicy95: Json = {
      ...basePolicy(),
      minimum: { lines: 95, statements: 90, branches: 90, functions: 90 },
    };
    const headPolicy90: Json = {
      ...retiredHeadPolicy(),
      minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
    };
    const productAt94: Json = {
      lines: { total: 100, covered: 94, skipped: 0, pct: 94 },
      statements: { total: 100, covered: 100, skipped: 0, pct: 100 },
      branches: { total: 100, covered: 100, skipped: 0, pct: 100 },
      functions: { total: 100, covered: 100, skipped: 0, pct: 100 },
    };
    const res = await runScenario(
      retirementScenario({
        coveragePolicy: basePolicy95,
        receipts: receiptsFor(coverageObject([nodeInventory(), productInventory(productAt94)])),
        contentsOverrides: {
          [`${H}:.superman/ci/coverage.json`]: encodedPolicy(headPolicy90),
        },
      }),
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("coverage (product) lines 94/100 is below 95%");
    expect(res.stderr).not.toContain("below 90%");
  });

  test("makes no extra forge call when no declared inventory is missing", async () => {
    const callLog: string[] = [];
    const res = await runScenario(
      retirementScenario({
        callLog,
        receipts: receiptsFor(coverageObject([nodeInventory(), productInventory(), denoInventory()])),
      }),
    );
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
    expect(callLog.filter((entry) => entry.includes("/compare/"))).toEqual([]);
    expect(callLog.filter((entry) => entry.includes(`contents/.superman/ci/coverage.json?ref=${H}`))).toEqual([]);
    expect(callLog.filter((entry) => entry.includes(`git/trees/${H}`))).toHaveLength(1);
  });

  test("treats failed merge-base, head policy, and head tree forge calls as tool failures", async () => {
    const compareFail = await runScenario(retirementScenario({ mergeBaseFailure: true }));
    expect(compareFail.code).toBe(2);
    expect(compareFail.stderr).toContain("cannot read the PR merge-base");

    const badCompare = await runScenario(
      retirementScenario({ compareRaw: { merge_base_commit: { sha: "not-a-sha" } } }),
    );
    expect(badCompare.code).toBe(2);
    expect(badCompare.stderr).toContain("cannot parse the PR merge-base");

    const noCompareFields = await runScenario(retirementScenario({ compareRaw: {} }));
    expect(noCompareFields.code).toBe(2);
    expect(noCompareFields.stderr).toContain("cannot parse the PR merge-base");

    const nullCompare = await runScenario(retirementScenario({ compareRaw: null as unknown as Json }));
    expect(nullCompare.code).toBe(2);
    expect(nullCompare.stderr).toContain("cannot parse the PR merge-base");

    const nullMergeBase = await runScenario(
      retirementScenario({ compareRaw: { merge_base_commit: null } as unknown as Json }),
    );
    expect(nullMergeBase.code).toBe(2);
    expect(nullMergeBase.stderr).toContain("cannot parse the PR merge-base");

    const policyFail = await runScenario(
      retirementScenario({
        contentFailures: {
          [`${H}:.superman/ci/coverage.json`]: { stdout: "", stderr: "gh: HTTP 500\n", code: 1 },
        },
      }),
    );
    expect(policyFail.code).toBe(2);
    expect(policyFail.stderr).toContain(`cannot read .superman/ci/coverage.json at ${H}`);

    const treeFail = await runScenario(retirementScenario({ headTreeFailOnCall: 2 }));
    expect(treeFail.code).toBe(2);
    expect(treeFail.stderr).toContain(`cannot read head ${H}'s Git tree`);
  });
});

describe("merge-ready G11 fallback audit and absence-only identity validation", () => {
  test("validates fallback audit evidence, receipt deno pins, and absence-only G11 coverage", async () => {
    const evaluator = await requireExecutionIdentityEvaluator();
    const fallbackEntry = {
      gate: "G11",
      status: "pass",
      toolVersion: "0.76.1",
      metrics: {
        findings: 0,
        scanners: ["secret", "misconfig"],
        fallbackAudit: {
          tool: "deno",
          version: "2.9.8",
          command: ["deno", "audit", "--level=high", "--lock", "deno.lock"],
          lockfile: "deno.lock",
          auditedPackages: 1,
        },
      },
    };
    const absenceReason = "no dependency manifest or lock";
    const absenceEntry = {
      gate: "G11",
      status: "n/a",
      reason: absenceReason,
      toolVersion: "0.76.1",
      metrics: {
        findings: 0,
        scanners: ["secret", "misconfig"],
        vulnerableDependency: {
          status: "n/a",
          reason: absenceReason,
          basis: "no-dependency-manifest-or-lock",
        },
      },
    };
    const toolAssetsWithoutTrivy = () => {
      const assets = baseToolAssets();
      delete assets.trivy;
      return assets;
    };
    const evaluate = async (results: Json[], receiptTools: Json = {}, omitTools = false): Promise<string[]> => {
      const paired = identityPairedItem({
        receiptMutate(receipt) {
          receipt.results = [{ gate: "G6", status: "pass" }, ...results];
          Object.assign(receipt.tools as Json, receiptTools);
          if (omitTools) delete receipt.tools;
        },
      });
      const input = identityInputForTests({ paired: [paired] });
      const bundle = input.bundle as Json;
      bundle.bootstrap = { status: "ok", source: "forge", data: baseBootstrap() };
      bundle.toolAssets = { status: "ok", source: "forge", data: toolAssetsWithoutTrivy() };
      return evaluator(input).reasons;
    };

    expect((await evaluate([])).some((r) => r.includes("missing tool trivy"))).toBe(false);
    const absenceReasons = await evaluate([absenceEntry]);
    expect(absenceReasons.some((r) => r.includes("missing tool trivy"))).toBe(true);
    expect(absenceReasons.some((r) => r.includes("fallback"))).toBe(false);
    expect((await evaluate([fallbackEntry])).some((r) => r.includes("missing tool trivy"))).toBe(true);

    const validFallback = await evaluate([fallbackEntry], { deno: "2.9.8", trivy: "0.76.1" });
    expect(validFallback.some((r) => r.includes("fallback audit"))).toBe(false);
    expect(validFallback.some((r) => r.includes("toolVersion"))).toBe(false);
    const noObservedDeno = await evaluate([fallbackEntry]);
    expect(noObservedDeno.some((r) => r.includes("fallback audit"))).toBe(false);
    expect(noObservedDeno.some((r) => r.includes("toolVersion"))).toBe(false);
    expect(absenceReasons.some((r) => r.includes("toolVersion"))).toBe(false);
    const mismatchedDeno = await evaluate([fallbackEntry], { deno: "2.9.9" });
    expect(mismatchedDeno).toContain(
      "execution identity: job g6-slow G11 fallback audit deno 2.9.8 disagrees with receipt tools.deno 2.9.9",
    );
    const mismatchedPinnedDeno = await evaluate(
      [
        {
          ...fallbackEntry,
          metrics: {
            ...fallbackEntry.metrics,
            fallbackAudit: { ...fallbackEntry.metrics.fallbackAudit, version: "1.0.0" },
          },
        },
      ],
      { deno: "1.0.0" },
    );
    expect(mismatchedPinnedDeno).toContain(
      "execution identity: job g6-slow G11 fallback audit deno 1.0.0 disagrees with pinned 2.9.8",
    );
    const mismatchedTrivyFallback = await evaluate([{ ...fallbackEntry, toolVersion: "0.75.0" }], { deno: "2.9.8" });
    expect(mismatchedTrivyFallback).toContain(
      "execution identity: job g6-slow G11 toolVersion 0.75.0 disagrees with pinned trivy 0.76.1",
    );
    const mismatchedTrivyObserved = await evaluate([fallbackEntry], { deno: "2.9.8", trivy: "0.77.0" });
    expect(mismatchedTrivyObserved).toContain(
      "execution identity: job g6-slow G11 toolVersion 0.76.1 disagrees with receipt tools.trivy 0.77.0",
    );
    const mismatchedTrivyAbsence = await evaluate([{ ...absenceEntry, toolVersion: "0.75.0" }]);
    expect(mismatchedTrivyAbsence).toContain(
      "execution identity: job g6-slow G11 toolVersion 0.75.0 disagrees with pinned trivy 0.76.1",
    );
    expect((await evaluate([null as unknown as Json])).some((r) => r.includes("fallback"))).toBe(false);

    const evaluateCustomBundle = async (
      bootstrapStatus: Json,
      toolAssetsStatus: Json,
      results: Json[],
    ): Promise<string[]> => {
      const paired = identityPairedItem({
        receiptMutate(receipt) {
          receipt.results = [{ gate: "G6", status: "pass" }, ...results];
        },
      });
      const input = identityInputForTests({ paired: [paired] });
      const bundle = input.bundle as Json;
      bundle.bootstrap = bootstrapStatus;
      bundle.toolAssets = toolAssetsStatus;
      return evaluator(input).reasons;
    };
    const fromAssetsOnly = await evaluateCustomBundle(
      { status: "absent" },
      { status: "ok", source: "forge", data: { ...baseToolAssets(), trivy: { version: "0.76.1" } } },
      [{ ...fallbackEntry, toolVersion: "0.75.0" }],
    );
    expect(fromAssetsOnly).toContain(
      "execution identity: job g6-slow G11 toolVersion 0.75.0 disagrees with pinned trivy 0.76.1",
    );
    const absentAssets = await evaluateCustomBundle(
      { status: "ok", source: "forge", data: baseBootstrap() },
      { status: "absent" },
      [fallbackEntry],
    );
    expect(absentAssets).toContain("execution identity: protected .superman/ci/tool-assets.json is missing");
    const malformedFallback = await evaluate([{ ...fallbackEntry, toolVersion: "" }], { deno: "2.9.8" });
    expect(malformedFallback).toContain(
      "execution identity: job g6-slow: G11 fallback audit is missing Trivy toolVersion",
    );
    expect((await evaluate([{ gate: "G11", status: "pass" }])).some((r) => r.includes("fallback audit"))).toBe(false);
    expect(
      (await evaluate([{ gate: "G11", status: "fail", reason: "bad" }])).some((r) => r.includes("fallback audit")),
    ).toBe(false);
    expect(
      (
        await evaluate([
          {
            gate: "G7",
            status: "pass",
            toolVersion: "0.76.1",
            metrics: { scanners: ["secret", "misconfig"] },
          },
        ])
      ).some((r) => r.includes("fallback")),
    ).toBe(false);
    const noTools = await evaluate([fallbackEntry], {}, true);
    expect(noTools.some((r) => r.includes("fallback audit"))).toBe(false);
    expect(noTools).toContain("execution identity: job g6-slow receipt is missing required tools versions");
  });
});
