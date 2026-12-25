import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { matchesAny } from "../src/glob.ts";
import { readSchema, validateSchema } from "../src/schema.ts";
import { type CiProfile, ciTemplate } from "../src/templates/ci.ts";
import { type ConfigOptions, configTemplate, isSafeRepoPath } from "../src/templates/config.ts";
import { gen001RulesTemplate } from "../src/templates/gen001.ts";
import {
  GEN002_WHY_ADR_FILENAME,
  gen002AdrTemplate,
  gen002RulesTemplate,
  gen002WhyAdrPath,
  gen002WhyAdrTemplate,
} from "../src/templates/gen002.ts";
import { lockTemplate } from "../src/templates/lock.ts";
import { DENO_VERSION } from "../src/templates/runtime.ts";
import { loadRuleModuleFromSource, runRuleSetOnFiles } from "./support/ruleRunner.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sampleCiProfile(): CiProfile {
  const tools = { ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools, deno: DENO_VERSION };
  const base = {
    os: "linux" as const,
    arch: "x64" as const,
    runsOn: ["self-hosted", "Linux", "X64", "acme-org"],
    runnerGroup: "acme-org/default",
    access: "public-pr-read-only",
    nativeInventory: { recordedAt: "2026-12-01", host: "runner-x64", tools },
    tools,
  };
  return {
    version: 1,
    repository: "acme/widgets",
    scheduleCron: "17 3 * * *",
    actions: { checkout: "a".repeat(40) },
    profiles: [
      { ...base, id: "macos-arm64", check: "gates (macos-15)", os: "macos", arch: "arm64" },
      { ...base, id: "linux-x64", check: "gates (ubuntu-24.04)" },
      { ...base, id: "linux-arm64", check: "gates (ubuntu-24.04-arm)", arch: "arm64" },
    ],
  };
}

function sampleConfigOptions(overrides: Record<string, unknown> = {}): ConfigOptions {
  return {
    appId: 123456,
    appSlug: "acme-agent",
    approver: "octo-approver",
    repo: "acme/widgets",
    requiredChecks: [
      { workflow: ".github/workflows/superman.yml", job: "gates (ubuntu-24.04)", app: "github-actions" },
    ],
    ...overrides,
  } as ConfigOptions;
}

test("GEN-002 templates render default and custom why-ADR and glossary paths without Superman-only references", () => {
  expect(GEN002_WHY_ADR_FILENAME).toBe("0002-tests-through-superman.md");
  expect(gen002WhyAdrPath()).toBe("docs/adr/0002-tests-through-superman.md");
  expect(gen002WhyAdrPath("docs/decisions/")).toBe("docs/decisions/0002-tests-through-superman.md");
  expect(gen002WhyAdrPath("///")).toBe("docs/adr/0002-tests-through-superman.md");

  expect(gen002WhyAdrTemplate()).toContain("`docs/adr/`");
  expect(gen002WhyAdrTemplate()).toContain("`GLOSSARY.md`");
  expect(gen002AdrTemplate()).toContain("Source: docs/adr/0002-tests-through-superman.md");
  expect(gen002AdrTemplate()).toContain("`GLOSSARY.md`");

  const whyCustom = gen002WhyAdrTemplate("docs/decisions/", "docs/TERMS.md");
  const adrCustom = gen002AdrTemplate("docs/decisions/", "docs/TERMS.md");
  const rulesCustom = gen002RulesTemplate("docs/decisions/");
  expect(whyCustom).toContain("Status: accepted");
  expect(whyCustom).toContain("`docs/decisions/`");
  expect(whyCustom).toContain("`docs/TERMS.md`");
  expect(adrCustom).toContain("id: GEN-002");
  expect(adrCustom).toContain("Source: docs/decisions/0002-tests-through-superman.md");
  expect(adrCustom).toContain("`docs/TERMS.md`");

  for (const text of [whyCustom, adrCustom, rulesCustom]) {
    expect(text).not.toContain("SUP-008");
    expect(text).not.toContain("0010");
    expect(text).not.toContain("0014");
    expect(text).not.toContain("r3dlex");
    expect(text).not.toContain("src/gates");
    expect(text).not.toContain("src/main.ts");
  }
});

