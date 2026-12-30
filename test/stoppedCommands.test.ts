import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { cleanAffectedEnv } from "./support/affectedEnv.ts";
import { git, initRepo } from "./support/git.ts";
import { ciProfile, hostStoppedDuring, stopFixture } from "./support/stopRun.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function hostOfFreshModules(question: string) {
  vi.resetModules();
  const { listenForStop } = await import("../src/exec.ts");
  expect(listenForStop).toBeTypeOf("function");
  const host = hostStoppedDuring(question);
  listenForStop(host, () => {});
  return host;
}

async function runStopped(question: string, args: readonly string[], cwd: string, env: Record<string, string> = {}) {
  const host = await hostOfFreshModules(question);
  const { run } = await import("../src/cli.ts");
  return run(args, { cwd, host, env: cleanAffectedEnv(env) });
}

test("a gate that found nothing to refuse fails its result and its receipt when a signal came before it", async () => {
  const { cwd } = stopFixture("ends with 0");
  directories.push(cwd);
  writeFileSync(join(cwd, "package.json"), '{"name":"fixture","packageManager":"pnpm@11.0.0"}\n');
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "change a protected field");
  const args = ["gate", "pre-pr", "--gate", "G4", "--base", "main", "--receipt", ".superman-ci/g4.json"];

  const result = await runStopped(":package.json", args, cwd);

  expect(result).toMatchObject({ code: 1, stdout: "" });
  const receipt = JSON.parse(readFileSync(join(cwd, ".superman-ci", "g4.json"), "utf8"));
  expect(receipt).toMatchObject({ verdict: "fail", exitCode: 1, satisfiesFullBar: false });
  expect(receipt.results).toEqual([
    { gate: "G4", status: "fail", reason: "superman was stopped by SIGINT, so this result does not count: pass" },
  ]);
});

test("every gate of a stopped run fails and names the signal, whether its turn came before the signal or after it", async () => {
  const { cwd } = stopFixture("ends with 0");
  directories.push(cwd);
  const baseline = { jscpdPct: 0, mutationScore: 90, qualityInputsHash: "a".repeat(64) };
  writeFileSync(join(cwd, "superman.ratchet.json"), JSON.stringify(baseline));
  writeFileSync(join(cwd, "stryker.config.json"), JSON.stringify({ testRunner: "vitest", inPlace: true }));
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "change");
  const args = ["gate", "pre-pr", "--base", "HEAD", "--receipt", ".superman-ci/all.json"];

  const result = await runStopped("tool.mjs typecheck", args, cwd);

  expect(result).toMatchObject({ code: 1, stdout: "" });
  const { results } = JSON.parse(readFileSync(join(cwd, ".superman-ci", "all.json"), "utf8"));
  const stopped = "superman was stopped by SIGINT, so this result does not count:";
  const untrue = "G6: only a spec-kind PR can initialize or refresh a recorded baseline";
  for (const entry of results)
    expect(entry).toMatchObject({ status: "fail", reason: expect.stringContaining(stopped) });
  expect(results).toContainEqual({ gate: "G4", status: "fail", reason: `${stopped} pass` });
  expect(results).toContainEqual(expect.objectContaining({ gate: "G6", reason: `${stopped} fail: ${untrue}` }));
});

test("init writes nothing after a signal, although Git's failed answer names no other hook manager", async () => {
  const cwd = initRepo("superman-stopped-init-");
  const outside = mkdtempSync(join(tmpdir(), "superman-stopped-profile-"));
  directories.push(cwd, outside);
  git(cwd, "commit", "-q", "--allow-empty", "-m", "init");
  git(cwd, "config", "--local", "core.hooksPath", "other-hooks");
  const profile = join(outside, "profile.json");
  writeFileSync(profile, ciProfile());
  const args = ["init", "--ci-profile", profile, "--approver", "octo-approver", "--app-slug", "acme-agent"];

  const result = await runStopped("config --local --get core.hooksPath", args, cwd, { SUPERMAN_APP_ID: "123456" });

  expect(result).toEqual({ code: 1, stdout: "", stderr: "init: stopped by SIGINT; nothing was written\n" });
  expect(git(cwd, "status", "--porcelain", "--ignored")).toBe("");
});

test("muex stopped by a signal is a failed command that names the signal, not an overflow", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "superman-stopped-muex-"));
  directories.push(cwd);
  mkdirSync(join(cwd, "bin"));
  writeFileSync(join(cwd, "bin", "mix"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  writeFileSync(join(cwd, "mix.exs"), "defmodule Plain.MixProject do\n  def project, do: [app: :plain]\nend\n");
  const host = await hostOfFreshModules("mix test");
  const { createMuexAdapter } = await import("../src/gates/muexEngine.ts");

  const env = cleanAffectedEnv({ PATH: `${join(cwd, "bin")}:${process.env.PATH ?? ""}` });
  const result = await createMuexAdapter().runControl({ cwd, env, host, timeoutMs: 20_000 });

  expect(result).toEqual({
    ok: false,
    kind: "failed-command",
    reason: "G6: unmutated mix test control failed: spawn mix ECANCELED: superman was stopped by SIGINT",
  });
});
