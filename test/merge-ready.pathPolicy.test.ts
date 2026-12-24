import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { run as cliRun } from "../src/cli.ts";
import { loadConfig, type SupermanConfig } from "../src/config.ts";
import type { ExecHost } from "../src/exec.ts";
import { evaluateForgePathPolicy } from "../src/mergeReady/pathPolicy.ts";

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
const MERGE_BASE_SHA = "d".repeat(40);

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function encodeBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

type Json = Record<string, unknown>;
type PullFile = { filename: string; previous_filename?: string; status: string; patch?: string };
type TreeFile = { text: string; mode?: string };

type PathForge = {
  branch: string;
  changedFilesCount?: number;
  omitChangedFilesCount?: boolean;
  pullFiles: PullFile[];
  rawPullFilesOverride?: unknown;
  baseFiles: Record<string, TreeFile>;
  headFiles: Record<string, TreeFile>;
  mergeBaseFiles?: Record<string, TreeFile>;
  baseTreeTruncated?: boolean;
  headTreeTruncated?: boolean;
  mergeBaseTreeTruncated?: boolean;
  baseTreeRaw?: unknown;
  rawContents?: Record<string, unknown>;
  absentContents?: string[];
  refusedContents?: string[];
  garbledContents?: string[];
  warnedContents?: Record<string, string>;
  spawnErrorContents?: string[];
  apiLog?: string[];
  filesFail?: boolean;
  treesFail?: boolean;
  mergeBaseTreeFail?: boolean;
  contentsFail?: string[];
  mergeBaseSha?: string;
  compareRaw?: unknown;
  compareFail?: boolean;
  ciG4Status?: "pass" | "fail";
  localBootstrapOverride?: string;
  configOverride?: string;
};

function defaultBaseFiles(): Record<string, TreeFile> {
  return {
    ".scratch/superman-v0/spec.md": { text: "# Spec\n" },
    ".scratch/superman-v0/issues/38-ticket.md": {
      text: "# 38: Ticket\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    },
    ".scratch/superman-v0/issues/07-other.md": {
      text: "# 07: Other\n\n**Status:** resolved\n\n**Kind:** behavior\n",
    },
    ".superman/ci/bootstrap.json": { text: JSON.stringify(defaultBootstrapJson()) },
    ".superman/ci/tool-assets.json": { text: JSON.stringify(defaultToolAssetsJson()) },
    ".superman/ci/execution-profiles.json": { text: JSON.stringify(defaultExecutionProfilesJson()) },
    "package.json": {
      text: JSON.stringify({
        name: "superman",
        description: "v0",
        devDependencies: { vitest: "5.0.5", lefthook: "2.2.2" },
        scripts: { coverage: "echo cov" },
      }),
    },
    "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
    "biome.json": { text: "{}\n" },
    "tsconfig.json": { text: JSON.stringify({ extends: "./cfg/base-ts.json" }) },
    "cfg/base-ts.json": { text: JSON.stringify({ compilerOptions: {} }) },
    ".archgate/adrs/SUP-001.md": { text: "# SUP-001\n" },
    "src/app.ts": { text: "export const value = 1;\n" },
    "wiki/index.md": { text: "# Index\n" },
    "wiki/log.md": { text: "# Log\n" },
    "skills/ship/SKILL.md": { text: "# Ship\n" },
    "superman.ratchet.json": {
      text: JSON.stringify({ mutationScore: 95, jscpdPct: 1, qualityInputsHash: "9".repeat(64) }),
    },
  };
}

function defaultBootstrapJson(): Json {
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

function defaultToolAssetsJson(): Json {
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

function defaultExecutionProfilesJson(): Json {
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
        nativeInventory: {
          recordedAt: "2026-12-01",
          host: "mac-studio-arm64",
          runnerVersion: "2.338.2",
        },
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
        nativeInventory: {
          recordedAt: "2026-12-01",
          host: "linux-x64-host-1",
          runnerVersion: "2.338.2",
        },
        access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
        approvedRunners: [{ id: 102, name: "r3dlex-x64-1" }],
        profileHash: PROFILE_HASH_X64,
      },
    ],
  };
}

