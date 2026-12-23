import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { run as cliRun } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";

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
const AUDIT_SHA = "d".repeat(40);
const RUN = 4242;
const WORKFLOW = ".github/workflows/superman.yml";
const DAY_MS = 86_400_000;
const ACTIVATED_AT = "2026-11-01T00:00:00.000Z";
const ACTIVATED_MS = Date.parse(ACTIVATED_AT);
const QUALITY_HASH = "9".repeat(64);
const UPDATED_QUALITY_HASH = "7".repeat(64);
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

type Json = Record<string, unknown>;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function encodeBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function validDelegation(evaluatedSha = AUDIT_SHA): Json {
  return {
    canonicalRun: {
      platform: "linux-x64",
      approvedProfileId: "linux-x64-primary",
      canonicalRunId: 8001,
      canonicalAttempt: 1,
      evaluatedSha,
      status: "pass",
    },
    delegatedLegs: [
      {
        platform: "macos-arm64",
        delegatedToPlatform: "linux-x64",
        canonicalRunId: 8001,
        canonicalAttempt: 1,
        evaluatedSha,
        nativeBridgePassed: true,
        boundaryControlsPassed: true,
        boundaryControls: ["path-policy", "runtime-identity"],
        reason: "canonical broad mutation runs on linux-x64",
      },
      {
        platform: "linux-arm64",
        delegatedToPlatform: "linux-x64",
        canonicalRunId: 8001,
        canonicalAttempt: 1,
        evaluatedSha,
        nativeBridgePassed: true,
        boundaryControlsPassed: true,
        boundaryControls: ["path-policy", "runtime-identity"],
        reason: "canonical broad mutation runs on linux-x64",
      },
    ],
  };
}

function makeAcceptedAttempt(id: string, completedAt: string, overrides: Partial<Json> = {}): Json {
  return {
    id,
    sha: AUDIT_SHA,
    completedAt,
    status: "accepted",
    profile: "broad",
    qualityInputsHash: QUALITY_HASH,
    delegation: validDelegation(AUDIT_SHA),
    ...overrides,
  };
}

