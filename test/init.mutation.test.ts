import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import { lockTemplate } from "../src/templates/lock.ts";
import { DENO_VERSION } from "../src/templates/runtime.ts";
import { nodeHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

type FakeRoute = { stdout?: string; stderr?: string; code?: number; missing?: boolean };

function strictSequentialGitHost(routes: Record<string, FakeRoute | FakeRoute[]>): ExecHost {
  const seen = new Map<string, number>();
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly route: FakeRoute;
    constructor(program: string, options: { args: string[] }) {
      const key = `${program} ${options.args.join(" ")}`;
      const value = routes[key];
      if (!value) throw Object.assign(new Error(`unexpected spawn ${key}`), { name: "NotFound" });
      const count = seen.get(key) ?? 0;
      seen.set(key, count + 1);
      const route = Array.isArray(value) ? (value[count] ?? value[value.length - 1]) : value;
      if (route.missing) throw Object.assign(new Error(`missing ${program}`), { name: "NotFound" });
      this.route = route;
    }
    spawn() {
      return {
        pid: 1,
        stdout: stream(this.route.stdout ?? ""),
        stderr: stream(this.route.stderr ?? ""),
        status: Promise.resolve({ code: this.route.code ?? 0, signal: null }),
        kill() {},
      };
    }
  }
  return { Command: FakeCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" };
}

function fixture(): string {
  const directory = initRepo("superman-init-mut-");
  directories.push(directory);
  writeFileSync(join(directory, ".gitignore"), "node_modules\n");
  mkdirSync(join(directory, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(directory, "node_modules", ".bin", "superman"), "#!/usr/bin/env node\nprocess.exit(0);\n", {
    mode: 0o755,
  });
  return directory;
}

function profilePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-init-mut-profile-"));
  directories.push(directory);
  const tools = { ...(JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools, deno: DENO_VERSION };
  const platform = (id: string, os: string, arch: string, labels: string[]) => ({
    id,
    check: `gates (${id})`,
    os,
    arch,
    runsOn: ["self-hosted", ...labels],
    runnerGroup: "acme/default",
    access: "public-pr-read-only",
    nativeInventory: { recordedAt: "2026-11-30", host: `runner-${id}`, tools },
    tools,
  });
  const profile = {
    version: 1,
    repository: "acme/widgets",
    scheduleCron: "17 3 * * *",
    actions: { checkout: "a".repeat(40) },
    profiles: [
      platform("macos-arm64", "macos", "arm64", ["macOS", "ARM64"]),
      platform("linux-x64", "linux", "x64", ["Linux", "X64"]),
      platform("linux-arm64", "linux", "arm64", ["Linux", "ARM64"]),
    ],
  };
  const path = join(directory, "profile.json");
  writeFileSync(path, `${JSON.stringify(profile, null, 2)}\n`);
  return path;
}

async function initRaw(
  cwd: string,
  args: string[],
  host: ExecHost,
): Promise<{ code: 0 | 1 | 2; stdout: string; stderr: string }> {
  const previous = process.env.SUPERMAN_APP_ID;
  process.env.SUPERMAN_APP_ID = "123456";
  try {
    return await run(["init", ...args], { cwd, host });
  } finally {
    if (previous === undefined) delete process.env.SUPERMAN_APP_ID;
    else process.env.SUPERMAN_APP_ID = previous;
  }
}

async function init(cwd: string, args: string[] = [], record?: string[]) {
  const argv: string[] = [];
  if (!args.includes("--ci-profile")) argv.push("--ci-profile", profilePath());
  if (!args.includes("--approver")) argv.push("--approver", "octo-approver");
  if (!args.includes("--app-slug")) argv.push("--app-slug", "acme-agent");
  return initRaw(cwd, [...argv, ...args], nodeHost(record));
}

test("a hand-edited gate in a ts config is a conflict", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  const path = join(cwd, "superman.config.json");
  const config = JSON.parse(readFileSync(path, "utf8")) as { gates: { typecheck: string[] } };
  config.gates.typecheck = ["echo", "changed"];
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  const refused = await init(cwd);
  expect(refused.code).toBe(1);
  expect(refused.stdout).toBe("");
  expect(refused.stderr).toContain("init: superman.config.json differs; rerun with --force\n");
  expect(refused.stderr).toContain("--- a/superman.config.json\n+++ b/superman.config.json\n");
});

test("--force restores a hand-edited gate in a ts config", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const path = join(cwd, "superman.config.json");
  const config = JSON.parse(readFileSync(path, "utf8")) as { gates: { typecheck: string[] } };
  config.gates.typecheck = ["echo", "changed"];
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  expect((await init(cwd, ["--force"])).code).toBe(0);
  const after = JSON.parse(readFileSync(path, "utf8")) as { gates: { typecheck: string[] } };
  expect(after.gates.typecheck).toEqual(["pnpm", "exec", "tsrs", "--noEmit"]);
});

