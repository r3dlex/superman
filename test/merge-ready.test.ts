import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test, vi } from "vitest";
import { run as cliRun } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import { carriedReceipts, type ForgeContext } from "../src/forge.ts";
import { partitionMutationBlobs } from "../src/gates/mutationShard.ts";

const directories: string[] = [];
afterAll(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

// The fixture config requires two jobs of one workflow, both from GitHub Actions.
const valid = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const REPO = "r3dlex/superman";
const PR = 42;
const BRANCH = "ticket/superman-v0-07";
const AGENT = "r3dlex-superman-bot[bot]";
const APPROVER = "br4vesirrobin";
const H = "a".repeat(40);
const B = "b".repeat(40);
const M = "c".repeat(40);
const RUN = 4242;
const WORKFLOW = ".github/workflows/superman.yml";
const JOBS = ["gates (macos-15)", "gates (ubuntu-24.04)"];
const NOW = 1_764_846_000_000;
const DENO_MAC_SHA = "1".repeat(64);
const DENO_X64_SHA = "2".repeat(64);
const ARCH_MAC_SHA = "3".repeat(64);
const ARCH_X64_SHA = "4".repeat(64);
const TRIVY_MAC_SHA = "5".repeat(64);
const TRIVY_X64_SHA = "6".repeat(64);
const DIGEST_CONFIG = "a".repeat(64);
const DIGEST_CAPS = "b".repeat(64);
const DIGEST_ENV = "c".repeat(64);
const DIGEST_DECL = "d".repeat(64);
const PROFILE_HASH_MAC = "e".repeat(64);
const PROFILE_HASH_X64 = "f".repeat(64);
const PROFILE_HASH_SLOW = "7".repeat(64);
const FULL_SCOPE = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];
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

function fullResults(isTicket = true): Json[] {
  return [
    { gate: "G1", status: "pass" },
    { gate: "G2", status: "pass", evaluatedUnits: 20 },
    { gate: "G3", status: "pass" },
    { gate: "G4", status: "pass" },
    { gate: "G5", status: "pass" },
    { gate: "G6", status: "pass" },
    { gate: "G7", status: "pass" },
    isTicket ? { gate: "G8", status: "pass" } : { gate: "G8", status: "n/a", reason: "non-ticket PR" },
    isTicket ? { gate: "G9", status: "pass" } : { gate: "G9", status: "n/a", reason: "non-ticket PR" },
    { gate: "G10", status: "pass" },
    { gate: "G11", status: "pass" },
  ];
}

function defaultBootstrap(): Json {
  return {
    version: 1,
    policyInputs: [],
    tools: {
      node: "26",
      archgate: "0.61.0",
      tsrs: "0.20.1-ts7.1.0-beta",
      biome: "2.6.4",
      stryker: "10.1.1",
      trivy: "0.76.1",
    },
    stages: {
      "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G2", "G3", "G4", "G5", "G9", "G10"] },
      "pre-pr": { feedback: "full", scope: "full", gates: FULL_SCOPE },
      ci: { feedback: "full", scope: "full", gates: FULL_SCOPE },
      nightly: { feedback: "full", scope: "full", gates: FULL_SCOPE },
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
    declarations: [
      { gate: "G7", stage: "ci", leg: "macos-arm64", status: "unarmed", reason: "tickets 08-10" },
      { gate: "G7", stage: "ci", leg: "linux-x64", status: "unarmed", reason: "tickets 08-10" },
      { gate: "G12", stage: "ci", leg: "macos-arm64", status: "n/a", reason: "no matching files" },
      { gate: "G12", stage: "ci", leg: "linux-x64", status: "n/a", reason: "no matching files" },
    ],
    ruleDeclarations: [],
  };
}

function defaultToolAssets(): Json {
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
      "darwin-arm64": {
        url: "https://github.com/aquasecurity/trivy/releases/download/v0.76.1/trivy_0.76.1_macOS-ARM64.tar.gz",
        sha256: TRIVY_MAC_SHA,
      },
      "linux-x64": {
        url: "https://github.com/aquasecurity/trivy/releases/download/v0.76.1/trivy_0.76.1_Linux-64bit.tar.gz",
        sha256: TRIVY_X64_SHA,
      },
    },
  };
}

function defaultExecutionProfiles(): Json {
  return {
    version: 1,
    profiles: [
      {
        id: "mac-arm64-primary",
        jobs: ["gates (macos-15)", "candidate (macos-15)"],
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
        jobs: ["g6-slow", "g6-slow-shard (0)"],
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

function defaultBaseFiles(): Record<string, string> {
  return {
    ".scratch/superman-v0/spec.md": "# Spec\n",
    ".scratch/superman-v0/issues/07-merge-ready.md": "# 07\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    ".superman/ci/bootstrap.json": JSON.stringify(defaultBootstrap()),
    ".superman/ci/tool-assets.json": JSON.stringify(defaultToolAssets()),
    ".superman/ci/execution-profiles.json": JSON.stringify(defaultExecutionProfiles()),
    "src/app.ts": "export const value = 1;\n",
    "skills/ship/SKILL.md": "# Ship\n",
    "wiki/log.md": "# Log\n",
  };
}

// One forge state, shaped like the REST answers for r3dlex/superman PR #16
// (pulls, reviews, workflow runs, jobs, check runs, artifacts, commits).
type Forge = {
  pull: Json;
  reviews: Json[];
  baseHead: string;
  runs: Json[];
  jobs: Json[];
  checkRuns: Record<string, Json>;
  artifacts: Json[];
  receipts: Record<string, Json | string>;
  commits: Record<string, unknown>;
  /** Changed files returned by `pulls/<n>/files` plus base/head blob contents for forge G4 path policy. */
  pullFiles: Json[];
  baseFiles: Record<string, string>;
  headFiles: Record<string, string>;
  /** Raw JSON bodies returned for diff-bearing `commits/<sha>` (for >1 MiB patch payload tests). */
  restCommits?: Record<string, unknown>;
  replies?: Record<string, { stdout: string; code: number; stderr?: string }>;
  rules: Json[];
  /** Per-run jobs, artifacts and receipts; RUN's are the fields above. */
  jobsByRun?: Record<string, Json[]>;
  artifactsByRun?: Record<string, Json[]>;
  receiptsByRun?: Record<string, Record<string, Json>>;
  /** Other files an artifact carries beside its receipt. */
  files?: Record<string, Record<string, string>>;
  /** `gh api` resources (paths without the query) that exit 1, or answer text that is not JSON. */
  failing?: string[];
  garbled?: string[];
  /** Resources GitHub hides or lacks: exit 1 with an HTTP 404, or refuses: an HTTP 403, on stderr. */
  hidden?: string[];
  refused?: string[];
  rateLimited?: string[];
  warned?: Record<string, string>;
  gh?: "missing";
  download?: "fails";
  downloadSetup?: (directory: string, args: string[]) => void;
  git?: "fails" | "missing";
  /** Simulate a hung command so exec timeout handling is exercised through fake timers. */
  hanging?: {
    target: "api" | "download" | "git" | "rules";
    stderr?: string;
    onSpawn: (kill: () => void) => void;
  };
  /** The host itself fails to spawn, the way a permission error would. */
  spawn?: "throws";
};

/** What the fake host saw: every call with its environment, and every download directory. */
type Seen = { calls: { program: string; args: string[]; env: Record<string, string> }[]; downloads: string[] };

function ciReceipt(leg: "mac" | "x64" = "mac"): Json {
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
    scope: [...FULL_SCOPE],
    results: fullResults(true),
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
      archgate: "0.61.0",
      tsrs: "0.20.1-ts7.1.0-beta",
      biome: "2.6.4",
      stryker: "10.1.1",
      trivy: "0.76.1",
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

function bothReceipts(receipt?: Json | string): Record<string, Json | string> {
  if (receipt === undefined) return { "gates-darwin-arm64": ciReceipt("mac"), "gates-linux-x64": ciReceipt("x64") };
  if (typeof receipt === "string") return { "gates-darwin-arm64": receipt, "gates-linux-x64": receipt };
  const bind = (leg: "mac" | "x64"): Json => {
    const base = ciReceipt(leg);
    const replay =
      receipt.behaviorReplay && typeof receipt.behaviorReplay === "object"
        ? {
            ...(receipt.behaviorReplay as Json),
            baseSha: receipt.baseSha ?? B,
            candidateSha: receipt.testedMergeSha ?? receipt.headSha ?? M,
          }
        : receipt.behaviorReplay;
    return {
      ...receipt,
      ...(replay === undefined ? {} : { behaviorReplay: replay }),
      executionIdentity: base.executionIdentity,
      runtimeIdentity: base.runtimeIdentity,
      tools: base.tools,
    };
  };
  return { "gates-darwin-arm64": bind("mac"), "gates-linux-x64": bind("x64") };
}

function passingForge(): Forge {
  const jobIds = JOBS.map((_, index) => 9000 + index);
  const baseFiles = defaultBaseFiles();
  return {
    pull: {
      number: PR,
      state: "open",
      draft: false,
      mergeable: true,
      mergeable_state: "clean",
      changed_files: 1,
      user: { login: AGENT, type: "Bot" },
      head: { ref: BRANCH, sha: H, repo: { full_name: REPO } },
      base: { ref: "main", sha: B, repo: { full_name: REPO } },
    },
    reviews: [
      { id: 7, user: { login: APPROVER }, state: "APPROVED", commit_id: H, submitted_at: "2026-12-04T11:00:00Z" },
    ],
    baseHead: B,
    runs: [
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
        run_started_at: "2026-12-04T10:00:00Z",
      },
    ],
    jobs: JOBS.map((name, index) => ({
      id: jobIds[index],
      name,
      status: "completed",
      conclusion: "success",
      run_attempt: 1,
      head_sha: H,
      started_at: "2026-12-04T10:01:00Z",
      completed_at: "2026-12-04T10:25:00Z",
      labels:
        index === 0 ? ["self-hosted", "macOS", "ARM64", "r3dlex-org"] : ["self-hosted", "Linux", "X64", "r3dlex-org"],
      runner_id: index === 0 ? 101 : 102,
      runner_name: index === 0 ? "r3dlex-mac-1" : "r3dlex-x64-1",
      runner_group_id: 10,
      runner_group_name: "r3dlex-pr",
    })),
    checkRuns: Object.fromEntries(
      JOBS.map((name, index) => [
        String(jobIds[index]),
        { id: jobIds[index], name, head_sha: H, conclusion: "success", app: { slug: "github-actions" } },
      ]),
    ),
    artifacts: [
      {
        id: 5,
        name: "gates-darwin-arm64",
        expired: false,
        created_at: "2026-12-04T10:20:00Z",
        workflow_run: { id: RUN, head_sha: H, head_branch: BRANCH },
      },
      {
        id: 6,
        name: "gates-linux-x64",
        expired: false,
        created_at: "2026-12-04T10:21:00Z",
        workflow_run: { id: RUN, head_sha: H, head_branch: BRANCH },
      },
    ],
    receipts: bothReceipts(),
    commits: { [M]: { sha: M, parents: [{ sha: B }, { sha: H }] } },
    pullFiles: [{ filename: "src/app.ts", status: "modified" }],
    baseFiles,
    headFiles: { ...baseFiles, "src/app.ts": "export const value = 2;\n" },
    rules: [{ type: "required_status_checks", parameters: { strict_required_status_checks_policy: true } }],
  };
}

function treeResponse(files: Record<string, string>, treeSha: string): Json {
  return {
    sha: treeSha,
    truncated: false,
    tree: Object.entries(files).map(([path, text]) => ({
      path,
      mode: "100644",
      type: "blob",
      size: Buffer.byteLength(text, "utf8"),
      sha: sha(text).slice(0, 40),
    })),
  };
}

function route(forge: Forge, path: string): unknown {
  const url = new URL(path, "https://api.github.com/");
  const resource = url.pathname.slice(1);
  const prefix = `repos/${REPO}/`;
  if (!resource.startsWith(prefix)) return undefined;
  const rest = resource.slice(prefix.length);
  if (rest === `pulls/${PR}`) return forge.pull;
  if (rest === `pulls/${PR}/reviews`) return forge.reviews;
  if (rest === `pulls/${PR}/files`) return forge.pullFiles;
  if (rest === "branches/main") return { name: "main", commit: { sha: forge.baseHead } };
  if (rest === "rules/branches/main") return forge.rules;
  if (rest === "actions/runs") {
    const runs = forge.runs.filter(
      (run) => run.head_sha === url.searchParams.get("head_sha") && run.event === url.searchParams.get("event"),
    );
    return { total_count: runs.length, workflow_runs: runs };
  }
  let match = /^actions\/runs\/(\d+)\/jobs$/u.exec(rest);
  if (match) return { jobs: forge.jobsByRun?.[match[1] as string] ?? forge.jobs };
  match = /^actions\/runs\/(\d+)\/artifacts$/u.exec(rest);
  if (match) return { artifacts: forge.artifactsByRun?.[match[1] as string] ?? forge.artifacts };
  match = /^check-runs\/(\d+)$/u.exec(rest);
  if (match) return forge.checkRuns[match[1] as string];
  match = /^git\/commits\/([0-9a-f]{40}|[0-9a-f]{64})$/u.exec(rest);
  if (match && (match[1] as string) in forge.commits) return forge.commits[match[1] as string];
  match = /^git\/trees\/([0-9a-f]{40}|[0-9a-f]{64})$/u.exec(rest);
  if (match) {
    const rev = match[1] as string;
    if (rev === forge.baseHead || rev === B) return treeResponse(forge.baseFiles, rev);
    if (rev === H) return treeResponse({ ...forge.headFiles, "src/head-only.ts": "export const headOnly = 1;\n" }, rev);
    if (rev === M) return treeResponse(forge.headFiles, rev);
  }
  if (rest.startsWith("contents/")) {
    const filePath = rest
      .slice("contents/".length)
      .split("/")
      .map((s) => decodeURIComponent(s))
      .join("/");
    const ref = url.searchParams.get("ref");
    const files = ref === H ? forge.headFiles : ref === forge.baseHead || ref === B ? forge.baseFiles : undefined;
    const text = files?.[filePath];
    if (text !== undefined) return { type: "file", encoding: "base64", content: encodeBase64(text) };
  }
  match = /^commits\/([0-9a-f]{40}|[0-9a-f]{64})$/u.exec(rest);
  if (match && forge.restCommits && (match[1] as string) in forge.restCommits) {
    return forge.restCommits[match[1] as string];
  }
  return undefined;
}

const notFound = (program: string) => Object.assign(new Error(`missing ${program}`), { name: "NotFound" });

// `gh api` answers from the forge state, wrapping pages for `--slurp`; an
// unknown resource exits 1 like a 404. `gh run download` writes each
// artifact's receipt, and any other files it carries, into its own directory
// under `--dir`.
function answer(
  forge: Forge,
  seen: Seen,
  program: string,
  args: string[],
): { stdout: string; code: number; stderr?: string } {
  if (forge.spawn === "throws") throw new Error("spawn EACCES");
  if (program === "git" && args.join(" ") === "rev-parse --git-path superman/receipts") {
    if (forge.git === "missing") throw notFound(program);
    return forge.git === "fails" ? { stdout: "", code: 128 } : { stdout: ".git/superman/receipts\n", code: 0 };
  }
  if (program !== "gh") throw new Error(`unexpected ${program} ${args.join(" ")}`);
  if (forge.gh === "missing") throw notFound(program);
  if (args[0] === "run" && args[1] === "download") {
    if (forge.download === "fails") return { stdout: "", code: 1 };
    const directory = args[args.indexOf("--dir") + 1] as string;
    seen.downloads.push(directory);
    if (forge.downloadSetup) {
      forge.downloadSetup(directory, args);
      return { stdout: "", code: 0 };
    }
    const requested: string[] = [];
    for (let index = 0; index < args.length; index++) {
      if (args[index] === "--name" && args[index + 1] !== undefined) requested.push(args[index + 1] as string);
    }
    for (const [name, body] of Object.entries(forge.receiptsByRun?.[args[2] as string] ?? forge.receipts)) {
      if (requested.length > 0 && !requested.includes(name)) continue;
      mkdirSync(join(directory, name), { recursive: true });
      writeFileSync(join(directory, name, "bootstrap.json"), typeof body === "string" ? body : JSON.stringify(body));
      for (const [file, text] of Object.entries(forge.files?.[name] ?? {}))
        writeFileSync(join(directory, name, file), text);
    }
    return { stdout: "", code: 0 };
  }
  if (args[0] !== "api") throw new Error(`unexpected gh ${args.join(" ")}`);
  const path = args.find((argument) => argument.startsWith("repos/")) ?? "";
  const resource = path.split("?")[0] as string;
  const reply = forge.replies?.[resource];
  if (reply) return reply;
  if (forge.failing?.includes(resource)) return { stdout: "", code: 1 };
  if (forge.hidden?.includes(resource)) return { stdout: "", code: 1, stderr: "gh: Not Found (HTTP 404)\n" };
  if (forge.refused?.includes(resource)) return { stdout: "", code: 1, stderr: "gh: Forbidden (HTTP 403)\n" };
  if (forge.rateLimited?.includes(resource)) {
    return { stdout: "", code: 1, stderr: "gh: API rate limit exceeded (HTTP 403)\n" };
  }
  if (forge.garbled?.includes(resource)) return { stdout: "<html>rate limited</html>", code: 0 };
  const body = route(forge, path);
  if (body === undefined) {
    if (resource.includes("/contents/")) return { stdout: "", code: 1, stderr: "gh: Not Found (HTTP 404)\n" };
    return { stdout: "", code: 1 };
  }
  const warning = forge.warned?.[resource];
  return {
    stdout: JSON.stringify(args.includes("--slurp") ? [body] : body),
    code: 0,
    ...(warning === undefined ? {} : { stderr: warning }),
  };
}

function shouldHang(forge: Forge, program: string, args: string[]): boolean {
  const target = forge.hanging?.target;
  if (!target) return false;
  if (target === "git") return program === "git";
  if (target === "download") return program === "gh" && args[0] === "run" && args[1] === "download";
  if (target === "rules") return program === "gh" && args.some((arg) => arg.includes("/rules/branches/"));
  return program === "gh" && args[0] === "api";
}

function fakeHost(forge: Forge, seen: Seen = { calls: [], downloads: [] }): ExecHost {
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly result?: { stdout: string; code: number; stderr?: string };
    private readonly hangs: boolean;
    constructor(program: string, options: { args: string[]; env?: Record<string, string> }) {
      seen.calls.push({ program, args: options.args, env: options.env ?? {} });
      this.hangs = shouldHang(forge, program, options.args);
      if (!this.hangs) this.result = answer(forge, seen, program, options.args);
    }
    spawn() {
      if (this.hangs) {
        let resolveStatus!: (value: { code: number; signal: string | null }) => void;
        let closeOut!: () => void;
        let closeErr!: () => void;
        let finished = false;
        const hangStderr = forge.hanging?.stderr ?? "";
        const stdout = new ReadableStream<Uint8Array>({
          start(controller) {
            closeOut = () => controller.close();
          },
        });
        const stderr = new ReadableStream<Uint8Array>({
          start(controller) {
            if (hangStderr) controller.enqueue(new TextEncoder().encode(hangStderr));
            closeErr = () => controller.close();
          },
        });
        const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
          resolveStatus = resolve;
        });
        const kill = (signal = "SIGTERM") => {
          if (finished) return;
          finished = true;
          closeOut();
          closeErr();
          resolveStatus({ code: 0, signal });
        };
        forge.hanging?.onSpawn(() => kill("SIGKILL"));
        return { pid: 1, stdout, stderr, status, kill };
      }
      const resolved = this.result as { stdout: string; code: number; stderr?: string };
      return {
        pid: 1,
        stdout: stream(resolved.stdout),
        stderr: stream(resolved.stderr ?? ""),
        status: Promise.resolve({ code: resolved.code, signal: null }),
        kill() {},
      };
    }
  }
  return { Command: FakeCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" };
}

type Config = {
  identity: { approvers: string[]; agent?: Json };
  forge: { requiredChecks: Json[] };
  branches?: Record<string, string>;
};
type Extra = { now?: () => number; env?: Record<string, string>; seen?: Seen };

function configured(configure: (config: Config) => void = () => {}): string {
  const root = mkdtempSync(join(tmpdir(), "superman-merge-ready-"));
  directories.push(root);
  const config = JSON.parse(valid) as Config;
  configure(config);
  writeFileSync(join(root, "superman.config.json"), JSON.stringify(config));
  return root;
}

async function mergeReady(forge: Forge, configure: (config: Config) => void = () => {}, extra: Extra = {}) {
  return cliRun(["merge-ready", String(PR)], {
    cwd: configured(configure),
    host: fakeHost(forge, extra.seen),
    env: extra.env ?? { PATH: "/bin" },
    now: extra.now ?? (() => NOW),
  });
}

test("a head approval paired with a stale tested merge is refused", async () => {
  const forge = passingForge();
  const moved = "d".repeat(40);
  forge.baseHead = moved;
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`merge-ready: condition 6: CI tested base ${B}, but main is at ${moved}\n`);
  expect(result.stdout).not.toContain("gh pr merge");
});

test("a head approval paired with an unrelated tested merge is refused", async () => {
  const forge = passingForge();
  const other = "e".repeat(40);
  forge.commits[M] = { sha: M, parents: [{ sha: B }, { sha: other }] };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(
    `merge-ready: condition 4: tested merge ${M} merges ${B} and ${other}, not ${B} and ${H}\n`,
  );
  expect(result.stdout).not.toContain("gh pr merge");
});

test("an approved head whose tested merge covers the current base prints the head-pinned squash command", async () => {
  const result = await mergeReady(passingForge());
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(`gh pr merge ${PR} --repo ${REPO} --squash --match-head-commit ${H}\n`);
});

test("a push after the approval fails: the approved commit is no longer the head", async () => {
  const forge = passingForge();
  const approved = "f".repeat(40);
  forge.reviews = [{ ...forge.reviews[0], commit_id: approved }];
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 3: ${APPROVER}'s latest review approved ${approved}, not the head ${H}\n`,
  );
  expect(result.stdout).not.toContain("gh pr merge");
});

