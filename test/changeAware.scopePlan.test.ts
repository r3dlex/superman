import { describe, expect, test } from "vitest";
import { evaluateChangeModel } from "../src/affected/model.ts";
import type { AffectedReceiptBlock, SafetyLedgerSummary } from "../src/affected/types.ts";
import { planGateScopes } from "../src/gates/gateScopes.ts";
import { affectedConfig, memoryDiff } from "./support/changeModel.ts";

const FULL_TESTS = ["pnpm", "exec", "vitest", "run"];
const FULL_TYPECHECK = ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/a/tsconfig.json"];
const CRITICAL = ["node", "--test", "test/crit.mjs"];

const FRESH_POLICY = {
  mode: "full",
  cache: "never",
  reason: "fresh policy, integrity, trace and replay checks are not narrowed by test selection",
};

const TREE = {
  "packages/a/x.ts": "export const x = 1;\n",
  "packages/b/y.ts": "export const y = 1;\n",
  "packages/a/tsconfig.json": '{"compilerOptions":{"composite":true}}\n',
  "docs/notes.md": "# notes\n",
  ".superman/ci/bootstrap.json": `${JSON.stringify({
    quality: {
      mutation: { critical: [{ id: "crit", module: "src/a.ts", case: "test/crit.mjs", runner: "node-test" }] },
    },
  })}\n`,
};

const PROJECT_A = {
  id: "a",
  root: "packages/a",
  match: ["packages/a/**"],
  command: FULL_TYPECHECK,
};

async function modelFor(
  changed: string,
  safetyLedger?: SafetyLedgerSummary,
  projects: Record<string, unknown>[] = [],
): Promise<AffectedReceiptBlock> {
  const config = affectedConfig({
    typecheck: { mode: "verified-projects", projects },
    globs: [
      { match: "packages/a/**", target: "a-tests", test: ["pnpm", "exec", "vitest", "run", "packages/a"] },
      { match: "packages/b/**", target: "b-tests", test: ["pnpm", "exec", "vitest", "run", "packages/b"] },
    ],
  });
  config.gates.typecheck = FULL_TYPECHECK;
  const diff = memoryDiff([{ path: changed, status: "M" }], TREE);
  return evaluateChangeModel({ root: "/repo", config, diff, ...(safetyLedger ? { safetyLedger } : {}) });
}

function plan(model: AffectedReceiptBlock) {
  return planGateScopes(model, {
    fullTestArgv: FULL_TESTS,
    fullTypecheckArgvs: [FULL_TYPECHECK],
    criticalCases: [{ id: "crit", argv: CRITICAL }],
    duplicationCorpus: "src/**/*.ts",
  });
}

