// Critical case: approval-and-credential-boundaries (Deno twin).
// Decisions: fixture-env.ts, the credential filter of every tool's environment;
// raw-gates.ts, a raw receipt's merge authority.
//
// The caller's environment carries credentials. Each case runs the twin's
// raw-gates G7 through the bridge over a fixture whose pnpm writes the
// environment it was given and then reports a version the pin refuses, so the
// gate stops at its first tool. The case reads what reached that tool.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { fixtureContext } from "../../ci/critical/fixture-context.ts";
import { fixture } from "../../ci/raw-fixture.ts";
import { runRawGates } from "./bridge.ts";

/** The caller's credentials and pull-request identity: none of them may reach a tool. */
const CREDENTIALS: Record<string, string> = {
  GIT_CREDENTIAL_FIXTURE: "caller-git-credential",
  GITHUB_TOKEN: "caller-github-token",
  GH_TOKEN: "caller-gh-token",
  SUPERMAN_APP_PRIVATE_KEY: "caller-app-key",
  HEAD_SHA: "caller-head-sha",
  BASE_SHA: "caller-base-sha",
  BASE_REF: "main",
};
/** The caller's ordinary settings, which the filter keeps. */
const ORDINARY: Record<string, string> = {
  SUPERMAN_CRITICAL_SETTING: "kept",
  KEEP_GIT_SETTING: "kept",
};

/** Run G7 with the caller's environment and return what the gate's first tool received. */
function toolEnvironment() {
  const repo = fixture(fixtureContext(), "spec/demo");
  repo.commit();
  const dump = join(repo.root, ".git", "tool-environment.json");
  const pnpm = join(repo.root, ".tools/pnpm");
  rmSync(pnpm, { force: true });
  writeFileSync(
    pnpm,
    `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env));\nconsole.log("0.0.0-environment-probe");\n`,
    { mode: 0o755 },
  );
  const run = runRawGates(repo, ["--gate", "G7"], { HEAD_REF: "spec/demo", ...CREDENTIALS, ...ORDINARY });
  const received = existsSync(dump) ? (JSON.parse(readFileSync(dump, "utf8")) as Record<string, string>) : undefined;
  return { ...run, received };
}

test("no caller credential reaches a gate's tool", () => {
  const run = toolEnvironment();
  expect(run.received, run.output).toBeDefined();
  // The intended rejection assertion: the credentials and the caller's branch identity that reached the tool.
  expect(
    Object.keys(run.received ?? {}).filter((key) => Object.hasOwn(CREDENTIALS, key) || key === "HEAD_REF"),
  ).toEqual([]);
});

test("the caller's ordinary settings reach a gate's tool", () => {
  const run = toolEnvironment();
  expect(run.received, run.output).toBeDefined();
  expect({
    setting: run.received?.SUPERMAN_CRITICAL_SETTING,
    gitNamed: run.received?.KEEP_GIT_SETTING,
    path: Boolean(run.received?.PATH),
  }).toEqual({ setting: "kept", gitNamed: "kept", path: true });
});

test("a raw receipt never claims merge authority", () => {
  const run = toolEnvironment();
  expect(run.receipt?.mergeAuthority, run.output).toBe("none");
});
