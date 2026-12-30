import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { run as cliRun } from "../src/cli.ts";
import type { CommentsGateConfig } from "../src/config.ts";
import type { ExecHost } from "../src/exec.ts";
import type { PolicyLoadResult } from "../src/mergeReady/policyLoader.ts";
import { evaluateQualityAccounting } from "../src/mergeReady/qualityAccounting.ts";
import type { NativePlatformId, PairedJobReceipt } from "../src/mergeReady/types.ts";
import { configTemplate } from "../src/templates/config.ts";
import { vaultPolicyTemplate, wikiIndexTemplate, wikiLogTemplate } from "../src/templates/vault.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { nodeHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const directories: string[] = [];
afterAll(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const validConfigText = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const REPO = "r3dlex/superman";
const PR = 42;
const BRANCH = "ticket/comment-policy-21";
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
const BASE_STAGE_GATES = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];
const BUILTIN_SOURCES = {
  typescript: { kind: "builtin" },
  javascript: { kind: "builtin" },
  yaml: { kind: "builtin" },
  json: { kind: "builtin" },
};

type Json = Record<string, unknown>;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function encodeBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function makeConfigJson(comments?: unknown, wiki?: unknown): Json {
  const config = JSON.parse(validConfigText) as Json;
  const gates = config.gates as Json;
  if (comments === undefined) delete gates.comments;
  else gates.comments = comments;
  if (wiki === undefined) delete gates.wiki;
  else gates.wiki = wiki;
  return config;
}

function makeBootstrap(stageGates: string[] = BASE_STAGE_GATES): Json {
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
      "pre-pr": { feedback: "full", scope: "full", gates: [...stageGates] },
      ci: { feedback: "full", scope: "full", gates: [...stageGates] },
      nightly: { feedback: "full", scope: "full", gates: [...stageGates] },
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

function makeToolAssets(): Json {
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

function makeProfiles(): Json {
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
      {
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
      },
    ],
  };
}