test("--force preserves a polyglot repo's user-owned gates", async () => {
  const cwd = fixture();
  expect((await init(cwd, ["--repo-kind", "polyglot"])).code).toBe(0);
  const path = join(cwd, "superman.config.json");
  const config = JSON.parse(readFileSync(path, "utf8")) as { gates: { typecheck: string[]; lint: string[] } };
  config.gates.typecheck = ["mix", "compile"];
  config.gates.lint = ["mix", "format"];
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  expect((await init(cwd, ["--repo-kind", "polyglot", "--force"])).code).toBe(0);
  const after = JSON.parse(readFileSync(path, "utf8")) as { gates: { typecheck: string[]; lint: string[] } };
  expect(after.gates.typecheck).toEqual(["mix", "compile"]);
  expect(after.gates.lint).toEqual(["mix", "format"]);
});

test("--force replaces a broken polyglot config with the generated one", async () => {
  const cwd = fixture();
  expect((await init(cwd, ["--repo-kind", "polyglot"])).code).toBe(0);
  writeFileSync(join(cwd, "superman.config.json"), "{ not json");
  expect((await init(cwd, ["--repo-kind", "polyglot", "--force"])).code).toBe(0);
  const after = JSON.parse(readFileSync(join(cwd, "superman.config.json"), "utf8")) as {
    gates: { typecheck: unknown[] };
  };
  expect(after.gates.typecheck).toEqual([]);
});

test("polyglot init without --force refuses an existing config missing gates or containing a JSON array as differing", async () => {
  const cwd = fixture();
  expect((await init(cwd, ["--repo-kind", "polyglot"])).code).toBe(0);
  const path = join(cwd, "superman.config.json");
  const full = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  delete full.gates;
  writeFileSync(path, `${JSON.stringify(full, null, 2)}\n`);
  const refused = await init(cwd, ["--repo-kind", "polyglot"]);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("init: superman.config.json differs; rerun with --force");

  writeFileSync(path, "[]");
  const refusedArray = await init(cwd, ["--repo-kind", "polyglot"]);
  expect(refusedArray.code).toBe(1);
  expect(refusedArray.stderr).toContain("init: superman.config.json differs; rerun with --force");
});

test("polyglot init --force restores default gates when existing config is {}, [], or has a non-object gates field", async () => {
  const cwd = fixture();
  expect((await init(cwd, ["--repo-kind", "polyglot"])).code).toBe(0);
  const path = join(cwd, "superman.config.json");
  for (const broken of ["{}", "[]", '{"gates":null}', '{"gates":42}']) {
    writeFileSync(path, broken);
    expect((await init(cwd, ["--repo-kind", "polyglot", "--force"])).code, broken).toBe(0);
    const after = JSON.parse(readFileSync(path, "utf8")) as { gates?: { typecheck?: unknown[] } };
    expect(after.gates, broken).toBeDefined();
    expect(after.gates?.typecheck, broken).toEqual([]);
  }
});

test("a hand-edited invalid config is refused as differing", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  writeFileSync(join(cwd, "superman.config.json"), "{ not json");
  const refused = await init(cwd);
  expect(refused.code).toBe(1);
  expect(refused.stdout).toBe("");
  expect(refused.stderr).toContain("init: superman.config.json differs; rerun with --force\n");
  expect(refused.stderr).toContain("--- a/superman.config.json\n+++ b/superman.config.json\n");
});

