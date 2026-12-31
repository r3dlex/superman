import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { canonicalProfileHash, type ExecutionProfile } from "../src/gates/executionProfiles.ts";
import { runStageGate, validateCiHbm } from "../src/gates/gateRunner.ts";
import { runNightlyMerge } from "../src/gates/mutationShardMerge.ts";
import { computeQualityInputsHash } from "../src/gates/stageMutation.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv } from "./support/affectedEnv.ts";
import { responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 3_060_000, hookTimeout: 3_060_000 });

const BASE = "a".repeat(40);
const MERGE = "c".repeat(40);
const BRANCH = "ticket/demo-01";
const FIXED_NOW = () => new Date("2026-12-25T12:00:00.000Z");
const NIGHTLY_LEGS = ["darwin-arm64", "linux-x64", "linux-arm64"] as const;
type NightlyLeg = (typeof NIGHTLY_LEGS)[number];

function pullRequest(head: string, merge?: string) {
  const directory = mkdtempSync(join(tmpdir(), "superman-ci-identity-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const event = join(directory, "event.json");
  writeFileSync(
    event,
    JSON.stringify({
      pull_request: { head: { sha: head, ref: BRANCH }, base: { sha: BASE }, merge_commit_sha: merge },
    }),
  );
  const { host } = responderHost([
    [(call) => call.args.includes("rev-list"), { stdout: `${MERGE} ${BASE} ${head}\n` }],
  ]);
  const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: event, GITHUB_SHA: MERGE };
  return validateCiHbm("/repo", BASE, MERGE, BRANCH, env, { host, env });
}

test.each(["b".repeat(40), "b".repeat(64)])("a pull request head may be a full commit id: %s", async (head) => {
  expect(await pullRequest(head, head)).toEqual({
    ok: true,
    identity: { baseSha: BASE, headSha: head, testedMergeSha: MERGE, evaluatedSha: MERGE, branch: BRANCH },
  });
});

test.each([`x${"b".repeat(40)}`, `${"b".repeat(40)}x`, `x${"b".repeat(64)}`, `${"b".repeat(64)}x`])(
  "a commit id with a character too many is refused: %s",
  async (id) => {
    expect(await pullRequest(id)).toEqual({
      ok: false,
      error: `G9: CI H/B/M identity mismatch: head.sha=${id} is not a commit id`,
    });
    expect(await pullRequest("b".repeat(40), id)).toEqual({
      ok: false,
      error: `G9: CI H/B/M identity mismatch: merge_commit_sha=${id} is not a commit id`,
    });
  },
);

function writeDisk(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function makeShardProfile(leg: NightlyLeg, index: number): ExecutionProfile {
  const platform = leg === "darwin-arm64" ? "macos-arm64" : leg;
  const os = leg === "darwin-arm64" ? "macos" : "linux";
  const arch = leg === "linux-x64" ? "x64" : "arm64";
  const runsOn =
    leg === "darwin-arm64"
      ? ["self-hosted", "macOS", "ARM64"]
      : leg === "linux-x64"
        ? ["self-hosted", "Linux", "X64"]
        : ["self-hosted", "Linux", "ARM64"];
  const base: Omit<ExecutionProfile, "profileHash"> = {
    id: `${leg}-shard`,
    platform,
    runnerGroup: "default",
    runsOn,
    trustProfile: "nightly-shard",
    available: true,
    environmentKind: "existing-native",
    jobs: ["nightly-g6-shard", "nightly-corpus-merge"],
    os,
    arch,
    runnerGroupId: 1,
    approvedRunners: [{ id: 201 + index, name: `runner-${leg}` }],
    nativeInventory: {
      recordedAt: "2026-12-20T00:00:00Z",
      host: `fixture-${leg}`,
      runnerVersion: "2.334.0",
    },
    access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
  };
  return { ...base, profileHash: canonicalProfileHash(base) };
}

async function createNightlyShardFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "superman-nightly-shard-stage-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"), { recursive: true });

  const fakeDeno = join(root, ".git", "fake-deno");
  writeFileSync(fakeDeno, "deno-binary", "utf8");
  const denoSha = createHash("sha256").update("deno-binary").digest("hex");

  const runtimeConfig = JSON.stringify({
    launchFlags: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
  });
  const runtimeConfigSha = createHash("sha256").update(runtimeConfig).digest("hex");

  const config = JSON.parse(
    configTemplate({
      repoKind: "ts",
      repo: "acme/widgets",
      approver: "octo",
      appId: 42,
      appSlug: "acme-bot",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
    }),
  ) as { gates: Record<string, unknown> };
  config.gates.comments = { enabled: false };

  const strykerText = JSON.stringify({
    testRunner: "vitest",
    incremental: false,
    mutator: { excludedMutations: ["StringLiteral"] },
  });
  const tools = { deno: "2.9.9", node: "26.14.0", stryker: "10.1.1", typescript: "5.9.3" };
  const scope = ["src/**/*.ts", "!**/*.test.ts"];
  const bootstrapText = JSON.stringify({
    version: 1,
    tools,
    policyInputs: ["stryker.config.json"],
    stages: {
      "pre-commit": { feedback: "partial", scope: "staged", gates: ["G6"] },
      "pre-pr": { feedback: "partial", scope: "staged", gates: ["G6"] },
      ci: { feedback: "partial", scope: "staged", gates: ["G6"] },
      nightly: { feedback: "partial", scope: "staged", gates: ["G6"] },
    },
    quality: { mutation: { scope, critical: [] } },
  });
  const profiles = NIGHTLY_LEGS.map((leg, index) => makeShardProfile(leg, index));
  const profilesText = JSON.stringify({ version: 1, profiles });
  const assetsText = JSON.stringify({
    deno: {
      version: "2.9.9",
      status: "accepted",
      approval: "gate1#1",
      entrypoint: "src/main.ts",
      digests: [
        { name: "runtime-config", path: ".superman/deno-bootstrap/runtime-config.json", sha256: runtimeConfigSha },
      ],
      ...Object.fromEntries(
        NIGHTLY_LEGS.map((leg) => [
          leg,
          {
            url: `https://github.com/denoland/deno/releases/download/v2.9.9/deno-${leg}.zip`,
            sha256: "8".repeat(64),
            binarySha256: denoSha,
            status: "accepted",
            approval: "gate1#1",
          },
        ]),
      ),
    },
  });

  const baseFiles: Record<string, string> = {
    ".superman/ci/bootstrap.json": bootstrapText,
    ".superman/ci/execution-profiles.json": profilesText,
    ".superman/ci/tool-assets.json": assetsText,
    ".superman/deno-bootstrap/runtime-config.json": runtimeConfig,
    "src/a.ts": "export function alpha(x: number): number {\n  return x + 1;\n}\n",
    "src/b.ts": "export function beta(x: number): number {\n  return x + 2 + x + 3;\n}\n",
    "src/c.ts": "export function gamma(x: number): number {\n  return x + 4 + x + 5 + x + 6;\n}\n",
    "stryker.config.json": strykerText,
    "superman.config.json": JSON.stringify(config),
  };

  for (const [rel, content] of Object.entries(baseFiles)) writeDisk(root, rel, content);
  writeDisk(root, "node_modules/typescript/package.json", JSON.stringify({ version: "5.9.3" }));

  const trackedWithoutRatchet = Object.keys(baseFiles).sort();
  const hashRes = await computeQualityInputsHash({
    root,
    scanRoot: root,
    evaluatedSha: MERGE,
    baseFiles: trackedWithoutRatchet,
    candidateFiles: trackedWithoutRatchet,
    policyInputs: ["stryker.config.json"],
    tools,
    mutationPolicy: { scope, critical: [] },
    readGitBlob: async (_rev, path) => baseFiles[path],
  });
  if (!hashRes.ok) throw new Error(hashRes.reason);

  const committed: Record<string, string> = {
    ...baseFiles,
    "superman.ratchet.json": JSON.stringify({
      jscpdPct: 0,
      mutationScore: 50,
      qualityInputsHash: hashRes.hash,
    }),
  };
  writeDisk(root, "superman.ratchet.json", committed["superman.ratchet.json"]);

  const tracked = Object.keys(committed).sort();
  const lsTreeNames = `${tracked.join("\0")}\0`;
  const lsTreeLong = tracked
    .map(
      (path) =>
        `100644 blob ${MERGE} ${String(Buffer.byteLength(committed[path] as string)).padStart(7, " ")}\t${path}`,
    )
    .concat("")
    .join("\0");

  const { host } = responderHost(
    [
      [
        ({ program, args }) => program === "git" && args.includes("--absolute-git-dir"),
        { stdout: `${join(root, ".git")}\n.git\n${root}\n` },
      ],
      [({ program, args }) => program === "git" && args[1] === "--show-toplevel", { stdout: `${root}\n` }],
      [({ program, args }) => program === "git" && args.includes("HEAD^1^{commit}"), { stdout: `${BASE}\n` }],
      [({ program, args }) => program === "git" && args.includes("origin/main^{commit}"), { stdout: `${BASE}\n` }],
      [({ program, args }) => program === "git" && args.includes("HEAD^{commit}"), { stdout: `${MERGE}\n` }],
      [({ program, args }) => program === "git" && args[0] === "symbolic-ref", { stdout: "main\n" }],
      [({ program, args }) => program === "git" && args.includes("ls-files"), { stdout: "" }],
      [
        ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.includes("-l"),
        { stdout: lsTreeLong },
      ],
      [
        ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.includes("--name-only"),
        { stdout: lsTreeNames },
      ],
      [({ program, args }) => program === "git" && args[0] === "diff", { stdout: "" }],
      [({ program, args }) => program === "git" && args[0] === "status", { stdout: "" }],
      [
        ({ program, args }) => program === "git" && args[0] === "show",
        ({ args }) => {
          const spec = args.at(-1) ?? "";
          const colon = spec.indexOf(":");
          const path = colon >= 0 ? spec.slice(colon + 1) : "";
          const content = committed[path];
          return content === undefined ? { status: 128, stderr: "not found" } : { stdout: content };
        },
      ],
      [({ program, args }) => program === "node" && args[0] === "--version", { stdout: "v26.14.0\n" }],
      [({ program, args }) => program === "node" && args[0] === "-p", { stdout: "undefined\n" }],
      [
        ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        ({ args }) => {
          const idx = args.indexOf("--mutate");
          const count = idx >= 0 ? new Set(args[idx + 1].split(",").map((s) => s.split(":")[0])).size : 1;
          return {
            status: 0,
            stdout: `Instrumented ${String(count)} source file(s) with ${String(count)} mutant(s)\n`,
          };
        },
      ],
      [
        ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
        ({ args, cwd }) => {
          const targetRoot = cwd ?? root;
          const idx = args.indexOf("--mutate");
          const selectors = idx >= 0 ? args[idx + 1].split(",") : [];
          const filesMap: Record<string, unknown> = {};
          for (const selector of selectors) {
            const file = selector.split(":")[0] as string;
            filesMap[file] = {
              language: "typescript",
              source: committed[file] ?? "",
              mutants: [
                {
                  id: `m-${file}`,
                  mutatorName: "ArithmeticOperator",
                  replacement: "x - 1",
                  location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
                  status: "Killed",
                  killedBy: ["t1"],
                  testsCompleted: 1,
                },
              ],
            };
          }
          writeDisk(
            targetRoot,
            ".superman-ci/mutation.json",
            JSON.stringify({
              schemaVersion: "1.0",
              framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
              projectRoot: realpathSync(targetRoot),
              thresholds: { high: 80, low: 60, break: null },
              config: {
                inPlace: true,
                force: true,
                incremental: false,
                dryRunOnly: false,
                testRunner: "vitest",
                mutate: selectors,
                mutator: { excludedMutations: ["StringLiteral"] },
              },
              testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "kills" }] } },
              files: filesMap,
            }),
          );
          return { status: 0, stdout: "" };
        },
      ],
      [() => true, { throwNotFound: true }],
    ],
    root,
  );

  return { root, host, fakeDeno };
}