function makeLegReceipt(leg: "mac" | "x64", branch: string, g4Status: "pass" | "fail"): Json {
  const isMac = leg === "mac";
  const isTicket = branch.startsWith("ticket/");
  const results = [
    { gate: "G1", status: "pass" },
    { gate: "G2", status: "pass", evaluatedUnits: 12 },
    { gate: "G3", status: "pass" },
    { gate: "G4", status: g4Status },
    { gate: "G5", status: "pass" },
    { gate: "G6", status: "pass" },
    { gate: "G7", status: "pass" },
    isTicket ? { gate: "G8", status: "pass" } : { gate: "G8", status: "n/a", reason: "non-ticket PR" },
    isTicket ? { gate: "G9", status: "pass" } : { gate: "G9", status: "n/a", reason: "non-ticket PR" },
    { gate: "G10", status: "pass" },
    isMac
      ? { gate: "G11", status: "n/a", delegatedTo: "linux-x64", reason: "G11 runs on linux-x64" }
      : { gate: "G11", status: "pass" },
  ];
  return {
    schema: "superman.receipt/1",
    kind: "gate.ci",
    stage: "ci",
    feedback: "full",
    satisfiesFullBar: true,
    branch,
    baseSha: B,
    headSha: H,
    testedMergeSha: M,
    evaluatedSha: M,
    inputIntegrity: { status: "pass", scope: "whole-tree" },
    scope: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
    results,
    verdict: g4Status === "pass" ? "pass" : "fail",
    ...(isTicket
      ? {
          behaviorReplay: {
            baseSha: B,
            candidateSha: M,
            tests: ["test/app.test.ts"],
            testInputsHash: "a".repeat(64),
            baseOutcome: { status: "feature-red" },
            candidateOutcome: { status: "pass" },
          },
        }
      : {}),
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

function buildTreeResponse(files: Record<string, TreeFile>, shaHex: string, truncated = false): Json {
  return {
    sha: shaHex,
    truncated,
    tree: [
      { path: "src", mode: "040000", type: "tree", sha: "9".repeat(40) },
      ...Object.entries(files).map(([path, spec]) => ({
        path,
        mode: spec.mode ?? "100644",
        type: spec.mode === "160000" ? "commit" : "blob",
        sha: sha(`${spec.mode ?? "100644"}:${spec.text}`).slice(0, 40),
      })),
    ],
  };
}

function createFixtureDir(localBootstrapOverride?: string, configOverride?: string): string {
  const root = mkdtempSync(join(tmpdir(), "superman-mr-path-"));
  directories.push(root);
  writeFileSync(join(root, "superman.config.json"), configOverride ?? validConfig);
  if (localBootstrapOverride !== undefined) {
    mkdirSync(join(root, ".superman", "ci"), { recursive: true });
    writeFileSync(join(root, ".superman", "ci", "bootstrap.json"), localBootstrapOverride);
  }
  return root;
}

function fakePathHost(state: PathForge): ExecHost {
  const stream = (value: string, extraChunk?: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        if (extraChunk) controller.enqueue(new TextEncoder().encode(extraChunk));
        controller.close();
      },
    });
  const g4 = state.ciG4Status ?? "pass";
  const receipts: Record<string, Json> = {
    "gates-darwin-arm64": makeLegReceipt("mac", state.branch, g4),
    "gates-linux-x64": makeLegReceipt("x64", state.branch, g4),
  };
  const answer = (
    program: string,
    args: string[],
  ): { stdout: string; stderr?: string; stderrOverflow?: string; code: number } => {
    if (program === "git" && args.join(" ") === "rev-parse --git-path superman/receipts") {
      return { stdout: ".git/superman/receipts\n", code: 0 };
    }
    if (program !== "gh") throw new Error(`unexpected ${program} ${args.join(" ")}`);
    if (args[0] === "run" && args[1] === "download") {
      const directory = args[args.indexOf("--dir") + 1] as string;
      for (const [name, body] of Object.entries(receipts)) {
        mkdirSync(join(directory, name), { recursive: true });
        writeFileSync(join(directory, name, "receipt.json"), JSON.stringify(body));
      }
      return { stdout: "", code: 0 };
    }
    const target = args.find((a) => a.startsWith("repos/")) ?? "";
    const url = new URL(target, "https://api.github.com/");
    const rest = url.pathname.slice(`repos/${REPO}/`.length + 1);
    state.apiLog?.push(`${rest}${url.search}`);
    const wrap = (body: unknown) => ({ stdout: JSON.stringify(args.includes("--slurp") ? [body] : body), code: 0 });
    if (rest === `pulls/${PR}`) {
      const pull: Json = {
        number: PR,
        state: "open",
        draft: false,
        mergeable: true,
        mergeable_state: "clean",
        user: { login: AGENT, type: "Bot" },
        head: { ref: state.branch, sha: H, repo: { full_name: REPO } },
        base: { ref: "main", sha: B, repo: { full_name: REPO } },
      };
      if (!state.omitChangedFilesCount) pull.changed_files = state.changedFilesCount ?? state.pullFiles.length;
      return wrap(pull);
    }
    if (rest === `pulls/${PR}/reviews`) {
      return wrap([
        { id: 7, user: { login: APPROVER }, state: "APPROVED", commit_id: H, submitted_at: "2026-12-04T11:00:00Z" },
      ]);
    }
    if (rest === `pulls/${PR}/files`) {
      if (state.filesFail) return { stdout: "", stderr: "gh: HTTP 500\n", code: 1 };
      if (state.rawPullFilesOverride !== undefined) {
        return { stdout: JSON.stringify(state.rawPullFilesOverride), code: 0 };
      }
      return wrap(state.pullFiles);
    }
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
            head_branch: state.branch,
          },
        ],
      });
    }
    if (rest === `actions/runs/${RUN}/jobs`) {
      return wrap({
        jobs: [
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
        ],
      });
    }
    if (rest === `actions/runs/${RUN}/artifacts`) {
      return wrap({
        artifacts: [
          { id: 5, name: "gates-darwin-arm64", expired: false, created_at: "2026-12-04T10:20:00Z" },
          { id: 6, name: "gates-linux-x64", expired: false, created_at: "2026-12-04T10:21:00Z" },
        ],
      });
    }
    if (rest === "check-runs/9000" || rest === "check-runs/9001") {
      return wrap({ id: Number(rest.split("/")[1]), conclusion: "success", app: { slug: "github-actions" } });
    }
    if (rest === `git/commits/${M}`) {
      return wrap({ sha: M, parents: [{ sha: B }, { sha: H }] });
    }
    if (rest === `git/trees/${B}`) {
      if (state.treesFail) return { stdout: "", stderr: "gh: HTTP 500\n", code: 1 };
      if (state.baseTreeRaw !== undefined) return wrap(state.baseTreeRaw);
      return wrap(buildTreeResponse(state.baseFiles, B, state.baseTreeTruncated));
    }
    if (rest === `git/trees/${H}`) {
      if (state.treesFail) return { stdout: "", stderr: "gh: HTTP 500\n", code: 1 };
      return wrap(buildTreeResponse(state.headFiles, H, state.headTreeTruncated));
    }
    if (state.mergeBaseSha && rest === `git/trees/${state.mergeBaseSha}`) {
      if (state.mergeBaseTreeFail) return { stdout: "", stderr: "gh: HTTP 500\n", code: 1 };
      return wrap(
        buildTreeResponse(state.mergeBaseFiles ?? state.baseFiles, state.mergeBaseSha, state.mergeBaseTreeTruncated),
      );
    }
    if (rest.startsWith("compare/")) {
      if (state.compareFail) return { stdout: "", stderr: "gh: HTTP 500\n", code: 1 };
      if (state.compareRaw !== undefined) return wrap(state.compareRaw);
      return wrap({ merge_base_commit: { sha: state.mergeBaseSha ?? B } });
    }
    if (rest.startsWith("contents/")) {
      const encodedPath = rest.slice("contents/".length);
      const path = encodedPath
        .split("/")
        .map((segment) => decodeURIComponent(segment))
        .join("/");
      const ref = url.searchParams.get("ref");
      if (state.contentsFail?.includes(path)) return { stdout: "", stderr: "gh: HTTP 500\n", code: 1 };
      if (state.spawnErrorContents?.includes(path)) {
        return { stdout: "", stderr: "gh: HTTP 404\n", stderrOverflow: "x".repeat(1_200_000), code: 1 };
      }
      if (state.refusedContents?.includes(path)) return { stdout: "", stderr: "gh: Forbidden (HTTP 403)\n", code: 1 };
      if (state.garbledContents?.includes(path)) return { stdout: "<html>not-json</html>", code: 0 };
      if (state.absentContents?.includes(path)) return { stdout: "", stderr: "gh: Not Found (HTTP 404)\n", code: 1 };
      if (state.rawContents && path in state.rawContents) return wrap(state.rawContents[path]);
      const map = ref === B ? state.baseFiles : ref === H ? state.headFiles : undefined;
      const entry = map?.[path];
      if (!entry) return { stdout: "", stderr: "gh: Not Found (HTTP 404)\n", code: 1 };
      if (entry.mode === "120000") return wrap({ type: "symlink", target: entry.text });
      const warning = state.warnedContents?.[path];
      return {
        ...wrap({ type: "file", encoding: "base64", content: encodeBase64(entry.text) }),
        ...(warning ? { stderr: warning } : {}),
      };
    }
    return { stdout: "", stderr: "gh: Not Found (HTTP 404)\n", code: 1 };
  };
  class FakeCommand {
    private readonly res: { stdout: string; stderr?: string; stderrOverflow?: string; code: number };
    constructor(program: string, options: { args: string[] }) {
      this.res = answer(program, options.args);
    }
    spawn() {
      return {
        pid: 1,
        stdout: stream(this.res.stdout),
        stderr: stream(this.res.stderr ?? "", this.res.stderrOverflow),
        status: Promise.resolve({ code: this.res.code, signal: null }),
        kill() {},
      };
    }
  }
  return { Command: FakeCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" };
}