test("GEN-001 source-link passes when custom GEN-002 why-ADR exists and fails when missing", async () => {
  const gen001 = loadRuleModuleFromSource(gen001RulesTemplate("docs/decisions"));
  const adrPath = ".archgate/adrs/GEN-002-tests-through-superman.md";
  const adrContent = gen002AdrTemplate("docs/decisions", "docs/TERMS.md");
  const whyPath = gen002WhyAdrPath("docs/decisions");

  const validFindings = await runRuleSetOnFiles(
    gen001,
    { [adrPath]: adrContent, [whyPath]: gen002WhyAdrTemplate("docs/decisions", "docs/TERMS.md") },
    [adrPath],
  );
  expect(validFindings).toEqual([]);

  const missingFindings = await runRuleSetOnFiles(gen001, { [adrPath]: adrContent }, [adrPath]);
  expect(missingFindings).toHaveLength(1);
  expect(missingFindings[0]?.violation.message).toContain(whyPath);
});

test("GEN-002 passes rendered workflow and catches schedule removal, case/quoted if: false, and nightly --affected", async () => {
  const gen002 = loadRuleModuleFromSource(gen002RulesTemplate("docs/decisions"));
  const rendered = ciTemplate(sampleCiProfile());
  const workflowPath = ".github/workflows/superman.yml";

  expect(await runRuleSetOnFiles(gen002, { [workflowPath]: rendered })).toEqual([]);

  const withoutSchedule = rendered.replace(/^ {2}schedule:\n(?: {4}- cron: .*\n)+/mu, "");
  const noScheduleFindings = await runRuleSetOnFiles(gen002, { [workflowPath]: withoutSchedule });
  expect(noScheduleFindings).toHaveLength(1);
  expect(noScheduleFindings[0]?.rule).toBe("nightly-full-run");
  expect(noScheduleFindings[0]?.violation.fix).toContain("docs/decisions/0002-tests-through-superman.md");

  const ghaFalse = `${"$"}{{ FALSE }}`;
  for (const falseForm of ["false", "False", "FALSE", "'false'", '"false"', ghaFalse]) {
    const disabled = rendered.replace("    if: github.event_name == 'schedule'", `    if: ${falseForm}`);
    const findings = await runRuleSetOnFiles(gen002, { [workflowPath]: disabled });
    expect(
      findings.some((item) => item.rule === "nightly-full-run" && item.violation.message.includes("if: false")),
      falseForm,
    ).toBe(true);
  }

  const affectedNightly = rendered.replace(
    "superman gate nightly --receipt",
    "superman gate nightly --affected --receipt",
  );
  const affectedFindings = await runRuleSetOnFiles(gen002, { [workflowPath]: affectedNightly });
  expect(
    affectedFindings.some(
      (item) => item.rule === "nightly-full-run" && item.violation.message.includes("never --affected"),
    ),
  ).toBe(true);
});

const FORBIDDEN_RUN_STEPS = [
  "      - run: vitest run",
  "      - run: deno test --allow-read",
  "      - run: deno task test",
  "      - run: deno run --allow-all scripts/check.ts",
  "      - run: deno lint",
  "      - run: deno fmt --check",
  "      - run: deno coverage",
  "      - run: superman gate ci && vitest run",
  "      - run: superman gate ci & vitest run",
  "      - run: superman gate ci; deno run bypass.ts",
  '      - run: echo "superman gate" && vitest run',
  "      - run: echo $(vitest run)",
  "      - run: echo `deno test`",
  "      - run: cat <(vitest run)",
  "      - { run: vitest run }",
  '      - { run: "deno run scripts/test.ts" }',
  '      - run: "vitest\\x20run"',
  '      - run: "superman gate ci\\nvitest run"',
  '      - run: "deno\\u0020test"',
  "      - run: 'echo '' # '' && vitest run'",
  "      - run: |\n          deno \\\n            test",
  "      - run: >\n          vitest\n          run",
  "      - run: vitest\n          run",
  '      - run: superman gate ci --x=a" \'" && vitest run',
  '      - run: |\n          echo a" #" && vitest run',
  "      - run: |\n          echo x' #' && deno test",
  '      - run: "superman gate ci;\n          vitest run"',
  '      - run: "deno\n          \\x74est"',
  '      - run: "deno\\ test"',
  '      - run: "deno\\U00000020test"',
  '      - run: "vi\\\n          test run"',
  '      - run: "superman gate ci\n\n          vitest run"',
  "      - { run:\n          vitest run }",
  "      - run: echo $(echo ')'; vitest run)",
];

