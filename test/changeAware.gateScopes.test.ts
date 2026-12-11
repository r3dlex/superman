import { afterEach, describe, expect, test } from "vitest";
import { affectedConfig } from "./support/changeModel.ts";
import { commitChange, createGateRepo, type GateRepo, runGate, scopeOf } from "./support/gateRepo.ts";

const repos: GateRepo[] = [];

afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

function vitestRun(dir: string): string[] {
  return ["pnpm", "exec", "vitest", "run", dir];
}

/** Two independent packages, each owned by its own glob test target. */
function twoTargetRepo(): GateRepo {
  const config = affectedConfig({
    globs: [
      { match: "packages/a/**", target: "a-tests", test: vitestRun("packages/a") },
      { match: "packages/b/**", target: "b-tests", test: vitestRun("packages/b") },
    ],
  });
  const repo = createGateRepo(config, {
    "packages/a/x.ts": "export const x = 1;\n",
    "packages/b/y.ts": "export const y = 1;\n",
    "test/a.test.ts": "export const ok = true;\n",
  });
  repos.push(repo);
  return repo;
}

describe("change-aware gate scopes (ticket 13)", () => {
  test("AC 1: with two independent targets only the changed target's tests run, and the receipt lists the skipped target nowhere", async () => {
    const repo = twoTargetRepo();
    commitChange(repo.cwd, { "packages/a/x.ts": "export const x = 2;\n" });

    const run = await runGate(repo, ["pre-pr", "--affected", "--gate", "G2"]);

    expect(run.code, run.stderr).toBe(0);
    expect(run.recorded.filter((argv) => argv.startsWith("pnpm exec vitest run packages/"))).toEqual([
      expect.stringMatching(/^pnpm exec vitest run packages\/a --reporter=json --outputFile /u),
    ]);
    expect(scopeOf(run, "G2")).toMatchObject({
      tests: {
        mode: "affected",
        cache: "eligible",
        reason: "conservatively selected test targets",
        targets: ["glob:a-tests"],
        argvs: [vitestRun("packages/a")],
      },
    });
    expect(JSON.stringify(run.receipt)).not.toContain("b-tests");
    expect(JSON.stringify(run.receipt)).not.toContain("packages/b");
  });

  test("AC 2: a changed file whose ownership evidence was removed forces the full suite and records why, never a narrowed pass", async () => {
    const repo = twoTargetRepo();
    commitChange(repo.cwd, { "packages/c/z.ts": "export const z = 1;\n" });

    const run = await runGate(repo, ["pre-pr", "--affected", "--gate", "G2"]);

    expect(run.code, run.stderr).toBe(0);
    expect(run.recorded.filter((argv) => argv.startsWith("pnpm exec vitest run"))).toEqual([
      expect.stringMatching(/^pnpm exec vitest run --reporter=json --outputFile /u),
    ]);
    expect(scopeOf(run, "G2")).toMatchObject({
      tests: {
        mode: "full",
        cache: "eligible",
        reason: "change model forced full selection: unclaimed non-ignored input: packages/c/z.ts",
        argvs: [["pnpm", "exec", "vitest", "run"]],
      },
    });
  });
});