function buildState(
  overrides: Partial<Omit<PathForge, "baseFiles" | "headFiles">> & {
    baseOverrides?: Record<string, TreeFile | undefined>;
    headOverrides?: Record<string, TreeFile | undefined>;
  } = {},
): PathForge {
  const baseFiles = defaultBaseFiles();
  for (const [k, v] of Object.entries(overrides.baseOverrides ?? {})) {
    if (v === undefined) delete baseFiles[k];
    else baseFiles[k] = v;
  }
  const headFiles: Record<string, TreeFile> = { ...baseFiles };
  for (const [k, v] of Object.entries(overrides.headOverrides ?? {})) {
    if (v === undefined) delete headFiles[k];
    else headFiles[k] = v;
  }
  return {
    branch: overrides.branch ?? BRANCH,
    changedFilesCount: overrides.changedFilesCount,
    omitChangedFilesCount: overrides.omitChangedFilesCount,
    pullFiles: overrides.pullFiles ?? [{ filename: "src/app.ts", status: "modified" }],
    rawPullFilesOverride: overrides.rawPullFilesOverride,
    baseFiles,
    headFiles,
    mergeBaseFiles: overrides.mergeBaseFiles,
    baseTreeTruncated: overrides.baseTreeTruncated,
    headTreeTruncated: overrides.headTreeTruncated,
    mergeBaseTreeTruncated: overrides.mergeBaseTreeTruncated,
    baseTreeRaw: overrides.baseTreeRaw,
    rawContents: overrides.rawContents,
    absentContents: overrides.absentContents,
    refusedContents: overrides.refusedContents,
    garbledContents: overrides.garbledContents,
    warnedContents: overrides.warnedContents,
    spawnErrorContents: overrides.spawnErrorContents,
    apiLog: overrides.apiLog,
    filesFail: overrides.filesFail,
    treesFail: overrides.treesFail,
    mergeBaseTreeFail: overrides.mergeBaseTreeFail,
    contentsFail: overrides.contentsFail,
    mergeBaseSha: overrides.mergeBaseSha,
    compareRaw: overrides.compareRaw,
    compareFail: overrides.compareFail,
    ciG4Status: overrides.ciG4Status ?? "pass",
    localBootstrapOverride: overrides.localBootstrapOverride,
    configOverride: overrides.configOverride,
  };
}

async function runWith(state: PathForge) {
  return cliRun(["merge-ready", String(PR)], {
    cwd: createFixtureDir(state.localBootstrapOverride, state.configOverride),
    host: fakePathHost(state),
    env: { PATH: "/bin" },
    now: () => NOW,
  });
}

