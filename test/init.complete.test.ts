import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import { init as initCommand } from "../src/commands/init.ts";
import { isLinkedWorktree } from "../src/git.ts";
import { lockTemplate } from "../src/templates/lock.ts";
import { DENO_VERSION } from "../src/templates/runtime.ts";
import { nodeHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

const directories: string[] = [];
const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
});

function fixture(): string {
  const directory = initRepo("superman-init-complete-");
  directories.push(directory);
  writeFileSync(join(directory, ".gitignore"), "node_modules\n");
  mkdirSync(join(directory, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(directory, "node_modules", ".bin", "superman"), "#!/usr/bin/env node\nprocess.exit(0);\n", {
    mode: 0o755,
  });
  writeFileSync(join(directory, "README.md"), "# fixture\n");
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "init");
  return directory;
}

function withExternalProfileInputs(args: string[]): string[] {
  const added: string[] = [];
  if (!args.includes("--ci-profile")) {
    const directory = mkdtempSync(join(tmpdir(), "superman-init-profile-"));
    directories.push(directory);
    writeFileSync(join(directory, "profile.json"), `${JSON.stringify(profile(), null, 2)}\n`);
    added.push("--ci-profile", join(directory, "profile.json"));
  }
  if (!args.includes("--approver")) added.push("--approver", "octo-approver");
  if (!args.includes("--app-slug")) added.push("--app-slug", "acme-agent");
  return [...args, ...added];
}

async function init(cwd: string, args: string[] = [], record?: string[]) {
  const previous = process.env.SUPERMAN_APP_ID;
  process.env.SUPERMAN_APP_ID = "123456";
  try {
    return await run(["init", ...withExternalProfileInputs(args)], { cwd, host: nodeHost(record) });
  } finally {
    if (previous === undefined) delete process.env.SUPERMAN_APP_ID;
    else process.env.SUPERMAN_APP_ID = previous;
  }
}

async function directInit(cwd: string, args: string[], releaseRoot?: string) {
  const previous = process.env.SUPERMAN_APP_ID;
  process.env.SUPERMAN_APP_ID = "123456";
  try {
    return await initCommand(cwd, withExternalProfileInputs(args), {
      host: nodeHost(),
      env: process.env,
      ...(releaseRoot === undefined ? {} : { releaseRoot }),
    });
  } finally {
    if (previous === undefined) delete process.env.SUPERMAN_APP_ID;
    else process.env.SUPERMAN_APP_ID = previous;
  }
}

function pluginRepositorySource(): string {
  const manifest = JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")) as {
    repository: string;
  };
  return new URL(manifest.repository).pathname.replace(/^\//u, "").replace(/\.git$/u, "");
}

function profile(): Record<string, unknown> {
  const tools = { ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools, deno: DENO_VERSION };
  const base = {
    check: "",
    os: "linux",
    arch: "x64",
    runsOn: ["self-hosted", "Linux", "X64", "r3dlex-org"],
    runnerGroup: "r3dlex-org/default",
    access: "public-pr-read-only",
    nativeInventory: { recordedAt: "2026-11-30", host: "r3dlex-runner-x64", tools },
    tools,
  };
  return {
    version: 1,
    repository: "acme/widgets",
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
        runsOn: ["self-hosted", "Linux", "ARM64", "r3dlex-linux-arm64"],
      },
    ],
  };
}

test("init refuses a missing or invalid SUPERMAN_APP_ID before writing", async () => {
  const cwd = fixture();
  const previous = process.env.SUPERMAN_APP_ID;
  try {
    for (const value of [undefined, "", "abc", "0", "-1", "1.5", "1e3", " 12x "]) {
      if (value === undefined) delete process.env.SUPERMAN_APP_ID;
      else process.env.SUPERMAN_APP_ID = value;
      const result = await run(["init", ...withExternalProfileInputs([])], { cwd, host: nodeHost() });
      expect(result, String(value)).toEqual({
        code: 2,
        stdout: "",
        stderr: "init: SUPERMAN_APP_ID must be a positive integer\n",
      });
      expect(existsSync(join(cwd, "superman.config.json")), String(value)).toBe(false);
    }
  } finally {
    if (previous === undefined) delete process.env.SUPERMAN_APP_ID;
    else process.env.SUPERMAN_APP_ID = previous;
  }
});