test("GEN-002 rejects direct runners, Deno bypasses, chained commands, substitutions, and YAML scalar tricks", async () => {
  const gen002 = loadRuleModuleFromSource(gen002RulesTemplate());
  const rendered = ciTemplate(sampleCiProfile());
  const workflowPath = ".github/workflows/superman.yml";

  for (const step of FORBIDDEN_RUN_STEPS) {
    const findings = await runRuleSetOnFiles(gen002, { [workflowPath]: `${rendered}${step}\n` });
    expect(
      findings.map((item) => item.rule),
      step,
    ).toContain("tests-only-through-superman");
  }
});

const NIGHTLY_STEP = "superman gate nightly --receipt .superman-ci/nightly.json";

test.each<[string, (workflow: string) => string, string[]]>([
  ["is complete", (workflow) => workflow, []],
  [
    "has no schedule",
    (workflow) => workflow.replace(/^ {2}schedule:\n(?: {4}- cron: .*\n)+/mu, ""),
    ["nightly-full-run"],
  ],
  ["has no nightly gate", (workflow) => workflow.replace(NIGHTLY_STEP, "superman doctor"), ["nightly-full-run"]],
  [
    "only prints the nightly gate",
    (workflow) => workflow.replace(NIGHTLY_STEP, `echo ${NIGHTLY_STEP}`),
    ["nightly-full-run"],
  ],
  [
    "narrows the nightly gate",
    (workflow) => workflow.replace(NIGHTLY_STEP, `${NIGHTLY_STEP} --affected`),
    ["nightly-full-run"],
  ],
  [
    "disables the nightly job",
    (workflow) => workflow.replace("    if: github.event_name == 'schedule'", "    if: false"),
    ["nightly-full-run"],
  ],
  [
    "starts a test runner in a step of its own",
    (workflow) => `${workflow}      - run: vitest run\n`,
    ["tests-only-through-superman"],
  ],
  [
    "starts a test runner after the gate",
    (workflow) => workflow.replace(NIGHTLY_STEP, `${NIGHTLY_STEP} && vitest run`),
    ["tests-only-through-superman"],
  ],
])(
  "GEN-002 judges a workflow that %s the same with and without exec in front of superman",
  async (_case, change, expected) => {
    const gen002 = loadRuleModuleFromSource(gen002RulesTemplate());
    const judged = async (start: string): Promise<string[]> => {
      const workflow = ciTemplate(sampleCiProfile()).replaceAll(
        /- run: (?:exec )?superman /gu,
        `- run: ${start}superman `,
      );
      const findings = await runRuleSetOnFiles(gen002, { ".github/workflows/superman.yml": change(workflow) });
      return [...new Set(findings.map((found) => found.rule))];
    };
    expect({ plain: await judged(""), exec: await judged("exec ") }).toEqual({ plain: expected, exec: expected });
  },
);

test("GEN-002 rejects flow, quoted, and multiline block if: false variants", async () => {
  const gen002 = loadRuleModuleFromSource(gen002RulesTemplate());
  const rendered = ciTemplate(sampleCiProfile());
  const workflowPath = ".github/workflows/superman.yml";

  for (const falseSnippet of [
    "      - { if: false, run: superman gate nightly }\n",
    '      - { "if": false, run: superman gate nightly }\n',
    "      - {\n          if: false,\n          run: superman gate nightly\n        }\n",
    '    "if": false\n',
    "    'if': false\n",
    "    if:\n      false\n",
    "    if: |\n      false\n",
    "    if: >\n      'false'\n",
    `    if: >\n      ${"$"}{{\n        false\n      }}\n`,
  ]) {
    expect(
      (await runRuleSetOnFiles(gen002, { [workflowPath]: `${rendered}${falseSnippet}` })).map((i) => i.rule),
      falseSnippet,
    ).toContain("nightly-full-run");
  }
});

