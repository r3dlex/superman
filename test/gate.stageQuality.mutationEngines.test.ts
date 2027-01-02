import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { sha256Hex } from "../src/core/hash.ts";
import type { ExecHost } from "../src/exec.ts";
import type {
  EngineMutantRecord,
  EnginePreRunCountResult,
  EngineRunSpec,
  MutationEngineAdapter,
  MutationEngineConfigEntry,
} from "../src/gates/mutationEngine.ts";
import { computeSourceDigest, type QualityProfileRecord } from "../src/gates/qualityRecord.ts";
import { evaluateFullStageQuality } from "../src/gates/stageQuality.ts";
import { configTemplate } from "../src/templates/config.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

vi.setConfig({ testTimeout: 3_660_000, hookTimeout: 3_660_000 });

const SHA_BASE = "1".repeat(40);
const SHA_HASH = "a".repeat(64);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function writeText(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function makeMutant(id: string, file: string, rawOutcome: string): EngineMutantRecord {
  return {
    id,
    file,
    line: 1,
    span: { startLine: 1, endLine: 1 },
    rawOutcome,
    mutation: { op: id },
  };
}

function makeProfile(params: {
  profile: "product" | "broad";
  engine: string;
  file: string;
  content: string;
  killed: number;
  survived: number;
  jscpdPct?: number;
  qualityInputsHash?: string;
}): QualityProfileRecord {
  const digest = sha256Hex(params.content);
  const files = { [params.file]: digest };
  const total = params.killed + params.survived;
  return {
    profile: params.profile,
    engine: params.engine,
    scope: params.file,
    lane: params.profile === "broad" ? "broad" : "corpus",
    qualityInputsHash: params.qualityInputsHash ?? SHA_HASH,
    sourceDigest: computeSourceDigest(files),
    files,
    mutationScore: (params.killed / total) * 100,
    ...(params.jscpdPct !== undefined ? { jscpdPct: params.jscpdPct } : {}),
    counts: {
      Killed: params.killed,
      Survived: params.survived,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      totalMutants: total,
    },
    receiptRef: {
      receiptDigest: SHA_HASH,
      verdict: "pass",
      inputIntegrityStatus: "pass",
      gateStatus: "pass",
      reportPresent: true,
    },
    dispositions: [],
    evaluatedSha: SHA_BASE,
  };
}

function makeAdapter(options: {
  name?: string;
  language?: "elixir" | "rust";
  canonicalLeg?: MutationEngineAdapter["canonicalLeg"];
}): MutationEngineAdapter {
  const name = options.name ?? "eng-a";
  return {
    name,
    languages: [options.language ?? "elixir"],
    canonicalLeg: options.canonicalLeg ?? "linux-arm64",
    selectionRule: "diff-lines",
    builtInOmissions: [],
    optionsAllowlist: [{ flag: "--preset", kind: "value" }],
    outcomeTable: {
      caught: "killed",
      missed: "survived",
      timeout: "timeout",
      equivalent: "equivalent",
      unviable: "compiler-rejected",
    },
    readPin: ({ lockTools }: { lockTools: Readonly<Record<string, string>> }) => lockTools[name],
    readInstalledVersion: async () => ({ ok: true, version: "1.0.0" }),
    buildRequiredFlags: ({ mode, outputPath }: { mode: string; outputPath: string }) => [
      `--mode=${mode}`,
      "--out",
      outputPath,
    ],
    runControl: async () => ({ ok: true }),
    runPreRunCount: async (): Promise<EnginePreRunCountResult> => ({
      ok: true,
      mode: "measured",
      expectedCount: 1,
      testableCount: 1,
      equivalentCount: 0,
      budgetCount: 1,
    }),
    runMeasured: async ({ run, outputPath }: { run: EngineRunSpec; outputPath: string }) => {
      const file = run.files[0] ?? "lib/a.ex";
      writeFileSync(
        outputPath,
        JSON.stringify({ partial: false, controlPassed: true, mutants: [makeMutant("m1", file, "caught")] }),
      );
      return { ok: true };
    },
    parseReport: ({ outputPath }: { outputPath: string }) => {
      const parsed = JSON.parse(readFileSync(outputPath, "utf8")) as {
        partial: boolean;
        controlPassed: boolean;
        mutants: EngineMutantRecord[];
      };
      return { ok: true, ...parsed };
    },
  };
}

function makeStageQualityFixture(options: {
  engines?: MutationEngineConfigEntry[];
  delegationsContent?: string;
  lockContent?: string;
}): { root: string; baseSha: string; headSha: string } {
  const root = initRepo("superman-sq-eng-");
  tempDirs.push(root);
  const cfg = JSON.parse(
    configTemplate({
      repo: "acme/poly",
      approver: "alice",
      appId: 123456,
      appSlug: "acme-bot",
      repoKind: "polyglot",
      requiredChecks: [
        { workflow: ".github/workflows/superman.yml", job: "gates (ubuntu-24.04)", app: "github-actions" },
      ],
      mutationEngines: options.engines,
    } as unknown as Parameters<typeof configTemplate>[0]),
  ) as { gates: Record<string, unknown> };
  cfg.gates.typecheck = ["true"];
  cfg.gates.lint = ["true"];
  cfg.gates.test = ["true"];
  writeText(root, "superman.config.json", `${JSON.stringify(cfg, null, 2)}\n`);
  writeText(
    root,
    ".superman/ci/bootstrap.json",
    JSON.stringify({
      version: 1,
      tools: {},
      declarations: [{ gate: "G6", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "bootstrap na" }],
      stages: {
        "pre-pr": ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
        ci: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
        nightly: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
      },
    }),
  );
  if (options.delegationsContent !== undefined) {
    writeText(root, ".superman/ci/mutation-delegations.json", options.delegationsContent);
  }
  if (options.lockContent !== undefined) {
    writeText(root, "superman.lock.json", options.lockContent);
  }
  writeText(
    root,
    ".superman/ci/tool-assets.json",
    JSON.stringify({
      deno: {
        version: "2.9.8",
        "linux-arm64": {
          url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-aarch64-unknown-linux-gnu.zip",
          sha256: SHA_HASH,
          status: "accepted",
          approval: "gate1.md#1",
        },
      },
    }),
  );
  writeText(root, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(root, "lib/a.ex", "defmodule A do def f, do: 1 end\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const baseSha = git(root, "rev-parse", "HEAD");
  writeText(root, "lib/a.ex", "defmodule A do def f, do: 2 end\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "head");
  const headSha = git(root, "rev-parse", "HEAD");
  return { root, baseSha, headSha };
}

function makeTwoEngineStageQualityRepo(): { root: string; baseSha: string; headSha: string } {
  const engines: MutationEngineConfigEntry[] = [
    {
      language: "elixir",
      tool: "eng-a",
      scope: ["lib/**/*.ex"],
      options: [],
      leg: "linux-arm64",
      normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
    },
    {
      language: "rust",
      tool: "eng-rs",
      scope: ["src/**/*.rs"],
      options: [],
      leg: "linux-x64",
      normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
    },
  ];
  return makeStageQualityFixture({
    engines,
    delegationsContent: JSON.stringify({
      version: 1,
      declarations: [
        {
          gate: "G6",
          engine: "eng-rs",
          stage: "ci",
          leg: "linux-arm64",
          status: "n/a",
          delegatedTo: "linux-x64",
          reason: "rust runs on x64",
        },
      ],
    }),
    lockContent: JSON.stringify({
      version: 1,
      pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
      overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
      tools: { "eng-a": "1.0.0", "eng-rs": "2.0.0" },
    }),
  });
}

function makeTsStageRepo(tools: Record<string, string> = {}): string {
  const root = initRepo("superman-sq-ts-");
  tempDirs.push(root);
  writeText(
    root,
    "superman.config.json",
    configTemplate({
      repo: "acme/ts",
      approver: "alice",
      appId: 123456,
      appSlug: "acme-bot",
      repoKind: "ts",
      requiredChecks: [
        { workflow: ".github/workflows/superman.yml", job: "gates (ubuntu-24.04)", app: "github-actions" },
      ],
    }),
  );
  writeText(
    root,
    ".superman/ci/bootstrap.json",
    JSON.stringify({
      version: 1,
      tools,
      declarations: [{ gate: "G6", stage: "pre-pr", leg: "linux-x64", status: "n/a", reason: "empty" }],
      stages: {
        "pre-pr": ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
        ci: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
        nightly: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
      },
    }),
  );
  writeText(root, "src/a.ts", "export const a = 1;\n");
  writeText(root, "stryker.config.json", JSON.stringify({ testRunner: "vitest" }));
  writeText(root, ".jscpd.json", JSON.stringify({ minTokens: 50, minLines: 5 }));
  return root;
}

function computeRepoQualityInputsHash(root: string, tools: Record<string, string>): string {
  const paths = [".jscpd.json", ".superman/ci/bootstrap.json", "stryker.config.json", "superman.config.json"];
  const policies = paths.map((p): [string, string] => {
    const bytes = readFileSync(join(root, p));
    const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    return [p, `100644 blob ${oid}\t${p}\0`];
  });
  return sha256Hex(
    JSON.stringify({
      schema: "superman.bootstrap-quality/3",
      tools,
      policies,
      scopes: {
        duplication: ["src/**/*.ts"],
        mutation: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequest: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "changed-files",
      },
      execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
      critical: [],
      checker: "superman-cli",
      snapshotRunner: "superman-cli",
    }),
  );
}
function hybridHost(rules: Parameters<typeof responderHost>[0]): ExecHost {
  const real = nodeHost();
  const fake = responderHost(rules).host;
  class Command {
    private readonly inner: InstanceType<ExecHost["Command"]>;
    constructor(program: string, options: ConstructorParameters<ExecHost["Command"]>[1]) {
      this.inner = program === "git" ? new real.Command(program, options) : new fake.Command(program, options);
    }
    spawn() {
      return this.inner.spawn();
    }
  }
  return { Command: Command as unknown as ExecHost["Command"], kill() {}, cwd: real.cwd };
}

describe("mutation engine delegations", () => {
  test.each([
    { label: "malformed delegations JSON", content: "{bad", expected: "mutation-delegations.json" },
    {
      label: "invalid delegation entry",
      content: JSON.stringify({ version: 1, declarations: [{ gate: "BAD" }] }),
      expected: "GC01:",
    },
    {
      label: "empty string engine field",
      content: JSON.stringify({
        version: 1,
        declarations: [{ gate: "G6", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "r", engine: "" }],
      }),
      expected: "GC01: invalid engine",
    },
    {
      label: "non-string engine field",
      content: JSON.stringify({
        version: 1,
        declarations: [{ gate: "G6", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "r", engine: 42 }],
      }),
      expected: "GC01: invalid engine",
    },
    {
      label: "empty string delegatedTo field",
      content: JSON.stringify({
        version: 1,
        declarations: [
          {
            gate: "G6",
            engine: "eng-a",
            stage: "ci",
            leg: "linux-arm64",
            status: "n/a",
            reason: "r",
            delegatedTo: "  ",
          },
        ],
      }),
      expected: "GC01: invalid delegatedTo",
    },
    {
      label: "non-string delegatedTo field",
      content: JSON.stringify({
        version: 1,
        declarations: [
          {
            gate: "G6",
            engine: "eng-a",
            stage: "ci",
            leg: "linux-arm64",
            status: "n/a",
            reason: "r",
            delegatedTo: 99,
          },
        ],
      }),
      expected: "GC01: invalid delegatedTo",
    },
    {
      label: "empty string decision field",
      content: JSON.stringify({
        version: 1,
        declarations: [
          {
            gate: "G6",
            stage: "ci",
            leg: "linux-arm64",
            status: "n/a",
            reason: "r",
            decision: "  ",
          },
        ],
      }),
      expected: "GC01: invalid decision",
    },
  ])("stageQuality refuses $label", async ({ content, expected }) => {
    const { root, baseSha, headSha } = makeStageQualityFixture({ delegationsContent: content });
    const loaded = loadConfig(root);
    const res = await evaluateFullStageQuality({
      root,
      stage: "ci",
      gate: "G6",
      baseSha,
      evaluatedSha: headSha,
      branch: "ticket/sample-01",
      leg: "linux-arm64",
      config: loaded.config,
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    });
    expect(res.code).toBe(1);
    expect(res.results[0]?.reason).toContain(expected);
  });
});

describe("mutation engine tool-version collection", () => {
  test("stageQuality collects multi-engine tool versions and omits delegated engines without versions", async () => {
    const { root, baseSha, headSha } = makeTwoEngineStageQualityRepo();
    const loaded = loadConfig(root);
    const multiRes = await evaluateFullStageQuality({
      root,
      stage: "ci",
      gate: "G6",
      baseSha,
      evaluatedSha: headSha,
      branch: "ticket/sample-01",
      leg: "linux-arm64",
      config: loaded.config,
      mutationAdapters: [
        makeAdapter({ name: "eng-a", language: "elixir" }),
        makeAdapter({ name: "eng-rs", language: "rust", canonicalLeg: "linux-x64" }),
      ],
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
    expect(multiRes.code).toBe(0);
    expect(multiRes.tools["eng-a"]).toBe("1.0.0");
    expect(Object.hasOwn(multiRes.tools, "eng-rs")).toBe(false);
  });

  test("stageQuality collects single legacy Stryker engine version when engines array is absent", async () => {
    const root = makeTsStageRepo();
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    const baseSha = git(root, "rev-parse", "HEAD");
    writeText(root, "src/a.ts", "export const a = 2;\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "head");
    const headSha = git(root, "rev-parse", "HEAD");
    const loaded = loadConfig(root);
    const res = await evaluateFullStageQuality({
      root,
      stage: "pre-pr",
      gate: "G6",
      baseSha,
      evaluatedSha: headSha,
      branch: "ticket/sample-01",
      leg: "linux-x64",
      config: loaded.config,
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    });
    const firstResult = res.results[0] as Record<string, unknown> | undefined;
    expect(firstResult?.engine).toBe("stryker");
    expect(res.results[0]?.toolVersion).toBeUndefined();
    expect(firstResult?.engines).toBeUndefined();
    expect(res.tools.stryker).toBe("10.1.1");
  });

  test("stageQuality uses SUPERMAN_MUTATION_ENGINE fallback in slow lane and records single engine version", async () => {
    const { root, baseSha, headSha } = makeTwoEngineStageQualityRepo();
    const loaded = loadConfig(root);
    const slowEnvRes = await evaluateFullStageQuality({
      root,
      stage: "ci",
      gate: "G6",
      mutationLane: "slow",
      baseSha,
      evaluatedSha: headSha,
      branch: "ticket/sample-01",
      leg: "linux-arm64",
      config: loaded.config,
      mutationAdapters: [makeAdapter({ name: "eng-a", language: "elixir" })],
      host: nodeHost(),
      env: { SUPERMAN_MUTATION_ENGINE: "eng-a" },
      now: () => new Date("2026-12-16T00:00:00Z"),
    } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
    expect(slowEnvRes.code).toBe(0);
    expect(slowEnvRes.results[0]).toMatchObject({ gate: "G6", status: "n/a", engine: "eng-a" });
    expect(slowEnvRes.tools["eng-a"]).toBe("1.0.0");
  });

  test("stageQuality fails G6 with missing version pin when superman.lock.json is malformed", async () => {
    const { root, baseSha, headSha } = makeStageQualityFixture({
      engines: [
        {
          language: "elixir",
          tool: "eng-a",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
      lockContent: "{bad-lock",
    });
    const loaded = loadConfig(root);
    const res = await evaluateFullStageQuality({
      root,
      stage: "ci",
      gate: "G6",
      baseSha,
      evaluatedSha: headSha,
      branch: "ticket/sample-01",
      leg: "linux-arm64",
      config: loaded.config,
      mutationAdapters: [makeAdapter({ name: "eng-a", language: "elixir" })],
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
    expect(res.code).toBe(1);
    expect(res.results[0]?.reason).toContain("missing version pin");
    expect(Object.hasOwn(res.tools, "eng-a")).toBe(false);
  });
});

describe("mutation engine language scope forwarding", () => {
  test("stageQuality forwards affectedModel provider ids to mutation engine language checks", async () => {
    const { root, baseSha, headSha } = makeTwoEngineStageQualityRepo();
    const loaded = loadConfig(root);
    const csharpFail = await evaluateFullStageQuality({
      root,
      stage: "ci",
      gate: "G6",
      baseSha,
      evaluatedSha: headSha,
      branch: "ticket/sample-01",
      leg: "linux-arm64",
      config: loaded.config,
      mutationAdapters: [makeAdapter({ name: "eng-a", language: "elixir" })],
      affectedModel: {
        mode: "affected",
        providers: [{ id: "csharp", detected: true, status: "ok", targets: [] }],
        criticalAcceptance: { cases: [] },
        execution: { cacheReuseAllowed: false, freshOnlyGates: [] },
        targets: [],
        changedFiles: [],
        ignoredFiles: [],
        forceFull: null,
        typecheckFallback: null,
        snapshotHash: `sha256-${SHA_HASH}`,
      },
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
    expect(csharpFail.code).toBe(1);
    expect(csharpFail.results[0]?.reason).toContain("csharp");
  });
});

describe("base ratchet read-back", () => {
  test("stageQuality base ratchet read-back rejects tampered engine-scoped product profile", async () => {
    const { root, baseSha, headSha } = makeStageQualityFixture({
      engines: [
        {
          language: "elixir",
          tool: "eng-a",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    });
    const badBaseRatchet = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: "defmodule Tampered do end\n",
          killed: 1,
          survived: 0,
        }),
      },
    });
    writeText(root, "superman.ratchet.json", badBaseRatchet);
    git(root, "add", "superman.ratchet.json");
    git(root, "commit", "-qm", "tampered ratchet");
    const tamperedSha = git(root, "rev-parse", "HEAD");
    const loaded = loadConfig(root);
    const res = await evaluateFullStageQuality({
      root,
      stage: "ci",
      gate: "G6",
      baseSha: tamperedSha,
      evaluatedSha: headSha,
      branch: "ticket/sample-01",
      leg: "linux-arm64",
      config: loaded.config,
      mutationAdapters: [makeAdapter({ name: "eng-a", language: "elixir" })],
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
    expect(res.code).toBe(1);
    expect(res.results[0]?.reason).toContain("invalid base superman.ratchet.json product:eng-a profile");
    expect(baseSha).not.toBe(tamperedSha);
  });

  test("stageQuality base ratchet read-back rejects tampered engine-scoped broad profile", async () => {
    const { root, headSha } = makeStageQualityFixture({
      engines: [
        {
          language: "elixir",
          tool: "eng-a",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    });
    const badBroadRatchet = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "broad:eng-a": makeProfile({
          profile: "broad",
          engine: "eng-a",
          file: "lib/a.ex",
          content: "defmodule Tampered do end\n",
          killed: 1,
          survived: 0,
        }),
      },
    });
    writeText(root, "superman.ratchet.json", badBroadRatchet);
    git(root, "add", "superman.ratchet.json");
    git(root, "commit", "-qm", "tampered broad ratchet");
    const tamperedSha = git(root, "rev-parse", "HEAD");
    const loaded = loadConfig(root);
    const res = await evaluateFullStageQuality({
      root,
      stage: "ci",
      gate: "G6",
      baseSha: tamperedSha,
      evaluatedSha: headSha,
      branch: "ticket/sample-01",
      leg: "linux-arm64",
      config: loaded.config,
      mutationAdapters: [makeAdapter({ name: "eng-a", language: "elixir" })],
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
    expect(res.code).toBe(1);
    expect(res.results[0]?.reason).toContain("invalid base superman.ratchet.json broad:eng-a profile");
  });

  test("stageQuality base ratchet read-back rejects tampered engine profiles in sorted key order", async () => {
    const { root, headSha } = makeStageQualityFixture({
      engines: [
        {
          language: "elixir",
          tool: "eng-a",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    });
    const multiTampered = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:z-eng": makeProfile({
          profile: "product",
          engine: "z-eng",
          file: "lib/a.ex",
          content: "tampered-z\n",
          killed: 1,
          survived: 0,
        }),
        "product:a-eng": makeProfile({
          profile: "product",
          engine: "a-eng",
          file: "lib/a.ex",
          content: "tampered-a\n",
          killed: 1,
          survived: 0,
        }),
      },
    });
    writeText(root, "superman.ratchet.json", multiTampered);
    git(root, "add", "superman.ratchet.json");
    git(root, "commit", "-qm", "unsorted tampered ratchets");
    const tamperedSha = git(root, "rev-parse", "HEAD");
    const loaded = loadConfig(root);
    const res = await evaluateFullStageQuality({
      root,
      stage: "ci",
      gate: "G6",
      baseSha: tamperedSha,
      evaluatedSha: headSha,
      branch: "ticket/sample-01",
      leg: "linux-arm64",
      config: loaded.config,
      mutationAdapters: [makeAdapter({ name: "eng-a", language: "elixir" })],
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
    expect(res.code).toBe(1);
    expect(res.results[0]?.reason).toContain("invalid base superman.ratchet.json product:a-eng profile");
  });

  test("stageQuality base ratchet read-back skips bounded profiles while validating engine profiles", async () => {
    const { root } = makeStageQualityFixture({
      engines: [
        {
          language: "elixir",
          tool: "eng-a",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
      lockContent: JSON.stringify({
        version: 1,
        pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
        overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
        tools: { "eng-a": "1.0.0" },
      }),
    });
    const srcA = readFileSync(join(root, "lib/a.ex"), "utf8");
    const ratchetWithBounded = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        bounded: {
          ...makeProfile({
            profile: "product",
            engine: "stryker",
            file: "src/nonexistent.ts",
            content: "ghost\n",
            killed: 1,
            survived: 0,
          }),
          profile: "bounded",
          lane: "bounded",
        },
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 1,
          survived: 0,
        }),
      },
    });
    writeText(root, "superman.ratchet.json", ratchetWithBounded);
    git(root, "add", "superman.ratchet.json");
    git(root, "commit", "-qm", "bounded + valid engine profile");
    const commitSha = git(root, "rev-parse", "HEAD");
    const loaded = loadConfig(root);
    const res = await evaluateFullStageQuality({
      root,
      stage: "ci",
      gate: "G6",
      baseSha: commitSha,
      evaluatedSha: commitSha,
      branch: "ticket/sample-01",
      leg: "linux-arm64",
      config: loaded.config,
      mutationAdapters: [makeAdapter({ name: "eng-a", language: "elixir" })],
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
    expect(res.code).toBe(0);
  });

  test("stageQuality base ratchet prefers product:stryker jscpdPct over unscoped product when both exist", async () => {
    const root = makeTsStageRepo({ jscpd: "5.4.3" });
    const srcA = readFileSync(join(root, "src/a.ts"), "utf8");
    const inputsHash = computeRepoQualityInputsHash(root, { jscpd: "5.4.3" });
    const ratchet = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        product: makeProfile({
          profile: "product",
          engine: "stryker",
          file: "src/a.ts",
          content: srcA,
          killed: 1,
          survived: 0,
          jscpdPct: 5,
          qualityInputsHash: inputsHash,
        }),
        "product:stryker": makeProfile({
          profile: "product",
          engine: "stryker",
          file: "src/a.ts",
          content: srcA,
          killed: 1,
          survived: 0,
          jscpdPct: 10,
          qualityInputsHash: inputsHash,
        }),
      },
    });
    writeText(root, "superman.ratchet.json", ratchet);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    const commitSha = git(root, "rev-parse", "HEAD");
    const host = hybridHost([
      [({ args }) => args.includes("jscpd") && args.includes("--version"), { status: 0, stdout: "jscpd 5.4.3\n" }],
      [
        ({ args }) => args.includes("jscpd"),
        ({ args }) => {
          const outIdx = args.indexOf("--output");
          if (outIdx !== -1 && args[outIdx + 1]) {
            const reportDir = args[outIdx + 1] as string;
            const stats = {
              lines: 10,
              tokens: 60,
              sources: 1,
              clones: 0,
              duplicatedLines: 0,
              duplicatedTokens: 0,
              percentage: 0,
              percentageTokens: 0,
              newClones: 0,
              newDuplicatedLines: 0,
            };
            mkdirSync(reportDir, { recursive: true });
            writeFileSync(
              join(reportDir, "jscpd-report.json"),
              JSON.stringify({
                duplicates: [],
                statistics: {
                  detectionDate: "2026-12-16T00:00:00.000Z",
                  total: stats,
                  formats: { typescript: stats },
                },
              }),
            );
          }
          return { status: 0, stdout: "" };
        },
      ],
    ]);
    const loaded = loadConfig(root);
    const res = await evaluateFullStageQuality({
      root,
      stage: "pre-pr",
      gate: "G5",
      baseSha: commitSha,
      evaluatedSha: commitSha,
      branch: "ticket/sample-01",
      leg: "linux-x64",
      config: loaded.config,
      host,
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    });
    expect(res.code).toBe(0);
    expect(res.results[0]).toMatchObject({ gate: "G5", status: "pass" });
  });

  test("stageQuality base ratchet prefers broad:stryker over unscoped broad during broad audit", async () => {
    const root = makeTsStageRepo({ stryker: "10.1.1", typescript: "5.9.3" });
    const srcA = readFileSync(join(root, "src/a.ts"), "utf8");
    const ratchet = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        broad: makeProfile({
          profile: "broad",
          engine: "stryker",
          file: "src/a.ts",
          content: srcA,
          killed: 1,
          survived: 1,
        }),
        "broad:stryker": makeProfile({
          profile: "broad",
          engine: "stryker",
          file: "src/a.ts",
          content: srcA,
          killed: 2,
          survived: 0,
        }),
      },
    });
    writeText(root, "superman.ratchet.json", ratchet);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    const commitSha = git(root, "rev-parse", "HEAD");
    const host = hybridHost([
      [({ args }) => args.includes("stryker") && args.includes("--version"), { status: 0, stdout: "10.1.1\n" }],
      [
        ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        { status: 0, stdout: "Instrumented 1 source file(s) with 2 mutant(s)\n" },
      ],
      [
        ({ args }) => args.includes("stryker"),
        ({ args, cwd: callCwd }) => {
          const cwd = callCwd ?? root;
          const mutateIdx = args.indexOf("--mutate");
          const selectors = mutateIdx >= 0 ? (args[mutateIdx + 1] as string).split(",") : [];
          writeText(
            cwd,
            ".superman-ci/mutation.json",
            JSON.stringify({
              schemaVersion: "1.0",
              thresholds: { high: 80, low: 60, break: null },
              projectRoot: realpathSync(cwd),
              framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
              config: {
                inPlace: true,
                force: true,
                incremental: false,
                dryRunOnly: false,
                testRunner: "vitest",
                mutate: selectors,
                mutator: { excludedMutations: [] },
              },
              testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "kills" }] } },
              files: {
                "src/a.ts": {
                  language: "typescript",
                  source: srcA,
                  mutants: [
                    {
                      id: "m1",
                      mutatorName: "ArithmeticOperator",
                      replacement: "2",
                      location: { start: { line: 1, column: 1 }, end: { line: 1, column: 10 } },
                      status: "Killed",
                      killedBy: ["t1"],
                      testsCompleted: 1,
                    },
                    {
                      id: "m2",
                      mutatorName: "ArithmeticOperator",
                      replacement: "3",
                      location: { start: { line: 1, column: 11 }, end: { line: 1, column: 18 } },
                      status: "Survived",
                      coveredBy: ["t1"],
                      testsCompleted: 1,
                    },
                  ],
                },
              },
            }),
          );
          return { status: 0, stdout: "ok\n" };
        },
      ],
    ]);
    const loaded = loadConfig(root);
    const res = await evaluateFullStageQuality({
      root,
      stage: "pre-pr",
      gate: "G6",
      broadAudit: true,
      baseSha: commitSha,
      evaluatedSha: commitSha,
      branch: "ticket/sample-01",
      leg: "linux-x64",
      config: loaded.config,
      host,
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    });
    expect(res.code).toBe(1);
    expect(res.results[0]?.reason).toContain("broad floor regression: 1/2 below accepted 2/2");
  });

  test("ticket 153: declared unmeasured conjunction passes G5 and G6 as declared n/a with no ratchet record and fails closed when any condition is missing", async () => {
    const makeUnmeasuredRepo = (opts: {
      includeG5Decl?: boolean;
      includeG6Decl?: boolean;
      uncitedG5?: boolean;
      uncitedG6?: boolean;
      engines?: MutationEngineConfigEntry[];
      writeRatchet?: boolean;
      omitMutation?: boolean;
    }) => {
      const root = initRepo("superman-unmeasured-");
      tempDirs.push(root);
      const cfg = JSON.parse(
        configTemplate({
          repo: "acme/pyrepo",
          approver: "alice",
          appId: 123456,
          appSlug: "acme-bot",
          repoKind: "polyglot",
          requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "gates", app: "github-actions" }],
        }),
      ) as { gates: Record<string, unknown> };
      cfg.gates.typecheck = ["pytest"];
      cfg.gates.lint = ["ruff", "check"];
      cfg.gates.test = ["pytest"];
      if (opts.omitMutation) {
        delete cfg.gates.mutation;
      } else {
        cfg.gates.mutation = {
          enabled: false,
          engines: opts.engines ?? [{ language: "python", status: "n/a", reason: "no python mutation engine yet" }],
        };
      }
      writeText(root, "superman.config.json", JSON.stringify(cfg, null, 2));
      writeText(root, "pyproject.toml", '[project]\nname = "demo"\n');
      writeText(root, "src/app.py", "def add(a, b):\n    return a + b\n");
      const declarations: Record<string, unknown>[] = [];
      if (opts.includeG5Decl !== false) {
        declarations.push({
          gate: "G5",
          stage: "ci",
          leg: "linux-x64",
          status: "n/a",
          reason: opts.uncitedG5 ? "declared unmeasured" : "declared unmeasured (gate1.md#1)",
        });
      }
      if (opts.includeG6Decl !== false) {
        declarations.push({
          gate: "G6",
          stage: "ci",
          leg: "linux-x64",
          status: "n/a",
          reason: opts.uncitedG6 ? "declared unmeasured" : "declared unmeasured (gate1.md#1)",
        });
      }
      writeText(
        root,
        ".superman/ci/bootstrap.json",
        JSON.stringify({
          version: 1,
          tools: { jscpd: "5.4.3", stryker: "10.1.1" },
          quality: { duplication: { corpus: "src/**/*.py", minTokens: 50, minLines: 5 } },
          declarations,
        }),
      );
      writeText(
        root,
        ".superman/ci/tool-assets.json",
        JSON.stringify({
          deno: {
            version: "2.9.8",
            "linux-x64": {
              url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
              sha256: SHA_HASH,
              status: "accepted",
              approval: "gate1.md#1",
            },
          },
        }),
      );
      if (opts.writeRatchet) {
        writeText(
          root,
          "superman.ratchet.json",
          JSON.stringify({ jscpdPct: 0, mutationScore: 0, qualityInputsHash: "a".repeat(64) }),
        );
      }
      git(root, "add", "-A");
      git(root, "commit", "-qm", "base");
      const baseSha = git(root, "rev-parse", "HEAD");
      writeText(root, "src/app.py", "def add(a, b):\n    return a + b + 0\n");
      git(root, "add", "-A");
      git(root, "commit", "-qm", "head");
      const headSha = git(root, "rev-parse", "HEAD");
      return { root, baseSha, headSha, config: loadConfig(root).config };
    };

    const complete = makeUnmeasuredRepo({});
    const g5Complete = await evaluateFullStageQuality({
      root: complete.root,
      stage: "ci",
      gate: "G5",
      baseSha: complete.baseSha,
      evaluatedSha: complete.headSha,
      branch: "ticket/sample-01",
      leg: "linux-x64",
      config: complete.config,
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    });
    expect(g5Complete.code, g5Complete.stderr).toBe(0);
    expect(g5Complete.results[0]).toMatchObject({
      gate: "G5",
      status: "n/a",
      reason: "declared unmeasured (gate1.md#1)",
    });

    const g6Complete = await evaluateFullStageQuality({
      root: complete.root,
      stage: "ci",
      gate: "G6",
      baseSha: complete.baseSha,
      evaluatedSha: complete.headSha,
      branch: "ticket/sample-01",
      leg: "linux-x64",
      config: complete.config,
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    });
    expect(g6Complete.code, g6Complete.stderr).toBe(0);
    expect(g6Complete.results[0]).toMatchObject({
      gate: "G6",
      status: "n/a",
      reason: "declared unmeasured (gate1.md#1)",
    });
    expect(g6Complete.quality).toBeUndefined();
    expect(g6Complete.results[0]?.score).toBeUndefined();
    expect(existsSync(join(complete.root, "superman.ratchet.json"))).toBe(false);

    const noG5Decl = makeUnmeasuredRepo({ includeG5Decl: false });
    const g5Missing = await evaluateFullStageQuality({
      root: noG5Decl.root,
      stage: "ci",
      gate: "G5",
      baseSha: noG5Decl.baseSha,
      evaluatedSha: noG5Decl.headSha,
      branch: "ticket/sample-01",
      leg: "linux-x64",
      config: noG5Decl.config,
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    });
    expect(g5Missing.code).toBe(1);
    expect(g5Missing.results[0]).toMatchObject({ gate: "G5", status: "fail", kind: "policy-refusal" });

    const noG6Decl = makeUnmeasuredRepo({ includeG6Decl: false });
    const g6Missing = await evaluateFullStageQuality({
      root: noG6Decl.root,
      stage: "ci",
      gate: "G6",
      baseSha: noG6Decl.baseSha,
      evaluatedSha: noG6Decl.headSha,
      branch: "ticket/sample-01",
      leg: "linux-x64",
      config: noG6Decl.config,
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    });
    expect(g6Missing.code).toBe(1);
    expect(g6Missing.results[0]).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(g6Missing.results[0]?.reason).toContain("undeclared n/a");

    const emptyEngines = makeUnmeasuredRepo({ engines: [] });
    const g6Empty = await evaluateFullStageQuality({
      root: emptyEngines.root,
      stage: "ci",
      gate: "G6",
      baseSha: emptyEngines.baseSha,
      evaluatedSha: emptyEngines.headSha,
      branch: "ticket/sample-01",
      leg: "linux-x64",
      config: emptyEngines.config,
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    });
    expect(g6Empty.code).toBe(1);
    expect(g6Empty.results[0]).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });

    const withRatchet = makeUnmeasuredRepo({ writeRatchet: true });
    const g6Ratchet = await evaluateFullStageQuality({
      root: withRatchet.root,
      stage: "ci",
      gate: "G6",
      baseSha: withRatchet.baseSha,
      evaluatedSha: withRatchet.headSha,
      branch: "ticket/sample-01",
      leg: "linux-x64",
      config: withRatchet.config,
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    });
    expect(g6Ratchet.code).toBe(1);
    expect(g6Ratchet.results[0]).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });

    const absentBlock = makeUnmeasuredRepo({ omitMutation: true });
    const g6Absent = await evaluateFullStageQuality({
      root: absentBlock.root,
      stage: "ci",
      gate: "G6",
      baseSha: absentBlock.baseSha,
      evaluatedSha: absentBlock.headSha,
      branch: "ticket/sample-01",
      leg: "linux-x64",
      config: absentBlock.config,
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    });
    expect(g6Absent.code).toBe(1);
    expect(g6Absent.results[0]?.reason).toContain("detected language(s)");

    const undeclaredLang = makeUnmeasuredRepo({
      engines: [{ language: "ts", status: "n/a", reason: "only ts declared" }],
    });
    const g6UndeclaredLang = await evaluateFullStageQuality({
      root: undeclaredLang.root,
      stage: "ci",
      gate: "G6",
      baseSha: undeclaredLang.baseSha,
      evaluatedSha: undeclaredLang.headSha,
      branch: "ticket/sample-01",
      leg: "linux-x64",
      config: undeclaredLang.config,
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    });
    expect(g6UndeclaredLang.code).toBe(1);
    expect(g6UndeclaredLang.results[0]?.reason).toContain("python");

    const uncitedG5Repo = makeUnmeasuredRepo({ uncitedG5: true });
    const g5Uncited = await evaluateFullStageQuality({
      root: uncitedG5Repo.root,
      stage: "ci",
      gate: "G5",
      baseSha: uncitedG5Repo.baseSha,
      evaluatedSha: uncitedG5Repo.headSha,
      branch: "ticket/sample-01",
      leg: "linux-x64",
      config: uncitedG5Repo.config,
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    });
    expect(g5Uncited.code).toBe(1);
    expect(g5Uncited.results[0]).toMatchObject({ gate: "G5", status: "fail", kind: "policy-refusal" });
    expect(g5Uncited.results[0]?.reason).toContain("decision citation");

    const uncitedG6Repo = makeUnmeasuredRepo({ uncitedG6: true });
    const g6Uncited = await evaluateFullStageQuality({
      root: uncitedG6Repo.root,
      stage: "ci",
      gate: "G6",
      baseSha: uncitedG6Repo.baseSha,
      evaluatedSha: uncitedG6Repo.headSha,
      branch: "ticket/sample-01",
      leg: "linux-x64",
      config: uncitedG6Repo.config,
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    });
    expect(g6Uncited.code).toBe(1);
    expect(g6Uncited.results[0]).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(g6Uncited.results[0]?.reason).toContain("decision citation");
  });

  test("ticket 153: runStageG6Wrapper accounts all-delegated aggregate and unverifiedG6Na once at the wrapper", async () => {
    const countG6DeclarationLookups = async <T>(fn: () => Promise<T>): Promise<{ value: T; lookups: number }> => {
      let lookups = 0;
      const origFind = Array.prototype.find;
      Array.prototype.find = function (
        this: unknown[],
        predicate: (value: unknown, index: number, obj: unknown[]) => unknown,
        thisArg?: unknown,
      ) {
        if (
          this.length > 0 &&
          typeof this[0] === "object" &&
          this[0] !== null &&
          (this[0] as { gate?: unknown }).gate === "G6"
        ) {
          lookups += 1;
        }
        return origFind.call(this, predicate, thisArg);
      };
      try {
        return { value: await fn(), lookups };
      } finally {
        Array.prototype.find = origFind;
      }
    };

    const makeDelegatedRepo = (includeGateDecl: boolean) => {
      const root = initRepo("superman-g6wrap-");
      tempDirs.push(root);
      const cfg = JSON.parse(
        configTemplate({
          repo: "acme/poly",
          approver: "alice",
          appId: 123456,
          appSlug: "acme-bot",
          repoKind: "polyglot",
          requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "gates", app: "github-actions" }],
          mutationEngines: [
            {
              language: "elixir",
              tool: "eng-arm",
              scope: ["lib/**/*.ex"],
              options: [],
              leg: "linux-arm64",
              normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
            },
          ],
        }),
      ) as { gates: Record<string, unknown> };
      cfg.gates.typecheck = ["true"];
      cfg.gates.lint = ["true"];
      cfg.gates.test = ["true"];
      writeText(root, "superman.config.json", JSON.stringify(cfg, null, 2));
      writeText(root, "mix.exs", "defmodule Demo.MixProject do end\n");
      writeText(root, "lib/a.ex", "defmodule A do end\n");
      const declarations: Record<string, unknown>[] = [
        {
          gate: "G6",
          engine: "eng-arm",
          stage: "ci",
          leg: "macos-arm64",
          status: "n/a",
          delegatedTo: "linux-arm64",
          reason: "eng-arm runs on linux-arm64",
        },
      ];
      if (includeGateDecl) {
        declarations.push({
          gate: "G6",
          stage: "ci",
          leg: "macos-arm64",
          status: "n/a",
          reason: "all engines delegated from macos-arm64",
        });
      }
      writeText(root, ".superman/ci/bootstrap.json", JSON.stringify({ version: 1, tools: {}, declarations }));
      writeText(
        root,
        ".superman/ci/tool-assets.json",
        JSON.stringify({
          deno: {
            version: "2.9.8",
            "darwin-arm64": {
              url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-aarch64-apple-darwin.zip",
              sha256: SHA_HASH,
              status: "accepted",
              approval: "gate1.md#1",
            },
          },
        }),
      );
      git(root, "add", "-A");
      git(root, "commit", "-qm", "base");
      const baseSha = git(root, "rev-parse", "HEAD");
      writeText(root, "lib/a.ex", "defmodule A do def f, do: 1 end\n");
      git(root, "add", "-A");
      git(root, "commit", "-qm", "head");
      const headSha = git(root, "rev-parse", "HEAD");
      return { root, baseSha, headSha, config: loadConfig(root).config };
    };

    const undeclared = makeDelegatedRepo(false);
    const { value: undeclRes, lookups: undeclLookups } = await countG6DeclarationLookups(() =>
      evaluateFullStageQuality({
        root: undeclared.root,
        stage: "ci",
        gate: "G6",
        baseSha: undeclared.baseSha,
        evaluatedSha: undeclared.headSha,
        branch: "ticket/sample-01",
        leg: "macos-arm64",
        config: undeclared.config,
        mutationAdapters: [makeAdapter({ name: "eng-arm", language: "elixir", canonicalLeg: "linux-arm64" })],
        host: nodeHost(),
        env: {},
        now: () => new Date("2026-12-16T00:00:00Z"),
      }),
    );
    expect(undeclRes.code).toBe(1);
    expect(undeclRes.results[0]).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(undeclRes.results[0]?.reason).toContain("undeclared n/a");
    expect(undeclLookups).toBe(2);

    const declared = makeDelegatedRepo(true);
    const { value: declRes, lookups: declLookups } = await countG6DeclarationLookups(() =>
      evaluateFullStageQuality({
        root: declared.root,
        stage: "ci",
        gate: "G6",
        baseSha: declared.baseSha,
        evaluatedSha: declared.headSha,
        branch: "ticket/sample-01",
        leg: "macos-arm64",
        config: declared.config,
        mutationAdapters: [makeAdapter({ name: "eng-arm", language: "elixir", canonicalLeg: "linux-arm64" })],
        host: nodeHost(),
        env: {},
        now: () => new Date("2026-12-16T00:00:00Z"),
      }),
    );
    expect(declRes.code, declRes.stderr).toBe(0);
    expect(declRes.results[0]).toMatchObject({
      gate: "G6",
      status: "n/a",
      reason: "all engines delegated from macos-arm64",
    });
    expect(declLookups).toBe(2);

    const makeNoChangedScopeRepo = (includeGateDecl: boolean) => {
      const root = initRepo("superman-g6unver-");
      tempDirs.push(root);
      const cfg = JSON.parse(
        configTemplate({
          repo: "acme/ts-app",
          approver: "alice",
          appId: 123456,
          appSlug: "acme-bot",
          repoKind: "ts",
          requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "gates", app: "github-actions" }],
        }),
      ) as { gates: Record<string, unknown> };
      writeText(root, "superman.config.json", JSON.stringify(cfg, null, 2));
      writeText(root, "package.json", JSON.stringify({ name: "demo", version: "1.0.0" }));
      writeText(root, "stryker.config.json", JSON.stringify({ testRunner: "vitest", incremental: false }));
      writeText(root, "src/app.ts", "export const x = 1;\n");
      writeText(root, "README.md", "# v1\n");
      const declarations = includeGateDecl
        ? [{ gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "no changed product scope" }]
        : [];
      writeText(
        root,
        ".superman/ci/bootstrap.json",
        JSON.stringify({
          version: 1,
          tools: { stryker: "10.1.1" },
          quality: { mutation: { scope: ["src/**/*.ts"], budget: 40, critical: [] } },
          declarations,
        }),
      );
      writeText(
        root,
        ".superman/ci/tool-assets.json",
        JSON.stringify({
          deno: {
            version: "2.9.8",
            "linux-x64": {
              url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
              sha256: SHA_HASH,
              status: "accepted",
              approval: "gate1.md#1",
            },
          },
        }),
      );
      git(root, "add", "-A");
      git(root, "commit", "-qm", "base");
      const baseSha = git(root, "rev-parse", "HEAD");
      writeText(root, "README.md", "# v2\n");
      git(root, "add", "-A");
      git(root, "commit", "-qm", "head");
      const headSha = git(root, "rev-parse", "HEAD");
      return { root, baseSha, headSha, config: loadConfig(root).config };
    };

    const unverifiedUndecl = makeNoChangedScopeRepo(false);
    const unverifiedUndeclRes = await evaluateFullStageQuality({
      root: unverifiedUndecl.root,
      stage: "ci",
      gate: "G6",
      baseSha: unverifiedUndecl.baseSha,
      evaluatedSha: unverifiedUndecl.headSha,
      branch: "ticket/sample-02",
      leg: "linux-x64",
      config: unverifiedUndecl.config,
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    });
    expect(unverifiedUndeclRes.code).toBe(1);
    expect(unverifiedUndeclRes.results[0]).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(unverifiedUndeclRes.results[0]?.reason).toContain("undeclared n/a");

    const unverifiedDecl = makeNoChangedScopeRepo(true);
    const { value: unverifiedDeclRes, lookups: unverifiedLookups } = await countG6DeclarationLookups(() =>
      evaluateFullStageQuality({
        root: unverifiedDecl.root,
        stage: "ci",
        gate: "G6",
        baseSha: unverifiedDecl.baseSha,
        evaluatedSha: unverifiedDecl.headSha,
        branch: "ticket/sample-02",
        leg: "linux-x64",
        config: unverifiedDecl.config,
        host: nodeHost(),
        env: {},
        now: () => new Date("2026-12-16T00:00:00Z"),
      }),
    );
    expect(unverifiedDeclRes.code, unverifiedDeclRes.stderr).toBe(0);
    expect(unverifiedDeclRes.results[0]).toMatchObject({
      gate: "G6",
      status: "n/a",
      reason: "no changed product scope",
    });
    expect(unverifiedLookups).toBe(1);
  });

  test("ticket 180: runStageG6Wrapper enforces GC01 declared n/a for enabled: true with only N/A engine entries", async () => {
    const makeEnabledNaRepo = (includeGateDecl: boolean) => {
      const root = initRepo("superman-g6enabledna-");
      tempDirs.push(root);
      const cfg = JSON.parse(
        configTemplate({
          repo: "acme/deno-app",
          approver: "alice",
          appId: 123456,
          appSlug: "acme-bot",
          repoKind: "ts",
          requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "gates", app: "github-actions" }],
        }),
      ) as { gates: Record<string, unknown> };
      cfg.gates.mutation = {
        enabled: true,
        engines: [{ language: "ts", status: "n/a", reason: "Deno-only repo without an active TS mutation engine" }],
      };
      writeText(root, "superman.config.json", JSON.stringify(cfg, null, 2));
      writeText(root, "src/app.ts", "export const x = 1;\n");
      writeText(
        root,
        ".superman/ci/bootstrap.json",
        JSON.stringify({
          version: 1,
          tools: {},
          declarations: includeGateDecl
            ? [{ gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "no active TS mutation engine" }]
            : [],
        }),
      );
      writeText(
        root,
        ".superman/ci/tool-assets.json",
        JSON.stringify({
          deno: {
            version: "2.9.8",
            "linux-x64": {
              url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
              sha256: SHA_HASH,
              status: "accepted",
              approval: "gate1.md#1",
            },
          },
        }),
      );
      git(root, "add", "-A");
      git(root, "commit", "-qm", "base");
      const baseSha = git(root, "rev-parse", "HEAD");
      writeText(root, "src/app.ts", "export const x = 2;\n");
      git(root, "add", "-A");
      git(root, "commit", "-qm", "head");
      const headSha = git(root, "rev-parse", "HEAD");
      return { root, baseSha, headSha, config: loadConfig(root).config };
    };

    const undecl = makeEnabledNaRepo(false);
    expect(undecl.config).toBeDefined();
    const undeclRes = await evaluateFullStageQuality({
      root: undecl.root,
      stage: "ci",
      gate: "G6",
      baseSha: undecl.baseSha,
      evaluatedSha: undecl.headSha,
      branch: "ticket/sample-03",
      leg: "linux-x64",
      config: undecl.config,
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-31T00:00:00Z"),
    });
    expect(undeclRes.code).toBe(1);
    expect(undeclRes.results[0]).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(undeclRes.results[0]?.reason).toContain("undeclared n/a");

    const decl = makeEnabledNaRepo(true);
    expect(decl.config).toBeDefined();
    const declRes = await evaluateFullStageQuality({
      root: decl.root,
      stage: "ci",
      gate: "G6",
      baseSha: decl.baseSha,
      evaluatedSha: decl.headSha,
      branch: "ticket/sample-03",
      leg: "linux-x64",
      config: decl.config,
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-31T00:00:00Z"),
    });
    expect(declRes.code, declRes.stderr).toBe(0);
    expect(declRes.results[0]).toMatchObject({
      gate: "G6",
      status: "n/a",
      reason: "no active TS mutation engine",
    });
  });
});