test("init takes the forge repo from the CI profile and the approver and App from flags", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const config = JSON.parse(readFileSync(join(cwd, "superman.config.json"), "utf8")) as {
    forge: { repo: string };
    identity: unknown;
  };
  expect(config.forge.repo).toBe("acme/widgets");
  expect(config.identity).toEqual({
    approvers: ["octo-approver"],
    agent: {
      mode: "app",
      app: {
        appId: 123456,
        slug: "acme-agent",
        botLogin: "acme-agent[bot]",
        installationOwner: "acme",
      },
    },
  });
  const lock = JSON.parse(readFileSync(join(cwd, "superman.lock.json"), "utf8")) as { overlay: { repo: string } };
  expect(lock.overlay.repo).toBe(pluginRepositorySource());
  expect(readFileSync(join(cwd, "CODEOWNERS"), "utf8")).toBe(
    "# Generated by `superman init`; every path needs the approver.\n* @octo-approver\n",
  );
});

test("init --skills-repo writes the source into the lock and keeps deployment identity repo-neutral", async () => {
  const cwd = fixture();
  expect(await init(cwd, ["--skills-repo", "acme/skills"])).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  const configText = readFileSync(join(cwd, "superman.config.json"), "utf8");
  expect(configText).not.toContain("r3dlex");
  const config = JSON.parse(configText) as { identity: { agent: { app: Record<string, unknown> } } };
  expect(config.identity.agent.app).not.toHaveProperty("repos");
  const lockText = readFileSync(join(cwd, "superman.lock.json"), "utf8");
  const lock = JSON.parse(lockText) as { overlay: { repo: string } };
  expect(lock.overlay.repo).toBe("acme/skills");
  expect(lockText).not.toContain("r3dlex/superman");
});

test("init derives the lock overlay source from the canonical plugin manifest", async () => {
  const cwd = fixture();
  const releaseRoot = mkdtempSync(join(tmpdir(), "superman-release-root-"));
  directories.push(releaseRoot);
  writeFileSync(
    join(releaseRoot, "plugin.json"),
    JSON.stringify({ name: "superman", repository: "https://github.com/octo/overlay.git" }),
  );
  expect(await directInit(cwd, [], releaseRoot)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  const lock = JSON.parse(readFileSync(join(cwd, "superman.lock.json"), "utf8")) as { overlay: { repo: string } };
  expect(lock.overlay.repo).toBe("octo/overlay");
});

test.each<[string, string | undefined, string]>([
  ["missing plugin.json", undefined, "init: plugin.json is missing or unreadable:"],
  ["missing repository", JSON.stringify({ name: "superman" }), "init: plugin.json repository is missing"],
  [
    "malformed repository URL",
    JSON.stringify({ name: "superman", repository: "https://gitlab.com/octo/overlay" }),
    "init: plugin.json repository is not https://github.com/<owner>/<repo>: https://gitlab.com/octo/overlay",
  ],
])("init refuses a plugin manifest with %s before writing", async (_name, manifest, message) => {
  const cwd = fixture();
  const releaseRoot = mkdtempSync(join(tmpdir(), "superman-release-root-"));
  directories.push(releaseRoot);
  if (manifest !== undefined) writeFileSync(join(releaseRoot, "plugin.json"), manifest);
  const result = await directInit(cwd, [], releaseRoot);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain(message);
  expect(existsSync(join(cwd, "superman.config.json"))).toBe(false);
});

test("init preserves a matching skills block from the plugin-derived source", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const configPath = join(cwd, "superman.config.json");
  const adopted = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  adopted.skills = {
    pocock: ["implement", "tdd"],
    overlay: ["ship"],
    delivery: "plugin",
    catalog: { repo: pluginRepositorySource(), pocockSha: "a".repeat(40) },
    onDrift: "warn",
  };
  writeFileSync(configPath, `${JSON.stringify(adopted, null, 2)}\n`);
  expect((await init(cwd)).code).toBe(0);
  expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(adopted);
});

