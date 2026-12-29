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
import { nodeHost, responderHost } from "./support/execHost.ts";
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

function makeFastRepo(files: Record<string, string> = {}): string {
  const cwd = makeTempDir("superman-init-fast-");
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
  return cwd;
}

function fastGitHost(root: string) {
  return responderHost(
    [
      [(c) => c.args[0] === "rev-parse" && c.args[1] === "--show-toplevel", { stdout: `${root}\n` }],
      [(c) => c.args[0] === "rev-parse" && c.args[1] === "--git-path", { stdout: ".git/hooks\n" }],
      [
        (c) => c.args[0] === "rev-parse" && c.args[1] === "--path-format=absolute",
        { stdout: `${root}/.git\n${root}/.git\n` },
      ],
      [
        (c) => c.args[0] === "config" && c.args[1] === "--local" && c.args[2] === "--get",
        { stdout: ".superman/hooks\n" },
      ],
      [(c) => c.args[0] === "config" && c.args[2] === "--get", { status: 1 }],
      [(c) => c.args[0] === "config" && c.args[1] === "--local", { status: 0 }],
    ],
    root,
  ).host;
}

async function runInit(cwd: string, args: string[] = []) {
  return run(
    [
      "init",
      ...args,
      "--skills-repo",
      "acme/skills",
      "--ci-profile",
      sharedProfile,
      "--approver",
      "octo-approver",
      "--app-slug",
      "acme-agent",
    ],
    { cwd, host: nodeHost(), env: { ...process.env, SUPERMAN_APP_ID: "123456" } },
  );
}

