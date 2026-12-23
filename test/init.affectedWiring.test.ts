import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, test } from "vitest";
import { evaluateChangeModel } from "../src/affected/model.ts";
import { computeAffectedPolicyHash } from "../src/affected/safetyLedger.ts";
import { signSafetyLedgerEnvelope } from "../src/cache/safetyLedgerEnvelope.ts";
import { run } from "../src/cli.ts";
import type { SupermanConfig } from "../src/config.ts";
import { detectInitProviders, inspectOptimizationSafetyDoctor } from "../src/doctorAffected.ts";
import { readSchema, validateSchema } from "../src/schema.ts";
import { lockTemplate } from "../src/templates/lock.ts";
import { DENO_VERSION } from "../src/templates/runtime.ts";
import { inMemoryDiff } from "./support/affectedEnv.ts";
import {
  AUDIT_NOW,
  AUDIT_NOW_MS,
  makeLatestTrustedAudit,
  makeSafetyLedgerPayload,
  signLedgerFixtureWith,
} from "./support/auditFixtures.ts";
import { nodeHost } from "./support/execHost.ts";
import { makeEd25519Keys } from "./support/gateCacheFixtures.ts";
import { git, initRepo } from "./support/git.ts";
import { loadRuleModuleFromSource, runRuleSetOnFiles } from "./support/ruleRunner.ts";

const tempDirs: string[] = [];
const profileDir = mkdtempSync(join(tmpdir(), "superman-init-t24-profile-"));
const sharedProfile = join(profileDir, "profile.json");