test("forge.requiredChecks are exactly the checks the generated workflow produces", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const config = JSON.parse(readFileSync(join(cwd, "superman.config.json"), "utf8")) as {
    forge: { requiredChecks: { workflow: string; job: string; app: string }[] };
  };
  const workflows = new Set(config.forge.requiredChecks.map((check) => check.workflow));
  expect([...workflows]).toEqual([".github/workflows/superman.yml"]);
  const workflow = readFileSync(join(cwd, ".github/workflows/superman.yml"), "utf8");
  expect(workflow).toContain("  gates:\n    name: ${{ matrix.check }}\n");
  const gatesJob = workflow.slice(workflow.indexOf("  gates:"), workflow.indexOf("  nightly:"));
  const produced = [...gatesJob.matchAll(/^ {10}- check: (".*")$/gmu)].map((match) => JSON.parse(match[1]) as string);
  expect(config.forge.requiredChecks.map((check) => check.job).sort()).toEqual(
    ["gates (macos-15)", "gates (ubuntu-24.04)", "gates (ubuntu-24.04-arm)"].sort(),
  );
  expect(produced.sort()).toEqual(config.forge.requiredChecks.map((check) => check.job).sort());
  expect(config.forge.requiredChecks.every((check) => check.app === "github-actions")).toBe(true);
});

test.each<[string, string[], string]>([
  [
    "the CI profile",
    ["--approver", "octo-approver", "--app-slug", "acme-agent"],
    "init: --ci-profile <path> is required",
  ],
  ["the approver", ["--ci-profile", "PROFILE", "--app-slug", "acme-agent"], "init: --approver <login> is required"],
  ["the App slug", ["--ci-profile", "PROFILE", "--approver", "octo-approver"], "init: --app-slug <slug> is required"],
  [
    "a valid approver",
    ["--ci-profile", "PROFILE", "--approver", "not a login", "--app-slug", "acme-agent"],
    "init: --approver is not a GitHub login: not a login",
  ],
  [
    "a valid App slug",
    ["--ci-profile", "PROFILE", "--approver", "octo-approver", "--app-slug", "acme_agent"],
    "init: --app-slug is not a GitHub App slug: acme_agent",
  ],
  [
    "a valid skills repo",
    [
      "--ci-profile",
      "PROFILE",
      "--approver",
      "octo-approver",
      "--app-slug",
      "acme-agent",
      "--skills-repo",
      "not-a-repo",
    ],
    "init: --skills-repo must be owner/name: not-a-repo",
  ],
])("init refuses without %s and writes nothing", async (_name, args, message) => {
  const cwd = fixture();
  const directory = mkdtempSync(join(tmpdir(), "superman-init-profile-"));
  directories.push(directory);
  writeFileSync(join(directory, "profile.json"), `${JSON.stringify(profile(), null, 2)}\n`);
  const argv = args.map((arg) => (arg === "PROFILE" ? join(directory, "profile.json") : arg));
  const previous = process.env.SUPERMAN_APP_ID;
  process.env.SUPERMAN_APP_ID = "123456";
  try {
    const result = await run(["init", ...argv], { cwd, host: nodeHost() });
    expect(result).toEqual({ code: 1, stdout: "", stderr: `${message}\n` });
  } finally {
    if (previous === undefined) delete process.env.SUPERMAN_APP_ID;
    else process.env.SUPERMAN_APP_ID = previous;
  }
  expect(existsSync(join(cwd, "superman.config.json"))).toBe(false);
});