async function runFastInit(cwd: string, args: string[] = []) {
  return run(
    [
      "init",
      ...args,
      "--skills-repo",
      "acme/skills",
      "--ci-profile",
      sharedProfile,
      "--approver",
      "octo-approver",
      "--app-slug",
      "acme-agent",
    ],
    { cwd, host: fastGitHost(cwd), env: { ...process.env, SUPERMAN_APP_ID: "123456" } },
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
  expect(readFileSync(join(cwd, whyRel), "utf8")).toContain("docs/TERMS.md");
  expect(readFileSync(join(cwd, gen002AdrRel), "utf8")).toContain(`Source: ${whyRel}`);
  expect(readFileSync(join(cwd, gen002AdrRel), "utf8")).toContain("docs/TERMS.md");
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

test("a repository that init has just set up, with the first ADR that GEN-001 asks for, passes every rule that init generated for it", async () => {
  const cwd = makeFixtureRepo({
    "package.json": '{"name":"fixture"}\n',
    "docs/adr/0001-record-decisions.md": "# Record decisions\n",
  });
  expect((await runInit(cwd)).code).toBe(0);
  git(cwd, "add", "-A");
  const files = Object.fromEntries(
    git(cwd, "ls-files")
      .split("\n")
      .filter(Boolean)
      .map((path) => [path, readFileSync(join(cwd, path), "utf8")]),
  );
  const rules = Object.keys(files).filter((path) => path.endsWith(".rules.ts"));
  expect(rules).toEqual([
    ".archgate/adrs/GEN-001-adr-source.rules.ts",
    ".archgate/adrs/GEN-002-tests-through-superman.rules.ts",
  ]);
  const adrs = Object.keys(files).filter((path) => /^\.archgate\/adrs\/[^/]+\.md$/u.test(path));
  const findings = await Promise.all(
    rules.map((path) => runRuleSetOnFiles(loadRuleModuleFromSource(files[path] as string), files, adrs)),
  );
  expect(findings.flat()).toEqual([]);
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
  const cwd = makeFastRepo({ "package.json": '{"name":"adopted"}\n' });
  expect((await runFastInit(cwd)).code).toBe(0);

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

  expect((await runFastInit(cwd)).code).toBe(0);
  expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(adopted);

  const tampered = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  (tampered.gates as Record<string, unknown>).typecheck = ["echo", "skip"];
  writeFileSync(configPath, `${JSON.stringify(tampered, null, 2)}\n`, "utf8");
  expect((await runFastInit(cwd)).code).toBe(1);

  expect((await runFastInit(cwd, ["--force"])).code).toBe(0);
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

test("an existing skills block whose catalog.repo disagrees with --skills-repo is refused", async () => {
  const cwd = makeFastRepo({ "package.json": '{"name":"skills-conflict"}\n' });
  expect((await runFastInit(cwd)).code).toBe(0);
  const configPath = join(cwd, "superman.config.json");
  const original = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const conflicting = { ...original, skills: validAdoptedSkills() };
  (conflicting.skills as Record<string, unknown>).catalog = {
    repo: "other/skills",
    pocockSha: "a".repeat(40),
  };
  writeFileSync(configPath, `${JSON.stringify(conflicting, null, 2)}\n`);
  const before = readFileSync(configPath, "utf8");
  const refused = await runFastInit(cwd);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(
    "existing skills.catalog.repo other/skills does not match skills source acme/skills",
  );
  expect(readFileSync(configPath, "utf8")).toBe(before);
  const forced = await runFastInit(cwd, ["--force"]);
  expect(forced.code).toBe(1);
  expect(forced.stderr).toContain("existing skills.catalog.repo other/skills does not match skills source acme/skills");
});

const INVALID_ADOPTED_CASES: [string, (c: Record<string, unknown>) => void][] = [
  ["blanket markdown ignore", (c) => ((c.affected as Record<string, unknown>).ignore = ["**/*.md"])],
  ["schema-invalid gates.wiki", (c) => ((c.gates as Record<string, unknown>).wiki = { enabled: true, extra: 1 })],
  ["non-object gates.wiki", (c) => ((c.gates as Record<string, unknown>).wiki = true)],
  ["non-object affected", (c) => (c.affected = "bad")],
  [
    "schema-valid nested __proto__ key in affected.targets",
    (c) => {
      (c.affected as Record<string, unknown>).targets = JSON.parse('{"__proto__":{"kind":"ordinary"}}');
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
    "semantically invalid gates.mutation.engines normalLane budgets",
    (c) => {
      (c.gates as Record<string, unknown>).mutation = {
        enabled: true,
        engines: [
          {
            language: "rust",
            tool: "cargo-mutants",
            scope: ["src/**/*.rs"],
            options: [],
            normalLane: { budget: 10, p95TargetSeconds: 600, hardSeconds: 300 },
          },
        ],
      };
    },
  ],
];

test("preserveAdoptedConfigFields rejects schema-invalid wiki, blanket markdown ignore, bad engines, and __proto__ keys", async () => {
  const cwd = makeFastRepo({ "package.json": '{"name":"invalid-adopted"}\n' });
  expect((await runFastInit(cwd)).code).toBe(0);
  const configPath = join(cwd, "superman.config.json");
  const baseText = readFileSync(configPath, "utf8");

  for (const [label, mutate] of INVALID_ADOPTED_CASES) {
    const mutated = JSON.parse(baseText) as Record<string, unknown>;
    mutate(mutated);
    writeFileSync(configPath, `${JSON.stringify(mutated, null, 2)}\n`, "utf8");
    const res = await runFastInit(cwd);
    expect(res.code, label).toBe(1);
    expect(res.stderr, label).toContain("init: superman.config.json differs; rerun with --force");
  }

  expect((await runFastInit(cwd, ["--force"])).code).toBe(0);
  expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(JSON.parse(baseText));
});

test("polyglot init preserves custom gates on rerun and --force and drops __proto__ and non-object configs", async () => {
  const cwd = makeFastRepo({ "Cargo.toml": '[package]\nname = "p"\nversion = "0.1.0"\n' });
  expect((await runFastInit(cwd, ["--repo-kind", "polyglot"])).code).toBe(0);
  const configPath = join(cwd, "superman.config.json");
  const base = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const customGates = {
    ...(base.gates as Record<string, unknown>),
    typecheck: ["cargo", "check"],
    wiki: { enabled: true },
    trivy: ["/usr/bin/trivy", "fs", "--exit-code=1", "."],
  };
  const adopted = {
    ...base,
    affected: { ...(base.affected as Record<string, unknown>), enabled: true },
    gates: customGates,
  };
  writeFileSync(configPath, `${JSON.stringify(adopted, null, 2)}\n`);
  expect((await runFastInit(cwd, ["--repo-kind", "polyglot"])).code).toBe(0);
  expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(adopted);

  const editedPaths = { ...adopted, paths: { ...(base.paths as Record<string, unknown>), whyAdrs: "docs/other" } };
  writeFileSync(configPath, `${JSON.stringify(editedPaths, null, 2)}\n`);
  expect((await runFastInit(cwd, ["--repo-kind", "polyglot"])).code).toBe(1);
  expect((await runFastInit(cwd, ["--repo-kind", "polyglot", "--force"])).code).toBe(0);
  const forced = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  expect(forced.gates).toEqual(customGates);
  expect((forced.paths as Record<string, unknown>).whyAdrs).toBe("docs/adr");

  const pollutedComments = {
    ...base,
    gates: {
      ...(base.gates as Record<string, unknown>),
      comments: { enabled: true, sources: JSON.parse('{"__proto__":{"kind":"builtin"}}') },
    },
  };
  writeFileSync(configPath, `${JSON.stringify(pollutedComments, null, 2)}\n`);
  expect((await runFastInit(cwd, ["--repo-kind", "polyglot"])).code).toBe(1);
  expect((await runFastInit(cwd, ["--repo-kind", "polyglot", "--force"])).code).toBe(0);
  expect((JSON.parse(readFileSync(configPath, "utf8")).gates as Record<string, unknown>).comments).toEqual(
    (base.gates as Record<string, unknown>).comments,
  );

  writeFileSync(configPath, "[]\n");
  expect((await runFastInit(cwd, ["--repo-kind", "polyglot"])).code).toBe(1);
  writeFileSync(configPath, "{bad-json\n");
  expect((await runFastInit(cwd, ["--repo-kind", "polyglot"])).code).toBe(1);
});

test("init preserves valid polyglot engines in TS mode and keeps adopted affected when gates are missing or invalid", async () => {
  const cwd = makeFastRepo({ "package.json": '{"name":"ts-engines"}\n' });
  expect((await runFastInit(cwd)).code).toBe(0);
  const configPath = join(cwd, "superman.config.json");
  const base = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const validEngines = [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }];
  const withEngines = {
    ...base,
    affected: { enabled: true, providers: ["ts"], typecheck: { mode: "verified-projects" } },
    gates: { ...(base.gates as Record<string, unknown>), mutation: { enabled: true, engines: validEngines } },
  };
  writeFileSync(configPath, `${JSON.stringify(withEngines, null, 2)}\n`);
  expect((await runFastInit(cwd)).code).toBe(0);
  const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { gates: { mutation: { engines: unknown } } };
  expect(parsed.gates.mutation.engines).toEqual(validEngines);

  for (const [label, badConfig] of [
    [
      "string gates",
      { ...base, gates: "invalid", affected: { ...(base.affected as Record<string, unknown>), enabled: true } },
    ],
    [
      "null gates",
      { ...base, gates: null, affected: { ...(base.affected as Record<string, unknown>), enabled: true } },
    ],
  ] as [string, Record<string, unknown>][]) {
    writeFileSync(configPath, `${JSON.stringify(badConfig, null, 2)}\n`);
    expect((await runFastInit(cwd)).code, label).toBe(1);
    expect((await runFastInit(cwd, ["--force"])).code, label).toBe(0);
    const restored = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect((restored.affected as Record<string, unknown>).enabled, label).toBe(true);
    expect(typeof restored.gates, label).toBe("object");
  }
});

const VALID_TRIVY_CASES: [string, string[]][] = [
  ["separate exit-code 1", ["trivy", "fs", "--scanners", "vuln,secret", "--exit-code", "1", "."]],
  ["inline exit-code=1 len 3", ["trivy", "fs", "--exit-code=1"]],
  ["absolute trivy path", ["/usr/bin/trivy", "fs", "--exit-code=1", "."]],
];

const INVALID_TRIVY_AND_MUTATION_CASES: [string, Record<string, unknown>][] = [
  ["echo trivy", { trivy: ["echo", "skip"] }],
  ["non-trivy suffix", { trivy: ["mytrivy", "fs", "--exit-code=1"] }],
  ["startsWith trivy decoy", { trivy: ["/trivy/evil", "fs", "--exit-code=1"] }],
  ["wrong subcommand", { trivy: ["trivy", "image", "--exit-code=1"] }],
  ["missing exit-code", { trivy: ["trivy", "fs", "--scanners", "vuln", "."] }],
  ["exit-code 0 separate", { trivy: ["trivy", "fs", "--exit-code", "0", "."] }],
  ["exit-code=0 after exit-code=1", { trivy: ["trivy", "fs", "--exit-code=1", "--exit-code=0", "."] }],
  ["trailing exit-code flag", { trivy: ["trivy", "fs", "--exit-code=1", "--exit-code"] }],
  ["ignorefile separate", { trivy: ["trivy", "fs", "--ignorefile", ".trivyignore", "--exit-code", "1", "."] }],
  ["ignorefile inline", { trivy: ["trivy", "fs", "--ignorefile=.trivyignore", "--exit-code=1", "."] }],
  ["empty string token", { trivy: ["trivy", "fs", "--exit-code=1", ""] }],
  ["non-string token", { trivy: ["trivy", "fs", "--exit-code=1", 42] }],
  ["non-array trivy", { trivy: "trivy fs --exit-code=1" }],
  ["disabled mutation", { mutation: { enabled: false } }],
];

test("TS init accepts valid trivy forms and refuses tampered trivy or disabled mutation gates", async () => {
  const tsRepo = makeFastRepo({ "package.json": '{"name":"ts-core-gates"}\n' });
  expect((await runFastInit(tsRepo)).code).toBe(0);
  const tsConfigPath = join(tsRepo, "superman.config.json");
  const tsBase = JSON.parse(readFileSync(tsConfigPath, "utf8")) as Record<string, unknown>;
  const adoptedAffected = { ...(tsBase.affected as Record<string, unknown>), enabled: true, providers: ["ts"] };

  for (const [label, trivy] of VALID_TRIVY_CASES) {
    const validAdopted = {
      ...tsBase,
      affected: adoptedAffected,
      gates: { ...(tsBase.gates as Record<string, unknown>), trivy, mutation: { enabled: true } },
    };
    writeFileSync(tsConfigPath, `${JSON.stringify(validAdopted, null, 2)}\n`);
    expect((await runFastInit(tsRepo)).code, label).toBe(0);
    expect(JSON.parse(readFileSync(tsConfigPath, "utf8")), label).toEqual(validAdopted);
  }

  for (const [label, patch] of INVALID_TRIVY_AND_MUTATION_CASES) {
    const tampered = {
      ...tsBase,
      affected: adoptedAffected,
      gates: { ...(tsBase.gates as Record<string, unknown>), ...patch },
    };
    writeFileSync(tsConfigPath, `${JSON.stringify(tampered, null, 2)}\n`);
    expect((await runFastInit(tsRepo)).code, label).toBe(1);
    expect((await runFastInit(tsRepo, ["--force"])).code, label).toBe(0);
    const restored = JSON.parse(readFileSync(tsConfigPath, "utf8")) as Record<string, unknown>;
    const restoredGates = restored.gates as Record<string, unknown>;
    expect(restoredGates.trivy, label).toBeUndefined();
    expect(restoredGates.mutation, label).toBeUndefined();
    expect(restored.affected, label).toEqual(adoptedAffected);
  }
});

function invalidPolyglotGateCases(baseGates: Record<string, unknown>): [string, Record<string, unknown>][] {
  const { archgate: _removed, ...withoutArchgate } = baseGates;
  return [
    ["string typecheck", { ...baseGates, typecheck: "bad" }],
    ["empty string typecheck", { ...baseGates, typecheck: "" }],
    ["empty-item array typecheck", { ...baseGates, typecheck: [""] }],
    ["non-strict archgate", { ...baseGates, archgate: { strict: false } }],
    ["missing archgate", withoutArchgate],
    ["invalid wiki", { ...baseGates, wiki: { enabled: true, extra: 1 } }],
    ["invalid trivy", { ...baseGates, trivy: ["echo", "skip"] }],
    ["disabled mutation", { ...baseGates, mutation: { enabled: false } }],
    [
      "bad engine normalLane budget",
      {
        ...baseGates,
        mutation: {
          enabled: true,
          engines: [
            {
              language: "rust",
              tool: "cargo-mutants",
              scope: ["src/**/*.rs"],
              options: [],
              normalLane: { budget: 10, p95TargetSeconds: 600, hardSeconds: 300 },
            },
          ],
        },
      },
    ],
  ];
}

test("polyglot init refuses invalid gates and restores them on --force without wiping valid adopted settings", async () => {
  const polyRepo = makeFastRepo({ "Cargo.toml": '[package]\nname = "p"\nversion = "0.1.0"\n' });
  expect((await runFastInit(polyRepo, ["--repo-kind", "polyglot"])).code).toBe(0);
  const polyConfigPath = join(polyRepo, "superman.config.json");
  const polyBase = JSON.parse(readFileSync(polyConfigPath, "utf8")) as Record<string, unknown>;
  const polyAdopted = {
    ...polyBase,
    affected: { ...(polyBase.affected as Record<string, unknown>), enabled: true },
    skills: validAdoptedSkills(),
  };
  for (const [label, badGates] of invalidPolyglotGateCases(polyBase.gates as Record<string, unknown>)) {
    writeFileSync(polyConfigPath, `${JSON.stringify({ ...polyAdopted, gates: badGates }, null, 2)}\n`);
    expect((await runFastInit(polyRepo, ["--repo-kind", "polyglot"])).code, label).toBe(1);
    expect((await runFastInit(polyRepo, ["--repo-kind", "polyglot", "--force"])).code, label).toBe(0);
    const restored = JSON.parse(readFileSync(polyConfigPath, "utf8")) as Record<string, unknown>;
    expect(restored.affected, label).toEqual(polyAdopted.affected);
    expect(restored.skills, label).toEqual(polyAdopted.skills);
    expect((restored.gates as Record<string, unknown>).typecheck, label).toEqual([]);
    expect((restored.gates as Record<string, unknown>).archgate, label).toEqual({ strict: true });
  }
});

test("polyglot init reads valid mutation engines with n/a entries and ignores entries with unknown keys or semantic errors", async () => {
  const validEngines = [
    { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] },
    { language: "rust", status: "n/a", reason: "no rust crate yet" },
  ];
  const validRepo = makeFastRepo({
    "package.json": '{"name":"poly-engines"}\n',
    "superman.config.json": `${JSON.stringify({ gates: { mutation: { enabled: true, engines: validEngines } } })}\n`,
  });
  expect((await runFastInit(validRepo, ["--repo-kind", "polyglot", "--force"])).code).toBe(0);
  expect(existsSync(join(validRepo, ".superman/ci/mutation-delegations.json"))).toBe(true);
  expect(
    (
      (JSON.parse(readFileSync(join(validRepo, "superman.config.json"), "utf8")).gates as Record<string, unknown>)
        .mutation as Record<string, unknown>
    ).engines,
  ).toEqual(validEngines);

  const rejectedCases: [string, unknown[]][] = [
    [
      "unknown key on second entry",
      [
        { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] },
        { language: "rust", status: "n/a", reason: "no rust", extra: 1 },
      ],
    ],
    [
      "forbidden normalLane on stryker",
      [
        {
          language: "ts",
          tool: "stryker",
          scope: ["src/**/*.ts"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 60, hardSeconds: 120 },
        },
      ],
    ],
    ["non-object entry", [null]],
  ];
  for (const [label, engines] of rejectedCases) {
    const repo = makeFastRepo({
      "package.json": '{"name":"poly-bad-engines"}\n',
      "superman.config.json": `${JSON.stringify({ gates: { mutation: { enabled: true, engines } } })}\n`,
    });
    expect((await runFastInit(repo, ["--repo-kind", "polyglot", "--force"])).code, label).toBe(0);
    expect(existsSync(join(repo, ".superman/ci/mutation-delegations.json")), label).toBe(false);
  }
});