test("an approval by someone who is not an approver does not count", async () => {
  const forge = passingForge();
  forge.reviews = [
    { id: 8, user: { login: "someone-else" }, state: "APPROVED", commit_id: H, submitted_at: "2026-12-04T11:00:00Z" },
  ];
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 3: no approver's latest review approves the head ${H}\n`);
});

test("an approver whose latest review requests changes blocks, even beside a later approval", async () => {
  const forge = passingForge();
  const second = "second-approver";
  forge.reviews = [
    { id: 9, user: { login: second }, state: "CHANGES_REQUESTED", commit_id: H, submitted_at: "2026-12-04T10:30:00Z" },
    ...forge.reviews,
  ];
  const result = await mergeReady(forge, (config) => {
    config.identity.approvers.push(second);
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 3: ${second}'s latest review requests changes\n`);
});

test("a PR authored by anyone but the agent identity fails", async () => {
  const forge = passingForge();
  forge.pull = { ...forge.pull, user: { login: "mallory", type: "User" } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 1: the PR author is mallory, not ${AGENT}\n`);
});

test("an agent identity that is also an approver fails", async () => {
  const result = await mergeReady(passingForge(), (config) => {
    config.identity.approvers.push(AGENT);
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 1: the PR author ${AGENT} is an approver\n`);
});

test("in App mode a head branch outside the upstream repository fails", async () => {
  const forge = passingForge();
  forge.pull = { ...forge.pull, head: { ref: BRANCH, sha: H, repo: { full_name: "mallory/superman" } } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 1: the head repository is mallory/superman, not ${REPO}\n`);
});

test("an empty set of check runs fails", async () => {
  const forge = passingForge();
  forge.runs = [];
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: no ${WORKFLOW} run tested the head ${H} on ${BRANCH}\n`);
});

test("a run without one of the required jobs fails", async () => {
  const forge = passingForge();
  forge.jobs = forge.jobs.filter((job) => job.name !== JOBS[1]);
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: ${WORKFLOW} run ${RUN} has no required job ${JOBS[1]}\n`);
});

test.each(["skipped", "neutral", "cancelled", "failure"])(
  "a required job that concluded %s fails, though its run concluded success",
  async (conclusion) => {
    const forge = passingForge();
    forge.jobs = forge.jobs.map((job) => (job.name === JOBS[1] ? { ...job, conclusion } : job));
    const result = await mergeReady(forge);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      `merge-ready: condition 4: required job ${JOBS[1]} concluded ${conclusion}, not success\n`,
    );
  },
);

test("a required job whose check run another App produced fails", async () => {
  const forge = passingForge();
  const id = String(forge.jobs[0]?.id);
  forge.checkRuns[id] = { ...forge.checkRuns[id], app: { slug: "impostor-app" } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 4: required job ${JOBS[0]}'s check run comes from impostor-app, not github-actions\n`,
  );
});

test("an upload no required job was running for is another attempt's, so the jobs have no receipt", async () => {
  const forge = passingForge();
  forge.artifacts = [{ ...forge.artifacts[0], created_at: "2026-12-04T09:59:59Z" }];
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 4: required job ${JOBS[0]} uploaded no CI receipt while it ran\n` +
      `merge-ready: condition 4: required job ${JOBS[1]} uploaded no CI receipt while it ran\n`,
  );
});

test("a run whose artifacts hold no CI receipt fails: nothing binds its tested merge", async () => {
  const forge = passingForge();
  forge.receipts = {};
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 4: required job ${JOBS[0]} uploaded no CI receipt while it ran\n` +
      `merge-ready: condition 4: required job ${JOBS[1]} uploaded no CI receipt while it ran\n`,
  );
});

test("a CI receipt that names another head fails: it is another integration's evidence", async () => {
  const forge = passingForge();
  const other = "9".repeat(40);
  forge.receipts = bothReceipts({ ...ciReceipt(), headSha: other });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: a CI receipt of run ${RUN} names head ${other}, not ${H}\n`);
});

test("a CI receipt that names another branch fails: the PR kind is the head branch's", async () => {
  const forge = passingForge();
  forge.receipts = bothReceipts({ ...ciReceipt(), branch: "spec/superman-v0" });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 5: a CI receipt of run ${RUN} names branch spec/superman-v0, not ${BRANCH}\n`,
  );
});

test("a local receipt never stands in for the CI artifact", async () => {
  const forge = passingForge();
  forge.receipts = bothReceipts({ ...ciReceipt(), stage: "pre-pr" });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: a receipt of run ${RUN} comes from stage pre-pr, not ci\n`);
});

test("a CI receipt with a gate in its scope but no outcome for it fails", async () => {
  const forge = passingForge();
  forge.receipts = bothReceipts({
    ...ciReceipt(),
    results: fullResults(true).filter((entry) => entry.gate !== "G2"),
  });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`merge-ready: condition 4: a CI receipt of run ${RUN} has no outcome for G2\n`);
});

test("a failing job that is not required does not block", async () => {
  const forge = passingForge();
  forge.jobs = [
    ...forge.jobs,
    {
      id: 9100,
      name: "drift (reference tsc)",
      status: "completed",
      conclusion: "failure",
      run_attempt: 1,
      head_sha: H,
    },
  ];
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("a head branch that names no PR kind fails", async () => {
  const forge = passingForge();
  const branch = "feature/merge-ready";
  forge.pull = { ...forge.pull, head: { ref: branch, sha: H, repo: { full_name: REPO } } };
  forge.runs = [{ ...forge.runs[0], head_branch: branch }];
  forge.receipts = bothReceipts({ ...ciReceipt(), branch });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 5: branch ${branch} names no PR kind (spec/{slug}, ticket/{slug}-{nn}, chore/skills-* or chore/wiki-*)\n`,
  );
});

test("a PR into another base branch fails", async () => {
  const forge = passingForge();
  forge.pull = { ...forge.pull, base: { ref: "release", sha: B, repo: { full_name: REPO } } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("merge-ready: condition 6: the PR targets release, not main\n");
});

test.each([
  [false, "dirty", "merge-ready: condition 6: GitHub reports the PR not mergeable (dirty)\n"],
  [
    null,
    "unknown",
    "merge-ready: condition 6: GitHub has not computed whether the PR is mergeable yet; rerun merge-ready\n",
  ],
])("a PR whose mergeable is %s fails", async (mergeable, state, message) => {
  const forge = passingForge();
  forge.pull = { ...forge.pull, mergeable, mergeable_state: state };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(message);
});

const CHECKED =
  "merge-ready: checked §9.2 conditions 1–6, execution identities, runtime identities, quality accounting, and mutation-audit consequences; audit checks condition 7 after the merge\n";

test("the output lists full merge-ready scope beside the command and no longer names ticket 38 or by-hand checks", async () => {
  const result = await mergeReady(passingForge());
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(CHECKED);
  expect(result.stdout).not.toContain("ticket 38");
  expect(result.stdout).not.toContain("by hand");
  expect(result.stdout.indexOf(CHECKED)).toBeLessThan(result.stdout.indexOf("gh pr merge"));
});

test("a refused PR's output lists the same scope", async () => {
  const forge = passingForge();
  forge.runs = [];
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stdout).toBe(CHECKED);
});

test("on a base whose checks must be up to date, the output says GitHub refuses a merge once main moves", async () => {
  const result = await mergeReady(passingForge());
  expect(result.stdout).toContain(
    "merge-ready: the command pins the head only; main requires up-to-date checks, so GitHub refuses the merge once main moves\n",
  );
});

test("on a base without up-to-date protection, the output says its freshness is best effort", async () => {
  const forge = passingForge();
  forge.rules = [];
  const result = await mergeReady(forge);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(
    "merge-ready: the command pins the head only; main does not require up-to-date checks, so its freshness holds only as of this check, and audit reviews the merge afterwards\n",
  );
});

test("a passing PR writes a merge-ready receipt with its approval, its evidence and its scope", async () => {
  const result = await mergeReady(passingForge());
  expect(result.code).toBe(0);
  const receipt = JSON.parse(readFileSync(result.receipt ?? "", "utf8"));
  expect(result.receipt).toContain(`merge-ready-${H}-${NOW}.json`);
  expect(receipt).toMatchObject({
    kind: "merge-ready",
    repo: REPO,
    branch: BRANCH,
    prKind: "ticket",
    headSha: H,
    baseSha: B,
    testedMergeSha: M,
    verdict: "pass",
    startedAt: new Date(NOW).toISOString(),
    mergeReady: {
      pr: PR,
      author: AGENT,
      approver: APPROVER,
      reviewId: 7,
      reviewCommitId: H,
      currentBaseSha: B,
      baseFreshness: "strict",
      checks: JOBS.map((job, index) => ({
        workflow: WORKFLOW,
        job,
        app: "github-actions",
        runId: RUN,
        runAttempt: 1,
        checkRunId: 9000 + index,
      })),
    },
  });
  expect(receipt.mergeReady).not.toHaveProperty("notChecked");
  expect(receipt.results).toEqual([
    ...["condition 1", "condition 3", "condition 4", "condition 5", "condition 6"].map((gate) => ({
      gate: `§9.2 ${gate}`,
      status: "pass",
    })),
    { gate: "§5.5/§8 execution identities", status: "pass" },
    { gate: "§5.10 runtime identities", status: "pass" },
    {
      gate: "§5.4 mutation audit",
      status: "n/a",
      reason: "broad mutation audit not yet activated (pending spec/superman-v0-broad-audit)",
    },
  ]);
});

