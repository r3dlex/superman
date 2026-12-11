import { describe, expect, test } from "vitest";
import type { DiffCollection } from "../src/affected/gitDiff.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
import type { AffectedProvider, ProviderOutput } from "../src/affected/types.ts";
import type { SupermanConfig } from "../src/config.ts";
import { configTemplate } from "../src/templates/config.ts";

function makeAffectedConfig(): SupermanConfig {
  const baseConfig = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  baseConfig.affected = {
    enabled: true,
    providers: "auto",
    typecheck: { mode: "verified-projects" },
    global: [],
    links: [],
    globs: [],
    ignore: ["docs/**", ".scratch/**"],
    forceFull: [],
  };
  return baseConfig as unknown as SupermanConfig;
}

function makeInMemoryDiff(changedFile: string): DiffCollection {
  return {
    base: "1".repeat(40),
    head: "2".repeat(40),
    testedMergeSha: "2".repeat(40),
    evaluatedSha: "2".repeat(40),
    branch: "ticket/demo-01",
    baseBranchPush: false,
    staged: false,
    changedFiles: [{ path: changedFile, status: "M" }],
    baseFiles: [changedFile],
    candidateFiles: [changedFile],
    evaluatedFiles: [changedFile],
    snapshotHash: `sha256-${"a".repeat(64)}`,
    readContent: async () => undefined,
    readBlob: async () => undefined,
  };
}

/** A provider that owns and tests every changed file but reports the given conservative refusals. */
function refusingProvider(forceFull: ProviderOutput["forceFull"]): AffectedProvider {
  return {
    id: "zeta",
    version: "1.0.0",
    async detect() {
      return true;
    },
    async affected(input) {
      const files = input.changed.map((entry) => entry.path);
      return {
        targets: [{ id: "unit", files, commands: { test: ["zeta", "test"] }, reasons: ["owned by zeta"] }],
        claimed: files,
        precision: "package",
        confidence: "exact",
        typecheckGraph: { status: "unavailable", reason: "zeta maps tests only" },
        forceFull,
      };
    },
  };
}

describe("a provider's own conservative refusal forces full selection (ProviderOutput.forceFull)", () => {
  test("each reported refusal becomes an unknown-ownership trigger carrying the provider id and its reason verbatim", async () => {
    const model = await evaluateChangeModel({
      root: "/repo",
      config: makeAffectedConfig(),
      diff: makeInMemoryDiff("src/gen/schema.ts"),
      providers: [
        refusingProvider([
          { reason: "zeta cannot see the inputs of src/gen/schema.ts", file: "src/gen/schema.ts" },
          { reason: "zeta workspace declares a code generator" },
        ]),
      ],
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull).toEqual({
      group: "unknown-ownership",
      provider: "zeta",
      reason: "zeta workspace declares a code generator",
      triggers: [
        { group: "unknown-ownership", provider: "zeta", reason: "zeta workspace declares a code generator" },
        {
          group: "unknown-ownership",
          file: "src/gen/schema.ts",
          provider: "zeta",
          reason: "zeta cannot see the inputs of src/gen/schema.ts",
        },
      ],
    });
    expect(model.providers).toEqual([
      { id: "zeta", version: "1.0.0", precision: "package", confidence: "exact", status: "ok" },
    ]);
    expect(model.typecheckFallback).toEqual({
      reason: "zeta workspace declares a code generator",
      command: makeAffectedConfig().gates.typecheck,
    });
  });
});