function baseBootstrap(extra: Json = {}): Json {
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
    delegations: {
      G11: { ci: { "macos-arm64": { delegatedTo: "linux-x64", reason: "G11 runs on linux-x64" } } },
    },
    ...extra,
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

function makeReceipt(leg: "mac" | "x64", branch: string, ticketKind: "behavior" | "knowledge"): Json {
  const isMac = leg === "mac";
  const isTicket = branch.startsWith("ticket/");
  const isKnowledge = isTicket && ticketKind === "knowledge";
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
    results: [
      { gate: "G1", status: "pass" },
      { gate: "G2", status: "pass", evaluatedUnits: 20 },
      { gate: "G3", status: "pass" },
      { gate: "G4", status: "pass" },
      { gate: "G5", status: "pass" },
      isKnowledge ? { gate: "G6", status: "n/a", reason: "knowledge ticket" } : { gate: "G6", status: "pass" },
      { gate: "G7", status: "pass" },
      isTicket ? { gate: "G8", status: "pass" } : { gate: "G8", status: "n/a", reason: "non-ticket PR" },
      !isTicket || isKnowledge
        ? { gate: "G9", status: "n/a", reason: isTicket ? "knowledge ticket" : "non-ticket PR" }
        : { gate: "G9", status: "pass" },
      { gate: "G10", status: "pass" },
      isMac
        ? { gate: "G11", status: "n/a", delegatedTo: "linux-x64", reason: "G11 runs on linux-x64" }
        : { gate: "G11", status: "pass" },
    ],
    verdict: "pass",
    ...(isTicket && !isKnowledge
      ? {
          behaviorReplay: {
            baseSha: B,
            candidateSha: M,
            tests: ["test/auth.test.ts"],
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

type AuditScenario = {
  nowMs: number;
  branch?: string;
  ticketKind?: "behavior" | "knowledge";
  changedFile?: string;
  changedFiles?: string[];
  bootstrapExtra?: Json;
  omitBootstrap?: boolean;
  broadAuditState?: Json | null;
  localBroadAuditState?: Json;
  rawBroadAuditState?: string;
  profilesOverride?: Json | null;
  safetyLedger?: Json;
};

async function runAuditScenario(scenario: AuditScenario) {
  const branch = scenario.branch ?? BRANCH;
  const ticketKind = scenario.ticketKind ?? "behavior";
  const changedFiles = scenario.changedFiles ?? [scenario.changedFile ?? "src/auth.ts"];

  const root = mkdtempSync(join(tmpdir(), "superman-mr-audit-"));
  directories.push(root);
  writeFileSync(join(root, "superman.config.json"), validConfig);
  if (scenario.localBroadAuditState !== undefined) {
    mkdirSync(join(root, ".superman", "ci"), { recursive: true });
    writeFileSync(
      join(root, ".superman", "ci", "broad-audit-state.json"),
      JSON.stringify(scenario.localBroadAuditState),
    );
  }

  const baseFiles: Record<string, string> = {
    ".scratch/superman-v0/spec.md": "# Spec\n",
    ".scratch/superman-v0/issues/38-ticket.md": `# 38\n\n**Status:** ready-for-agent\n\n**Kind:** ${ticketKind}\n`,
    ".superman/ci/tool-assets.json": JSON.stringify(baseToolAssets()),
    "src/auth.ts": "export const auth = 1;\n",
    "src/billing.ts": "export const bill = 1;\n",
    "src/unmapped.ts": "export const u = 1;\n",
    "wiki/guide.md": "# Guide\n",
    "docs/notes.md": "# Notes\n",
    "README.md": "# Readme\n",
  };
  if (!scenario.omitBootstrap) {
    baseFiles[".superman/ci/bootstrap.json"] = JSON.stringify(baseBootstrap(scenario.bootstrapExtra));
  }
  if (scenario.profilesOverride !== null) {
    baseFiles[".superman/ci/execution-profiles.json"] = JSON.stringify(scenario.profilesOverride ?? baseProfiles());
  }
  if (scenario.rawBroadAuditState !== undefined) {
    baseFiles[".superman/ci/broad-audit-state.json"] = scenario.rawBroadAuditState;
  } else if (scenario.broadAuditState !== undefined && scenario.broadAuditState !== null) {
    baseFiles[".superman/ci/broad-audit-state.json"] = JSON.stringify(scenario.broadAuditState);
  }
  if (scenario.safetyLedger) {
    baseFiles[".superman/ci/optimization-safety-ledger.json"] = JSON.stringify(scenario.safetyLedger);
  }
  const headFiles: Record<string, string> = { ...baseFiles };
  for (const file of changedFiles) headFiles[file] = "updated\n";
  const receipts: Record<string, Json> = {
    "gates-darwin-arm64": makeReceipt("mac", branch, ticketKind),
    "gates-linux-x64": makeReceipt("x64", branch, ticketKind),
  };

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
      for (const [name, body] of Object.entries(receipts)) {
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
        changed_files: changedFiles.length,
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
      return wrap(changedFiles.map((filename: string) => ({ filename, status: "modified" })));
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
    if (rest === `git/commits/${M}`) return wrap({ sha: M, parents: [{ sha: B }, { sha: H }] });
    if (rest === `git/trees/${B}`) return wrap(makeTree(baseFiles, B));
    if (rest === `git/trees/${H}`) return wrap(makeTree(headFiles, H));
    if (rest.startsWith("contents/")) {
      const path = rest
        .slice("contents/".length)
        .split("/")
        .map((s) => decodeURIComponent(s))
        .join("/");
      const ref = url.searchParams.get("ref");
      const content = (ref === B ? baseFiles : headFiles)[path];
      if (!content) return { stdout: "", stderr: "gh: Not Found (HTTP 404)\n", code: 1 };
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
  return cliRun(["merge-ready", String(PR)], { cwd: root, host, env: { PATH: "/bin" }, now: () => scenario.nowMs });
}

describe("merge-ready broad mutation-audit consequences", () => {
  test("records explicit n/a before activation and fails closed if activated without broad-audit-state.json", async () => {
    const unactivated = await runAuditScenario({ nowMs: ACTIVATED_MS + 30 * DAY_MS });
    expect(unactivated.stderr).toBe("");
    expect(unactivated.code).toBe(0);
    const receipt = JSON.parse(readFileSync(unactivated.receipt ?? "", "utf8")) as {
      results: { gate: string; status: string; reason?: string }[];
    };
    const ma = receipt.results.find((r: { gate: string }) => r.gate === "§5.4 mutation audit");
    expect(ma?.status).toBe("n/a");
    expect(ma?.reason).toContain("broad-audit");

    const activatedMissing = await runAuditScenario({
      nowMs: ACTIVATED_MS + 1 * DAY_MS,
      bootstrapExtra: { broadAudit: { activated: true, activatedAt: ACTIVATED_AT } },
      broadAuditState: null,
    });
    expect(activatedMissing.code).toBe(1);
    expect(activatedMissing.stderr).toContain("mutation audit:");
  });

  test("14-day clock starts at activation before first acceptance, rejects non-resetting runs, and allows docs-only remediation", async () => {
    const baseState: Json = {
      version: 1,
      kind: "broad-mutation-audit",
      activatedAt: ACTIVATED_AT,
      expectedQualityInputsHash: QUALITY_HASH,
      attempts: [
        {
          id: "failed-1",
          sha: AUDIT_SHA,
          completedAt: new Date(ACTIVATED_MS + 10 * DAY_MS).toISOString(),
          status: "failed",
          profile: "broad",
          qualityInputsHash: QUALITY_HASH,
        },
        {
          id: "partial-2",
          sha: AUDIT_SHA,
          completedAt: new Date(ACTIVATED_MS + 12 * DAY_MS).toISOString(),
          status: "partial",
          profile: "broad",
          qualityInputsHash: QUALITY_HASH,
        },
        {
          id: "unrelated-3",
          sha: AUDIT_SHA,
          completedAt: new Date(ACTIVATED_MS + 13 * DAY_MS).toISOString(),
          status: "unrelated",
          profile: "broad",
          qualityInputsHash: QUALITY_HASH,
        },
      ],
      findings: [],
    };

    const beforeStop = await runAuditScenario({
      nowMs: ACTIVATED_MS + 14 * DAY_MS - 1,
      broadAuditState: baseState,
    });
    expect(beforeStop.stderr).toBe("");
    expect(beforeStop.code).toBe(0);

    const atStop = await runAuditScenario({
      nowMs: ACTIVATED_MS + 14 * DAY_MS,
      broadAuditState: baseState,
    });
    expect(atStop.code).toBe(1);
    expect(atStop.stderr).toContain("mutation audit:");
    expect(atStop.stderr).toContain("14");

    const docsExempt = await runAuditScenario({
      nowMs: ACTIVATED_MS + 20 * DAY_MS,
      ticketKind: "knowledge",
      changedFile: "wiki/guide.md",
      broadAuditState: baseState,
    });
    expect(docsExempt.stderr).toBe("");
    expect(docsExempt.code).toBe(0);
  });

  function boundedCriticalState(): Json {
    const freshAcceptedAt = new Date(ACTIVATED_MS + 10 * DAY_MS).toISOString();
    return {
      version: 1,
      kind: "broad-mutation-audit",
      activatedAt: ACTIVATED_AT,
      expectedQualityInputsHash: QUALITY_HASH,
      contractMap: [
        { contract: "auth", paths: ["src/auth.ts"] },
        { contract: "billing", paths: ["src/billing.ts"] },
      ],
      attempts: [makeAcceptedAttempt("audit-1", freshAcceptedAt)],
      findings: [
        {
          id: "CRIT-1",
          kind: "critical",
          severity: "critical",
          status: "triaged",
          confirmed: true,
          owner: APPROVER,
          openedAt: new Date(ACTIVATED_MS + 10 * DAY_MS).toISOString(),
          triagedAt: new Date(ACTIVATED_MS + 10 * DAY_MS + 3_600_000).toISOString(),
          contracts: ["auth"],
        },
      ],
    };
  }

  test("merge-ready blocks an affected source PR when an unresolved critical finding maps to its contract even with a fresh audit", async () => {
    const affected = await runAuditScenario({
      nowMs: ACTIVATED_MS + 12 * DAY_MS,
      changedFile: "src/auth.ts",
      broadAuditState: boundedCriticalState(),
    });
    expect(affected.code).toBe(1);
    expect(affected.stderr).toContain("CRIT-1");
  });

  test("merge-ready allows a bounded unaffected source PR when an unresolved critical finding maps only to another contract", async () => {
    const unaffected = await runAuditScenario({
      nowMs: ACTIVATED_MS + 12 * DAY_MS,
      changedFile: "src/billing.ts",
      broadAuditState: boundedCriticalState(),
    });
    expect(unaffected.stderr).toBe("");
    expect(unaffected.code).toBe(0);
  });

  test("merge-ready blocks an unmapped source file under unbounded attribution when an unresolved critical exists", async () => {
    const unmapped = await runAuditScenario({
      nowMs: ACTIVATED_MS + 12 * DAY_MS,
      changedFile: "src/unmapped.ts",
      broadAuditState: boundedCriticalState(),
    });
    expect(unmapped.code).toBe(1);
    expect(unmapped.stderr).toContain("CRIT-1");
  });

  test("merge-ready keeps blocking recovery when critical findings are resolved but the last accepted audit is older than 14 days", async () => {
    const resolvedButStale = boundedCriticalState();
    (resolvedButStale.findings as Json[])[0].status = "resolved";
    (resolvedButStale.findings as Json[])[0].resolvedAt = new Date(ACTIVATED_MS + 25 * DAY_MS).toISOString();
    const staleRecovery = await runAuditScenario({
      nowMs: ACTIVATED_MS + 25 * DAY_MS,
      changedFile: "src/auth.ts",
      broadAuditState: resolvedButStale,
    });
    expect(staleRecovery.code).toBe(1);
    expect(staleRecovery.stderr).toContain("14");
  });

  test("merge-ready recovers and passes when both a fresh accepted broad audit and resolved critical findings are present", async () => {
    const recoveredState = boundedCriticalState();
    (recoveredState.findings as Json[])[0].status = "resolved";
    (recoveredState.findings as Json[])[0].resolvedAt = new Date(ACTIVATED_MS + 25 * DAY_MS).toISOString();
    (recoveredState.attempts as Json[]).push(
      makeAcceptedAttempt("audit-2", new Date(ACTIVATED_MS + 24 * DAY_MS).toISOString()),
    );
    const recovered = await runAuditScenario({
      nowMs: ACTIVATED_MS + 25 * DAY_MS,
      changedFile: "src/auth.ts",
      broadAuditState: recoveredState,
    });
    expect(recovered.stderr).toBe("");
    expect(recovered.code).toBe(0);
  });

  test("merge-ready blocks an unresolved broad-audit finding whose owner is not an approver", async () => {
    const monday = "2026-11-02T10:00:00.000Z";
    const badOwner = await runAuditScenario({
      nowMs: Date.parse("2026-11-03T10:00:00.000Z"),
      broadAuditState: {
        version: 1,
        kind: "broad-mutation-audit",
        activatedAt: ACTIVATED_AT,
        expectedQualityInputsHash: QUALITY_HASH,
        attempts: [makeAcceptedAttempt("audit-1", monday)],
        findings: [
          {
            id: "F-OWN",
            kind: "noncritical-regression",
            severity: "noncritical",
            status: "triaged",
            owner: "not-an-approver",
            openedAt: monday,
          },
        ],
      },
    });
    expect(badOwner.code).toBe(1);
    expect(badOwner.stderr).toContain("F-OWN");
  });

  test("merge-ready blocks an open broad-audit finding past its two-working-day triage deadline", async () => {
    const overdueTriage = await runAuditScenario({
      nowMs: Date.parse("2026-11-11T10:00:00.000Z"),
      broadAuditState: {
        version: 1,
        kind: "broad-mutation-audit",
        activatedAt: ACTIVATED_AT,
        expectedQualityInputsHash: QUALITY_HASH,
        attempts: [makeAcceptedAttempt("audit-fri", "2026-11-06T10:00:00.000Z")],
        findings: [
          {
            id: "F-TRIAGE",
            kind: "incomplete-audit",
            severity: "noncritical",
            status: "open",
            owner: APPROVER,
            openedAt: "2026-11-06T10:00:00.000Z",
          },
        ],
      },
    });
    expect(overdueTriage.code).toBe(1);
    expect(overdueTriage.stderr).toContain("F-TRIAGE");
  });

  test("merge-ready blocks more than 14 days after activation when the only accepted audit lacks canonical delegation", async () => {
    const missingDelegationAttempt = makeAcceptedAttempt("audit-nodel", "2026-11-18T00:00:00.000Z");
    delete missingDelegationAttempt.delegation;
    const missingDelegation = await runAuditScenario({
      nowMs: Date.parse("2026-11-19T00:00:00.000Z"),
      broadAuditState: {
        version: 1,
        kind: "broad-mutation-audit",
        activatedAt: ACTIVATED_AT,
        expectedQualityInputsHash: QUALITY_HASH,
        attempts: [missingDelegationAttempt],
        findings: [],
      },
    });
    expect(missingDelegation.code).toBe(1);
    expect(missingDelegation.stderr).toContain("delegation");
  });

  test("merge-ready blocks when canonical delegation records a failed native bridge", async () => {
    const badDel = validDelegation(AUDIT_SHA);
    ((badDel.delegatedLegs as Json[])[0] as Json).nativeBridgePassed = false;
    const failedDelegation = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      broadAuditState: {
        version: 1,
        kind: "broad-mutation-audit",
        activatedAt: ACTIVATED_AT,
        expectedQualityInputsHash: QUALITY_HASH,
        attempts: [makeAcceptedAttempt("audit-baddel", "2026-11-04T00:00:00.000Z", { delegation: badDel })],
        findings: [],
      },
    });
    expect(failedDelegation.code).toBe(1);
    expect(failedDelegation.stderr).toContain("native bridge");
  });

  test("merge-ready rejects an optimization-safety ledger attempting to substitute for broad-audit state", async () => {
    const safetyLedgerAttempt = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      broadAuditState: {
        version: 1,
        kind: "optimization-safety-ledger",
        activatedAt: ACTIVATED_AT,
        attempts: [],
        findings: [],
      },
    });
    expect(safetyLedgerAttempt.code).toBe(1);
    expect(safetyLedgerAttempt.stderr).toContain("optimization-safety");
  });

  test("merge-ready ignores a separate unrelated optimization-safety-ledger.json file during a clean broad-audit pass", async () => {
    const separateLedger = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      broadAuditState: {
        version: 1,
        kind: "broad-mutation-audit",
        activatedAt: ACTIVATED_AT,
        expectedQualityInputsHash: QUALITY_HASH,
        attempts: [makeAcceptedAttempt("audit-clean", "2026-11-04T00:00:00.000Z")],
        findings: [],
      },
      safetyLedger: { kind: "optimization-safety-ledger", status: "blocked", ticket: 23 },
    });
    expect(separateLedger.stderr).toBe("");
    expect(separateLedger.code).toBe(0);
  });

  test("merge-ready exempts a chore/wiki docs PR during an active 14-day mutation-audit stop", async () => {
    const wikiExempt = await runAuditScenario({
      nowMs: ACTIVATED_MS + 20 * DAY_MS,
      branch: "chore/wiki-refresh",
      changedFile: "wiki/guide.md",
      broadAuditState: {
        version: 1,
        kind: "broad-mutation-audit",
        activatedAt: ACTIVATED_AT,
        attempts: [],
        findings: [],
      },
    });
    expect(wikiExempt.stderr).toBe("");
    expect(wikiExempt.code).toBe(0);
  });

  test("merge-ready passes when approvedCanonicalProfiles lists an execution-profiles.json profile beside an unknown one and a changed platform classification carries refreshed delegation proof", async () => {
    const explicitProfileOk = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      broadAuditState: {
        version: 1,
        kind: "broad-mutation-audit",
        activatedAt: ACTIVATED_AT,
        expectedQualityInputsHash: QUALITY_HASH,
        approvedCanonicalProfiles: ["linux-x64-primary", "not-in-policy"],
        attempts: [
          makeAcceptedAttempt("audit-refreshed", "2026-11-04T00:00:00.000Z", {
            delegation: {
              ...validDelegation(AUDIT_SHA),
              platformClassificationChanged: true,
              delegationProofRefreshed: true,
            },
          }),
        ],
        findings: [],
      },
    });
    expect(explicitProfileOk.stderr).toBe("");
    expect(explicitProfileOk.code).toBe(0);
  });

  test("merge-ready rejects an invalid broad-audit-state.json version or activatedAt, an activatedAt that disagrees with bootstrap.json, and invalid contractMap, attempts, findings, and contracts lists", async () => {
    const badVersionAndActivated = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      broadAuditState: { version: 2, kind: "wrong", activatedAt: "not-a-date", attempts: [], findings: [] },
    });
    expect(badVersionAndActivated.code).toBe(1);
    expect(badVersionAndActivated.stderr).toContain("version 1");
    expect(badVersionAndActivated.stderr).toContain("activatedAt");

    const mismatchActivated = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      bootstrapExtra: { broadAudit: { activated: true, activatedAt: "2026-10-01T00:00:00.000Z" } },
      broadAuditState: {
        version: 1,
        activatedAt: ACTIVATED_AT,
        attempts: "not-array",
        findings: "not-array",
        contractMap: "not-array",
      },
    });
    expect(mismatchActivated.code).toBe(1);
    expect(mismatchActivated.stderr).toContain("disagrees with bootstrap.json");
    expect(mismatchActivated.stderr).toContain("attempts must be an array");
    expect(mismatchActivated.stderr).toContain("findings must be an array");
    expect(mismatchActivated.stderr).toContain("contractMap must be an array");

    const badEntries = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      broadAuditState: {
        version: 1,
        activatedAt: ACTIVATED_AT,
        contractMap: [{ contract: "", paths: [] }],
        attempts: [
          { id: "bad-attempt" },
          makeAcceptedAttempt("bad-legs", "2026-11-04T00:00:00.000Z", {
            delegation: { canonicalRun: { platform: "linux-x64" }, delegatedLegs: [{ platform: "bad" }] },
          }),
        ],
        findings: [
          { id: "bad-finding" },
          {
            id: "bad-contracts",
            kind: "critical",
            severity: "critical",
            status: "open",
            openedAt: "2026-11-04T00:00:00.000Z",
            contracts: [123],
          },
        ],
      },
    });
    expect(badEntries.code).toBe(1);
    expect(badEntries.stderr).toContain("contractMap contains an invalid entry");
    expect(badEntries.stderr).toContain("invalid attempt entry");
    expect(badEntries.stderr).toContain("invalid finding entry");
    expect(badEntries.stderr).toContain("invalid contracts list");
  });

  function expiredBroadAuditState(): Json {
    return {
      version: 1,
      kind: "broad-mutation-audit",
      activatedAt: ACTIVATED_AT,
      attempts: [],
      findings: [],
    };
  }

  test("merge-ready exempts a spec PR touching only Markdown spec docs during a 14-day stop", async () => {
    const specDocsOnly = await runAuditScenario({
      nowMs: ACTIVATED_MS + 20 * DAY_MS,
      branch: "spec/superman-v0",
      changedFiles: [".scratch/superman-v0/spec.md"],
      broadAuditState: expiredBroadAuditState(),
    });
    expect(specDocsOnly.stderr).toBe("");
    expect(specDocsOnly.code).toBe(0);
  });

  test("merge-ready blocks a chore/skills PR touching a skill Markdown file during a 14-day stop", async () => {
    const skillsBlocked = await runAuditScenario({
      nowMs: ACTIVATED_MS + 20 * DAY_MS,
      branch: "chore/skills-sync",
      changedFiles: ["skills/my-skill.md"],
      broadAuditState: expiredBroadAuditState(),
    });
    expect(skillsBlocked.code).toBe(1);
    expect(skillsBlocked.stderr).toContain("14-calendar-day");
  });

  test("merge-ready blocks a ticket PR mixing docs and source files during a 14-day stop", async () => {
    const mixedBlocked = await runAuditScenario({
      nowMs: ACTIVATED_MS + 20 * DAY_MS,
      changedFiles: ["README.md", "src/auth.ts"],
      broadAuditState: expiredBroadAuditState(),
    });
    expect(mixedBlocked.code).toBe(1);
    expect(mixedBlocked.stderr).toContain("14-calendar-day");
  });

  test("merge-ready blocks a PR with empty changedFiles as unbounded when a contract-scoped critical exists", async () => {
    const emptyFilesContractBlocked = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      changedFiles: [],
      broadAuditState: {
        version: 1,
        kind: "broad-mutation-audit",
        activatedAt: ACTIVATED_AT,
        expectedQualityInputsHash: QUALITY_HASH,
        contractMap: [{ contract: "auth", paths: ["src/auth.ts"] }],
        attempts: [makeAcceptedAttempt("a1", "2026-11-04T00:00:00.000Z")],
        findings: [
          {
            id: "F-AUTH",
            kind: "critical",
            severity: "critical",
            status: "triaged",
            owner: APPROVER,
            openedAt: "2026-11-04T00:00:00.000Z",
            confirmed: true,
            contracts: ["auth"],
          },
        ],
      },
    });
    expect(emptyFilesContractBlocked.code).toBe(1);
    expect(emptyFilesContractBlocked.stderr).toContain("F-AUTH");
  });

  test("merge-ready blocks a ticket PR with zero changed files during a 14-day stop", async () => {
    const emptyFilesBlocked = await runAuditScenario({
      nowMs: ACTIVATED_MS + 20 * DAY_MS,
      changedFiles: [],
      broadAuditState: expiredBroadAuditState(),
    });
    expect(emptyFilesBlocked.code).toBe(1);
    expect(emptyFilesBlocked.stderr).toContain("14-calendar-day");
  });

  test("merge-ready does not treat a branch ending in chore/wiki- as a chore/wiki docs exemption", async () => {
    const unknownBranch = await runAuditScenario({
      nowMs: ACTIVATED_MS + 20 * DAY_MS,
      branch: "feature/chore/wiki-",
      changedFiles: ["src/auth.ts"],
      broadAuditState: expiredBroadAuditState(),
    });
    expect(unknownBranch.code).toBe(1);
    expect(unknownBranch.stderr).toContain("mutation audit:");
  });

  test("merge-ready passes a ticket PR touching docs plus an unaffected bounded source file and records explicit mutation-audit pass and fail results in receipts", async () => {
    const mixedUnaffected = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      changedFiles: ["README.md", "src/billing.ts"],
      broadAuditState: {
        version: 1,
        kind: "broad-mutation-audit",
        activatedAt: ACTIVATED_AT,
        expectedQualityInputsHash: QUALITY_HASH,
        contractMap: [
          { contract: "auth", paths: ["src/auth.ts"] },
          { contract: "billing", paths: ["src/billing.ts"] },
        ],
        attempts: [makeAcceptedAttempt("a1", "2026-11-04T00:00:00.000Z")],
        findings: [
          {
            id: "F-AUTH",
            kind: "critical",
            severity: "critical",
            status: "triaged",
            owner: APPROVER,
            openedAt: "2026-11-04T00:00:00.000Z",
            confirmed: true,
            contracts: ["auth"],
          },
        ],
      },
    });
    expect(mixedUnaffected.stderr).toBe("");
    expect(mixedUnaffected.code).toBe(0);
    const passReceipt = JSON.parse(readFileSync(mixedUnaffected.receipt ?? "", "utf8")) as Json;
    expect(passReceipt.results).toContainEqual({ gate: "§5.4 mutation audit", status: "pass" });

    const mixedBlocked = await runAuditScenario({
      nowMs: ACTIVATED_MS + 20 * DAY_MS,
      changedFiles: ["README.md", "src/auth.ts"],
      broadAuditState: expiredBroadAuditState(),
    });
    const failReceipt = JSON.parse(readFileSync(mixedBlocked.receipt ?? "", "utf8")) as Json;
    expect(failReceipt.results).toContainEqual(
      expect.objectContaining({
        gate: "§5.4 mutation audit",
        status: "fail",
      }),
    );
  });

  test("merge-ready requires broad-audit-state.json when bootstrap sets activatedAt alone without activated true", async () => {
    const activatedAtOnly = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      bootstrapExtra: { broadAudit: { activatedAt: ACTIVATED_AT } },
      broadAuditState: null,
    });
    expect(activatedAtOnly.code).toBe(1);
    expect(activatedAtOnly.stderr).toContain("broad-audit-state.json is missing");
  });

  test("merge-ready requires broad-audit-state.json when bootstrap sets activated true alone without activatedAt", async () => {
    const activatedFlagOnly = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      bootstrapExtra: { broadAudit: { activated: true } },
      broadAuditState: null,
    });
    expect(activatedFlagOnly.code).toBe(1);
    expect(activatedFlagOnly.stderr).toContain("broad-audit-state.json is missing");
  });

  test("merge-ready applies bootstrap expectedQualityInputsHash fallback when bootstrap and state activatedAt match", async () => {
    const matchingBootstrapHashMismatch = await runAuditScenario({
      nowMs: Date.parse("2026-11-20T00:00:00.000Z"),
      bootstrapExtra: {
        broadAudit: { activated: true, activatedAt: ACTIVATED_AT, expectedQualityInputsHash: "8".repeat(64) },
      },
      broadAuditState: {
        version: 1,
        activatedAt: ACTIVATED_AT,
        attempts: [makeAcceptedAttempt("wrong-hash", "2026-11-18T00:00:00.000Z")],
        findings: [],
      },
    });
    expect(matchingBootstrapHashMismatch.code).toBe(1);
    expect(matchingBootstrapHashMismatch.stderr).toContain("14-calendar-day");
    expect(matchingBootstrapHashMismatch.stderr).not.toContain("disagrees with bootstrap.json");
  });

  test("merge-ready handles absent bootstrap.json without crashing during mutation-audit evaluation", async () => {
    const noBootstrapAudit = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      omitBootstrap: true,
      broadAuditState: null,
    });
    expect(noBootstrapAudit.code).toBe(1);
    expect(noBootstrapAudit.stderr).toContain("bootstrap.json is missing");
  });

  test("merge-ready reports missing delegation evidence without throwing when delegatedLegs entries are null or lack boundaryControls", async () => {
    const badDelegatedLegShape = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      broadAuditState: {
        version: 1,
        activatedAt: ACTIVATED_AT,
        attempts: [
          makeAcceptedAttempt("a-badleg", "2026-11-04T00:00:00.000Z", {
            delegation: {
              canonicalRun: validDelegation(AUDIT_SHA).canonicalRun,
              delegatedLegs: [null, { platform: "macos-arm64", delegatedToPlatform: "linux-x64" }],
            },
          }),
        ],
        findings: [],
      },
    });
    expect(badDelegatedLegShape.code).toBe(1);
    expect(badDelegatedLegShape.stderr).toContain("missing delegation evidence for macos-arm64");
  });

  test("merge-ready fails with a mutation-audit finding when broad-audit-state.json is malformed JSON", async () => {
    const malformedJson = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      rawBroadAuditState: "{not-json",
    });
    expect(malformedJson.code).toBe(1);
    expect(malformedJson.stderr).toContain("mutation audit:");
  });

  test("merge-ready rejects broad-audit state carrying optimization-safety ledgerKind or contract markers", async () => {
    for (const marker of [{ ledgerKind: "optimization-safety" }, { contract: "ticket-23" }]) {
      const res = await runAuditScenario({
        nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
        broadAuditState: { version: 1, activatedAt: ACTIVATED_AT, attempts: [], findings: [], ...marker },
      });
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("optimization-safety");
    }
  });

  test("merge-ready rejects broad-audit state with invalid version alone or invalid kind alone", async () => {
    const badVerOnly = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      broadAuditState: {
        version: 2,
        kind: "broad-mutation-audit",
        activatedAt: ACTIVATED_AT,
        attempts: [makeAcceptedAttempt("a1", "2026-11-04T00:00:00.000Z")],
        findings: [],
      },
    });
    expect(badVerOnly.code).toBe(1);
    expect(badVerOnly.stderr).toContain("version 1");

    const badKindOnly = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      broadAuditState: {
        version: 1,
        kind: "other",
        activatedAt: ACTIVATED_AT,
        attempts: [makeAcceptedAttempt("a1", "2026-11-04T00:00:00.000Z")],
        findings: [],
      },
    });
    expect(badKindOnly.code).toBe(1);
    expect(badKindOnly.stderr).toContain("broad-mutation-audit");
  });

  test("merge-ready rejects numeric activatedAt values rather than coercing them through Date.parse", async () => {
    const numericActivatedAt = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      broadAuditState: { version: 1, activatedAt: 2026, attempts: [], findings: [] },
    });
    expect(numericActivatedAt.code).toBe(1);
    expect(numericActivatedAt.stderr).toContain("activatedAt");
  });

  test("merge-ready rejects non-linux-x64 canonical broad-mutation profiles and handles missing or null profiles", async () => {
    const macProfileCanonical = validDelegation(AUDIT_SHA);
    (macProfileCanonical.canonicalRun as Json).approvedProfileId = "mac-arm64-primary";
    const nonX64Canonical = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      broadAuditState: {
        version: 1,
        activatedAt: ACTIVATED_AT,
        attempts: [makeAcceptedAttempt("a-mac", "2026-11-04T00:00:00.000Z", { delegation: macProfileCanonical })],
        findings: [],
      },
    });
    expect(nonX64Canonical.code).toBe(1);
    expect(nonX64Canonical.stderr).toContain("not an approved linux-x64 profile");

    const missingProfiles = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      profilesOverride: null,
      broadAuditState: {
        version: 1,
        activatedAt: ACTIVATED_AT,
        attempts: [makeAcceptedAttempt("a-noprof", "2026-11-04T00:00:00.000Z")],
        findings: [],
      },
    });
    expect(missingProfiles.code).toBe(1);
    expect(missingProfiles.stderr).toContain("not an approved linux-x64 profile");

    const nullProfileEntry = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      profilesOverride: { version: 1, profiles: [null, ...(baseProfiles().profiles as unknown[])] },
      broadAuditState: {
        version: 1,
        activatedAt: ACTIVATED_AT,
        attempts: [makeAcceptedAttempt("a-ok", "2026-11-04T00:00:00.000Z")],
        findings: [],
      },
    });
    expect(nullProfileEntry.stderr).toContain("without id");
  });

  test("merge-ready blocks when platformClassificationChanged is true without delegationProofRefreshed", async () => {
    const staleClassification = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      broadAuditState: {
        version: 1,
        activatedAt: ACTIVATED_AT,
        attempts: [
          makeAcceptedAttempt("a-stale", "2026-11-04T00:00:00.000Z", {
            delegation: {
              ...validDelegation(AUDIT_SHA),
              platformClassificationChanged: true,
              delegationProofRefreshed: false,
            },
          }),
        ],
        findings: [],
      },
    });
    expect(staleClassification.code).toBe(1);
    expect(staleClassification.stderr).toContain("platform classification invalidated");
  });

  function validAcceptedAttempt(): Json {
    return makeAcceptedAttempt("ok-1", "2026-11-04T00:00:00.000Z");
  }

  function unconfirmedCriticalFinding(): Json {
    return {
      id: "F-1",
      kind: "critical",
      severity: "critical",
      status: "triaged",
      owner: APPROVER,
      openedAt: "2026-11-04T00:00:00.000Z",
      confirmed: false,
    };
  }

  test("merge-ready rejects invalid attempt, finding, and contractMap field entries individually", async () => {
    const validAttempt = validAcceptedAttempt();
    const badAttemptCases: [string, unknown][] = [
      ["null attempt", null],
      ["missing id", { ...validAttempt, id: "" }],
      ["missing sha", { ...validAttempt, sha: "" }],
      ["bad sha", { ...validAttempt, sha: "short" }],
      ["bad completedAt", { ...validAttempt, completedAt: "nope" }],
      ["bad status", { ...validAttempt, status: "bogus" }],
      ["missing profile", { ...validAttempt, profile: "" }],
      ["missing qualityInputsHash", { ...validAttempt, qualityInputsHash: "" }],
      ["non-hex qualityInputsHash", { ...validAttempt, qualityInputsHash: "not-hex" }],
    ];
    for (const [label, attempt] of badAttemptCases) {
      const res = await runAuditScenario({
        nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
        broadAuditState: { version: 1, activatedAt: ACTIVATED_AT, attempts: [attempt], findings: [] },
      });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain("invalid attempt entry");
    }

    const validFinding = unconfirmedCriticalFinding();
    const badFindingCases: [string, unknown][] = [
      ["null finding", null],
      ["missing id", { ...validFinding, id: "" }],
      ["bad kind", { ...validFinding, kind: "bogus" }],
      ["bad severity", { ...validFinding, severity: "bogus" }],
      ["bad status", { ...validFinding, status: "bogus" }],
      ["bad openedAt", { ...validFinding, openedAt: "nope" }],
    ];
    for (const [label, finding] of badFindingCases) {
      const res = await runAuditScenario({
        nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
        broadAuditState: { version: 1, activatedAt: ACTIVATED_AT, attempts: [validAttempt], findings: [finding] },
      });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain("invalid finding entry");
    }

    const badMapCases: [string, unknown][] = [
      ["null map entry", null],
      ["empty contract", { contract: "", paths: ["src/auth.ts"] }],
      ["empty paths", { contract: "auth", paths: [] }],
    ];
    for (const [label, entry] of badMapCases) {
      const res = await runAuditScenario({
        nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
        broadAuditState: {
          version: 1,
          activatedAt: ACTIVATED_AT,
          attempts: [validAttempt],
          findings: [],
          contractMap: [entry],
        },
      });
      expect(res.code, label).toBe(1);
      expect(res.stderr, label).toContain("contractMap contains an invalid entry");
    }
  });

  test("merge-ready does not block source PRs on an unconfirmed critical finding", async () => {
    const validAttempt = validAcceptedAttempt();
    const validFinding = unconfirmedCriticalFinding();
    const unconfirmed = await runAuditScenario({
      nowMs: Date.parse("2026-11-05T00:00:00.000Z"),
      broadAuditState: { version: 1, activatedAt: ACTIVATED_AT, attempts: [validAttempt], findings: [validFinding] },
    });
    expect(unconfirmed.stderr).toBe("");
    expect(unconfirmed.code).toBe(0);
  });

  function attemptWithOutdatedQualityHash(): Json {
    return makeAcceptedAttempt("run-old-hash", "2026-11-05T00:00:00.000Z", { qualityInputsHash: QUALITY_HASH });
  }

  test("merge-ready rejects stale broad-audit-state expectedQualityInputsHash when bootstrap.json updated expectedQualityInputsHash", async () => {
    const hashConflict = await runAuditScenario({
      nowMs: Date.parse("2026-11-06T00:00:00.000Z"),
      bootstrapExtra: {
        broadAudit: { activated: true, activatedAt: ACTIVATED_AT, expectedQualityInputsHash: UPDATED_QUALITY_HASH },
      },
      broadAuditState: {
        version: 1,
        kind: "broad-mutation-audit",
        activatedAt: ACTIVATED_AT,
        expectedQualityInputsHash: QUALITY_HASH,
        attempts: [attemptWithOutdatedQualityHash()],
        findings: [],
      },
    });
    expect(hashConflict.code).toBe(1);
    expect(hashConflict.stderr).toContain("expectedQualityInputsHash disagrees with bootstrap.json");
  });

  test("merge-ready enforces bootstrap expectedQualityInputsHash when broad-audit-state omits it and blocks stale attempts after 14 days", async () => {
    const bootstrapOnlyHash = await runAuditScenario({
      nowMs: ACTIVATED_MS + 15 * DAY_MS,
      bootstrapExtra: {
        broadAudit: { activated: true, activatedAt: ACTIVATED_AT, expectedQualityInputsHash: UPDATED_QUALITY_HASH },
      },
      broadAuditState: {
        version: 1,
        kind: "broad-mutation-audit",
        activatedAt: ACTIVATED_AT,
        attempts: [attemptWithOutdatedQualityHash()],
        findings: [],
      },
    });
    expect(bootstrapOnlyHash.code).toBe(1);
    expect(bootstrapOnlyHash.stderr).toContain("mutation audit:");
    expect(bootstrapOnlyHash.stderr).not.toContain("expectedQualityInputsHash disagrees");
  });

  test("merge-ready passes when bootstrap and broad-audit-state expectedQualityInputsHash match the accepted attempt", async () => {
    const hashMatch = await runAuditScenario({
      nowMs: ACTIVATED_MS + 15 * DAY_MS,
      bootstrapExtra: {
        broadAudit: { activated: true, activatedAt: ACTIVATED_AT, expectedQualityInputsHash: UPDATED_QUALITY_HASH },
      },
      broadAuditState: {
        version: 1,
        kind: "broad-mutation-audit",
        activatedAt: ACTIVATED_AT,
        expectedQualityInputsHash: UPDATED_QUALITY_HASH,
        attempts: [
          makeAcceptedAttempt("run-new-hash", "2026-11-12T00:00:00.000Z", { qualityInputsHash: UPDATED_QUALITY_HASH }),
        ],
        findings: [],
      },
    });
    expect(hashMatch.stderr).toBe("");
    expect(hashMatch.code).toBe(0);
  });

  test("merge-ready never falls back to a local cwd broad-audit-state.json when the forge returns HTTP 404", async () => {
    const localStateIgnored = await runAuditScenario({
      nowMs: Date.parse("2026-11-06T00:00:00.000Z"),
      bootstrapExtra: { broadAudit: { activated: true, activatedAt: ACTIVATED_AT } },
      broadAuditState: null,
      localBroadAuditState: {
        version: 1,
        kind: "broad-mutation-audit",
        activatedAt: ACTIVATED_AT,
        attempts: [attemptWithOutdatedQualityHash()],
        findings: [],
      },
    });
    expect(localStateIgnored.code).toBe(1);
    expect(localStateIgnored.stderr).toContain(".superman/ci/broad-audit-state.json is missing");
  });
});