describe("merge-ready condition 5: forge-recomputed G4 path policy", () => {
  test("fails condition 5 alone when forge file list touches a protected path while CI receipt reports G4 pass", async () => {
    const state = buildState({
      pullFiles: [
        { filename: "src/app.ts", status: "modified" },
        { filename: ".archgate/adrs/SUP-001.md", status: "modified" },
      ],
      headOverrides: {
        "src/app.ts": { text: "export const value = 2;\n" },
        ".archgate/adrs/SUP-001.md": { text: "# weakened\n" },
      },
      ciG4Status: "pass",
    });
    const result = await runWith(state);
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("gh pr merge");
    expect(result.stderr).toContain("condition 5:");
    expect(result.stderr).toContain(".archgate/adrs/SUP-001.md");
    const receipt = JSON.parse(readFileSync(result.receipt ?? "", "utf8")) as {
      verdict: string;
      results: { gate: string; status: string; reason?: string }[];
    };
    expect(receipt.verdict).toBe("fail");
    const c5 = receipt.results.find((entry: { gate: string }) => entry.gate === "§9.2 condition 5");
    expect(c5?.status).toBe("fail");
    expect(c5?.reason).toContain(".archgate/adrs/SUP-001.md");
    for (const gate of ["§9.2 condition 1", "§9.2 condition 3", "§9.2 condition 4", "§9.2 condition 6"]) {
      const other = receipt.results.find((entry: { gate: string }) => entry.gate === gate);
      expect(other?.status, gate).toBe("pass");
    }
  });

  test("fails condition 5 when a ticket PR modifies an effective-config target, protected package.json field, or renames a protected file", async () => {
    const effectiveConfig = await runWith(
      buildState({
        pullFiles: [{ filename: "cfg/base-ts.json", status: "modified" }],
        headOverrides: { "cfg/base-ts.json": { text: JSON.stringify({ compilerOptions: { strict: false } }) } },
      }),
    );
    expect(effectiveConfig.code).toBe(1);
    expect(effectiveConfig.stderr).toContain("condition 5:");
    expect(effectiveConfig.stderr).toContain("cfg/base-ts.json");

    const protectedField = await runWith(
      buildState({
        pullFiles: [{ filename: "package.json", status: "modified" }],
        headOverrides: {
          "package.json": {
            text: JSON.stringify({
              name: "superman",
              description: "v0",
              devDependencies: { vitest: "5.0.6", lefthook: "2.2.2" },
              scripts: { coverage: "echo cov" },
            }),
          },
        },
      }),
    );
    expect(protectedField.code).toBe(1);
    expect(protectedField.stderr).toContain("condition 5:");
    expect(protectedField.stderr).toContain("/devDependencies/vitest");

    const renamedProtected = await runWith(
      buildState({
        pullFiles: [{ filename: "unprotected.json", previous_filename: "biome.json", status: "renamed" }],
        headOverrides: { "biome.json": undefined, "unprotected.json": { text: "{}\n" } },
      }),
    );
    expect(renamedProtected.code).toBe(1);
    expect(renamedProtected.stderr).toContain("condition 5:");
    expect(renamedProtected.stderr).toContain("biome.json");
  });

  test("allows neutral package.json edits, Status-only own ticket edits, and ratchet tightening on ticket PRs", async () => {
    const ok = await runWith(
      buildState({
        pullFiles: [
          { filename: "src/app.ts", status: "modified" },
          { filename: "package.json", status: "modified" },
          { filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" },
          { filename: "superman.ratchet.json", status: "modified" },
        ],
        headOverrides: {
          "src/app.ts": { text: "export const value = 2;\n" },
          "package.json": {
            text: JSON.stringify({
              name: "superman",
              description: "updated neutral description",
              devDependencies: { vitest: "5.0.5", lefthook: "2.2.2" },
              scripts: { coverage: "echo cov" },
            }),
          },
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38: Ticket\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n",
          },
          "superman.ratchet.json": {
            text: JSON.stringify({ mutationScore: 98, jscpdPct: 0.5, qualityInputsHash: "9".repeat(64) }),
          },
        },
      }),
    );
    expect(ok.stderr).toBe("");
    expect(ok.code).toBe(0);
  });

  test("fails condition 5 for spec PR touching src, chore/skills touching code, chore/wiki touching non-md, knowledge ticket touching code, and non-Status ticket edits", async () => {
    const specCode = await runWith(
      buildState({
        branch: "spec/superman-v0-policy",
        pullFiles: [{ filename: "src/app.ts", status: "modified" }],
        headOverrides: { "src/app.ts": { text: "export const value = 2;\n" } },
      }),
    );
    expect(specCode.code).toBe(1);
    expect(specCode.stderr).toContain("condition 5:");
    expect(specCode.stderr).toContain("src/app.ts");

    const choreSkillsCode = await runWith(
      buildState({
        branch: "chore/skills-pin",
        pullFiles: [{ filename: "src/app.ts", status: "modified" }],
        headOverrides: { "src/app.ts": { text: "export const value = 2;\n" } },
      }),
    );
    expect(choreSkillsCode.code).toBe(1);
    expect(choreSkillsCode.stderr).toContain("condition 5:");

    const choreWikiBad = await runWith(
      buildState({
        branch: "chore/wiki-lint",
        pullFiles: [{ filename: "wiki/data.json", status: "added" }],
        headOverrides: { "wiki/data.json": { text: "{}\n" } },
      }),
    );
    expect(choreWikiBad.code).toBe(1);
    expect(choreWikiBad.stderr).toContain("condition 5:");

    const knowledgeCode = await runWith(
      buildState({
        baseOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38: Docs\n\n**Status:** ready-for-agent\n\n**Kind:** knowledge\n",
          },
        },
        pullFiles: [{ filename: "src/app.ts", status: "modified" }],
        headOverrides: { "src/app.ts": { text: "export const value = 2;\n" } },
      }),
    );
    expect(knowledgeCode.code).toBe(1);
    expect(knowledgeCode.stderr).toContain("condition 5:");
    expect(knowledgeCode.stderr).toContain("knowledge");

    const nonStatusTicketEdit = await runWith(
      buildState({
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" }],
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38: Tampered\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n",
          },
        },
      }),
    );
    expect(nonStatusTicketEdit.code).toBe(1);
    expect(nonStatusTicketEdit.stderr).toContain("condition 5:");

    const otherTicketEdit = await runWith(
      buildState({
        pullFiles: [{ filename: ".scratch/superman-v0/issues/07-other.md", status: "modified" }],
        headOverrides: {
          ".scratch/superman-v0/issues/07-other.md": {
            text: "# 07: Other\n\n**Status:** blocked\n\n**Kind:** behavior\n",
          },
        },
      }),
    );
    expect(otherTicketEdit.code).toBe(1);
    expect(otherTicketEdit.stderr).toContain("condition 5:");
  });

  test("fails closed on truncated forge file list, truncated tree, and forge API errors", async () => {
    const truncatedFiles = await runWith(
      buildState({
        changedFilesCount: 5,
        pullFiles: [{ filename: "src/app.ts", status: "modified" }],
      }),
    );
    expect(truncatedFiles.code).toBe(1);
    expect(truncatedFiles.stderr).toContain("condition 5:");
    expect(truncatedFiles.stderr).toContain("truncated");

    const truncatedTree = await runWith(buildState({ baseTreeTruncated: true }));
    expect(truncatedTree.code).toBe(1);
    expect(truncatedTree.stderr).toContain("condition 5:");
    expect(truncatedTree.stderr).toContain("truncated");

    const filesError = await runWith(buildState({ filesFail: true }));
    expect(filesError.code).toBe(2);
    expect(filesError.stderr).toContain("cannot read PR #42's files");

    const treeError = await runWith(buildState({ treesFail: true }));
    expect(treeError.code).toBe(2);

    const headTruncated = await runWith(buildState({ headTreeTruncated: true }));
    expect(headTruncated.code).toBe(1);
    expect(headTruncated.stderr).toContain("head");

    const invalidChangedCount = await runWith(buildState({ changedFilesCount: -1 }));
    expect(invalidChangedCount.code).toBe(1);
    expect(invalidChangedCount.stderr).toContain("invalid changed_files");

    const limit3000 = await runWith(
      buildState({
        changedFilesCount: 3000,
        pullFiles: Array.from({ length: 3000 }, (_: unknown, idx: number) => ({
          filename: `src/f-${idx}.ts`,
          status: "modified",
        })),
      }),
    );
    expect(limit3000.code).toBe(1);
    expect(limit3000.stderr).toContain("3000-file");

    const badPages = await runWith(buildState({ rawPullFilesOverride: { bad: true } }));
    expect(badPages.code).toBe(2);
    const badPath = await runWith(buildState({ pullFiles: [{ filename: "../escape.ts", status: "modified" }] }));
    expect(badPath.code).toBe(2);
    const badPrev = await runWith(
      buildState({ pullFiles: [{ filename: "src/app.ts", previous_filename: "/abs.ts", status: "renamed" }] }),
    );
    expect(badPrev.code).toBe(2);
    const badTree = await runWith(buildState({ baseTreeRaw: { sha: B, tree: null } }));
    expect(badTree.code).toBe(2);
    const badTreeNode = await runWith(buildState({ baseTreeRaw: { sha: B, truncated: false, tree: [null] } }));
    expect(badTreeNode.code).toBe(2);
    const badTreeMode = await runWith(
      buildState({
        baseTreeRaw: { sha: B, truncated: false, tree: [{ path: "src/a.ts", mode: "bad", type: "blob", sha: B }] },
      }),
    );
    expect(badTreeMode.code).toBe(2);
  });

  test("merge-ready passes a valid brought ticket verified against a separate merge-base tree", async () => {
    const broughtOk = await runWith(
      buildState({
        mergeBaseSha: MERGE_BASE_SHA,
        baseOverrides: { ".scratch/superman-v0/issues/38-ticket.md": undefined },
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38: Brought\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
          },
          "src/app.ts": { text: "export const value = 2;\n" },
        },
        mergeBaseFiles: { ".scratch/superman-v0/spec.md": { text: "# Spec\n" } },
        pullFiles: [
          { filename: ".scratch/superman-v0/issues/38-ticket.md", status: "added" },
          { filename: "src/app.ts", status: "modified" },
        ],
      }),
    );
    expect(broughtOk.stderr).toBe("");
    expect(broughtOk.code).toBe(0);
  });

  test("merge-ready rejects a brought ticket whose merge-base tree is truncated", async () => {
    const broughtTrunc = await runWith(
      buildState({
        mergeBaseSha: MERGE_BASE_SHA,
        mergeBaseTreeTruncated: true,
        baseOverrides: { ".scratch/superman-v0/issues/38-ticket.md": undefined },
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38: Brought\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
          },
        },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "added" }],
      }),
    );
    expect(broughtTrunc.code).toBe(1);
    expect(broughtTrunc.stderr).toContain("truncated");
  });

  test("merge-ready exits 2 on merge-base tree failure, compare failure, or malformed compare payload", async () => {
    const broughtTreeFail = await runWith(
      buildState({
        mergeBaseSha: MERGE_BASE_SHA,
        mergeBaseTreeFail: true,
        baseOverrides: { ".scratch/superman-v0/issues/38-ticket.md": undefined },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "added" }],
      }),
    );
    expect(broughtTreeFail.code).toBe(2);

    const compareFail = await runWith(
      buildState({
        compareFail: true,
        baseOverrides: { ".scratch/superman-v0/issues/38-ticket.md": undefined },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "added" }],
      }),
    );
    expect(compareFail.code).toBe(2);
    expect(compareFail.stderr).toContain("cannot read the PR merge-base");

    const badCompare = await runWith(
      buildState({
        compareRaw: { merge_base_commit: { sha: "not-a-sha" } },
        baseOverrides: { ".scratch/superman-v0/issues/38-ticket.md": undefined },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "added" }],
      }),
    );
    expect(badCompare.code).toBe(2);
    expect(badCompare.stderr).toContain("cannot parse the PR merge-base");
  });

  test("merge-ready exits 2 on contents read failures and non-base64 contents payloads", async () => {
    const diffBlobFail = await runWith(
      buildState({
        contentsFail: [".scratch/superman-v0/issues/38-ticket.md"],
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" }],
      }),
    );
    expect(diffBlobFail.code).toBe(2);

    const badBlobEncoding = await runWith(
      buildState({
        rawContents: {
          ".scratch/superman-v0/issues/38-ticket.md": { type: "symlink", encoding: "utf8", content: "x" },
        },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" }],
      }),
    );
    expect(badBlobEncoding.code).toBe(2);
  });

  test("merge-ready fails Status-only ticket checks on identical content and newline-only diffs", async () => {
    const identicalTicket = await runWith(
      buildState({
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" }],
      }),
    );
    expect(identicalTicket.code).toBe(1);
    expect(identicalTicket.stderr).toContain("condition 5:");

    const crlfTicket = await runWith(
      buildState({
        baseOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38\r\n**Status:** ready-for-agent\r\n**Kind:** behavior",
          },
        },
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38\n**Status:** ready-for-agent\n**Kind:** behavior\n",
          },
        },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" }],
      }),
    );
    expect(crlfTicket.code).toBe(1);
  });

  test("merge-ready rejects a ticket file that is empty on the base and holds only a Status line, with no trailing newline, on the head", async () => {
    const noTrailingNl = await runWith(
      buildState({
        baseOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": { text: "" },
        },
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": { text: "**Status:** resolved" },
        },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" }],
      }),
    );
    expect(noTrailingNl.code).toBe(1);
  });

  test("merge-ready loads forge-hosted policy JSON and fails closed on invalid base64, non-file, malformed JSON, and array payloads", async () => {
    const forgePolicyOk = await runWith(
      buildState({
        rawContents: {
          ".superman/ci/bootstrap.json": {
            type: "file",
            encoding: "base64",
            content: encodeBase64(JSON.stringify(defaultBootstrapJson())),
          },
        },
      }),
    );
    expect(forgePolicyOk.stderr).toBe("");
    expect(forgePolicyOk.code).toBe(0);

    const forgeBadBase64 = await runWith(
      buildState({
        baseOverrides: { ".superman/ci/bootstrap.json": undefined },
        rawContents: {
          ".superman/ci/bootstrap.json": { type: "file", encoding: "base64", content: "!!!not-base64!!!" },
        },
      }),
    );
    expect(forgeBadBase64.code).toBe(1);
    expect(forgeBadBase64.stderr).toContain("invalid base64");

    const forgeNotFile = await runWith(
      buildState({
        baseOverrides: { ".superman/ci/bootstrap.json": undefined },
        rawContents: {
          ".superman/ci/bootstrap.json": { type: "dir", encoding: "base64", content: "" },
        },
      }),
    );
    expect(forgeNotFile.code).toBe(1);
    expect(forgeNotFile.stderr).toContain("not a base64 regular file");

    for (const badPayload of [
      null,
      { type: "file", encoding: "utf8", content: "e30=" },
      { type: "file", encoding: "base64", content: 123 },
    ]) {
      const badContentRes = await runWith(
        buildState({
          baseOverrides: { ".superman/ci/bootstrap.json": undefined },
          rawContents: { ".superman/ci/bootstrap.json": badPayload },
        }),
      );
      expect(badContentRes.code).toBe(1);
      expect(badContentRes.stderr).toContain("not a base64 regular file");
    }

    const forgeBadJson = await runWith(
      buildState({
        baseOverrides: { ".superman/ci/bootstrap.json": undefined },
        rawContents: {
          ".superman/ci/bootstrap.json": { type: "file", encoding: "base64", content: encodeBase64("{bad") },
        },
      }),
    );
    expect(forgeBadJson.code).toBe(1);
    expect(forgeBadJson.stderr).toContain("not valid JSON");

    const forgeArrayJson = await runWith(
      buildState({
        baseOverrides: { ".superman/ci/bootstrap.json": undefined },
        rawContents: {
          ".superman/ci/bootstrap.json": { type: "file", encoding: "base64", content: encodeBase64("[]") },
        },
      }),
    );
    expect(forgeArrayJson.code).toBe(1);
    expect(forgeArrayJson.stderr).toContain("must be a JSON object");
  });

  test("merge-ready never falls back to local cwd policy on forge HTTP 404 and exits 2 on HTTP 403 or garbled 200", async () => {
    const localNeverOverridesForge404 = await runWith(
      buildState({
        baseOverrides: { ".superman/ci/bootstrap.json": undefined },
        localBootstrapOverride: JSON.stringify(defaultBootstrapJson()),
      }),
    );
    expect(localNeverOverridesForge404.code).toBe(1);
    expect(localNeverOverridesForge404.stderr).toContain("protected .superman/ci/bootstrap.json is missing");

    const forgePolicy403 = await runWith(
      buildState({
        baseOverrides: { ".superman/ci/bootstrap.json": undefined },
        refusedContents: [".superman/ci/bootstrap.json"],
      }),
    );
    expect(forgePolicy403.code).toBe(2);
    expect(forgePolicy403.stderr).toContain("cannot read .superman/ci/bootstrap.json");

    const forgePolicyGarbled = await runWith(
      buildState({
        baseOverrides: { ".superman/ci/bootstrap.json": undefined },
        garbledContents: [".superman/ci/bootstrap.json"],
      }),
    );
    expect(forgePolicyGarbled.code).toBe(2);
    expect(forgePolicyGarbled.stderr).toContain("cannot parse .superman/ci/bootstrap.json");
  });

  test("merge-ready succeeds on HTTP 200 with HTTP 404 warning stderr and exits 2 on spawn errors", async () => {
    const forgePolicyWarn404 = await runWith(
      buildState({
        warnedContents: { ".superman/ci/bootstrap.json": "warning: retry recovered from HTTP 404\n" },
      }),
    );
    expect(forgePolicyWarn404.stderr).toBe("");
    expect(forgePolicyWarn404.code).toBe(0);

    const forgePolicySpawnErr = await runWith(
      buildState({
        baseOverrides: { ".superman/ci/bootstrap.json": undefined },
        spawnErrorContents: [".superman/ci/bootstrap.json"],
      }),
    );
    expect(forgePolicySpawnErr.code).toBe(2);
    expect(forgePolicySpawnErr.stderr).toContain("cannot read .superman/ci/bootstrap.json");
  });

  test("merge-ready fails strict base64 validation on non-multiple-of-4 encoded policy content", async () => {
    const badBase64Len = await runWith(
      buildState({
        baseOverrides: { ".superman/ci/bootstrap.json": undefined },
        rawContents: {
          ".superman/ci/bootstrap.json": { type: "file", encoding: "base64", content: "abcde" },
        },
      }),
    );
    expect(badBase64Len.code).toBe(1);
    expect(badBase64Len.stderr).toContain("invalid base64");
  });

  test("merge-ready reads protected policy at the base: a bootstrap.json only the head holds is missing", async () => {
    const result = await runWith(
      buildState({
        baseOverrides: { ".superman/ci/bootstrap.json": undefined },
        headOverrides: { ".superman/ci/bootstrap.json": { text: JSON.stringify(defaultBootstrapJson()) } },
      }),
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("protected .superman/ci/bootstrap.json is missing");
  });

  test("validates safe repo paths, pull-file payloads, zero/omitted changed_files, and sorted output", async () => {
    for (const badName of [
      "",
      "/abs/file.ts",
      "dir\\file.ts",
      "dir\nfile.ts",
      "a//b.ts",
      "./a.ts",
      "a/./b.ts",
      "../a.ts",
      "a/b/",
    ]) {
      const res = await runWith(buildState({ pullFiles: [{ filename: badName, status: "modified" }] }));
      expect(res.code, badName).toBe(2);
      expect(res.stderr, badName).toContain("cannot parse PR #42's files");
    }

    for (const badRaw of [
      {},
      ["not-an-array"],
      [[], "not-an-array"],
      [[], { filename: "src/app.ts", status: "modified" }],
    ]) {
      const res = await runWith(buildState({ rawPullFilesOverride: badRaw }));
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("cannot parse PR #42's files");
    }

    const zeroChanged = await runWith(buildState({ pullFiles: [], changedFilesCount: 0 }));
    expect(zeroChanged.code).toBe(0);

    const omittedCount = await runWith(buildState({ omitChangedFilesCount: true }));
    expect(omittedCount.code).toBe(0);

    const unsortedKnowledge = await runWith(
      buildState({
        baseOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38\n\n**Status:** ready-for-agent\n\n**Kind:** knowledge\n",
          },
        },
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38\n\n**Status:** ready-for-agent\n\n**Kind:** knowledge\n",
          },
          "src/z.ts": { text: "export const z = 1;\n" },
          "src/a.ts": { text: "export const a = 1;\n" },
        },
        pullFiles: [
          { filename: "src/z.ts", status: "added" },
          { filename: "src/a.ts", status: "added" },
        ],
      }),
    );
    expect(unsortedKnowledge.code).toBe(1);
    expect(unsortedKnowledge.stderr.indexOf("src/a.ts")).toBeLessThan(unsortedKnowledge.stderr.indexOf("src/z.ts"));
  });

  test("merge-ready fails closed on malformed forge tree schema responses", async () => {
    for (const badTree of [
      null,
      { sha: B },
      { sha: B, tree: [null] },
      { sha: B, tree: [{ path: "src/a.ts", mode: "100644", type: "other", sha: "1".repeat(40) }] },
      { sha: B, tree: [{ path: "../bad", mode: "100644", type: "blob", sha: "1".repeat(40) }] },
      { sha: B, tree: [{ path: "src/a.ts", mode: 100644, type: "blob", sha: "1".repeat(40) }] },
      { sha: B, tree: [{ path: "src/a.ts", mode: "0100644", type: "blob", sha: "1".repeat(40) }] },
      { sha: B, tree: [{ path: "src/a.ts", mode: "1006440", type: "blob", sha: "1".repeat(40) }] },
      { sha: B, tree: [{ path: "src/a.ts", mode: "100644", type: "blob", sha: 123 }] },
      { sha: B, tree: [{ path: "src/a.ts", mode: "100644", type: "blob", sha: ["1".repeat(40)] }] },
      { sha: B, tree: [{ path: "src/a.ts", mode: "100644", type: "blob", sha: "short" }] },
    ]) {
      const res = await runWith(buildState({ baseTreeRaw: badTree }));
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("cannot parse base tree");
    }
  });

  test("merge-ready parses submodule commit mode 160000 cleanly outside ticket paths", async () => {
    const submoduleAllowed = await runWith(
      buildState({
        headOverrides: { "vendor/sub": { text: "sub", mode: "160000" } },
        pullFiles: [{ filename: "vendor/sub", status: "added" }],
      }),
    );
    expect(submoduleAllowed.code).toBe(0);
  });

  test("merge-ready fails condition 5 when a submodule commit entry of mode 160000 replaces the mode 100644 ticket file", async () => {
    const submoduleTicket = await runWith(
      buildState({
        headOverrides: { ".scratch/superman-v0/issues/38-ticket.md": { text: "sub", mode: "160000" } },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" }],
      }),
    );
    expect(submoduleTicket.code).toBe(1);
    expect(submoduleTicket.stderr).toContain("condition 5:");
  });

  test("merge-ready stops after the two tree reads, without a G8 finding, when only the base tree or only the head tree is truncated", async () => {
    const baseTruncLog: string[] = [];
    const baseTrunc = await runWith(buildState({ baseTreeTruncated: true, apiLog: baseTruncLog }));
    expect(baseTrunc.code).toBe(1);
    expect(baseTrunc.stderr).toContain("forge Git tree for base");
    expect(baseTrunc.stderr).not.toContain("G8:");
    expect(baseTruncLog.filter((entry: string) => entry.startsWith("git/trees/"))).toHaveLength(2);

    const headTruncLog: string[] = [];
    const headTrunc = await runWith(buildState({ headTreeTruncated: true, apiLog: headTruncLog }));
    expect(headTrunc.code).toBe(1);
    expect(headTrunc.stderr).toContain("forge Git tree for head");
    expect(headTrunc.stderr).not.toContain("G8:");
    expect(headTruncLog.filter((entry: string) => entry.startsWith("git/trees/"))).toHaveLength(2);
  });

  test("merge-ready caches a brought ticket's merge-base tree so it is fetched once", async () => {
    const mbSha = "e".repeat(40);
    const mbLog: string[] = [];
    const mbCached = await runWith(
      buildState({
        apiLog: mbLog,
        mergeBaseSha: mbSha,
        baseOverrides: { ".scratch/superman-v0/issues/38-ticket.md": undefined },
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38: Ticket\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
          },
        },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "added" }],
      }),
    );
    expect(mbCached.stderr).toBe("");
    expect(mbCached.code).toBe(0);
    expect(mbLog.filter((entry: string) => entry.startsWith(`git/trees/${mbSha}`))).toHaveLength(1);
  });

  test("merge-ready skips ticket traceability on a passing spec PR and falls back safely when config.branches is omitted", async () => {
    const specOk = await runWith(
      buildState({
        branch: "spec/superman-v0",
        pullFiles: [{ filename: ".scratch/superman-v0/spec.md", status: "modified" }],
        headOverrides: { ".scratch/superman-v0/spec.md": { text: "# Spec v2\n" } },
      }),
    );
    expect(specOk.stderr).toBe("");
    expect(specOk.code).toBe(0);

    const cfgNoBranches = JSON.parse(validConfig) as Json;
    delete cfgNoBranches.branches;
    const noBranchesOk = await runWith(buildState({ configOverride: JSON.stringify(cfgNoBranches) }));
    expect(noBranchesOk.stderr).toBe("");
    expect(noBranchesOk.code).toBe(0);
  });

  test("merge-ready memoizes the base tree, the head tree, and the base ticket blob to one read each", async () => {
    const apiLog: string[] = [];
    const cachedRes = await runWith(
      buildState({
        apiLog,
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38: Ticket\n\n**Blocked by:** None\n\n**Status:** resolved\n\n**Kind:** behavior\n",
          },
        },
        pullFiles: [
          { filename: "src/feature.ts", status: "added" },
          { filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" },
        ],
      }),
    );
    expect(cachedRes.code).toBe(0);
    expect(apiLog.filter((entry: string) => entry.startsWith(`git/trees/${B}`))).toHaveLength(1);
    expect(apiLog.filter((entry: string) => entry.startsWith(`git/trees/${H}`))).toHaveLength(1);
    expect(
      apiLog.filter(
        (entry: string) =>
          entry.includes("contents/.scratch/superman-v0/issues/38-ticket.md") && entry.includes(`ref=${B}`),
      ),
    ).toHaveLength(1);
  });

  test("merge-ready rejects a ticket PR modifying another ticket through G8 tracker filtering", async () => {
    const otherTicket = await runWith(
      buildState({
        headOverrides: {
          ".scratch/superman-v0/issues/07-other.md": {
            text: "# 07: Other\n\n**Status:** blocked\n\n**Kind:** behavior\n",
          },
        },
        pullFiles: [
          { filename: "src/feature.ts", status: "added" },
          { filename: ".scratch/superman-v0/issues/07-other.md", status: "modified" },
        ],
      }),
    );
    expect(otherTicket.code).toBe(1);
    expect(otherTicket.stderr).toContain("G8:");
  });

  test("merge-ready prefixes invalid ticket Kind traceability errors with condition 5", async () => {
    const invalidKind = await runWith(
      buildState({
        baseOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38\n\n**Status:** ready-for-agent\n\n**Kind:** bogus\n",
          },
        },
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38\n\n**Status:** ready-for-agent\n\n**Kind:** bogus\n",
          },
        },
      }),
    );
    expect(invalidKind.code).toBe(1);
    expect(invalidKind.stderr).toContain("condition 5: G8:");
  });

  test("merge-ready exits 2 when a tree-verified blob returns forge HTTP 404 or HTTP 403", async () => {
    const absentTicketBlob = await runWith(
      buildState({ absentContents: [".scratch/superman-v0/issues/38-ticket.md"] }),
    );
    expect(absentTicketBlob.code).toBe(2);
    expect(absentTicketBlob.stderr).toContain("cannot read .scratch/superman-v0/issues/38-ticket.md");

    const pkg404 = await runWith(
      buildState({
        absentContents: ["package.json"],
        pullFiles: [{ filename: "package.json", status: "modified" }],
      }),
    );
    expect(pkg404.code).toBe(2);
    expect(pkg404.stderr).toContain("cannot read package.json");

    const pkg403 = await runWith(
      buildState({
        refusedContents: ["package.json"],
        pullFiles: [{ filename: "package.json", status: "modified" }],
      }),
    );
    expect(pkg403.code).toBe(2);
    expect(pkg403.stderr).toContain("cannot read package.json");
  });

  test("merge-ready emits a receipted exit-1 condition 5 finding when a symlink replaces superman.config.json", async () => {
    const symlinkConfig = await runWith(
      buildState({
        baseOverrides: { "superman.config.json": { text: "{}\n" } },
        headOverrides: { "superman.config.json": { text: "/etc/passwd", mode: "120000" } },
        pullFiles: [{ filename: "superman.config.json", status: "modified" }],
      }),
    );
    expect(symlinkConfig.code).toBe(1);
    expect(symlinkConfig.receipt).toBeTruthy();
    expect(symlinkConfig.stderr).toContain("condition 5:");
  });

  test("merge-ready exits 2 when the contents payload of a symlinked superman.config.json is null, has a non-string target, or is not of type symlink", async () => {
    for (const [label, payload] of [
      ["non-string symlink target", { type: "symlink", target: 42 }],
      ["null symlink payload", null],
      ["non-symlink type with target field", { type: "file", target: "/etc/passwd" }],
    ] as [string, unknown][]) {
      const malformedSymlink = await runWith(
        buildState({
          headOverrides: { "superman.config.json": { text: "/etc/passwd", mode: "120000" } },
          rawContents: { "superman.config.json": payload },
          pullFiles: [{ filename: "superman.config.json", status: "added" }],
        }),
      );
      expect(malformedSymlink.code, label).toBe(2);
      expect(malformedSymlink.stderr, label).toContain("is not a base64 regular file");
    }
  });

  test("merge-ready rejects a mode 100644 regular file returning a GitHub symlink payload", async () => {
    const regularFileSymlinkPayload = await runWith(
      buildState({
        rawContents: { "package.json": { type: "symlink", target: "/etc/passwd" } },
        pullFiles: [{ filename: "package.json", status: "modified" }],
      }),
    );
    expect(regularFileSymlinkPayload.code).toBe(2);
    expect(regularFileSymlinkPayload.stderr).toContain("is not a base64 regular file");
  });

  test("merge-ready forwards custom config.tracker.root to ticket traceability validation", async () => {
    const customTrackerCfg = JSON.parse(validConfig) as Record<string, unknown>;
    customTrackerCfg.tracker = { kind: "local", root: ".tickets" };
    const customTrackerOk = await runWith(
      buildState({
        configOverride: JSON.stringify(customTrackerCfg),
        baseOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": undefined,
          ".tickets/superman-v0/spec.md": { text: "# Spec\n" },
          ".tickets/superman-v0/issues/38-ticket.md": {
            text: "# 38: Ticket\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
          },
        },
        pullFiles: [{ filename: "src/app.ts", status: "modified" }],
      }),
    );
    expect(customTrackerOk.stderr).toBe("");
    expect(customTrackerOk.code).toBe(0);
  });

  test("merge-ready passes a Status-only edit of a ticket file without a trailing newline", async () => {
    const statusNoTrailing = await runWith(
      buildState({
        baseOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38: Ticket\n**Status:** ready-for-agent\n**Kind:** behavior",
          },
        },
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38: Ticket\n**Status:** resolved\n**Kind:** behavior",
          },
        },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" }],
      }),
    );
    expect(statusNoTrailing.code).toBe(0);
  });

  test("merge-ready rejects a ticket edit that inserts a non-Status line at the end or deletes one at the start", async () => {
    const pureInsertion = await runWith(
      buildState({
        baseOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38: Ticket\n**Kind:** behavior\n",
          },
        },
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38: Ticket\n**Kind:** behavior\nExtra note\n",
          },
        },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" }],
      }),
    );
    expect(pureInsertion.code).toBe(1);

    const pureDeletion = await runWith(
      buildState({
        baseOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "Leading line\n# 38: Ticket\n**Status:** ready-for-agent\n**Kind:** behavior\n",
          },
        },
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38: Ticket\n**Status:** ready-for-agent\n**Kind:** behavior\n",
          },
        },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" }],
      }),
    );
    expect(pureDeletion.code).toBe(1);
  });

  test("merge-ready passes a ticket edit that only inserts the Status line in the middle, appends it at the end, or deletes it", async () => {
    const statusMidInsert = await runWith(
      buildState({
        baseOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": { text: "# 38: Ticket\n**Kind:** behavior\n" },
        },
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38: Ticket\n**Status:** resolved\n**Kind:** behavior\n",
          },
        },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" }],
      }),
    );
    expect(statusMidInsert.stderr).toBe("");
    expect(statusMidInsert.code).toBe(0);

    const statusEndAppend = await runWith(
      buildState({
        baseOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": { text: "# 38: Ticket\n**Kind:** behavior" },
        },
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38: Ticket\n**Kind:** behavior\n**Status:** resolved\n",
          },
        },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" }],
      }),
    );
    expect(statusEndAppend.stderr).toBe("");
    expect(statusEndAppend.code).toBe(0);

    const statusPureDelete = await runWith(
      buildState({
        baseOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38: Ticket\n**Kind:** behavior\n**Status:** ready-for-agent\n",
          },
        },
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": { text: "# 38: Ticket\n**Kind:** behavior\n" },
        },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" }],
      }),
    );
    expect(statusPureDelete.stderr).toBe("");
    expect(statusPureDelete.code).toBe(0);
  });

  test("merge-ready rejects a ticket file that is empty on the base and holds only a Status line on the head, without reporting a non-Status edit", async () => {
    const emptyToStatus = await runWith(
      buildState({
        baseOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": { text: "" },
        },
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": { text: "**Status:** resolved\n" },
        },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" }],
      }),
    );
    expect(emptyToStatus.code).toBe(1);
    expect(emptyToStatus.stderr).not.toContain("G8: ticket PR may only edit the Status line");
  });

  test("merge-ready fails condition 5 without crashing when a ticket file is absent from the base tree", async () => {
    const missingBaseTicketDiff = await runWith(
      buildState({
        mergeBaseSha: "1".repeat(40),
        mergeBaseFiles: defaultBaseFiles(),
        baseOverrides: { ".scratch/superman-v0/issues/38-ticket.md": undefined },
        headOverrides: {
          ".scratch/superman-v0/issues/38-ticket.md": {
            text: "# 38: Ticket\n\n**Status:** resolved\n\n**Kind:** behavior\n",
          },
        },
        pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "modified" }],
      }),
    );
    expect(missingBaseTicketDiff.code).toBe(1);
    expect(missingBaseTicketDiff.stderr).toContain("condition 5:");
  });

  test("merge-ready exits 2 on null, missing-commit, non-string, or array-wrapped compare responses", async () => {
    for (const rawCompare of [
      null,
      {},
      { merge_base_commit: { sha: 42 } },
      { merge_base_commit: { sha: ["1".repeat(40)] } },
    ]) {
      const res = await runWith(
        buildState({
          compareRaw: rawCompare,
          baseOverrides: { ".scratch/superman-v0/issues/38-ticket.md": undefined },
          pullFiles: [{ filename: ".scratch/superman-v0/issues/38-ticket.md", status: "added" }],
        }),
      );
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("cannot parse the PR merge-base");
    }
  });

  test("merge-ready exits 2 when the package.json contents read fails during path-policy evaluation", async () => {
    const pkgFatal = await runWith(
      buildState({
        contentsFail: ["package.json"],
        pullFiles: [{ filename: "package.json", status: "modified" }],
      }),
    );
    expect(pkgFatal.code).toBe(2);
  });
});

