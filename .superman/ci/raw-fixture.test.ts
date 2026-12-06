// The shared raw fixture must not let a pnpm command reach the host's
// node_modules. The fixture reaches it by a symlink, so a pnpm command that
// installs rewrites the host's tree through that link: the host's tools
// disappear, and every later run in the host fails with a command that is
// "not found" although its binary is on disk.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  fixture,
  fixtureEnvironment,
  GATE_CHILD_TIMEOUT,
  ownedSnapshot,
  REPLAY_CHILD_TIMEOUT,
  runOwned,
} from "./raw-fixture.ts";

/**
 * A host tree with one tool and no install state. pnpm decides a tree is out
 * of date when it carries no state of its own, and the install it starts then
 * prunes the tree it finds. The fixture's tree is reached by a symlink, so
 * the pruning lands on the host.
 */
function hostModules(): string {
  const host = mkdtempSync(join(tmpdir(), "superman-host-modules-"));
  mkdirSync(join(host, ".bin"), { recursive: true });
  mkdirSync(join(host, "faketool"), { recursive: true });
  writeFileSync(join(host, "faketool", "package.json"), '{"name":"faketool","version":"1.0.0"}\n');
  writeFileSync(join(host, ".bin", "faketool"), '#!/bin/sh\necho "faketool 1.0.0"\n', { mode: 0o755 });
  return host;
}

test("a pnpm command in the fixture leaves the host's node_modules alone", (t) => {
  const host = hostModules();
  t.after(() => rmSync(host, { recursive: true, force: true }));
  const repo = fixture(t, "ticket/demo-01", "behavior", host);

  const result = spawnSync(join(repo.root, ".tools", "pnpm"), ["exec", "faketool", "--version"], {
    cwd: repo.root,
    encoding: "utf8",
    shell: false,
    // The command must not reach the network: the fixture's own dependencies
    // are installed in the host, and the store is not consulted here.
    env: { ...process.env, npm_config_offline: "true" },
  });

  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /faketool 1\.0\.0/u);
  // The host still holds the tool the fixture's command ran.
  assert.ok(existsSync(join(host, ".bin", "faketool")), "the host's node_modules was rewritten");
});

test("the fixture's gate child is bounded below the suite's own timeout", () => {
  // A child that outlives the suite makes the suite time out, and a timeout
  // is an ambiguous mutation outcome: the gate refuses a run that reports
  // one, so the first measurement was refused with nineteen of them.
  const config = readFileSync(join(resolve(import.meta.dirname, "../.."), "vitest.config.ts"), "utf8");
  const declared = /testTimeout:\s*([\d_]+)/u.exec(config)?.[1]?.replaceAll("_", "");
  assert.ok(declared, "the suite declares no testTimeout");
  assert.ok(
    GATE_CHILD_TIMEOUT < Number(declared),
    `the fixture's child (${GATE_CHILD_TIMEOUT}ms) must be below the suite's timeout (${declared}ms)`,
  );
});

test("the fixture's replay child leaves headroom above G9's replay timeout", async () => {
  // A computed URL keeps the Deno operational module's ambient Deno declarations out of the Node typecheck.
  const replayUrl = pathToFileURL(resolve(import.meta.dirname, "../deno-bootstrap/replay.ts"));
  const { REPLAY_TIMEOUT_MS } = (await import(replayUrl.href)) as { REPLAY_TIMEOUT_MS: number };
  assert.ok(
    REPLAY_CHILD_TIMEOUT > REPLAY_TIMEOUT_MS,
    `the fixture's replay child (${REPLAY_CHILD_TIMEOUT}ms) must exceed G9's replay timeout (${REPLAY_TIMEOUT_MS}ms)`,
  );
});

test("raw-fixture runGate drives the Deno operational raw-gates evaluator", (t) => {
  const repo = fixture(t);
  repo.commit();
  const result = repo.runGate("G4");
  assert.equal(result.status, 0, result.output);
  assert.equal(result.receipt?.results?.[0]?.gate, "G4");
  assert.equal(result.receipt?.results?.[0]?.status, "pass");
});

test("raw-fixture exports self-contained fixtureEnvironment, runOwned, and ownedSnapshot helpers", (t) => {
  const env = fixtureEnvironment();
  assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  for (const key of Object.keys(env)) {
    assert.ok(!/^(?:GIT_DIR|GIT_WORK_TREE|GITHUB_|GH_|SUPERMAN_APP_)/u.test(key), `leaked ${key}`);
  }
  const probe = runOwned(process.execPath, ["-e", "console.log('owned-ok')"], {
    env,
    encoding: "utf8",
    shell: false,
    timeout: 10_000,
  });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0);
  assert.equal(probe.stdout.trim(), "owned-ok");
  const repo = fixture(t);
  const sha = repo.commit();
  const temp = mkdtempSync(join(tmpdir(), "superman-raw-snap-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const snap = ownedSnapshot(repo.root, temp, "candidate", sha, env, {});
  assert.ok(existsSync(join(snap, "src/value.ts")));
  assert.ok(existsSync(join(snap, "node_modules")));
});
