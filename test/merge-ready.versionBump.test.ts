import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { run as cliRun } from "../src/cli.ts";
import { canonicalJson } from "../src/core/canonicalJson.ts";
import { sha256Hex } from "../src/core/hash.ts";
import type { ExecHost } from "../src/exec.ts";
import { renderRootPluginManifest } from "../src/releaseVersion.ts";
import { ALL_RELEASE_VERSION_PATHS, DERIVED_RELEASE_VERSION_PATHS } from "../src/versionBump.ts";

type VersionBumpClass = "major" | "minor" | "patch" | "none";

const directories: string[] = [];
afterAll(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const validConfigRaw = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const REPO = "r3dlex/superman";
const PR = 81;
const BRANCH = "ticket/superman-v0-81";
const AGENT = "r3dlex-superman-bot[bot]";
const APPROVER = "br4vesirrobin";
const H = "a".repeat(40);
const B = "b".repeat(40);
const M = "c".repeat(40);
const RUN = 8181;
const WORKFLOW = ".github/workflows/superman.yml";
const JOBS = ["gates (macos-15)", "gates (ubuntu-24.04)"] as const;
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
const FULL_SCOPE = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];

type Json = Record<string, unknown>;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function encodeBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function versionFiles(version: string): Record<string, string> {
  return {
    "plugin.json": `${JSON.stringify(renderRootPluginManifest({ version }), null, 2)}\n`,
    "package.json": `${JSON.stringify({ name: "superman", version }, null, 2)}\n`,
    ".claude-plugin/plugin.json": `${JSON.stringify(
      {
        name: "superman",
        version,
        description: "Superman overlay skills.",
        author: { name: "r3dlex" },
        repository: "https://github.com/r3dlex/superman",
        license: "MIT",
      },
      null,
      2,
    )}\n`,
    ".codex-plugin/plugin.json": `${JSON.stringify(
      {
        name: "superman",
        version,
        description: "Superman overlay skills.",
        skills: "./skills/",
      },
      null,
      2,
    )}\n`,
    "superman.lock.json": `${JSON.stringify(
      {
        version: 1,
        pocock: { repo: "mattpocock/skills", sha: "59db609eb1e18aaf59b63284d0e52255aff0c63c", files: {} },
        overlay: { repo: "r3dlex/superman", version, files: { "skills/ship/SKILL.md": "hash-1" } },
        tools: {},
      },
      null,
      2,
    )}\n`,
    "src/version.ts": `export const RELEASE_VERSION = "${version}";\nexport const RELEASE_VERSION_LINE = \`superman \${RELEASE_VERSION}\\n\`;\n`,
  };
}

function prBody(bumpClass?: string, rationale?: string): string {
  const lines = ["## Summary", "", "Implements PR-carried version-bump protocol."];
  if (bumpClass !== undefined) {
    lines.push("", `Version-Bump: ${bumpClass}`);
    if (rationale !== undefined) lines.push(`Rationale: ${rationale}`);
  }
  lines.push(
    "",
    "## Agent's choices for review",
    "",
    "None.",
    "",
    "## Evidence",
    "",
    "All gates green.",
    "",
    "## Merge Danger",
    "",
    "Low.",
    "",
    "## Rule conflict",
    "",
    "None.",
  );
  return lines.join("\n");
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
        critical: [{ id: "critical-0", module: "src/app.ts", case: "test/app.test.ts", runner: "vitest" }],
      },
    },
    declarations: [],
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

function baseFilesAt(version: string): Record<string, string> {
  return {
    ".scratch/superman-v0/spec.md": "# Spec\n",
    ".scratch/superman-v0/issues/81-version-bump.md": "# 81\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    ".superman/ci/bootstrap.json": JSON.stringify(defaultBootstrap()),
    ".superman/ci/tool-assets.json": JSON.stringify(defaultToolAssets()),
    ".superman/ci/execution-profiles.json": JSON.stringify(defaultExecutionProfiles()),
    "src/app.ts": "export const value = 1;\n",
    "skills/ship/SKILL.md": "# Ship v1\n",
    "wiki/log.md": "# Log\n",
    ...versionFiles(version),
  };
}

type VersionBumpBinding = {
  bumpClass: VersionBumpClass;
  rationale: string;
  baseVersion: string;
  headVersion: string;
  expectedHeadVersion?: string;
  matches?: boolean;
  derivedSynced?: boolean;
};

function buildVersionBumpReceiptBlock(binding: VersionBumpBinding): Json {
  const expectedHeadVersion = binding.expectedHeadVersion ?? binding.headVersion;
  return {
    bumpClass: binding.bumpClass,
    rationale: binding.rationale,
    declarationDigest: sha256Hex(canonicalJson({ bumpClass: binding.bumpClass, rationale: binding.rationale })),
    baseVersion: binding.baseVersion,
    headVersion: binding.headVersion,
    expectedHeadVersion,
    matches: binding.matches ?? binding.headVersion === expectedHeadVersion,
    derivedSynced: binding.derivedSynced ?? true,
  };
}

