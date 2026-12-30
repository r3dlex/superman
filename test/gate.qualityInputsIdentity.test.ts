import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { computeSourceDigest } from "../src/gates/qualityRecord.ts";
import {
  computeQualityInputsHash,
  executeStageG6,
  inspectQualityRatchet,
  normalizedPolicyText,
} from "../src/gates/stageMutation.ts";
import { responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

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

const FIXTURE_LOCKFILE_BASE = [
  "---",
  "lockfileVersion: '9.0'",
  "",
  "importers:",
  "",
  "  .:",
  "    configDependencies: {}",
  "    packageManagerDependencies:",
  "      pnpm:",
  "        specifier: 12.29.0",
  "        version: 12.29.0",
  "",
  "packages:",
  "",
  "  pnpm@12.29.0:",
  "    resolution: {integrity: sha512-pnpm-v1}",
  "",
  "snapshots:",
  "",
  "  pnpm@12.29.0: {}",
  "",
  "---",
  "lockfileVersion: '9.0'",
  "",
  "settings:",
  "  autoInstallPeers: true",
  "",
  "importers:",
  "",
  "  .:",
  "    devDependencies:",
  "      c8:",
  "        specifier: 12.0.0",
  "        version: 12.0.0",
  "      knip:",
  "        specifier: 6.56.0",
  "        version: 6.56.0",
  "      vitest:",
  "        specifier: 5.1.2",
  "        version: 5.1.2",
  "",
  "packages:",
  "",
  "  c8@12.0.0:",
  "    resolution: {integrity: sha512-c8-v1}",
  "",
  "  knip@6.56.0:",
  "    resolution: {integrity: sha512-knip-v1}",
  "",
  "  oxc-parser@0.162.0:",
  "    resolution: {integrity: sha512-oxc-v1}",
  "",
  "  vitest@5.1.2:",
  "    resolution: {integrity: sha512-vitest-v1}",
  "",
  "snapshots:",
  "",
  "  c8@12.0.0: {}",
  "",
  "  knip@6.56.0:",
  "    dependencies:",
  "      oxc-parser: 0.162.0",
  "",
  "  oxc-parser@0.162.0: {}",
  "",
  "  vitest@5.1.2: {}",
  "",
].join("\n");

type FixtureBootstrap = {
  version: number;
  tools: Record<string, string>;
  policyInputs: string[];
  stages: Record<string, unknown>;
  requiredChecks: unknown[];
  declarations: unknown[];
  delegations: Record<string, unknown>;
  broadAudit: Record<string, unknown>;
  quality: {
    duplication: { corpus: string; minTokens: number; minLines: number };
    mutation: {
      scope: string[];
      pullRequestScope: string[];
      pullRequestSelection: "changed-hunks" | "risk-affected";
      budget: number;
      concurrency: number;
      critical: { id: string; module: string; case: string; runner: "vitest" | "node-test" }[];
    };
  };
  [key: string]: unknown;
};

function createRecipeFixture(): { files: Record<string, string>; bootstrap: FixtureBootstrap } {
  const bootstrap: FixtureBootstrap = {
    version: 1,
    tools: {
      node: "26",
      pnpm: "12.29.0",
      archgate: "0.63.0",
      tsrs: "7.1.0-rc.4",
      typescript: "7.1.1-rc",
      biome: "2.6.11",
      vitest: "5.1.2",
      coverageV8: "5.1.2",
      c8: "12.0.0",
      knip: "6.56.0",
      jscpd: "5.4.3",
      stryker: "10.1.1",
      trivy: "0.77.0",
    },
    policyInputs: [
      "tsconfig.json",
      "vitest.config.ts",
      "biome.json",
      "knip.json",
      ".superman/ci/coverage.json",
      ".jscpd.json",
      "stryker.config.json",
      "vitest.config.stryker.ts",
      ".superman/ci/critical-campaign.json",
      ".superman/ci/mutation-dispositions.json",
    ],
    stages: { ci: { gates: ["G1", "G6"] } },
    requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "bootstrap (ubuntu-24.04)" }],
    declarations: [{ gate: "G12", stage: "ci", leg: "linux-x64", status: "unarmed", reason: "unarmed" }],
    delegations: { G11: { ci: { "darwin-arm64": { delegatedTo: "linux-x64", reason: "delegated" } } } },
    broadAudit: { status: "deferred", until: "spec/broad-audit", reason: "deferred" },
    quality: {
      duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
      mutation: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestScope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "changed-hunks",
        budget: 40,
        concurrency: 8,
        critical: [
          {
            id: "crit-1",
            module: "src/core.ts",
            case: "test/crit.test.ts",
            runner: "vitest",
          },
        ],
      },
    },
  };
  const files: Record<string, string> = {
    [BOOTSTRAP_PATH]: JSON.stringify(bootstrap),
    "pnpm-lock.yaml": FIXTURE_LOCKFILE_BASE,
    ".npmrc": "strict-peer-dependencies=false\n",
    ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
    "biome.json": JSON.stringify({ linter: { enabled: true } }),
    "knip.json": JSON.stringify({ entry: ["src/main.ts"] }),
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }),
    "vitest.config.ts": "export default {};\n",
    "vitest.config.stryker.ts": "export default {};\n",
    [STRYKER_PATH]: JSON.stringify({
      testRunner: "vitest",
      timeoutFactor: 4,
      timeoutMS: 10000,
      dryRunTimeoutMinutes: 10,
    }),
    ".superman/ci/critical-campaign.json": JSON.stringify({ version: 1, cases: [] }),
    ".superman/ci/coverage.json": JSON.stringify({ version: 1, minimum: { lines: 90 } }),
    ".superman/ci/mutation-dispositions.json": JSON.stringify({ version: 1, dispositions: [] }),
    ".gitignore": "node_modules/\n",
    ".superman/deno-bootstrap/quality.ts": "export const q = 1;\n",
    ".superman/deno-bootstrap/replay.ts": "export const r = 1;\n",
  };
  return { files, bootstrap };
}