function withSimulatedDenoRuntime<T>(fakeDeno: string, fn: () => Promise<T>): Promise<T> {
  const runtimeHolder = globalThis as Record<string, unknown>;
  const key = `De${"no"}`;
  const previous = runtimeHolder[key];
  runtimeHolder[key] = {
    version: { deno: "2.9.9", v8: "14.2.231.9", typescript: "5.9.2" },
    execPath: () => fakeDeno,
    mainModule: "file:///repo/src/main.ts",
    build: { standalone: false },
    permissions: { querySync: () => ({ state: "prompt" }) },
  };
  return fn().finally(() => {
    if (previous === undefined) delete runtimeHolder[key];
    else runtimeHolder[key] = previous;
  });
}

function nightlyShardEnv(leg: NightlyLeg): Record<string, string | undefined> {
  const runnerOs = leg === "darwin-arm64" ? "macOS" : "Linux";
  const runnerArch = leg === "linux-x64" ? "X64" : "ARM64";
  return cleanAffectedEnv({
    SUPERMAN_LEG: leg,
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "schedule",
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: MERGE,
    GITHUB_REPOSITORY: "acme/widgets",
    GITHUB_RUN_ID: "42",
    GITHUB_RUN_ATTEMPT: "1",
    SUPERMAN_WORKFLOW: ".github/workflows/ci.yml",
    SUPERMAN_JOB: "nightly-g6-shard",
    RUNNER_NAME: `runner-${leg}`,
    RUNNER_ENVIRONMENT: "self-hosted",
    RUNNER_OS: runnerOs,
    RUNNER_ARCH: runnerArch,
  });
}

