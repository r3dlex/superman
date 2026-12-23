import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import type { SupermanConfig } from "../../src/config.ts";
import { affectedTestConfig, gitIn } from "./affectedEnv.ts";
import { createGateRepo, type GateRepo, type GateRun, runGate } from "./gateRepo.ts";

export const BOOTSTRAP_POLICY = ".superman/ci/bootstrap.json";
export const TESTED_PRODUCT: Readonly<Record<string, string>> = {
  "src/feature.ts": "export const feature = 1;\n",
  "test/feature.test.ts": "export const covered = true;\n",
};
export const TICKET_13: Readonly<Record<string, string>> = {
  ".scratch/demo/spec.md": "# Demo spec\n",
  ".scratch/demo/issues/13-feature.md":
    "# 13: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
};

const NIGHTLY_GATES = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];

export function stagePolicy(gates: readonly string[], policy: Record<string, unknown> = {}): string {
  const partial = { feedback: "partial", scope: "staged", gates };
  return JSON.stringify({
    stages: {
      "pre-commit": partial,
      "pre-pr": partial,
      ci: partial,
      nightly: { feedback: "full", scope: "full", gates: NIGHTLY_GATES },
    },
    ...policy,
  });
}

export const TOOL_ASSETS = ".superman/ci/tool-assets.json";

export function trivyAssets(status: "accepted" | "candidate"): string {
  const asset = {
    url: "https://github.com/aquasecurity/trivy/releases/download/v0.77.0/trivy.tar.gz",
    sha256: "a".repeat(64),
    status,
    approval: "gate1-preparation.md#64",
  };
  return JSON.stringify({
    trivy: { version: "0.77.0", "linux-x64": asset, "linux-arm64": asset, "darwin-arm64": asset },
  });
}

export function criticalRepo(files: Record<string, string>, tools: Record<string, string> = {}): GateRepo {
  const template = affectedTestConfig({ enabled: false });
  const config = { ...template, gates: { ...template.gates, comments: { enabled: false } } } as SupermanConfig;
  const repo = createGateRepo(config, files, tools);
  onTestFinished(repo.dispose);
  return repo;
}

export function runCiOnMerge(
  repo: GateRepo,
  { head, merge }: { head: string; merge: string },
  args: readonly string[],
): Promise<GateRun> {
  const branch = "ticket/demo-13";
  gitIn(repo.cwd, "checkout", "--quiet", "--detach", merge);
  const eventPath = join(repo.cwd, "node_modules", "event.json");
  writeFileSync(
    eventPath,
    JSON.stringify({
      pull_request: { head: { sha: head, ref: branch }, base: { sha: repo.baseSha }, merge_commit_sha: merge },
    }),
  );
  return runGate(repo, ["ci", ...args], {
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_SHA: merge,
    HEAD_REF: branch,
  });
}
