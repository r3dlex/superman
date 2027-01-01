import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import { readSchema, validateSchema } from "../src/schema.ts";

const valid = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const directories: string[] = [];

afterAll(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(mutate?: (config: Record<string, unknown>) => void): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-config-"));
  directories.push(directory);
  cpSync(new URL("./fixtures/config.valid.json", import.meta.url), join(directory, "superman.config.json"));
  if (mutate) {
    const config = JSON.parse(valid) as Record<string, unknown>;
    mutate(config);
    writeFileSync(join(directory, "superman.config.json"), `${JSON.stringify(config, null, 2)}\n`);
  }
  return directory;
}

type DoctorRun = (
  args: string[],
  options?: { cwd: string },
) => Promise<{ code: 0 | 1 | 2; stdout: string; stderr: string }>;
const doctor = (cwd: string) => (run as unknown as DoctorRun)(["doctor"], { cwd });

test("a valid config returns 0 with no error lines", async () => {
  expect(await doctor(fixture())).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "" });
});

test("an unknown key is one line naming its JSON pointer", async () => {
  const cwd = fixture((config) => {
    (config.forge as Record<string, unknown>).kindX = "github";
  });
  expect(await doctor(cwd)).toEqual({
    code: 2,
    stdout: "",
    stderr: "superman.config.json: /forge/kindX: unknown key\n",
  });
});

test("a wrong type is one line and names the expected value", async () => {
  const cwd = fixture((config) => {
    config.version = "1";
  });
  expect(await doctor(cwd)).toEqual({
    code: 2,
    stdout: "",
    stderr: "superman.config.json: /version: expected 1\n",
  });
});

test("a gate command given as a shell string is refused as an argv array", async () => {
  const cwd = fixture((config) => {
    (config.gates as Record<string, unknown>).typecheck = "pnpm exec tsrs --noEmit";
  });
  expect(await doctor(cwd)).toEqual({
    code: 2,
    stdout: "",
    stderr: "superman.config.json: /gates/typecheck: expected an argv array, not a shell string\n",
  });
});

test("a shell interpreter in an argv array is refused", async () => {
  const cwd = fixture((config) => {
    (config.gates as Record<string, unknown>).lint = ["sh", "-c", "biome ci"];
  });
  expect(await doctor(cwd)).toEqual({
    code: 2,
    stdout: "",
    stderr: "superman.config.json: /gates/lint: shell interpreter is not allowed; pass an argv array without a shell\n",
  });
});

test("errors print one sorted line each", async () => {
  const cwd = fixture((config) => {
    (config.forge as Record<string, unknown>).kindX = "github";
    config.version = "1";
    (config.gates as Record<string, unknown>).typecheck = "pnpm exec tsrs --noEmit";
  });
  expect(await doctor(cwd)).toEqual({
    code: 2,
    stdout: "",
    stderr: [
      "superman.config.json: /forge/kindX: unknown key",
      "superman.config.json: /gates/typecheck: expected an argv array, not a shell string",
      "superman.config.json: /version: expected 1",
      "",
    ].join("\n"),
  });
});

test("a missing config file is one line and exit 2", async () => {
  const directory = mkdtempSync(join(tmpdir(), "superman-config-"));
  directories.push(directory);
  expect(await doctor(directory)).toEqual({
    code: 2,
    stdout: "",
    stderr: "superman.config.json: not found\n",
  });
});

test("invalid JSON is one line and exit 2", async () => {
  const directory = mkdtempSync(join(tmpdir(), "superman-config-"));
  directories.push(directory);
  writeFileSync(join(directory, "superman.config.json"), "{\n");
  expect(await doctor(directory)).toEqual({
    code: 2,
    stdout: "",
    stderr: "superman.config.json: invalid JSON\n",
  });
});

test("an unreadable config path is one line and exit 2", async () => {
  const directory = mkdtempSync(join(tmpdir(), "superman-config-"));
  directories.push(directory);
  mkdirSync(join(directory, "superman.config.json"));
  expect(await doctor(directory)).toEqual({
    code: 2,
    stdout: "",
    stderr: "superman.config.json: cannot read\n",
  });
});

