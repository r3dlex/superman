import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { executeStageG6, normalizedPolicyText } from "../src/gates/stageMutation.ts";
import { responderHost } from "./support/execHost.ts";

const BOOTSTRAP_PATH = ".superman/ci/bootstrap.json";
const STRYKER_PATH = "stryker.config.json";
const FIXED_NOW = () => new Date("2026-12-15T06:00:00.000Z");

const REPO_ROOT = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
}).trim();

const HEAD_SHA = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: REPO_ROOT,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
}).trim();

const TRACKED_FILES = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", "HEAD"], {
  cwd: REPO_ROOT,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
})
  .split("\0")
  .filter(Boolean);

const BOOTSTRAP_POLICY = JSON.parse(readFileSync(join(REPO_ROOT, BOOTSTRAP_PATH), "utf8")) as {
  tools: Record<string, string>;
  policyInputs: string[];
  quality: {
    duplication: { corpus: string };
    mutation: {
      scope: string[];
      pullRequestScope?: string[];
      pullRequestSelection?: "changed-hunks" | "risk-affected";
      budget?: number;
      concurrency?: number;
      critical: { id: string; module: string; case: string; runner: "vitest" | "node-test" }[];
    };
  };
};

const { host: REPO_HOST } = responderHost(
  [
    [
      ({ args }) => args.includes("vitest"),
      ({ args }) => {
        const outIdx = args.indexOf("--outputFile");
        if (outIdx >= 0) {
          writeFileSync(
            args[outIdx + 1],
            JSON.stringify({
              success: true,
              numTotalTests: 1,
              numPassedTests: 1,
              numFailedTests: 0,
              numPendingTests: 0,
            }),
          );
        }
        return { stdout: "" };
      },
    ],
  ],
  REPO_ROOT,
);

function runIdentityCheck(overrideBlob?: (path: string) => string | undefined) {
  return executeStageG6({
    stage: "ci",
    root: REPO_ROOT,
    scanRoot: REPO_ROOT,
    leg: "linux-x64",
    branch: "ticket/superman-v0-68",
    baseSha: HEAD_SHA,
    headSha: HEAD_SHA,
    testedMergeSha: HEAD_SHA,
    evaluatedSha: HEAD_SHA,
    baseFiles: TRACKED_FILES,
    candidateFiles: TRACKED_FILES,
    changedFiles: [],
    policyInputs: BOOTSTRAP_POLICY.policyInputs,
    hasDeclaredPolicyInputs: true,
    duplicationCorpus: BOOTSTRAP_POLICY.quality.duplication.corpus,
    tools: BOOTSTRAP_POLICY.tools,
    mutationPolicy: BOOTSTRAP_POLICY.quality.mutation,
    gateDeclarations: [
      { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "no changed product mutation scope" },
    ],
    host: REPO_HOST,
    env: {},
    now: FIXED_NOW,
    readGitBlob: async (sha, path) => {
      const overridden = overrideBlob?.(path);
      if (overridden !== undefined) return overridden;
      try {
        return execFileSync("git", ["show", `${sha}:${path}`], {
          cwd: REPO_ROOT,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch {
        return undefined;
      }
    },
    readUnifiedDiff: async () => "",
  });
}

describe("quality measurement identity throughput knob canonicalization", () => {
  test("normalizedPolicyText maps bootstrap concurrency to canonical 4 even when base already holds 8", () => {
    const raised = '{"quality":{"mutation":{"concurrency":8,"budget":40}}}';
    expect(normalizedPolicyText(BOOTSTRAP_PATH, raised, raised)).toBe(
      '{"quality":{"mutation":{"concurrency":4,"budget":40}}}',
    );
    expect(normalizedPolicyText(BOOTSTRAP_PATH, raised, undefined)).toBe(
      '{"quality":{"mutation":{"concurrency":4,"budget":40}}}',
    );
    expect(normalizedPolicyText(BOOTSTRAP_PATH, '{"quality":{"mutation":{"concurrency"\t:\n16,"budget":40}}}')).toBe(
      '{"quality":{"mutation":{"concurrency"\t:\n4,"budget":40}}}',
    );
  });

  test("normalizedPolicyText maps stryker timeoutFactor to canonical 2 even when base already holds 4", () => {
    const raised = '{"timeoutFactor":4,"timeoutMS":10000}';
    expect(normalizedPolicyText(STRYKER_PATH, raised, raised)).toBe('{"timeoutFactor":2,"timeoutMS":10000}');
    expect(normalizedPolicyText(STRYKER_PATH, raised, undefined)).toBe('{"timeoutFactor":2,"timeoutMS":10000}');
    expect(normalizedPolicyText(STRYKER_PATH, '{"timeoutFactor" : 3.75}')).toBe('{"timeoutFactor" : 2}');
  });

  test("normalizedPolicyText leaves unrelated, malformed, duplicate, and mismatched candidate text untouched", () => {
    const sample = '{"quality":{"mutation":{"concurrency":8}}}';
    expect(normalizedPolicyText("other.json", sample)).toBe(sample);
    expect(normalizedPolicyText(BOOTSTRAP_PATH, "{broken")).toBe("{broken");
    expect(normalizedPolicyText(BOOTSTRAP_PATH, '{"quality":{"mutation":{"concurrency":"8"}}}')).toBe(
      '{"quality":{"mutation":{"concurrency":"8"}}}',
    );
    expect(normalizedPolicyText(BOOTSTRAP_PATH, '{"quality":{"mutation":{"concurrency":1e3}}}')).toBe(
      '{"quality":{"mutation":{"concurrency":1e3}}}',
    );
    const duplicate = '{"quality":{"mutation":{"concurrency":8}},"concurrency":9}';
    expect(normalizedPolicyText(BOOTSTRAP_PATH, duplicate)).toBe(duplicate);
  });

  test("executeStageG6 matches superman.ratchet.json when both base and evaluated revisions hold raised throughput knobs", async () => {
    const outcome = await runIdentityCheck();
    expect(outcome.result, JSON.stringify(outcome.result)).toMatchObject({
      gate: "G6",
      status: "n/a",
      reason: "no changed product mutation scope",
    });
  });

  test("executeStageG6 refuses a non-throughput mutation budget change with qualityInputsHash mismatch", async () => {
    const outcome = await runIdentityCheck((path) => {
      if (path !== BOOTSTRAP_PATH) return undefined;
      return readFileSync(join(REPO_ROOT, path), "utf8").replace(/("budget"\s*:\s*)\d+/u, "$141");
    });
    expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(outcome.result.reason).toContain("qualityInputsHash mismatch");
  });
});