test("GEN-002 handles quoted on:, nested schedule spoofing, hash-quoted nightly --affected, and shell comments", async () => {
  const gen002 = loadRuleModuleFromSource(gen002RulesTemplate());
  const rendered = ciTemplate(sampleCiProfile());
  const workflowPath = ".github/workflows/superman.yml";

  expect(await runRuleSetOnFiles(gen002, { [workflowPath]: rendered.replace(/^on:/mu, '"on":') })).toEqual([]);
  expect(await runRuleSetOnFiles(gen002, { [workflowPath]: rendered.replace(/^on:/mu, "'on':") })).toEqual([]);
  const flowScheduleOn = rendered.replace(
    /^on:\n(?: {2}.*\n)+(?=permissions:)/mu,
    'on: { push: {}, schedule: [{ cron: "17 3 * * *" }] }\n',
  );
  expect(await runRuleSetOnFiles(gen002, { [workflowPath]: flowScheduleOn })).toEqual([]);

  const nestedInputSchedule = rendered.replace(
    /^on:\n(?: {2}.*\n)+(?=permissions:)/mu,
    "on:\n  workflow_dispatch:\n    inputs:\n      schedule:\n        description: test\n",
  );
  expect((await runRuleSetOnFiles(gen002, { [workflowPath]: nestedInputSchedule })).map((i) => i.rule)).toContain(
    "nightly-full-run",
  );
  const nestedFlowInputSchedule = rendered.replace(
    /^on:\n(?: {2}.*\n)+(?=permissions:)/mu,
    "on: { workflow_dispatch: { inputs: { schedule: { type: string } } } }\n",
  );
  expect((await runRuleSetOnFiles(gen002, { [workflowPath]: nestedFlowInputSchedule })).map((i) => i.rule)).toContain(
    "nightly-full-run",
  );

  const hashQuotedAffected = rendered.replace(
    "      - run: exec superman gate nightly --receipt .superman-ci/nightly.json",
    '      - run: |\n          superman gate nightly --x=a" #" --affected',
  );
  expect((await runRuleSetOnFiles(gen002, { [workflowPath]: hashQuotedAffected })).map((i) => i.rule)).toContain(
    "nightly-full-run",
  );
  const shellCommentInBlock = rendered.replace(
    "      - run: exec superman gate nightly --receipt .superman-ci/nightly.json",
    "      - run: |\n          # vitest run\n          superman gate nightly --receipt .superman-ci/nightly.json # deno test",
  );
  expect(await runRuleSetOnFiles(gen002, { [workflowPath]: shellCommentInBlock })).toEqual([]);
});

test("GEN-002 rejects spoofed nightly echo, env-only schedule, and folded --affected while allowing valid folded nightly", async () => {
  const gen002 = loadRuleModuleFromSource(gen002RulesTemplate());
  const rendered = ciTemplate(sampleCiProfile());
  const workflowPath = ".github/workflows/superman.yml";

  const spoofedNightly = rendered.replace(
    "      - run: exec superman gate nightly --receipt .superman-ci/nightly.json",
    '      - run: echo "superman gate nightly"',
  );
  expect((await runRuleSetOnFiles(gen002, { [workflowPath]: spoofedNightly })).map((i) => i.rule)).toContain(
    "nightly-full-run",
  );

  const foldedValidNightly = rendered.replace(
    "      - run: exec superman gate nightly --receipt .superman-ci/nightly.json",
    "      - run: >\n          superman gate nightly\n          --receipt .superman-ci/nightly.json",
  );
  expect(await runRuleSetOnFiles(gen002, { [workflowPath]: foldedValidNightly })).toEqual([]);

  const envScheduleOnly = `${rendered.replace(/^ {2}schedule:\n(?: {4}- cron: .*\n)+/mu, "")}env:\n  schedule: daily\n`;
  expect((await runRuleSetOnFiles(gen002, { [workflowPath]: envScheduleOnly })).map((i) => i.rule)).toContain(
    "nightly-full-run",
  );

  const lineContNightly = rendered.replace(
    "      - run: exec superman gate nightly --receipt .superman-ci/nightly.json",
    "      - run: |\n          superman gate nightly \\\n            --affected",
  );
  expect((await runRuleSetOnFiles(gen002, { [workflowPath]: lineContNightly })).map((i) => i.rule)).toContain(
    "nightly-full-run",
  );
});