test("doctor refuses extra arguments with the usage line", async () => {
  expect(await run(["doctor", "extra"])).toEqual({
    code: 2,
    stdout: "",
    stderr:
      "usage: superman --version | doctor | pr open <ticket> [--draft] [--body-file <path>] | init [--force] | gate pre-commit | gate pre-pr|ci|nightly [--base <ref>] [--gate <gate>] [--receipt <path>] [--mutation-lane <fast|slow>] [--incremental] [--affected] [--broad-audit] [--release-revision <sha>] | affected [--base <ref>] [--staged] [--json] | comments record | next | claim <ticket> [--release|--reclaim] | skills sync [--harness claude|codex|opencode|copilot] [--copy] | skills lock --pocock <sha> | skills verify [--ci] | merge-ready <pr> | audit [--since <date>] | wiki check [--base <ref>] [--staged] [--full] [--pr <number>] [--receipt <path>] | cache publish --policy <path> --artifacts <dir> --receipt <path>\n",
  });
});

test("doctor without an explicit cwd reads the process cwd", async () => {
  const cwd = fixture();
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    expect(await run(["doctor"])).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "" });
  } finally {
    process.chdir(previous);
  }
});

test("a shell interpreter anywhere in an argv array is refused", async () => {
  const cwd = fixture((config) => {
    (config.gates as Record<string, unknown>).lint = ["env", "sh", "-c", "biome ci"];
  });
  expect(await doctor(cwd)).toEqual({
    code: 2,
    stdout: "",
    stderr: "superman.config.json: /gates/lint: shell interpreter is not allowed; pass an argv array without a shell\n",
  });
});

test("a reviewer that is one of the approvers is accepted", async () => {
  const cwd = fixture((config) => {
    const identity = config.identity as Record<string, unknown>;
    identity.approvers = ["br4vesirrobin", "glenn-the-frog"];
    identity.reviewer = "glenn-the-frog";
  });
  expect(await doctor(cwd)).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "" });
});

test("a reviewer outside the approvers is refused as an invalid config", async () => {
  const cwd = fixture((config) => {
    (config.identity as Record<string, unknown>).reviewer = "glenn-the-frog";
  });
  expect(await doctor(cwd)).toEqual({
    code: 2,
    stdout: "",
    stderr: "superman.config.json: /identity/reviewer: expected a login in identity.approvers\n",
  });
});

test("an empty argv item is refused", async () => {
  const cwd = fixture((config) => {
    (config.gates as Record<string, unknown>).typecheck = ["pnpm", ""];
  });
  expect(await doctor(cwd)).toEqual({
    code: 2,
    stdout: "",
    stderr: "superman.config.json: /gates/typecheck/1: expected at least 1 characters\n",
  });
});

test("config accepts a list of typecheck argvs for multiple compiler projects", async () => {
  const list = fixture((config) => {
    (config.gates as Record<string, unknown>).typecheck = [
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
    ];
  });
  expect(await doctor(list)).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "" });
});

test("config rejects an empty item inside a multi-argv typecheck list with the single-argv error message", async () => {
  const emptyItem = fixture((config) => {
    (config.gates as Record<string, unknown>).typecheck = [
      ["pnpm", "exec", "tsrs"],
      ["pnpm", ""],
    ];
  });
  expect(await doctor(emptyItem)).toEqual({
    code: 2,
    stdout: "",
    stderr: "superman.config.json: /gates/typecheck: expected argv items to be strings\n",
  });
});

test("config rejects an empty typecheck argv list", async () => {
  const emptyList = fixture((config) => {
    (config.gates as Record<string, unknown>).typecheck = [];
  });
  expect((await doctor(emptyList)).stderr).toBe(
    "superman.config.json: /gates/typecheck: expected a non-empty argv array\n",
  );
});

test("the schema reference is required", async () => {
  const cwd = fixture((config) => {
    delete (config as Record<string, unknown>).$schema;
  });
  expect(await doctor(cwd)).toEqual({
    code: 2,
    stdout: "",
    stderr: "superman.config.json: /$schema: required\n",
  });
});

