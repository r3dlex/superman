import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  type InventoryValidationOptions,
  type InventoryValidationResult,
  validatePolicyInventories,
} from "../src/gates/inventories.ts";
import { liveRepoFileReader } from "./support/strykerInPlaceOriginals.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function sha256(content: string): string {
  return createHash("sha256").update(Buffer.from(content, "utf8")).digest("hex");
}

function validFixtureFiles(): Map<string, Buffer> {
  const sourceA = "export function guard(x: number): boolean {\n  return x > 0;\n}\n";
  const caseA = 'import { expect, it } from "vitest";\nit("works", () => expect(true).toBe(true));\n';
  const denoMember = "export const ok = true;\n";
  const bootstrap = {
    version: 1,
    policyInputs: [
      "tsconfig.json",
      "biome.json",
      ".superman/ci/coverage.json",
      ".superman/ci/critical-campaign.json",
      ".superman/ci/mutation-dispositions.json",
    ],
    stages: {
      "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G2", "G4", "G10"] },
      "pre-pr": {
        feedback: "full",
        scope: "full",
        gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
      },
      ci: {
        feedback: "full",
        scope: "full",
        gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
      },
      nightly: {
        feedback: "full",
        scope: "full",
        gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
      },
    },
    quality: {
      advisories: { cognitiveComplexity: 15, functionLines: 50, parameters: 4 },
      duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
      mutation: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        critical: [
          {
            id: "guard-decision",
            module: ".superman/deno-bootstrap/guard.ts",
            case: ".superman/deno-bootstrap/critical/guard.critical.test.ts",
            runner: "vitest",
          },
        ],
      },
    },
  };
  const campaign = {
    version: 1,
    root: ".superman/deno-bootstrap",
    groups: [
      {
        id: "guard-decision",
        case: ".superman/deno-bootstrap/critical/guard.critical.test.ts",
        name: "guard rejects non-positive values",
        platform: "canonical-linux-x64",
        spans: [
          {
            module: "guard.ts",
            anchor: "return x > 0;",
            faults: [
              {
                replaced: "x > 0",
                mutatorName: "ConditionalExpression",
                replacement: "true",
                case: "guard rejects non-positive values",
              },
            ],
          },
        ],
      },
    ],
  };
  const dispositions = {
    version: 1,
    dispositions: [
      {
        identity: "ConditionalExpression:function:abc+10:x > 0->true",
        file: "src/sample.ts",
        kind: "equivalent",
        status: "Survived",
        behaviour: "guard returns true for positive inputs",
        domain: "sample helper invariant",
        argument: "equivalent under caller precondition",
        evidence: "reviewed fixture",
        approved: "2026-12-05",
        assumptions: [{ path: "src/sample.ts", sha256: sha256(sourceA) }],
      },
    ],
  };
  const coverage = {
    version: 1,
    minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
    target: 100,
    node: [".superman/ci/**/*.ts"],
    product: ["src/**/*.ts"],
    deno: {
      root: ".superman/deno-bootstrap",
      patterns: [".superman/deno-bootstrap/**/*.ts"],
      members: [".superman/deno-bootstrap/guard.ts", ".superman/deno-bootstrap/coverage.ts"],
      collector: ".superman/deno-bootstrap/coverage.ts",
    },
    exclude: ["**/*.test.ts"],
    tests: [".superman/ci/*.test.ts"],
  };
  const biome = {
    linter: {
      enabled: true,
      rules: {
        suspicious: {
          noExplicitAny: "error",
          noTsIgnore: "error",
          noImportCycles: "error",
        },
        complexity: {
          noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 15 } },
          noExcessiveLinesPerFunction: {
            level: "info",
            options: { maxLines: 50, skipBlankLines: false, skipIifes: false },
          },
          useMaxParams: { level: "info", options: { max: 4 } },
        },
      },
    },
  };
  return new Map<string, Buffer>([
    ["tsconfig.json", Buffer.from("{}\n", "utf8")],
    ["src/sample.ts", Buffer.from(sourceA, "utf8")],
    [".superman/deno-bootstrap/guard.ts", Buffer.from(sourceA, "utf8")],
    [".superman/deno-bootstrap/coverage.ts", Buffer.from(denoMember, "utf8")],
    [".superman/deno-bootstrap/critical/guard.critical.test.ts", Buffer.from(caseA, "utf8")],
    [".superman/ci/bootstrap.json", Buffer.from(JSON.stringify(bootstrap), "utf8")],
    [".superman/ci/critical-campaign.json", Buffer.from(JSON.stringify(campaign), "utf8")],
    [".superman/ci/mutation-dispositions.json", Buffer.from(JSON.stringify(dispositions), "utf8")],
    [".superman/ci/coverage.json", Buffer.from(JSON.stringify(coverage), "utf8")],
    ["biome.json", Buffer.from(JSON.stringify(biome), "utf8")],
  ]);
}

function runMemory(files: Map<string, Buffer>): InventoryValidationResult {
  const options: InventoryValidationOptions = {
    root: "/virtual",
    readFile: (relativePath: string) => {
      if (typeof relativePath !== "string") throw new Error("readFile called with non-string path");
      return files.get(relativePath);
    },
  };
  return validatePolicyInventories(options);
}