async function hashFixtureResult(
  recipe: 3 | 4,
  mutate?: (fixture: { files: Record<string, string>; bootstrap: FixtureBootstrap }) => void,
  options?: { forbidTwinReads?: boolean; gitModes?: Record<string, string> },
): Promise<{ ok: true; hash: string } | { ok: false; reason: string }> {
  const fixture = createRecipeFixture();
  mutate?.(fixture);
  fixture.files[BOOTSTRAP_PATH] = JSON.stringify(fixture.bootstrap);
  const tracked = Object.keys(fixture.files).sort();
  return computeQualityInputsHash(
    {
      root: "/virtual",
      scanRoot: "/virtual",
      evaluatedSha: "a".repeat(40),
      baseFiles: tracked,
      candidateFiles: tracked,
      policyInputs: fixture.bootstrap.policyInputs,
      hasDeclaredPolicyInputs: true,
      duplicationCorpus: fixture.bootstrap.quality.duplication.corpus,
      tools: fixture.bootstrap.tools,
      mutationPolicy: fixture.bootstrap.quality.mutation,
      gitOnly: true,
      readGitBlob: async (_sha: string, path: string) => fixture.files[path],
      readGitBlobInfo: async (_sha: string, path: string) => {
        if (options?.forbidTwinReads && path.startsWith(".superman/deno-bootstrap/")) {
          throw new Error(`unexpected twin read: ${path}`);
        }
        const content = fixture.files[path];
        if (content === undefined) return undefined;
        return { content, mode: options?.gitModes?.[path] ?? "100644" };
      },
    },
    recipe,
  );
}

async function hashFixture(
  recipe: 3 | 4,
  mutate?: (fixture: { files: Record<string, string>; bootstrap: FixtureBootstrap }) => void,
  options?: { forbidTwinReads?: boolean; gitModes?: Record<string, string> },
): Promise<string> {
  const res = await hashFixtureResult(recipe, mutate, options);
  if (!res.ok) throw new Error(res.reason);
  return res.hash;
}

const ratchetRekey = (ratchet: { tightening: boolean; rekey?: unknown }): unknown => ratchet.rekey;

