// Critical case: protected-path-and-traceability-policy (Deno twin).
// Decision: pr-policy.ts, a ticket PR's protected-path condition.
//
// pr-policy decides at import, so each case runs the twin's own entry through
// the bridge in a fixture repository whose ticket branch changes one path,
// and reads the exit status and the refusal diagnostic.
import { join } from "node:path";
import { expect, test } from "vitest";
import { childEnvironment, DENO_ROOT, fixtureGit, ownedDirectory, runDeno, writeIn } from "./bridge.ts";

const REFUSAL = "G4: ticket PRs may not touch protected paths";

/** A ticket branch over an approved base, where the ticket changes `path`. */
function ticketChanging(path: string, base: Record<string, string> = {}) {
  const owned = ownedDirectory("protected-path");
  const root = join(owned, "fixture");
  const git = fixtureGit(root);
  writeIn(root, "biome.json", "{}\n");
  writeIn(root, ".scratch/demo/spec.md", "# Approved fixture spec\n");
  writeIn(
    root,
    ".scratch/demo/issues/01-fixture.md",
    "# Fixture\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
  );
  writeIn(root, "src/value.ts", "export const value = 0;\n");
  for (const [file, content] of Object.entries(base)) writeIn(root, file, content);
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git("commit", "--quiet", "-m", "approved base");
  const baseSha = git("rev-parse", "HEAD");
  git("switch", "--quiet", "-c", "ticket/demo-01");
  writeIn(root, path, '{ "changed": true }\n');
  git("add", "--all");
  git("commit", "--quiet", "-m", "candidate");
  const headSha = git("rev-parse", "HEAD");
  const run = runDeno(join(DENO_ROOT, "pr-policy.ts"), [], {
    cwd: root,
    env: childEnvironment(owned, {
      GIT_CEILING_DIRECTORIES: owned,
      HEAD_REF: "ticket/demo-01",
      HEAD_SHA: headSha,
      BASE_SHA: baseSha,
    }),
  });
  return { ...run, refused: run.stdout.includes(`::error file=${path}::${REFUSAL}`) };
}

test("a ticket PR that changes a protected path is refused", () => {
  const run = ticketChanging("biome.json");
  expect(run.stdout).toContain("kind: ticket (demo #01");
  // The intended rejection assertion: the exit status and the refusal diagnostic together.
  expect({ status: run.status, refused: run.refused }).toEqual({ status: 1, refused: true });
});

test("a ticket PR that changes a configuration's extends-referenced policy input is refused", () => {
  const run = ticketChanging("config/base.json", {
    "biome.json": '{ "extends": ["./config/base.json"] }\n',
    "config/base.json": "{}\n",
  });
  expect({ status: run.status, refused: run.refused }).toEqual({ status: 1, refused: true });
});

test("a ticket PR that changes a protected workflow file is refused", () => {
  const run = ticketChanging(".github/workflows/ci.yml");
  expect({ status: run.status, refused: run.refused }).toEqual({ status: 1, refused: true });
});

test("a ticket PR that changes only unprotected source is allowed", () => {
  const run = ticketChanging("src/value.ts");
  expect({ status: run.status, refused: run.refused, passed: run.stdout.includes("pr-policy: pass") }).toEqual({
    status: 0,
    refused: false,
    passed: true,
  });
});