function makeLegReceipt(leg: "mac" | "x64", extraResults: Json[] = [], scopeOverride?: string[]): Json {
  const isMac = leg === "mac";
  const scope = scopeOverride ?? [...BASE_STAGE_GATES, ...new Set(extraResults.map((entry) => entry.gate as string))];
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
    scope,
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
      ...extraResults,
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

function makeSlowLaneReceipt(): Json {
  return {
    schema: "superman.receipt/1",
    kind: "gate.ci",
    stage: "ci",
    feedback: "scoped",
    satisfiesFullBar: false,
    branch: BRANCH,
    baseSha: B,
    headSha: H,
    testedMergeSha: M,
    evaluatedSha: M,
    inputIntegrity: { status: "pass", scope: "whole-tree" },
    scope: ["G6"],
    results: [{ gate: "G6", status: "pass" }],
    verdict: "partial-feedback",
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
    },
    executionIdentity: {
      profileId: "linux-x64-slow",
      profileHash: PROFILE_HASH_SLOW,
      workflow: WORKFLOW,
      job: "g6-slow",
      runId: RUN,
      attempt: 1,
      leg: "linux-x64",
      platform: "linux-x64",
      os: "linux",
      arch: "x64",
      runsOn: ["self-hosted", "Linux", "X64", "r3dlex-org"],
      runnerGroup: "r3dlex-pr",
      runnerGroupId: 10,
      runnerId: 102,
      runnerName: "r3dlex-x64-1",
      trustProfile: "pr-read-only",
      environmentKind: "existing-native",
      nativeInventory: { recordedAt: "2026-12-01", host: "linux-x64-host-1", runnerVersion: "2.338.2" },
      access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
    },
    runtimeIdentity: {
      host: "deno",
      denoVersion: "2.9.8",
      channel: "stable",
      v8: "14.2.231.9",
      typescript: "5.9.2",
      executableSha256: DENO_X64_SHA,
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

type MergeReadyScenario = {
  config?: Json;
  stageGates?: string[];
  receipts?: Record<string, Json>;
  includeSlowLane?: boolean;
};

async function runMergeReadyScenario(scenario: MergeReadyScenario) {
  const root = mkdtempSync(join(tmpdir(), "superman-mr-g13-"));
  directories.push(root);
  const localConfig = scenario.config ?? makeConfigJson({ enabled: true, sources: BUILTIN_SOURCES });
  if (scenario.includeSlowLane) {
    const forgeCfg = localConfig.forge as { requiredChecks: Json[] };
    forgeCfg.requiredChecks = [
      ...forgeCfg.requiredChecks,
      { workflow: WORKFLOW, job: "g6-slow", app: "github-actions" },
    ];
  }
  const localConfigText = JSON.stringify(localConfig);
  writeFileSync(join(root, "superman.config.json"), localConfigText);

  const forgeBaseContents: Record<string, string> = {
    ".scratch/comment-policy/spec.md": "# Spec\n",
    ".scratch/comment-policy/issues/21-merge-ready-requires-g13.md":
      "# 21\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    ".superman/ci/bootstrap.json": JSON.stringify(makeBootstrap(scenario.stageGates)),
    ".superman/ci/tool-assets.json": JSON.stringify(makeToolAssets()),
    ".superman/ci/execution-profiles.json": JSON.stringify(makeProfiles()),
    "superman.config.json": localConfigText,
    "src/app.ts": "export const value = 1;\n",
  };
  const headFiles: Record<string, string> = {
    ...forgeBaseContents,
    "src/app.ts": "export const value = 2;\n",
  };

  const jobs: Json[] = [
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
  const artifacts: Json[] = [
    { id: 5, name: "gates-darwin-arm64", expired: false, created_at: "2026-12-04T10:20:00Z" },
    { id: 6, name: "gates-linux-x64", expired: false, created_at: "2026-12-04T10:21:00Z" },
  ];
  const receipts: Record<string, Json> = scenario.receipts ?? {
    "gates-darwin-arm64": makeLegReceipt("mac"),
    "gates-linux-x64": makeLegReceipt("x64"),
  };
  if (scenario.includeSlowLane) {
    jobs.push({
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
    });
    artifacts.push({ id: 7, name: "gates-slow-lane", expired: false, created_at: "2026-12-04T10:22:00Z" });
    receipts["gates-slow-lane"] = makeSlowLaneReceipt();
  }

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
        if (args[i] === "--name" && args[i + 1]) requested.push(args[i + 1] as string);
      }
      for (const name of requested) {
        const body = receipts[name];
        if (!body) continue;
        mkdirSync(join(directory, name), { recursive: true });
        writeFileSync(join(directory, name, "receipt.json"), JSON.stringify(body));
      }
      return { stdout: "", code: 0 };
    }
    const target = args.find((arg) => arg.startsWith("repos/")) ?? "";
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
        changed_files: 1,
        user: { login: AGENT, type: "Bot" },
        head: { ref: BRANCH, sha: H, repo: { full_name: REPO } },
        base: { ref: "main", sha: B, repo: { full_name: REPO } },
      });
    }
    if (rest === `pulls/${PR}/reviews`) {
      return wrap([
        { id: 7, user: { login: APPROVER }, state: "APPROVED", commit_id: H, submitted_at: "2026-12-04T11:00:00Z" },
      ]);
    }
    if (rest === `pulls/${PR}/files`) return wrap([{ filename: "src/app.ts", status: "modified" }]);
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
            head_branch: BRANCH,
          },
        ],
      });
    }
    if (rest === `actions/runs/${RUN}/jobs`) return wrap({ jobs });
    if (rest === `actions/runs/${RUN}/artifacts`) return wrap({ artifacts });
    if (rest.startsWith("check-runs/")) {
      const id = Number(rest.split("/")[1]);
      return wrap({ id, conclusion: "success", app: { slug: "github-actions" } });
    }
    if (rest.startsWith("git/commits/")) {
      return wrap({ sha: rest.slice("git/commits/".length), parents: [{ sha: B }, { sha: H }] });
    }
    if (rest === `git/trees/${B}`) return wrap(makeTree(forgeBaseContents, B));
    if (rest === `git/trees/${H}`) return wrap(makeTree(headFiles, H));
    if (rest.startsWith("contents/")) {
      const path = rest
        .slice("contents/".length)
        .split("/")
        .map((segment) => decodeURIComponent(segment))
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

function makeDirectPaired(results: Record<string, unknown>[]): PairedJobReceipt[] {
  return [
    {
      workflow: ".github/workflows/ci.yml",
      check: { workflow: ".github/workflows/ci.yml", job: "bootstrap (ubuntu-24.04)", app: "github-actions" },
      run: { id: 1, path: ".github/workflows/ci.yml", head_branch: BRANCH, run_number: 1, run_attempt: 1 },
      job: {
        id: 1,
        name: "bootstrap (ubuntu-24.04)",
        conclusion: "success",
        started_at: "2026-12-19T10:00:00Z",
        completed_at: "2026-12-19T10:01:00Z",
      },
      artifact: "superman-receipt-1-1",
      receipt: {
        feedback: "full",
        satisfiesFullBar: true,
        verdict: "pass",
        results,
      },
    },
  ];
}

function passingBaseGateResults(): Record<string, unknown>[] {
  return BASE_STAGE_GATES.map((gate) => ({ gate, status: "pass" }));
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

function installPassTools(binDir: string): void {
  const biomePass = JSON.stringify({ diagnostics: [] });
  const scripts: Record<string, string> = {
    biome: `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Version: 2.6.4"; exit 0; fi\nprintf '%s\\n' '${biomePass}'\n`,
    pnpm: [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then echo 12.16.1; exit 0; fi',
      'case " $* " in',
      '  *" biome --version "*) echo "Version: 2.6.4" ;;',
      `  *" biome "*) printf '%s\\n' '${biomePass}' ;;`,
      "esac",
      "exit 0",
      "",
    ].join("\n"),
  };
  mkdirSync(binDir, { recursive: true });
  for (const [name, content] of Object.entries(scripts)) {
    const file = join(binDir, name);
    writeFileSync(file, content, "utf8");
    chmodSync(file, 0o755);
  }
}

const WIKI_SCAFFOLD: Record<string, string> = {
  ".superman/vault/vault.json": vaultPolicyTemplate(),
  ".superman/vault/raw/.gitkeep": "",
  ".superman/vault/candidates/.gitkeep": "",
  "wiki/index.md": wikiIndexTemplate(),
  "wiki/log.md": wikiLogTemplate(),
};

function createStageRepo(
  stageGates: string[],
  wikiFiles?: Record<string, string>,
): {
  cwd: string;
  baseSha: string;
  env: Record<string, string | undefined>;
} {
  const cwd = mkdtempSync(join(tmpdir(), "superman-g13-stage-"));
  const binDir = mkdtempSync(join(tmpdir(), "superman-g13-stage-bin-"));
  directories.push(cwd, binDir);
  installPassTools(binDir);
  gitIn(cwd, "init", "-b", "main");
  const config = JSON.parse(
    configTemplate({
      repoKind: "ts",
      repo: "r3dlex/demo",
      approver: "alice",
      appId: 12345,
      appSlug: "demo-bot",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
    }),
  ) as Json;
  const gates = config.gates as Json;
  gates.typecheck = ["tsrs", "--noEmit"];
  gates.lint = ["biome", "ci"];
  gates.lintStaged = ["biome", "check"];
  gates.test = ["vitest", "run"];
  gates.testRelated = ["vitest", "related", "--run"];
  gates.knip = { enabled: false };
  gates.jscpd = { enabled: false };
  gates.comments = { enabled: true, sources: BUILTIN_SOURCES };
  if (wikiFiles) gates.wiki = { enabled: true };
  const bootstrap = {
    version: 1,
    tools: { archgate: "0.61.0", biome: "2.6.4", knip: "6.43.0", jscpd: "5.4.2", trivy: "0.76.1" },
    stages: {
      "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G2", "G3", "G4", "G5", "G9", "G10"] },
      "pre-pr": { feedback: "partial", scope: "staged", gates: stageGates },
      ci: { feedback: "partial", scope: "staged", gates: stageGates },
      nightly: { feedback: "partial", scope: "staged", gates: stageGates },
    },
  };
  const validBiome = {
    linter: {
      enabled: true,
      rules: {
        suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" },
        complexity: {
          noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 15 } },
          noExcessiveLinesPerFunction: {
            level: "info",
            options: { maxLines: 50, skipBlankLines: false, skipIifes: false },
          },
          useMaxParams: { level: "info", options: { max: 4 } },
        },
      },
    },
  };
  const toolAssets = {
    archgate: {
      version: "0.61.0",
      status: "accepted",
      approval: "accepted fixture",
      sourceCommit: "f65d99f56d02757cca94d53f6d717333770e0170",
      "darwin-arm64": {
        url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-darwin-arm64.tar.gz",
        sha256: "44c645602313bc6be7ef99ebc34c5e08f3169695b631bd9ab09bda0d3b699cf3",
      },
      "linux-x64": {
        url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-linux-x64.tar.gz",
        sha256: "82037281f74617323715703db492d7284d75531cf8032bcf7af41148a9f416b3",
      },
      "linux-arm64": {
        url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-linux-arm64.tar.gz",
        sha256: "a8b860aeb06df957e2128a4cb4ca4b1ce389c4390429bbffb4f7e6fe62674df1",
      },
    },
  };
  writeFiles(cwd, {
    "superman.config.json": `${JSON.stringify(config, null, 2)}\n`,
    ".gitignore": "node_modules/\n.superman-ci/\n",
    ".superman/ci/bootstrap.json": `${JSON.stringify(bootstrap, null, 2)}\n`,
    ".superman/ci/tool-assets.json": `${JSON.stringify(toolAssets, null, 2)}\n`,
    ".superman/comment-baselines.json": `${JSON.stringify({ version: 1, exclude: ["pnpm-lock.yaml"], directives: [], counts: {} }, null, 2)}\n`,
    "biome.json": `${JSON.stringify(validBiome, null, 2)}\n`,
    "config/clean.yaml": "ok: true\n",
    ...wikiFiles,
  });
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "base");
  const baseSha = gitIn(cwd, "rev-parse", "HEAD");
  gitIn(cwd, "update-ref", "refs/remotes/origin/main", baseSha);
  const env = cleanAffectedEnv({ PATH: `${binDir}:${process.env.PATH ?? ""}` });
  return { cwd, baseSha, env };
}

