import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { runStageGate } from "../src/gates/gateRunner.ts";
import { runNightlyMerge } from "../src/gates/mutationShardMerge.ts";
import { affectedTestConfig } from "./support/affectedEnv.ts";
import { responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const COMMIT = "a".repeat(40);
const REFUSED = "receipt cannot overwrite tracked inputs, Git metadata, or paths outside allowed roots";

function repository() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "superman-receipt-path-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, "superman.config.json"), JSON.stringify(affectedTestConfig()));
  const { host } = responderHost([
    [(call) => call.args.includes("--absolute-git-dir"), { stdout: `${root}/.git\n${root}/.git\n${root}\n` }],
    [(call) => call.args.includes("--show-toplevel"), { stdout: `${root}\n` }],
    [(call) => call.args.includes("--verify"), { stdout: `${COMMIT}\n` }],
    [(call) => call.args.includes("symbolic-ref"), { stdout: "topic\n" }],
    [(call) => call.args.includes("ls-files"), { stdout: "" }],
  ]);
  return { cwd: root, host, env: {} };
}

describe.each([
  ["gate ci", (receipt: string) => runStageGate({ ...repository(), stage: "ci", receipt })],
  [
    "gate nightly-merge",
    (receipt: string) => runNightlyMerge({ ...repository(), shards: "shards", expectedShards: 1, receipt }),
  ],
])("%s", (label, run) => {
  test.each([
    ".git/receipt.json",
    ".git/receipt-12.json",
    ".git/superman/gate.json",
    ".git/superman/receipts/gate.json",
    ".superman-ci/nightly/gate.json",
  ])("writes its receipt to %s", async (receipt) => {
    const { code, receipt: file = "" } = await run(receipt);
    expect({ code, written: file.endsWith(`/${receipt}`) && existsSync(file) }).toEqual({ code: 1, written: true });
  });

  test.each([
    ".git/hooks/receipt.json",
    ".git/receipt.json.lock",
    "docs/.superman-ci/gate.json",
    ".superman-ci/gate.json.txt",
  ])("refuses to write its receipt to %s", async (receipt) => {
    expect(await run(receipt)).toEqual({ code: 2, stdout: "", stderr: `${label}: ${REFUSED}\n` });
  });
});
