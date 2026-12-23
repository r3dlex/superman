import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { run } from "../src/cli.ts";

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

// The approved base's `run` takes only args. The cast keeps the base replay's
// compiler evidence to missing modules instead of an arity error (G9).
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
      "usage: superman --version | doctor | pr open <ticket> [--draft] [--body-file <path>] | init [--force] | gate pre-commit | gate pre-pr|ci|nightly [--base <ref>] [--gate <gate>] [--receipt <path>] [--mutation-lane <fast|slow>] [--incremental] [--affected] [--broad-audit] [--release-revision <sha>] | affected [--base <ref>] [--staged] [--json] | comments record | next | claim <ticket> [--release|--reclaim] | skills sync [--harness claude|codex|opencode] [--copy] | skills lock --pocock <sha> | skills verify [--ci] | merge-ready <pr> | audit [--since <date>] | wiki check [--base <ref>] [--staged] [--full] [--pr <number>] [--receipt <path>] | cache publish --policy <path> --artifacts <dir> --receipt <path>\n",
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

test("the typecheck gate takes one argv or a list of argvs, one per compiler project", async () => {
  const list = fixture((config) => {
    (config.gates as Record<string, unknown>).typecheck = [
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
    ];
  });
  expect(await doctor(list)).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "" });

  const emptyItem = fixture((config) => {
    (config.gates as Record<string, unknown>).typecheck = [
      ["pnpm", "exec", "tsrs"],
      ["pnpm", ""],
    ];
  });
  expect(await doctor(emptyItem)).toEqual({
    code: 2,
    stdout: "",
    // Both shapes fail once and the validator reports the first declared one: a single argv.
    stderr: "superman.config.json: /gates/typecheck: expected argv items to be strings\n",
  });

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