test("a refused PR's receipt fails the condition its reason names and keeps the others passing", async () => {
  const forge = passingForge();
  const moved = "d".repeat(40);
  forge.baseHead = moved;
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  const receipt = JSON.parse(readFileSync(result.receipt ?? "", "utf8"));
  expect(receipt.verdict).toBe("fail");
  expect(receipt.results).toContainEqual({
    gate: "§9.2 condition 6",
    status: "fail",
    reason: `condition 6: CI tested base ${B}, but main is at ${moved}`,
  });
  expect(receipt.results).toContainEqual({ gate: "§9.2 condition 3", status: "pass" });
});

test("superman merge-ready <pr> runs merge-ready through the CLI", async () => {
  const root = mkdtempSync(join(tmpdir(), "superman-merge-ready-"));
  directories.push(root);
  writeFileSync(join(root, "superman.config.json"), valid);
  const result = await cliRun(["merge-ready", String(PR)], {
    cwd: root,
    host: fakeHost(passingForge()),
    env: { PATH: "/bin" },
    now: () => NOW,
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(`gh pr merge ${PR} --repo ${REPO} --squash --match-head-commit ${H}\n`);
});

test.each([[["merge-ready"]], [["merge-ready", "42", "43"]], [["merge-ready", "#42"]]])(
  "superman %j prints the usage and exits 2",
  async (args) => {
    expect(await cliRun(args, { cwd: "/nonexistent" })).toEqual({
      code: 2,
      stdout: "",
      stderr:
        "usage: superman --version | doctor | pr open <ticket> [--draft] [--body-file <path>] | init [--force] | gate pre-commit | gate pre-pr|ci|nightly [--base <ref>] [--gate <gate>] [--receipt <path>] [--mutation-lane <fast|slow>] [--incremental] [--affected] [--broad-audit] [--release-revision <sha>] | affected [--base <ref>] [--staged] [--json] | comments record | next | claim <ticket> [--release|--reclaim] | skills sync [--harness claude|codex|opencode] [--copy] | skills lock --pocock <sha> | skills verify [--ci] | merge-ready <pr> | audit [--since <date>] | wiki check [--base <ref>] [--staged] [--full] [--pr <number>] [--receipt <path>] | cache publish --policy <path> --artifacts <dir> --receipt <path>\n",
    });
  },
);

test.each([[["merge-ready", "0"]], [["merge-ready", "042"]]])(
  "superman %j, a PR number GitHub never assigns, prints the usage and exits 2",
  async (args) => {
    expect(await cliRun(args, { cwd: "/nonexistent" })).toEqual({
      code: 2,
      stdout: "",
      stderr:
        "usage: superman --version | doctor | pr open <ticket> [--draft] [--body-file <path>] | init [--force] | gate pre-commit | gate pre-pr|ci|nightly [--base <ref>] [--gate <gate>] [--receipt <path>] [--mutation-lane <fast|slow>] [--incremental] [--affected] [--broad-audit] [--release-revision <sha>] | affected [--base <ref>] [--staged] [--json] | comments record | next | claim <ticket> [--release|--reclaim] | skills sync [--harness claude|codex|opencode] [--copy] | skills lock --pocock <sha> | skills verify [--ci] | merge-ready <pr> | audit [--since <date>] | wiki check [--base <ref>] [--staged] [--full] [--pr <number>] [--receipt <path>] | cache publish --policy <path> --artifacts <dir> --receipt <path>\n",
    });
  },
);

test("a run of another workflow than the required one does not count", async () => {
  const forge = passingForge();
  forge.runs = [{ ...forge.runs[0], path: ".github/workflows/other.yml" }];
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: no ${WORKFLOW} run tested the head ${H} on ${BRANCH}\n`);
});

// Failures of the forge, the host or the clone are tool errors (exit 2), never a verdict.

test("without a config merge-ready fails as misconfigured", async () => {
  const root = mkdtempSync(join(tmpdir(), "superman-merge-ready-"));
  directories.push(root);
  const result = await cliRun(["merge-ready", String(PR)], { cwd: root, host: fakeHost(passingForge()) });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("superman.config.json");
});

test("without an exec host merge-ready fails as a tool error", async () => {
  expect(await cliRun(["merge-ready", String(PR)], { cwd: configured() })).toEqual({
    code: 2,
    stdout: "",
    stderr: "merge-ready: no exec host\n",
  });
});

test.each([
  [{ gh: "missing" as const }, "merge-ready: cannot read the PR\n"],
  [{ failing: [`repos/${REPO}/pulls/${PR}`] }, "merge-ready: cannot read the PR\n"],
  [{ garbled: [`repos/${REPO}/pulls/${PR}`] }, "merge-ready: cannot parse the PR\n"],
  [{ download: "fails" as const }, `merge-ready: cannot download run ${RUN}'s artifacts\n`],
  [{ git: "fails" as const }, "merge-ready: cannot resolve the receipt location\n"],
  [{ git: "missing" as const }, "merge-ready: cannot resolve the receipt location\n"],
])("a failing forge, clone or tool (%j) is a tool error", async (failure, message) => {
  const result = await mergeReady({ ...passingForge(), ...failure });
  expect(result).toEqual({ code: 2, stdout: "", stderr: message });
});

test("a host that cannot spawn is a tool failure", async () => {
  const forge: Forge = { ...passingForge(), spawn: "throws" };
  const result = await cliRun(["merge-ready", String(PR)], { cwd: configured(), host: fakeHost(forge) });
  expect(result).toEqual({ code: 2, stdout: "", stderr: "merge-ready: tool failure\n" });
});

test("gh runs with the caller's environment, such as the approver's GH_CONFIG_DIR", async () => {
  const seen: Seen = { calls: [], downloads: [] };
  const env = { PATH: "/bin", GH_CONFIG_DIR: "/approver/gh" };
  expect((await mergeReady(passingForge(), () => {}, { env, seen })).code).toBe(0);
  const gh = seen.calls.filter((call) => call.program === "gh");
  expect(gh.length).toBeGreaterThan(0);
  for (const call of gh) expect(call.env).toEqual(env);
});

test("the artifact download directory is removed afterwards", async () => {
  const seen: Seen = { calls: [], downloads: [] };
  expect((await mergeReady(passingForge(), () => {}, { seen })).code).toBe(0);
  expect(seen.downloads).toHaveLength(1);
  expect(existsSync(seen.downloads[0] as string)).toBe(false);
});

test("an artifact's other files, JSON or not, are not receipts", async () => {
  const forge = passingForge();
  forge.files = {
    "gates-darwin-arm64": { "lcov.info": "TN:\nend_of_record\n", "summary.json": '{"schema":"other/1"}' },
  };
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

// The run, review and receipt that decide: chosen as GitHub records them, not by list order.

test("the head's latest run decides, whatever order GitHub lists the runs in", async () => {
  const forge = passingForge();
  const run = forge.runs[0] as Json;
  forge.runs = [{ ...run, id: 4100, run_number: 6 }, run, { ...run, id: 4000, run_number: 5 }];
  const failed = forge.jobs.map((job) => ({ ...job, conclusion: "failure" }));
  forge.jobsByRun = { "4100": failed, "4000": failed };
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("another PR's run on the same head does not count, like PR #15's beside PR #16", async () => {
  const forge = passingForge();
  forge.runs = [...forge.runs, { ...forge.runs[0], id: 4300, run_number: 9, head_branch: "spec/another-pr" }];
  forge.jobsByRun = { "4300": [] };
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("each required workflow is judged by its own run and its own jobs", async () => {
  const forge = passingForge();
  const candidate = ".github/workflows/candidate.yml";
  forge.runs = [...forge.runs, { ...forge.runs[0], id: 5151, run_number: 3, path: candidate }];
  forge.jobsByRun = {
    "5151": [
      {
        id: 9500,
        name: "candidate (macos-15)",
        conclusion: "success",
        run_attempt: 1,
        started_at: "2026-12-04T10:02:00Z",
        completed_at: "2026-12-04T10:06:00Z",
        labels: ["self-hosted", "macOS", "ARM64", "r3dlex-org"],
        runner_id: 101,
        runner_name: "r3dlex-mac-1",
        runner_group_id: 10,
        runner_group_name: "r3dlex-pr",
      },
    ],
  };
  forge.checkRuns["9500"] = { id: 9500, app: { slug: "github-actions" } };
  forge.artifactsByRun = { "5151": [{ id: 6, name: "candidate", created_at: "2026-12-04T10:05:00Z" }] };
  const candidateReceipt = ciReceipt("mac");
  candidateReceipt.executionIdentity = {
    ...(candidateReceipt.executionIdentity as Json),
    workflow: candidate,
    job: "candidate (macos-15)",
    runId: 5151,
  };
  forge.receiptsByRun = { "5151": { candidate: candidateReceipt } };
  const result = await mergeReady(forge, (config) => {
    config.forge.requiredChecks.push({ workflow: candidate, job: "candidate (macos-15)", app: "github-actions" });
  });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("the latest review decides by time, whatever order GitHub lists the reviews in", async () => {
  const forge = passingForge();
  forge.reviews = [
    ...forge.reviews,
    {
      id: 6,
      user: { login: APPROVER },
      state: "CHANGES_REQUESTED",
      commit_id: H,
      submitted_at: "2026-12-04T10:00:00Z",
    },
  ];
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("an approver's comment after their approval does not withdraw it", async () => {
  const forge = passingForge();
  forge.reviews = [
    ...forge.reviews,
    { id: 10, user: { login: APPROVER }, state: "COMMENTED", commit_id: H, submitted_at: "2026-12-04T12:00:00Z" },
  ];
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("a review by a deleted account is no approver's review", async () => {
  const forge = passingForge();
  forge.reviews = [
    { id: 5, user: null, state: "CHANGES_REQUESTED", commit_id: H, submitted_at: "2026-12-04T11:30:00Z" },
    ...forge.reviews,
  ];
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("a PR from a deleted fork names no head repository", async () => {
  const forge = passingForge();
  forge.pull = { ...forge.pull, head: { ref: BRANCH, sha: H, repo: null } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 1: the head repository is a deleted repository, not ${REPO}\n`);
});

function onBranch(branch: string): Forge {
  const forge = passingForge();
  forge.pull = { ...forge.pull, head: { ref: branch, sha: H, repo: { full_name: REPO } } };
  forge.runs = [{ ...forge.runs[0], head_branch: branch }];
  const isSpec = branch.startsWith("spec/");
  const isSkills = branch.startsWith("chore/skills-");
  const isWiki = branch.startsWith("chore/wiki-");
  const isTicket = !isSpec && !isSkills && !isWiki;
  const changed = isSpec
    ? ".scratch/superman-v0/spec.md"
    : isSkills
      ? "skills/ship/SKILL.md"
      : isWiki
        ? "wiki/log.md"
        : "src/app.ts";
  forge.pullFiles = [{ filename: changed, status: "modified" }];
  forge.headFiles = { ...forge.baseFiles, [changed]: "updated\n" };
  forge.receipts = bothReceipts({ ...ciReceipt(), branch, results: fullResults(isTicket) });
  return forge;
}

test.each(["spec/superman-v0-slice-07", "chore/skills-pin", "chore/wiki-log"])(
  "a %s branch names a PR kind",
  async (branch) => {
    const result = await mergeReady(onBranch(branch));
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
  },
);

test.each(["chore/skills-pin/extra", "x/chore/skills-pin", "chore/skills-", "chore/tools-pin"])(
  "a %s branch names no PR kind",
  async (branch) => {
    const result = await mergeReady(onBranch(branch));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`merge-ready: condition 5: branch ${branch} names no PR kind`);
  },
);

test("without configured branch templates the spec's defaults apply", async () => {
  const result = await mergeReady(passingForge(), (config) => {
    delete config.branches;
  });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("configured branch templates replace the defaults", async () => {
  const custom = (config: Config) => {
    config.branches = { spec: "plan/{slug}", ticket: "work/{slug}/{nn}" };
  };
  expect((await mergeReady(onBranch("work/superman-v0/07"), custom)).code).toBe(0);
  const refused = await mergeReady(passingForge(), custom);
  expect(refused.stderr).toBe(
    `merge-ready: condition 5: branch ${BRANCH} names no PR kind (plan/{slug}, work/{slug}/{nn}, chore/skills-* or chore/wiki-*)\n`,
  );
});

test("a malformed entry in a receipt's results is no outcome, and the gate still has its own", async () => {
  const forge = passingForge();
  forge.receipts = bothReceipts({
    ...ciReceipt(),
    results: [null, ...fullResults(true)],
  });
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test.each([
  [[{ sha: B }, { sha: H }, { sha: M }], `${B} and ${H} and ${M}`],
  [[{ sha: "e".repeat(40) }, { sha: H }], `${"e".repeat(40)} and ${H}`],
])("a tested merge with parents %j is not the merge of the tested base and this head", async (parents, named) => {
  const forge = passingForge();
  forge.commits[M] = { sha: M, parents };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: tested merge ${M} merges ${named}, not ${B} and ${H}\n`);
});

test.each(["2026-12-04T10:01:00Z", "2026-12-04T10:25:00Z"])(
  "an upload at %s, a required job's first or last second, is that job's",
  async (at) => {
    const forge = passingForge();
    forge.artifacts = forge.artifacts.map((artifact) => ({ ...artifact, created_at: at }));
    const result = await mergeReady(forge);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
  },
);

test.each([
  [[{ type: "required_status_checks", parameters: { strict_required_status_checks_policy: false } }]],
  [[{ type: "pull_request", parameters: { strict_required_status_checks_policy: true } }, { type: "deletion" }]],
])("rules %j do not require up-to-date checks", async (rules) => {
  const forge = passingForge();
  forge.rules = rules;
  const result = await mergeReady(forge);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("main does not require up-to-date checks");
});

// The receipt: where it lands and what it records.

test("the receipt lands in the clone's git-path superman/receipts and times the run", async () => {
  const forge = passingForge();
  const clock = [NOW, NOW + 250];
  const root = configured();
  const result = await cliRun(["merge-ready", String(PR)], {
    cwd: root,
    host: fakeHost(forge),
    env: { PATH: "/bin" },
    now: () => clock.shift() ?? NOW + 250,
  });
  expect(result.receipt).toBe(join(root, ".git/superman/receipts", `merge-ready-${H}-${NOW}.json`));
  expect(JSON.parse(readFileSync(result.receipt ?? "", "utf8")).durationMs).toBe(250);
});

test("a refusal for requested changes records no approving review", async () => {
  const forge = passingForge();
  forge.reviews = [{ ...forge.reviews[0], state: "CHANGES_REQUESTED" }];
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  const mergeReadyBlock = JSON.parse(readFileSync(result.receipt ?? "", "utf8")).mergeReady;
  expect(mergeReadyBlock).not.toHaveProperty("approver");
  expect(mergeReadyBlock).not.toHaveProperty("reviewId");
  expect(mergeReadyBlock).not.toHaveProperty("reviewCommitId");
});

test.each([`x${B}`, `${B}x`, "a"])(
  "a CI receipt's base %s that is no commit id stays out of the receipt",
  async (base) => {
    const forge = passingForge();
    forge.receipts = bothReceipts({ ...ciReceipt(), baseSha: base });
    const result = await mergeReady(forge);
    expect(result.code).toBe(1);
    const receipt = JSON.parse(readFileSync(result.receipt ?? "", "utf8"));
    expect(receipt).not.toHaveProperty("baseSha");
    expect(receipt.testedMergeSha).toBe(M);
  },
);

test("superman merge-ready takes any positive PR number and refuses trailing text", async () => {
  const root = configured();
  const host = fakeHost(passingForge());
  expect(await cliRun(["merge-ready", "123"], { cwd: root, host })).toEqual({
    code: 2,
    stdout: "",
    stderr: "merge-ready: cannot read the PR\n",
  });
  expect((await cliRun(["merge-ready", "42x"], { cwd: root, host })).stderr).toMatch(/^usage: superman /u);
});

// Re-runs, namesakes, kinds, rules and artifact files.

test("a re-run passes: carried-over jobs keep their uploads, a re-run job brings its own", async () => {
  const forge = passingForge();
  forge.runs = [{ ...forge.runs[0], run_attempt: 3 }];
  forge.jobs = forge.jobs.map((job) =>
    job.name === JOBS[1]
      ? { ...job, run_attempt: 3, started_at: "2026-12-04T11:00:00Z", completed_at: "2026-12-04T11:20:00Z" }
      : job,
  );
  forge.artifacts = [
    { id: 8, name: "gates-linux-x64", created_at: "2026-12-04T11:15:00Z" },
    { id: 5, name: "gates-darwin-arm64", created_at: "2026-12-04T10:20:00Z" },
    { id: 4, name: "gates-linux-x64", created_at: "2026-12-04T10:21:00Z" },
  ];
  const x64Attempt3 = ciReceipt("x64");
  x64Attempt3.executionIdentity = { ...(x64Attempt3.executionIdentity as Json), attempt: 3 };
  forge.receipts = { "gates-darwin-arm64": ciReceipt("mac"), "gates-linux-x64": x64Attempt3 };
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("a failing job cannot hide behind a namesake's success", async () => {
  const forge = passingForge();
  forge.jobs = [...forge.jobs, { ...forge.jobs[1], id: 9001 + 50, conclusion: "failure" }];
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 4: required job ${JOBS[1]} concluded failure, not success\n`);
});

test("a branch two templates both match names more than one PR kind", async () => {
  const result = await mergeReady(onBranch("work/demo-7"), (config) => {
    config.branches = { spec: "work/{slug}", ticket: "work/{slug}-{nn}" };
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    "merge-ready: condition 5: branch work/demo-7 names more than one PR kind (spec, ticket)\n",
  );
  expect(JSON.parse(readFileSync(result.receipt ?? "", "utf8"))).not.toHaveProperty("prKind");
});

test("rulesets GitHub hides or lacks (HTTP 404) mean best effort", async () => {
  const forge: Forge = { ...passingForge(), hidden: [`repos/${REPO}/rules/branches/main`] };
  const result = await mergeReady(forge);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("main does not require up-to-date checks");
});

test("an artifact's receipt that is not JSON is a tool error that names it", async () => {
  const forge = passingForge();
  forge.receipts = { ...forge.receipts, "gates-darwin-arm64": "{ truncated" };
  expect(await mergeReady(forge)).toEqual({
    code: 2,
    stdout: "",
    stderr: "merge-ready: cannot parse artifact file gates-darwin-arm64/bootstrap.json\n",
  });
});

test("an upload after its job finished is not that job's", async () => {
  const forge = passingForge();
  forge.artifacts = forge.artifacts.map((artifact) => ({ ...artifact, created_at: "2026-12-04T10:25:01Z" }));
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    `merge-ready: condition 4: required job ${JOBS[0]} uploaded no CI receipt while it ran\n` +
      `merge-ready: condition 4: required job ${JOBS[1]} uploaded no CI receipt while it ran\n`,
  );
});

test("a SHA-256 repository's tested base is recorded", async () => {
  const forge = passingForge();
  const base256 = "b".repeat(64);
  forge.receipts = bothReceipts({ ...ciReceipt(), baseSha: base256 });
  const result = await mergeReady(forge);
  expect(result.receipt).toBeTruthy();
  expect(JSON.parse(readFileSync(result.receipt ?? "", "utf8")).baseSha).toBe(base256);
});

test("a ruleset read GitHub refuses (HTTP 403) means best effort", async () => {
  const forge: Forge = { ...passingForge(), refused: [`repos/${REPO}/rules/branches/main`] };
  const result = await mergeReady(forge);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("main does not require up-to-date checks");
});

test("two overlapping required jobs cannot share one uploaded CI receipt", async () => {
  const forge = passingForge();
  forge.artifacts = [forge.artifacts[0]];
  forge.receipts = { "gates-darwin-arm64": ciReceipt() };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("uploaded no CI receipt while it ran");
});

test("a CI receipt with a failing gate outcome fails admission", async () => {
  const forge = passingForge();
  forge.receipts = bothReceipts({ ...ciReceipt(), results: [{ gate: "G1", status: "fail" }] });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("reports fail for G1");
});

test.each([
  ["empty scope", { scope: [] }],
  ["missing scope", { scope: undefined }],
])("a CI receipt with %s fails admission", async (_, patch) => {
  const forge = passingForge();
  const body = { ...ciReceipt(), ...patch };
  if (patch.scope === undefined) delete body.scope;
  forge.receipts = bothReceipts(body);
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("declares no gate scope");
});

test.each([
  ["n/a without reason", { gate: "G2", status: "n/a" }, "reports n/a for G2 without a reason"],
  [
    "unarmed with blank reason",
    { gate: "G2", status: "unarmed", reason: "   " },
    "reports unarmed for G2 without a reason",
  ],
  ["an unknown gate status", { gate: "G2", status: "skipped" }, "has no outcome for G2"],
])("a CI receipt with %s fails admission", async (_, entry, expected) => {
  const forge = passingForge();
  forge.receipts = bothReceipts({
    ...ciReceipt(),
    scope: ["G1", "G2"],
    results: [{ gate: "G1", status: "pass" }, entry],
  });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(expected);
});

test.each<[string, Record<string, unknown>, string]>([
  ["a non-pass verdict", { verdict: "fail" }, "reports verdict fail"],
  ["a deferred verdict with no deferred gate", { verdict: "deferred" }, "reports verdict deferred"],
  [
    "a partial-feedback verdict without scoped feedback",
    { verdict: "partial-feedback" },
    "reports verdict partial-feedback",
  ],
  [
    "an unknown verdict even with scoped feedback",
    { verdict: "unknown", feedback: "scoped" },
    "reports verdict unknown",
  ],
  ["a failed inputIntegrity object", { inputIntegrity: { status: "fail", reason: "dirty" } }, "inputIntegrity"],
  ["a failed inputIntegrity string", { inputIntegrity: "fail" }, "inputIntegrity"],
  ["a null inputIntegrity", { inputIntegrity: null }, "inputIntegrity"],
  ["an evaluatedSha that differs from testedMergeSha", { evaluatedSha: H }, "evaluated"],
  ["a missing evaluatedSha", { evaluatedSha: undefined }, "evaluated"],
  ["missing evaluatedSha and testedMergeSha", { evaluatedSha: undefined, testedMergeSha: undefined }, "evaluated"],
])("a CI receipt with %s fails admission", async (_, patch, expected) => {
  const forge = passingForge();
  const body: Record<string, unknown> = { ...ciReceipt(), ...patch };
  if (patch.evaluatedSha === undefined && "evaluatedSha" in patch) delete body.evaluatedSha;
  if (patch.testedMergeSha === undefined && "testedMergeSha" in patch) delete body.testedMergeSha;
  forge.receipts = bothReceipts(body);
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(expected);
});

test("a CI receipt with verdict deferred (with deferred G6) paired with g6-slow partial-feedback/scoped passes", async () => {
  const forge = passingForge();
  forge.jobs = [
    ...forge.jobs,
    {
      id: 9002,
      name: "g6-slow",
      status: "completed",
      conclusion: "success",
      run_attempt: 1,
      head_sha: H,
      started_at: "2026-12-04T10:01:00Z",
      completed_at: "2026-12-04T10:25:00Z",
      labels: ["self-hosted", "Linux", "X64", "r3dlex-org"],
      runner_id: 102,
      runner_name: "r3dlex-x64-1",
      runner_group_id: 10,
      runner_group_name: "r3dlex-pr",
    },
  ];
  forge.checkRuns["9002"] = {
    id: 9002,
    name: "g6-slow",
    head_sha: H,
    conclusion: "success",
    app: { slug: "github-actions" },
  };
  forge.artifacts = [
    ...forge.artifacts,
    { id: 7, name: "g6-slow-linux-x64", expired: false, created_at: "2026-12-04T10:22:00Z" },
  ];
  const deferredResults = fullResults(true).map((entry) =>
    entry.gate === "G6" ? { gate: "G6", status: "deferred", reason: "slow lane: g6-slow carries the verdict" } : entry,
  );
  const slowReceipt = ciReceipt("x64");
  slowReceipt.verdict = "partial-feedback";
  slowReceipt.feedback = "scoped";
  slowReceipt.scope = ["G6"];
  slowReceipt.results = [{ gate: "G6", status: "pass" }];
  slowReceipt.executionIdentity = {
    ...(slowReceipt.executionIdentity as Json),
    profileId: "linux-x64-slow",
    profileHash: PROFILE_HASH_SLOW,
    job: "g6-slow",
  };
  forge.receipts = {
    ...bothReceipts({ ...ciReceipt(), verdict: "deferred", satisfiesFullBar: false, results: deferredResults }),
    "g6-slow-linux-x64": slowReceipt,
  };
  const result = await mergeReady(forge, (config) => {
    config.forge.requiredChecks.push({ workflow: WORKFLOW, job: "g6-slow", app: "github-actions" });
  });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("a failing gate outcome cannot hide behind a passing outcome or sit outside scope", async () => {
  const masked = passingForge();
  masked.receipts = bothReceipts({
    ...ciReceipt(),
    scope: ["G1"],
    results: [
      { gate: "G1", status: "pass" },
      { gate: "G1", status: "fail" },
    ],
  });
  const maskedResult = await mergeReady(masked);
  expect(maskedResult.code).toBe(1);
  expect(maskedResult.stderr).toContain("reports fail for G1");

  const extraFail = passingForge();
  extraFail.receipts = bothReceipts({
    ...ciReceipt(),
    scope: ["G1"],
    results: [
      { gate: "G1", status: "pass" },
      { gate: "G5", status: "fail" },
    ],
  });
  const extraResult = await mergeReady(extraFail);
  expect(extraResult.code).toBe(1);
  expect(extraResult.stderr).toContain("reports fail for G5");

  const extraPass = passingForge();
  extraPass.receipts = bothReceipts({
    ...ciReceipt(),
    results: [...fullResults(true), { gate: "G12", status: "pass" }],
  });
  expect((await mergeReady(extraPass)).code).toBe(0);
});

test.each<[string, unknown]>([
  ["missing", undefined],
  ["non-hex string", "not-a-sha"],
  ["non-string array matching hex regex", [M]],
])("a CI receipt with a %s testedMergeSha exits 1, not 2", async (_, badMerge) => {
  const forge = passingForge();
  const body: Record<string, unknown> = { ...ciReceipt(), testedMergeSha: badMerge };
  if (badMerge === undefined) delete body.testedMergeSha;
  forge.receipts = bothReceipts(body);
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("invalid tested merge");
});

test("multiple matrix receipts sharing testedMergeSha and baseSha fetch the merge commit only once", async () => {
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(passingForge(), undefined, { seen });
  expect(result.code).toBe(0);
  const commitCalls = seen.calls.filter((call) => call.args.some((arg) => arg.includes(`/commits/${M}`)));
  expect(commitCalls).toHaveLength(1);
});

test("a self-approval by the PR author fails condition 3", async () => {
  const forge = passingForge();
  forge.pull = { ...forge.pull, user: { login: APPROVER, type: "User" } };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`condition 3: ${APPROVER} cannot approve their own PR`);
});

test("a draft PR fails condition 6", async () => {
  const forge = passingForge();
  forge.pull = { ...forge.pull, draft: true };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("merge-ready: condition 6: the PR is still a draft\n");
});

test("overlapping required jobs match distinct artifacts via augmenting paths", async () => {
  const forge = passingForge();
  // Job 0 runs 10:05-10:20 (overlaps both artifacts); Job 1 runs 10:00-10:10 (only artifact 0).
  forge.jobs = [
    { ...forge.jobs[0], started_at: "2026-12-04T10:05:00Z", completed_at: "2026-12-04T10:20:00Z" },
    { ...forge.jobs[1], started_at: "2026-12-04T10:00:00Z", completed_at: "2026-12-04T10:10:00Z" },
  ];
  forge.artifacts = [
    { ...forge.artifacts[1], created_at: "2026-12-04T10:08:00Z" },
    { ...forge.artifacts[0], created_at: "2026-12-04T10:15:00Z" },
  ];
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test.each([
  ["string pass", "pass"],
  ["object pass", { status: "pass" }],
])("a CI receipt with inputIntegrity %s and reasoned unarmed gate passes", async (_, inputIntegrity) => {
  const forge = passingForge();
  forge.receipts = bothReceipts({
    ...ciReceipt(),
    inputIntegrity,
    results: fullResults(true).map((entry) =>
      entry.gate === "G7" ? { gate: "G7", status: "unarmed", reason: "tickets 08-10" } : entry,
    ),
  });
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

// HIGH-1: explicit timeouts and paginated maxBytes headroom.

test.each<[string, "api" | "download" | "git" | "rules", number, string, string | undefined]>([
  ["gh api", "api", 30_000, "merge-ready: cannot read the PR\n", undefined],
  ["gh run download", "download", 60_000, `merge-ready: cannot download run ${RUN}'s artifacts\n`, undefined],
  ["git rev-parse", "git", 30_000, "merge-ready: cannot resolve the receipt location\n", undefined],
  [
    "ghOrAbsent ruleset with 404 stderr",
    "rules",
    30_000,
    "merge-ready: cannot read the main branch's rules\n",
    "gh: Not Found (HTTP 404)\n",
  ],
])("a hanging %s times out and returns exit 2", async (_, target, timeoutMs, expectedStderr, stderr) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let releaseHang: (() => void) | undefined;
  let notifySpawned!: () => void;
  const spawned = new Promise<void>((resolve) => {
    notifySpawned = resolve;
  });
  try {
    const forge: Forge = {
      ...passingForge(),
      hanging: {
        target,
        stderr,
        onSpawn(kill) {
          releaseHang = kill;
          notifySpawned();
        },
      },
    };
    const pending = mergeReady(forge);
    const outcome = await Promise.race([
      spawned.then(() => "spawned" as const),
      pending.then((result) => ({ done: result })),
    ]);
    if (outcome !== "spawned") {
      expect.fail(`expected ${target} to spawn, got exit ${outcome.done.code}: ${outcome.done.stderr}`);
    }
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(timeoutMs);
    expect(await pending).toEqual({ code: 2, stdout: "", stderr: expectedStderr });
  } finally {
    releaseHang?.();
    vi.useRealTimers();
  }
});

test("paginated forge lists larger than 1 MiB do not overflow exec maxBytes", async () => {
  const forge = passingForge();
  const filler = "x".repeat(4000);
  const comments = Array.from({ length: 300 }, (_, index) => ({
    id: index + 100,
    user: { login: "reviewer" },
    state: "COMMENTED",
    commit_id: H,
    submitted_at: "2026-12-04T10:00:00Z",
    body: filler,
  }));
  forge.reviews = [...comments, ...forge.reviews];
  const result = await mergeReady(forge);
  expect(result.code).toBe(0);
});

// HIGH-2: conditional gh run download, --name scoping, and expired artifact filtering.

test.each(["cancelled", "skipped", null] as const)(
  "a run with zero succeeded required jobs (%s) and no artifacts skips download, exits 1, and writes a failing receipt",
  async (conclusion) => {
    const seen: Seen = { calls: [], downloads: [] };
    const forge = passingForge();
    forge.jobs = forge.jobs.map((job) => ({ ...job, conclusion }));
    forge.artifacts = [];
    forge.download = "fails";
    const result = await mergeReady(forge, undefined, { seen });
    expect(result.code).toBe(1);
    expect(seen.downloads).toHaveLength(0);
    expect(seen.calls.some((call) => call.args.some((arg) => arg.includes("/artifacts")))).toBe(false);
    expect(seen.calls.some((call) => call.args[0] === "run" && call.args[1] === "download")).toBe(false);
    expect(result.stderr).toContain(`concluded ${String(conclusion)}, not success`);
    expect(result.receipt).toBeTruthy();
    expect(JSON.parse(readFileSync(result.receipt ?? "", "utf8")).verdict).toBe("fail");
  },
);

test("an all-expired artifact list exits 1 with unmatched jobs without calling gh run download", async () => {
  const seen: Seen = { calls: [], downloads: [] };
  const forge = passingForge();
  forge.artifacts = forge.artifacts.map((artifact) => ({ ...artifact, expired: true }));
  forge.download = "fails";
  const result = await mergeReady(forge, undefined, { seen });
  expect(result.code).toBe(1);
  expect(seen.calls.some((call) => call.args[0] === "run" && call.args[1] === "download")).toBe(false);
  expect(result.stderr).toBe(
    `merge-ready: condition 4: required job ${JOBS[0]} uploaded no CI receipt while it ran\n` +
      `merge-ready: condition 4: required job ${JOBS[1]} uploaded no CI receipt while it ran\n`,
  );
  expect(JSON.parse(readFileSync(result.receipt ?? "", "utf8")).verdict).toBe("fail");
});

test("an expired artifact sharing a name with a valid artifact is ignored regardless of list order", async () => {
  const forge = passingForge();
  forge.artifacts = [
    { id: 99, name: "gates-darwin-arm64", expired: true, created_at: "2026-12-04T09:00:00Z" },
    ...forge.artifacts,
    { id: 98, name: "gates-linux-x64", expired: true, created_at: "2026-12-04T09:00:00Z" },
  ];
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("gh run download requests only distinct candidate non-expired artifacts via --name", async () => {
  const seen: Seen = { calls: [], downloads: [] };
  const forge = passingForge();
  forge.artifacts = [
    ...forge.artifacts,
    { id: 7, name: "unrelated-old", expired: false, created_at: "2026-12-04T09:00:00Z" },
    { id: 8, name: "expired-in-window", expired: true, created_at: "2026-12-04T10:20:00Z" },
  ];
  const result = await mergeReady(forge, undefined, { seen });
  expect(result.code).toBe(0);
  const downloadCall = seen.calls.find((call) => call.args[0] === "run" && call.args[1] === "download");
  expect(downloadCall?.args).toContain("--name");
  const names: string[] = [];
  for (let index = 0; index < (downloadCall?.args.length ?? 0); index++) {
    if (downloadCall?.args[index] === "--name") names.push(downloadCall.args[index + 1] as string);
  }
  expect(names.sort()).toEqual(["gates-darwin-arm64", "gates-linux-x64"]);
});

test("a single-artifact gh download extracted flat into --dir is attributed to that artifact and ignores internal subdirs", async () => {
  const forge = passingForge();
  forge.jobs = [forge.jobs[0] as Json];
  forge.artifacts = [{ ...forge.artifacts[0], name: "bootstrap-linux-x64" }];
  forge.downloadSetup = (directory) => {
    writeFileSync(join(directory, "bootstrap.json"), JSON.stringify(ciReceipt()));
    writeFileSync(join(directory, "summary.json"), '{"schema":"other/1"}');
    writeFileSync(join(directory, "lcov.info"), "TN:\nend_of_record\n");
    // Internal subdirectories from real bootstrap artifacts must not be descended into.
    mkdirSync(join(directory, "coverage-incremental-123"), { recursive: true });
    const coveragePath = join(directory, "coverage-incremental-123", "coverage-final.json");
    writeFileSync(coveragePath, "");
    truncateSync(coveragePath, 32 * 1024 * 1024 + 1);
    mkdirSync(join(directory, "coverage-deno-456"), { recursive: true });
    writeFileSync(
      join(directory, "coverage-deno-456", "failing.json"),
      JSON.stringify({ ...ciReceipt(), verdict: "fail" }),
    );
  };
  const result = await mergeReady(forge, (config) => {
    config.forge.requiredChecks = [config.forge.requiredChecks[0] as Json];
  });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("carriedReceipts returns empty immediately without spawning when names is empty", async () => {
  const seen: Seen = { calls: [], downloads: [] };
  const context: ForgeContext = { cwd: "/fake", host: fakeHost(passingForge(), seen), env: {}, repo: REPO };
  expect(await carriedReceipts(context, RUN, [])).toEqual([]);
  expect(seen.calls).toHaveLength(0);
});

// HIGH-3: safe artifact reading (non-object JSON, symlinks, non-regular files, size cap, stray files).

test.each(["null", "[1, 2, 3]", "42", '"hello"'])(
  "an artifact JSON file holding %s does not throw TypeError",
  async (payload) => {
    const extra = passingForge();
    extra.files = { "gates-darwin-arm64": { "extra.json": payload } };
    expect((await mergeReady(extra)).code).toBe(0);

    const only = passingForge();
    only.receipts = { ...only.receipts, "gates-darwin-arm64": payload };
    const result = await mergeReady(only);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("uploaded no CI receipt while it ran");
  },
);

test("a symlinked artifact directory fails closed as a tool error", async () => {
  const outside = mkdtempSync(join(tmpdir(), "superman-outside-"));
  directories.push(outside);
  writeFileSync(join(outside, "bootstrap.json"), JSON.stringify(ciReceipt()));
  const forge = passingForge();
  forge.downloadSetup = (directory) => {
    symlinkSync(outside, join(directory, "gates-darwin-arm64"));
  };
  const result = await mergeReady(forge);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("symlink");
});

test("a symlinked .json file inside an artifact fails closed as a tool error", async () => {
  const outside = mkdtempSync(join(tmpdir(), "superman-outside-"));
  directories.push(outside);
  const target = join(outside, "secret.json");
  writeFileSync(target, JSON.stringify(ciReceipt()));
  const forge = passingForge();
  forge.downloadSetup = (directory) => {
    mkdirSync(join(directory, "gates-darwin-arm64"), { recursive: true });
    symlinkSync(target, join(directory, "gates-darwin-arm64", "bootstrap.json"));
  };
  const result = await mergeReady(forge);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("not a regular file");
});

test("a subdirectory named foo.json inside an artifact fails closed as a tool error", async () => {
  const forge = passingForge();
  forge.downloadSetup = (directory) => {
    mkdirSync(join(directory, "gates-darwin-arm64", "foo.json"), { recursive: true });
  };
  const result = await mergeReady(forge);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("not a regular file");
});

test("an oversized .json artifact file exceeding 32 MiB fails closed while an exact 32 MiB receipt passes", async () => {
  const oversized = passingForge();
  oversized.downloadSetup = (directory) => {
    mkdirSync(join(directory, "gates-darwin-arm64"), { recursive: true });
    const hugePath = join(directory, "gates-darwin-arm64", "huge.json");
    writeFileSync(hugePath, "");
    truncateSync(hugePath, 32 * 1024 * 1024 + 1);
  };
  const failed = await mergeReady(oversized);
  expect(failed.code).toBe(2);
  expect(failed.stderr).toContain("exceeds 33554432 bytes");

  const receiptText = JSON.stringify(ciReceipt("mac"));
  const exactLimit = passingForge();
  const padded = receiptText + " ".repeat(32 * 1024 * 1024 - Buffer.byteLength(receiptText, "utf8"));
  exactLimit.receipts = { "gates-darwin-arm64": padded, "gates-linux-x64": ciReceipt("x64") };
  const ok = await mergeReady(exactLimit);
  expect(ok.stderr).toBe("");
  expect(ok.code).toBe(0);
});

test("a stray non-directory file or top-level .json in a multi-artifact download directory is ignored", async () => {
  const forge = passingForge();
  forge.downloadSetup = (directory) => {
    writeFileSync(join(directory, "notes.txt"), "stray file");
    writeFileSync(join(directory, "stray.json"), "{ truncated");
    const legReceipts: [string, Json][] = [
      ["gates-darwin-arm64", ciReceipt("mac")],
      ["gates-linux-x64", ciReceipt("x64")],
    ];
    for (const [name, body] of legReceipts) {
      mkdirSync(join(directory, name), { recursive: true });
      writeFileSync(join(directory, name, "bootstrap.json"), JSON.stringify(body));
    }
  };
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("a zero-exit ruleset response with HTTP 404 warning text on stderr is still parsed as strict", async () => {
  const forge: Forge = {
    ...passingForge(),
    warned: { [`repos/${REPO}/rules/branches/main`]: "warning: cached HTTP 404 fallback ignored\n" },
  };
  const result = await mergeReady(forge);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("main requires up-to-date checks");
});

// MEDIUM-5: strict CI receipt gate-outcome validation.

test.each<[string, Json, string]>([
  ["duplicate skipped alongside pass", { gate: "G1", status: "skipped" }, "reports skipped for G1"],
  ["duplicate unimplemented alongside pass", { gate: "G1", status: "unimplemented" }, "reports unimplemented for G1"],
  ["duplicate reasonless n/a alongside pass", { gate: "G1", status: "n/a" }, "reports n/a for G1 without a reason"],
])("a passing gate outcome cannot hide a %s", async (_, duplicate, expected) => {
  const forge = passingForge();
  forge.receipts = bothReceipts({
    ...ciReceipt(),
    scope: ["G1"],
    results: [{ gate: "G1", status: "pass" }, duplicate],
  });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(expected);
});

test.each<[string, Json, string]>([
  ["skipped", { gate: "G5", status: "skipped" }, "reports skipped for G5"],
  ["unimplemented", { gate: "G5", status: "unimplemented" }, "reports unimplemented for G5"],
  ["deferred", { gate: "G5", status: "deferred", reason: "slow" }, "reports deferred for G5"],
  ["unarmed", { gate: "G5", status: "unarmed", reason: "not armed" }, "reports unarmed for G5"],
  ["reasonless n/a", { gate: "G5", status: "n/a" }, "reports n/a for G5 without a reason"],
])("an out-of-scope gate with %s fails admission", async (_, entry, expected) => {
  const forge = passingForge();
  forge.receipts = bothReceipts({
    ...ciReceipt(),
    scope: ["G1"],
    results: [{ gate: "G1", status: "pass" }, entry],
  });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(expected);
});

test("an out-of-scope gate with reasoned n/a passes admission", async () => {
  const forge = passingForge();
  forge.receipts = bothReceipts({
    ...ciReceipt(),
    results: [...fullResults(true), { gate: "G12", status: "n/a", reason: "no matching files" }],
  });
  expect((await mergeReady(forge)).code).toBe(0);
});

test.each<[string, unknown[]]>([
  ["null entry", ["G1", null]],
  ["empty string entry", ["G1", ""]],
])("a CI receipt with a non-string or empty scope (%s) fails admission", async (_, scope) => {
  const forge = passingForge();
  forge.receipts = bothReceipts({ ...ciReceipt(), scope });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("invalid gate in scope");
});

test.each<[string, Json, string]>([
  [
    "verdict pass with a deferred gate outcome",
    {
      verdict: "pass",
      scope: ["G1", "G6"],
      results: [
        { gate: "G1", status: "pass" },
        { gate: "G6", status: "deferred", reason: "slow lane" },
      ],
    },
    "reports verdict pass",
  ],
  [
    "verdict partial-feedback with a deferred gate outcome",
    {
      verdict: "partial-feedback",
      feedback: "scoped",
      scope: ["G6"],
      results: [{ gate: "G6", status: "deferred", reason: "slow lane" }],
    },
    "reports verdict partial-feedback",
  ],
  [
    "verdict deferred with a reasonless deferred gate outcome",
    {
      verdict: "deferred",
      scope: ["G1", "G6"],
      results: [
        { gate: "G1", status: "pass" },
        { gate: "G6", status: "deferred" },
      ],
    },
    "reports deferred for G6 without a reason",
  ],
])("a CI receipt with %s fails admission", async (_, patch, expected) => {
  const forge = passingForge();
  forge.receipts = bothReceipts({ ...ciReceipt(), ...patch });
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(expected);
});

// LOW-9: defensive null-safety, PR state check, review tie-break, rate-limit 403, machine-user mode.

test("a closed PR fails condition 6 with its state rather than mergeable-not-computed", async () => {
  const forge = passingForge();
  forge.pull = { ...forge.pull, state: "closed", mergeable: null, mergeable_state: "unknown" };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(`merge-ready: condition 6: PR #${PR} is closed, not open\n`);
});

test("null PR author, null check-run app, and rules without parameters do not crash", async () => {
  const nullAuthor = passingForge();
  nullAuthor.pull = { ...nullAuthor.pull, user: null };
  const authorResult = await mergeReady(nullAuthor);
  expect(authorResult.code).toBe(1);
  expect(authorResult.stderr).toContain("an unknown account");
  expect(authorResult.receipt).toBeTruthy();

  const nullApp = passingForge();
  const id = String(nullApp.jobs[0]?.id);
  nullApp.checkRuns[id] = { ...nullApp.checkRuns[id], app: null };
  const appResult = await mergeReady(nullApp);
  expect(appResult.code).toBe(1);
  expect(appResult.stderr).toContain("an unknown app");

  const bareRule = passingForge();
  bareRule.rules = [{ type: "required_status_checks" }];
  const ruleResult = await mergeReady(bareRule);
  expect(ruleResult.code).toBe(0);
  expect(ruleResult.stdout).toContain("main does not require up-to-date checks");
});

test("reviews with equal submitted_at tie-break by monotonic review.id", async () => {
  const sameTime = "2026-12-04T11:00:00Z";
  const newerChangesRequested = passingForge();
  newerChangesRequested.reviews = [
    { id: 20, user: { login: APPROVER }, state: "CHANGES_REQUESTED", commit_id: H, submitted_at: sameTime },
    { id: 10, user: { login: APPROVER }, state: "APPROVED", commit_id: H, submitted_at: sameTime },
  ];
  expect((await mergeReady(newerChangesRequested)).code).toBe(1);

  const newerApproved = passingForge();
  newerApproved.reviews = [
    { id: 20, user: { login: APPROVER }, state: "APPROVED", commit_id: H, submitted_at: sameTime },
    { id: 10, user: { login: APPROVER }, state: "CHANGES_REQUESTED", commit_id: H, submitted_at: sameTime },
  ];
  expect((await mergeReady(newerApproved)).code).toBe(0);
});

test("a rate-limit HTTP 403 on branch rulesets fails closed as a tool error", async () => {
  const forge: Forge = { ...passingForge(), rateLimited: [`repos/${REPO}/rules/branches/main`] };
  expect(await mergeReady(forge)).toEqual({
    code: 2,
    stdout: "",
    stderr: "merge-ready: cannot read the main branch's rules\n",
  });
});

test("in machine-user mode a PR from the bot fork passes and a PR from upstream fails condition 1", async () => {
  const machineUser = (config: Config) => {
    config.identity.agent = { mode: "machine-user", login: "r3dlex-bot" };
  };
  const fromFork = passingForge();
  fromFork.pull = {
    ...fromFork.pull,
    user: { login: "r3dlex-bot", type: "User" },
    head: { ref: BRANCH, sha: H, repo: { full_name: "r3dlex-bot/superman" } },
  };
  const ok = await mergeReady(fromFork, machineUser);
  expect(ok.stderr).toBe("");
  expect(ok.code).toBe(0);

  const fromUpstream = passingForge();
  fromUpstream.pull = {
    ...fromUpstream.pull,
    user: { login: "r3dlex-bot", type: "User" },
    head: { ref: BRANCH, sha: H, repo: { full_name: REPO } },
  };
  const refused = await mergeReady(fromUpstream, machineUser);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toBe(`merge-ready: condition 1: the head repository is ${REPO}, not r3dlex-bot/superman\n`);
});

test("merge-ready queries git/commits rather than diff-bearing commits/ so >1 MiB tested merge diffs succeed", async () => {
  const seen: Seen = { calls: [], downloads: [] };
  const forge = passingForge();
  forge.restCommits = {
    [M]: { sha: M, parents: [{ sha: B }, { sha: H }], files: [{ patch: "x".repeat(1_100_000) }] },
  };
  const result = await mergeReady(forge, undefined, { seen });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  const apiTargets = seen.calls
    .filter((call) => call.program === "gh" && call.args[0] === "api")
    .map((call) => call.args.at(-1));
  expect(apiTargets).toContain(`repos/${REPO}/git/commits/${M}`);
  expect(apiTargets).not.toContain(`repos/${REPO}/commits/${M}`);
});

test("merge-ready fails closed as a tool error when git/commits cannot be read", async () => {
  const forge: Forge = { ...passingForge(), failing: [`repos/${REPO}/git/commits/${M}`] };
  expect(await mergeReady(forge)).toEqual({
    code: 2,
    stdout: "",
    stderr: "merge-ready: cannot read the tested merge\n",
  });
});

test.each<[string, unknown]>([
  ["null body", null],
  ["array body", []],
  ["missing parents", { sha: M }],
  ["empty string parents", { sha: M, parents: "" }],
  ["non-array string parents", { sha: M, parents: "not-array" }],
  ["null parent entry", { sha: M, parents: [null] }],
  ["missing parent sha", { sha: M, parents: [{}] }],
  ["invalid parent sha string", { sha: M, parents: [{ sha: "not-a-sha" }, { sha: H }] }],
  ["non-string array parent sha", { sha: M, parents: [{ sha: [B] }, { sha: H }] }],
])("merge-ready fails closed as a tool error when git/commits returns %s", async (_, payload) => {
  const forge = passingForge();
  forge.commits[M] = payload;
  expect(await mergeReady(forge)).toEqual({
    code: 2,
    stdout: "",
    stderr: "merge-ready: cannot parse the tested merge\n",
  });
});

test("artifact pairing prefers any matching executionIdentity.job in multi-receipt artifacts and falls back for unlabeled uploads", async () => {
  const forge = passingForge();
  const wrongJobReceipt = ciReceipt("x64");
  (wrongJobReceipt.executionIdentity as Json).job = "other-job";
  const ubuntuReceipt = ciReceipt("x64");
  const unlabeledMac = ciReceipt("mac");
  delete unlabeledMac.executionIdentity;

  forge.artifacts = [
    { id: 1, name: "a-multi", created_at: "2026-12-04T10:02:00Z", expired: false },
    { id: 2, name: "b-unlabeled", created_at: "2026-12-04T10:02:30Z", expired: false },
  ];
  forge.receipts = {
    "a-multi": ubuntuReceipt,
    "b-unlabeled": unlabeledMac,
  };
  forge.files = {
    "a-multi": { "z-wrong.json": JSON.stringify(wrongJobReceipt) },
  };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  // Pass 1 pairs ubuntu -> a-multi (preserving both receipt.json and z-wrong.json); Pass 2 falls back mac -> b-unlabeled.
  expect(result.stderr).not.toContain("uploaded no CI receipt");
  expect(result.stderr).toContain("job gates (macos-15) receipt is missing executionIdentity");
  expect(result.stderr).not.toContain("job gates (ubuntu-24.04) receipt is missing executionIdentity");
  expect(result.stderr).toContain("job gates (ubuntu-24.04) workflow/job/runId/attempt binding disagrees");
});

test("artifact pairing uses Kuhn augmenting paths when an earlier unlabeled job must yield its upload to a constrained job", async () => {
  const forge = passingForge();
  // mac runs 10:01–10:25 (overlaps BOTH shared-early and mac-only-late);
  // ubuntu runs 10:01–10:05 (overlaps ONLY shared-early).
  // Both uploads lack executionIdentity.job so Pass 2 runs Kuhn's algorithm:
  // job 0 (mac) greedily claims shared-early first, then job 1 (ubuntu) augments to move mac to b-mac-late.
  forge.jobs[0].started_at = "2026-12-04T10:01:00Z";
  forge.jobs[0].completed_at = "2026-12-04T10:25:00Z";
  forge.jobs[1].started_at = "2026-12-04T10:01:00Z";
  forge.jobs[1].completed_at = "2026-12-04T10:05:00Z";
  const unlabeledShared = ciReceipt("x64");
  delete unlabeledShared.executionIdentity;
  const unknownLate = ciReceipt("mac");
  unknownLate.executionIdentity = { profileId: "bogus-late-profile" };
  forge.artifacts = [
    { id: 1, name: "a-shared-early", created_at: "2026-12-04T10:02:00Z", expired: false },
    { id: 2, name: "b-mac-late", created_at: "2026-12-04T10:20:00Z", expired: false },
  ];
  forge.receipts = { "a-shared-early": unlabeledShared, "b-mac-late": unknownLate };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).not.toContain("uploaded no CI receipt");
  expect(result.stderr).toContain("job gates (ubuntu-24.04) receipt is missing executionIdentity");
  expect(result.stderr).toContain("job gates (macos-15) uses unknown or unapproved profile bogus-late-profile");
});

function addSlowCheck(config: Config): void {
  config.forge.requiredChecks.push({ workflow: WORKFLOW, job: "g6-slow", app: "github-actions" });
}

function shardPartition(forge: Forge) {
  const blobs = Object.entries(forge.headFiles)
    .filter(([path]) => /^src\/.*\.ts$/u.test(path) && !/\.test\.ts$/u.test(path))
    .map(([path, text]) => ({ path, size: Buffer.byteLength(text, "utf8") }));
  const result = partitionMutationBlobs({
    blobs,
    temporalFiles: [],
    evaluatedSha: M,
    shardCount: 1,
    legOrder: ["linux-x64"],
    shardWeights: [1],
  });
  if (!result.ok) throw new Error(result.reason);
  return result.partition;
}

function shardCounts(): Json {
  return {
    Killed: 4,
    Survived: 1,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 0,
    totalMutants: 5,
  };
}

function validShardMergeMetadata(forge: Forge): Json {
  const partition = shardPartition(forge);
  const base = ciReceipt("x64");
  const executionIdentity = {
    ...(base.executionIdentity as Json),
    profileId: "linux-x64-slow",
    profileHash: PROFILE_HASH_SLOW,
    job: "g6-slow-shard (0)",
  };
  const counts = shardCounts();
  const shard = {
    shardIndex: 0,
    job: "g6-slow-shard (0)",
    leg: partition.shards[0]?.leg ?? "linux-x64",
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
    ownedFiles: partition.shards[0]?.files ?? [],
    counts,
    totalMutants: 5,
    excluded: 0,
    criticalCaseIds: [...SHARD_CRITICAL_IDS],
  };
  return {
    algorithm: "lpt-blob-bytes/1",
    shardCount: 1,
    partitionDigest: partition.partitionDigest,
    shardWeights: [1],
    legOrder: ["linux-x64"],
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
    mode: "proposed",
    counts,
    totalMutants: 5,
    excluded: 0,
    mutationScore: 80,
    shards: [shard],
  };
}

function slowReceiptWith(qualityPatch: Json = {}): Json {
  const receipt = ciReceipt("x64");
  receipt.verdict = "partial-feedback";
  receipt.feedback = "scoped";
  receipt.satisfiesFullBar = false;
  receipt.scope = ["G6"];
  receipt.results = [{ gate: "G6", status: "pass" }];
  const executionIdentity = {
    ...(receipt.executionIdentity as Json),
    profileId: "linux-x64-slow",
    profileHash: PROFILE_HASH_SLOW,
    job: "g6-slow",
  };
  receipt.executionIdentity = executionIdentity;
  receipt.quality = {
    lane: "slow",
    mode: "proposed",
    ratchetOk: true,
    criticalSurvivors: 0,
    score: 80,
    totalMutants: 5,
    counts: {
      Killed: 4,
      Survived: 1,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
    },
    ...qualityPatch,
  };
  return receipt;
}

function slowForge(
  options: { artifactName?: string; receipt?: Json; addShardJob?: boolean; shardApp?: string } = {},
): Forge {
  const forge = passingForge();
  const slowJob = {
    id: 9002,
    name: "g6-slow",
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    head_sha: H,
    started_at: "2026-12-04T10:01:00Z",
    completed_at: "2026-12-04T10:25:00Z",
    labels: ["self-hosted", "Linux", "X64", "r3dlex-org"],
    runner_id: 102,
    runner_name: "r3dlex-x64-1",
    runner_group_id: 10,
    runner_group_name: "r3dlex-pr",
  };
  forge.jobs = [...forge.jobs, slowJob];
  forge.checkRuns["9002"] = {
    id: 9002,
    name: "g6-slow",
    head_sha: H,
    conclusion: "success",
    app: { slug: "github-actions" },
  };
  if (options.addShardJob) {
    forge.jobs = [
      ...forge.jobs,
      {
        ...slowJob,
        id: 9003,
        name: "g6-slow-shard (0)",
      },
    ];
    forge.checkRuns["9003"] = {
      id: 9003,
      name: "g6-slow-shard (0)",
      head_sha: H,
      conclusion: "success",
      app: { slug: options.shardApp ?? "github-actions" },
    };
  }
  const artifactName = options.artifactName ?? "g6-slow";
  forge.artifacts = [
    ...forge.artifacts,
    {
      id: 7,
      name: artifactName,
      expired: false,
      created_at: "2026-12-04T10:22:00Z",
      workflow_run: { id: RUN, head_sha: H, head_branch: BRANCH },
    },
  ];
  forge.receipts = { ...forge.receipts, [artifactName]: options.receipt ?? slowReceiptWith() };
  return forge;
}

function treeRequests(seen: Seen): string[] {
  return seen.calls
    .filter((call) => call.program === "gh" && call.args[0] === "api")
    .flatMap((call) => call.args)
    .flatMap((arg) => {
      const match = /repos\/r3dlex\/superman\/git\/trees\/([0-9a-f]{40}|[0-9a-f]{64})/u.exec(arg);
      return match ? [match[1] as string] : [];
    });
}

function extraTreeRequests(seen: Seen): string[] {
  return treeRequests(seen).filter((sha) => sha !== B && sha !== H);
}

function checkRunRequests(seen: Seen): string[] {
  return seen.calls
    .filter((call) => call.program === "gh" && call.args[0] === "api")
    .flatMap((call) => call.args)
    .flatMap((arg) => {
      const match = /repos\/r3dlex\/superman\/check-runs\/(\d+)/u.exec(arg);
      return match ? [match[1] as string] : [];
    });
}

function validShardedForge(): Forge {
  const metadata = validShardMergeMetadata(passingForge());
  return slowForge({ addShardJob: true, receipt: slowReceiptWith({ shardMerge: metadata }) });
}

function bindReceipt(receipt: Json, workflow: string, runId: number, patch: Json = {}): Json {
  return {
    ...receipt,
    executionIdentity: {
      ...(receipt.executionIdentity as Json),
      workflow,
      runId,
      ...patch,
    },
  };
}

function forgeJob(id: number, name: string, extra: Json = {}): Json {
  return {
    id,
    name,
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    head_sha: H,
    started_at: "2026-12-04T10:01:00Z",
    completed_at: "2026-12-04T10:25:00Z",
    labels: ["self-hosted", "Linux", "X64", "r3dlex-org"],
    runner_id: 102,
    runner_name: "r3dlex-x64-1",
    runner_group_id: 10,
    runner_group_name: "r3dlex-pr",
    ...extra,
  };
}

function forgeCheckRun(id: number, name: string, app: unknown = { slug: "github-actions" }): Json {
  return { id, name, head_sha: H, conclusion: "success", app };
}

function forgeArtifact(id: number, name: string, runId: number, createdAt = "2026-12-04T10:22:00Z"): Json {
  return {
    id,
    name,
    expired: false,
    created_at: createdAt,
    workflow_run: { id: runId, head_sha: H, head_branch: BRANCH },
  };
}

const SLOW_WORKFLOW = ".github/workflows/slow.yml";
const RUN2 = 4343;

function addSlowWorkflowRun(forge: Forge): void {
  forge.runs = [...forge.runs, { ...(forge.runs[0] as Json), id: RUN2, path: SLOW_WORKFLOW, run_number: 8 }];
}

function addSlowWorkflowCheck(config: Config): void {
  config.forge.requiredChecks.push({ workflow: SLOW_WORKFLOW, job: "g6-slow", app: "github-actions" });
}

function twoWorkflowChecks(config: Config): void {
  config.forge.requiredChecks = [
    { workflow: WORKFLOW, job: "gates (macos-15)", app: "github-actions" },
    { workflow: SLOW_WORKFLOW, job: "gates (ubuntu-24.04)", app: "github-actions" },
  ];
}

test("drops intermediate g6-slow-shard artifacts before pairing and downloading", async () => {
  const forge = passingForge();
  forge.artifacts = [
    ...forge.artifacts,
    { id: 90, name: "g6-slow-shard-0", expired: false, created_at: "2026-12-04T10:22:00Z" },
    { id: 91, name: "g6-slow-shard-attempt-1-0", expired: false, created_at: "2026-12-04T10:22:00Z" },
    { id: 92, name: "g6-slow-shard", expired: false, created_at: "2026-12-04T10:22:00Z" },
  ];
  const failedShard = ciReceipt("x64");
  failedShard.verdict = "fail";
  failedShard.results = [{ gate: "G6", status: "fail", reason: "deadline" }];
  forge.receipts = {
    ...forge.receipts,
    "g6-slow-shard-0": failedShard,
    "g6-slow-shard-attempt-1-0": failedShard,
    "g6-slow-shard": failedShard,
  };
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(forge, undefined, { seen });
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  const requested = seen.calls
    .filter((call) => call.program === "gh" && call.args[0] === "run" && call.args[1] === "download")
    .flatMap((call) => call.args);
  expect(requested).not.toContain("g6-slow-shard-0");
  expect(requested).not.toContain("g6-slow-shard-attempt-1-0");
  expect(requested).not.toContain("g6-slow-shard");
});

test("a failed attempt-1 shard artifact does not poison a carried-over bootstrap job on attempt 2", async () => {
  const forge = passingForge();
  forge.runs = [{ ...forge.runs[0], run_attempt: 2 }];
  forge.jobs = forge.jobs.map((job, index) =>
    index === 1
      ? {
          ...job,
          run_attempt: 2,
          started_at: "2026-12-04T11:00:00Z",
          completed_at: "2026-12-04T11:20:00Z",
        }
      : job,
  );
  forge.artifacts = [
    { ...forge.artifacts[0], created_at: "2026-12-04T10:20:00Z" },
    { ...forge.artifacts[1], created_at: "2026-12-04T11:15:00Z" },
    { id: 91, name: "g6-slow-shard-attempt-1-0", expired: false, created_at: "2026-12-04T10:22:00Z" },
  ];
  const failedShard = ciReceipt("x64");
  failedShard.verdict = "fail";
  failedShard.results = [{ gate: "G6", status: "fail", reason: "deadline" }];
  const x64Attempt2 = ciReceipt("x64");
  x64Attempt2.executionIdentity = { ...(x64Attempt2.executionIdentity as Json), attempt: 2 };
  forge.receipts = {
    "gates-darwin-arm64": ciReceipt("mac"),
    "gates-linux-x64": x64Attempt2,
    "g6-slow-shard-attempt-1-0": failedShard,
  };
  const result = await mergeReady(forge);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
});

test("a required job hiding its receipt under a g6-slow-shard artifact fails as unmatched", async () => {
  const forge = slowForge({ artifactName: "g6-slow-shard-attempt-1-0" });
  const result = await mergeReady(forge, addSlowCheck);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("required job g6-slow uploaded no CI receipt while it ran");
});

test("any paired required-job receipt carrying quality.shard fails closed unconditionally", async () => {
  const bootstrapShard = passingForge();
  bootstrapShard.receipts = bothReceipts({
    ...ciReceipt(),
    quality: { shard: { shardIndex: 0, shardCount: 1 } },
  });
  const bootstrapResult = await mergeReady(bootstrapShard);
  expect(bootstrapResult.code).toBe(1);
  expect(bootstrapResult.stderr).toContain("quality.shard");

  const slowShard = slowForge({
    receipt: slowReceiptWith({ shard: { shardIndex: 0, shardCount: 1 } }),
  });
  const slowResult = await mergeReady(slowShard, addSlowCheck);
  expect(slowResult.code).toBe(1);
  expect(slowResult.stderr).toContain("quality.shard");
});

test("valid sharded g6-slow passes and loads the evaluatedSha tree rather than the head tree", async () => {
  const metadata = validShardMergeMetadata(passingForge());
  const forge = slowForge({ addShardJob: true, receipt: slowReceiptWith({ shardMerge: metadata }) });
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(forge, addSlowCheck, { seen });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  const treeCalls = seen.calls
    .filter((call) => call.program === "gh" && call.args[0] === "api")
    .flatMap((call) => call.args.filter((arg) => arg.includes("/git/trees/")));
  expect(treeCalls.some((arg) => arg.includes(`/git/trees/${M}`))).toBe(true);
});

test("a non-g6-slow paired receipt carrying quality.shardMerge is refused", async () => {
  const forge = passingForge();
  const metadata = validShardMergeMetadata(forge);
  const mac = ciReceipt("mac");
  mac.quality = { shardMerge: metadata };
  forge.receipts = { "gates-darwin-arm64": mac, "gates-linux-x64": ciReceipt("x64") };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("receipt must not carry quality.shardMerge");
});

test("duplicate g6-slow receipt claims are refused", async () => {
  const metadata = validShardMergeMetadata(passingForge());
  const forge = slowForge({ addShardJob: true, receipt: slowReceiptWith({ shardMerge: metadata }) });
  const slowJob = forge.jobs.find((job) => job.name === "g6-slow") as Json;
  forge.jobs = [...forge.jobs, { ...slowJob, id: 9012 }];
  forge.checkRuns["9012"] = {
    id: 9012,
    name: "g6-slow",
    head_sha: H,
    conclusion: "success",
    app: { slug: "github-actions" },
  };
  forge.artifacts = [
    ...forge.artifacts,
    {
      id: 8,
      name: "g6-slow-duplicate",
      expired: false,
      created_at: "2026-12-04T10:23:00Z",
      workflow_run: { id: RUN, head_sha: H, head_branch: BRANCH },
    },
  ];
  forge.receipts = {
    ...forge.receipts,
    "g6-slow-duplicate": slowReceiptWith({ shardMerge: metadata }),
  };
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(forge, addSlowCheck, { seen });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("duplicate g6-slow receipt claims are refused");
  expect(extraTreeRequests(seen)).toEqual([]);
});

test("shard job check-run lookup failure or 404 fails closed", async () => {
  const metadata = validShardMergeMetadata(passingForge());
  const cases: [string, (forge: Forge) => void][] = [
    ["failure", (forge) => (forge.failing = ["repos/r3dlex/superman/check-runs/9003"])],
    [
      "404",
      (forge) => {
        forge.hidden = ["repos/r3dlex/superman/check-runs/9003"];
      },
    ],
    ["missing", (forge) => delete forge.checkRuns["9003"]],
  ];
  for (const [label, mutate] of cases) {
    const forge = slowForge({ addShardJob: true, receipt: slowReceiptWith({ shardMerge: metadata }) });
    mutate(forge);
    const result = await mergeReady(forge, addSlowCheck);
    expect(result.code, label).toBe(1);
    expect(result.stderr, label).toContain("check run producer could not be verified");
  }
});

test("the required g6-slow check must pair with its merged g6-slow receipt artifact", async () => {
  const receipt = slowReceiptWith();
  receipt.executionIdentity = {
    ...(receipt.executionIdentity as Json),
    job: "g6-slow-shard (0)",
  };
  const forge = slowForge({ receipt });
  const result = await mergeReady(forge, addSlowCheck);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("must pair with its merged g6-slow receipt artifact");
});

test.each<[string, unknown]>([
  ["null", null],
  ["false", false],
  ["string", "shardMerge"],
  ["number", 42],
  ["array", []],
])("g6-slow carrying a %s quality.shardMerge fails closed", async (_, value) => {
  const forge = slowForge({ receipt: slowReceiptWith({ shardMerge: value }) });
  const result = await mergeReady(forge, addSlowCheck);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("quality.shardMerge");
});

test("g6-slow carrying quality.shardMerge with G6 n/a, non-strict ratchetOk, or non-zero or missing criticalSurvivors fails closed", async () => {
  const metadata = validShardMergeMetadata(passingForge());
  const g6Na = slowReceiptWith({ shardMerge: metadata });
  g6Na.results = [{ gate: "G6", status: "n/a", reason: "within fast-lane budget" }];
  const g6Result = await mergeReady(slowForge({ receipt: g6Na }), addSlowCheck);
  expect(g6Result.code).toBe(1);
  expect(g6Result.stderr).toContain("quality.shardMerge requires G6 pass");

  const missingRatchet = slowReceiptWith({ shardMerge: metadata });
  delete (missingRatchet.quality as Json).ratchetOk;
  const missingRatchetResult = await mergeReady(slowForge({ receipt: missingRatchet }), addSlowCheck);
  expect(missingRatchetResult.code).toBe(1);
  expect(missingRatchetResult.stderr).toContain("ratchetOk");

  const falseRatchet = slowReceiptWith({ shardMerge: metadata });
  (falseRatchet.quality as Json).ratchetOk = false;
  const falseRatchetResult = await mergeReady(slowForge({ receipt: falseRatchet }), addSlowCheck);
  expect(falseRatchetResult.code).toBe(1);
  expect(falseRatchetResult.stderr).toContain("ratchetOk");

  const missingCritical = slowReceiptWith({ shardMerge: metadata });
  delete (missingCritical.quality as Json).criticalSurvivors;
  const missingCriticalResult = await mergeReady(slowForge({ receipt: missingCritical }), addSlowCheck);
  expect(missingCriticalResult.code).toBe(1);
  expect(missingCriticalResult.stderr).toContain("criticalSurvivors");

  const nonzeroCritical = slowReceiptWith({ shardMerge: metadata });
  (nonzeroCritical.quality as Json).criticalSurvivors = 2;
  const nonzeroCriticalResult = await mergeReady(slowForge({ receipt: nonzeroCritical }), addSlowCheck);
  expect(nonzeroCriticalResult.code).toBe(1);
  expect(nonzeroCriticalResult.stderr).toContain("criticalSurvivors");
});

test("quality.shardMerge rejects metadata schema violations", async () => {
  const baseMetadata = validShardMergeMetadata(passingForge());
  const mutations: [string, (metadata: Json) => void][] = [
    ["missing outer field", (m) => delete m.evaluatedSha],
    ["extra outer field", (m) => (m.extra = true)],
    ["wrong algorithm", (m) => (m.algorithm = "other")],
    ["wrong shardCount type", (m) => (m.shardCount = "1")],
    ["zero shardCount", (m) => (m.shardCount = 0)],
    ["invalid partitionDigest", (m) => (m.partitionDigest = "not-hex")],
    ["invalid shardWeights", (m) => (m.shardWeights = [0])],
    ["wrong shardWeights length", (m) => (m.shardWeights = [1, 1])],
    ["non-canonical legOrder", (m) => (m.legOrder = ["macos-arm64"])],
    ["empty legOrder", (m) => (m.legOrder = [])],
    ["invalid qualityInputsHash", (m) => (m.qualityInputsHash = "bad")],
    ["invalid headSha", (m) => (m.headSha = "bad")],
    ["invalid prKind", (m) => (m.prKind = "feature")],
    ["non-positive runId", (m) => (m.runId = 0)],
    ["wrong attempt type", (m) => (m.attempt = "1")],
    ["empty repository", (m) => (m.repository = "")],
    ["empty workflow", (m) => (m.workflow = "")],
    ["invalid mode", (m) => (m.mode = "other")],
    ["missing count field", (m) => delete (m.counts as Json).Pending],
    ["negative count", (m) => ((m.counts as Json).Killed = -1)],
    ["negative totalMutants", (m) => (m.totalMutants = -1)],
    ["wrong excluded type", (m) => (m.excluded = "0")],
    ["wrong mutationScore type", (m) => (m.mutationScore = "80")],
    ["shards not array", (m) => (m.shards = {})],
    ["shard missing field", (m) => delete ((m.shards as Json[])[0] as Json).runtimeIdentity],
    ["shard extra field", (m) => (((m.shards as Json[])[0] as Json).extra = true)],
    ["shard wrong job", (m) => (((m.shards as Json[])[0] as Json).job = "g6-slow-shard (1)")],
    ["shard wrong shardIndex", (m) => (((m.shards as Json[])[0] as Json).shardIndex = 1)],
    ["shard wrong leg", (m) => (((m.shards as Json[])[0] as Json).leg = "macos-arm64")],
    [
      "shard wrong inputIntegrity",
      (m) => (((m.shards as Json[])[0] as Json).inputIntegrity = { status: "fail", scope: "whole-tree" }),
    ],
    ["shard missing inputIntegrity", (m) => delete ((m.shards as Json[])[0] as Json).inputIntegrity],
    ["shard wrong tools", (m) => (((m.shards as Json[])[0] as Json).tools = "bad")],
    ["shard wrong ownedFiles", (m) => (((m.shards as Json[])[0] as Json).ownedFiles = "src/app.ts")],
    [
      "shard duplicate ownedFiles",
      (m) => (((m.shards as Json[])[0] as Json).ownedFiles = ["src/app.ts", "src/app.ts"]),
    ],
    ["shard wrong counts", (m) => (((m.shards as Json[])[0] as Json).counts = "bad")],
    ["shard wrong criticalCaseIds", (m) => (((m.shards as Json[])[0] as Json).criticalCaseIds = "critical-0")],
    [
      "shard duplicate criticalCaseIds",
      (m) => (((m.shards as Json[])[0] as Json).criticalCaseIds = [...SHARD_CRITICAL_IDS.slice(0, 7), "critical-0"]),
    ],
    ["shard wrong changedLineChecked", (m) => (((m.shards as Json[])[0] as Json).changedLineChecked = false)],
    [
      "shard wrong changedLineBlockingSurvivors",
      (m) => (((m.shards as Json[])[0] as Json).changedLineBlockingSurvivors = 1),
    ],
  ];
  for (const [label, mutate] of mutations) {
    const metadata = structuredClone(baseMetadata);
    mutate(metadata);
    const result = await mergeReady(slowForge({ receipt: slowReceiptWith({ shardMerge: metadata }) }), addSlowCheck);
    expect(result.code, label).toBe(1);
    expect(result.stderr, label).toContain("quality.shardMerge");
  }
});

test("claimsSlowJob recognizes g6-slow by check, job name, or receipt execution identity", async () => {
  const types = (await import("../src/mergeReady/types.ts")) as unknown as Record<string, unknown>;
  expect(typeof types.claimsSlowJob).toBe("function");
  const claimsSlowJob = types.claimsSlowJob as (item: unknown) => boolean;
  const claim = (checkJob: string, jobName: string, identityJob?: string) => ({
    check: { job: checkJob },
    job: { name: jobName },
    receipt: identityJob === undefined ? {} : { executionIdentity: { job: identityJob } },
  });
  expect(claimsSlowJob(claim("g6-slow", "gates (ubuntu-24.04)", "gates (ubuntu-24.04)"))).toBe(true);
  expect(claimsSlowJob(claim("gates (ubuntu-24.04)", "g6-slow", "gates (ubuntu-24.04)"))).toBe(true);
  expect(claimsSlowJob(claim("gates (ubuntu-24.04)", "gates (macos-15)", "g6-slow"))).toBe(true);
  expect(claimsSlowJob(claim("g6-slow", "g6-slow", "g6-slow"))).toBe(true);
  expect(claimsSlowJob(claim("gates (ubuntu-24.04)", "gates (macos-15)"))).toBe(false);
  expect(claimsSlowJob(claim("gates (ubuntu-24.04)", "gates (macos-15)", "gates-linux-x64"))).toBe(false);
});

test("a slow job pairs with a multi-receipt artifact when one receipt claims g6-slow", async () => {
  const forge = slowForge({ artifactName: "g6-slow-multi" });
  forge.files = { "g6-slow-multi": { "z-other.json": JSON.stringify(ciReceipt("x64")) } };
  const result = await mergeReady(forge, addSlowCheck);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("duplicate g6-slow receipt claims are refused");
  expect(result.stderr).not.toContain("must pair with its merged g6-slow receipt artifact");
});

test("a slow job upload whose receipt lacks executionIdentity is refused without crashing", async () => {
  const receipt = slowReceiptWith();
  delete receipt.executionIdentity;
  const forge = slowForge({ receipt });
  const result = await mergeReady(forge, addSlowCheck);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("required job g6-slow must pair with its merged g6-slow receipt artifact");
});

test("an unmatched non-slow required job with a during-run non-slow upload reports only its missing receipt", async () => {
  const forge = passingForge();
  forge.artifacts = [forge.artifacts[0] as Json];
  forge.receipts = { "gates-darwin-arm64": ciReceipt("mac") };
  const result = await mergeReady(forge);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("required job gates (ubuntu-24.04) uploaded no CI receipt while it ran");
  expect(result.stderr).not.toContain("must pair with its merged g6-slow receipt artifact");
});

test("an unmatched g6-slow job with only out-of-window uploads is not mispaired", async () => {
  const forge = slowForge();
  forge.artifacts = forge.artifacts.map((artifact) => ({ ...artifact, created_at: "2026-12-04T09:00:00Z" }));
  const result = await mergeReady(forge, addSlowCheck);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("required job g6-slow uploaded no CI receipt while it ran");
  expect(result.stderr).not.toContain("must pair with its merged g6-slow receipt artifact");
});

test("an unmatched g6-slow job is mispaired when some but not every upload is a during-run non-slow receipt", async () => {
  const forge = slowForge();
  const receipt = slowReceiptWith();
  receipt.executionIdentity = { ...(receipt.executionIdentity as Json), job: "gates (macos-15)" };
  forge.receipts = { ...forge.receipts, "g6-slow": receipt, old: ciReceipt("x64") };
  forge.artifacts = [...forge.artifacts, forgeArtifact(8, "old", RUN, "2026-12-04T09:00:00Z")];
  const result = await mergeReady(forge, addSlowCheck);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("required job g6-slow must pair with its merged g6-slow receipt artifact");
});

test("an unmatched g6-slow job with only a slow receipt upload during its run is not mispaired", async () => {
  const forge = slowForge();
  const slowJob = forge.jobs.find((entry) => entry.name === "g6-slow") as Json;
  slowJob.started_at = "2026-12-04T10:21:30Z";
  forge.artifacts = forge.artifacts.filter((artifact) => artifact.name !== "gates-linux-x64");
  forge.files = { "g6-slow": { "x64.json": JSON.stringify(ciReceipt("x64")) } };
  const result = await mergeReady(forge, addSlowCheck);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("required job g6-slow uploaded no CI receipt while it ran");
  expect(result.stderr).not.toContain("must pair with its merged g6-slow receipt artifact");
});

test("a configured g6-slow check missing from the run jobs fails without crashing", async () => {
  const forge = passingForge();
  const result = await mergeReady(forge, addSlowCheck);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("has no required job g6-slow");
});

test.each<[string, (forge: Forge) => void]>([
  [
    "skipped",
    (forge) => {
      const job = forge.jobs.find((entry) => entry.id === 9003) as Json;
      job.conclusion = "skipped";
    },
  ],
  [
    "wrong-attempt",
    (forge) => {
      const job = forge.jobs.find((entry) => entry.id === 9003) as Json;
      job.run_attempt = 2;
    },
  ],
])("a %s g6-slow-shard job does not trigger a check-run lookup", async (_, mutate) => {
  const forge = validShardedForge();
  mutate(forge);
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(forge, addSlowCheck, { seen });
  expect(result.code).toBe(1);
  expect(checkRunRequests(seen).filter((id) => id === "9003")).toEqual([]);
});

test("a g6-slow job without run_attempt falls back to the run attempt for shard evidence and tree loading", async () => {
  const forge = validShardedForge();
  for (const job of forge.jobs) {
    if (job.name === "g6-slow" || job.name === "g6-slow-shard (0)") delete (job as Json).run_attempt;
  }
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(forge, addSlowCheck, { seen });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(treeRequests(seen)).toContain(M);
});

test("a slow job claim from receipt execution identity alone does not load the shard tree", async () => {
  const metadata = validShardMergeMetadata(passingForge());
  const forge = passingForge();
  const receipt = ciReceipt("mac");
  receipt.executionIdentity = { ...(receipt.executionIdentity as Json), job: "g6-slow" };
  receipt.quality = { ratchetOk: true, criticalSurvivors: 0, shardMerge: metadata };
  forge.receipts = { "gates-darwin-arm64": receipt, "gates-linux-x64": ciReceipt("x64") };
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(forge, undefined, { seen });
  expect(result.code).toBe(1);
  expect(extraTreeRequests(seen)).toEqual([]);
});

test.each<[string, (quality: Json) => void]>([
  ["missing ratchetOk", (quality) => delete quality.ratchetOk],
  ["false ratchetOk", (quality) => (quality.ratchetOk = false)],
  ["missing criticalSurvivors", (quality) => delete quality.criticalSurvivors],
  ["nonzero criticalSurvivors", (quality) => (quality.criticalSurvivors = 2)],
])("g6-slow quality with %s prevents shard tree loading", async (_, mutate) => {
  const metadata = validShardMergeMetadata(passingForge());
  const receipt = slowReceiptWith({ shardMerge: metadata });
  mutate(receipt.quality as Json);
  const forge = slowForge({ addShardJob: true, receipt });
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(forge, addSlowCheck, { seen });
  expect(result.code).toBe(1);
  expect(extraTreeRequests(seen)).toEqual([]);
});

test("a g6-slow shardMerge receipt with a malformed result entry before G6 pass still loads the shard tree", async () => {
  const metadata = validShardMergeMetadata(passingForge());
  const receipt = slowReceiptWith({ shardMerge: metadata });
  receipt.results = [null, { gate: "G6", status: "pass" }];
  const forge = slowForge({ addShardJob: true, receipt });
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(forge, addSlowCheck, { seen });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(extraTreeRequests(seen)).toContain(M);
});

test("a g6-slow shardMerge receipt without a G6 result does not load the shard tree", async () => {
  const metadata = validShardMergeMetadata(passingForge());
  const receipt = slowReceiptWith({ shardMerge: metadata });
  receipt.results = [{ gate: "G1", status: "pass" }];
  const forge = slowForge({ addShardJob: true, receipt });
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(forge, addSlowCheck, { seen });
  expect(result.code).toBe(1);
  expect(extraTreeRequests(seen)).toEqual([]);
});

test.each<[string, (metadata: Json) => void]>([
  ["headSha", (metadata) => (metadata.headSha = "1".repeat(40))],
  ["baseSha", (metadata) => (metadata.baseSha = "2".repeat(40))],
  ["testedMergeSha", (metadata) => (metadata.testedMergeSha = "3".repeat(40))],
  ["evaluatedSha", (metadata) => (metadata.evaluatedSha = "4".repeat(40))],
  ["runId", (metadata) => (metadata.runId = RUN + 1)],
  ["attempt", (metadata) => (metadata.attempt = 2)],
  ["repository", (metadata) => (metadata.repository = "other/repo")],
  ["workflow", (metadata) => (metadata.workflow = ".github/workflows/other.yml")],
  ["prKind", (metadata) => (metadata.prKind = "spec")],
])(
  "quality.shardMerge metadata %s disagreeing with the g6-slow receipt does not load the shard tree",
  async (_, mutate) => {
    const metadata = validShardMergeMetadata(passingForge());
    mutate(metadata);
    const forge = slowForge({ addShardJob: true, receipt: slowReceiptWith({ shardMerge: metadata }) });
    const seen: Seen = { calls: [], downloads: [] };
    const result = await mergeReady(forge, addSlowCheck, { seen });
    expect(result.code).toBe(1);
    expect(extraTreeRequests(seen)).toEqual([]);
  },
);

test.each<[string, (shard: Json) => void]>([
  ["headSha", (shard) => (shard.headSha = "1".repeat(40))],
  ["baseSha", (shard) => (shard.baseSha = "2".repeat(40))],
  ["testedMergeSha", (shard) => (shard.testedMergeSha = "3".repeat(40))],
  ["evaluatedSha", (shard) => (shard.evaluatedSha = "4".repeat(40))],
  ["runId", (shard) => (shard.runId = RUN + 1)],
  ["attempt", (shard) => (shard.attempt = 2)],
])(
  "quality.shardMerge shard %s disagreeing with the g6-slow receipt does not load the shard tree",
  async (_, mutate) => {
    const metadata = validShardMergeMetadata(passingForge());
    const shard = (metadata.shards as Json[])[0] as Json;
    mutate(shard);
    const forge = slowForge({ addShardJob: true, receipt: slowReceiptWith({ shardMerge: metadata }) });
    const seen: Seen = { calls: [], downloads: [] };
    const result = await mergeReady(forge, addSlowCheck, { seen });
    expect(result.code).toBe(1);
    expect(extraTreeRequests(seen)).toEqual([]);
  },
);

test("shardMerge metadata prKind is ignored when the branch names no single PR kind", async () => {
  const metadata = validShardMergeMetadata(passingForge());
  const forge = slowForge({ addShardJob: true, receipt: slowReceiptWith({ shardMerge: metadata }) });
  const branch = "feature/merge-ready";
  forge.pull = { ...forge.pull, head: { ref: branch, sha: H, repo: { full_name: REPO } } };
  forge.runs = forge.runs.map((run) => ({ ...run, head_branch: branch }));
  for (const [name, body] of Object.entries(forge.receipts)) {
    if (typeof body === "string") continue;
    forge.receipts[name] = { ...body, branch };
  }
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(forge, addSlowCheck, { seen });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("names no PR kind");
  expect(extraTreeRequests(seen)).toContain(M);
});

test("a shard check-run lookup exiting nonzero with JSON fails closed", async () => {
  const forge = validShardedForge();
  forge.replies = {
    "repos/r3dlex/superman/check-runs/9003": {
      stdout: JSON.stringify(forgeCheckRun(9003, "g6-slow-shard (0)")),
      code: 1,
    },
  };
  const result = await mergeReady(forge, addSlowCheck);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("shard job g6-slow-shard (0) check run producer could not be verified");
});

test.each<[string, (forge: Forge) => void]>([
  ["garbled JSON", (forge) => (forge.garbled = ["repos/r3dlex/superman/check-runs/9003"])],
  [
    "null JSON",
    (forge) => {
      forge.checkRuns["9003"] = null as unknown as Json;
    },
  ],
  [
    "array JSON",
    (forge) => {
      forge.checkRuns["9003"] = [] as unknown as Json;
    },
  ],
  [
    "missing app",
    (forge) => {
      forge.checkRuns["9003"] = { id: 9003, name: "g6-slow-shard (0)", head_sha: H, conclusion: "success" };
    },
  ],
  [
    "null app",
    (forge) => {
      forge.checkRuns["9003"] = forgeCheckRun(9003, "g6-slow-shard (0)", null);
    },
  ],
  [
    "non-string app slug",
    (forge) => {
      forge.checkRuns["9003"] = forgeCheckRun(9003, "g6-slow-shard (0)", { slug: 42 });
    },
  ],
])("a shard check-run response with %s fails closed as an unverified producer", async (_, mutate) => {
  const forge = validShardedForge();
  mutate(forge);
  const result = await mergeReady(forge, addSlowCheck);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("shard job g6-slow-shard (0) check run producer could not be verified");
  expect(result.stderr).not.toContain("check run comes from 42");
});

test("a configured g6-slow check in another workflow loads shard evidence from its own run", async () => {
  const metadata = validShardMergeMetadata(passingForge());
  metadata.workflow = SLOW_WORKFLOW;
  metadata.runId = RUN2;
  const shard = (metadata.shards as Json[])[0] as Json;
  shard.runId = RUN2;
  shard.executionIdentity = {
    ...(shard.executionIdentity as Json),
    workflow: SLOW_WORKFLOW,
    runId: RUN2,
  };
  const slowReceipt = bindReceipt(slowReceiptWith({ shardMerge: metadata }), SLOW_WORKFLOW, RUN2);
  const forge = passingForge();
  addSlowWorkflowRun(forge);
  const defaultJobs = forge.jobs.map((job) => ({ ...job }));
  forge.jobsByRun = {
    [RUN]: [...defaultJobs, forgeJob(9003, "g6-slow-shard (0)")],
    [RUN2]: [forgeJob(9102, "g6-slow"), forgeJob(9103, "g6-slow-shard (0)")],
  };
  forge.artifactsByRun = {
    [RUN]: forge.artifacts,
    [RUN2]: [forgeArtifact(7, "g6-slow", RUN2)],
  };
  forge.receiptsByRun = {
    [RUN]: forge.receipts as Record<string, Json>,
    [RUN2]: { "g6-slow": slowReceipt },
  };
  forge.checkRuns = {
    ...forge.checkRuns,
    "9003": forgeCheckRun(9003, "g6-slow-shard (0)"),
    "9102": forgeCheckRun(9102, "g6-slow"),
    "9103": forgeCheckRun(9103, "g6-slow-shard (0)"),
  };
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(forge, addSlowWorkflowCheck, { seen });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(checkRunRequests(seen)).toContain("9103");
  expect(checkRunRequests(seen)).not.toContain("9003");
});

test("a configured g6-slow check with no run for its workflow does not fall back to another workflow's shard job", async () => {
  const forge = passingForge();
  forge.jobs = [...forge.jobs, forgeJob(9003, "g6-slow-shard (0)")];
  forge.checkRuns["9003"] = forgeCheckRun(9003, "g6-slow-shard (0)");
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(forge, addSlowWorkflowCheck, { seen });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`no ${SLOW_WORKFLOW} run tested the head ${H} on ${BRANCH}`);
  expect(checkRunRequests(seen)).not.toContain("9003");
});

test("a configured g6-slow check with no workflow runs fails closed without crashing", async () => {
  const forge = passingForge();
  forge.runs = [];
  const result = await mergeReady(forge, addSlowCheck);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`no ${WORKFLOW} run tested the head ${H} on ${BRANCH}`);
});

test("without a configured g6-slow check, shard evidence falls back to a workflow whose jobs include a shard job", async () => {
  const forge = passingForge();
  forge.jobs = [...forge.jobs, forgeJob(9003, "g6-slow-shard (0)")];
  forge.checkRuns["9003"] = forgeCheckRun(9003, "g6-slow-shard (0)");
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(forge, undefined, { seen });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("job g6-slow lacks valid quality.shardMerge");
  expect(checkRunRequests(seen)).toContain("9003");
});

test("without a configured g6-slow check, fallback skips workflows with no slow or shard jobs", async () => {
  const forge = passingForge();
  addSlowWorkflowRun(forge);
  forge.jobsByRun = {
    [RUN]: [forge.jobs[0] as Json],
    [RUN2]: [forge.jobs[1] as Json, forgeJob(9003, "g6-slow-shard (0)")],
  };
  forge.artifactsByRun = {
    [RUN]: [forge.artifacts[0] as Json],
    [RUN2]: [forge.artifacts[1] as Json],
  };
  forge.receiptsByRun = {
    [RUN]: { "gates-darwin-arm64": ciReceipt("mac") },
    [RUN2]: { "gates-linux-x64": bindReceipt(ciReceipt("x64"), SLOW_WORKFLOW, RUN2) },
  };
  forge.checkRuns["9003"] = forgeCheckRun(9003, "g6-slow-shard (0)");
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(forge, twoWorkflowChecks, { seen });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("job g6-slow lacks valid quality.shardMerge");
  expect(checkRunRequests(seen)).toContain("9003");
});

test("without a configured g6-slow check, fallback prefers an earlier workflow with only a g6-slow job", async () => {
  const forge = passingForge();
  addSlowWorkflowRun(forge);
  forge.jobsByRun = {
    [RUN]: [forgeJob(9002, "g6-slow")],
    [RUN2]: [forge.jobs[1] as Json, forgeJob(9003, "g6-slow-shard (0)")],
  };
  forge.artifactsByRun = {
    [RUN]: [],
    [RUN2]: [forge.artifacts[1] as Json],
  };
  forge.receiptsByRun = {
    [RUN]: {},
    [RUN2]: { "gates-linux-x64": bindReceipt(ciReceipt("x64"), SLOW_WORKFLOW, RUN2) },
  };
  forge.checkRuns = {
    ...forge.checkRuns,
    "9002": forgeCheckRun(9002, "g6-slow"),
    "9003": forgeCheckRun(9003, "g6-slow-shard (0)"),
  };
  const seen: Seen = { calls: [], downloads: [] };
  const result = await mergeReady(forge, twoWorkflowChecks, { seen });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("has no required job gates (macos-15)");
  expect(result.stderr).not.toContain("lacks valid quality.shardMerge");
  expect(checkRunRequests(seen)).not.toContain("9003");
});