test("a missing ci-profile is reported as unreadable", async () => {
  const cwd = fixture();
  const result = await initRaw(
    cwd,
    ["--ci-profile", join(cwd, "missing.json"), "--approver", "octo-approver", "--app-slug", "acme-agent"],
    nodeHost(),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("init: cannot read ci profile");
});

test("a ci-profile that is not JSON is refused", async () => {
  const cwd = fixture();
  const directory = mkdtempSync(join(tmpdir(), "superman-init-mut-profile-"));
  directories.push(directory);
  const path = join(directory, "profile.json");
  writeFileSync(path, "{ not json");
  const result = await initRaw(
    cwd,
    ["--ci-profile", path, "--approver", "octo-approver", "--app-slug", "acme-agent"],
    nodeHost(),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toBe(`init: ci profile is not JSON: ${path}\n`);
});

test("a global hooksPath equal to the reviewed path is accepted", async () => {
  const cwd = fixture();
  const global = join(cwd, "global.gitconfig");
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = global;
  try {
    writeFileSync(global, "");
    git(cwd, "config", "--global", "core.hooksPath", ".superman/hooks");
    expect((await init(cwd)).code).toBe(0);
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
  }
});

test("a worktree hooksPath equal to the reviewed path is accepted", async () => {
  const cwd = fixture();
  git(cwd, "config", "extensions.worktreeConfig", "true");
  git(cwd, "config", "--worktree", "core.hooksPath", ".superman/hooks");
  expect((await init(cwd)).code).toBe(0);
});

test("a repo-local hooksPath equal to the reviewed path is accepted", async () => {
  const cwd = fixture();
  git(cwd, "config", "--local", "core.hooksPath", ".superman/hooks");
  expect((await init(cwd)).code).toBe(0);
});

test("--force leaves an identical pre-existing hook file at its own mode", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const hook = join(cwd, ".superman", "hooks", "pre-commit");
  chmodSync(hook, 0o644);
  expect((await init(cwd, ["--force"])).code).toBe(0);
  expect(statSync(hook).mode & 0o777).toBe(0o644);
});

test("re-init does not rewrite the already-set hooksPath", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  const calls: string[] = [];
  expect((await init(cwd, [], calls)).code).toBe(0);
  expect(calls).not.toContain("git config --local core.hooksPath .superman/hooks");
});

test("an unknown flag with a value still prints the usage", async () => {
  const cwd = fixture();
  const result = await initRaw(
    cwd,
    ["--bogus", "zap", "--ci-profile", profilePath(), "--approver", "octo-approver", "--app-slug", "acme-agent"],
    nodeHost(),
  );
  expect(result.code).toBe(2);
  expect(result.stderr).toMatch(/^usage: superman init /u);
});

test("an explicit ts repo kind is accepted", async () => {
  const cwd = fixture();
  expect((await init(cwd, ["--repo-kind", "ts"])).code).toBe(0);
});

test("a failed show-toplevel is reported as not a Git repository", async () => {
  const cwd = fixture();
  const host = strictSequentialGitHost({
    "git rev-parse --show-toplevel": { code: 1, stdout: "" },
  });
  const result = await initRaw(
    cwd,
    ["--ci-profile", "p", "--approver", "octo-approver", "--app-slug", "acme-agent"],
    host,
  );
  expect(result).toEqual({ code: 2, stdout: "", stderr: "init: not a Git repository\n" });
});

test("an empty repository root is refused", async () => {
  const cwd = fixture();
  const host = strictSequentialGitHost({
    "git rev-parse --show-toplevel": { code: 0, stdout: "" },
  });
  const result = await initRaw(
    cwd,
    ["--ci-profile", "missing.json", "--approver", "octo-approver", "--app-slug", "acme-agent"],
    host,
  );
  expect(result).toEqual({
    code: 2,
    stdout: "",
    stderr: "init: the repository root is empty or contains a line break\n",
  });
});

