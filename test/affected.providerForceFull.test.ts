import { describe, expect, test } from "vitest";
import { evaluateChangeModel } from "../src/affected/model.ts";
import type { AffectedProvider, ProviderOutput } from "../src/affected/types.ts";
import { affectedTestConfig, inMemoryDiff } from "./support/affectedEnv.ts";

/** A provider that owns and tests every changed file but reports the given force-full triggers. */
function triggeringProvider(forceFullTriggers: ProviderOutput["forceFullTriggers"]): AffectedProvider {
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
        forceFullTriggers,
      };
    },
  };
}

describe("a provider's own force-full trigger forces full selection (ProviderOutput.forceFullTriggers)", () => {
  test("each reported force-full trigger becomes an unknown-ownership trigger carrying the provider id and its reason verbatim", async () => {
    const model = await evaluateChangeModel({
      root: "/repo",
      config: affectedTestConfig(),
      diff: inMemoryDiff([{ path: "src/gen/schema.ts", status: "M" }], ["src/gen/schema.ts"]),
      providers: [
        triggeringProvider([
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
      command: affectedTestConfig().gates.typecheck,
    });
  });
});
