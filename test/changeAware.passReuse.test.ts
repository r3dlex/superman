import { afterEach, describe, expect, test } from "vitest";
import { affectedConfig } from "./support/changeModel.ts";
import { commitChange, createGateRepo, type GateRepo, runAffectedEntry } from "./support/gateRepo.ts";

const repos: GateRepo[] = [];

afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

const PLANTED = { tier: "planted", producer: "ticket 13 fixture" };

/** A cached-pass lookup that offers a planted pass for every gate and scope it is asked about. */
const plantedEverywhere = { lookup: () => PLANTED };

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

function knipRepo(): GateRepo {
  const repo = createGateRepo(
    affectedConfig({
      globs: [{ match: "packages/a/**", target: "a-tests", test: ["pnpm", "exec", "vitest", "run", "packages/a"] }],
    }),
    { "knip.json": '{"entry":["packages/a/x.ts"]}\n', "packages/a/x.ts": "export const x = 1;\n" },
  );
  repos.push(repo);
  commitChange(repo.cwd, { "packages/a/x.ts": "export const x = 2;\n" });
  return repo;
}

describe("cached-pass reuse seam (ticket 13 AC 9)", () => {
  test("a gate whose planned scope is eligible reuses a planted pass instead of running, and its result says the pass was cached", async () => {
    const run = await runAffectedEntry(knipRepo(), "G3", { cachedPasses: plantedEverywhere });

    expect(run.recorded.filter((argv) => argv.startsWith("pnpm exec knip"))).toEqual([]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.receipt.results).toEqual([
      {
        gate: "G3",
        status: "pass",
        evidence: {
          scope: { mode: "full", cache: "eligible", reason: "knip checks the whole repository" },
          cachedPass: PLANTED,
        },
      },
    ]);
  });

  test("with passes planted for every gate and scope, only the eligible gates reuse them: critical cases, Archgate, policy, replay, security, mutation and wiki checks execute fresh beside an empty ordinary selection", async () => {
    const repo = createGateRepo(
      affectedConfig({
        globs: [{ match: "packages/a/**", target: "a-tests", test: ["pnpm", "exec", "vitest", "run", "packages/a"] }],
      }),
      {
        ".superman/ci/bootstrap.json": CRITICAL_BOOTSTRAP,
        "test/crit-b.mjs": 'import { test } from "node:test";\ntest("critical b", () => {});\n',
        "knip.json": '{"entry":["packages/a/x.ts"]}\n',
        "packages/a/x.ts": "export const x = 1;\n",
      },
    );
    repos.push(repo);
    commitChange(repo.cwd, { "docs/notes.md": "# notes v2\n" });

    const run = await runAffectedEntry(repo, undefined, { cachedPasses: plantedEverywhere });

    const results = run.receipt.results as { gate: string; evidence?: { cachedPass?: unknown; scope?: unknown } }[];
    expect(results.filter((result) => result.evidence?.cachedPass).map((result) => result.gate)).toEqual([
      "G3",
      "G5",
      "G10",
    ]);
    expect(results.map((result) => result.gate)).toEqual([
      "G1",
      "G2",
      "G3",
      "G4",
      "G5",
      "G6",
      "G7",
      "G8",
      "G9",
      "G10",
      "G11",
      "G12",
    ]);
    expect(results.find((result) => result.gate === "G2")?.evidence?.scope).toMatchObject({
      tests: { mode: "affected", targets: [], argvs: [] },
      critical: { cache: "never", targets: ["crit-a", "crit-b"] },
    });
    expect(run.recorded).toEqual(
      expect.arrayContaining([
        "pnpm exec archgate check --strict --output json",
        expect.stringMatching(
          /^pnpm exec vitest run --config vitest\.config\.ts --no-cache --reporter=json .*test\/crit-a\.test\.ts$/u,
        ),
        "node --test --test-concurrency=1 test/crit-b.mjs",
      ]),
    );
  });
});