function commentBaselineText(counts: Record<string, number>): string {
  return JSON.stringify({ version: 1, exclude: [], directives: [], counts });
}

function baselineMoveState(
  options: {
    beforeCount?: number;
    afterCount?: number;
    afterPath?: string;
    forgeRename?: boolean;
    renameStatus?: string;
  } = {},
): PathForge {
  const oldPath = "test/affected.changeModel.test.ts";
  const newPath = "test/moved.audit.test.ts";
  const afterPath = options.afterPath ?? newPath;
  const beforeCount = options.beforeCount ?? 2;
  const afterCount = options.afterCount ?? beforeCount;
  const pullFiles: PullFile[] =
    options.forgeRename === false
      ? [
          { filename: ".superman/comment-baselines.json", status: "modified" },
          { filename: oldPath, status: "removed" },
          { filename: newPath, status: "added" },
        ]
      : [
          { filename: ".superman/comment-baselines.json", status: "modified" },
          { filename: newPath, previous_filename: oldPath, status: options.renameStatus ?? "renamed" },
        ];
  return buildState({
    pullFiles,
    baseOverrides: {
      ".superman/comment-baselines.json": { text: commentBaselineText({ [oldPath]: beforeCount }) },
      [oldPath]: { text: "// test\n" },
    },
    headOverrides: {
      ".superman/comment-baselines.json": { text: commentBaselineText({ [afterPath]: afterCount }) },
      [oldPath]: undefined,
      [newPath]: { text: "// test\n" },
      ...(afterPath === newPath ? {} : { [afterPath]: { text: "// test\n" } }),
    },
  });
}