test.each<[string, string[]]>([
  ["an unknown flag", ["--bogus"]],
  ["an unknown repo kind", ["--repo-kind", "rust"]],
  ["a flag without its value", ["--approver"]],
  ["an empty value", ["--why-adrs", ""]],
])("%s prints the usage and writes nothing", async (_name, args) => {
  const cwd = fixture();
  const previous = process.env.SUPERMAN_APP_ID;
  process.env.SUPERMAN_APP_ID = "123456";
  try {
    const result = await run(["init", ...withExternalProfileInputs([]), ...args], { cwd, host: nodeHost() });
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^usage: superman init --ci-profile <path> --approver <login> --app-slug <slug>/u);
  } finally {
    if (previous === undefined) delete process.env.SUPERMAN_APP_ID;
    else process.env.SUPERMAN_APP_ID = previous;
  }
  expect(existsSync(join(cwd, "superman.config.json"))).toBe(false);
});

test("the generated identity is not hard-coded in the init sources", () => {
  for (const file of [
    "commands/init.ts",
    "templates/agents.ts",
    "templates/ci.ts",
    "templates/config.ts",
    "templates/gen001.ts",
    "templates/identity.ts",
    "templates/lock.ts",
  ]) {
    const text = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    expect(text, file).not.toMatch(/r3dlex|br4vesirrobin/u);
  }
});

test("a semantically identical config with reordered keys is not a conflict", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const path = join(cwd, "superman.config.json");
  const config = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const reordered = Object.fromEntries(Object.entries(config).reverse());
  const text = `${JSON.stringify(reordered, null, 2)}\n`;
  writeFileSync(path, text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "reorder");
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(readFileSync(path, "utf8")).toBe(text);
  expect(git(cwd, "status", "--porcelain")).toBe("");
});

test("init compares the owned runtime config byte for byte, as the hook does", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const path = join(cwd, ".superman", "deno.json");
  const bytes = readFileSync(path, "utf8");
  const reordered = Object.fromEntries(Object.entries(JSON.parse(bytes) as Record<string, unknown>).reverse());
  writeFileSync(path, `${JSON.stringify(reordered, null, 2)}\n`);
  const refused = await init(cwd);
  expect(refused.code).toBe(1);
  expect(refused.stdout).toBe("");
  expect(refused.stderr).toContain("init: .superman/deno.json differs; rerun with --force\n");
  expect(refused.stderr).toContain("--- a/.superman/deno.json\n+++ b/.superman/deno.json\n");
  expect((await init(cwd, ["--force"])).code).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(bytes);
});

test("init writes every reviewed surface byte-stably", async () => {
  const cwd = fixture();
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  for (const file of [
    "superman.config.json",
    "superman.lock.json",
    ".archgate/adrs/GEN-001-adr-source.md",
    ".archgate/adrs/GEN-001-adr-source.rules.ts",
    ".superman/comment-baselines.json",
    "lefthook.yml",
    ".superman/runtime.json",
    ".superman/deno.json",
    ".superman/hooks/pre-commit",
    "AGENTS.md",
    "CODEOWNERS",
    ".npmrc",
    ".github/workflows/superman.yml",
  ]) {
    expect(existsSync(join(cwd, file)), file).toBe(true);
  }
  expect(git(cwd, "config", "--local", "--get", "core.hooksPath")).toBe(".superman/hooks");
  expect(readFileSync(join(cwd, "lefthook.yml"), "utf8")).toBe(
    [
      "min_version: 2.3.3",
      "no_auto_install: true",
      "assert_lefthook_installed: true",
      "pre-commit:",
      "  commands:",
      "    superman:",
      "      run: superman gate pre-commit",
      "      stage_fixed: false",
      "",
    ].join("\n"),
  );
  const hook = readFileSync(join(cwd, ".superman/hooks/pre-commit"), "utf8");
  expect(hook.startsWith("#!/usr/bin/env -S deno run")).toBe(true);
  expect(hook).toContain('"hook", "pre-commit"');
  expect(hook).not.toMatch(/lefthook\s+install|--reset-hooks-path|\{staged_files\}|\{all_files\}|sh -c/u);
  expect(JSON.parse(readFileSync(join(cwd, ".superman/runtime.json"), "utf8"))).toMatchObject({
    deno: { version: DENO_VERSION, channel: "stable" },
  });
  const agents = readFileSync(join(cwd, "AGENTS.md"), "utf8");
  expect(agents).toContain("<!-- superman:start -->");
  expect(agents.trimEnd().split("\n").length).toBeLessThanOrEqual(25);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(git(cwd, "status", "--porcelain")).toBe("");
});