describe("superman.bootstrap-quality/4 recipe beside /3", () => {
  test.each<[string, (f: { files: Record<string, string>; bootstrap: FixtureBootstrap }) => void]>([
    [
      "tools.knip",
      (f) => {
        f.bootstrap.tools.knip = "6.57.0";
      },
    ],
    [
      "tools.c8",
      (f) => {
        f.bootstrap.tools.c8 = "12.1.0";
      },
    ],
    [
      "tools.trivy",
      (f) => {
        f.bootstrap.tools.trivy = "0.78.0";
      },
    ],
    [
      "knip.json",
      (f) => {
        f.files["knip.json"] = JSON.stringify({ entry: ["src/other.ts"] });
      },
    ],
    [
      ".superman/ci/mutation-dispositions.json",
      (f) => {
        f.files[".superman/ci/mutation-dispositions.json"] = JSON.stringify({
          version: 1,
          dispositions: [{ id: "d1" }],
        });
      },
    ],
    [
      "bootstrap stages",
      (f) => {
        f.bootstrap.stages = { ci: { gates: ["G1", "G6", "G13"] } };
      },
    ],
    [
      "bootstrap requiredChecks",
      (f) => {
        f.bootstrap.requiredChecks = [{ workflow: "ci.yml", job: "other" }];
      },
    ],
    [
      "bootstrap declarations",
      (f) => {
        f.bootstrap.declarations = [];
      },
    ],
    [
      "bootstrap delegations",
      (f) => {
        f.bootstrap.delegations = {};
      },
    ],
    [
      "bootstrap broadAudit",
      (f) => {
        f.bootstrap.broadAudit = { status: "active" };
      },
    ],
    [
      "pnpm-lock.yaml knip/c8-only entry",
      (f) => {
        f.files["pnpm-lock.yaml"] = f.files["pnpm-lock.yaml"].replace("sha512-oxc-v1", "sha512-oxc-v2");
      },
    ],
  ])("changing %s moves /3 and keeps /4", async (_label, mutate) => {
    const baseV3 = await hashFixture(3);
    const baseV4 = await hashFixture(4);
    expect(baseV4).not.toBe(baseV3);
    expect(await hashFixture(3, mutate)).not.toBe(baseV3);
    expect(await hashFixture(4, mutate)).toBe(baseV4);
  });

  test("changing D24 throughput knobs keeps both /3 and /4", async () => {
    const baseV3 = await hashFixture(3);
    const baseV4 = await hashFixture(4);
    const mutateConcurrency = (f: { bootstrap: FixtureBootstrap }) => {
      f.bootstrap.quality.mutation.concurrency = 16;
    };
    const mutateTimeout = (f: { files: Record<string, string> }) => {
      f.files[STRYKER_PATH] = JSON.stringify({
        testRunner: "vitest",
        timeoutFactor: 10,
        timeoutMS: 10000,
        dryRunTimeoutMinutes: 10,
      });
    };
    expect(await hashFixture(3, mutateConcurrency)).toBe(baseV3);
    expect(await hashFixture(4, mutateConcurrency)).toBe(baseV4);
    expect(await hashFixture(3, mutateTimeout)).toBe(baseV3);
    expect(await hashFixture(4, mutateTimeout)).toBe(baseV4);
  });

  test("changing or deleting both deno-bootstrap twin files keeps /4 and /4 never reads them", async () => {
    const baseV4 = await hashFixture(4, undefined, { forbidTwinReads: true });
    expect(
      await hashFixture(
        4,
        (f) => {
          f.files[".superman/deno-bootstrap/quality.ts"] = "export const q = 2;\n";
        },
        { forbidTwinReads: true },
      ),
    ).toBe(baseV4);
    expect(
      await hashFixture(
        4,
        (f) => {
          f.files[".superman/deno-bootstrap/replay.ts"] = "export const r = 2;\n";
        },
        { forbidTwinReads: true },
      ),
    ).toBe(baseV4);
    expect(
      await hashFixture(
        4,
        (f) => {
          delete f.files[".superman/deno-bootstrap/quality.ts"];
          delete f.files[".superman/deno-bootstrap/replay.ts"];
        },
        { forbidTwinReads: true },
      ),
    ).toBe(baseV4);
  });

  test.each<[string, (f: { files: Record<string, string>; bootstrap: FixtureBootstrap }) => void]>([
    [
      "tools.vitest",
      (f) => {
        f.bootstrap.tools.vitest = "5.2.0";
      },
    ],
    [
      "tools.stryker",
      (f) => {
        f.bootstrap.tools.stryker = "10.2.0";
      },
    ],
    [
      "tools.typescript",
      (f) => {
        f.bootstrap.tools.typescript = "7.2.0";
      },
    ],
    [
      "tools.tsrs",
      (f) => {
        f.bootstrap.tools.tsrs = "7.2.0";
      },
    ],
    [
      "tools.biome",
      (f) => {
        f.bootstrap.tools.biome = "2.7.0";
      },
    ],
    [
      "tools.archgate",
      (f) => {
        f.bootstrap.tools.archgate = "0.64.0";
      },
    ],
    [
      "tools.jscpd",
      (f) => {
        f.bootstrap.tools.jscpd = "5.5.0";
      },
    ],
    [
      "tools.node",
      (f) => {
        f.bootstrap.tools.node = "27";
      },
    ],
    [
      "tools.pnpm",
      (f) => {
        f.bootstrap.tools.pnpm = "12.30.0";
      },
    ],
    [
      "tools.coverageV8",
      (f) => {
        f.bootstrap.tools.coverageV8 = "5.2.0";
      },
    ],
    [
      ".npmrc",
      (f) => {
        f.files[".npmrc"] = "strict-peer-dependencies=true\n";
      },
    ],
    [
      ".jscpd.json",
      (f) => {
        f.files[".jscpd.json"] = JSON.stringify({ minTokens: 51, minLines: 5 });
      },
    ],
    [
      "biome.json",
      (f) => {
        f.files["biome.json"] = JSON.stringify({ linter: { enabled: false } });
      },
    ],
    [
      "tsconfig.json",
      (f) => {
        f.files["tsconfig.json"] = JSON.stringify({ compilerOptions: { strict: false } });
      },
    ],
    [
      "vitest.config.ts",
      (f) => {
        f.files["vitest.config.ts"] = "export default { test: {} };\n";
      },
    ],
    [
      "vitest.config.stryker.ts",
      (f) => {
        f.files["vitest.config.stryker.ts"] = "export default { test: {} };\n";
      },
    ],
    [
      "stryker.config.json outside timeoutFactor",
      (f) => {
        f.files[STRYKER_PATH] = JSON.stringify({
          testRunner: "vitest",
          timeoutFactor: 4,
          timeoutMS: 12000,
          dryRunTimeoutMinutes: 10,
        });
      },
    ],
    [
      "quality.mutation.budget",
      (f) => {
        f.bootstrap.quality.mutation.budget = 41;
      },
    ],
    [
      "quality.duplication.minTokens",
      (f) => {
        f.bootstrap.quality.duplication.minTokens = 51;
      },
    ],
    [
      "quality.mutation.critical",
      (f) => {
        f.bootstrap.quality.mutation.critical[0] = {
          id: "crit-1",
          module: "src/core.ts",
          case: "test/crit-2.test.ts",
          runner: "vitest",
        };
      },
    ],
    [
      ".superman/ci/critical-campaign.json",
      (f) => {
        f.files[".superman/ci/critical-campaign.json"] = JSON.stringify({ version: 1, cases: [{ id: "c" }] });
      },
    ],
    [
      ".superman/ci/coverage.json",
      (f) => {
        f.files[".superman/ci/coverage.json"] = JSON.stringify({ version: 1, minimum: { lines: 95 } });
      },
    ],
    [
      ".gitignore",
      (f) => {
        f.files[".gitignore"] = "node_modules/\ndist/\n";
      },
    ],
    [
      "unknown field in bootstrap.json",
      (f) => {
        f.bootstrap.unknownPolicyField = { enabled: true };
      },
    ],
    [
      "unknown tool",
      (f) => {
        f.bootstrap.tools.extraTool = "1.0.0";
      },
    ],
    [
      "unknown policy input",
      (f) => {
        f.bootstrap.policyInputs.push("extra-policy.json");
        f.files["extra-policy.json"] = JSON.stringify({ strict: true });
      },
    ],
  ])("negative control: changing %s still moves /4", async (_label, mutate) => {
    const baseV4 = await hashFixture(4);
    expect(await hashFixture(4, mutate)).not.toBe(baseV4);
  });

  test("negative control: unknown policy input with pnpm lockfile content is hashed verbatim under /4", async () => {
    const baseWithExtra = await hashFixture(4, (f) => {
      f.bootstrap.policyInputs.push("extra-lock.yaml");
      f.files["extra-lock.yaml"] = FIXTURE_LOCKFILE_BASE;
    });
    const mutatedExtra = await hashFixture(4, (f) => {
      f.bootstrap.policyInputs.push("extra-lock.yaml");
      f.files["extra-lock.yaml"] = FIXTURE_LOCKFILE_BASE.replace("sha512-oxc-v1", "sha512-oxc-v2");
    });
    expect(mutatedExtra).not.toBe(baseWithExtra);
  });

  test("leaving policy files keep existence, regular-file, and include checks under /4", async () => {
    const missingKnip = await hashFixtureResult(4, (f) => {
      delete f.files["knip.json"];
    });
    expect(missingKnip).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/missing from the candidate: knip\.json/u),
    });

    const symlinkKnip = await hashFixtureResult(4, undefined, { gitModes: { "knip.json": "120000" } });
    expect(symlinkKnip).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/not a symlink: knip\.json/u),
    });

    const unmodeledKnip = await hashFixtureResult(4, (f) => {
      f.files["knip.json"] = JSON.stringify({ extends: "./unlisted.json" });
    });
    expect(unmodeledKnip).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/unmodeled quality policy input in knip\.json/u),
    });

    const missingDispositions = await hashFixtureResult(4, (f) => {
      delete f.files[".superman/ci/mutation-dispositions.json"];
    });
    expect(missingDispositions).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/missing from the candidate: \.superman\/ci\/mutation-dispositions\.json/u),
    });
  });

  test("inspectQualityRatchet accepts unchanged /3 or /4, refuses /3 on refresh or init, and classifies re-key", async () => {
    const fixture = createRecipeFixture();
    fixture.files[BOOTSTRAP_PATH] = JSON.stringify(fixture.bootstrap);
    const tracked = Object.keys(fixture.files).sort();
    const hashV3 = await hashFixture(3);
    const hashV4 = await hashFixture(4);

    const runInspect = (opts: {
      baseRatchet?: Record<string, unknown>;
      candRatchet: Record<string, unknown>;
      branch: string;
      filesOverride?: Record<string, string>;
    }) => {
      const files = { ...fixture.files, ...(opts.filesOverride ?? {}) };
      const candFiles = [...new Set([...tracked, "superman.ratchet.json"])].sort();
      return inspectQualityRatchet("G6", {
        root: "/virtual",
        scanRoot: "/virtual",
        baseSha: "1".repeat(40),
        evaluatedSha: "2".repeat(40),
        branch: opts.branch,
        baseFiles: opts.baseRatchet ? candFiles : tracked,
        candidateFiles: candFiles,
        policyInputs: fixture.bootstrap.policyInputs,
        hasDeclaredPolicyInputs: true,
        duplicationCorpus: fixture.bootstrap.quality.duplication.corpus,
        tools: fixture.bootstrap.tools,
        mutationPolicy: fixture.bootstrap.quality.mutation,
        gitOnly: true,
        readGitBlob: async (sha, path) => {
          if (path === "superman.ratchet.json") {
            const doc = sha === "1".repeat(40) ? opts.baseRatchet : opts.candRatchet;
            return doc ? JSON.stringify(doc) : undefined;
          }
          return files[path];
        },
        readGitBlobInfo: async (_sha, path) => {
          const content = files[path];
          return content === undefined ? undefined : { content, mode: "100644" };
        },
      });
    };

    const unchangedV3 = await runInspect({
      baseRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV3 },
      candRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV3 },
      branch: "ticket/demo-01",
    });
    expect(unchangedV3.ok).toBe(true);
    if (unchangedV3.ok) {
      expect(unchangedV3.ratchet.qualityInputsHash).toBe(hashV3);
      expect(unchangedV3.ratchet.proposed).toBeUndefined();
      expect(ratchetRekey(unchangedV3.ratchet)).toBeUndefined();
    }

    const unchangedV4 = await runInspect({
      baseRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV4 },
      candRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV4 },
      branch: "ticket/demo-01",
    });
    expect(unchangedV4.ok).toBe(true);
    if (unchangedV4.ok) {
      expect(unchangedV4.ratchet.qualityInputsHash).toBe(hashV4);
      expect(unchangedV4.ratchet.proposed).toBeUndefined();
      expect(ratchetRekey(unchangedV4.ratchet)).toBeUndefined();
    }

    const initWithV3 = await runInspect({
      candRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV3 },
      branch: "spec/init-v3",
    });
    expect(initWithV3.ok).toBe(false);
    if (!initWithV3.ok) expect(initWithV3.result.reason).toContain(hashV4);

    const refreshWithV3 = await runInspect({
      baseRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: "0".repeat(64) },
      candRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV3, decision: "spec#1" },
      branch: "spec/refresh-v3",
    });
    expect(refreshWithV3.ok).toBe(false);
    if (!refreshWithV3.ok) expect(refreshWithV3.result.reason).toContain(hashV4);

    const rekey = await runInspect({
      baseRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV3 },
      candRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV4, decision: "spec#28" },
      branch: "spec/rekey-v4",
    });
    expect(rekey.ok).toBe(true);
    if (rekey.ok) {
      expect(rekey.ratchet.proposed).toBeUndefined();
      expect(rekey.ratchet.tightening).toBe(false);
      expect(rekey.ratchet.qualityInputsHash).toBe(hashV4);
      expect(ratchetRekey(rekey.ratchet)).toEqual({
        fromSchema: "superman.bootstrap-quality/3",
        toSchema: "superman.bootstrap-quality/4",
        fromHash: hashV3,
        toHash: hashV4,
        decision: "spec#28",
      });
    }

    const rekeyTicket = await runInspect({
      baseRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV3 },
      candRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV4, decision: "spec#28" },
      branch: "ticket/demo-01",
    });
    expect(rekeyTicket.ok).toBe(false);

    const rekeyNoDecision = await runInspect({
      baseRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV3 },
      candRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV4 },
      branch: "spec/rekey-v4",
    });
    expect(rekeyNoDecision.ok).toBe(false);

    const rekeyChangedScore = await runInspect({
      baseRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV3 },
      candRatchet: { jscpdPct: 0, mutationScore: 96, qualityInputsHash: hashV4, decision: "spec#28" },
      branch: "spec/rekey-v4",
    });
    expect(rekeyChangedScore.ok).toBe(true);
    if (rekeyChangedScore.ok) {
      expect(ratchetRekey(rekeyChangedScore.ratchet)).toBeUndefined();
      expect(rekeyChangedScore.ratchet.proposed?.mutationScore).toBe(96);
    }

    const rekeyChangedJscpd = await runInspect({
      baseRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV3 },
      candRatchet: { jscpdPct: 0.5, mutationScore: 95, qualityInputsHash: hashV4, decision: "spec#28" },
      branch: "spec/rekey-v4",
    });
    expect(rekeyChangedJscpd.ok).toBe(true);
    if (rekeyChangedJscpd.ok) {
      expect(ratchetRekey(rekeyChangedJscpd.ratchet)).toBeUndefined();
      expect(rekeyChangedJscpd.ratchet.proposed?.jscpdPct).toBe(0.5);
    }

    const rekeyWithMovedV3Input = await runInspect({
      baseRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV3 },
      candRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV4, decision: "spec#28" },
      branch: "spec/rekey-v4",
      filesOverride: { "knip.json": JSON.stringify({ entry: ["src/moved.ts"] }) },
    });
    expect(rekeyWithMovedV3Input.ok).toBe(true);
    if (rekeyWithMovedV3Input.ok) {
      expect(ratchetRekey(rekeyWithMovedV3Input.ratchet)).toBeUndefined();
      expect(rekeyWithMovedV3Input.ratchet.proposed?.qualityInputsHash).toBe(hashV4);
    }

    const v2Files = { "src/a.ts": "a".repeat(64) };
    const v2BaseWithoutJscpd = {
      version: 1,
      profiles: {
        product: {
          profile: "product",
          engine: "stryker",
          scope: "src/**/*.ts",
          lane: "corpus",
          mutationScore: 95,
          qualityInputsHash: hashV3,
          sourceDigest: computeSourceDigest(v2Files),
          files: v2Files,
          counts: {
            Killed: 19,
            Survived: 1,
            NoCoverage: 0,
            Timeout: 0,
            CompileError: 0,
            RuntimeError: 0,
            Ignored: 0,
            Pending: 0,
            totalMutants: 20,
          },
          receiptRef: {
            receiptDigest: "c".repeat(64),
            verdict: "pass",
            inputIntegrityStatus: "pass",
            gateStatus: "pass",
            reportPresent: true,
          },
          dispositions: [],
        },
      },
    };
    const rekeyAddsJscpd = await runInspect({
      baseRatchet: v2BaseWithoutJscpd,
      candRatchet: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV4, decision: "spec#28" },
      branch: "spec/rekey-v4",
    });
    expect(rekeyAddsJscpd.ok, rekeyAddsJscpd.ok ? "" : rekeyAddsJscpd.result.reason).toBe(true);
    if (rekeyAddsJscpd.ok) {
      expect(ratchetRekey(rekeyAddsJscpd.ratchet)).toBeUndefined();
      expect(rekeyAddsJscpd.ratchet.proposed?.qualityInputsHash).toBe(hashV4);
    }
  });

  test('projectBootstrapForV4 handles minimal {} and {"quality":{}} bootstrap objects cleanly', async () => {
    const emptyBoot = await hashFixture(4, (f) => {
      f.bootstrap = {} as FixtureBootstrap;
      f.bootstrap.policyInputs = [];
      f.bootstrap.tools = {};
      f.bootstrap.quality = {
        duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
        mutation: {
          scope: ["src/**/*.ts"],
          pullRequestScope: ["src/**/*.ts"],
          pullRequestSelection: "changed-hunks",
          budget: 40,
          concurrency: 4,
          critical: [],
        },
      };
    });
    expect(emptyBoot).toMatch(/^[a-f0-9]{64}$/u);

    const runMinimalBootstrap = async (bootText: string) => {
      const files: Record<string, string> = { [BOOTSTRAP_PATH]: bootText };
      const res = await computeQualityInputsHash(
        {
          root: "/virtual",
          scanRoot: "/virtual",
          evaluatedSha: "a".repeat(40),
          baseFiles: [BOOTSTRAP_PATH],
          candidateFiles: [BOOTSTRAP_PATH],
          policyInputs: [],
          hasDeclaredPolicyInputs: true,
          duplicationCorpus: "src/**/*.ts",
          tools: {},
          mutationPolicy: { scope: ["src/**/*.ts"], critical: [] },
          gitOnly: true,
          readGitBlob: async (_sha: string, path: string) => files[path],
          readGitBlobInfo: async (_sha: string, path: string) =>
            files[path] === undefined ? undefined : { content: files[path], mode: "100644" },
        },
        4,
      );
      if (!res.ok) throw new Error(res.reason);
      return res.hash;
    };

    const hEmpty = await runMinimalBootstrap("{}");
    const hEmptyWithStages = await runMinimalBootstrap('{"stages":{}}');
    expect(hEmptyWithStages).toBe(hEmpty);

    const hQualityEmpty = await runMinimalBootstrap('{"quality":{}}');
    expect(hQualityEmpty).not.toBe(hEmpty);
    expect(await runMinimalBootstrap('{"quality":{},"declarations":[]}')).toBe(hQualityEmpty);
  });

  test("inspectQualityRatchet memoizes readGitBlob and readGitBlobInfo once per (sha, path) across /4 and /3", async () => {
    const fixture = createRecipeFixture();
    fixture.files[BOOTSTRAP_PATH] = JSON.stringify(fixture.bootstrap);
    const tracked = [...Object.keys(fixture.files), "superman.ratchet.json"].sort();
    const hashV3 = await hashFixture(3);
    const hashV4 = await hashFixture(4);

    const infoCounts = new Map<string, number>();
    const gitOnlyRes = await inspectQualityRatchet("G6", {
      root: "/virtual",
      scanRoot: "/virtual",
      baseSha: "1".repeat(40),
      evaluatedSha: "2".repeat(40),
      branch: "spec/rekey-memo",
      baseFiles: tracked,
      candidateFiles: tracked,
      policyInputs: fixture.bootstrap.policyInputs,
      hasDeclaredPolicyInputs: true,
      duplicationCorpus: fixture.bootstrap.quality.duplication.corpus,
      tools: fixture.bootstrap.tools,
      mutationPolicy: fixture.bootstrap.quality.mutation,
      gitOnly: true,
      readGitBlob: async (sha, path) => {
        if (path !== "superman.ratchet.json") return fixture.files[path];
        return JSON.stringify(
          sha === "1".repeat(40)
            ? { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV3 }
            : { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV4, decision: "spec#28" },
        );
      },
      readGitBlobInfo: async (sha, path) => {
        const key = `${sha}:${path}`;
        infoCounts.set(key, (infoCounts.get(key) ?? 0) + 1);
        const content = fixture.files[path];
        return content === undefined ? undefined : { content, mode: "100644" };
      },
    });
    expect(gitOnlyRes.ok).toBe(true);
    expect(infoCounts.get(`${"2".repeat(40)}:${BOOTSTRAP_PATH}`)).toBe(1);
    expect(infoCounts.get(`${"2".repeat(40)}:${STRYKER_PATH}`)).toBe(1);

    const blobCounts = new Map<string, number>();
    const scanDir = mkdtempSync(join(tmpdir(), "superman-memo-blob-"));
    TEMP_DIRS.push(scanDir);
    const nonGitOnlyRes = await inspectQualityRatchet("G6", {
      root: scanDir,
      scanRoot: scanDir,
      baseSha: "1".repeat(40),
      evaluatedSha: "2".repeat(40),
      branch: "ticket/demo-109",
      baseFiles: tracked,
      candidateFiles: tracked,
      policyInputs: fixture.bootstrap.policyInputs,
      hasDeclaredPolicyInputs: true,
      duplicationCorpus: fixture.bootstrap.quality.duplication.corpus,
      tools: fixture.bootstrap.tools,
      mutationPolicy: fixture.bootstrap.quality.mutation,
      readGitBlob: async (sha, path) => {
        const key = `${sha}:${path}`;
        blobCounts.set(key, (blobCounts.get(key) ?? 0) + 1);
        if (path === "superman.ratchet.json") {
          return JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV3 });
        }
        return fixture.files[path];
      },
    });
    expect(nonGitOnlyRes.ok).toBe(true);
    expect(blobCounts.get(`${"2".repeat(40)}:${BOOTSTRAP_PATH}`)).toBe(1);
    expect(blobCounts.get(`${"2".repeat(40)}:${STRYKER_PATH}`)).toBe(1);
    expect(blobCounts.get(`${"2".repeat(40)}:.superman/deno-bootstrap/quality.ts`)).toBe(1);
  });

  test("handles /4 success when /3 fails on missing fixed policy input, non-regular gitOnly twin, and disk twin fallback", async () => {
    const fixture = createRecipeFixture();
    delete fixture.files[".npmrc"];
    fixture.files[BOOTSTRAP_PATH] = JSON.stringify(fixture.bootstrap);
    const tracked = Object.keys(fixture.files).sort();

    const hashV4Res = await computeQualityInputsHash(
      {
        root: "/virtual",
        scanRoot: "/virtual",
        evaluatedSha: "2".repeat(40),
        baseFiles: tracked,
        candidateFiles: tracked,
        policyInputs: fixture.bootstrap.policyInputs,
        hasDeclaredPolicyInputs: true,
        duplicationCorpus: fixture.bootstrap.quality.duplication.corpus,
        tools: fixture.bootstrap.tools,
        mutationPolicy: fixture.bootstrap.quality.mutation,
        gitOnly: true,
        readGitBlob: async (_sha: string, path: string) => fixture.files[path],
        readGitBlobInfo: async (_sha: string, path: string) =>
          fixture.files[path] === undefined ? undefined : { content: fixture.files[path], mode: "100644" },
      },
      4,
    );
    expect(hashV4Res.ok).toBe(true);
    const hashV4 = hashV4Res.ok ? hashV4Res.hash : "";

    const unchangedFailV3 = await inspectQualityRatchet("G6", {
      root: "/virtual",
      scanRoot: "/virtual",
      baseSha: "1".repeat(40),
      evaluatedSha: "2".repeat(40),
      branch: "ticket/demo-109",
      baseFiles: [...tracked, "superman.ratchet.json"],
      candidateFiles: [...tracked, "superman.ratchet.json"],
      policyInputs: fixture.bootstrap.policyInputs,
      hasDeclaredPolicyInputs: true,
      duplicationCorpus: fixture.bootstrap.quality.duplication.corpus,
      tools: fixture.bootstrap.tools,
      mutationPolicy: fixture.bootstrap.quality.mutation,
      gitOnly: true,
      readGitBlob: async (_sha, path) =>
        path === "superman.ratchet.json"
          ? JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: "f".repeat(64) })
          : fixture.files[path],
      readGitBlobInfo: async (_sha, path) =>
        fixture.files[path] === undefined ? undefined : { content: fixture.files[path], mode: "100644" },
    });
    expect(unchangedFailV3.ok).toBe(false);
    if (!unchangedFailV3.ok) expect(unchangedFailV3.result.reason).toContain("missing from the candidate: .npmrc");

    const rekeyFailV3FallsToRefresh = await inspectQualityRatchet("G6", {
      root: "/virtual",
      scanRoot: "/virtual",
      baseSha: "1".repeat(40),
      evaluatedSha: "2".repeat(40),
      branch: "spec/rekey-v3-fail",
      baseFiles: [...tracked, "superman.ratchet.json"],
      candidateFiles: [...tracked, "superman.ratchet.json"],
      policyInputs: fixture.bootstrap.policyInputs,
      hasDeclaredPolicyInputs: true,
      duplicationCorpus: fixture.bootstrap.quality.duplication.corpus,
      tools: fixture.bootstrap.tools,
      mutationPolicy: fixture.bootstrap.quality.mutation,
      gitOnly: true,
      readGitBlob: async (sha, path) => {
        if (path !== "superman.ratchet.json") return fixture.files[path];
        return JSON.stringify(
          sha === "1".repeat(40)
            ? { jscpdPct: 0, mutationScore: 95, qualityInputsHash: "f".repeat(64) }
            : { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV4, decision: "spec#28" },
        );
      },
      readGitBlobInfo: async (_sha, path) =>
        fixture.files[path] === undefined ? undefined : { content: fixture.files[path], mode: "100644" },
    });
    expect(rekeyFailV3FallsToRefresh.ok).toBe(true);
    if (rekeyFailV3FallsToRefresh.ok) {
      expect(ratchetRekey(rekeyFailV3FallsToRefresh.ratchet)).toBeUndefined();
      expect(rekeyFailV3FallsToRefresh.ratchet.proposed?.qualityInputsHash).toBe(hashV4);
    }

    const regularTwinV3 = await hashFixture(3);
    const symlinkTwinV3 = await hashFixture(3, undefined, {
      gitModes: { ".superman/deno-bootstrap/quality.ts": "120000" },
    });
    const noTwinV3 = await hashFixture(3, (f) => {
      delete f.files[".superman/deno-bootstrap/quality.ts"];
      delete f.files[".superman/deno-bootstrap/replay.ts"];
    });
    expect(symlinkTwinV3).not.toBe(regularTwinV3);
    expect(symlinkTwinV3).toBe(noTwinV3);

    const diskRoot = mkdtempSync(join(tmpdir(), "superman-v3-disk-twin-"));
    TEMP_DIRS.push(diskRoot);
    const diskFixture = createRecipeFixture();
    diskFixture.files[BOOTSTRAP_PATH] = JSON.stringify(diskFixture.bootstrap);
    for (const [rel, content] of Object.entries(diskFixture.files)) writeFixtureFile(diskRoot, rel, content);
    const diskTracked = Object.keys(diskFixture.files).sort();
    const diskTwinRes = await computeQualityInputsHash(
      {
        root: diskRoot,
        scanRoot: diskRoot,
        evaluatedSha: "a".repeat(40),
        baseFiles: diskTracked,
        candidateFiles: diskTracked,
        policyInputs: diskFixture.bootstrap.policyInputs,
        hasDeclaredPolicyInputs: true,
        duplicationCorpus: diskFixture.bootstrap.quality.duplication.corpus,
        tools: diskFixture.bootstrap.tools,
        mutationPolicy: diskFixture.bootstrap.quality.mutation,
        readGitBlob: async () => undefined,
      },
      3,
    );
    expect(diskTwinRes.ok).toBe(true);
    if (diskTwinRes.ok) expect(diskTwinRes.hash).toBe(regularTwinV3);

    const missingGitOnlyReader = await computeQualityInputsHash(
      {
        root: "/virtual",
        scanRoot: "/virtual",
        evaluatedSha: "a".repeat(40),
        baseFiles: [],
        candidateFiles: [],
        policyInputs: [],
        hasDeclaredPolicyInputs: true,
        duplicationCorpus: "src/**/*.ts",
        tools: { stryker: "10.1.1" },
        mutationPolicy: { scope: ["src/**/*.ts"], critical: [] },
        gitOnly: true,
        readGitBlob: async () => undefined,
      },
      3,
    );
    expect(missingGitOnlyReader.ok).toBe(true);
    if (missingGitOnlyReader.ok) expect(missingGitOnlyReader.hash).toMatch(/^[a-f0-9]{64}$/u);
  });
});