describe("merge-ready condition 5: comment baseline moves with a renamed file (ticket 117)", () => {
  test("evaluateForgePathPolicy accepts a renamed test file whose comment baseline moves with the same count", async () => {
    const state = baselineMoveState();
    const apiLog: string[] = [];
    state.apiLog = apiLog;
    const dir = createFixtureDir();
    const config = loadConfig(dir).config as SupermanConfig;
    const outcome = await evaluateForgePathPolicy({
      config,
      context: { repo: REPO, cwd: dir, env: { PATH: "/bin" }, host: fakePathHost(state) },
      prNumber: String(PR),
      branch: BRANCH,
      prKind: "ticket",
      baseSha: B,
      headSha: H,
      expectedChangedFiles: state.pullFiles.length,
    });
    expect(outcome.reasons).toEqual([]);
    expect(apiLog.filter((entry) => entry.startsWith(`pulls/${PR}/files`))).toHaveLength(1);
  });

  test("merge-ready accepts moving a comment baseline with a renamed test file", async () => {
    const result = await runWith(baselineMoveState());
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
  });

  test("merge-ready accepts a lowered count when the comment baseline moves", async () => {
    const result = await runWith(baselineMoveState({ beforeCount: 2, afterCount: 1 }));
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
  });
});

describe("merge-ready condition 5: comment baseline moves refused (ticket 117)", () => {
  test("merge-ready refuses a comment baseline move when the count rises", async () => {
    const result = await runWith(baselineMoveState({ beforeCount: 2, afterCount: 3 }));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("moved from");
    expect(result.stderr).toContain("raised 2 -> 3");
  });

  test("merge-ready refuses a comment baseline move when the forge entry is not marked renamed", async () => {
    const result = await runWith(baselineMoveState({ renameStatus: "copied" }));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('baseline for "test/moved.audit.test.ts" added (2)');
  });

  test("merge-ready refuses a comment baseline entry moved to a path the forge does not name", async () => {
    const result = await runWith(baselineMoveState({ afterPath: "test/elsewhere.audit.test.ts" }));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('baseline for "test/elsewhere.audit.test.ts" added (2)');
  });

  test("merge-ready refuses a comment baseline move that only Git sees", async () => {
    const result = await runWith(baselineMoveState({ forgeRename: false }));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('baseline for "test/moved.audit.test.ts" added (2)');
  });

  test("merge-ready refuses a baseline entry for a new file that the forge does not list as renamed", async () => {
    const state = buildState({
      pullFiles: [
        { filename: ".superman/comment-baselines.json", status: "modified" },
        { filename: "test/new.audit.test.ts", status: "added" },
      ],
      baseOverrides: {
        ".superman/comment-baselines.json": { text: commentBaselineText({ "test/existing.audit.test.ts": 2 }) },
      },
      headOverrides: {
        ".superman/comment-baselines.json": {
          text: commentBaselineText({ "test/existing.audit.test.ts": 2, "test/new.audit.test.ts": 2 }),
        },
        "test/new.audit.test.ts": { text: "// test\n" },
      },
    });
    const result = await runWith(state);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('baseline for "test/new.audit.test.ts" added (2)');
  });
});
