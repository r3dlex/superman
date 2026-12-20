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

function createHostModulesWithoutInstallState(): string {
  const host = mkdtempSync(join(tmpdir(), "superman-host-modules-"));
  mkdirSync(join(host, ".bin"), { recursive: true });
  mkdirSync(join(host, "faketool"), { recursive: true });
  writeFileSync(join(host, "faketool", "package.json"), '{"name":"faketool","version":"1.0.0"}\n');
  writeFileSync(join(host, ".bin", "faketool"), '#!/bin/sh\necho "faketool 1.0.0"\n', { mode: 0o755 });
  return host;
}

test("a pnpm command in the fixture leaves the host's node_modules alone", (t) => {
  const host = createHostModulesWithoutInstallState();
  t.after(() => rmSync(host, { recursive: true, force: true }));
  const repo = fixture(t, "ticket/demo-01", "behavior", host);

  const result = spawnSync(join(repo.root, ".tools", "pnpm"), ["exec", "faketool", "--version"], {
    cwd: repo.root,
    encoding: "utf8",
    shell: false,
    env: { ...process.env, npm_config_offline: "true" },
  });

  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /faketool 1\.0\.0/u);
  assert.ok(existsSync(join(host, ".bin", "faketool")), "the host's node_modules was rewritten");
});

test("the fixture's gate child is bounded below the suite's own timeout", () => {
  const config = readFileSync(join(resolve(import.meta.dirname, "../.."), "vitest.config.ts"), "utf8");
  const declared = /testTimeout:\s*([\d_]+)/u.exec(config)?.[1]?.replaceAll("_", "");
  assert.ok(declared, "the suite declares no testTimeout");
  assert.ok(
    GATE_CHILD_TIMEOUT < Number(declared),
    `the fixture's child (${GATE_CHILD_TIMEOUT}ms) must be below the suite's timeout (${declared}ms)`,
  );
});

test("the fixture's replay child leaves headroom above G9's replay timeout", async () => {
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

test("fixtureEnvironment strips inherited git, forge and app variables and disables global and system git config", () => {
  const env = fixtureEnvironment();
  assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  for (const key of Object.keys(env)) {
    assert.ok(!/^(?:GIT_DIR|GIT_WORK_TREE|GITHUB_|GH_|SUPERMAN_APP_)/u.test(key), `leaked ${key}`);
  }
});

test("runOwned executes a bounded child process and captures its output", () => {
  const env = fixtureEnvironment();
  const probe = runOwned(process.execPath, ["-e", "console.log('owned-ok')"], {
    env,
    encoding: "utf8",
    shell: false,
    timeout: 10_000,
  });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0);
  assert.equal(probe.stdout.trim(), "owned-ok");
});

test("ownedSnapshot materializes a committed revision with linked node_modules outside the caller's checkout", (t) => {
  const env = fixtureEnvironment();
  const repo = fixture(t);
  const sha = repo.commit();
  const temp = mkdtempSync(join(tmpdir(), "superman-raw-snap-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const snap = ownedSnapshot(repo.root, temp, "candidate", sha, env, {});
  assert.ok(existsSync(join(snap, "src/value.ts")));
  assert.ok(existsSync(join(snap, "node_modules")));
});
