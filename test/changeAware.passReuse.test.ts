import { afterEach, describe, expect, test } from "vitest";
import { affectedConfig } from "./support/changeModel.ts";
import { commitChange, createGateRepo, type GateRepo, runAffectedEntry } from "./support/gateRepo.ts";

const repos: GateRepo[] = [];

afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

/** A reused pass in the receipt's §5.5 shape: the cache key, its tier and the commit that produced it. */
const PLANTED = {
  key: "sha256-0b7c3f0a9e2d4c6b8a1f3e5d7c9b0a2f4e6d8c0b1a3f5e7d9c2b4a6f8e0d1c3b",
  tier: "local",
  producerSha: "5f0c1e2d3b4a5968778695a4b3c2d1e0f9a8b7c6",
} as const;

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
  test("a gate whose planned scope is eligible reuses a planted pass instead of running, and its result and output say the pass was cached", async () => {
    const run = await runAffectedEntry(knipRepo(), "G3", { cachedPasses: plantedEverywhere });

    expect(run.recorded.filter((argv) => argv.startsWith("pnpm exec knip"))).toEqual([]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toBe("G3: pass (cached pass, local)\n");
    expect(run.receipt.results).toEqual([
      {
        gate: "G3",
        status: "pass",
        cached: PLANTED,
        evidence: { scope: { mode: "full", cache: "eligible", reason: "knip checks the whole repository" } },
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

    const results = run.receipt.results as { gate: string; cached?: unknown; evidence?: { scope?: unknown } }[];
    expect(results.filter((result) => result.cached).map((result) => result.gate)).toEqual(["G3", "G5", "G10"]);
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
        "pnpm exec archgate check --base HEAD --strict --verbose --output json",
        expect.stringMatching(
          /^pnpm exec vitest run --config vitest\.config\.ts --no-cache --reporter=json .*test\/crit-a\.test\.ts$/u,
        ),
        "node --test --test-concurrency=1 test/crit-b.mjs",
      ]),
    );
  });

  test("a safety ledger that is not on ignores every planted pass and runs the uncached full checks", async () => {
    const reason = "the latest trusted audit run is older than 48 hours";
    const safetyLedger = { state: "untrustworthy", selectionMissRate: null, cacheQuarantines: [], reason };

    const run = await runAffectedEntry(knipRepo(), undefined, { cachedPasses: plantedEverywhere, safetyLedger });

    const results = run.receipt.results as { gate: string; cached?: unknown; evidence?: { scope?: unknown } }[];
    expect(results.filter((result) => result.cached)).toEqual([]);
    expect(run.recorded).toContain("pnpm exec knip --no-progress --reporter json");
    expect(run.receipt.affected).toMatchObject({
      mode: "full",
      forceFull: { group: "safety-ledger", reason },
      execution: { cacheReuseAllowed: false, uncachedFullRequired: true },
    });
    expect(results.find((result) => result.gate === "G2")?.evidence?.scope).toMatchObject({
      tests: { mode: "full", cache: "never", reason: `change model forced full selection: ${reason}` },
    });
    expect(results.find((result) => result.gate === "G3")?.evidence?.scope).toMatchObject({ cache: "never" });
  });

  test("under a safety ledger that is not on, G6 still runs its own pull-request lane fresh, with the same Stryker budget and no broad audit", async () => {
    const strykerRun = async (safetyLedger?: Record<string, unknown>) => {
      const repo = createGateRepo(
        affectedConfig({
          globs: [{ match: "src/**", target: "src-tests", test: ["pnpm", "exec", "vitest", "run", "src"] }],
        }),
        {
          "stryker.config.json": JSON.stringify({
            testRunner: "vitest",
            incremental: false,
            mutator: { excludedMutations: ["StringLiteral"] },
          }),
          "src/a.ts": "export function a(x: number): number {\n  return x + 1;\n}\n",
          "src/b.ts": "export function b(x: number): number {\n  return x * 2;\n}\n",
        },
      );
      repos.push(repo);
      commitChange(repo.cwd, { "src/a.ts": "export function a(x: number): number {\n  return x + 2;\n}\n" });
      const run = await runAffectedEntry(repo, "G6", { cachedPasses: plantedEverywhere, safetyLedger });
      const stryker = run.recorded.filter((argv) => argv.startsWith("pnpm exec stryker run"));
      return { run, stryker, budget: stryker.map((argv) => argv.replace(/ --mutate \S+/u, "")) };
    };

    const on = await strykerRun();
    const off = await strykerRun({ state: "missing", selectionMissRate: null, cacheQuarantines: [] });

    expect(off.stryker).toEqual([expect.stringMatching(/ --dryRunOnly .* --mutate src\/a\.ts,src\/b\.ts /u)]);
    expect(off.budget).toEqual(on.budget);
    for (const { run } of [on, off]) {
      expect(run.receipt.broadAudit).toBeUndefined();
      expect(run.receipt.results).toEqual([expect.not.objectContaining({ cached: expect.anything() })]);
    }
    expect(off.run.receipt.results[0]).toMatchObject({
      gate: "G6",
      evidence: {
        scope: {
          mode: "full",
          cache: "never",
          reason: "the risk-affected selection broadened to the whole declared mutation scope: unknown-impact",
          files: ["src/a.ts", "src/b.ts"],
        },
      },
    });
  });
});