test("blanket Markdown ignores in affected.ignore are refused while explicit directory ignores pass", async () => {
  const baseAffected = {
    enabled: true,
    providers: "auto",
    typecheck: { mode: "verified-projects" },
  };
  for (const pattern of [
    "**/*.md",
    "*.md",
    "/**.md",
    "/**/*.md",
    "//**/*.md",
    "./**/*.md",
    "./*.md",
    ".//**//*.md",
    "**/*.MD",
    "**/**/*.md",
    "**/*.markdown",
    "*.markdown",
    "**\\*.md",
  ]) {
    const cwd = fixture((config) => {
      config.affected = { ...baseAffected, ignore: ["docs/**", pattern] };
    });
    const res = await doctor(cwd);
    expect(res.code, pattern).toBe(2);
    expect(res.stderr, pattern).toContain("superman.config.json: /affected/ignore/1: blanket Markdown ignore");
  }

  const allowedCwd = fixture((config) => {
    config.affected = {
      ...baseAffected,
      ignore: ["docs/**", "skills/**", "notes/**/*.md", "docs/*.md", "README.md", ".md", "*.md.bak"],
    };
  });
  expect(await doctor(allowedCwd)).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "" });
});

function declaring(env: unknown): string {
  return fixture((config) => {
    (config.gates as Record<string, unknown>).env = env;
  });
}

test("a config that declares the variables its commands need is valid", async () => {
  const cwd = declaring(["CALLER_SETTING", "NODE_OPTIONS", "MIX_ENV", "SUPERMAN_DENO_BIN"]);
  expect(await doctor(cwd)).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "" });
});

test("each declared name that no command may receive is refused with its place and reason", async () => {
  const cwd = declaring([
    "CALLER_SETTING",
    "CALLER-SETTING",
    "CALLER_SETTING",
    "PATH",
    "TSRS_FAST",
    "PNPM_CONFIG_IGNORE_SCRIPTS",
    "pnpm_config_ignore_scripts",
    "GIT_DIR",
    "GITHUB_MADE_UP",
    "GH_MADE_UP",
    "RUNNER_MADE_UP",
    "SUPERMAN_MADE_UP",
    "HEAD_SHA",
    "",
  ]);
  expect(await doctor(cwd)).toEqual({
    code: 2,
    stdout: "",
    stderr: [
      "/gates/env/1: CALLER-SETTING is not a valid variable name",
      "/gates/env/2: CALLER_SETTING is declared twice",
      "/gates/env/3: PATH is set by superman for every tool",
      "/gates/env/4: TSRS_FAST is set by superman for every tool",
      "/gates/env/5: PNPM_CONFIG_IGNORE_SCRIPTS is set by superman for every tool",
      "/gates/env/6: pnpm_config_ignore_scripts is set by superman for every tool",
      "/gates/env/7: GIT_DIR belongs to a group no tool receives",
      "/gates/env/8: GITHUB_MADE_UP belongs to a group no tool receives",
      "/gates/env/9: GH_MADE_UP belongs to a group no tool receives",
      "/gates/env/10: RUNNER_MADE_UP belongs to a group no tool receives",
      "/gates/env/11: SUPERMAN_MADE_UP belongs to a group no tool receives",
      "/gates/env/12: HEAD_SHA belongs to a group no tool receives",
      "/gates/env/13:  is not a valid variable name",
      "",
    ]
      .map((text) => (text ? `superman.config.json: ${text}` : text))
      .join("\n"),
  });
});

test("lowercase and mixed-case names from forbidden groups are refused in gates.env", async () => {
  const cwd = declaring(["gh_token", "github_token", "git_dir", "runner_os", "superman_app_private_key", "head_sha"]);
  expect(await doctor(cwd)).toEqual({
    code: 2,
    stdout: "",
    stderr: [
      "superman.config.json: /gates/env/0: gh_token belongs to a group no tool receives",
      "superman.config.json: /gates/env/1: github_token belongs to a group no tool receives",
      "superman.config.json: /gates/env/2: git_dir belongs to a group no tool receives",
      "superman.config.json: /gates/env/3: runner_os belongs to a group no tool receives",
      "superman.config.json: /gates/env/4: superman_app_private_key belongs to a group no tool receives",
      "superman.config.json: /gates/env/5: head_sha belongs to a group no tool receives",
      "",
    ].join("\n"),
  });
});

test("declared variables given as an object of values are refused", async () => {
  expect(await doctor(declaring({ CALLER_SETTING: "made-up" }))).toEqual({
    code: 2,
    stdout: "",
    stderr: "superman.config.json: /gates/env: expected array\n",
  });
});

