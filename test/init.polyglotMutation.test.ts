import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import * as ciTemplates from "../src/templates/ci.ts";
import { CI_WORKFLOW, type CiProfile, ciProfileErrors, ciTemplate, requiredChecks } from "../src/templates/ci.ts";
import { lockTemplate } from "../src/templates/lock.ts";
import { DENO_VERSION } from "../src/templates/runtime.ts";
import { nodeHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

const directories: string[] = [];
const DELEGATIONS_PATH = ".superman/ci/mutation-delegations.json";

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makePolyglotRepo(): string {
  const dir = initRepo("superman-polyglot-init-");
  directories.push(dir);
  writeFileSync(join(dir, ".gitignore"), "node_modules\n");
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(dir, "node_modules", ".bin", "superman"), "#!/usr/bin/env node\nprocess.exit(0);\n", {
    mode: 0o755,
  });
  writeFileSync(join(dir, "README.md"), "# polyglot\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

function makeCiProfile(mutationEngines?: unknown): Record<string, unknown> {
  const tools = { ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools, deno: DENO_VERSION };
  const base = {
    check: "",
    os: "linux",
    arch: "x64",
    runsOn: ["self-hosted", "Linux", "X64", "r3dlex-org"],
    runnerGroup: "r3dlex-org/default",
    access: "public-pr-read-only",
    nativeInventory: { recordedAt: "2026-12-01", host: "runner-x64", tools },
    tools,
  };
  return {
    version: 1,
    repository: "acme/polyglot",
    scheduleCron: "17 3 * * *",
    actions: { checkout: "a".repeat(40) },
    profiles: [
      {
        ...base,
        id: "macos-arm64",
        check: "gates (macos-15)",
        os: "macos",
        arch: "arm64",
        runsOn: ["self-hosted", "macOS", "ARM64", "r3dlex-org"],
      },
      { ...base, id: "linux-x64", check: "gates (ubuntu-24.04)" },
      {
        ...base,
        id: "linux-arm64",
        check: "gates (ubuntu-24.04-arm)",
        arch: "arm64",
        runsOn: ["self-hosted", "Linux", "ARM64", "r3dlex-org"],
      },
    ],
    ...(mutationEngines !== undefined ? { mutationEngines } : {}),
  };
}

function writeProfileFile(profile: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "superman-poly-profile-"));
  directories.push(dir);
  const file = join(dir, "profile.json");
  writeFileSync(file, `${JSON.stringify(profile, null, 2)}\n`);
  return file;
}

async function runPolyglotInit(cwd: string, profilePath: string, extra: string[] = []) {
  const previous = process.env.SUPERMAN_APP_ID;
  process.env.SUPERMAN_APP_ID = "123456";
  try {
    return await run(
      [
        "init",
        "--repo-kind",
        "polyglot",
        "--ci-profile",
        profilePath,
        "--approver",
        "octo-approver",
        "--app-slug",
        "acme-agent",
        ...extra,
      ],
      { cwd, host: nodeHost() },
    );
  } finally {
    if (previous === undefined) delete process.env.SUPERMAN_APP_ID;
    else process.env.SUPERMAN_APP_ID = previous;
  }
}

function makePolyglotProfilePath(): string {
  return writeProfileFile(
    makeCiProfile([
      { language: "ts", status: "n/a", reason: "assets have no TS tests yet" },
      {
        language: "elixir",
        tool: "muex",
        scope: ["apps/*/lib/**/*.ex"],
        options: [],
        leg: "linux-arm64",
        normalLane: { budget: 30, p95TargetSeconds: 20, hardSeconds: 60 },
      },
      {
        language: "rust",
        tool: "cargo-mutants",
        scope: ["crates/*/src/**/*.rs"],
        options: [],
        leg: "linux-arm64",
        normalLane: { budget: 25, p95TargetSeconds: 30, hardSeconds: 90 },
      },
    ]),
  );
}

