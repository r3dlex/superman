import { describe, expect, test } from "vitest";
import { evaluateChangeModel } from "../src/affected/model.ts";
import type { AffectedProvider, ProviderOutput } from "../src/affected/types.ts";
import { affectedTestConfig, inMemoryDiff } from "./support/affectedEnv.ts";

type ReportedOutput = {
  forceFullTriggers?: { reason: string; file?: string }[];
  toolVersion?: string;
};

type OutputWithReportedFields = ProviderOutput & ReportedOutput;

function providerReporting(reported: ReportedOutput): AffectedProvider {
  return {
    id: "zeta",
    version: "1.0.0",
    async detect() {
      return true;
    },
    async affected(input) {
      const files = input.changed.map((entry) => entry.path);
      const output: OutputWithReportedFields = {
        targets: [{ id: "unit", files, commands: { test: ["zeta", "test"] }, reasons: ["owned by zeta"] }],
        claimed: files,
        precision: "package",
        confidence: "exact",
        typecheckGraph: { status: "unavailable", reason: "zeta maps tests only" },
        ...reported,
      };
      return output;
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
        providerReporting({
          forceFullTriggers: [
            { reason: "zeta cannot see the inputs of src/gen/schema.ts", file: "src/gen/schema.ts" },
            { reason: "zeta workspace declares a code generator" },
          ],
        }),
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

describe("a provider's tool version is its receipt version (ProviderOutput.toolVersion)", () => {
  test("a reported tool version is the provider summary's version; without one the summary keeps the declared version", async () => {
    const summaryVersion = async (reported: ReportedOutput) => {
      const model = await evaluateChangeModel({
        root: "/repo",
        config: affectedTestConfig(),
        diff: inMemoryDiff([{ path: "src/zeta.ts", status: "M" }], ["src/zeta.ts"]),
        providers: [providerReporting(reported)],
      });
      expect(model.mode).toBe("affected");
      return model.providers.map((summary) => [summary.id, summary.status, summary.version]);
    };

    expect(await summaryVersion({ toolVersion: "zeta 2.4.1 (build 7)" })).toEqual([
      ["zeta", "ok", "zeta 2.4.1 (build 7)"],
    ]);
    expect(await summaryVersion({})).toEqual([["zeta", "ok", "1.0.0"]]);
  });
});
