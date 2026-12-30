import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { canonicalProfileHash, type ExecutionProfile } from "../src/gates/executionProfiles.ts";
import { runNightlyMerge } from "../src/gates/mutationShardMerge.ts";
import { affectedTestConfig } from "./support/affectedEnv.ts";
import { responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const COMMIT = "a".repeat(40);
const PROFILE: Omit<ExecutionProfile, "profileHash"> = {
  id: "linux-x64",
  platform: "linux-x64",
  runnerGroup: "ci",
  runsOn: ["self-hosted"],
  trustProfile: "read-only",
  available: true,
  environmentKind: "existing-native",
  nativeInventory: { recordedAt: "2026-01-01", host: "ci-1", runnerVersion: "2.330.0" },
  jobs: ["nightly"],
  os: "linux",
  arch: "x64",
  runnerGroupId: 1,
  approvedRunners: [{ id: 1, name: "ci-1" }],
  access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
};
const SHARD_RECEIPT = {
  schema: "superman.receipt/1",
  kind: "gate.nightly",
  baseSha: COMMIT,
  headSha: COMMIT,
  testedMergeSha: COMMIT,
  evaluatedSha: COMMIT,
  results: [{ gate: "G6", status: "pass" }],
  verdict: "pass",
  startedAt: "2026-01-01T00:00:00.000Z",
  durationMs: 1,
  executionIdentity: { runId: 1 },
  quality: { shard: { shardIndex: 0 } },
};

async function mergeWithDenoDigest(sha256: string): Promise<string> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "superman-merge-policy-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "shards"));
  writeFileSync(join(root, "superman.config.json"), JSON.stringify(affectedTestConfig()));
  writeFileSync(join(root, "shards", "shard-0.json"), JSON.stringify(SHARD_RECEIPT));
  const committed: Record<string, unknown> = {
    ".superman/ci/bootstrap.json": { tools: { node: "24.0.0" } },
    ".superman/ci/execution-profiles.json": {
      version: 1,
      profiles: [{ ...PROFILE, profileHash: canonicalProfileHash(PROFILE) }],
    },
    ".superman/ci/tool-assets.json": { deno: { version: "2.9.8", digests: [{ name: "deno", sha256 }] } },
  };
  const { host } = responderHost([
    [(call) => call.args.includes("--absolute-git-dir"), { stdout: `${root}/.git\n${root}/.git\n${root}\n` }],
    [(call) => call.args.includes("--show-toplevel"), { stdout: `${root}\n` }],
    [(call) => call.args.includes("ls-files"), { stdout: "" }],
    [
      (call) => call.args.includes("ls-tree"),
      {
        stdout: Object.keys(committed)
          .map((path) => `100644 blob ${COMMIT} 1\t${path}\0`)
          .join(""),
      },
    ],
    [
      (call) => call.args.includes("show"),
      (call) => ({ stdout: JSON.stringify(committed[call.args.at(-1)?.slice(COMMIT.length + 1) ?? ""]) }),
    ],
  ]);
  const outcome = await runNightlyMerge({
    cwd: root,
    host,
    env: {},
    shards: "shards",
    expectedShards: 1,
    receipt: ".git/receipt.json",
  });
  return outcome.stderr;
}

test("the pinned Deno digest has to be a whole SHA-256 value", async () => {
  const digest = "0".repeat(64);
  expect(await mergeWithDenoDigest(digest)).toBe(
    "G6: superman.ratchet.json is missing; product mutation baseline is uninitialized\n",
  );
  const refused = "G6: invalid .superman/ci/tool-assets.json deno.digests entry\n";
  expect(await mergeWithDenoDigest(`x${digest}`)).toBe(refused);
  expect(await mergeWithDenoDigest(`${digest}x`)).toBe(refused);
});
