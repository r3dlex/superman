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

const CRITICAL_BOOTSTRAP = `${JSON.stringify({
  quality: {
    mutation: {
      critical: [
        { id: "crit-a", module: "src/a.ts", case: "test/crit-a.test.ts", runner: "vitest" },
        { id: "crit-b", module: "src/b.ts", case: "test/crit-b.mjs", runner: "node-test" },
      ],
    },
  },
})}\n`;

const CRITICAL_ARGVS = [
  [
    "pnpm",
    "exec",
    "vitest",
    "run",
    "--config",
    "vitest.config.ts",
    "--no-cache",
    "--reporter=json",
    "test/crit-a.test.ts",
  ],
  ["node", "--test", "--test-concurrency=1", "test/crit-b.mjs"],
];

/** Two independent packages, each owned by its own glob test target. */
function twoTargetRepo(extra: Record<string, string> = {}): GateRepo {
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
    "docs/notes.md": "# notes\n",
    ...extra,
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

  test("AC 9: critical cases run fresh beside an empty ordinary selection; with neither, the configured suite runs and the record says so", async () => {
    const critical = twoTargetRepo({
      ".superman/ci/bootstrap.json": CRITICAL_BOOTSTRAP,
      "test/crit-b.mjs": 'import { test } from "node:test";\ntest("critical b", () => {});\n',
    });
    commitChange(critical.cwd, { "docs/notes.md": "# notes v2\n" });

    const docsOnly = await runGate(critical, ["pre-pr", "--affected", "--gate", "G2"]);

    expect(docsOnly.code, docsOnly.stderr).toBe(0);
    expect(docsOnly.recorded.filter((argv) => /^(pnpm exec vitest run|node --test)/u.test(argv))).toEqual([
      "pnpm exec vitest run --config vitest.config.ts --no-cache --reporter=json test/crit-a.test.ts",
      "node --test --test-concurrency=1 test/crit-b.mjs",
    ]);
    expect(scopeOf(docsOnly, "G2")).toMatchObject({
      tests: { mode: "affected", cache: "eligible", targets: [], argvs: [] },
      critical: {
        mode: "full",
        cache: "never",
        reason: "owner-governed critical cases run fresh outside affected selection",
        targets: ["crit-a", "crit-b"],
        argvs: CRITICAL_ARGVS,
      },
    });

    const bare = twoTargetRepo();
    commitChange(bare.cwd, { "docs/notes.md": "# notes v2\n" });

    const noCritical = await runGate(bare, ["pre-pr", "--affected", "--gate", "G2"]);

    expect(noCritical.code, noCritical.stderr).toBe(0);
    expect(noCritical.recorded.filter((argv) => argv.startsWith("pnpm exec vitest run"))).toEqual([
      expect.stringMatching(/^pnpm exec vitest run --reporter=json --outputFile /u),
    ]);
    expect(scopeOf(noCritical, "G2")).toMatchObject({
      tests: {
        mode: "full",
        cache: "eligible",
        reason: "no ordinary test target or critical case is selected; the configured suite runs",
        argvs: [["pnpm", "exec", "vitest", "run"]],
      },
      critical: { mode: "full", cache: "never", targets: [], argvs: [] },
    });
  });
});