test("a hand-edited AGENTS block exits 1 with a diff and --force restores it", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  const path = join(cwd, "AGENTS.md");
  const bytes = readFileSync(path, "utf8");
  writeFileSync(path, bytes.replace("Run `superman gate pre-commit` on every commit", "Run something else"));
  const refused = await init(cwd);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("init: AGENTS.md differs; rerun with --force");
  expect(refused.stderr).toContain("--- a/AGENTS.md");
  expect(refused.stderr).toContain("+++ b/AGENTS.md");
  expect(refused.stderr).toContain("+Run `superman gate pre-commit` on every commit");
  expect((await init(cwd, ["--force"])).code).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(bytes);
  expect(git(cwd, "status", "--porcelain")).toBe("");
});

test("user content after the AGENTS block survives re-init byte for byte", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const path = join(cwd, "AGENTS.md");
  const edited = `${readFileSync(path, "utf8")}\n## My section\n\nmine\n`;
  writeFileSync(path, edited);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(readFileSync(path, "utf8")).toBe(edited);
  expect((await init(cwd, ["--force"])).code).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(edited);
  expect(git(cwd, "status", "--porcelain")).toBe("");
});

test("an end marker before the block does not end it", async () => {
  const cwd = fixture();
  const path = join(cwd, "AGENTS.md");
  writeFileSync(path, "# Mine\n\nWe write `<!-- superman:end -->` to close the block.\n");
  expect((await init(cwd, ["--force"])).code).toBe(0);
  const bytes = readFileSync(path, "utf8");
  expect(
    bytes.startsWith("# Mine\n\nWe write `<!-- superman:end -->` to close the block.\n\n<!-- superman:start -->"),
  ).toBe(true);
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(readFileSync(path, "utf8")).toBe(bytes);
});

test("the block is appended after a blank line, or is the whole of an empty AGENTS.md", async () => {
  const unterminated = fixture();
  writeFileSync(join(unterminated, "AGENTS.md"), "# Mine");
  expect((await init(unterminated, ["--force"])).code).toBe(0);
  expect(readFileSync(join(unterminated, "AGENTS.md"), "utf8").startsWith("# Mine\n\n<!-- superman:start -->\n")).toBe(
    true,
  );
  const empty = fixture();
  writeFileSync(join(empty, "AGENTS.md"), "");
  expect((await init(empty, ["--force"])).code).toBe(0);
  expect(readFileSync(join(empty, "AGENTS.md"), "utf8").startsWith("<!-- superman:start -->\n## Superman\n")).toBe(
    true,
  );
});

test("a start marker without an end marker is refused, even with --force", async () => {
  const cwd = fixture();
  const path = join(cwd, "AGENTS.md");
  const text = "# Mine\n\n<!-- superman:start -->\nmy own notes\n";
  writeFileSync(path, text);
  const message =
    "init: AGENTS.md has <!-- superman:start --> without a later <!-- superman:end -->; fix the markers\n";
  expect(await init(cwd)).toEqual({ code: 1, stdout: "", stderr: message });
  expect(await init(cwd, ["--force"])).toEqual({ code: 1, stdout: "", stderr: message });
  expect(readFileSync(path, "utf8")).toBe(text);
  expect(existsSync(join(cwd, "superman.config.json"))).toBe(false);
});

test("a CRLF AGENTS.md keeps its line endings and re-init is byte-stable", async () => {
  const cwd = fixture();
  const path = join(cwd, "AGENTS.md");
  writeFileSync(path, "# Mine\r\n\r\nnotes\r\n");
  expect((await init(cwd, ["--force"])).code).toBe(0);
  const bytes = readFileSync(path, "utf8");
  expect(bytes.startsWith("# Mine\r\n\r\nnotes\r\n\r\n<!-- superman:start -->\r\n")).toBe(true);
  expect(bytes.replaceAll("\r\n", "")).not.toContain("\n");
  writeFileSync(path, `${bytes}\r\n## After\r\n`);
  const edited = readFileSync(path, "utf8");
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect((await init(cwd, ["--force"])).code).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(edited);
});