describe("merge-ready G13 requirement from evaluated protected superman.config.json", () => {
  test("merge-ready refuses a PR whose CI receipts omit G13 when protected superman.config.json enables comments and ci stage list omits G13", async () => {
    const res = await runMergeReadyScenario({
      receipts: {
        "gates-darwin-arm64": makeLegReceipt("mac"),
        "gates-linux-x64": makeLegReceipt("x64"),
      },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("missing required gate result: G13");
    const receipt = JSON.parse(readFileSync(res.receipt ?? "", "utf8")) as {
      results: { gate: string; status: string; reason?: string }[];
    };
    const execResult = receipt.results.find((entry) => entry.gate === "§5.5/§8 execution identities");
    expect(execResult?.status).toBe("fail");
    expect(execResult?.reason).toContain("G13");
  });

  test("merge-ready refuses when one full CI leg passes G13 and another full CI leg omits G13", async () => {
    const res = await runMergeReadyScenario({
      receipts: {
        "gates-darwin-arm64": makeLegReceipt("mac", [{ gate: "G13", status: "pass" }]),
        "gates-linux-x64": makeLegReceipt("x64"),
      },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("job gates (ubuntu-24.04): missing required gate result: G13");
    expect(res.stderr).not.toContain("job gates (macos-15): missing required gate result: G13");
  });

  test("merge-ready accepts CI receipts with a single passing G13 beside G1 to G11 when comments are enabled and ci stage list omits G13", async () => {
    const res = await runMergeReadyScenario({
      includeSlowLane: true,
      receipts: {
        "gates-darwin-arm64": makeLegReceipt("mac", [{ gate: "G13", status: "pass" }]),
        "gates-linux-x64": makeLegReceipt("x64", [{ gate: "G13", status: "pass" }]),
      },
    });
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
    const receipt = JSON.parse(readFileSync(res.receipt ?? "", "utf8")) as {
      results: { gate: string; status: string }[];
    };
    expect(receipt.results.find((entry) => entry.gate === "§5.5/§8 execution identities")?.status).toBe("pass");
  });

  test("merge-ready refuses CI receipts carrying duplicate G13 results when comments are enabled and ci stage list omits G13", async () => {
    const res = await runMergeReadyScenario({
      receipts: {
        "gates-darwin-arm64": makeLegReceipt("mac", [
          { gate: "G13", status: "pass" },
          { gate: "G13", status: "pass" },
        ]),
        "gates-linux-x64": makeLegReceipt("x64", [{ gate: "G13", status: "pass" }]),
      },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("job gates (macos-15): duplicate gate result recorded: G13");
  });

  test("merge-ready refuses undeclared n/a G13 result when comments are enabled", async () => {
    const res = await runMergeReadyScenario({
      receipts: {
        "gates-darwin-arm64": makeLegReceipt("mac", [{ gate: "G13", status: "n/a", reason: "skipped locally" }]),
        "gates-linux-x64": makeLegReceipt("x64", [{ gate: "G13", status: "pass" }]),
      },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("G13: undeclared n/a");
  });

  test("merge-ready does not require G13 when protected superman.config.json disables comments and ci stage list omits G13", async () => {
    const res = await runMergeReadyScenario({
      config: makeConfigJson({ enabled: false }),
      receipts: {
        "gates-darwin-arm64": makeLegReceipt("mac"),
        "gates-linux-x64": makeLegReceipt("x64"),
      },
    });
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
  });

  test("merge-ready does not require G13 when protected superman.config.json omits gates.comments and ci stage list omits G13", async () => {
    const res = await runMergeReadyScenario({
      config: makeConfigJson(),
      receipts: {
        "gates-darwin-arm64": makeLegReceipt("mac"),
        "gates-linux-x64": makeLegReceipt("x64"),
      },
    });
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
  });

  test("merge-ready still refuses missing G13 when protected superman.config.json disables comments but ci stage list explicitly names G13", async () => {
    const disabledRefused = await runMergeReadyScenario({
      config: makeConfigJson({ enabled: false }),
      stageGates: [...BASE_STAGE_GATES, "G13"],
      receipts: {
        "gates-darwin-arm64": makeLegReceipt("mac"),
        "gates-linux-x64": makeLegReceipt("x64"),
      },
    });
    expect(disabledRefused.code).toBe(1);
    expect(disabledRefused.stderr).toContain("missing required gate result: G13");
  });

  test("merge-ready accepts single passing G13 when protected superman.config.json omits comments and ci stage list explicitly names G13", async () => {
    const omittedAccepted = await runMergeReadyScenario({
      config: makeConfigJson(),
      stageGates: [...BASE_STAGE_GATES, "G13"],
      receipts: {
        "gates-darwin-arm64": makeLegReceipt("mac", [{ gate: "G13", status: "pass" }]),
        "gates-linux-x64": makeLegReceipt("x64", [{ gate: "G13", status: "pass" }]),
      },
    });
    expect(omittedAccepted.stderr).toBe("");
    expect(omittedAccepted.code).toBe(0);
  });
});

describe("merge-ready G12 requirement from evaluated protected superman.config.json", () => {
  test("merge-ready refuses a PR whose CI receipts omit G12 when protected superman.config.json enables the wiki gate and ci stage list omits G12", async () => {
    const res = await runMergeReadyScenario({
      config: makeConfigJson(undefined, { enabled: true }),
      receipts: {
        "gates-darwin-arm64": makeLegReceipt("mac", [{ gate: "G12", status: "pass" }]),
        "gates-linux-x64": makeLegReceipt("x64"),
      },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("job gates (ubuntu-24.04): missing required gate result: G12");
    expect(res.stderr).not.toContain("job gates (macos-15): missing required gate result: G12");
  });
});

describe("merge-ready quality accounting for superman.config.json comments gate", () => {
  const legs = new Map<string, NativePlatformId>([["bootstrap (ubuntu-24.04)", "linux-x64"]]);
  const absentCoverage: PolicyLoadResult = { status: "absent" };
  const repoConfig = JSON.parse(readFileSync(new URL("../superman.config.json", import.meta.url), "utf8")) as Json;
  const repoBootstrap = JSON.parse(
    readFileSync(new URL("../.superman/ci/bootstrap.json", import.meta.url), "utf8"),
  ) as Json;
  const repoCommentsConfig = (repoConfig.gates as { comments?: CommentsGateConfig }).comments;

  test("quality accounting with this repository's superman.config.json and bootstrap.json refuses a CI receipt without G13", () => {
    expect(repoCommentsConfig?.enabled).toBe(true);
    const reasons = evaluateQualityAccounting({
      bootstrap: repoBootstrap,
      coveragePolicy: absentCoverage,
      commentsConfig: repoCommentsConfig,
      paired: makeDirectPaired(passingBaseGateResults()),
      legPlatforms: legs,
    });
    expect(reasons).toEqual(["execution identity: job bootstrap (ubuntu-24.04): missing required gate result: G13"]);
  });

  test("quality accounting with this repository's superman.config.json and bootstrap.json accepts a CI receipt with one passing G13", () => {
    const reasons = evaluateQualityAccounting({
      bootstrap: repoBootstrap,
      coveragePolicy: absentCoverage,
      commentsConfig: repoCommentsConfig,
      paired: makeDirectPaired([...passingBaseGateResults(), { gate: "G13", status: "pass" }]),
      legPlatforms: legs,
    });
    expect(reasons).toEqual([]);
  });

  test("quality accounting with this repository's superman.config.json and bootstrap.json refuses duplicate G13 results", () => {
    const reasons = evaluateQualityAccounting({
      bootstrap: repoBootstrap,
      coveragePolicy: absentCoverage,
      commentsConfig: repoCommentsConfig,
      paired: makeDirectPaired([
        ...passingBaseGateResults(),
        { gate: "G13", status: "pass" },
        { gate: "G13", status: "pass" },
      ]),
      legPlatforms: legs,
    });
    expect(reasons).toEqual(["execution identity: job bootstrap (ubuntu-24.04): duplicate gate result recorded: G13"]);
  });

  test("quality accounting with fixture superman.config.json and bootstrap.json enforces exactly one passing G13", () => {
    const fixtureBootstrap = makeBootstrap(BASE_STAGE_GATES);
    const fixtureCommentsConfig: CommentsGateConfig = { enabled: true };
    expect(
      evaluateQualityAccounting({
        bootstrap: fixtureBootstrap,
        coveragePolicy: absentCoverage,
        commentsConfig: fixtureCommentsConfig,
        paired: makeDirectPaired(passingBaseGateResults()),
        legPlatforms: legs,
      }),
    ).toEqual(["execution identity: job bootstrap (ubuntu-24.04): missing required gate result: G13"]);
    expect(
      evaluateQualityAccounting({
        bootstrap: fixtureBootstrap,
        coveragePolicy: absentCoverage,
        commentsConfig: fixtureCommentsConfig,
        paired: makeDirectPaired([...passingBaseGateResults(), { gate: "G13", status: "pass" }]),
        legPlatforms: legs,
      }),
    ).toEqual([]);
    expect(
      evaluateQualityAccounting({
        bootstrap: fixtureBootstrap,
        coveragePolicy: absentCoverage,
        commentsConfig: fixtureCommentsConfig,
        paired: makeDirectPaired([
          ...passingBaseGateResults(),
          { gate: "G13", status: "pass" },
          { gate: "G13", status: "pass" },
        ]),
        legPlatforms: legs,
      }),
    ).toEqual(["execution identity: job bootstrap (ubuntu-24.04): duplicate gate result recorded: G13"]);
  });

  test("quality accounting reports exactly one missing G13 error when both ci stage list and superman.config.json enable G13", () => {
    const reasons = evaluateQualityAccounting({
      bootstrap: makeBootstrap([...BASE_STAGE_GATES, "G13"]),
      coveragePolicy: absentCoverage,
      commentsConfig: { enabled: true },
      paired: makeDirectPaired(passingBaseGateResults()),
      legPlatforms: legs,
    });
    expect(reasons).toEqual(["execution identity: job bootstrap (ubuntu-24.04): missing required gate result: G13"]);
  });

  test.each<{ label: string; commentsConfig: CommentsGateConfig | undefined }>([
    { label: "omitted commentsConfig", commentsConfig: undefined },
    { label: "disabled commentsConfig", commentsConfig: { enabled: false } },
  ])("quality accounting does not require G13 for $label when ci stage list omits G13", ({ commentsConfig }) => {
    const reasons = evaluateQualityAccounting({
      bootstrap: makeBootstrap(),
      coveragePolicy: absentCoverage,
      commentsConfig,
      paired: makeDirectPaired(passingBaseGateResults()),
      legPlatforms: legs,
    });
    expect(reasons).toEqual([]);
  });
});

describe("merge-ready quality accounting for superman.config.json wiki gate", () => {
  const legs = new Map<string, NativePlatformId>([["bootstrap (ubuntu-24.04)", "linux-x64"]]);
  const absentCoverage: PolicyLoadResult = { status: "absent" };
  const declaredUnarmed: Json = {
    ...makeBootstrap(),
    declarations: [
      { gate: "G12", stage: "ci", leg: "linux-x64", status: "unarmed", reason: "wiki gate is not activated" },
    ],
  };
  const unarmedResult = { gate: "G12", status: "unarmed", reason: "wiki gate is not activated" };

  test("quality accounting refuses a declared unarmed G12 when superman.config.json enables the wiki gate", () => {
    const reasons = evaluateQualityAccounting({
      bootstrap: declaredUnarmed,
      coveragePolicy: absentCoverage,
      wikiConfig: { enabled: true },
      paired: makeDirectPaired([...passingBaseGateResults(), unarmedResult]),
      legPlatforms: legs,
    });
    expect(reasons).toEqual([
      "execution identity: job bootstrap (ubuntu-24.04): G12: superman.config.json arms this gate, so an unarmed result is refused",
    ]);
  });

  test.each<{ label: string; wikiConfig: { enabled: boolean } | undefined }>([
    { label: "omitted wikiConfig", wikiConfig: undefined },
    { label: "disabled wikiConfig", wikiConfig: { enabled: false } },
  ])("quality accounting accepts a missing or a declared unarmed G12 for $label", ({ wikiConfig }) => {
    for (const results of [passingBaseGateResults(), [...passingBaseGateResults(), unarmedResult]]) {
      const reasons = evaluateQualityAccounting({
        bootstrap: declaredUnarmed,
        coveragePolicy: absentCoverage,
        wikiConfig,
        paired: makeDirectPaired(results),
        legPlatforms: legs,
      });
      expect(reasons).toEqual([]);
    }
  });
});

describe("gate pre-pr, ci, and nightly G13 deduplication under gates.comments.enabled", () => {
  test.each([
    { label: "omits G13", stageGates: ["G10"] },
    { label: "explicitly names G13", stageGates: ["G10", "G13"] },
  ])(
    "pre-pr, ci, and nightly each record exactly one passing G13 result when stage list $label",
    async ({ stageGates }) => {
      const repo = createStageRepo(stageGates);

      const prePrReceiptPath = ".superman-ci/pre-pr.json";
      const prePrRes = await cliRun(["gate", "pre-pr", "--base", repo.baseSha, "--receipt", prePrReceiptPath], {
        cwd: repo.cwd,
        host: nodeHost(),
        env: repo.env,
      });
      expect(prePrRes.code, prePrRes.stderr).toBe(0);
      const prePrReceipt = JSON.parse(readFileSync(join(repo.cwd, prePrReceiptPath), "utf8")) as {
        results: { gate: string; status: string }[];
      };
      expect(prePrReceipt.results.filter((entry) => entry.gate === "G13")).toEqual([
        expect.objectContaining({ gate: "G13", status: "pass" }),
      ]);

      const ciReceiptPath = ".superman-ci/ci.json";
      const ciRes = await cliRun(["gate", "ci", "--base", repo.baseSha, "--receipt", ciReceiptPath], {
        cwd: repo.cwd,
        host: nodeHost(),
        env: {
          ...repo.env,
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "push",
          GITHUB_REF: "refs/heads/main",
          GITHUB_SHA: repo.baseSha,
        },
      });
      expect(ciRes.code, ciRes.stderr).toBe(0);
      const ciReceipt = JSON.parse(readFileSync(join(repo.cwd, ciReceiptPath), "utf8")) as {
        results: { gate: string; status: string }[];
      };
      expect(ciReceipt.results.filter((entry) => entry.gate === "G13")).toEqual([
        expect.objectContaining({ gate: "G13", status: "pass" }),
      ]);

      const nightlyReceiptPath = ".superman-ci/nightly.json";
      const nightlyRes = await cliRun(["gate", "nightly", "--base", repo.baseSha, "--receipt", nightlyReceiptPath], {
        cwd: repo.cwd,
        host: nodeHost(),
        env: repo.env,
      });
      expect(nightlyRes.code, nightlyRes.stderr).toBe(0);
      const nightlyReceipt = JSON.parse(readFileSync(join(repo.cwd, nightlyReceiptPath), "utf8")) as {
        results: { gate: string; status: string }[];
      };
      expect(nightlyReceipt.results.filter((entry) => entry.gate === "G13")).toEqual([
        expect.objectContaining({ gate: "G13", status: "pass" }),
      ]);
    },
  );
});

describe("gate pre-pr, ci, and nightly run G12 under gates.wiki.enabled", () => {
  const PUSH_TO_MAIN = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" };

  async function runStage(stage: "pre-pr" | "ci" | "nightly", repo: ReturnType<typeof createStageRepo>) {
    const receiptPath = `.superman-ci/${stage}.json`;
    const res = await cliRun(["gate", stage, "--base", repo.baseSha, "--receipt", receiptPath], {
      cwd: repo.cwd,
      host: nodeHost(),
      env: stage === "ci" ? { ...repo.env, ...PUSH_TO_MAIN, GITHUB_SHA: repo.baseSha } : repo.env,
    });
    const receipt = JSON.parse(readFileSync(join(repo.cwd, receiptPath), "utf8")) as {
      results: { gate: string; status: string }[];
    };
    return { res, g12: receipt.results.filter((entry) => entry.gate === "G12") };
  }

  test.each([
    { label: "omits G12", stageGates: ["G10"] },
    { label: "explicitly names G12", stageGates: ["G10", "G12"] },
  ])("each stage records exactly one passing G12 result when its stage list $label", async ({ stageGates }) => {
    const repo = createStageRepo(stageGates, WIKI_SCAFFOLD);
    for (const stage of ["pre-pr", "ci", "nightly"] as const) {
      const { res, g12 } = await runStage(stage, repo);
      expect(res.code, `${stage}: ${res.stderr}`).toBe(0);
      expect(g12, stage).toEqual([expect.objectContaining({ gate: "G12", status: "pass" })]);
    }
  });

  test("each stage fails on a wiki page that the index omits when its stage list omits G12", async () => {
    const repo = createStageRepo(["G10"], {
      ...WIKI_SCAFFOLD,
      "wiki/orphan.md": "---\ntype: Concept\ntitle: Orphan\n---\n\n# Orphan\n",
    });
    for (const stage of ["pre-pr", "ci", "nightly"] as const) {
      const { res, g12 } = await runStage(stage, repo);
      expect(res.code, stage).toBe(1);
      expect(res.stderr, stage).toContain("wiki/orphan.md");
      expect(g12, stage).toEqual([expect.objectContaining({ gate: "G12", status: "fail" })]);
    }
  });

  test("no stage records a G12 result when the wiki gate is off and its stage list omits G12", async () => {
    const repo = createStageRepo(["G10"]);
    for (const stage of ["pre-pr", "ci", "nightly"] as const) {
      const { res, g12 } = await runStage(stage, repo);
      expect(res.code, `${stage}: ${res.stderr}`).toBe(0);
      expect(g12, stage).toEqual([]);
    }
  });
});