test("a repository root with a line break is refused before anything is written", async () => {
  const cwd = fixture();
  const host = strictSequentialGitHost({
    "git rev-parse --show-toplevel": { code: 0, stdout: "a\nb\n" },
  });
  const result = await initRaw(
    cwd,
    ["--ci-profile", "missing.json", "--approver", "octo-approver", "--app-slug", "acme-agent"],
    host,
  );
  expect(result).toEqual({
    code: 2,
    stdout: "",
    stderr: "init: the repository root is empty or contains a line break\n",
  });
});

test("a failing --git-path hooks probe is not a conflict", async () => {
  const cwd = fixture();
  writeFileSync(join(cwd, "pre-commit"), "#!/bin/sh\nexit 0\n");
  const root = cwd;
  const host = strictSequentialGitHost({
    "git rev-parse --show-toplevel": { code: 0, stdout: root },
    "git rev-parse --git-path hooks": { code: 1, stdout: "" },
    "git config --global --get core.hooksPath": { code: 1, stdout: "" },
    "git config --local --get core.hooksPath": { code: 1, stdout: "" },
    "git config --worktree --get core.hooksPath": { code: 1, stdout: "" },
    "git rev-parse --path-format=absolute --git-dir --git-common-dir": { code: 0, stdout: `${root}\n${root}` },
    "git config --local core.hooksPath .superman/hooks": { code: 0, stdout: "" },
  });
  const result = await initRaw(
    cwd,
    ["--ci-profile", profilePath(), "--approver", "octo-approver", "--app-slug", "acme-agent"],
    host,
  );
  expect(result.code).toBe(0);
});

test("a failing hooksPath write is refused", async () => {
  const cwd = fixture();
  const root = cwd;
  const host = strictSequentialGitHost({
    "git rev-parse --show-toplevel": { code: 0, stdout: root },
    "git rev-parse --git-path hooks": { code: 0, stdout: ".git/hooks" },
    "git config --global --get core.hooksPath": { code: 1, stdout: "" },
    "git config --local --get core.hooksPath": { code: 1, stdout: "" },
    "git config --worktree --get core.hooksPath": { code: 1, stdout: "" },
    "git rev-parse --path-format=absolute --git-dir --git-common-dir": { code: 0, stdout: `${root}\n${root}` },
    "git config --local core.hooksPath .superman/hooks": { code: 1, stdout: "" },
  });
  const result = await initRaw(
    cwd,
    ["--ci-profile", profilePath(), "--approver", "octo-approver", "--app-slug", "acme-agent"],
    host,
  );
  expect(result).toEqual({ code: 1, stdout: "", stderr: "init: cannot set the repo-local core.hooksPath\n" });
});

test("a worktree hooksPath that appears between the two reads takes precedence", async () => {
  const cwd = fixture();
  const root = cwd;
  const host = strictSequentialGitHost({
    "git rev-parse --show-toplevel": { code: 0, stdout: root },
    "git rev-parse --git-path hooks": { code: 0, stdout: ".git/hooks" },
    "git config --global --get core.hooksPath": { code: 1, stdout: "" },
    "git config --local --get core.hooksPath": { code: 1, stdout: "" },
    "git config --worktree --get core.hooksPath": [
      { code: 1, stdout: "" },
      { code: 0, stdout: ".husky" },
    ],
    "git rev-parse --path-format=absolute --git-dir --git-common-dir": { code: 0, stdout: `${root}\n${root}` },
    "git config --local core.hooksPath .superman/hooks": { code: 0, stdout: "" },
  });
  const result = await initRaw(
    cwd,
    ["--ci-profile", profilePath(), "--approver", "octo-approver", "--app-slug", "acme-agent"],
    host,
  );
  expect(result).toEqual({
    code: 1,
    stdout: "",
    stderr: "init: cannot set the repo-local core.hooksPath; a worktree-scoped value takes precedence\n",
  });
});