test("an existing hook manager is refused without writing or replacing it", async () => {
  const cwd = fixture();
  mkdirSync(join(cwd, ".husky"), { recursive: true });
  writeFileSync(join(cwd, ".husky", "pre-commit"), "#!/bin/sh\nexit 0\n");
  const refused = await init(cwd);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toBe("init: conflicting hook manager: .husky\n");
  expect(existsSync(join(cwd, "superman.config.json"))).toBe(false);
  expect(readFileSync(join(cwd, ".husky", "pre-commit"), "utf8")).toBe("#!/bin/sh\nexit 0\n");
});

test("a foreign repo-local hooksPath is refused and never reset", async () => {
  const cwd = fixture();
  git(cwd, "config", "extensions.worktreeConfig", "true");
  git(cwd, "config", "--local", "core.hooksPath", ".git/hooks");
  const refused = await init(cwd);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("core.hooksPath is .git/hooks");
  expect(git(cwd, "config", "--local", "--get", "core.hooksPath")).toBe(".git/hooks");
});

test("a global hooksPath is refused without changing global Git config", async () => {
  const cwd = fixture();
  const global = join(cwd, "global.gitconfig");
  process.env.GIT_CONFIG_GLOBAL = global;
  writeFileSync(global, "");
  git(cwd, "config", "--global", "core.hooksPath", "/tmp/foreign-hooks");
  const refused = await init(cwd);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("global core.hooksPath is /tmp/foreign-hooks");
  expect(git(cwd, "config", "--global", "--get", "core.hooksPath")).toBe("/tmp/foreign-hooks");
});

test("init spawns only its read-only Git queries and the one repo-local hooksPath write", async () => {
  const cwd = fixture();
  const calls: string[] = [];
  expect((await init(cwd, [], calls)).code).toBe(0);
  expect(calls).toEqual([
    "git rev-parse --show-toplevel",
    "git rev-parse --git-path hooks",
    "git config --global --get core.hooksPath",
    "git config --local --get core.hooksPath",
    "git config --worktree --get core.hooksPath",
    "git config --local --get core.hooksPath",
    "git config --worktree --get core.hooksPath",
    "git rev-parse --path-format=absolute --git-dir --git-common-dir",
    "git config --local core.hooksPath .superman/hooks",
  ]);
});

test("init --force spawns the same read-only Git queries and one repo-local hooksPath write as init without it", async () => {
  const cwd = fixture();
  const calls: string[] = [];
  expect((await init(cwd, ["--force"], calls)).code).toBe(0);
  expect(calls).toEqual([
    "git rev-parse --show-toplevel",
    "git rev-parse --git-path hooks",
    "git config --global --get core.hooksPath",
    "git config --local --get core.hooksPath",
    "git config --worktree --get core.hooksPath",
    "git config --local --get core.hooksPath",
    "git config --worktree --get core.hooksPath",
    "git rev-parse --path-format=absolute --git-dir --git-common-dir",
    "git config --local core.hooksPath .superman/hooks",
  ]);
});

test("a linked worktree leaves the shared core.hooksPath unchanged and says hooks are off", async () => {
  const cwd = fixture();
  const worktree = join(cwd, "..", `superman-wt-${Date.now()}`);
  directories.push(worktree);
  git(cwd, "worktree", "add", "-q", "-b", "side", worktree);
  const result = await init(worktree);
  expect(result).toEqual({
    code: 1,
    stdout: "",
    stderr:
      "init: linked worktree: the shared core.hooksPath is left unchanged, so the pre-commit hook is not enabled; run init in the main worktree\n",
  });
  expect(() => git(cwd, "config", "--local", "--get", "core.hooksPath")).toThrow();
  expect(existsSync(join(worktree, ".superman", "hooks", "pre-commit"))).toBe(true);
});