function readFixtureJson(files: Map<string, Buffer>, path: string): Record<string, unknown> {
  const bytes = files.get(path);
  if (bytes === undefined) throw new Error(`missing fixture file: ${path}`);
  return JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
}

function mutateJson(
  path: string,
  edit: (doc: Record<string, unknown>, files: Map<string, Buffer>) => void,
): InventoryValidationResult {
  const files = validFixtureFiles();
  const doc = readFixtureJson(files, path);
  edit(doc, files);
  files.set(path, Buffer.from(JSON.stringify(doc), "utf8"));
  return runMemory(files);
}

function writeFixtureTree(files: Map<string, Buffer>): string {
  const dir = mkdtempSync(join(tmpdir(), "superman-inventories-"));
  tempDirs.push(dir);
  for (const [relativePath, content] of files) {
    const full = join(dir, relativePath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

describe("validatePolicyInventories — disk reader and bootstrap.json", () => {
  it("passes on a valid temp directory using the default filesystem reader", () => {
    const root = writeFixtureTree(validFixtureFiles());
    expect(validatePolicyInventories({ root })).toEqual({ ok: true, errors: [] });
  });

  it("fails closed when root does not exist", () => {
    const result = validatePolicyInventories({ root: join(tmpdir(), "superman-missing-root-does-not-exist") });
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(5);
  });

  it("fails closed when a policy file is missing from an existing root", () => {
    const files = validFixtureFiles();
    files.delete(".superman/ci/bootstrap.json");
    const root = writeFixtureTree(files);
    expect(validatePolicyInventories({ root })).toEqual({
      ok: false,
      errors: [".superman/ci/bootstrap.json: missing required policy declaration"],
    });
  });

  it("refuses symlinks and symlinked directories escaping root", () => {
    const root = writeFixtureTree(validFixtureFiles());
    const outside = mkdtempSync(join(tmpdir(), "superman-outside-"));
    tempDirs.push(outside);
    writeFileSync(join(outside, "escaped.json"), "{}\n");
    rmSync(join(root, "tsconfig.json"));
    symlinkSync(join(root, "biome.json"), join(root, "tsconfig.json"));
    const leafResult = validatePolicyInventories({ root });
    expect(leafResult.ok).toBe(false);
    expect(leafResult.errors.some((error: string) => error.includes("tsconfig.json"))).toBe(true);

    const files = validFixtureFiles();
    const bootstrap = readFixtureJson(files, ".superman/ci/bootstrap.json");
    (bootstrap.policyInputs as string[]).push("escape-dir/escaped.json");
    files.set(".superman/ci/bootstrap.json", Buffer.from(JSON.stringify(bootstrap), "utf8"));
    const root2 = writeFixtureTree(files);
    symlinkSync(outside, join(root2, "escape-dir"));
    const escapeResult = validatePolicyInventories({ root: root2 });
    expect(escapeResult.ok).toBe(false);
    expect(escapeResult.errors.some((error: string) => error.includes("escape-dir/escaped.json"))).toBe(true);
  });

  it("fails when bootstrap.json is missing, malformed, non-object, or wrong version", () => {
    const missing = validFixtureFiles();
    missing.delete(".superman/ci/bootstrap.json");
    expect(runMemory(missing)).toEqual({
      ok: false,
      errors: [".superman/ci/bootstrap.json: missing required policy declaration"],
    });

    const malformed = validFixtureFiles();
    malformed.set(".superman/ci/bootstrap.json", Buffer.from("{not-json", "utf8"));
    expect(runMemory(malformed)).toEqual({
      ok: false,
      errors: [".superman/ci/bootstrap.json: malformed JSON"],
    });

    const arrayDoc = validFixtureFiles();
    arrayDoc.set(".superman/ci/bootstrap.json", Buffer.from("[]", "utf8"));
    expect(runMemory(arrayDoc)).toEqual({
      ok: false,
      errors: [".superman/ci/bootstrap.json: must be a JSON object"],
    });

    const versionResult = mutateJson(".superman/ci/bootstrap.json", (parsed) => {
      parsed.version = 2;
    });
    expect(versionResult.ok).toBe(false);
    expect(versionResult.errors.some((error: string) => error.includes("version"))).toBe(true);
  });

  it("validates policyInputs existence, uniqueness, and safe relative paths", () => {
    const cases: Array<{ label: string; policyInputs: unknown; expected: string }> = [
      { label: "empty array", policyInputs: [], expected: "policyInputs" },
      { label: "non-array", policyInputs: "tsconfig.json", expected: "policyInputs" },
      { label: "non-string entry", policyInputs: [123], expected: "invalid path entry" },
      { label: "whitespace entry", policyInputs: ["   "], expected: "invalid path entry" },
      { label: "absolute path", policyInputs: ["/etc/passwd"], expected: "invalid path entry" },
      { label: "backslash path", policyInputs: ["a\\b.json"], expected: "invalid path entry" },
      { label: "parent escape", policyInputs: ["../secret.json"], expected: "invalid path entry" },
      { label: "duplicate entry", policyInputs: ["tsconfig.json", "tsconfig.json"], expected: "duplicate" },
      {
        label: "missing file",
        policyInputs: ["tsconfig.json", "does-not-exist.json"],
        expected: "does-not-exist.json",
      },
    ];
    for (const item of cases) {
      const result = mutateJson(".superman/ci/bootstrap.json", (parsed, files) => {
        files.set("/etc/passwd", Buffer.from("{}", "utf8"));
        files.set("../secret.json", Buffer.from("{}", "utf8"));
        parsed.policyInputs = item.policyInputs;
      });
      expect(result.ok, item.label).toBe(false);
      expect(
        result.errors.some((error: string) => error.includes(item.expected)),
        item.label,
      ).toBe(true);
    }
  });

  it("validates bootstrap stages, feedback/scope consistency, and gate IDs", () => {
    const mutateBootstrap = (edit: (doc: Record<string, unknown>) => void) =>
      mutateJson(".superman/ci/bootstrap.json", edit);

    expect(
      mutateBootstrap((d) => {
        d.stages = null;
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        delete (d.stages as Record<string, unknown>).nightly;
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        (d.stages as Record<string, unknown>)["pre-commit"] = { feedback: "invalid", scope: "staged", gates: ["G1"] };
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        (d.stages as Record<string, unknown>)["pre-commit"] = { feedback: "partial", scope: "full", gates: ["G1"] };
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        (d.stages as Record<string, unknown>).ci = {
          feedback: "full",
          scope: "staged",
          gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
        };
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        (d.stages as Record<string, unknown>).ci = { feedback: "full", scope: "full", gates: ["G1", "G2"] };
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        (d.stages as Record<string, unknown>)["pre-commit"] = { feedback: "partial", scope: "staged", gates: [] };
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        (d.stages as Record<string, unknown>)["pre-commit"] = {
          feedback: "partial",
          scope: "staged",
          gates: ["G1", "G1"],
        };
      }).ok,
    ).toBe(false);
    for (const badGate of ["G0", "G14", "XG1", "G1X", "G100", 1, ["G1"]]) {
      expect(
        mutateBootstrap((d) => {
          (d.stages as Record<string, unknown>)["pre-commit"] = {
            feedback: "partial",
            scope: "staged",
            gates: [badGate],
          };
        }).ok,
        String(badGate),
      ).toBe(false);
    }
    expect(
      mutateBootstrap((d) => {
        (d.stages as Record<string, unknown>)["pre-commit"] = {
          feedback: "partial",
          scope: "staged",
          gates: ["G1", "G9", "G10", "G12", "G13"],
        };
      }),
    ).toEqual({ ok: true, errors: [] });
  });

  it("validates bootstrap quality advisories, duplication, and mutation critical mappings", () => {
    const mutateBootstrap = (edit: (doc: Record<string, unknown>) => void) =>
      mutateJson(".superman/ci/bootstrap.json", edit);

    expect(
      mutateBootstrap((d) => {
        d.quality = null;
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        (d.quality as Record<string, unknown>).advisories = null;
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        ((d.quality as Record<string, unknown>).advisories as Record<string, unknown>).cognitiveComplexity = 16;
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        ((d.quality as Record<string, unknown>).advisories as Record<string, unknown>).functionLines = 51;
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        ((d.quality as Record<string, unknown>).advisories as Record<string, unknown>).parameters = 5;
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        ((d.quality as Record<string, unknown>).advisories as Record<string, unknown>).parameters = 0;
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        (d.quality as Record<string, unknown>).duplication = null;
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        ((d.quality as Record<string, unknown>).duplication as Record<string, unknown>).corpus = "";
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        ((d.quality as Record<string, unknown>).duplication as Record<string, unknown>).minTokens = 0;
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        ((d.quality as Record<string, unknown>).duplication as Record<string, unknown>).minTokens = "50";
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        ((d.quality as Record<string, unknown>).duplication as Record<string, unknown>).minLines = 1.5;
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        (d.quality as Record<string, unknown>).mutation = null;
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        ((d.quality as Record<string, unknown>).mutation as Record<string, unknown>).scope = [];
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        ((d.quality as Record<string, unknown>).mutation as Record<string, unknown>).critical = [];
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        ((d.quality as Record<string, unknown>).mutation as Record<string, unknown>).critical = [null];
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        const m = (d.quality as Record<string, unknown>).mutation as { critical: Record<string, unknown>[] };
        m.critical[0].id = "";
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        const m = (d.quality as Record<string, unknown>).mutation as { critical: Record<string, unknown>[] };
        m.critical.push({ ...m.critical[0] });
      }).ok,
    ).toBe(false);
    const missingBootstrapModule = mutateBootstrap((d) => {
      const m = (d.quality as Record<string, unknown>).mutation as { critical: Record<string, unknown>[] };
      m.critical[0].module = "missing.ts";
    });
    expect(missingBootstrapModule.ok).toBe(false);
    expect(missingBootstrapModule.errors.some((error: string) => error.includes("guard-decision"))).toBe(true);
    expect(
      mutateJson(".superman/ci/bootstrap.json", (d, files) => {
        files.set("../escaped.ts", Buffer.from("export {};\n", "utf8"));
        const m = (d.quality as Record<string, unknown>).mutation as { critical: Record<string, unknown>[] };
        m.critical[0].module = "../escaped.ts";
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        const m = (d.quality as Record<string, unknown>).mutation as { critical: Record<string, unknown>[] };
        m.critical[0].case = "missing.test.ts";
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        const m = (d.quality as Record<string, unknown>).mutation as { critical: Record<string, unknown>[] };
        m.critical[0].runner = "jest";
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        const m = (d.quality as Record<string, unknown>).mutation as { critical: Record<string, unknown>[] };
        m.critical[0].runner = "node-test";
      }),
    ).toEqual({ ok: true, errors: [] });
    expect(
      mutateBootstrap((d) => {
        d.tools = {};
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        d.tools = "invalid";
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        d.tools = { node: "" };
      }).ok,
    ).toBe(false);
    const missingNightlyGate = mutateBootstrap((d) => {
      const stages = d.stages as Record<string, Record<string, unknown>>;
      stages.nightly.gates = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10"];
    });
    expect(missingNightlyGate.ok).toBe(false);
    expect(missingNightlyGate.errors.some((e: string) => e.includes("omits required gate G11"))).toBe(true);
    const missingPrePr = mutateBootstrap((d) => {
      const stages = d.stages as Record<string, Record<string, unknown>>;
      delete stages["pre-pr"];
    });
    expect(missingPrePr.ok).toBe(false);
    expect(missingPrePr.errors.every((e: string) => !e.includes("identical gate inventories"))).toBe(true);
    const missingCi = mutateBootstrap((d) => {
      const stages = d.stages as Record<string, Record<string, unknown>>;
      delete stages.ci;
    });
    expect(missingCi.ok).toBe(false);
    expect(missingCi.errors.every((e: string) => !e.includes("identical gate inventories"))).toBe(true);
    const nonArrayCiGates = mutateBootstrap((d) => {
      const stages = d.stages as Record<string, Record<string, unknown>>;
      stages.ci.gates = "G1";
    });
    expect(nonArrayCiGates.ok).toBe(false);
    expect(nonArrayCiGates.errors.every((e: string) => !e.includes("identical gate inventories"))).toBe(true);
    expect(
      mutateBootstrap((d) => {
        const stages = d.stages as Record<string, Record<string, unknown>>;
        stages.ci.gates = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11", "G12"];
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        const m = (d.quality as Record<string, unknown>).mutation as Record<string, unknown>;
        m.pullRequestScope = [];
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        const m = (d.quality as Record<string, unknown>).mutation as Record<string, unknown>;
        m.budget = 0;
      }).ok,
    ).toBe(false);
    expect(
      mutateBootstrap((d) => {
        const m = (d.quality as Record<string, unknown>).mutation as Record<string, unknown>;
        m.concurrency = 0;
      }).ok,
    ).toBe(false);
  });
});

describe("validatePolicyInventories — critical-campaign.json", () => {
  const mutateCampaign = (edit: (doc: Record<string, unknown>, files: Map<string, Buffer>) => void) =>
    mutateJson(".superman/ci/critical-campaign.json", edit);

  it("fails on missing, malformed, wrong version, invalid root, or empty groups", () => {
    const missing = validFixtureFiles();
    missing.delete(".superman/ci/critical-campaign.json");
    expect(runMemory(missing).ok).toBe(false);

    expect(
      mutateCampaign((d) => {
        d.version = 2;
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        d.root = "";
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        d.root = "../escape";
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        d.groups = [];
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        d.groups = "bad";
      }).ok,
    ).toBe(false);
  });

  it("validates group identity, metadata, case file existence, and spans", () => {
    expect(
      mutateCampaign((d) => {
        d.groups = [null];
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        (d.groups as Record<string, unknown>[])[0].id = " ";
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        const groups = d.groups as Record<string, unknown>[];
        groups.push({ ...groups[0] });
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        (d.groups as Record<string, unknown>[])[0].name = "";
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        (d.groups as Record<string, unknown>[])[0].platform = "";
      }).ok,
    ).toBe(false);
    const missingCase = mutateCampaign((d) => {
      (d.groups as Record<string, unknown>[])[0].case = "missing.test.ts";
    });
    expect(missingCase.ok).toBe(false);
    expect(missingCase.errors.some((error: string) => error.includes("guard-decision"))).toBe(true);
    expect(
      mutateCampaign((d) => {
        (d.groups as Record<string, unknown>[])[0].spans = [];
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        (d.groups as Record<string, unknown>[])[0].spans = [null];
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        const spans = (d.groups as { spans: Record<string, unknown>[] }[])[0].spans;
        spans[0].module = "missing.ts";
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d, files) => {
        files.set(".superman/escape.ts", Buffer.from("return x > 0;\n", "utf8"));
        const spans = (d.groups as { spans: Record<string, unknown>[] }[])[0].spans;
        spans[0].module = "../escape.ts";
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        const spans = (d.groups as { spans: Record<string, unknown>[] }[])[0].spans;
        spans[0].anchor = "";
      }).ok,
    ).toBe(false);
  });

  it("validates span anchors, occurrences, and named faults", () => {
    expect(
      mutateCampaign((d) => {
        const spans = (d.groups as { spans: Record<string, unknown>[] }[])[0].spans;
        spans[0].anchor = "return x > 999;";
      }).ok,
    ).toBe(false);

    expect(
      mutateCampaign((_d, files) => {
        files.set(
          ".superman/deno-bootstrap/guard.ts",
          Buffer.from(
            "export function a(x: number) { return x > 0; }\nexport function b(x: number) { return x > 0; }\n",
          ),
        );
      }).ok,
    ).toBe(false);

    for (const occ of [0, 1]) {
      expect(
        mutateCampaign((d, files) => {
          files.set(
            ".superman/deno-bootstrap/guard.ts",
            Buffer.from(
              "export function a(x: number) { return x > 0; }\nexport function b(x: number) { return x > 0; }\n",
            ),
          );
          const spans = (d.groups as { spans: Record<string, unknown>[] }[])[0].spans;
          spans[0].occurrence = occ;
        }),
      ).toEqual({ ok: true, errors: [] });
    }

    for (const badOccurrence of [-1, 0.5, "0", 1]) {
      expect(
        mutateCampaign((d) => {
          const spans = (d.groups as { spans: Record<string, unknown>[] }[])[0].spans;
          spans[0].occurrence = badOccurrence;
        }).ok,
        String(badOccurrence),
      ).toBe(false);
    }

    expect(
      mutateCampaign((d) => {
        const spans = (d.groups as { spans: Record<string, unknown>[] }[])[0].spans;
        delete spans[0].faults;
      }).ok,
    ).toBe(false);

    expect(
      mutateCampaign((d) => {
        const spans = (d.groups as { spans: Record<string, unknown>[] }[])[0].spans;
        spans[0].faults = [];
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        const spans = (d.groups as { spans: Record<string, unknown>[] }[])[0].spans;
        spans[0].faults = [null];
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        const faults = (d.groups as { spans: { faults: Record<string, unknown>[] }[] }[])[0].spans[0].faults;
        faults[0].replaced = "not-in-anchor";
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d, files) => {
        files.set(".superman/deno-bootstrap/guard.ts", Buffer.from("export const u = undefined;\n", "utf8"));
        const span = (d.groups as { spans: Record<string, unknown>[] }[])[0].spans[0];
        span.anchor = "export const u = undefined;";
        (span.faults as Record<string, unknown>[])[0].replaced = "";
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        const faults = (d.groups as { spans: { faults: Record<string, unknown>[] }[] }[])[0].spans[0].faults;
        faults[0].mutatorName = "";
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        const faults = (d.groups as { spans: { faults: Record<string, unknown>[] }[] }[])[0].spans[0].faults;
        faults[0].case = "";
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        const faults = (d.groups as { spans: { faults: Record<string, unknown>[] }[] }[])[0].spans[0].faults;
        faults[0].replacement = 42;
      }).ok,
    ).toBe(false);
    expect(
      mutateCampaign((d) => {
        const faults = (d.groups as { spans: { faults: Record<string, unknown>[] }[] }[])[0].spans[0].faults;
        faults[0].replacement = "";
      }),
    ).toEqual({ ok: true, errors: [] });
  });
});

describe("validatePolicyInventories — mutation-dispositions.json", () => {
  const mutateDispositions = (edit: (doc: Record<string, unknown>, files: Map<string, Buffer>) => void) =>
    mutateJson(".superman/ci/mutation-dispositions.json", edit);

  it("fails on missing, wrong version, empty/non-array dispositions, and duplicates", () => {
    const missing = validFixtureFiles();
    missing.delete(".superman/ci/mutation-dispositions.json");
    expect(runMemory(missing).ok).toBe(false);

    expect(
      mutateDispositions((d) => {
        d.version = 2;
      }).ok,
    ).toBe(false);
    expect(
      mutateDispositions((d) => {
        d.dispositions = [];
      }).ok,
    ).toBe(false);
    expect(
      mutateDispositions((d) => {
        d.dispositions = null;
      }).ok,
    ).toBe(false);
    expect(
      mutateDispositions((d) => {
        d.dispositions = [null];
      }).ok,
    ).toBe(false);
    expect(
      mutateDispositions((d) => {
        const items = d.dispositions as Record<string, unknown>[];
        items.push({ ...items[0] });
      }).ok,
    ).toBe(false);
    const twoMissingIds = mutateDispositions((d) => {
      const items = d.dispositions as Record<string, unknown>[];
      items[0].identity = "";
      items.push({ ...items[0] });
    });
    expect(twoMissingIds.ok).toBe(false);
    expect(twoMissingIds.errors.some((error: string) => error.includes("duplicate disposition"))).toBe(false);
    const twoBadFiles = mutateDispositions((d) => {
      const items = d.dispositions as Record<string, unknown>[];
      items[0].file = "../escape.ts";
      items.push({ ...items[0] });
    });
    expect(twoBadFiles.ok).toBe(false);
    expect(twoBadFiles.errors.some((error: string) => error.includes("duplicate disposition"))).toBe(false);
  });

  it("validates kind/status pairing, rationale fields, approved date, and file existence", () => {
    expect(
      mutateDispositions((d) => {
        (d.dispositions as Record<string, unknown>[])[0].status = "NoCoverage";
      }),
    ).toEqual({ ok: true, errors: [] });
    expect(
      mutateDispositions((d) => {
        const entry = (d.dispositions as Record<string, unknown>[])[0];
        entry.kind = "temporal";
        entry.status = "Timeout";
      }),
    ).toEqual({ ok: true, errors: [] });

    expect(
      mutateDispositions((d) => {
        (d.dispositions as Record<string, unknown>[])[0].status = "Timeout";
      }).ok,
    ).toBe(false);
    expect(
      mutateDispositions((d) => {
        const entry = (d.dispositions as Record<string, unknown>[])[0];
        entry.kind = "temporal";
        entry.status = "Survived";
      }).ok,
    ).toBe(false);
    expect(
      mutateDispositions((d) => {
        const entry = (d.dispositions as Record<string, unknown>[])[0];
        entry.kind = "waiver";
        entry.status = "Timeout";
      }).ok,
    ).toBe(false);

    for (const field of ["identity", "behaviour", "domain", "argument", "evidence"]) {
      expect(
        mutateDispositions((d) => {
          (d.dispositions as Record<string, unknown>[])[0][field] = "  ";
        }).ok,
        field,
      ).toBe(false);
    }
    for (const badDate of ["", "2026-1-05", "x2026-12-05", "2026-12-05x", 20261205, ["2026-12-05"]]) {
      expect(
        mutateDispositions((d) => {
          (d.dispositions as Record<string, unknown>[])[0].approved = badDate;
        }).ok,
        String(badDate),
      ).toBe(false);
    }
    expect(
      mutateDispositions((d) => {
        (d.dispositions as Record<string, unknown>[])[0].file = "src/missing.ts";
      }).ok,
    ).toBe(false);
    expect(
      mutateDispositions((d) => {
        (d.dispositions as Record<string, unknown>[])[0].file = "../escape.ts";
      }).ok,
    ).toBe(false);
  });

  it("validates assumptions array, sha256 format, existence, and fails on stale assumption hashes", () => {
    expect(
      mutateDispositions((d) => {
        (d.dispositions as Record<string, unknown>[])[0].assumptions = [];
      }).ok,
    ).toBe(false);
    expect(
      mutateDispositions((d) => {
        (d.dispositions as Record<string, unknown>[])[0].assumptions = [null];
      }).ok,
    ).toBe(false);
    const badAssumptionPath = mutateDispositions((d) => {
      (d.dispositions as { assumptions: Record<string, unknown>[] }[])[0].assumptions[0].path = "../escape.ts";
    });
    expect(badAssumptionPath.ok).toBe(false);
    expect(badAssumptionPath.errors.some((error: string) => error.includes("safe relative path"))).toBe(true);

    const missingAssumption = mutateDispositions((d) => {
      (d.dispositions as { assumptions: Record<string, unknown>[] }[])[0].assumptions[0].path =
        "src/missing-assumption.ts";
    });
    expect(missingAssumption.ok).toBe(false);
    expect(
      missingAssumption.errors.some(
        (error: string) => error.includes("src/sample.ts") && error.includes("src/missing-assumption.ts"),
      ),
    ).toBe(true);

    const sourceHash = sha256("export function guard(x: number): boolean {\n  return x > 0;\n}\n");
    for (const badHash of [
      "a".repeat(63),
      `${sourceHash}0`,
      `0${sourceHash}`,
      sourceHash.toUpperCase(),
      `g${sourceHash.slice(1)}`,
      123,
      [sourceHash],
    ]) {
      const badHashResult = mutateDispositions((d) => {
        (d.dispositions as { assumptions: Record<string, unknown>[] }[])[0].assumptions[0].sha256 = badHash;
      });
      expect(badHashResult.ok, String(badHash)).toBe(false);
      expect(badHashResult.errors, String(badHash)).toHaveLength(1);
      expect(badHashResult.errors[0], String(badHash)).toContain("64-char hex sha256");
    }

    const stale = mutateDispositions((_d, files) => {
      files.set(
        "src/sample.ts",
        Buffer.from("export function guard(x: number): boolean {\n  return x >= 0;\n}\n", "utf8"),
      );
    });
    expect(stale.ok).toBe(false);
    expect(
      stale.errors.some(
        (error: string) =>
          error.includes("ConditionalExpression:function:abc+10:x > 0->true") &&
          error.includes("src/sample.ts") &&
          error.includes("stale"),
      ),
    ).toBe(true);
  });
});

describe("validatePolicyInventories — coverage.json", () => {
  const mutateCoverage = (edit: (doc: Record<string, unknown>) => void) =>
    mutateJson(".superman/ci/coverage.json", edit);

  it("fails on missing file, wrong version/target, or invalid minimum floors", () => {
    const missing = validFixtureFiles();
    missing.delete(".superman/ci/coverage.json");
    expect(runMemory(missing).ok).toBe(false);

    expect(
      mutateCoverage((d) => {
        d.version = 2;
      }).ok,
    ).toBe(false);
    expect(
      mutateCoverage((d) => {
        d.target = 95;
      }).ok,
    ).toBe(false);
    expect(
      mutateCoverage((d) => {
        d.minimum = null;
      }).ok,
    ).toBe(false);

    expect(
      mutateCoverage((d) => {
        d.minimum = { lines: 100, statements: 100, branches: 90, functions: 95 };
      }),
    ).toEqual({ ok: true, errors: [] });

    for (const metric of ["lines", "statements", "branches", "functions"]) {
      for (const badFloor of [89, 89.9, 101, "95", null]) {
        expect(
          mutateCoverage((d) => {
            (d.minimum as Record<string, unknown>)[metric] = badFloor;
          }).ok,
          `${metric}=${String(badFloor)}`,
        ).toBe(false);
      }
    }
  });

  it("accepts a coverage policy without a deno inventory when the other inventories are valid", () => {
    expect(
      mutateCoverage((d) => {
        delete d.deno;
      }),
    ).toMatchObject({ ok: true });
  });

  it("validates product, node, tests, exclude, and deno coverage inventories", () => {
    for (const field of ["product", "node", "tests", "exclude"]) {
      expect(
        mutateCoverage((d) => {
          d[field] = [];
        }).ok,
        `${field} empty`,
      ).toBe(false);
      expect(
        mutateCoverage((d) => {
          d[field] = ["src/**/*.ts", " "];
        }).ok,
        `${field} blank`,
      ).toBe(false);
    }
    expect(
      mutateCoverage((d) => {
        d.deno = null;
      }).ok,
    ).toBe(false);
    expect(
      mutateCoverage((d) => {
        (d.deno as Record<string, unknown>).root = "../escape";
      }).ok,
    ).toBe(false);
    expect(
      mutateCoverage((d) => {
        (d.deno as Record<string, unknown>).patterns = [];
      }).ok,
    ).toBe(false);
    expect(
      mutateCoverage((d) => {
        (d.deno as Record<string, unknown>).members = [];
      }).ok,
    ).toBe(false);
    expect(
      mutateCoverage((d) => {
        (d.deno as Record<string, unknown>).members = ["../escape.ts"];
      }).ok,
    ).toBe(false);
    expect(
      mutateCoverage((d) => {
        (d.deno as Record<string, unknown>).members = [
          ".superman/deno-bootstrap/guard.ts",
          ".superman/deno-bootstrap/guard.ts",
        ];
      }).ok,
    ).toBe(false);
    expect(
      mutateCoverage((d) => {
        (d.deno as Record<string, unknown>).members = [".superman/deno-bootstrap/missing.ts"];
      }).ok,
    ).toBe(false);
    expect(
      mutateCoverage((d) => {
        (d.deno as Record<string, unknown>).collector = ".superman/deno-bootstrap/missing-collector.ts";
      }).ok,
    ).toBe(false);
  });
});

describe("validatePolicyInventories — biome.json and live repository", () => {
  const mutateBiome = (edit: (doc: Record<string, unknown>) => void) => mutateJson("biome.json", edit);

  it("fails on missing biome.json, disabled linter, or weakened correctness rules", () => {
    const missing = validFixtureFiles();
    missing.delete("biome.json");
    expect(runMemory(missing).ok).toBe(false);

    expect(
      mutateBiome((d) => {
        d.linter = null;
      }).ok,
    ).toBe(false);
    expect(
      mutateBiome((d) => {
        (d.linter as Record<string, unknown>).enabled = false;
      }).ok,
    ).toBe(false);
    expect(
      mutateBiome((d) => {
        (d.linter as Record<string, unknown>).rules = null;
      }).ok,
    ).toBe(false);
    expect(
      mutateBiome((d) => {
        ((d.linter as Record<string, unknown>).rules as Record<string, unknown>).suspicious = null;
      }).ok,
    ).toBe(false);

    for (const rule of ["noExplicitAny", "noTsIgnore", "noImportCycles"]) {
      for (const badSeverity of ["warn", "info", "off", { level: "error" }, undefined]) {
        expect(
          mutateBiome((d) => {
            const suspicious = ((d.linter as Record<string, unknown>).rules as Record<string, unknown>)
              .suspicious as Record<string, unknown>;
            if (badSeverity === undefined) delete suspicious[rule];
            else suspicious[rule] = badSeverity;
          }).ok,
          `${rule}=${String(badSeverity)}`,
        ).toBe(false);
      }
    }
  });

  it("validates Biome advisory cohort rules, non-weakened thresholds, and counting semantics", () => {
    expect(
      mutateBiome((d) => {
        ((d.linter as Record<string, unknown>).rules as Record<string, unknown>).complexity = null;
      }).ok,
    ).toBe(false);

    expect(
      mutateBiome((d) => {
        const complexity = ((d.linter as Record<string, unknown>).rules as Record<string, unknown>)
          .complexity as Record<string, Record<string, unknown>>;
        complexity.noExcessiveCognitiveComplexity = { level: "warn", options: { maxAllowedComplexity: 12 } };
        complexity.useMaxParams = { level: "hint", options: { max: 3 } };
      }),
    ).toEqual({ ok: true, errors: [] });

    const weakenCases: Array<{
      label: string;
      rule: string;
      value: unknown;
    }> = [
      { label: "missing cognitive", rule: "noExcessiveCognitiveComplexity", value: undefined },
      {
        label: "off cognitive",
        rule: "noExcessiveCognitiveComplexity",
        value: { level: "off", options: { maxAllowedComplexity: 15 } },
      },
      {
        label: "error cognitive",
        rule: "noExcessiveCognitiveComplexity",
        value: { level: "error", options: { maxAllowedComplexity: 15 } },
      },
      {
        label: "non-string level",
        rule: "noExcessiveCognitiveComplexity",
        value: { level: 1, options: { maxAllowedComplexity: 15 } },
      },
      { label: "missing options", rule: "noExcessiveCognitiveComplexity", value: { level: "info" } },
      {
        label: "cognitive > 15",
        rule: "noExcessiveCognitiveComplexity",
        value: { level: "info", options: { maxAllowedComplexity: 16 } },
      },
      {
        label: "cognitive 0",
        rule: "noExcessiveCognitiveComplexity",
        value: { level: "info", options: { maxAllowedComplexity: 0 } },
      },
      {
        label: "lines missing options",
        rule: "noExcessiveLinesPerFunction",
        value: { level: "info" },
      },
      {
        label: "lines > 50",
        rule: "noExcessiveLinesPerFunction",
        value: { level: "info", options: { maxLines: 51, skipBlankLines: false, skipIifes: false } },
      },
      {
        label: "skipBlankLines true",
        rule: "noExcessiveLinesPerFunction",
        value: { level: "info", options: { maxLines: 50, skipBlankLines: true, skipIifes: false } },
      },
      {
        label: "skipIifes true",
        rule: "noExcessiveLinesPerFunction",
        value: { level: "info", options: { maxLines: 50, skipBlankLines: false, skipIifes: true } },
      },
      { label: "max params > 4", rule: "useMaxParams", value: { level: "info", options: { max: 5 } } },
      { label: "max params off", rule: "useMaxParams", value: { level: "off", options: { max: 4 } } },
    ];
    for (const item of weakenCases) {
      expect(
        mutateBiome((d) => {
          const complexity = ((d.linter as Record<string, unknown>).rules as Record<string, unknown>)
            .complexity as Record<string, unknown>;
          if (item.value === undefined) delete complexity[item.rule];
          else complexity[item.rule] = item.value;
        }).ok,
        item.label,
      ).toBe(false);
    }
  });

  it("validatePolicyInventories reports at most stale disposition assumption hash errors on the live repository", () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const direct = validatePolicyInventories({ root: repoRoot, readFile: liveRepoFileReader(repoRoot) });
    for (const error of direct.errors) {
      expect(
        error.startsWith(".superman/ci/mutation-dispositions.json: disposition ") &&
          error.includes(" has stale assumption "),
        error,
      ).toBe(true);
    }
  });

  it("validatePolicyInventories passes with zero errors across all five live policy files once moved assumption digests are aligned", () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const rawDispositions = JSON.parse(
      readFileSync(join(repoRoot, ".superman/ci/mutation-dispositions.json"), "utf8"),
    ) as {
      version: number;
      dispositions: Array<{ assumptions: Array<{ path: string; sha256: string }> }>;
    };
    const readLive = liveRepoFileReader(repoRoot);
    const alignedDispositions = {
      ...rawDispositions,
      dispositions: rawDispositions.dispositions.map((entry) => ({
        ...entry,
        assumptions: entry.assumptions.map((assumption) => {
          const diskBytes = readLive(assumption.path) ?? readFileSync(join(repoRoot, assumption.path));
          return {
            path: assumption.path,
            sha256: createHash("sha256").update(diskBytes).digest("hex"),
          };
        }),
      })),
    };
    const alignedBuffer = Buffer.from(JSON.stringify(alignedDispositions), "utf8");
    const liveConforming = validatePolicyInventories({
      root: repoRoot,
      readFile: (relativePath: string) => {
        if (relativePath === ".superman/ci/mutation-dispositions.json") return alignedBuffer;
        return readLive(relativePath);
      },
    });
    expect(liveConforming).toEqual({ ok: true, errors: [] });
  });

  it("conforms to all five fixture policy declarations without reading live repository files", () => {
    const files = validFixtureFiles();
    const res = validatePolicyInventories({
      root: "/virtual-fixture",
      readFile: (relativePath: string) => files.get(relativePath),
    });
    expect(res).toEqual({ ok: true, errors: [] });

    const staleFiles = validFixtureFiles();
    const rawDisp = JSON.parse(staleFiles.get(".superman/ci/mutation-dispositions.json")?.toString("utf8") ?? "{}") as {
      version: number;
      dispositions: Array<{ assumptions: Array<{ path: string; sha256: string }> }>;
    };
    const firstAssumption = rawDisp.dispositions[0]?.assumptions[0];
    expect(firstAssumption).toBeDefined();
    if (firstAssumption) {
      staleFiles.set(firstAssumption.path, Buffer.from("export const drifted = true;\n", "utf8"));
      const stale = validatePolicyInventories({
        root: "/virtual-fixture",
        readFile: (relativePath: string) => staleFiles.get(relativePath),
      });
      expect(stale.ok).toBe(false);
      expect(stale.errors.length).toBeGreaterThan(0);
      for (const error of stale.errors) {
        expect(
          error.startsWith(".superman/ci/mutation-dispositions.json: disposition ") &&
            error.includes(" has stale assumption "),
          error,
        ).toBe(true);
      }
    }
  });

  it("ticket 153: strict post-commit inventory validation still requires .superman/ci/mutation-dispositions.json", () => {
    const files = validFixtureFiles();
    files.delete(".superman/ci/mutation-dispositions.json");
    const res = validatePolicyInventories({
      root: "/virtual-fixture",
      readFile: (relativePath: string) => files.get(relativePath),
    });
    expect(res.ok).toBe(false);
    expect(res.errors).toContain(".superman/ci/mutation-dispositions.json: missing required policy declaration");
  });
});