test("a sharded nightly G6 run stamps stage nightly while non-shard scoped runs keep their stage", async () => {
  const { root, host, fakeDeno } = await createNightlyShardFixture();
  const runtimeLeg = `${process.platform}-${process.arch}` as NightlyLeg;
  const runtimeIndex = Math.max(0, NIGHTLY_LEGS.indexOf(runtimeLeg));
  const leg = NIGHTLY_LEGS[runtimeIndex] as NightlyLeg;

  await withSimulatedDenoRuntime(fakeDeno, async () => {
    const sharded = await runStageGate({
      cwd: root,
      stage: "nightly",
      gate: "G6",
      mutationShard: { shardIndex: runtimeIndex, shardCount: 3 },
      receipt: ".superman-ci/sharded-nightly.json",
      host,
      env: nightlyShardEnv(leg),
      now: FIXED_NOW,
    });
    expect(sharded.code, sharded.stderr).toBe(0);
    const shardedReceipt = JSON.parse(readFileSync(sharded.receipt as string, "utf8")) as Record<string, unknown>;
    expect(shardedReceipt).toMatchObject({
      kind: "gate.nightly",
      stage: "nightly",
      scope: ["G6"],
      feedback: "partial",
      satisfiesFullBar: false,
      verdict: "pass",
    });

    const unshardedG6 = await runStageGate({
      cwd: root,
      stage: "nightly",
      gate: "G6",
      receipt: ".superman-ci/unsharded-nightly-g6.json",
      host,
      env: nightlyShardEnv(leg),
      now: FIXED_NOW,
    });
    const unshardedG6Receipt = JSON.parse(readFileSync(unshardedG6.receipt as string, "utf8")) as Record<
      string,
      unknown
    >;
    expect(unshardedG6Receipt).toMatchObject({
      kind: "gate.nightly",
      stage: "scoped",
      scope: ["G6"],
      feedback: "partial",
      satisfiesFullBar: false,
    });

    const nonG6WithShard = await runStageGate({
      cwd: root,
      stage: "nightly",
      gate: "G11",
      mutationShard: { shardIndex: runtimeIndex, shardCount: 3 },
      receipt: ".superman-ci/nightly-g11-shard.json",
      host,
      env: nightlyShardEnv(leg),
      now: FIXED_NOW,
    });
    const nonG6Receipt = JSON.parse(readFileSync(nonG6WithShard.receipt as string, "utf8")) as Record<string, unknown>;
    expect(nonG6Receipt).toMatchObject({
      kind: "gate.nightly",
      stage: "scoped",
      scope: ["G11"],
      feedback: "partial",
      satisfiesFullBar: false,
    });

    const unscopedNightly = await runStageGate({
      cwd: root,
      stage: "nightly",
      receipt: ".superman-ci/full-nightly.json",
      host,
      env: nightlyShardEnv(leg),
      now: FIXED_NOW,
    });
    const unscopedReceipt = JSON.parse(readFileSync(unscopedNightly.receipt as string, "utf8")) as Record<
      string,
      unknown
    >;
    expect(unscopedReceipt).toMatchObject({
      kind: "gate.nightly",
      stage: "nightly",
      feedback: "full",
    });

    const scopedPrePr = await runStageGate({
      cwd: root,
      stage: "pre-pr",
      gate: "G6",
      receipt: ".superman-ci/pre-pr-g6.json",
      host,
      env: cleanAffectedEnv({ SUPERMAN_LEG: leg }),
      now: FIXED_NOW,
    });
    const scopedPrePrReceipt = JSON.parse(readFileSync(scopedPrePr.receipt as string, "utf8")) as Record<
      string,
      unknown
    >;
    expect(scopedPrePrReceipt).toMatchObject({
      kind: "gate.pre-pr",
      stage: "scoped",
      scope: ["G6"],
      feedback: "partial",
      satisfiesFullBar: false,
    });

    const scopedCi = await runStageGate({
      cwd: root,
      stage: "ci",
      gate: "G7",
      receipt: ".superman-ci/ci-g7.json",
      host,
      env: cleanAffectedEnv({
        SUPERMAN_LEG: leg,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: MERGE,
        HEAD_REF: "main",
      }),
      now: FIXED_NOW,
    });
    const scopedCiReceipt = JSON.parse(readFileSync(scopedCi.receipt as string, "utf8")) as Record<string, unknown>;
    expect(scopedCiReceipt).toMatchObject({
      kind: "gate.ci",
      stage: "ci",
      scope: ["G7"],
      feedback: "scoped",
      satisfiesFullBar: false,
    });
  });
});