test("a linked worktree is told apart from a subdirectory of the main worktree", async () => {
  const cwd = fixture();
  mkdirSync(join(cwd, "sub"), { recursive: true });
  const worktree = join(cwd, "..", `superman-wt-sub-${Date.now()}`);
  directories.push(worktree);
  git(cwd, "worktree", "add", "-q", "-b", "side-sub", worktree);
  mkdirSync(join(worktree, "sub"), { recursive: true });
  expect(await isLinkedWorktree(cwd, nodeHost())).toBe(false);
  expect(await isLinkedWorktree(join(cwd, "sub"), nodeHost())).toBe(false);
  expect(await isLinkedWorktree(worktree, nodeHost())).toBe(true);
  expect(await isLinkedWorktree(join(worktree, "sub"), nodeHost())).toBe(true);
  const outside = mkdtempSync(join(tmpdir(), "superman-not-git-"));
  directories.push(outside);
  expect(await isLinkedWorktree(outside, nodeHost())).toBe(false);
});

test("init from a subdirectory writes at the repository root", async () => {
  const cwd = fixture();
  mkdirSync(join(cwd, "pkg", "nested"), { recursive: true });
  const result = await init(join(cwd, "pkg", "nested"));
  expect(result.code, result.stderr).toBe(0);
  expect(existsSync(join(cwd, "superman.config.json"))).toBe(true);
  expect(existsSync(join(cwd, ".superman", "hooks", "pre-commit"))).toBe(true);
  expect(existsSync(join(cwd, "pkg", "nested", "superman.config.json"))).toBe(false);
  expect(existsSync(join(cwd, "pkg", "nested", "AGENTS.md"))).toBe(false);
});

test("a native pre-commit hook is refused from a subdirectory and a linked worktree", async () => {
  const cwd = fixture();
  writeFileSync(join(cwd, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  mkdirSync(join(cwd, "sub"), { recursive: true });
  const fromSub = await init(join(cwd, "sub"));
  expect(fromSub.code).toBe(1);
  expect(fromSub.stderr).toContain("conflicting hook manager");

  const worktree = join(cwd, "..", `superman-wt-native-${Date.now()}`);
  directories.push(worktree);
  git(cwd, "worktree", "add", "-q", "-b", "side-native", worktree);
  const fromWorktree = await init(worktree);
  expect(fromWorktree.code).toBe(1);
  expect(fromWorktree.stderr).toContain("conflicting hook manager");
  expect(fromWorktree.stderr).toContain("hooks/pre-commit");
  expect(existsSync(join(worktree, "superman.config.json"))).toBe(false);
  expect(readFileSync(join(cwd, ".git", "hooks", "pre-commit"), "utf8")).toBe("#!/bin/sh\nexit 0\n");
});

test("a worktree-scoped core.hooksPath is refused, not silently overridden", async () => {
  const cwd = fixture();
  git(cwd, "config", "extensions.worktreeConfig", "true");
  git(cwd, "config", "--worktree", "core.hooksPath", ".husky");
  const result = await init(cwd);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("worktree core.hooksPath is .husky");
  expect(() => git(cwd, "config", "--local", "--get", "core.hooksPath")).toThrow();
});

test("polyglot writes the configured paths and leaves the gates to the user", async () => {
  const cwd = fixture();
  const result = await init(cwd, [
    "--repo-kind",
    "polyglot",
    "--why-adrs",
    "docs/architecture/adr",
    "--glossary",
    "CONTEXT.md",
  ]);
  expect(result.code).toBe(0);
  const path = join(cwd, "superman.config.json");
  const config = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  expect(config.paths).toMatchObject({ whyAdrs: "docs/architecture/adr", glossary: "CONTEXT.md" });
  expect((config.gates as Record<string, unknown>).typecheck).toEqual([]);
  const doctor = await run(["doctor"], { cwd, host: nodeHost() });
  expect(doctor.code).toBe(2);
  expect(doctor.stderr).toContain("/gates/typecheck");
  (config.gates as Record<string, unknown>).typecheck = ["mix", "compile", "--warnings-as-errors"];
  (config.gates as Record<string, unknown>).lint = ["mix", "format", "--check-formatted"];
  (config.gates as Record<string, unknown>).test = ["mix", "test"];
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  const rerun = await init(cwd, [
    "--repo-kind",
    "polyglot",
    "--why-adrs",
    "docs/architecture/adr",
    "--glossary",
    "CONTEXT.md",
  ]);
  expect(rerun.code, rerun.stderr).toBe(0);
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
    gates: { typecheck: ["mix", "compile", "--warnings-as-errors"] },
  });
});