test("GEN-002 ignores non-run block scalars so spoofed schedule cannot pass and inert env notes do not false-positive", async () => {
  const gen002 = loadRuleModuleFromSource(gen002RulesTemplate());
  const rendered = ciTemplate(sampleCiProfile());
  const workflowPath = ".github/workflows/superman.yml";

  const withoutSchedule = rendered.replace(/^ {2}schedule:\n(?: {4}- cron: .*\n)+/mu, "");
  const spoofedSchedule = `${withoutSchedule}    env:\n      NOTE: |\n        schedule:\n        run: superman gate nightly\n`;
  const spoofedFindings = await runRuleSetOnFiles(gen002, { [workflowPath]: spoofedSchedule });
  expect(spoofedFindings.map((i) => i.rule)).toContain("nightly-full-run");

  const inertEnvNote = rendered.replace(
    '  ARCHGATE_TELEMETRY: "0"',
    '  ARCHGATE_TELEMETRY: "0"\n  DOC: |\n    if: false\n    run: vitest run',
  );
  expect(await runRuleSetOnFiles(gen002, { [workflowPath]: inertEnvNote })).toEqual([]);

  const preAdoption =
    "name: legacy\non: [push]\njobs:\n  test:\n    runs-on: self-hosted\n    steps:\n      - run: vitest run\n";
  expect(await runRuleSetOnFiles(gen002, { ".github/workflows/legacy.yaml": preAdoption })).toEqual([]);
});

test("configTemplate writes conservative safe defaults, guards empty providers array, and preserves runtime Markdown inputs", () => {
  const providers: ("ts" | "rust" | "elixir")[] = ["ts", "rust", "elixir"];
  const raw = configTemplate(sampleConfigOptions({ affectedProviders: providers }));
  providers.push("ts");
  const parsed = JSON.parse(raw) as {
    affected: {
      enabled: boolean;
      providers: string[];
      typecheck: { mode: string };
      ignore: string[];
      cache: { local: boolean; actions: boolean; remote: { url: null; bucketPrefix: string; publicKey: null } };
    };
  };

  expect(validateSchema(parsed, readSchema("config"))).toEqual([]);
  expect(parsed.affected.enabled).toBe(false);
  expect(parsed.affected.providers).toEqual(["ts", "rust", "elixir"]);
  expect(parsed.affected.typecheck).toEqual({ mode: "verified-projects" });
  expect(parsed.affected.cache).toEqual({
    local: false,
    actions: false,
    resetAt: null,
    remote: { url: null, bucketPrefix: "superman", publicKey: null },
  });
  expect(matchesAny(parsed.affected.ignore, "docs/guide.md")).toBe(true);
  expect(matchesAny(parsed.affected.ignore, ".scratch/spec.md")).toBe(true);
  expect(matchesAny(parsed.affected.ignore, "skills/ship/SKILL.md")).toBe(false);
  expect(matchesAny(parsed.affected.ignore, "prompts/review.md")).toBe(false);

  const emptyProviders = JSON.parse(configTemplate(sampleConfigOptions({ affectedProviders: [] }))) as {
    affected: { providers: unknown };
  };
  expect(emptyProviders.affected.providers).toBe("auto");
  expect(validateSchema(emptyProviders, readSchema("config"))).toEqual([]);

  expect(isSafeRepoPath("docs/adr/0002.md")).toBe(true);
  expect(isSafeRepoPath("docs/adr 0002.md")).toBe(true);
  expect(isSafeRepoPath("docs/dir/")).toBe(true);
  expect(isSafeRepoPath("")).toBe(false);
  expect(isSafeRepoPath(" docs/a.md")).toBe(false);
  expect(isSafeRepoPath("/abs/path.md")).toBe(false);
  expect(isSafeRepoPath("docs/../a.md")).toBe(false);
  expect(isSafeRepoPath('docs/"a.md')).toBe(false);
  expect(isSafeRepoPath("docs\\a.md")).toBe(false);
  expect(isSafeRepoPath("docs/\u0007bad.md")).toBe(false);
  expect(isSafeRepoPath("docs/\u007fbad.md")).toBe(false);
  expect(isSafeRepoPath("docs/\u0000bad.md")).toBe(false);
});