function makeCiReceipt(input: {
  leg: "mac" | "x64";
  branch: string;
  isTicket: boolean;
  baseSha: string;
  headSha: string;
  mergeSha: string;
  versionBump?: Json;
}): Json {
  const isMac = input.leg === "mac";
  return {
    schema: "superman.receipt/1",
    kind: "gate.ci",
    stage: "ci",
    feedback: "full",
    satisfiesFullBar: true,
    branch: input.branch,
    prKind: input.branch.startsWith("spec/") ? "spec" : input.branch.startsWith("chore/") ? "chore" : "ticket",
    baseSha: input.baseSha,
    headSha: input.headSha,
    testedMergeSha: input.mergeSha,
    evaluatedSha: input.mergeSha,
    inputIntegrity: { status: "pass", scope: "whole-tree" },
    scope: [...FULL_SCOPE],
    results: fullResults(input.isTicket),
    verdict: "pass",
    ...(input.versionBump ? { versionBump: input.versionBump } : {}),
    ...(input.isTicket
      ? {
          behaviorReplay: {
            baseSha: input.baseSha,
            candidateSha: input.mergeSha,
            tests: ["test/app.test.ts"],
            testInputsHash: "a".repeat(64),
            baseOutcome: { status: "feature-red" },
            candidateOutcome: { status: "pass" },
          },
        }
      : {}),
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

type ForgeFixture = {
  pull: Json;
  reviews: Json[];
  comments?: Json[];
  baseHead: string;
  runs: Json[];
  jobs: Json[];
  checkRuns: Record<string, Json>;
  artifacts: Json[];
  receipts: Record<string, Json>;
  commits: Record<string, unknown>;
  pullFiles: Json[];
  treesBySha: Record<string, Record<string, string>>;
  truncatedShas?: Set<string>;
  failingContentPaths?: Set<string>;
  rules: Json[];
};

function buildForgeFixture(options?: {
  branch?: string;
  baseSha?: string;
  ciBaseSha?: string;
  headSha?: string;
  mergeSha?: string;
  baseVersion?: string;
  ciBaseVersion?: string;
  headVersion?: string;
  liveBody?: string;
  ciVersionBump?: Json | null;
  reviewBody?: string;
  headOverrides?: Record<string, string | undefined>;
  extraChangedFiles?: string[];
}): ForgeFixture {
  const branch = options?.branch ?? BRANCH;
  const isTicket = branch.startsWith("ticket/");
  const baseSha = options?.baseSha ?? B;
  const ciBaseSha = options?.ciBaseSha ?? baseSha;
  const headSha = options?.headSha ?? H;
  const mergeSha = options?.mergeSha ?? M;
  const baseVersion = options?.baseVersion ?? "0.1.0";
  const ciBaseVersion = options?.ciBaseVersion ?? baseVersion;
  const headVersion = options?.headVersion ?? "0.2.0";
  const defaultRationale = "Adds PR-carried version-bump protocol.";
  const liveBody = options?.liveBody ?? prBody("minor", defaultRationale);
  const ciVb =
    options?.ciVersionBump === null
      ? undefined
      : (options?.ciVersionBump ??
        buildVersionBumpReceiptBlock({
          bumpClass: "minor",
          rationale: defaultRationale,
          baseVersion: ciBaseVersion,
          headVersion,
        }));

  const currentBaseFiles = baseFilesAt(baseVersion);
  const ciBaseFiles = baseFilesAt(ciBaseVersion);
  const headFiles: Record<string, string> = {
    ...ciBaseFiles,
    ...versionFiles(headVersion),
  };
  if (isTicket) {
    headFiles["src/app.ts"] = `export const value = "${headVersion}";\n`;
    headFiles[".scratch/superman-v0/issues/81-version-bump.md"] =
      "# 81\n\n**Status:** resolved\n\n**Kind:** behavior\n";
  } else if (branch.startsWith("chore/skills-")) {
    headFiles["skills/ship/SKILL.md"] = "# Ship v2\n";
    headFiles["wiki/log.md"] = "# Log\nUpdated ship skill\n";
  } else if (branch.startsWith("spec/")) {
    headFiles[".scratch/superman-v0/spec.md"] = "# Spec Updated\n";
  }
  for (const [rel, val] of Object.entries(options?.headOverrides ?? {})) {
    if (val === undefined) delete headFiles[rel];
    else headFiles[rel] = val;
  }

  const allPaths = new Set([...Object.keys(currentBaseFiles), ...Object.keys(headFiles)]);
  const changedPaths = new Set(
    [...allPaths].filter((p) => currentBaseFiles[p] !== headFiles[p]).concat(options?.extraChangedFiles ?? []),
  );
  const pullFiles = [...changedPaths].sort().map((filename) => ({ filename, status: "modified" }));

  const jobIds = [9000, 9001];
  return {
    pull: {
      number: PR,
      state: "open",
      draft: false,
      mergeable: true,
      mergeable_state: "clean",
      changed_files: pullFiles.length,
      body: liveBody,
      user: { login: AGENT, type: "Bot" },
      head: { ref: branch, sha: headSha, repo: { full_name: REPO } },
      base: { ref: "main", sha: ciBaseSha, repo: { full_name: REPO } },
    },
    reviews: [
      {
        id: 7,
        user: { login: APPROVER },
        state: "APPROVED",
        commit_id: headSha,
        submitted_at: "2026-12-04T11:00:00Z",
        ...(options?.reviewBody !== undefined ? { body: options.reviewBody } : {}),
      },
    ],
    baseHead: baseSha,
    runs: [
      {
        id: RUN,
        path: WORKFLOW,
        event: "pull_request",
        status: "completed",
        conclusion: "success",
        run_attempt: 1,
        run_number: 7,
        head_sha: headSha,
        head_branch: branch,
        run_started_at: "2026-12-04T10:00:00Z",
      },
    ],
    jobs: JOBS.map((name, index) => ({
      id: jobIds[index] as number,
      name,
      status: "completed",
      conclusion: "success",
      run_attempt: 1,
      head_sha: headSha,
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
        { id: jobIds[index], name, head_sha: headSha, conclusion: "success", app: { slug: "github-actions" } },
      ]),
    ),
    artifacts: [
      {
        id: 5,
        name: "gates-darwin-arm64",
        expired: false,
        created_at: "2026-12-04T10:20:00Z",
        workflow_run: { id: RUN, head_sha: headSha, head_branch: branch },
      },
      {
        id: 6,
        name: "gates-linux-x64",
        expired: false,
        created_at: "2026-12-04T10:21:00Z",
        workflow_run: { id: RUN, head_sha: headSha, head_branch: branch },
      },
    ],
    receipts: {
      "gates-darwin-arm64": makeCiReceipt({
        leg: "mac",
        branch,
        isTicket,
        baseSha: ciBaseSha,
        headSha,
        mergeSha,
        versionBump: ciVb,
      }),
      "gates-linux-x64": makeCiReceipt({
        leg: "x64",
        branch,
        isTicket,
        baseSha: ciBaseSha,
        headSha,
        mergeSha,
        versionBump: ciVb,
      }),
    },
    commits: { [mergeSha]: { sha: mergeSha, parents: [{ sha: ciBaseSha }, { sha: headSha }] } },
    pullFiles,
    treesBySha: {
      [baseSha]: currentBaseFiles,
      [ciBaseSha]: ciBaseFiles,
      [headSha]: headFiles,
      [mergeSha]: headFiles,
    },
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

function routeForge(forge: ForgeFixture, path: string): unknown {
  const url = new URL(path, "https://api.github.com/");
  const resource = url.pathname.slice(1);
  const prefix = `repos/${REPO}/`;
  if (!resource.startsWith(prefix)) return undefined;
  const rest = resource.slice(prefix.length);
  if (rest === `pulls/${PR}`) return forge.pull;
  if (rest === `pulls/${PR}/reviews`) return forge.reviews;
  if (rest === `issues/${PR}/comments`) return forge.comments ?? [];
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
  if (match) return { jobs: forge.jobs };
  match = /^actions\/runs\/(\d+)\/artifacts$/u.exec(rest);
  if (match) return { artifacts: forge.artifacts };
  match = /^check-runs\/(\d+)$/u.exec(rest);
  if (match) return forge.checkRuns[match[1] as string];
  match = /^git\/commits\/([0-9a-f]{40}|[0-9a-f]{64})$/u.exec(rest);
  if (match && (match[1] as string) in forge.commits) return forge.commits[match[1] as string];
  match = /^git\/trees\/([0-9a-f]{40}|[0-9a-f]{64})$/u.exec(rest);
  if (match) {
    const rev = match[1] as string;
    if (forge.truncatedShas?.has(rev)) return { sha: rev, truncated: true, tree: [] };
    const files = forge.treesBySha[rev];
    if (files) return treeResponse(files, rev);
  }
  if (rest.startsWith("contents/")) {
    const filePath = rest
      .slice("contents/".length)
      .split("/")
      .map((s) => decodeURIComponent(s))
      .join("/");
    if (forge.failingContentPaths?.has(filePath)) return { type: "file", encoding: "invalid", content: "!!!" };
    const ref = url.searchParams.get("ref") ?? "";
    const text = forge.treesBySha[ref]?.[filePath];
    if (text !== undefined) return { type: "file", encoding: "base64", content: encodeBase64(text) };
  }
  return undefined;
}

function fakeForgeHost(forge: ForgeFixture): ExecHost {
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly result: { stdout: string; code: number; stderr?: string };
    constructor(program: string, options: { args: string[] }) {
      this.result = answerCommand(forge, program, options.args);
    }
    spawn() {
      return {
        pid: 1,
        stdout: stream(this.result.stdout),
        stderr: stream(this.result.stderr ?? ""),
        status: Promise.resolve({ code: this.result.code, signal: null }),
        kill() {},
      };
    }
  }
  return { Command: FakeCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" };
}

function answerCommand(
  forge: ForgeFixture,
  program: string,
  args: string[],
): { stdout: string; code: number; stderr?: string } {
  if (program === "git" && args.join(" ") === "rev-parse --git-path superman/receipts") {
    return { stdout: ".git/superman/receipts\n", code: 0 };
  }
  if (program !== "gh") throw new Error(`unexpected ${program} ${args.join(" ")}`);
  if (args[0] === "run" && args[1] === "download") {
    const directory = args[args.indexOf("--dir") + 1] as string;
    const requested: string[] = [];
    for (let index = 0; index < args.length; index++) {
      if (args[index] === "--name" && args[index + 1] !== undefined) requested.push(args[index + 1] as string);
    }
    for (const [name, body] of Object.entries(forge.receipts)) {
      if (requested.length > 0 && !requested.includes(name)) continue;
      mkdirSync(join(directory, name), { recursive: true });
      writeFileSync(join(directory, name, "bootstrap.json"), JSON.stringify(body));
    }
    return { stdout: "", code: 0 };
  }
  if (args[0] !== "api") throw new Error(`unexpected gh ${args.join(" ")}`);
  const path = args.find((argument) => argument.startsWith("repos/")) ?? "";
  const body = routeForge(forge, path);
  if (body === undefined) {
    if (path.includes("/contents/")) return { stdout: "", code: 1, stderr: "gh: Not Found (HTTP 404)\n" };
    return { stdout: "", code: 1 };
  }
  return { stdout: JSON.stringify(args.includes("--slurp") ? [body] : body), code: 0 };
}

async function runMergeReadyOn(forge: ForgeFixture, options?: { reviewer?: string; approvers?: string[] }) {
  const root = mkdtempSync(join(tmpdir(), "superman-mr-vb-"));
  directories.push(root);
  const config = JSON.parse(validConfigRaw) as {
    identity: { approvers: string[]; reviewer?: string };
    paths: { protected: string[] };
  };
  if (options?.reviewer !== undefined) config.identity.reviewer = options.reviewer;
  if (options?.approvers !== undefined) config.identity.approvers = options.approvers;
  config.paths.protected = [
    ...config.paths.protected,
    "plugin.json",
    ".claude-plugin/**",
    ".codex-plugin/**",
    "superman.lock.json",
  ];
  writeFileSync(join(root, "superman.config.json"), JSON.stringify(config));
  return cliRun(["merge-ready", String(PR)], {
    cwd: root,
    host: fakeForgeHost(forge),
    env: { PATH: "/bin" },
    now: () => NOW,
  });
}

describe("merge-ready §9.2 condition 8 — PR-carried version-bump protocol", () => {
  test("passes valid major, minor, patch, and none steps across ticket/*, chore/skills-*, and spec/* and binds mergeReady.versionBump", async () => {
    const ticketCases: readonly [VersionBumpClass, string, string][] = [
      ["major", "1.0.0", "Breaking CLI exit-code change."],
      ["minor", "0.2.0", "Adds PR-carried version-bump protocol."],
      ["patch", "0.1.1", "Fixes version-sync diagnostic formatting."],
      ["none", "0.1.0", "Internal test coverage improvement."],
    ];

    for (const [bumpClass, headVersion, rationale] of ticketCases) {
      const digest = sha256Hex(canonicalJson({ bumpClass, rationale }));
      const forge = buildForgeFixture({
        baseVersion: "0.1.0",
        headVersion,
        liveBody: prBody(bumpClass, rationale),
        ciVersionBump: buildVersionBumpReceiptBlock({
          bumpClass,
          rationale,
          baseVersion: "0.1.0",
          headVersion,
        }),
      });
      const res = await runMergeReadyOn(forge);
      expect(res.code, `${bumpClass}: ${res.stderr}`).toBe(0);
      expect(res.stdout).toContain("checked §9.2 conditions 1–6 and 8");
      expect(res.stdout).toContain(`gh pr merge ${PR} --repo ${REPO} --squash --match-head-commit ${H}`);
      const receipt = JSON.parse(readFileSync(res.receipt ?? "", "utf8"));
      expect(receipt.results).toContainEqual({ gate: "§9.2 condition 8", status: "pass" });
      expect(receipt.mergeReady.versionBump).toEqual({
        bumpClass,
        rationale,
        declarationDigest: digest,
        baseVersion: "0.1.0",
        headVersion,
        expectedHeadVersion: headVersion,
        matches: true,
        derivedSynced: true,
        reviewedDeclarationMatches: true,
      });
    }

    const choreForge = buildForgeFixture({
      branch: "chore/skills-ship-bump",
      baseVersion: "0.1.0",
      headVersion: "0.1.1",
      liveBody: prBody("patch", "Updates shipped ship skill instructions."),
      ciVersionBump: buildVersionBumpReceiptBlock({
        bumpClass: "patch",
        rationale: "Updates shipped ship skill instructions.",
        baseVersion: "0.1.0",
        headVersion: "0.1.1",
      }),
    });
    const choreRes = await runMergeReadyOn(choreForge);
    expect(choreRes.code, choreRes.stderr).toBe(0);

    const specForge = buildForgeFixture({
      branch: "spec/superman-v0-release-rule",
      baseVersion: "0.1.0",
      headVersion: "0.1.0",
      liveBody: prBody("none", "Specification update with zero shipped artifact changes."),
      ciVersionBump: buildVersionBumpReceiptBlock({
        bumpClass: "none",
        rationale: "Specification update with zero shipped artifact changes.",
        baseVersion: "0.1.0",
        headVersion: "0.1.0",
      }),
    });
    const specRes = await runMergeReadyOn(specForge);
    expect(specRes.code, specRes.stderr).toBe(0);
  });

  test("refuses post-approval PR body edits to Version-Bump class or Rationale, missing CI declaration binding, and approval body mismatches", async () => {
    const classEditedAfterCi = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      liveBody: prBody("patch", "Adds PR-carried version-bump protocol."),
      ciVersionBump: buildVersionBumpReceiptBlock({
        bumpClass: "minor",
        rationale: "Adds PR-carried version-bump protocol.",
        baseVersion: "0.1.0",
        headVersion: "0.2.0",
      }),
    });
    const classEditRes = await runMergeReadyOn(classEditedAfterCi);
    expect(classEditRes.code).toBe(1);
    expect(classEditRes.stderr).toContain("condition 8:");
    expect(classEditRes.stdout).not.toContain("gh pr merge");
    const classEditReceipt = JSON.parse(readFileSync(classEditRes.receipt ?? "", "utf8"));
    expect(classEditReceipt.results.find((r: { gate: string }) => r.gate === "§9.2 condition 8")?.status).toBe("fail");
    expect(classEditReceipt.mergeReady.versionBump.reviewedDeclarationMatches).toBe(false);

    const rationaleEditedOnNone = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.1.0",
      liveBody: prBody("none", "Post-approval altered rationale."),
      ciVersionBump: buildVersionBumpReceiptBlock({
        bumpClass: "none",
        rationale: "Reviewed original rationale.",
        baseVersion: "0.1.0",
        headVersion: "0.1.0",
      }),
    });
    const rationaleEditRes = await runMergeReadyOn(rationaleEditedOnNone);
    expect(rationaleEditRes.code).toBe(1);
    expect(rationaleEditRes.stderr).toContain("condition 8:");
    expect(rationaleEditRes.stderr).toContain("differs from CI-evaluated declaration");
    expect(rationaleEditRes.stderr).toMatch(/digest [a-f0-9]{12}\)/u);
    const rationaleReceipt = JSON.parse(readFileSync(rationaleEditRes.receipt ?? "", "utf8"));
    expect(rationaleReceipt.mergeReady.versionBump.reviewedDeclarationMatches).toBe(false);

    const approvalBodyMismatch = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      liveBody: prBody("minor", "Adds PR-carried version-bump protocol."),
      reviewBody: "Approved.\n\nVersion-Bump: none\nRationale: Thought there was no bump.",
    });
    const approvalMismatchRes = await runMergeReadyOn(approvalBodyMismatch);
    expect(approvalMismatchRes.code).toBe(1);
    expect(approvalMismatchRes.stderr).toContain("differs from approved review");
    expect(
      JSON.parse(readFileSync(approvalMismatchRes.receipt ?? "", "utf8")).mergeReady.versionBump
        .reviewedDeclarationMatches,
    ).toBe(false);

    const missingCiBinding = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      ciVersionBump: null,
    });
    const missingBindingRes = await runMergeReadyOn(missingCiBinding);
    expect(missingBindingRes.code).toBe(1);
    expect(missingBindingRes.stderr).toContain("missing versionBump declaration binding");

    const matchingApprovalBody = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      liveBody: prBody("minor", "Adds PR-carried version-bump protocol."),
      reviewBody: "LGTM.\n\nVersion-Bump: minor\nRationale: Adds PR-carried version-bump protocol.",
    });
    expect((await runMergeReadyOn(matchingApprovalBody)).code).toBe(0);

    const invalidApprovalBody = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      liveBody: prBody("minor", "Adds PR-carried version-bump protocol."),
      reviewBody: "Approved.\n\nVersion-Bump: bogus",
    });
    const invalidApprovalRes = await runMergeReadyOn(invalidApprovalBody);
    expect(invalidApprovalRes.code).toBe(1);
    expect(invalidApprovalRes.stderr).toContain("contains an invalid Version-Bump declaration");
    expect(
      JSON.parse(readFileSync(invalidApprovalRes.receipt ?? "", "utf8")).mergeReady.versionBump
        .reviewedDeclarationMatches,
    ).toBe(false);

    const failedCiVb = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      ciVersionBump: buildVersionBumpReceiptBlock({
        bumpClass: "minor",
        rationale: "Adds PR-carried version-bump protocol.",
        baseVersion: "0.1.0",
        headVersion: "0.2.0",
        matches: true,
        derivedSynced: false,
      }),
    });
    const failedCiVbRes = await runMergeReadyOn(failedCiVb);
    expect(failedCiVbRes.code).toBe(1);
    expect(failedCiVbRes.stderr).toContain("did not record a passing synced Version-Bump comparison");
    expect(
      JSON.parse(readFileSync(failedCiVbRes.receipt ?? "", "utf8")).mergeReady.versionBump.reviewedDeclarationMatches,
    ).toBe(false);

    const noG8Scope = buildForgeFixture({ baseVersion: "0.1.0", headVersion: "0.2.0" });
    noG8Scope.receipts["gates-darwin-arm64"].scope = ["G1"];
    noG8Scope.receipts["gates-linux-x64"].scope = ["G1"];
    const noG8Res = await runMergeReadyOn(noG8Scope);
    expect(noG8Res.code).toBe(1);
    expect(noG8Res.stderr).toContain("no G8-scoped CI receipt is available");
    expect(
      JSON.parse(readFileSync(noG8Res.receipt ?? "", "utf8")).mergeReady.versionBump.reviewedDeclarationMatches,
    ).toBe(false);

    const truncatedForge = buildForgeFixture({ baseVersion: "0.1.0", headVersion: "0.2.0" });
    truncatedForge.truncatedShas = new Set([H]);
    const truncatedRes = await runMergeReadyOn(truncatedForge);
    expect(truncatedRes.code).toBe(1);
    expect(truncatedRes.stdout).toContain("checked §9.2 conditions 1–6 and 8");
    expect(truncatedRes.stderr).toContain(
      "condition 8: cannot recompute version-bump transition from truncated forge Git tree",
    );
    const truncatedReceipt = JSON.parse(readFileSync(truncatedRes.receipt ?? "", "utf8"));
    expect(truncatedReceipt.results).toContainEqual({
      gate: "§9.2 condition 8",
      status: "fail",
      reason: "condition 8: cannot recompute version-bump transition from truncated forge Git tree",
    });

    const deletedAfterApproval = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      liveBody: prBody(),
      reviewBody: "LGTM.\n\nVersion-Bump: minor\nRationale: Adds PR-carried version-bump protocol.",
    });
    const deletedRes = await runMergeReadyOn(deletedAfterApproval);
    expect(deletedRes.code).toBe(1);
    expect(deletedRes.stderr).toContain("no valid Version-Bump declaration matching CI-evaluated declaration");
    expect(deletedRes.stderr).toContain("no valid Version-Bump declaration matching approved review");
    const deletedReceipt = JSON.parse(readFileSync(deletedRes.receipt ?? "", "utf8"));
    expect(deletedReceipt.mergeReady.versionBump.reviewedDeclarationMatches).toBe(false);

    for (const missingField of ["bumpClass", "rationale", "declarationDigest"] as const) {
      const partialVb = buildVersionBumpReceiptBlock({
        bumpClass: "minor",
        rationale: "Adds PR-carried version-bump protocol.",
        baseVersion: "0.1.0",
        headVersion: "0.2.0",
      });
      delete partialVb[missingField];
      const partialForge = buildForgeFixture({
        baseVersion: "0.1.0",
        headVersion: "0.2.0",
        ciVersionBump: partialVb,
      });
      const partialRes = await runMergeReadyOn(partialForge);
      expect(partialRes.code, missingField).toBe(1);
      expect(partialRes.stderr).toContain("missing versionBump declaration binding");
    }

    const forgedCiDigest = buildVersionBumpReceiptBlock({
      bumpClass: "minor",
      rationale: "Adds PR-carried version-bump protocol.",
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
    });
    forgedCiDigest.bumpClass = "none";
    const forgedForge = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      ciVersionBump: forgedCiDigest,
    });
    const forgedRes = await runMergeReadyOn(forgedForge);
    expect(forgedRes.code).toBe(1);
    expect(forgedRes.stderr).toContain("inconsistent versionBump declarationDigest");

    for (const missingVersionField of ["baseVersion", "headVersion", "expectedHeadVersion"] as const) {
      const partialVb = buildVersionBumpReceiptBlock({
        bumpClass: "minor",
        rationale: "Adds PR-carried version-bump protocol.",
        baseVersion: "0.1.0",
        headVersion: "0.2.0",
      });
      delete partialVb[missingVersionField];
      const partialForge = buildForgeFixture({
        baseVersion: "0.1.0",
        headVersion: "0.2.0",
        ciVersionBump: partialVb,
      });
      const partialRes = await runMergeReadyOn(partialForge);
      expect(partialRes.code, missingVersionField).toBe(1);
      expect(partialRes.stderr).toContain("is missing base/head version comparison fields");
      expect(
        JSON.parse(readFileSync(partialRes.receipt ?? "", "utf8")).mergeReady.versionBump.reviewedDeclarationMatches,
      ).toBe(false);
    }

    const mismatchedCiBaseVersion = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      ciVersionBump: buildVersionBumpReceiptBlock({
        bumpClass: "minor",
        rationale: "Adds PR-carried version-bump protocol.",
        baseVersion: "0.0.9",
        headVersion: "0.2.0",
        expectedHeadVersion: "0.2.0",
        matches: true,
        derivedSynced: true,
      }),
    });
    const mismatchedCiBaseRes = await runMergeReadyOn(mismatchedCiBaseVersion);
    expect(mismatchedCiBaseRes.code).toBe(1);
    expect(mismatchedCiBaseRes.stderr).toContain('evaluated base version "0.0.9", but current base version is "0.1.0"');
    expect(
      JSON.parse(readFileSync(mismatchedCiBaseRes.receipt ?? "", "utf8")).mergeReady.versionBump
        .reviewedDeclarationMatches,
    ).toBe(false);

    const mismatchedCiHeadVersion = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      ciVersionBump: buildVersionBumpReceiptBlock({
        bumpClass: "minor",
        rationale: "Adds PR-carried version-bump protocol.",
        baseVersion: "0.1.0",
        headVersion: "0.3.0",
        expectedHeadVersion: "0.2.0",
        matches: true,
        derivedSynced: true,
      }),
    });
    const mismatchedCiHeadRes = await runMergeReadyOn(mismatchedCiHeadVersion);
    expect(mismatchedCiHeadRes.code).toBe(1);
    expect(mismatchedCiHeadRes.stderr).toContain('evaluated head version "0.3.0", but current head version is "0.2.0"');
    expect(
      JSON.parse(readFileSync(mismatchedCiHeadRes.receipt ?? "", "utf8")).mergeReady.versionBump
        .reviewedDeclarationMatches,
    ).toBe(false);

    const mismatchedCiExpectedVersion = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      ciVersionBump: buildVersionBumpReceiptBlock({
        bumpClass: "minor",
        rationale: "Adds PR-carried version-bump protocol.",
        baseVersion: "0.1.0",
        headVersion: "0.2.0",
        expectedHeadVersion: "0.9.9",
        matches: true,
        derivedSynced: true,
      }),
    });
    const mismatchedCiExpectedRes = await runMergeReadyOn(mismatchedCiExpectedVersion);
    expect(mismatchedCiExpectedRes.code).toBe(1);
    expect(mismatchedCiExpectedRes.stderr).toContain('recorded expected head version "0.9.9", not "0.2.0"');
    expect(
      JSON.parse(readFileSync(mismatchedCiExpectedRes.receipt ?? "", "utf8")).mergeReady.versionBump
        .reviewedDeclarationMatches,
    ).toBe(false);

    const matchesFalseCiVb = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      ciVersionBump: buildVersionBumpReceiptBlock({
        bumpClass: "minor",
        rationale: "Adds PR-carried version-bump protocol.",
        baseVersion: "0.1.0",
        headVersion: "0.2.0",
        matches: false,
        derivedSynced: true,
      }),
    });
    const matchesFalseRes = await runMergeReadyOn(matchesFalseCiVb);
    expect(matchesFalseRes.code).toBe(1);
    expect(matchesFalseRes.stderr).toContain("did not record a passing synced Version-Bump comparison");
    expect(
      JSON.parse(readFileSync(matchesFalseRes.receipt ?? "", "utf8")).mergeReady.versionBump.reviewedDeclarationMatches,
    ).toBe(false);

    const am25ChoicesQuoteInReview = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      liveBody: prBody("minor", "Adds PR-carried version-bump protocol."),
      reviewBody: [
        "Gate 2 review complete.",
        "",
        "- `Version-Bump:` grammar verified.",
        "1. **Version-Bump:** strict SemVer checked.",
        "",
        "## Agent's choices for review",
        "",
        "1. **Version-Bump:** none on spec PRs.",
        "Version-Bump: none",
        "Rationale: Quoted inside choices section.",
      ].join("\n"),
    });
    const am25Res = await runMergeReadyOn(am25ChoicesQuoteInReview);
    expect(am25Res.code, am25Res.stderr).toBe(0);

    const nonApprovedCommentWithVb = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      liveBody: prBody("minor", "Adds PR-carried version-bump protocol."),
    });
    nonApprovedCommentWithVb.reviews.push({
      id: 8,
      user: { login: APPROVER },
      state: "COMMENTED",
      commit_id: H,
      submitted_at: "2026-12-04T11:05:00Z",
      body: "Version-Bump: bogus",
    });
    expect((await runMergeReadyOn(nonApprovedCommentWithVb)).code).toBe(0);

    const changesRequestedWithVb = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      liveBody: prBody("minor", "Adds PR-carried version-bump protocol."),
    });
    changesRequestedWithVb.reviews = [
      {
        id: 9,
        user: { login: APPROVER },
        state: "CHANGES_REQUESTED",
        commit_id: H,
        submitted_at: "2026-12-04T11:10:00Z",
        body: "Version-Bump: bogus",
      },
    ];
    const changesRequestedRes = await runMergeReadyOn(changesRequestedWithVb);
    expect(changesRequestedRes.code).toBe(1);
    expect(changesRequestedRes.stderr).not.toContain("condition 8: approved review");
    expect(
      JSON.parse(readFileSync(changesRequestedRes.receipt ?? "", "utf8")).mergeReady.versionBump
        .reviewedDeclarationMatches,
    ).toBe(true);

    const noReviewsForge = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      liveBody: prBody("minor", "Adds PR-carried version-bump protocol."),
    });
    noReviewsForge.reviews = [];
    const noReviewsRes = await runMergeReadyOn(noReviewsForge);
    expect(noReviewsRes.code).toBe(1);
    expect(
      JSON.parse(readFileSync(noReviewsRes.receipt ?? "", "utf8")).mergeReady.versionBump.reviewedDeclarationMatches,
    ).toBe(true);

    const missingScopeFieldInCi = buildForgeFixture({ baseVersion: "0.1.0", headVersion: "0.2.0" });
    delete missingScopeFieldInCi.receipts["gates-darwin-arm64"].scope;
    delete missingScopeFieldInCi.receipts["gates-linux-x64"].scope;
    const missingScopeRes = await runMergeReadyOn(missingScopeFieldInCi);
    expect(missingScopeRes.code).toBe(1);
    expect(missingScopeRes.stderr).toContain("condition 8: no G8-scoped CI receipt");
    expect(
      JSON.parse(readFileSync(missingScopeRes.receipt ?? "", "utf8")).mergeReady.versionBump.reviewedDeclarationMatches,
    ).toBe(false);

    const truncatedNullBodyForge = buildForgeFixture({ baseVersion: "0.1.0", headVersion: "0.2.0" });
    truncatedNullBodyForge.pull.body = null;
    truncatedNullBodyForge.truncatedShas = new Set([H]);
    const truncatedNullBodyRes = await runMergeReadyOn(truncatedNullBodyForge);
    expect(truncatedNullBodyRes.code).toBe(1);
    expect(truncatedNullBodyRes.stdout).toContain("checked §9.2 conditions 1–6,");
    expect(truncatedNullBodyRes.stdout).not.toContain("and 8");
    expect(truncatedNullBodyRes.stderr).not.toContain("condition 8:");

    const nullBodyForge = buildForgeFixture({ baseVersion: "0.1.0", headVersion: "0.2.0" });
    nullBodyForge.pull.body = null;
    const nullBodyRes = await runMergeReadyOn(nullBodyForge);
    expect(nullBodyRes.code).toBe(1);
    expect(nullBodyRes.stderr).toContain("condition 8: PR body is missing required Version-Bump");

    const bothHeadAndExpectedUndefined = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      liveBody: prBody(),
      headOverrides: { "plugin.json": "{broken" },
    });
    const bothUndefinedRes = await runMergeReadyOn(bothHeadAndExpectedUndefined);
    expect(bothUndefinedRes.code).toBe(1);
    expect(bothUndefinedRes.stderr).not.toContain('"undefined"');
    const bothUndefinedReceipt = JSON.parse(readFileSync(bothUndefinedRes.receipt ?? "", "utf8"));
    expect(bothUndefinedReceipt.mergeReady.versionBump.matches).toBe(false);

    const brokenBaseForge = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
    });
    brokenBaseForge.treesBySha[B]["plugin.json"] = "{broken";
    const brokenBaseRes = await runMergeReadyOn(brokenBaseForge);
    expect(brokenBaseRes.code).toBe(1);
    expect(brokenBaseRes.stderr).not.toContain('"undefined"');

    const blobFatalForge = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.1.0",
      liveBody: prBody("none", "No bump."),
      ciVersionBump: buildVersionBumpReceiptBlock({
        bumpClass: "none",
        rationale: "No bump.",
        baseVersion: "0.1.0",
        headVersion: "0.1.0",
      }),
    });
    blobFatalForge.failingContentPaths = new Set(["plugin.json"]);
    const blobFatalRes = await runMergeReadyOn(blobFatalForge);
    expect(blobFatalRes.code).toBe(2);
  });

  test("refuses stale-base versions when main moved to a newer version and passes once rebased and recomputed", async () => {
    const movedBaseSha = "d".repeat(40);
    const staleMinor = buildForgeFixture({
      baseSha: movedBaseSha,
      ciBaseSha: B,
      baseVersion: "0.2.0",
      ciBaseVersion: "0.1.0",
      headVersion: "0.2.0",
      liveBody: prBody("minor", "Feature computed against 0.1.0 before main moved to 0.2.0."),
      ciVersionBump: buildVersionBumpReceiptBlock({
        bumpClass: "minor",
        rationale: "Feature computed against 0.1.0 before main moved to 0.2.0.",
        baseVersion: "0.1.0",
        headVersion: "0.2.0",
      }),
    });
    const staleRes = await runMergeReadyOn(staleMinor);
    expect(staleRes.code).toBe(1);
    expect(staleRes.stderr).toContain("condition 8:");
    expect(staleRes.stderr).toContain('expected "0.3.0"');
    const staleReceipt = JSON.parse(readFileSync(staleRes.receipt ?? "", "utf8"));
    expect(staleReceipt.mergeReady.versionBump).toMatchObject({
      bumpClass: "minor",
      baseVersion: "0.2.0",
      headVersion: "0.2.0",
      expectedHeadVersion: "0.3.0",
      matches: false,
    });

    const rebasedHead = "e".repeat(40);
    const rebasedMerge = "f".repeat(40);
    const rationale = "Feature rebased onto 0.2.0 and bumped to 0.3.0.";
    const rebased = buildForgeFixture({
      baseSha: movedBaseSha,
      ciBaseSha: movedBaseSha,
      headSha: rebasedHead,
      mergeSha: rebasedMerge,
      baseVersion: "0.2.0",
      ciBaseVersion: "0.2.0",
      headVersion: "0.3.0",
      liveBody: prBody("minor", rationale),
      ciVersionBump: buildVersionBumpReceiptBlock({
        bumpClass: "minor",
        rationale,
        baseVersion: "0.2.0",
        headVersion: "0.3.0",
      }),
    });
    const rebasedRes = await runMergeReadyOn(rebased);
    expect(rebasedRes.code, rebasedRes.stderr).toBe(0);
    expect(rebasedRes.stdout).toContain(`--match-head-commit ${rebasedHead}`);
  });

  test("refuses one missing/split derived field, wrong class, none with drift, and invalid/missing/duplicate declarations", async () => {
    for (const omitted of DERIVED_RELEASE_VERSION_PATHS) {
      const forge = buildForgeFixture({
        baseVersion: "0.1.0",
        headVersion: "0.2.0",
        headOverrides: { [omitted]: versionFiles("0.1.0")[omitted] },
      });
      const res = await runMergeReadyOn(forge);
      expect(res.code, `split ${omitted}`).toBe(1);
      expect(res.stderr).toContain("condition 8:");
      expect(res.stderr).toContain(omitted);
    }

    const wrongClass = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      liveBody: prBody("major", "Declared major while head bumped minor."),
      ciVersionBump: buildVersionBumpReceiptBlock({
        bumpClass: "major",
        rationale: "Declared major while head bumped minor.",
        baseVersion: "0.1.0",
        headVersion: "0.2.0",
        expectedHeadVersion: "1.0.0",
        matches: false,
      }),
    });
    const wrongClassRes = await runMergeReadyOn(wrongClass);
    expect(wrongClassRes.code).toBe(1);
    expect(wrongClassRes.stderr).toContain("condition 8:");

    for (const driftedPath of ALL_RELEASE_VERSION_PATHS) {
      const noneDrift = buildForgeFixture({
        baseVersion: "0.1.0",
        headVersion: "0.1.0",
        liveBody: prBody("none", "Declared none with version drift."),
        ciVersionBump: buildVersionBumpReceiptBlock({
          bumpClass: "none",
          rationale: "Declared none with version drift.",
          baseVersion: "0.1.0",
          headVersion: "0.1.0",
        }),
        headOverrides: { [driftedPath]: versionFiles("0.1.1")[driftedPath] },
      });
      const driftRes = await runMergeReadyOn(noneDrift);
      expect(driftRes.code, `none drift ${driftedPath}`).toBe(1);
      expect(driftRes.stderr).toContain("condition 8:");
    }

    const badBodies = [
      prBody(),
      prBody("prepatch", "Invalid class."),
      `${prBody("none", "First.")}\n\nVersion-Bump: patch\nRationale: Duplicate.`,
      prBody("none"),
    ];
    for (const badBody of badBodies) {
      const badDeclForge = buildForgeFixture({
        baseVersion: "0.1.0",
        headVersion: "0.1.0",
        liveBody: badBody,
        ciVersionBump: buildVersionBumpReceiptBlock({
          bumpClass: "none",
          rationale: "First.",
          baseVersion: "0.1.0",
          headVersion: "0.1.0",
        }),
      });
      const badRes = await runMergeReadyOn(badDeclForge);
      expect(badRes.code, badBody).toBe(1);
      expect(badRes.stderr).toContain("condition 8:");
    }
  });

  test("composes condition 8 and condition 9 in the scope line and receipt when reviewer is configured", async () => {
    const reviewer = "glenn-the-frog";
    const choices = "## Agent's choices for review\n\nNone.\n";
    const forge = buildForgeFixture({
      baseVersion: "0.1.0",
      headVersion: "0.2.0",
      reviewBody: `Approved.\n\n${choices}`,
    });
    forge.reviews[0].user = { login: reviewer };
    forge.comments = [
      {
        id: 1,
        user: { login: AGENT },
        body: `**Choice record: accepted.**\n\n${choices}`,
        created_at: "2026-12-04T11:01:00Z",
        updated_at: "2026-12-04T11:01:00Z",
      },
    ];
    const res = await runMergeReadyOn(forge, { reviewer, approvers: [APPROVER, reviewer] });
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("checked §9.2 conditions 1–6, 8 and 9,");
    const receipt = JSON.parse(readFileSync(res.receipt ?? "", "utf8"));
    expect(receipt.results).toContainEqual({ gate: "§9.2 condition 8", status: "pass" });
    expect(receipt.results).toContainEqual({ gate: "§9.2 condition 9", status: "pass" });
  });
});