test("a CI profile with missing facts is refused and writes no workflow", async () => {
  const cwd = fixture();
  const path = join(cwd, "profile.json");
  writeFileSync(path, `${JSON.stringify({ owner: "r3dlex" }, null, 2)}\n`);
  const result = await init(cwd, ["--ci-profile", "profile.json"]);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("ci profile: version must be 1");
  expect(result.stderr).toContain("ci profile: repository is required");
  expect(result.stderr).toContain("ci profile: exactly the three native platform profiles are required");
  expect(existsSync(join(cwd, ".github", "workflows", "superman.yml"))).toBe(false);
});

test("a resolved profile renders the reviewed self-hosted workflow and preserves it", async () => {
  const cwd = fixture();
  writeFileSync(join(cwd, "profile.json"), `${JSON.stringify(profile(), null, 2)}\n`);
  expect((await init(cwd, ["--ci-profile", "profile.json"])).code).toBe(0);
  const path = join(cwd, ".github", "workflows", "superman.yml");
  const workflow = readFileSync(path, "utf8");
  expect(workflow).toContain("    if: github.event_name != 'schedule'\n");
  expect(workflow).toContain(
    "    runs-on:\n      group: ${{ matrix.runnerGroup }}\n      labels: ${{ matrix.runsOn }}\n",
  );
  expect(workflow).toContain('"self-hosted"');
  expect(workflow).toContain("superman gate ci");
  expect(workflow).toContain("superman gate nightly");
  expect(workflow).toContain("schedule:");
  expect(workflow).toContain("persist-credentials: false");
  expect(workflow).not.toContain("runs-on: ubuntu-latest");
  expect(workflow).not.toContain("runs-on: macos-15");
  expect(workflow).not.toContain("runs-on: windows-latest");
  expect(workflow).not.toContain("continue-on-error");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  expect((await init(cwd, ["--ci-profile", "profile.json"])).code).toBe(0);
  expect(git(cwd, "status", "--porcelain")).toBe("");
  writeFileSync(path, `${workflow}\n# hand edit\n`);
  const refused = await init(cwd, ["--ci-profile", "profile.json"]);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("init: .github/workflows/superman.yml differs; rerun with --force");
  expect((await init(cwd, ["--ci-profile", "profile.json", "--force"])).code).toBe(0);
  expect(git(cwd, "status", "--porcelain")).toBe("");
});

test("the generated Deno hook runs under real Deno and delegates to the resolved launcher", () => {
  const cwd = fixture();
  return init(cwd).then((result) => {
    expect(result.code).toBe(0);
    const marker = join(cwd, "hook-ran.txt");
    writeFileSync(
      join(cwd, "node_modules", ".bin", "superman"),
      `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\nprocess.exit(0);\n`,
      { mode: 0o755 },
    );
    const deno = process.env.SUPERMAN_DENO_BIN ?? "deno";
    const env = {
      ...process.env,
      PATH: `${join(cwd, "node_modules", ".bin")}:${join(deno, "..")}:${process.env.PATH ?? ""}`,
    };
    execFileSync(join(cwd, ".superman", "hooks", "pre-commit"), [], { cwd, env, timeout: 30_000 });
    expect(readFileSync(marker, "utf8")).toBe("ran");
  });
});