test("polyglot init renders sorted per-engine slow workflow jobs for non-Stryker engines", async () => {
  const cwd = makePolyglotRepo();
  const profilePath = makePolyglotProfilePath();
  expect(await runPolyglotInit(cwd, profilePath)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  const workflow = readFileSync(join(cwd, CI_WORKFLOW), "utf8");
  expect(workflow).toContain("  g6-slow-cargo-mutants:\n    name: g6-slow (cargo-mutants)\n");
  expect(workflow).toContain("  g6-slow-muex:\n    name: g6-slow (muex)\n");
  expect(workflow.indexOf("  g6-slow-cargo-mutants:")).toBeLessThan(workflow.indexOf("  g6-slow-muex:"));
  expect(workflow).toContain("    timeout-minutes: 60\n");
  expect(workflow).toContain("      SUPERMAN_LEG: linux-arm64\n");
  expect(workflow).toContain(
    "superman gate ci --gate G6 --mutation-lane slow --mutation-engine muex --receipt .superman-ci/g6-slow-muex.json",
  );
});

test("polyglot init registers per-engine slow jobs in forge.requiredChecks", async () => {
  const cwd = makePolyglotRepo();
  const profilePath = makePolyglotProfilePath();
  expect(await runPolyglotInit(cwd, profilePath)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  const parsedConfig = JSON.parse(readFileSync(join(cwd, "superman.config.json"), "utf8")) as {
    forge?: { requiredChecks?: { workflow: string; job: string; app: string }[] };
    gates?: { mutation?: { enabled?: boolean } };
  };
  expect(parsedConfig.gates?.mutation?.enabled).toBe(true);
  expect(parsedConfig.forge?.requiredChecks).toContainEqual({
    workflow: CI_WORKFLOW,
    job: "g6-slow (cargo-mutants)",
    app: "github-actions",
  });
  expect(parsedConfig.forge?.requiredChecks).toContainEqual({
    workflow: CI_WORKFLOW,
    job: "g6-slow (muex)",
    app: "github-actions",
  });
});

test("polyglot init writes per-engine and gate-level delegation declarations", async () => {
  const cwd = makePolyglotRepo();
  const profilePath = makePolyglotProfilePath();
  expect(await runPolyglotInit(cwd, profilePath)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect((ciTemplates as Record<string, unknown>).MUTATION_DELEGATIONS_PATH).toBe(DELEGATIONS_PATH);
  expect(existsSync(join(cwd, DELEGATIONS_PATH))).toBe(true);
  const parsedDelegations = JSON.parse(readFileSync(join(cwd, DELEGATIONS_PATH), "utf8")) as {
    version: number;
    declarations: { gate: string; engine?: string; stage: string; leg: string; status: string; delegatedTo?: string }[];
  };
  expect(parsedDelegations.version).toBe(1);
  expect(parsedDelegations.declarations).toContainEqual(
    expect.objectContaining({
      gate: "G6",
      engine: "muex",
      stage: "ci",
      leg: "linux-x64",
      status: "n/a",
      delegatedTo: "linux-arm64",
    }),
  );
  expect(parsedDelegations.declarations).toContainEqual(
    expect.objectContaining({
      gate: "G6",
      stage: "ci",
      leg: "macos-arm64",
      status: "n/a",
    }),
  );
});

test("polyglot init reruns with zero diff across workflow, delegations, and config", async () => {
  const cwd = makePolyglotRepo();
  const profilePath = makePolyglotProfilePath();
  expect(await runPolyglotInit(cwd, profilePath)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  const workflowFirst = readFileSync(join(cwd, CI_WORKFLOW), "utf8");
  expect(existsSync(join(cwd, DELEGATIONS_PATH))).toBe(true);
  const delegationsFirst = readFileSync(join(cwd, DELEGATIONS_PATH), "utf8");
  const configFirst = readFileSync(join(cwd, "superman.config.json"), "utf8");
  expect(await runPolyglotInit(cwd, profilePath)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(readFileSync(join(cwd, CI_WORKFLOW), "utf8")).toBe(workflowFirst);
  expect(readFileSync(join(cwd, DELEGATIONS_PATH), "utf8")).toBe(delegationsFirst);
  expect(readFileSync(join(cwd, "superman.config.json"), "utf8")).toBe(configFirst);
});

function setupExistingConfigPolyglotRepo(engines: unknown[]): { cwd: string; baseProfile: string } {
  const cwd = makePolyglotRepo();
  const baseProfile = writeProfileFile(makeCiProfile());
  const cfgPath = join(cwd, "superman.config.json");
  writeFileSync(cfgPath, JSON.stringify({ gates: { mutation: { enabled: true, engines } } }));
  return { cwd, baseProfile };
}

test("polyglot init omits slow job and required check for Stryker", async () => {
  const { cwd, baseProfile } = setupExistingConfigPolyglotRepo([
    { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] },
    {
      language: "elixir",
      tool: "muex",
      scope: ["lib/**/*.ex"],
      options: [],
      normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
    },
  ]);
  expect(await runPolyglotInit(cwd, baseProfile, ["--force"])).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(readFileSync(join(cwd, CI_WORKFLOW), "utf8")).not.toContain("g6-slow (stryker)");
  const updatedCfg = JSON.parse(readFileSync(join(cwd, "superman.config.json"), "utf8")) as {
    forge: { requiredChecks: { job: string }[] };
  };
  expect(updatedCfg.forge.requiredChecks.map((c) => c.job)).not.toContain("g6-slow (stryker)");
});

test("polyglot init picks up mutation engines from existing config when profile omits them", async () => {
  const { cwd, baseProfile } = setupExistingConfigPolyglotRepo([
    { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] },
    {
      language: "elixir",
      tool: "muex",
      scope: ["lib/**/*.ex"],
      options: [],
      normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
    },
  ]);
  expect(await runPolyglotInit(cwd, baseProfile, ["--force"])).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(readFileSync(join(cwd, CI_WORKFLOW), "utf8")).toContain("name: g6-slow (muex)");
  const updatedCfg = JSON.parse(readFileSync(join(cwd, "superman.config.json"), "utf8")) as {
    forge: { requiredChecks: { job: string }[] };
  };
  expect(updatedCfg.forge.requiredChecks.map((c) => c.job)).toContain("g6-slow (muex)");
  expect(await runPolyglotInit(cwd, baseProfile)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
});

test.each([
  { label: "non-array mutationEngines", engines: "bad", expected: "mutationEngines must be an array" },
  { label: "non-object engine entry", engines: [null], expected: "language is required" },
  { label: "missing language field", engines: [{ tool: "muex" }], expected: "language is required" },
  {
    label: "empty reason on n/a entry",
    engines: [{ language: "elixir", status: "n/a", reason: "" }],
    expected: "non-empty reason",
  },
  {
    label: "missing tool field",
    engines: [{ language: "elixir", scope: ["lib/**/*.ex"], options: [] }],
    expected: "tool, scope and options are required",
  },
  {
    label: "non-array scope field",
    engines: [{ language: "elixir", tool: "muex", scope: "bad", options: [] }],
    expected: "tool, scope and options are required",
  },
  {
    label: "non-array options field",
    engines: [{ language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: "bad" }],
    expected: "tool, scope and options are required",
  },
  {
    label: "non-string scope entry",
    engines: [{ language: "elixir", tool: "muex", scope: ["lib/**/*.ex", 123], options: [] }],
    expected: "scope and options must contain strings",
  },
  {
    label: "non-string option entry",
    engines: [{ language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [123] }],
    expected: "scope and options must contain strings",
  },
  {
    label: "unknown platform leg",
    engines: [{ language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [], leg: "windows-x64" }],
    expected: "invalid leg windows-x64",
  },
  {
    label: "all-legs target on non-Stryker",
    engines: [{ language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [], leg: "all" }],
    expected: "must target a single platform leg",
  },
  {
    label: "normalLane on Stryker",
    engines: [
      {
        language: "ts",
        tool: "stryker",
        scope: ["src/**/*.ts"],
        options: [],
        normalLane: { budget: 40, p95TargetSeconds: 15, hardSeconds: 30 },
      },
    ],
    expected: "normalLane is forbidden on stryker",
  },
])("CI profile validation rejects $label", ({ engines, expected }) => {
  const lockTools = { ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools, deno: DENO_VERSION };
  const errors = ciProfileErrors(makeCiProfile(engines), lockTools);
  expect(errors.some((e) => e.includes(expected))).toBe(true);
});

test("CI profile validation accepts macos-arm64, linux-x64, and all-leg Stryker declarations", () => {
  const lockTools = { ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools, deno: DENO_VERSION };
  const errors = ciProfileErrors(
    makeCiProfile([
      { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [], leg: "all" },
      { language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: ["--jobs=2"], leg: "macos-arm64" },
      { language: "rust", tool: "cargo-mutants", scope: ["src/**/*.rs"], options: [], leg: "linux-x64" },
    ]),
    lockTools,
  );
  expect(errors).toEqual([]);
});

test("ciProfileErrors rejects unknown status on mutationEngines entry", () => {
  const lockTools = { ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools, deno: DENO_VERSION };
  const errors = ciProfileErrors(
    makeCiProfile([{ language: "elixir", status: "deferred", reason: "wrong status" }]),
    lockTools,
  );
  expect(errors.some((e) => e.includes("unsupported status"))).toBe(true);
});

test("ciProfileErrors rejects unsafe shell metacharacters in mutation engine tool identifier", () => {
  const lockTools = { ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools, deno: DENO_VERSION };
  const errors = ciProfileErrors(
    makeCiProfile([{ language: "elixir", tool: "muex; rm -rf /", scope: ["lib/**/*.ex"], options: [] }]),
    lockTools,
  );
  expect(errors.some((e) => e.includes("^[a-z0-9]"))).toBe(true);
});

test("ciProfileErrors rejects workflow job slug collision across distinct mutation engine tools", () => {
  const lockTools = { ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools, deno: DENO_VERSION };
  const errors = ciProfileErrors(
    makeCiProfile([
      { language: "elixir", tool: "foo.bar", scope: ["lib/**/*.ex"], options: [], leg: "linux-arm64" },
      { language: "rust", tool: "foo-bar", scope: ["src/**/*.rs"], options: [], leg: "linux-arm64" },
    ]),
    lockTools,
  );
  expect(errors.some((e) => e.includes("collides with workflow job slug"))).toBe(true);
});

test("ciTemplate omits slow job when engine target leg is absent from profile", () => {
  const profile = makeCiProfile([
    { language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [], leg: "linux-arm64" },
  ]) as unknown as CiProfile;
  const x64Only: CiProfile = {
    ...profile,
    profiles: profile.profiles.filter((p) => p.id === "linux-x64"),
  };
  expect(ciTemplate(x64Only)).not.toContain("g6-slow-muex:");
});

test("requiredChecks derives slow job entries from profile mutationEngines when argument is omitted", () => {
  const profile = makeCiProfile([
    { language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [], leg: "linux-arm64" },
  ]) as unknown as CiProfile;
  expect(requiredChecks(profile)).toContainEqual({
    workflow: CI_WORKFLOW,
    job: "g6-slow (muex)",
    app: "github-actions",
  });
});

test("requiredChecks omits slow job check for non-Stryker engine targeting all legs", () => {
  const profile = makeCiProfile([
    { language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [], leg: "all" },
  ]) as unknown as CiProfile;
  expect(requiredChecks(profile).map((c) => c.job)).not.toContain("g6-slow (muex)");
});

test("requiredChecks omits slow job check when engine target leg is absent from profile", () => {
  const profile = makeCiProfile() as unknown as CiProfile;
  const x64Only: CiProfile = {
    ...profile,
    profiles: profile.profiles.filter((p) => p.id === "linux-x64"),
  };
  const checkFn = requiredChecks as unknown as (p: CiProfile, e?: unknown[]) => { job: string }[];
  expect(
    checkFn(x64Only, [
      { language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [], leg: "linux-arm64" },
    ]).map((c) => c.job),
  ).not.toContain("g6-slow (muex)");
});

test("ciTemplate omits slow job for Stryker even when Stryker targets a single platform leg", () => {
  const profile = makeCiProfile([
    { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [], leg: "linux-x64" },
  ]) as unknown as CiProfile;
  expect(ciTemplate(profile)).not.toContain("g6-slow-stryker:");
});

test("requiredChecks omits slow job check for Stryker even when Stryker targets a single platform leg", () => {
  const profile = makeCiProfile([
    { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [], leg: "linux-x64" },
  ]) as unknown as CiProfile;
  expect(requiredChecks(profile).map((c) => c.job)).not.toContain("g6-slow (stryker)");
});

test("polyglot init ignores existing config whose non-Stryker engine sets leg to all", async () => {
  const { cwd, baseProfile } = setupExistingConfigPolyglotRepo([
    { language: "rust", tool: "cargo-mutants", scope: ["src/**/*.rs"], options: [], leg: "linux-arm64" },
    { language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [], leg: "all" },
  ]);
  expect(await runPolyglotInit(cwd, baseProfile, ["--force"])).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(existsSync(join(cwd, DELEGATIONS_PATH))).toBe(false);
  expect(readFileSync(join(cwd, CI_WORKFLOW), "utf8")).not.toContain("g6-slow-muex:");
});

test("ts repo init ignores profile mutationEngines and emits no delegations file", async () => {
  const cwd = makePolyglotRepo();
  const profilePath = writeProfileFile(
    makeCiProfile([{ language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [], leg: "linux-arm64" }]),
  );
  const previous = process.env.SUPERMAN_APP_ID;
  process.env.SUPERMAN_APP_ID = "123456";
  try {
    const res = await run(
      [
        "init",
        "--repo-kind",
        "ts",
        "--ci-profile",
        profilePath,
        "--approver",
        "octo-approver",
        "--app-slug",
        "acme-agent",
      ],
      { cwd, host: nodeHost() },
    );
    expect(res).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  } finally {
    if (previous === undefined) delete process.env.SUPERMAN_APP_ID;
    else process.env.SUPERMAN_APP_ID = previous;
  }
  expect(existsSync(join(cwd, DELEGATIONS_PATH))).toBe(false);
  expect(readFileSync(join(cwd, CI_WORKFLOW), "utf8")).not.toContain("g6-slow-muex:");
});

test("polyglot init refuses reformatted mutation-delegations.json without --force", async () => {
  const cwd = makePolyglotRepo();
  const profilePath = writeProfileFile(
    makeCiProfile([{ language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [], leg: "linux-arm64" }]),
  );
  expect(await runPolyglotInit(cwd, profilePath)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect((ciTemplates as Record<string, unknown>).MUTATION_DELEGATIONS_PATH).toBe(DELEGATIONS_PATH);
  expect(existsSync(join(cwd, DELEGATIONS_PATH))).toBe(true);
  const original = readFileSync(join(cwd, DELEGATIONS_PATH), "utf8");
  writeFileSync(join(cwd, DELEGATIONS_PATH), `${JSON.stringify(JSON.parse(original))}\n`);
  const refused = await runPolyglotInit(cwd, profilePath);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(DELEGATIONS_PATH);
});

test.each([
  { label: "malformed config JSON", content: "{bad" },
  { label: "non-object gates field", content: JSON.stringify({ gates: "bad" }) },
  { label: "non-object mutation field", content: JSON.stringify({ gates: { mutation: "bad" } }) },
  {
    label: "non-array engines field",
    content: JSON.stringify({ gates: { mutation: { enabled: true, engines: "bad" } } }),
  },
  { label: "empty engines array", content: JSON.stringify({ gates: { mutation: { enabled: true, engines: [] } } }) },
  {
    label: "invalid engines entry",
    content: JSON.stringify({
      gates: { mutation: { enabled: true, engines: [{ language: "elixir", tool: "muex", scope: [], options: [] }] } },
    }),
  },
])("polyglot init ignores existing config with $label when profile omits engines", async ({ content }) => {
  const cwd = makePolyglotRepo();
  const baseProfile = writeProfileFile(makeCiProfile());
  writeFileSync(join(cwd, "superman.config.json"), content);
  const res = await runPolyglotInit(cwd, baseProfile, ["--force"]);
  expect(res).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(existsSync(join(cwd, DELEGATIONS_PATH))).toBe(false);
});

test("CLI rejects --mutation-engine on nightly stage", async () => {
  const cwd = makePolyglotRepo();
  const nightly = await run(["gate", "nightly", "--mutation-engine", "muex"], { cwd });
  expect(nightly.code).toBe(2);
  expect(nightly.stderr).toContain("usage:");
});

test("CLI rejects duplicate --mutation-engine flag on ci stage", async () => {
  const cwd = makePolyglotRepo();
  const dup = await run(["gate", "ci", "--mutation-engine", "muex", "--mutation-engine", "other"], { cwd });
  expect(dup.code).toBe(2);
  expect(dup.stderr).toContain("usage:");
});

test("CLI accepts --mutation-engine on pre-pr stage without usage refusal", async () => {
  const cwd = makePolyglotRepo();
  const res = await run(["gate", "pre-pr", "--gate", "G4", "--base", "HEAD", "--mutation-engine", "muex"], { cwd });
  expect(res.stderr).not.toContain("usage:");
});
