import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { executeStageG6, normalizedPolicyText } from "../src/gates/stageMutation.ts";
import { responderHost } from "./support/execHost.ts";

const BOOTSTRAP_PATH = ".superman/ci/bootstrap.json";
const STRYKER_PATH = "stryker.config.json";
const BASE_BOOTSTRAP = '{"quality":{"mutation":{"concurrency":4,"budget":40}}}';
const FIXED_NOW = () => new Date("2026-12-15T06:00:00.000Z");
const TEMP_DIRS: string[] = [];

type BootstrapPolicy = {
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

afterAll(() => {
  for (const dir of TEMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function gitOutput(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function writeFixtureFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function buildScanFixture(repoRoot: string, headSha: string, bootstrapPolicy: BootstrapPolicy): string {
  const scanDir = mkdtempSync(join(tmpdir(), "superman-quality-identity-"));
  TEMP_DIRS.push(scanDir);
  writeFixtureFile(scanDir, STRYKER_PATH, gitOutput(repoRoot, ["show", `${headSha}:${STRYKER_PATH}`]));
  for (const criticalCase of bootstrapPolicy.quality.mutation.critical) {
    writeFixtureFile(scanDir, criticalCase.case, "export {};\n");
    writeFixtureFile(scanDir, criticalCase.module, "export {};\n");
  }
  return scanDir;
}

function buildVitestHost(repoRoot: string) {
  return responderHost(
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
  ).host;
}

function runIdentityCheck(overrideBlob?: (path: string, blobText: string) => string | undefined) {
  const repoRoot = process.env.SUPERMAN_REPO_ROOT?.trim() || process.cwd();
  const headSha = gitOutput(repoRoot, ["rev-parse", "HEAD"]).trim();
  const trackedFiles = gitOutput(repoRoot, ["ls-tree", "-r", "--name-only", "-z", "HEAD"]).split("\0").filter(Boolean);
  const bootstrapText = gitOutput(repoRoot, ["show", `${headSha}:${BOOTSTRAP_PATH}`]);
  const bootstrapPolicy = JSON.parse(bootstrapText) as BootstrapPolicy;
  const scanDir = buildScanFixture(repoRoot, headSha, bootstrapPolicy);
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
    host: buildVitestHost(repoRoot),
    env: {},
    now: FIXED_NOW,
    readGitBlob: async (sha, path) => {
      try {
        const text = gitOutput(repoRoot, ["show", `${sha}:${path}`]);
        return overrideBlob?.(path, text) ?? text;
      } catch {
        return undefined;
      }
    },
    readUnifiedDiff: async () => "",
  });
}

describe("quality measurement identity throughput knob canonicalization", () => {
  test("normalizedPolicyText maps bootstrap concurrency to canonical 4 when base already holds 8", () => {
    const raised = '{"quality":{"mutation":{"concurrency":8,"budget":40}}}';
    expect(normalizedPolicyText(BOOTSTRAP_PATH, raised, raised)).toBe(
      '{"quality":{"mutation":{"concurrency":4,"budget":40}}}',
    );
  });

  test("normalizedPolicyText maps bootstrap concurrency to canonical 4 when base text is absent", () => {
    expect(
      normalizedPolicyText(BOOTSTRAP_PATH, '{"quality":{"mutation":{"concurrency"\t:\n16,"budget":40}}}', undefined),
    ).toBe('{"quality":{"mutation":{"concurrency"\t:\n4,"budget":40}}}');
  });

  test("normalizedPolicyText maps stryker integer and fractional timeoutFactor to canonical 2 when base holds 4", () => {
    const raised = '{"timeoutFactor":4,"timeoutMS":10000}';
    expect(normalizedPolicyText(STRYKER_PATH, raised, raised)).toBe('{"timeoutFactor":2,"timeoutMS":10000}');
    expect(normalizedPolicyText(STRYKER_PATH, '{"timeoutFactor":12}', undefined)).toBe('{"timeoutFactor":2}');
    expect(normalizedPolicyText(STRYKER_PATH, '{"timeoutFactor" : 3.75}', undefined)).toBe('{"timeoutFactor" : 2}');
  });

  test.each([
    ["unrelated policy path", "other.json", '{"quality":{"mutation":{"concurrency":8}}}'],
    ["Object.prototype property name", "toString", '{"quality":{"mutation":{"concurrency":8}}}'],
    ["malformed JSON text", BOOTSTRAP_PATH, "{broken"],
    ["absent throughput field", BOOTSTRAP_PATH, '{"quality":{"mutation":{}}}'],
    ["non-numeric string value", BOOTSTRAP_PATH, '{"quality":{"mutation":{"concurrency":"8"}}}'],
    ["scientific notation value", BOOTSTRAP_PATH, '{"quality":{"mutation":{"concurrency":1e3}}}'],
    ["duplicate key occurrence", BOOTSTRAP_PATH, '{"quality":{"mutation":{"concurrency":8}},"concurrency":9}'],
  ])("normalizedPolicyText leaves text unchanged on %s", (_label, path, text) => {
    expect(() => normalizedPolicyText(path, text, BASE_BOOTSTRAP)).not.toThrow();
    expect(normalizedPolicyText(path, text, BASE_BOOTSTRAP)).toBe(text);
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
    const outcome = await runIdentityCheck((path, text) =>
      path === BOOTSTRAP_PATH ? text.replace(/("budget"\s*:\s*)\d+/u, "$141") : undefined,
    );
    expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(outcome.result.reason).toContain("qualityInputsHash mismatch");
  });
});
