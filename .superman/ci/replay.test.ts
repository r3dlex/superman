// The owned snapshot's tool surface. A snapshot is the reviewed tree as the
// measurement sees it, so every command the reviewed tree's bin directory
// carries must be reachable from the snapshot: the declared critical cases
// run inside the measurement, and their gates probe tools the measurement
// itself never uses.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fixtureEnvironment } from "./fixture-env.ts";
import { fixture } from "./raw-fixture.ts";
import { ownedSnapshot, REPLAY_TIMEOUT_MS, replayBehavior, runOwned } from "./replay.ts";

test("replayBehavior runs Vitest with a 90-second timeout while keeping tsrs at 20 seconds", (t) => {
  const repo = fixture(t, "ticket/demo-01");
  repo.write("src/value.ts", "export const value = 0; export function newValue() { return 1; }\n");
  repo.write(
    "test/value.test.ts",
    'import { expect, test } from "vitest"; import { newValue } from "../src/value.ts"; test("new export", () => expect(newValue()).toBe(1));\n',
  );
  const head = repo.commit();
  const env = { ...fixtureEnvironment(), PATH: `${join(repo.root, ".tools")}${delimiter}${fixtureEnvironment().PATH}` };
  const observed: { command: string; args: string[]; timeout: number }[] = [];
  const evidence: Record<string, unknown> = {};
  const tools: Record<string, unknown> = {};

  replayBehavior(repo.root, repo.baseSha, head, env, evidence, tools, (command, args, options) => {
    observed.push({ command, args, timeout: options.timeout });
    return runOwned(command, args, options);
  });

  const pnpmVersionTimeouts = observed.filter((call) => call.args.includes("--version")).map((call) => call.timeout);
  const vitestTimeouts = observed.filter((call) => call.args.includes("vitest")).map((call) => call.timeout);
  const tsrsTimeouts = observed.filter((call) => call.args.includes("tsrs")).map((call) => call.timeout);
  assert.deepEqual(pnpmVersionTimeouts, [10_000]);
  assert.deepEqual(vitestTimeouts, [REPLAY_TIMEOUT_MS, REPLAY_TIMEOUT_MS]);
  assert.equal(REPLAY_TIMEOUT_MS, 90_000);
  assert.deepEqual(tsrsTimeouts, [20_000, 20_000]);
});

test("the snapshot carries the reviewed tree's whole tool surface", (t) => {
  const repo = fixture(t, "ticket/demo-01");
  const temporary = mkdtempSync(join(tmpdir(), "superman-snapshot-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const head = repo.git("rev-parse", "HEAD").trim();

  const snapshot = ownedSnapshot(repo.root, temporary, "candidate", head, fixtureEnvironment());

  const commands = readdirSync(join(repo.root, "node_modules", ".bin"));
  assert.ok(commands.includes("tsrs"), "the reviewed tree carries no tsrs command");
  for (const command of commands)
    assert.ok(existsSync(join(snapshot, "node_modules", ".bin", command)), `${command} is missing from the snapshot`);
  // And the command runs from the snapshot, the way a gate's tool probe
  // runs it: the fixture's own pnpm, so the probe needs no network.
  const probe = spawnSync(join(repo.root, ".tools", "pnpm"), ["exec", "tsrs", "--version"], {
    cwd: snapshot,
    encoding: "utf8",
    shell: false,
    env: { ...fixtureEnvironment(), PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false" },
  });
  assert.equal(probe.status, 0, `${probe.stdout}${probe.stderr}`);
  assert.match(probe.stdout, /tsrs/u);
});