test("re-init skips writing hooksPath when local is already set and worktree config is absent", async () => {
  const cwd = fixture();
  const root = cwd;
  const host = strictSequentialGitHost({
    "git rev-parse --show-toplevel": { code: 0, stdout: root },
    "git rev-parse --git-path hooks": { code: 0, stdout: ".superman/hooks" },
    "git config --global --get core.hooksPath": { code: 1, stdout: "" },
    "git config --local --get core.hooksPath": { code: 0, stdout: ".superman/hooks\n" },
    "git config --worktree --get core.hooksPath": { code: 1, stdout: "" },
  });
  const result = await initRaw(
    cwd,
    ["--ci-profile", profilePath(), "--approver", "octo-approver", "--app-slug", "acme-agent"],
    host,
  );
  expect(result).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
});

test("an unwritable generated file path fails closed with exit 2", async () => {
  const cwd = fixture();
  mkdirSync(join(cwd, ".npmrc"));
  const result = await initRaw(
    cwd,
    ["--force", "--ci-profile", profilePath(), "--approver", "octo-approver", "--app-slug", "acme-agent"],
    nodeHost(),
  );
  expect(result).toEqual({ code: 2, stdout: "", stderr: "init: cannot write .npmrc\n" });
});

test("re-init preserves enabled: false or enabled: true with only N/A engine entries byte-stably in ts and polyglot configs", async () => {
  for (const enabled of [false, true] as const) {
    for (const repoKind of ["ts", "polyglot"] as const) {
      const label = `enabled=${String(enabled)}/${repoKind}`;
      const cwd = fixture();
      const args = repoKind === "polyglot" ? ["--repo-kind", "polyglot"] : [];
      expect((await init(cwd, args)).code, label).toBe(0);
      const configPath = join(cwd, "superman.config.json");
      const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { gates: Record<string, unknown> };
      if (repoKind === "polyglot") {
        parsed.gates.typecheck = ["pytest"];
        parsed.gates.lint = ["ruff", "check"];
        parsed.gates.test = ["pytest"];
      }
      parsed.gates.mutation = {
        enabled,
        engines: [{ language: repoKind === "ts" ? "ts" : "python", status: "n/a", reason: "declared unmeasured" }],
      };
      const before = `${JSON.stringify(parsed, null, 2)}\n`;
      writeFileSync(configPath, before);
      const rerun = await init(cwd, args);
      expect(rerun, label).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
      expect(readFileSync(configPath, "utf8"), label).toBe(before);
      expect(existsSync(join(cwd, ".superman", "ci", "mutation-delegations.json")), label).toBe(false);
    }
  }
});

test("re-init refuses enabled: false with an active engine or empty engines and enabled: true with empty engines", async () => {
  const cases = [
    {
      label: "enabled false with active engine",
      mutation: {
        enabled: false,
        engines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
      },
    },
    {
      label: "enabled false with empty engines",
      mutation: {
        enabled: false,
        engines: [],
      },
    },
    {
      label: "enabled true with empty engines",
      mutation: {
        enabled: true,
        engines: [],
      },
    },
  ];
  for (const item of cases) {
    const cwd = fixture();
    expect((await init(cwd)).code, item.label).toBe(0);
    const configPath = join(cwd, "superman.config.json");
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { gates: Record<string, unknown> };
    parsed.gates.mutation = item.mutation;
    writeFileSync(configPath, `${JSON.stringify(parsed, null, 2)}\n`);
    const refused = await init(cwd);
    expect(refused.code, item.label).toBe(1);
    expect(refused.stderr, item.label).toContain("init: superman.config.json differs; rerun with --force");
  }

  const polyCwd = fixture();
  expect((await init(polyCwd, ["--repo-kind", "polyglot"])).code).toBe(0);
  const polyConfigPath = join(polyCwd, "superman.config.json");
  const polyParsed = JSON.parse(readFileSync(polyConfigPath, "utf8")) as { gates: Record<string, unknown> };
  polyParsed.gates.mutation = {
    enabled: false,
    engines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
  };
  writeFileSync(polyConfigPath, `${JSON.stringify(polyParsed, null, 2)}\n`);
  expect((await init(polyCwd, ["--repo-kind", "polyglot", "--force"])).code).toBe(0);
  const polyRestored = JSON.parse(readFileSync(polyConfigPath, "utf8")) as { gates: Record<string, unknown> };
  expect(polyRestored.gates.mutation).toBeUndefined();
});