test("gates.mutation enablement truth table is enforced identically by schema and config validation", async () => {
  const activeTs = { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] };
  const naPython = { language: "python", status: "n/a", reason: "no python mutation engine yet" };
  const naTs = { language: "ts", status: "n/a", reason: "no ts tests yet" };

  const absent = fixture((config) => {
    delete (config.gates as Record<string, unknown>).mutation;
  });
  expect(await doctor(absent)).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "" });

  const disabledNaOnly = fixture((config) => {
    (config.gates as Record<string, unknown>).mutation = { enabled: false, engines: [naPython] };
  });
  expect(await doctor(disabledNaOnly)).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "" });

  const disabledEmpty = fixture((config) => {
    (config.gates as Record<string, unknown>).mutation = { enabled: false, engines: [] };
  });
  expect(await doctor(disabledEmpty)).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "" });

  const enabledMixed = fixture((config) => {
    (config.gates as Record<string, unknown>).mutation = { enabled: true, engines: [activeTs, naPython] };
  });
  expect(await doctor(enabledMixed)).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "" });

  const schema = readSchema("config");
  const parseValid = () => JSON.parse(valid) as Record<string, unknown>;

  const disabledWithActive = fixture((config) => {
    (config.gates as Record<string, unknown>).mutation = { enabled: false, engines: [activeTs] };
  });
  expect((await doctor(disabledWithActive)).code).toBe(2);
  const schemaDisabledActive = parseValid();
  (schemaDisabledActive.gates as Record<string, unknown>).mutation = { enabled: false, engines: [activeTs] };
  expect(validateSchema(schemaDisabledActive, schema).length).toBeGreaterThan(0);

  const disabledWithMixed = fixture((config) => {
    (config.gates as Record<string, unknown>).mutation = { enabled: false, engines: [activeTs, naPython] };
  });
  expect((await doctor(disabledWithMixed)).code).toBe(2);
  const schemaDisabledMixed = parseValid();
  (schemaDisabledMixed.gates as Record<string, unknown>).mutation = { enabled: false, engines: [activeTs, naPython] };
  expect(validateSchema(schemaDisabledMixed, schema).length).toBeGreaterThan(0);

  const disabledWithTool = fixture((config) => {
    (config.gates as Record<string, unknown>).mutation = { enabled: false, tool: "stryker" };
  });
  expect((await doctor(disabledWithTool)).code).toBe(2);

  const enabledNaOnly = fixture((config) => {
    (config.gates as Record<string, unknown>).mutation = { enabled: true, engines: [naTs] };
  });
  expect(await doctor(enabledNaOnly)).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "" });
  const schemaEnabledNaOnly = parseValid();
  (schemaEnabledNaOnly.gates as Record<string, unknown>).mutation = { enabled: true, engines: [naTs] };
  expect(validateSchema(schemaEnabledNaOnly, schema)).toEqual([]);

  const enabledEmpty = fixture((config) => {
    (config.gates as Record<string, unknown>).mutation = { enabled: true, engines: [] };
  });
  const enabledEmptyRes = await doctor(enabledEmpty);
  expect(enabledEmptyRes.code).toBe(2);
  expect(enabledEmptyRes.stderr).toContain("/gates/mutation/engines");
  const schemaEnabledEmpty = parseValid();
  (schemaEnabledEmpty.gates as Record<string, unknown>).mutation = { enabled: true, engines: [] };
  expect(validateSchema(schemaEnabledEmpty, schema).length).toBeGreaterThan(0);

  const duplicateLanguage = fixture((config) => {
    (config.gates as Record<string, unknown>).mutation = { enabled: true, engines: [naTs, naTs] };
  });
  const dupRes = await doctor(duplicateLanguage);
  expect(dupRes.code).toBe(2);
  expect(dupRes.stderr).toContain("duplicate declaration for language");
  expect(dupRes.stderr).not.toContain("requires at least one engine entry");

  for (const topKey of ["mutationActiveEngine", "mutationNaEngine"] as const) {
    const unknownTop = fixture((config) => {
      config[topKey] = topKey === "mutationActiveEngine" ? activeTs : naPython;
    });
    expect((await doctor(unknownTop)).code, topKey).toBe(2);
    const schemaUnknownTop = parseValid();
    schemaUnknownTop[topKey] = topKey === "mutationActiveEngine" ? activeTs : naPython;
    expect(validateSchema(schemaUnknownTop, schema).length, topKey).toBeGreaterThan(0);
  }
});