describe("per-gate scope plan", () => {
  test("a safety ledger that is not on forces uncached full tests and keeps every critical case", async () => {
    const trusted = plan(await modelFor("packages/a/x.ts"));
    expect(trusted.G2.tests).toMatchObject({ mode: "affected", cache: "eligible", targets: ["glob:a-tests"] });

    const expired = plan(
      await modelFor("packages/a/x.ts", { state: "missing", selectionMissRate: null, cacheQuarantines: [] }),
    );
    expect([expired.G3.cache, expired.G5.cache, expired.G10.cache]).toEqual(["never", "never", "never"]);
    expect(expired.G2).toMatchObject({
      typecheck: {
        mode: "full",
        cache: "never",
        reason: "change model forced full selection: safety ledger state is missing; forcing uncached full run",
        argvs: [FULL_TYPECHECK],
      },
      tests: {
        mode: "full",
        cache: "never",
        reason: "change model forced full selection: safety ledger state is missing; forcing uncached full run",
        argvs: [FULL_TESTS],
      },
      critical: {
        mode: "full",
        cache: "never",
        reason: "owner-governed critical cases run fresh outside affected selection",
        targets: ["crit"],
        argvs: [CRITICAL],
      },
    });

    const quarantined = plan(
      await modelFor("packages/a/x.ts", { state: "on", selectionMissRate: 0, cacheQuarantines: ["glob"] }),
    );
    expect(quarantined.G2.tests).toEqual({
      mode: "affected",
      cache: "never",
      reason: "conservatively selected test targets",
      targets: ["glob:a-tests"],
      argvs: [["pnpm", "exec", "vitest", "run", "packages/a"]],
    });
  });

  test("every gate gets its own complete governing scope; the selected test list narrows G2's tests and nothing else", async () => {
    const scopes = plan(await modelFor("packages/a/x.ts"));

    expect(scopes).toEqual({
      G1: {
        mode: "full",
        cache: "never",
        reason:
          "archgate check <files> drops rules whose inputs reach beyond their files globs (GEN-001 reads docs/adr/**); the full check runs",
      },
      G2: {
        cache: "never",
        tests: {
          mode: "affected",
          cache: "eligible",
          reason: "conservatively selected test targets",
          targets: ["glob:a-tests"],
          argvs: [["pnpm", "exec", "vitest", "run", "packages/a"]],
        },
        critical: {
          mode: "full",
          cache: "never",
          reason: "owner-governed critical cases run fresh outside affected selection",
          targets: ["crit"],
          argvs: [CRITICAL],
        },
        typecheck: {
          mode: "full",
          cache: "eligible",
          reason: "glob provider does not supply a verified compiler project graph",
          argvs: [FULL_TYPECHECK],
        },
        denoCheck: {
          mode: "full",
          cache: "eligible",
          reason: "the supplemental deno check of the entry graph covers every product source",
        },
        coverage: {
          mode: "full",
          cache: "never",
          reason: "complete combined coverage inventory, never narrowed to selected tests; bootstrap reuse is off",
        },
      },
      G3: { mode: "full", cache: "eligible", reason: "knip checks the whole repository" },
      G4: FRESH_POLICY,
      G5: {
        mode: "full",
        cache: "eligible",
        reason: "the whole approved corpus and its total-percentage ratchet, irrespective of affected test scope",
        files: ["src/**/*.ts"],
      },
      G7: FRESH_POLICY,
      G8: FRESH_POLICY,
      G9: FRESH_POLICY,
      G10: {
        mode: "full",
        cache: "eligible",
        reason:
          "Biome's rule and import-cycle graph is not proven complete for a narrower set; the whole repository is checked",
      },
      G11: { mode: "full", cache: "never", reason: "fresh repository security and forge evidence" },
      G12: {
        mode: "affected",
        cache: "never",
        reason:
          "wiki impact closure validates changed knowledge files, inbound dependents, index, log, and budgets fresh",
        files: [],
      },
      G13: { mode: "full", cache: "never", reason: "prose-comment gate runs fresh over every tracked in-scope file" },
      G14: {
        mode: "full",
        cache: "never",
        reason: "APM compatibility gate runs full non-vacuous checks and consumer-install probes fresh",
      },
      G15: {
        mode: "full",
        cache: "never",
        reason: "Waza offline skill-quality gate runs fresh over every overlay skill and evaluation fixture set",
      },
    });
  });

  test("G2's typecheck scope names the verified projects it runs, or the configured typecheck when no target declares one", async () => {
    const verified = plan(await modelFor("packages/a/x.ts", undefined, [PROJECT_A]));
    expect(verified.G2.typecheck).toEqual({
      mode: "affected",
      cache: "eligible",
      reason: "verified compiler projects and their reverse dependents",
      targets: ["projects:a"],
      argvs: [PROJECT_A.command],
    });

    const docsOnly = plan(await modelFor("docs/notes.md", undefined, [PROJECT_A]));
    expect(docsOnly.G2.typecheck).toEqual({
      mode: "full",
      cache: "eligible",
      reason: "no selected target declares a typecheck command; the configured typecheck runs",
      argvs: [FULL_TYPECHECK],
    });
  });

  test("G12's scope lists every changed or deleted knowledge input a wiki link can reach, even one affected.ignore matches, and never reuses a pass", async () => {
    const config = affectedConfig({ ignore: ["docs/**", "wiki/**", ".superman/vault/**"] });
    const modified = [
      "docs/notes.md",
      "wiki/topic.md",
      ".superman/vault/candidates/idea.md",
      "wiki/img.png",
      ".superman/vault/raw/source.pdf",
    ];
    const diff = memoryDiff(
      [
        ...modified.map((path) => ({ path, status: "M" as const })),
        { path: "wiki/assets/old.svg", status: "D" as const },
      ],
      Object.fromEntries(modified.map((path) => [path, "x\n"])),
    );
    const scopes = plan(await evaluateChangeModel({ root: "/repo", config, diff }));

    expect(scopes.G12).toEqual({
      mode: "full",
      cache: "never",
      reason: "change model forced full selection: protected policy path changed: .superman/vault/raw/source.pdf",
      files: [
        ".superman/vault/candidates/idea.md",
        ".superman/vault/raw/source.pdf",
        "wiki/assets/old.svg",
        "wiki/img.png",
        "wiki/topic.md",
      ],
    });
  });

  test("under a force-full trigger every planned scope is full, and G6 has no plan entry because its lane records its own", async () => {
    const forced = plan(await modelFor("pnpm-lock.yaml"));
    const full = { mode: "full" };

    expect(forced).toMatchObject({
      G1: full,
      G2: { tests: full, critical: full, typecheck: full, denoCheck: full, coverage: full },
      G3: full,
      G4: full,
      G5: full,
      G7: full,
      G8: full,
      G9: full,
      G10: full,
      G11: full,
      G12: full,
      G14: full,
      G15: full,
    });
    expect(forced.G2.tests.reason).toBe(
      "change model forced full selection: lockfile or toolchain pin changed: pnpm-lock.yaml",
    );
    expect(Object.keys(forced)).not.toContain("G6");
  });
});