{
  const tools = { ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools, deno: DENO_VERSION };
  const base = {
    check: "",
    os: "linux",
    arch: "x64",
    runsOn: ["self-hosted", "Linux", "X64", "acme-org"],
    runnerGroup: "acme-org/default",
    access: "public-pr-read-only",
    nativeInventory: { recordedAt: "2026-12-01", host: "runner-x64", tools },
    tools,
  };
  writeFileSync(
    sharedProfile,
    `${JSON.stringify(
      {
        version: 1,
        repository: "acme/widgets",
        scheduleCron: "17 3 * * *",
        actions: { checkout: "a".repeat(40) },
        profiles: [
          { ...base, id: "macos-arm64", check: "gates (macos-15)", os: "macos", arch: "arm64" },
          { ...base, id: "linux-x64", check: "gates (ubuntu-24.04)" },
          { ...base, id: "linux-arm64", check: "gates (ubuntu-24.04-arm)", arch: "arm64" },
        ],
      },
      null,
      2,
    )}\n`,
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  rmSync(profileDir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFixtureRepo(files: Record<string, string> = {}): string {
  const cwd = initRepo("superman-init-t24-");
  tempDirs.push(cwd);
  writeFileSync(join(cwd, ".gitignore"), "node_modules\n");
  mkdirSync(join(cwd, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(cwd, "node_modules", ".bin", "superman"), "#!/usr/bin/env node\nprocess.exit(0);\n", {
    mode: 0o755,
  });
  writeFileSync(join(cwd, "README.md"), "# fixture\n");
  for (const [rel, content] of Object.entries(files)) {
    const full = join(cwd, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  return cwd;
}

async function runInit(cwd: string, args: string[] = []) {
  return run(
    ["init", ...args, "--ci-profile", sharedProfile, "--approver", "octo-approver", "--app-slug", "acme-agent"],
    { cwd, host: nodeHost(), env: { ...process.env, SUPERMAN_APP_ID: "123456" } },
  );
}

function writeSignedStaleLedger(cwd: string, config: SupermanConfig, keys: ReturnType<typeof makeEd25519Keys>): string {
  const staleAt = new Date(AUDIT_NOW_MS - 72 * 3_600_000).toISOString();
  const payload = makeSafetyLedgerPayload(computeAffectedPolicyHash(config.affected), {
    repo: "acme/widgets",
    providers: { ts: "on" },
    updatedAt: staleAt,
    audit: {
      workflow: ".github/workflows/superman.yml",
      runId: "100",
      attempt: 1,
      runNumber: 10,
      commitSha: "a".repeat(40),
      completedAt: staleAt,
      artifactDigest: `sha256-${"1".repeat(64)}`,
    },
  });
  const signedStale = signLedgerFixtureWith(signSafetyLedgerEnvelope, {
    payload,
    privateKeyPem: keys.privateKeyPem,
    publicKeyPem: keys.publicKeyPem,
    signedAt: staleAt,
  });
  mkdirSync(join(cwd, ".superman-ci"), { recursive: true });
  writeFileSync(join(cwd, ".superman-ci/safety-ledger.json"), signedStale.serialized, "utf8");
  return staleAt;
}

function validAdoptedSkills(): Record<string, unknown> {
  return {
    pocock: ["implement", "tdd"],
    overlay: ["ship"],
    delivery: "plugin",
    catalog: { repo: "acme/skills", pocockSha: "a".repeat(40) },
    onDrift: "warn",
  };
}

test("detectInitProviders detects all supported monorepo and language markers in canonical order without duplicates", () => {
  const empty = makeTempDir("superman-providers-empty-");
  expect(detectInitProviders(empty)).toBe("auto");
  expect(detectInitProviders(join(empty, "does-not-exist"))).toBe("auto");

  const all = makeTempDir("superman-providers-all-");
  mkdirSync(join(all, ".moon"), { recursive: true });
  for (const file of [
    ".moon/workspace.yml",
    ".moon/workspace.yaml",
    "nx.json",
    "turbo.json",
    "turbo.jsonc",
    "tsconfig.json",
    "package.json",
    "Cargo.toml",
    "mix.exs",
    "Demo.slnx",
    "pyproject.toml",
    "setup.cfg",
    "cabal.project",
    "demo.cabal",
  ]) {
    writeFileSync(join(all, file), "", "utf8");
  }
  expect(detectInitProviders(all)).toEqual([
    "moon",
    "nx",
    "turbo",
    "ts",
    "rust",
    "elixir",
    "csharp",
    "python",
    "haskell",
  ]);
});

test("detectInitProviders aligns with provider detect rules, scans nested TS markers, and ignores non-file markers", () => {
  const umbrella = makeTempDir("superman-providers-umbrella-");
  mkdirSync(join(umbrella, "apps", "web", "assets"), { recursive: true });
  writeFileSync(join(umbrella, "mix.exs"), "defmodule App do end\n");
  writeFileSync(join(umbrella, "apps", "web", "assets", "package.json"), "{}\n");
  expect(detectInitProviders(umbrella)).toEqual(["ts", "elixir"]);

  const alt = makeTempDir("superman-providers-alt-");
  mkdirSync(join(alt, ".moon"), { recursive: true });
  mkdirSync(join(alt, "Cargo.toml"), { recursive: true });
  writeFileSync(join(alt, ".moon", "workspace.yaml"), "");
  writeFileSync(join(alt, "turbo.jsonc"), "{}");
  writeFileSync(join(alt, "Demo.sln"), "");
  writeFileSync(join(alt, "App.csproj.bak"), "");
  writeFileSync(join(alt, "pytest.ini"), "");
  writeFileSync(join(alt, "stack.yaml"), "");
  expect(detectInitProviders(alt)).toEqual(["moon", "turbo", "csharp", "python", "haskell"]);

  const csprojOnly = makeTempDir("superman-providers-csproj-");
  writeFileSync(join(csprojOnly, "App.csproj"), "<Project />\n");
  expect(detectInitProviders(csprojOnly)).toBe("auto");

  const deep = makeTempDir("superman-providers-deep-");
  mkdirSync(join(deep, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(deep, "node_modules", "pkg", "package.json"), "{}\n");
  mkdirSync(join(deep, "a", "b", "c", "d", "e", "f"), { recursive: true });
  writeFileSync(join(deep, "a", "b", "c", "d", "e", "f", "package.json"), "{}\n");
  writeFileSync(join(deep, "Demo.sln.bak"), "");
  mkdirSync(join(deep, "dir.cabal"), { recursive: true });
  expect(detectInitProviders(deep)).toBe("auto");

  const nestedOnly = makeTempDir("superman-providers-nested-only-");
  mkdirSync(join(nestedOnly, "apps", "web"), { recursive: true });
  writeFileSync(join(nestedOnly, "apps", "web", "tsconfig.json"), "{}\n");
  expect(detectInitProviders(nestedOnly)).toEqual(["ts"]);

  const rustNested = makeTempDir("superman-providers-rust-nested-");
  writeFileSync(join(rustNested, "Cargo.toml"), "[package]\n");
  mkdirSync(join(rustNested, "web"), { recursive: true });
  writeFileSync(join(rustNested, "web", "package.json"), "{}\n");
  expect(detectInitProviders(rustNested)).toEqual(["ts", "rust"]);
});

async function runGen001Check(cwd: string, whyRel: string, gen002AdrRel: string): Promise<unknown[]> {
  const code = readFileSync(join(cwd, ".archgate/adrs/GEN-001-adr-source.rules.ts"), "utf8");
  const ruleSet = loadRuleModuleFromSource(code);
  const files = {
    [whyRel]: readFileSync(join(cwd, whyRel), "utf8"),
    [gen002AdrRel]: readFileSync(join(cwd, gen002AdrRel), "utf8"),
  };
  return runRuleSetOnFiles(ruleSet, files, [gen002AdrRel]);
}

test("adoption fixture with non-default ADR dir and signed-but-stale safety ledger renders traceable policy and keeps optimization off", async () => {
  const cwd = makeFixtureRepo({ "package.json": '{"name":"fixture"}\n' });
  expect((await runInit(cwd, ["--why-adrs", "docs/decisions", "--glossary", "docs/TERMS.md"])).code).toBe(0);

  const whyRel = "docs/decisions/0002-tests-through-superman.md";
  const gen002AdrRel = ".archgate/adrs/GEN-002-tests-through-superman.md";
  expect(existsSync(join(cwd, whyRel))).toBe(true);
  expect(readFileSync(join(cwd, gen002AdrRel), "utf8")).toContain(`Source: ${whyRel}`);
  expect(await runGen001Check(cwd, whyRel, gen002AdrRel)).toEqual([]);

  const config = JSON.parse(readFileSync(join(cwd, "superman.config.json"), "utf8")) as SupermanConfig;
  expect(config.affected?.enabled).toBe(false);

  const keys = makeEd25519Keys();
  const signedConfig: SupermanConfig = {
    ...config,
    affected: {
      ...config.affected,
      enabled: true,
      providers: ["ts"],
      typecheck: { mode: "verified-projects" },
      cache: {
        local: false,
        actions: false,
        resetAt: null,
        remote: { url: "https://r2.example.test/bucket", bucketPrefix: "superman", publicKey: keys.publicKeyPem },
      },
    },
  };
  writeSignedStaleLedger(cwd, signedConfig, keys);
  const safety = inspectOptimizationSafetyDoctor({
    cwd,
    config: signedConfig,
    env: {},
    now: AUDIT_NOW,
    activeProviders: ["ts"],
    latestTrustedAudit: makeLatestTrustedAudit(),
  });
  expect(safety.state).toBe("untrustworthy");
  expect(safety.detail).toContain("expired");
  expect(safety.warning).toContain("falling back to uncached full execution");

  const plan = await evaluateChangeModel({
    root: cwd,
    config: signedConfig,
    stage: "ci",
    affectedRequested: true,
    diff: inMemoryDiff([{ path: "src/index.ts", status: "M" }], ["package.json", "src/index.ts"]),
    safetyLedger: safety.ledger,
  });
  expect(plan.mode).toBe("full");
  expect(plan.execution.uncachedFullRequired).toBe(true);
});

test("init on a TS + Rust + Elixir polyglot fixture writes providers [ts, rust, elixir] and reruns with zero diff", async () => {
  const cwd = makeFixtureRepo({
    "package.json": '{"name":"polyglot"}\n',
    "Cargo.toml": '[package]\nname = "polyglot"\nversion = "0.1.0"\n',
    "mix.exs": "defmodule Polyglot.MixProject do\nend\n",
  });
  expect((await runInit(cwd, ["--repo-kind", "polyglot"])).code).toBe(0);
  const config = JSON.parse(readFileSync(join(cwd, "superman.config.json"), "utf8")) as {
    affected: { providers: string[]; enabled: boolean };
  };
  expect(config.affected.providers).toEqual(["ts", "rust", "elixir"]);
  expect(config.affected.enabled).toBe(false);

  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "after first init");
  expect((await runInit(cwd, ["--repo-kind", "polyglot"])).code).toBe(0);
  expect(git(cwd, "status", "--porcelain")).toBe("");
});

test("reruns and --force preserve schema-valid adopted settings and Lefthook/.npmrc while refusing tampered core gates or GEN-002", async () => {
  const cwd = makeFixtureRepo({ "package.json": '{"name":"adopted"}\n' });
  expect((await runInit(cwd)).code).toBe(0);

  const lefthookBefore = readFileSync(join(cwd, "lefthook.yml"), "utf8");
  const hookBefore = readFileSync(join(cwd, ".superman/hooks/pre-commit"), "utf8");
  const npmrcBefore = readFileSync(join(cwd, ".npmrc"), "utf8");

  const configPath = join(cwd, "superman.config.json");
  const adopted = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  adopted.affected = { ...(adopted.affected as Record<string, unknown>), enabled: true, providers: ["ts"] };
  adopted.skills = validAdoptedSkills();
  adopted.branches = { spec: "spec/{slug}", ticket: "ticket/{slug}-{nn}" };
  adopted.tracker = { kind: "local", root: ".scratch" };
  (adopted.gates as Record<string, unknown>).wiki = { enabled: true };
  (adopted.gates as Record<string, unknown>).mutation = { enabled: true, tool: "stryker" };
  expect(validateSchema(adopted, readSchema("config"))).toEqual([]);
  writeFileSync(configPath, `${JSON.stringify(adopted, null, 2)}\n`, "utf8");

  expect((await runInit(cwd)).code).toBe(0);
  expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(adopted);

  const tampered = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  (tampered.gates as Record<string, unknown>).typecheck = ["echo", "skip"];
  writeFileSync(configPath, `${JSON.stringify(tampered, null, 2)}\n`, "utf8");
  expect((await runInit(cwd)).code).toBe(1);

  expect((await runInit(cwd, ["--force"])).code).toBe(0);
  const restored = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  expect((restored.gates as Record<string, unknown>).typecheck).toEqual(["pnpm", "exec", "tsrs", "--noEmit"]);
  expect((restored.gates as Record<string, unknown>).wiki).toEqual({ enabled: true });
  expect((restored.gates as Record<string, unknown>).mutation).toEqual({ enabled: true, tool: "stryker" });
  expect(restored.affected).toEqual(adopted.affected);
  expect(restored.skills).toEqual(adopted.skills);
  expect(readFileSync(join(cwd, "lefthook.yml"), "utf8")).toBe(lefthookBefore);
  expect(readFileSync(join(cwd, ".superman/hooks/pre-commit"), "utf8")).toBe(hookBefore);
  expect(readFileSync(join(cwd, ".npmrc"), "utf8")).toBe(npmrcBefore);
});

const INVALID_ADOPTED_CASES: [string, (c: Record<string, unknown>) => void][] = [
  ["blanket markdown ignore", (c) => ((c.affected as Record<string, unknown>).ignore = ["**/*.md"])],
  ["schema-invalid gates.wiki", (c) => ((c.gates as Record<string, unknown>).wiki = { enabled: true, extra: 1 })],
  ["non-object gates.wiki", (c) => ((c.gates as Record<string, unknown>).wiki = true)],
  ["non-object affected", (c) => (c.affected = "bad")],
  [
    "nested __proto__ key",
    (c) => {
      (c.affected as Record<string, unknown>).targets = JSON.parse('{"__proto__":{"kind":"unit"}}');
    },
  ],
  [
    "array-nested __proto__ key",
    (c) => {
      (c.affected as Record<string, unknown>).globs = JSON.parse(
        '[{"match":"src/**","target":"a","test":["t"],"__proto__":{"x":1}}]',
      );
    },
  ],
  [
    "semantically invalid gates.mutation.engines budgets",
    (c) => {
      (c.gates as Record<string, unknown>).mutation = {
        enabled: true,
        engines: [
          {
            language: "ts",
            tool: "stryker",
            scope: ["src/**/*.ts"],
            options: [],
            budget: { p95TargetSeconds: 600, hardSeconds: 300 },
          },
        ],
      };
    },
  ],
];

test("preserveAdoptedConfigFields rejects schema-invalid wiki, blanket markdown ignore, bad engines, and __proto__ keys", async () => {
  const cwd = makeFixtureRepo({ "package.json": '{"name":"invalid-adopted"}\n' });
  expect((await runInit(cwd)).code).toBe(0);
  const configPath = join(cwd, "superman.config.json");
  const baseText = readFileSync(configPath, "utf8");

  for (const [label, mutate] of INVALID_ADOPTED_CASES) {
    const mutated = JSON.parse(baseText) as Record<string, unknown>;
    mutate(mutated);
    writeFileSync(configPath, `${JSON.stringify(mutated, null, 2)}\n`, "utf8");
    const res = await runInit(cwd);
    expect(res.code, label).toBe(1);
    expect(res.stderr, label).toContain("init: superman.config.json differs; rerun with --force");
  }

  expect((await runInit(cwd, ["--force"])).code).toBe(0);
  expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(JSON.parse(baseText));
});

test("polyglot init preserves valid adopted gates and --force drops __proto__ in gates.wiki and non-object configs", async () => {
  const cwd = makeFixtureRepo({ "Cargo.toml": '[package]\nname = "p"\nversion = "0.1.0"\n' });
  expect((await runInit(cwd, ["--repo-kind", "polyglot"])).code).toBe(0);
  const configPath = join(cwd, "superman.config.json");
  const base = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const adopted = {
    ...base,
    affected: { ...(base.affected as Record<string, unknown>), enabled: true },
    gates: { ...(base.gates as Record<string, unknown>), wiki: { enabled: true } },
  };
  writeFileSync(configPath, `${JSON.stringify(adopted, null, 2)}\n`);
  expect((await runInit(cwd, ["--repo-kind", "polyglot"])).code).toBe(0);
  expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(adopted);

  const pollutedGate = `${JSON.stringify(base).slice(0, -1)},"gates":${JSON.stringify(base.gates).slice(0, -1)},"wiki":{"enabled":true,"__proto__":{"x":1}}}}`;
  writeFileSync(configPath, pollutedGate);
  expect((await runInit(cwd, ["--repo-kind", "polyglot"])).code).toBe(1);
  expect((await runInit(cwd, ["--repo-kind", "polyglot", "--force"])).code).toBe(0);
  expect((JSON.parse(readFileSync(configPath, "utf8")).gates as Record<string, unknown>).wiki).toBeUndefined();

  const tsRepo = makeFixtureRepo({ "package.json": '{"name":"ts-polluted"}\n' });
  expect((await runInit(tsRepo)).code).toBe(0);
  const tsBase = JSON.parse(readFileSync(join(tsRepo, "superman.config.json"), "utf8")) as Record<string, unknown>;
  const tsPolluted = `${JSON.stringify(tsBase).slice(0, -1)},"gates":${JSON.stringify(tsBase.gates).slice(0, -1)},"wiki":{"enabled":true,"__proto__":{"x":1}}}}`;
  writeFileSync(join(tsRepo, "superman.config.json"), tsPolluted);
  expect((await runInit(tsRepo)).code).toBe(1);
  expect((await runInit(tsRepo, ["--force"])).code).toBe(0);
  expect(
    (JSON.parse(readFileSync(join(tsRepo, "superman.config.json"), "utf8")).gates as Record<string, unknown>).wiki,
  ).toBeUndefined();

  writeFileSync(configPath, "[]\n");
  expect((await runInit(cwd, ["--repo-kind", "polyglot"])).code).toBe(1);
  writeFileSync(configPath, "{bad-json\n");
  expect((await runInit(cwd, ["--repo-kind", "polyglot"])).code).toBe(1);
});

test("init preserves valid polyglot engines in TS mode, handles missing gates/ignore, and drops bad gates on --force", async () => {
  const cwd = makeFixtureRepo({ "package.json": '{"name":"ts-engines"}\n' });
  expect((await runInit(cwd)).code).toBe(0);
  const configPath = join(cwd, "superman.config.json");
  const base = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const validEngines = [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }];
  const withEngines = {
    ...base,
    affected: { enabled: true, providers: ["ts"], typecheck: { mode: "verified-projects" } },
    gates: { ...(base.gates as Record<string, unknown>), mutation: { enabled: true, engines: validEngines } },
  };
  writeFileSync(configPath, `${JSON.stringify(withEngines, null, 2)}\n`);
  expect((await runInit(cwd)).code).toBe(0);
  expect(
    (
      (JSON.parse(readFileSync(configPath, "utf8")).gates as Record<string, unknown>).mutation as Record<
        string,
        unknown
      >
    ).engines,
  ).toEqual(validEngines);

  const withoutGates = {
    ...base,
    gates: "invalid",
    affected: { ...(base.affected as Record<string, unknown>), enabled: true },
  };
  writeFileSync(configPath, `${JSON.stringify(withoutGates, null, 2)}\n`);
  expect((await runInit(cwd)).code).toBe(1);
  expect((await runInit(cwd, ["--force"])).code).toBe(0);
  const restored = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  expect((restored.affected as Record<string, unknown>).enabled).toBe(true);
  expect(typeof restored.gates).toBe("object");
});

test("TS init refuses tampered trivy and disabled mutation gates and restores them on --force", async () => {
  const tsRepo = makeFixtureRepo({ "package.json": '{"name":"ts-core-gates"}\n' });
  expect((await runInit(tsRepo)).code).toBe(0);
  const tsConfigPath = join(tsRepo, "superman.config.json");
  const tsBase = JSON.parse(readFileSync(tsConfigPath, "utf8")) as Record<string, unknown>;
  const validTrivy = ["trivy", "fs", "--scanners", "vuln,secret", "--exit-code", "1", "."];
  const validAdopted = {
    ...tsBase,
    affected: { ...(tsBase.affected as Record<string, unknown>), enabled: true, providers: ["ts"] },
    gates: { ...(tsBase.gates as Record<string, unknown>), trivy: validTrivy, mutation: { enabled: true } },
  };
  writeFileSync(tsConfigPath, `${JSON.stringify(validAdopted, null, 2)}\n`);
  expect((await runInit(tsRepo)).code).toBe(0);
  expect(JSON.parse(readFileSync(tsConfigPath, "utf8"))).toEqual(validAdopted);

  for (const [label, patch] of [
    ["echo trivy", { trivy: ["echo", "skip"] }],
    ["exit-code 0 trivy", { trivy: ["trivy", "fs", "--exit-code", "0", "."] }],
    ["ignorefile trivy", { trivy: ["trivy", "fs", "--ignorefile", ".trivyignore", "--exit-code", "1", "."] }],
    ["disabled mutation", { mutation: { enabled: false } }],
  ] as [string, Record<string, unknown>][]) {
    const tampered = { ...validAdopted, gates: { ...(tsBase.gates as Record<string, unknown>), ...patch } };
    writeFileSync(tsConfigPath, `${JSON.stringify(tampered, null, 2)}\n`);
    expect((await runInit(tsRepo)).code, label).toBe(1);
    expect((await runInit(tsRepo, ["--force"])).code, label).toBe(0);
    const restored = JSON.parse(readFileSync(tsConfigPath, "utf8")) as Record<string, unknown>;
    const restoredGates = restored.gates as Record<string, unknown>;
    expect(restoredGates.trivy, label).toBeUndefined();
    expect(restoredGates.mutation, label).toBeUndefined();
    expect(restored.affected, label).toEqual(validAdopted.affected);
  }
});

test("polyglot init refuses invalid gates and restores them on --force without wiping valid adopted settings", async () => {
  const polyRepo = makeFixtureRepo({ "Cargo.toml": '[package]\nname = "p"\nversion = "0.1.0"\n' });
  expect((await runInit(polyRepo, ["--repo-kind", "polyglot"])).code).toBe(0);
  const polyConfigPath = join(polyRepo, "superman.config.json");
  const polyBase = JSON.parse(readFileSync(polyConfigPath, "utf8")) as Record<string, unknown>;
  const polyAdopted = {
    ...polyBase,
    affected: { ...(polyBase.affected as Record<string, unknown>), enabled: true },
    skills: validAdoptedSkills(),
  };
  for (const [label, badGates] of [
    ["string typecheck", { ...(polyBase.gates as Record<string, unknown>), typecheck: "bad" }],
    ["non-strict archgate", { ...(polyBase.gates as Record<string, unknown>), archgate: { strict: false } }],
    ["invalid wiki", { ...(polyBase.gates as Record<string, unknown>), wiki: { enabled: true, extra: 1 } }],
    ["disabled mutation", { ...(polyBase.gates as Record<string, unknown>), mutation: { enabled: false } }],
    [
      "bad engine budget",
      {
        ...(polyBase.gates as Record<string, unknown>),
        mutation: {
          enabled: true,
          engines: [
            {
              language: "rust",
              tool: "cargo-mutants",
              scope: ["src/**/*.rs"],
              options: [],
              budget: { p95TargetSeconds: 600, hardSeconds: 300 },
            },
          ],
        },
      },
    ],
  ] as [string, Record<string, unknown>][]) {
    writeFileSync(polyConfigPath, `${JSON.stringify({ ...polyAdopted, gates: badGates }, null, 2)}\n`);
    expect((await runInit(polyRepo, ["--repo-kind", "polyglot"])).code, label).toBe(1);
    expect((await runInit(polyRepo, ["--repo-kind", "polyglot", "--force"])).code, label).toBe(0);
    const restored = JSON.parse(readFileSync(polyConfigPath, "utf8")) as Record<string, unknown>;
    expect(restored.affected, label).toEqual(polyAdopted.affected);
    expect(restored.skills, label).toEqual(polyAdopted.skills);
    expect((restored.gates as Record<string, unknown>).typecheck, label).toEqual([]);
    expect((restored.gates as Record<string, unknown>).archgate, label).toEqual({ strict: true });
  }
});
