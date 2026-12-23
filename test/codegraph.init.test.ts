import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import { CODEGRAPH_OPT_OUT_ENV, inspectHostMcpConfig } from "../src/codegraph.ts";
import type { Harness } from "../src/harness.ts";
import { CODEGRAPH_PIN } from "../src/policy/defaults.ts";
import { readSchema, validateSchema } from "../src/schema.ts";
import { lockTemplate } from "../src/templates/lock.ts";
import { DENO_VERSION } from "../src/templates/runtime.ts";
import { nodeHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function createRepo(withGitignore = false): string {
  const dir = initRepo("superman-cg-init-");
  directories.push(dir);
  if (withGitignore) writeFileSync(join(dir, ".gitignore"), "node_modules\n");
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(dir, "node_modules", ".bin", "superman"), "#!/usr/bin/env node\nprocess.exit(0);\n", {
    mode: 0o755,
  });
  return dir;
}

function createProfile(): string {
  const dir = mkdtempSync(join(tmpdir(), "superman-cg-profile-"));
  directories.push(dir);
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
  const path = join(dir, "profile.json");
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        version: 1,
        repository: "acme/widgets",
        scheduleCron: "17 3 * * *",
        actions: { checkout: "a".repeat(40) },
        profiles: [
          platform("macos-arm64", "macos", "arm64", ["macOS", "ARM64"]),
          platform("linux-x64", "linux", "x64", ["Linux", "X64"]),
          platform("linux-arm64", "linux", "arm64", ["Linux", "ARM64"]),
        ],
      },
      null,
      2,
    )}\n`,
  );
  return path;
}

async function runInit(cwd: string, args: string[] = [], record?: string[]) {
  return run(
    ["init", ...args, "--ci-profile", createProfile(), "--approver", "octo-approver", "--app-slug", "acme-agent"],
    {
      cwd,
      host: nodeHost(record),
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        SUPERMAN_APP_ID: "123456",
      },
    },
  );
}

describe("Ticket 31 — superman init CodeGraph wiring", () => {
  test("omitting --codegraph-harness leaves all host MCP configs, .gitignore, and lock codegraph pin untouched", async () => {
    const cwd = createRepo(true);
    const beforeIgnore = readFileSync(join(cwd, ".gitignore"), "utf8");
    expect(await runInit(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
    expect(existsSync(join(cwd, ".mcp.json"))).toBe(false);
    expect(existsSync(join(cwd, ".codex/config.toml"))).toBe(false);
    expect(existsSync(join(cwd, "opencode.json"))).toBe(false);
    expect(readFileSync(join(cwd, ".gitignore"), "utf8")).toBe(beforeIgnore);
    const lock = JSON.parse(readFileSync(join(cwd, "superman.lock.json"), "utf8")) as {
      tools: Record<string, string>;
    };
    expect(lock.tools.codegraph).toBeUndefined();
  });

  test.each<[Harness, string, string[]]>([
    ["claude", ".mcp.json", [".codex/config.toml", "opencode.json"]],
    ["codex", ".codex/config.toml", [".mcp.json", "opencode.json"]],
    ["opencode", "opencode.json", [".mcp.json", ".codex/config.toml"]],
  ])(
    "writes only %s host MCP config and root ignores, stays byte-stable, and never spawns installers",
    async (harness, selectedFile, unselectedFiles) => {
      const cwd = createRepo(false);
      const claudeMd = "# Team Claude Instructions\nDo not rewrite this file.\n";
      writeFileSync(join(cwd, "CLAUDE.md"), claudeMd);

      const calls: string[] = [];
      expect(await runInit(cwd, ["--codegraph-harness", harness], calls)).toEqual({
        code: 0,
        stdout: "init: ok\n",
        stderr: "",
      });
      expect(calls.every((cmd) => cmd.startsWith("git "))).toBe(true);

      const configText = readFileSync(join(cwd, selectedFile), "utf8");
      const repoPath = resolve(cwd);
      const inspection = inspectHostMcpConfig(harness, selectedFile, configText, repoPath);
      expect(inspection).toEqual({
        harness,
        file: selectedFile,
        hasCodegraph: true,
        command: "codegraph",
        issues: [],
      });
      for (const untouched of unselectedFiles) {
        expect(existsSync(join(cwd, untouched)), untouched).toBe(false);
      }

      expect(readFileSync(join(cwd, ".gitignore"), "utf8")).toBe(
        "# optional external agent context; never gate evidence\n/.codegraph/\n/.codegraph-wsl/\n",
      );
      expect(readFileSync(join(cwd, "CLAUDE.md"), "utf8")).toBe(claudeMd);
      expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).not.toContain("codegraph serve");

      const lock = JSON.parse(readFileSync(join(cwd, "superman.lock.json"), "utf8")) as {
        tools: Record<string, string>;
      };
      expect(validateSchema(lock, readSchema("lock"))).toEqual([]);
      expect(lock.tools.codegraph).toBe(CODEGRAPH_PIN.version);

      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", `init ${harness}`);

      // Re-running init produces zero diff (byte-stable).
      expect(await runInit(cwd, ["--codegraph-harness", harness])).toEqual({
        code: 0,
        stdout: "init: ok\n",
        stderr: "",
      });
      expect(git(cwd, "status", "--porcelain")).toBe("");
    },
  );

  test("diffs and refuses modified MCP configs and existing .gitignore; --force merges preserving sibling servers and user instructions", async () => {
    const cwd = createRepo(true);
    const userAgents = "# Custom Repo Instructions\n\nKeep these lines verbatim.\n";
    const userClaudeMd = "# Custom CLAUDE.md\n\nNever touched by init.\n";
    const preExistingMcp = `${JSON.stringify(
      { mcpServers: { sibling: { type: "stdio", command: "sibling-mcp", args: ["--read"] } } },
      null,
      2,
    )}\n`;
    writeFileSync(join(cwd, "AGENTS.md"), userAgents);
    writeFileSync(join(cwd, "CLAUDE.md"), userClaudeMd);
    writeFileSync(join(cwd, ".mcp.json"), preExistingMcp);

    const refused = await runInit(cwd, ["--codegraph-harness", "claude"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("init: .mcp.json differs; rerun with --force\n");
    expect(refused.stderr).toContain("--- a/.mcp.json\n+++ b/.mcp.json\n");
    expect(refused.stderr).toContain("init: .gitignore differs; rerun with --force\n");
    expect(refused.stderr).toContain("--- a/.gitignore\n+++ b/.gitignore\n");
    expect(readFileSync(join(cwd, ".mcp.json"), "utf8")).toBe(preExistingMcp);
    expect(readFileSync(join(cwd, ".gitignore"), "utf8")).toBe("node_modules\n");
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toBe(userAgents);
    expect(readFileSync(join(cwd, "CLAUDE.md"), "utf8")).toBe(userClaudeMd);

    // Explicit --force merges codegraph alongside sibling server and preserves user text.
    expect(await runInit(cwd, ["--codegraph-harness", "claude", "--force"])).toEqual({
      code: 0,
      stdout: "init: ok\n",
      stderr: "",
    });
    const mergedMcp = JSON.parse(readFileSync(join(cwd, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(mergedMcp.mcpServers.sibling).toEqual({ type: "stdio", command: "sibling-mcp", args: ["--read"] });
    expect(mergedMcp.mcpServers.codegraph).toEqual({
      type: "stdio",
      command: "codegraph",
      args: ["serve", "--mcp", "--no-watch", "--path", realpathSync(cwd)],
      env: CODEGRAPH_OPT_OUT_ENV,
    });
    expect(readFileSync(join(cwd, ".gitignore"), "utf8")).toContain("node_modules\n");
    expect(readFileSync(join(cwd, ".gitignore"), "utf8")).toContain("/.codegraph/\n/.codegraph-wsl/\n");
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toContain(userAgents);
    expect(readFileSync(join(cwd, "CLAUDE.md"), "utf8")).toBe(userClaudeMd);

    // Hand-editing codegraph entry afterwards is diffed & refused again.
    const edited = readFileSync(join(cwd, ".mcp.json"), "utf8").replace('"DO_NOT_TRACK": "1"', '"DO_NOT_TRACK": "0"');
    writeFileSync(join(cwd, ".mcp.json"), edited);
    const editedRefused = await runInit(cwd, ["--codegraph-harness", "claude"]);
    expect(editedRefused.code).toBe(1);
    expect(editedRefused.stderr).toContain("init: .mcp.json differs; rerun with --force\n");
    expect(readFileSync(join(cwd, ".mcp.json"), "utf8")).toBe(edited);
  });

  test("supports explicit independently provisioned --codegraph-bin and refuses installers, invalid flags, malformed configs, opencode.jsonc, and symlinks", async () => {
    const cwd = createRepo(false);
    expect(
      await runInit(cwd, ["--codegraph-harness", "claude", "--codegraph-bin", "/opt/tools/bin/codegraph"]),
    ).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
    expect(JSON.parse(readFileSync(join(cwd, ".mcp.json"), "utf8")).mcpServers.codegraph.command).toBe(
      "/opt/tools/bin/codegraph",
    );

    // Rejects npx / installer binaries and orphan --codegraph-bin.
    const badBinRepo = createRepo(false);
    const npxRes = await runInit(badBinRepo, ["--codegraph-harness", "claude", "--codegraph-bin", "npx"]);
    expect(npxRes.code).toBe(1);
    expect(npxRes.stderr).toContain("forbidden launch-time installer");
    expect(existsSync(join(badBinRepo, ".mcp.json"))).toBe(false);

    const orphanBin = await runInit(badBinRepo, ["--codegraph-bin", "/opt/bin/codegraph"]);
    expect(orphanBin.code).toBe(1);
    expect(orphanBin.stderr).toContain("--codegraph-bin requires --codegraph-harness");

    // Rejects unknown/duplicate harness flag and missing/duplicate --codegraph-bin with usage code 2.
    expect((await runInit(badBinRepo, ["--codegraph-harness", "vscode"])).code).toBe(2);
    expect((await runInit(badBinRepo, ["--codegraph-harness", "claude", "--codegraph-harness", "codex"])).code).toBe(2);
    expect((await runInit(badBinRepo, ["--codegraph-harness", "claude", "--codegraph-bin", ""])).code).toBe(2);
    expect(
      (
        await runInit(badBinRepo, [
          "--codegraph-harness",
          "claude",
          "--codegraph-bin",
          "/opt/bin/codegraph",
          "--codegraph-bin",
          "/opt/bin/codegraph",
        ])
      ).code,
    ).toBe(2);

    // Refuses malformed existing MCP config even with --force.
    const malformedRepo = createRepo(false);
    writeFileSync(join(malformedRepo, ".mcp.json"), "{broken json\n");
    const malRes = await runInit(malformedRepo, ["--codegraph-harness", "claude", "--force"]);
    expect(malRes.code).toBe(1);
    expect(malRes.stderr).toContain(".mcp.json must be a JSON object");
    expect(readFileSync(join(malformedRepo, ".mcp.json"), "utf8")).toBe("{broken json\n");

    // Refuses opencode whenever opencode.jsonc exists (whether opencode.json is absent or also present), even with --force; allows claude when opencode.jsonc exists.
    const jsoncRepo = createRepo(false);
    writeFileSync(join(jsoncRepo, "opencode.jsonc"), "// user comments\n{}\n");
    const jsoncRes = await runInit(jsoncRepo, ["--codegraph-harness", "opencode", "--force"]);
    expect(jsoncRes.code).toBe(1);
    expect(jsoncRes.stderr).toContain("opencode.jsonc exists");
    expect(existsSync(join(jsoncRepo, "opencode.json"))).toBe(false);

    const claudeWithJsonc = createRepo(false);
    writeFileSync(join(claudeWithJsonc, "target.jsonc"), "{}\n");
    symlinkSync("target.jsonc", join(claudeWithJsonc, "opencode.jsonc"));
    expect(await runInit(claudeWithJsonc, ["--codegraph-harness", "claude"])).toEqual({
      code: 0,
      stdout: "init: ok\n",
      stderr: "",
    });

    const opencodeWithBoth = createRepo(false);
    writeFileSync(join(opencodeWithBoth, "opencode.jsonc"), "// legacy\n{}\n");
    writeFileSync(join(opencodeWithBoth, "opencode.json"), "{}\n");
    const bothRes = await runInit(opencodeWithBoth, ["--codegraph-harness", "opencode", "--force"]);
    expect(bothRes.code).toBe(1);
    expect(bothRes.stderr).toContain("opencode.jsonc exists");
    expect(readFileSync(join(opencodeWithBoth, "opencode.json"), "utf8")).toBe("{}\n");

    // Refuses symlink at selected host MCP config, opencode.jsonc (for opencode), or .gitignore even with --force.
    const symRepo = createRepo(false);
    writeFileSync(join(symRepo, "target.json"), "{}\n");
    symlinkSync("target.json", join(symRepo, ".mcp.json"));
    const symRes = await runInit(symRepo, ["--codegraph-harness", "claude", "--force"]);
    expect(symRes.code).toBe(1);
    expect(symRes.stderr).toContain("symlink");

    const symJsoncRepo = createRepo(false);
    writeFileSync(join(symJsoncRepo, "target.jsonc"), "{}\n");
    symlinkSync("target.jsonc", join(symJsoncRepo, "opencode.jsonc"));
    const symJsoncRes = await runInit(symJsoncRepo, ["--codegraph-harness", "opencode", "--force"]);
    expect(symJsoncRes.code).toBe(1);
    expect(symJsoncRes.stderr).toContain("opencode.jsonc is a symlink");
  });
});