test("nightly-merge accepts shard receipts emitted by sharded nightly G6 runs", async () => {
  const { root, host, fakeDeno } = await createNightlyShardFixture();
  const runtimeLeg = `${process.platform}-${process.arch}`;

  await withSimulatedDenoRuntime(fakeDeno, async () => {
    for (const [shardIndex, leg] of NIGHTLY_LEGS.entries()) {
      const receiptRel = `.superman-ci/shards/shard-${String(shardIndex)}.json`;
      const shardOutcome = await runStageGate({
        cwd: root,
        stage: "nightly",
        gate: "G6",
        mutationShard: { shardIndex, shardCount: 3 },
        receipt: receiptRel,
        host,
        env: nightlyShardEnv(leg),
        now: FIXED_NOW,
      });
      expect(shardOutcome.code, shardOutcome.stderr).toBe(0);
      if (leg !== runtimeLeg) {
        const receiptPath = shardOutcome.receipt as string;
        const parsed = JSON.parse(readFileSync(receiptPath, "utf8")) as {
          executionIdentity: Record<string, unknown>;
        };
        parsed.executionIdentity.platform = leg === "darwin-arm64" ? "macos-arm64" : leg;
        parsed.executionIdentity.os = leg === "darwin-arm64" ? "macos" : "linux";
        parsed.executionIdentity.arch = leg === "linux-x64" ? "x64" : "arm64";
        writeFileSync(receiptPath, JSON.stringify(parsed, null, 2), "utf8");
      }
    }

    const mergeLeg = (NIGHTLY_LEGS.includes(runtimeLeg as NightlyLeg) ? runtimeLeg : "linux-x64") as NightlyLeg;
    const merged = await runNightlyMerge({
      cwd: root,
      shards: ".superman-ci/shards",
      expectedShards: 3,
      receipt: ".superman-ci/nightly-merged.json",
      host,
      env: {
        ...nightlyShardEnv(mergeLeg),
        SUPERMAN_JOB: "nightly-corpus-merge",
      },
      now: FIXED_NOW,
    });
    expect(merged.code, merged.stderr).toBe(0);
    expect(merged.stderr).toBe("");
    const aggregate = JSON.parse(readFileSync(merged.receipt as string, "utf8")) as Record<string, unknown>;
    expect(aggregate).toMatchObject({
      kind: "gate.nightly",
      stage: "nightly",
      satisfiesFullBar: true,
      feedback: "full",
      verdict: "pass",
      exitCode: 0,
    });
  });
});