test("GEN-002 catches POSIX backslash splicing, unquoted braces in names, multi-segment superman paths, quoted/flagged runners, and empty schedule", async () => {
  const gen002 = loadRuleModuleFromSource(gen002RulesTemplate());
  const rendered = ciTemplate(sampleCiProfile());
  const workflowPath = ".github/workflows/superman.yml";

  for (const snippet of [
    "      - run: |\n          vi\\\n          test run\n",
    "      - run: |\n          de\\\n          no test\n",
    "      - name: check foo {bar\n        run: echo ok\n      - run: vitest run\n",
    "      - run: ./node_modules/.bin/superman gate ci && vitest run\n",
    '      - run: "deno" test\n',
    "      - run: 'deno' run script.ts\n",
    '      - run: "biome" ci\n',
    "      - run: deno -q test\n",
    "      - run: cargo +nightly test\n",
    "      - run: pnpm --silent test\n",
  ]) {
    const findings = await runRuleSetOnFiles(gen002, { [workflowPath]: `${rendered}${snippet}` });
    expect(
      findings.map((item) => item.rule),
      snippet,
    ).toContain("tests-only-through-superman");
  }

  const splicedNightly = rendered.replace(
    "      - run: exec superman gate nightly --receipt .superman-ci/nightly.json",
    "      - run: |\n          superman gate nightly --aff\\\n          ected",
  );
  expect((await runRuleSetOnFiles(gen002, { [workflowPath]: splicedNightly })).map((i) => i.rule)).toContain(
    "nightly-full-run",
  );

  const absPathNightly = rendered.replace(
    "      - run: exec superman gate nightly --receipt .superman-ci/nightly.json",
    "      - run: /opt/bin/superman gate nightly --affected --receipt .superman-ci/nightly.json",
  );
  expect((await runRuleSetOnFiles(gen002, { [workflowPath]: absPathNightly })).map((i) => i.rule)).toContain(
    "nightly-full-run",
  );

  for (const emptyOn of ["on:\n  schedule: []\n", "on: { schedule: [] }\n", "on:\n  schedule:\n"]) {
    const emptySched = rendered.replace(/^on:\n(?: {2}.*\n)+(?=permissions:)/mu, emptyOn);
    expect(
      (await runRuleSetOnFiles(gen002, { [workflowPath]: emptySched })).map((i) => i.rule),
      emptyOn,
    ).toContain("nightly-full-run");
  }
});

test("gen002RulesTemplate passes Biome check cleanly with zero diagnostics", () => {
  const dir = makeTempDir("superman-gen002-biome-");
  const ruleFile = join(dir, "GEN-002-tests-through-superman.rules.ts");
  writeFileSync(ruleFile, gen002RulesTemplate(), "utf8");
  const res = spawnSync(
    join(process.cwd(), "node_modules/.bin/biome"),
    ["check", "--config-path", join(process.cwd(), "biome.json"), "--diagnostic-level=info", ruleFile],
    { encoding: "utf8" },
  );
  const combined = `${res.stdout}${res.stderr}`;
  expect(res.status, combined).toBe(0);
  expect(combined).toContain("Checked 1 file");
  expect(combined).not.toContain("Found ");
});

test("new Ticket 24 modules contain no hard-coded repo or approver identity", () => {
  for (const rel of ["templates/gen002.ts", "doctorAffected.ts", "cache/writerCli.ts"]) {
    const content = readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");
    expect(content, rel).not.toMatch(/r3dlex|br4vesirrobin|glenn-the-frog/u);
  }
});
