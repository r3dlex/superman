import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { executeStageG6, normalizedPolicyText } from "../src/gates/stageMutation.ts";
import { responderHost } from "./support/execHost.ts";

const BOOTSTRAP_PATH = ".superman/ci/bootstrap.json";
const STRYKER_PATH = "stryker.config.json";
const FIXED_NOW = () => new Date("2026-12-15T06:00:00.000Z");
const TEMP_DIRS: string[] = [];

afterAll(() => {
  for (const dir of TEMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeFixtureFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function runIdentityCheck(overrideBlob?: (path: string) => string | undefined) {
  const repoRoot = process.env.SUPERMAN_REPO_ROOT?.trim() || process.cwd();
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const trackedFiles = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
    .split("\0")
    .filter(Boolean);
  const bootstrapPolicy = JSON.parse(readFileSync(join(repoRoot, BOOTSTRAP_PATH), "utf8")) as {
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
  const scanDir = mkdtempSync(join(tmpdir(), "superman-quality-identity-"));
  TEMP_DIRS.push(scanDir);
  writeFixtureFile(
    scanDir,
    STRYKER_PATH,
    execFileSync("git", ["show", `${headSha}:${STRYKER_PATH}`], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  for (const criticalCase of bootstrapPolicy.quality.mutation.critical) {
    writeFixtureFile(scanDir, criticalCase.case, "export {};\n");
    writeFixtureFile(scanDir, criticalCase.module, "export {};\n");
  }
  const { host } = responderHost(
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
    repoRoot,
  );
  return executeStageG6({
    stage: "ci",
    root: repoRoot,
    scanRoot: scanDir,
    leg: "linux-x64",
    branch: "ticket/superman-v0-68",
    baseSha: headSha,
    headSha,
    testedMergeSha: headSha,
    evaluatedSha: headSha,
    baseFiles: trackedFiles,
    candidateFiles: trackedFiles,
    changedFiles: [],
    policyInputs: bootstrapPolicy.policyInputs,
    hasDeclaredPolicyInputs: true,
    duplicationCorpus: bootstrapPolicy.quality.duplication.corpus,
    tools: bootstrapPolicy.tools,
    mutationPolicy: bootstrapPolicy.quality.mutation,
    gateDeclarations: [
      { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "no changed product mutation scope" },
    ],
    host,
    env: {},
    now: FIXED_NOW,
    readGitBlob: async (sha, path) => {
      const overridden = overrideBlob?.(path);
      if (overridden !== undefined) return overridden;
      try {
        return execFileSync("git", ["show", `${sha}:${path}`], {
          cwd: repoRoot,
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
      const repoRoot = process.env.SUPERMAN_REPO_ROOT?.trim() || process.cwd();
      return readFileSync(join(repoRoot, path), "utf8").replace(/("budget"\s*:\s*)\d+/u, "$141");
    });
    expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(outcome.result.reason).toContain("qualityInputsHash mismatch");
  });
});
