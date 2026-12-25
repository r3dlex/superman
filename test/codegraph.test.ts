import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  buildCodegraphLaunchSpec,
  buildCodegraphProbeEnv,
  CODEGRAPH_HOST_CONFIG_PATHS,
  CODEGRAPH_IGNORE_ENTRIES,
  CODEGRAPH_OPT_OUT_ENV,
  inspectCodegraphGitignore,
  inspectHostMcpConfig,
  mergeCodegraphGitignore,
  mergeHostMcpConfig,
  validateCodegraphExecutable,
  validateCodegraphLaunch,
} from "../src/codegraph.ts";
import { parseTomlStatements } from "../src/core/syntax/toml.ts";
import * as harness from "../src/harness.ts";
import { CODEGRAPH_PIN } from "../src/policy/defaults.ts";

function codexConfigWithSkills(): string {
  return harness.buildCodexConfigToml(
    'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other-mcp"\nargs = ["--flag"]\n',
    { marketplaceName: "superman", catalogRepo: "r3dlex/superman" },
  );
}

describe("pinned CodeGraph launcher, license metadata, and host MCP dialects", () => {
  test("records exact pinned MIT license, tarball notice omission, residual limits, and zero runtime redistribution", () => {
    expect(CODEGRAPH_PIN.package).toBe("@colbymchenry/codegraph");
    expect(CODEGRAPH_PIN.version).toBe("1.6.7");
    expect(CODEGRAPH_PIN.commit).toBe("1dd70eb2f9987e2110f8962557f467f6107a94ae");
    expect(CODEGRAPH_PIN.license).toEqual({
      spdx: "MIT",
      copyright: "Copyright (c) 2026 Colby Mchenry",
      verifiedFrom: "pinned-git-license",
      licenseUrl: "https://github.com/colbymchenry/codegraph/blob/1dd70eb2f9987e2110f8962557f467f6107a94ae/LICENSE",
      npmMetadataAgrees: true,
      tarballNoticeOmitted: true,
      redistributed: false,
      runtimeDependency: false,
    });
    expect(CODEGRAPH_PIN.runtimeBoundary.transport).toBe("stdio");
    expect(CODEGRAPH_PIN.runtimeBoundary.readOnly).toBe(false);
    expect(CODEGRAPH_PIN.runtimeBoundary.osIsolation).toBe(false);
    expect(CODEGRAPH_PIN.runtimeBoundary.allowsIgnoredIndexWrites).toBe(true);
    expect(CODEGRAPH_PIN.runtimeBoundary.allowsTransientWorkers).toBe(true);
    expect(CODEGRAPH_PIN.runtimeBoundary.untrustedGuidanceSubordinate).toBe(true);
    expect(CODEGRAPH_PIN.runtimeBoundary.separatePlatformEvidenceFromSourceInspection).toBe(true);
    expect(CODEGRAPH_PIN.runtimeBoundary.ignoredIndexDirs).toEqual(["/.codegraph/", "/.codegraph-wsl/"]);
    expect(CODEGRAPH_PIN.runtimeBoundary.residualLimits.join(" ")).toMatch(/existing.*daemon/iu);
    expect(CODEGRAPH_PIN.runtimeBoundary.residualLimits.join(" ")).toMatch(/cross-project/iu);
    expect(CODEGRAPH_PIN.runtimeBoundary.residualLimits.join(" ")).toMatch(/OS isolation|sandbox/iu);

    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies ?? {}).toEqual({});
    for (const section of [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies, pkg.peerDependencies]) {
      expect(Object.keys(section ?? {}).some((name) => name.includes("codegraph"))).toBe(false);
    }
  });

  test("builds exact pinned MCP launcher with serve --mcp --no-watch --path <repo> and all four opt-outs", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    expect(spec).toEqual({
      command: "codegraph",
      args: ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"],
      env: {
        CODEGRAPH_NO_DAEMON: "1",
        CODEGRAPH_NO_DOWNLOAD: "1",
        CODEGRAPH_NO_WATCHDOG: "1",
        DO_NOT_TRACK: "1",
      },
    });
    expect(CODEGRAPH_OPT_OUT_ENV).toEqual(spec.env);
    expect(validateCodegraphLaunch(spec, "/workspace/demo")).toEqual([]);

    const custom = buildCodegraphLaunchSpec("/workspace/demo", "/opt/tools/bin/codegraph");
    expect(custom.command).toBe("/opt/tools/bin/codegraph");
    expect(validateCodegraphLaunch(custom, "/workspace/demo")).toEqual([]);
  });

  test("rejects bare invocation, installer/init/upgrade/npx launch paths, missing opt-outs, and cross-project paths", () => {
    for (const badExec of [
      "",
      "npx",
      "/usr/local/bin/npx",
      "pnpx",
      "npm",
      "pnpm",
      "yarn",
      "bunx",
      "sh",
      "/bin/bash",
      "cmd.exe",
      "./codegraph",
      "codegraph --version",
      "/tmp/bad\nbin",
    ]) {
      expect(validateCodegraphExecutable(badExec), badExec).toBeDefined();
      expect(() => buildCodegraphLaunchSpec("/workspace/demo", badExec), badExec).toThrow();
    }

    expect(() => buildCodegraphLaunchSpec("relative/repo")).toThrow(/absolute/u);
    expect(() => buildCodegraphLaunchSpec("/repo/with\nnewline")).toThrow(/control/u);

    const goodEnv = { ...CODEGRAPH_OPT_OUT_ENV };
    const badCases: Array<[string, { command: string; args: string[]; env: Record<string, string> }, RegExp]> = [
      ["bare invocation", { command: "codegraph", args: [], env: goodEnv }, /bare invocation/iu],
      ["install route", { command: "codegraph", args: ["install"], env: goodEnv }, /forbidden.*install/iu],
      ["init route", { command: "codegraph", args: ["init"], env: goodEnv }, /forbidden.*init/iu],
      ["upgrade route", { command: "codegraph", args: ["upgrade"], env: goodEnv }, /forbidden.*upgrade/iu],
      [
        "npx launch-time install",
        {
          command: "npx",
          args: ["-y", "@colbymchenry/codegraph@1.6.2", "serve", "--mcp", "--no-watch", "--path", "/workspace/demo"],
          env: goodEnv,
        },
        /launch-time installer|forbidden/iu,
      ],
      [
        "watch mode enabled",
        { command: "codegraph", args: ["serve", "--mcp", "--watch", "--path", "/workspace/demo"], env: goodEnv },
        /watch|--no-watch/iu,
      ],
      [
        "missing --no-watch",
        { command: "codegraph", args: ["serve", "--mcp", "--path", "/workspace/demo"], env: goodEnv },
        /serve --mcp --no-watch --path/u,
      ],
      [
        "cross-project path",
        { command: "codegraph", args: ["serve", "--mcp", "--no-watch", "--path", "/workspace/other"], env: goodEnv },
        /cross-project/iu,
      ],
      [
        "relative --path",
        { command: "codegraph", args: ["serve", "--mcp", "--no-watch", "--path", "./demo"], env: goodEnv },
        /absolute/iu,
      ],
      [
        "missing DO_NOT_TRACK opt-out",
        {
          command: "codegraph",
          args: ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"],
          env: { CODEGRAPH_NO_DAEMON: "1", CODEGRAPH_NO_WATCHDOG: "1", CODEGRAPH_NO_DOWNLOAD: "1" },
        },
        /DO_NOT_TRACK/u,
      ],
      [
        "disabled CODEGRAPH_NO_DAEMON opt-out",
        {
          command: "codegraph",
          args: ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"],
          env: { ...goodEnv, CODEGRAPH_NO_DAEMON: "0" },
        },
        /CODEGRAPH_NO_DAEMON/u,
      ],
      [
        "unexpected extra env var",
        {
          command: "codegraph",
          args: ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"],
          env: { ...goodEnv, CODEGRAPH_DAEMON_SOCKET: "/tmp/shared.sock" },
        },
        /unexpected.*CODEGRAPH_DAEMON_SOCKET/iu,
      ],
    ];

    for (const [label, candidate, pattern] of badCases) {
      const issues = validateCodegraphLaunch(candidate, "/workspace/demo");
      expect(issues.length, label).toBeGreaterThan(0);
      expect(issues.join("\n"), label).toMatch(pattern);
    }
  });

  test("mergeClaudeMcpConfig creates a Claude .mcp.json that inspectClaudeMcpConfig accepts", () => {
    expect(CODEGRAPH_HOST_CONFIG_PATHS).toEqual({
      claude: ".mcp.json",
      codex: ".codex/config.toml",
      opencode: "opencode.json",
    });
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const created = mergeHostMcpConfig("claude", undefined, spec);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.alreadyMatched).toBe(false);
    expect(JSON.parse(created.text)).toEqual({
      mcpServers: {
        codegraph: {
          type: "stdio",
          command: "codegraph",
          args: ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"],
          env: CODEGRAPH_OPT_OUT_ENV,
        },
      },
    });
    expect(inspectHostMcpConfig("claude", ".mcp.json", created.text, "/workspace/demo")).toEqual({
      harness: "claude",
      file: ".mcp.json",
      hasCodegraph: true,
      command: "codegraph",
      issues: [],
    });
  });

  test("mergeClaudeMcpConfig preserves sibling MCP servers and stays byte-stable on re-merge", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const existing = `${JSON.stringify(
      { mcpServers: { docs: { type: "stdio", command: "docs-mcp", args: [] } } },
      null,
      2,
    )}\n`;
    const merged = mergeHostMcpConfig("claude", existing, spec);
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.alreadyMatched).toBe(false);
    expect(JSON.parse(merged.text)).toMatchObject({
      mcpServers: {
        docs: { type: "stdio", command: "docs-mcp", args: [] },
        codegraph: { type: "stdio", command: "codegraph" },
      },
    });
    const stable = mergeHostMcpConfig("claude", merged.text, spec);
    expect(stable).toEqual({ ok: true, text: merged.text, alreadyMatched: true });
  });

  test("mergeClaudeMcpConfig refuses malformed JSON or non-object mcpServers", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    expect(mergeHostMcpConfig("claude", "{bad", spec).ok).toBe(false);
    expect(mergeHostMcpConfig("claude", '{"mcpServers": []}', spec).ok).toBe(false);
  });

  test("inspectClaudeMcpConfig rejects a codegraph entry whose type is local instead of stdio", () => {
    const wrongDialect = JSON.stringify({
      mcpServers: {
        codegraph: {
          type: "local",
          command: "codegraph",
          args: ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"],
          env: CODEGRAPH_OPT_OUT_ENV,
        },
      },
    });
    expect(inspectHostMcpConfig("claude", ".mcp.json", wrongDialect, "/workspace/demo").issues.join("\n")).toContain(
      'type must be "stdio"',
    );
  });

  test("mergeCodexMcpConfig adds codegraph beside skills and sibling MCP sections, and inspectCodexMcpConfig accepts the result", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const merged = mergeHostMcpConfig("codex", codexConfigWithSkills(), spec);
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.alreadyMatched).toBe(false);
    expect(merged.text).toContain('model = "gpt-5"');
    expect(merged.text).toContain("[marketplaces.superman]");
    expect(merged.text).toContain('[plugins."superman@superman"]');
    expect(merged.text).toContain("[mcp_servers.other]");
    expect(merged.text).toContain("[mcp_servers.codegraph]");
    expect(merged.text).toContain("[mcp_servers.codegraph.env]");
    expect(inspectHostMcpConfig("codex", ".codex/config.toml", merged.text, "/workspace/demo")).toEqual({
      harness: "codex",
      file: ".codex/config.toml",
      hasCodegraph: true,
      command: "codegraph",
      issues: [],
    });
  });

  test("mergeCodexMcpConfig stays byte-stable on re-merge into a config with skills and sibling MCP sections", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const merged = mergeHostMcpConfig("codex", codexConfigWithSkills(), spec);
    if (!merged.ok) throw new Error("expected merge to succeed");
    const stable = mergeHostMcpConfig("codex", merged.text, spec);
    expect(stable).toEqual({ ok: true, text: merged.text, alreadyMatched: true });
  });

  test("inspectCodexMcpConfig parses inline table env syntax accurately in hand-written Codex TOML", () => {
    const inlineEnvToml = [
      "[mcp_servers.codegraph]",
      'command = "codegraph"',
      'args = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]',
      'env = { CODEGRAPH_NO_DAEMON = "1", CODEGRAPH_NO_WATCHDOG = "1", DO_NOT_TRACK = "1", CODEGRAPH_NO_DOWNLOAD = "1" }',
      "",
    ].join("\n");
    expect(inspectHostMcpConfig("codex", ".codex/config.toml", inlineEnvToml, "/workspace/demo").issues).toEqual([]);
  });

  test("inspectCodexMcpConfig reports DO_NOT_TRACK changed to 0 in a config with skills and sibling MCP sections", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const merged = mergeHostMcpConfig("codex", codexConfigWithSkills(), spec);
    if (!merged.ok) throw new Error("expected merge to succeed");
    const tamperedToml = merged.text.replace('DO_NOT_TRACK = "1"', 'DO_NOT_TRACK = "0"');
    expect(
      inspectHostMcpConfig("codex", ".codex/config.toml", tamperedToml, "/workspace/demo").issues.join("\n"),
    ).toContain("DO_NOT_TRACK");
  });

  test("mergeOpenCodeMcpConfig adds codegraph beside the skills array, and inspectOpenCodeMcpConfig accepts the result", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const withSkills = harness.buildOpenCodeConfig({}, "/opt/superman/skills");
    const merged = mergeHostMcpConfig("opencode", `${JSON.stringify(withSkills, null, 2)}\n`, spec);
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.alreadyMatched).toBe(false);
    expect(JSON.parse(merged.text)).toEqual({
      $schema: "https://opencode.ai/config.json",
      skills: ["/opt/superman/skills"],
      mcp: {
        codegraph: {
          type: "local",
          command: ["codegraph", "serve", "--mcp", "--no-watch", "--path", "/workspace/demo"],
          environment: CODEGRAPH_OPT_OUT_ENV,
          enabled: true,
        },
      },
    });
    expect(inspectHostMcpConfig("opencode", "opencode.json", merged.text, "/workspace/demo")).toEqual({
      harness: "opencode",
      file: "opencode.json",
      hasCodegraph: true,
      command: "codegraph",
      issues: [],
    });
  });

  test("mergeOpenCodeMcpConfig stays byte-stable on re-merge", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const withSkills = harness.buildOpenCodeConfig({}, "/opt/superman/skills");
    const merged = mergeHostMcpConfig("opencode", `${JSON.stringify(withSkills, null, 2)}\n`, spec);
    if (!merged.ok) throw new Error("expected merge to succeed");
    expect(mergeHostMcpConfig("opencode", merged.text, spec)).toEqual({
      ok: true,
      text: merged.text,
      alreadyMatched: true,
    });
  });

  test("inspectOpenCodeMcpConfig validates JSONC opencode.jsonc with comments and trailing commas", () => {
    const jsonc = [
      "{",
      "  // project opencode config",
      '  "$schema": "https://opencode.ai/config.json",',
      '  "mcp": {',
      '    "codegraph": {',
      '      "type": "local",',
      '      "command": ["codegraph", "serve", "--mcp", "--no-watch", "--path", "/workspace/demo"],',
      '      "environment": {',
      '        "CODEGRAPH_NO_DAEMON": "1",',
      '        "CODEGRAPH_NO_DOWNLOAD": "1",',
      '        "CODEGRAPH_NO_WATCHDOG": "1",',
      '        "DO_NOT_TRACK": "1",',
      "      },",
      '      "enabled": true,',
      "    },",
      "  },",
      "}",
    ].join("\n");
    expect(inspectHostMcpConfig("opencode", "opencode.jsonc", jsonc, "/workspace/demo")).toEqual({
      harness: "opencode",
      file: "opencode.jsonc",
      hasCodegraph: true,
      command: "codegraph",
      issues: [],
    });
  });

  test("inspectOpenCodeMcpConfig rejects a Claude-style entry with type stdio, a string command, and enabled false", () => {
    const wrongOpenCode = JSON.stringify({
      mcp: {
        codegraph: {
          type: "stdio",
          command: "codegraph",
          env: CODEGRAPH_OPT_OUT_ENV,
          enabled: false,
        },
      },
    });
    const issues = inspectHostMcpConfig("opencode", "opencode.json", wrongOpenCode, "/workspace/demo").issues;
    expect(issues.join("\n")).toContain('type must be "local"');
    expect(issues.join("\n")).toContain("command must be a non-empty string array");
    expect(issues.join("\n")).toContain("enabled must be true");
  });

  test("mergeCodegraphGitignore appends required root ignores and stays byte-stable on re-merge", () => {
    expect(CODEGRAPH_IGNORE_ENTRIES).toEqual(["/.codegraph/", "/.codegraph-wsl/"]);

    const fresh = mergeCodegraphGitignore(undefined);
    expect(fresh.missing).toEqual(["/.codegraph/", "/.codegraph-wsl/"]);
    expect(fresh.text).toBe("# optional external agent context; never gate evidence\n/.codegraph/\n/.codegraph-wsl/\n");
    expect(inspectCodegraphGitignore(fresh.text)).toEqual([]);
    expect(mergeCodegraphGitignore(fresh.text)).toEqual({ text: fresh.text, missing: [] });
  });

  test("mergeCodegraphGitignore preserves CRLF line endings and existing user lines", () => {
    const crlf = mergeCodegraphGitignore("node_modules\r\n");
    expect(crlf.text).toBe(
      "node_modules\r\n\r\n# optional external agent context; never gate evidence\r\n/.codegraph/\r\n/.codegraph-wsl/\r\n",
    );
    expect(mergeCodegraphGitignore(crlf.text)).toEqual({ text: crlf.text, missing: [] });
  });

  test("mergeCodegraphGitignore appends only the missing entry when one ignore is already present", () => {
    const partial = mergeCodegraphGitignore("node_modules\n/.codegraph/\n");
    expect(partial.missing).toEqual(["/.codegraph-wsl/"]);
    expect(partial.text).toBe("node_modules\n/.codegraph/\n/.codegraph-wsl/\n");
  });

  test("inspectCodegraphGitignore detects negation rules that un-ignore .codegraph", () => {
    expect(inspectCodegraphGitignore("/.codegraph/\n/.codegraph-wsl/\n!/.codegraph/\n")).toEqual(["/.codegraph/"]);
  });

  test("mergeCodegraphGitignore handles an empty file, a missing trailing newline, and unanchored entries", () => {
    expect(mergeCodegraphGitignore("").text).toBe(
      "# optional external agent context; never gate evidence\n/.codegraph/\n/.codegraph-wsl/\n",
    );
    expect(mergeCodegraphGitignore("dist").text).toBe(
      "dist\n\n# optional external agent context; never gate evidence\n/.codegraph/\n/.codegraph-wsl/\n",
    );
    expect(mergeCodegraphGitignore(".codegraph\n.codegraph-wsl").missing).toEqual([]);
    expect(mergeCodegraphGitignore(".codegraph").text).toBe(".codegraph\n/.codegraph-wsl/\n");
  });

  test("inspectClaudeMcpConfig rejects non-object containers, invalid command/args/env, and extra fields", () => {
    expect(inspectHostMcpConfig("claude", ".mcp.json", "{bad", "/workspace/demo").issues).toContain(
      ".mcp.json is not a valid JSON object",
    );
    expect(inspectHostMcpConfig("claude", ".mcp.json", '{"mcpServers":123}', "/workspace/demo").issues).toContain(
      ".mcp.json mcpServers must be a JSON object",
    );
    expect(
      inspectHostMcpConfig("claude", ".mcp.json", '{"mcpServers":{"codegraph":42}}', "/workspace/demo").issues,
    ).toContain(".mcp.json mcpServers.codegraph must be an object");
    expect(inspectHostMcpConfig("claude", ".mcp.json", '{"mcpServers":{"other":{}}}', "/workspace/demo")).toEqual({
      harness: "claude",
      file: ".mcp.json",
      hasCodegraph: false,
      issues: [],
    });
    const badClaude = JSON.stringify({
      mcpServers: { codegraph: { type: "stdio", command: 1, args: "bad", env: { A: 2 }, extra: true } },
    });
    const claudeIssues = inspectHostMcpConfig("claude", ".mcp.json", badClaude, "/workspace/demo").issues.join("\n");
    expect(claudeIssues).toContain('unexpected field "extra"');
    expect(claudeIssues).toContain("command must be a string");
    expect(claudeIssues).toContain("args must be a string array");
    expect(claudeIssues).toContain("env.A must be a string");
  });

  test("inspectOpenCodeMcpConfig and mergeOpenCodeMcpConfig handle malformed JSONC, non-object containers, a missing $schema, block comments, and an npx command", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    expect(mergeHostMcpConfig("opencode", "{bad", spec).ok).toBe(false);
    expect(mergeHostMcpConfig("opencode", '{"mcp":[]}', spec).ok).toBe(false);
    expect(
      inspectHostMcpConfig("opencode", "opencode.json", '{"mcp":{"codegraph":"bad"}}', "/workspace/demo").issues,
    ).toContain("opencode.json mcp.codegraph must be an object");
    const blockJsonc = '/* header */\n{"mcp":{"other":{}}}\n';
    expect(inspectHostMcpConfig("opencode", "opencode.jsonc", blockJsonc, "/workspace/demo")).toEqual({
      harness: "opencode",
      file: "opencode.jsonc",
      hasCodegraph: false,
      issues: [],
    });
    const mergedNoSchema = mergeHostMcpConfig("opencode", "{}\n", spec);
    expect(mergedNoSchema.ok).toBe(true);
    if (mergedNoSchema.ok) {
      expect(JSON.parse(mergedNoSchema.text).$schema).toBe("https://opencode.ai/config.json");
    }
    const openCodeNpx = JSON.stringify({
      mcp: {
        codegraph: {
          type: "local",
          command: [
            "npx",
            "-y",
            "@colbymchenry/codegraph",
            "serve",
            "--mcp",
            "--no-watch",
            "--path",
            "/workspace/demo",
          ],
          environment: CODEGRAPH_OPT_OUT_ENV,
          enabled: true,
        },
      },
    });
    expect(
      inspectHostMcpConfig("opencode", "opencode.json", openCodeNpx, "/workspace/demo").issues.join("\n"),
    ).toContain("forbidden launch-time installer");
  });

  test("inspectCodexMcpConfig and mergeCodexMcpConfig accept single quotes, multiline args, dotted env keys, and array tables in a CRLF config", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const complexToml = [
      "[[profiles]]",
      'name = "ignored"',
      "",
      "[mcp_servers.codegraph]",
      "command = 'codegraph'",
      "args = [",
      '  "serve",',
      '  "--mcp",',
      '  "--no-watch",',
      '  "--path",',
      '  "/workspace/demo",',
      "]",
      'env.CODEGRAPH_NO_DAEMON = "1"',
      'env.CODEGRAPH_NO_WATCHDOG = "1"',
      'env.DO_NOT_TRACK = "1"',
      'env.CODEGRAPH_NO_DOWNLOAD = "1"',
      "",
    ].join("\r\n");
    expect(inspectHostMcpConfig("codex", ".codex/config.toml", complexToml, "/workspace/demo").issues).toEqual([]);
    expect(mergeHostMcpConfig("codex", complexToml, spec)).toEqual({
      ok: true,
      text: complexToml,
      alreadyMatched: true,
    });
  });

  test("inspectCodexMcpConfig rejects invalid Codex TOML syntax and malformed fields", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const invalidTomlCases: Array<[string, RegExp]> = [
      ["[mcp_servers.codegraph]\ncommand = 123\nargs = []\n", /command must be a string/u],
      ['[mcp_servers.codegraph]\ncommand = "a"\ncommand = "b"\n', /duplicate.*command/u],
      ['[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = "not-array"\n', /args must be a string array/u],
      ['[mcp_servers.codegraph]\nargs = ["a"]\nargs = ["b"]\n', /duplicate.*args/u],
      ['[mcp_servers.codegraph]\nenv = "bad"\n', /env must be a string table/u],
      ["[mcp_servers.codegraph]\nenv = { A = 1 }\n", /env must be a string table/u],
      ['[mcp_servers.codegraph]\nenv = { A = "unclosed }\n', /unterminated string/u],
      ["[mcp_servers.codegraph]\nnot an assignment\n", /expected '=' after key/u],
      ['[mcp_servers.codegraph]\nargs = ["unclosed\n', /unterminated string/u],
      ['[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["a", 1]\n', /args must be a string array/u],
      ['[mcp_servers.codegraph]\ncommand = "bad\\qescape"\n', /invalid escape sequence/u],
      ['[mcp_servers.codegraph]\ncommand = "\\U00110000"\n', /invalid unicode escape/u],
      ['[mcp_servers.codegraph]\ncommand = """\\q"""\n', /invalid escape sequence/u],
      ["[mcp_servers.codegraph]\ncommand = '''unclosed\n", /unterminated multiline string/u],
      ["[mcp_servers.codegraph.env]\nKEY = 99\n", /env\.KEY must be a string/u],
      ['[mcp_servers.codegraph]\nextra = "x"\n[mcp_servers.codegraph.sub]\na = "b"\n', /unexpected field/u],
    ];
    for (const [toml, pattern] of invalidTomlCases) {
      const inspected = inspectHostMcpConfig("codex", ".codex/config.toml", toml, "/workspace/demo");
      expect(inspected.issues.join("\n"), toml).toMatch(pattern);
      expect(mergeHostMcpConfig("codex", toml, spec).ok, toml).toBe(false);
    }
    expect(inspectHostMcpConfig("codex", ".codex/config.toml", "[other]\na = 1\n", "/workspace/demo")).toEqual({
      harness: "codex",
      file: ".codex/config.toml",
      hasCodegraph: false,
      issues: [],
    });
  });

  test("validateCodegraphExecutable rejects dot-segments, trailing slashes, expanded launchers, and non-codegraph paths", () => {
    for (const bad of [
      "/usr/bin/npx/.",
      "/usr/bin/npx/../codegraph",
      "/opt/tools/codegraph/",
      "deno",
      "/opt/bin/deno",
      "corepack",
      "python",
      "python3",
      "/usr/bin/python3.12",
      "perl",
      "ruby",
      "fish",
      "csh",
      "tcsh",
      "sudo",
      "doas",
      "xargs",
      "nohup",
      "exec",
      "/opt/bin/node.mjs",
      "/opt/bin/sh.sh",
      "/bin/cat",
      "/tmp/evil-binary",
    ]) {
      expect(validateCodegraphExecutable(bad), bad).toBeDefined();
    }
    expect(validateCodegraphExecutable("/opt/tools/codegraph-1.6.2")).toBeUndefined();
    expect(validateCodegraphExecutable("/opt/tools/codegraph.exe")).toBeUndefined();
  });

  test("buildCodegraphProbeEnv scrubs CODEGRAPH_DAEMON_INTERNAL and CODEGRAPH_FORCE_WATCH", () => {
    const probeEnv = buildCodegraphProbeEnv({
      PATH: "/usr/bin",
      CODEGRAPH_NO_DAEMON: "0",
      CODEGRAPH_DAEMON_INTERNAL: "1",
      CODEGRAPH_FORCE_WATCH: "1",
      UNSET: undefined,
    });
    expect(probeEnv).toEqual({ PATH: "/usr/bin", ...CODEGRAPH_OPT_OUT_ENV });
    expect(Object.hasOwn(probeEnv, "CODEGRAPH_DAEMON_INTERNAL")).toBe(false);
    expect(Object.hasOwn(probeEnv, "CODEGRAPH_FORCE_WATCH")).toBe(false);
  });

  test("inspectCodexMcpConfig and mergeCodexMcpConfig tell real table headers from headers in multiline strings and brackets in nested arrays, and refuse unbalanced brackets", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const arrayAndMultilineToml = [
      'note = """',
      "[mcp_servers.codegraph]",
      'command = "npx"',
      'still \\"""',
      'end \\\\"""',
      `single_in_literal = '"""'`,
      `triple_in_basic = "'''"`,
      'escaped_triple = "\\"\\"\\""',
      "lit = '''",
      "[mcp_servers.codegraph]",
      "'''",
      "[[ profiles ]]",
      'name = "dev"',
      "",
      "[mcp_servers.codegraph]",
      'command = "codegraph"',
      "args = [",
      '  "serve",',
      '  "--mcp",',
      '  "--no-watch",',
      '  "--path",',
      '  "/workspace/demo"',
      "]",
      "",
      "[mcp_servers.codegraph.env]",
      'CODEGRAPH_NO_DAEMON = "1"',
      'CODEGRAPH_NO_DOWNLOAD = "1"',
      'CODEGRAPH_NO_WATCHDOG = "1"',
      'DO_NOT_TRACK = "1"',
      "",
      "[[ profiles ]]",
      'trailing_after_array = "must-not-belong-to-codegraph"',
      "",
    ].join("\n");
    expect(inspectHostMcpConfig("codex", ".codex/config.toml", arrayAndMultilineToml, "/workspace/demo")).toMatchObject(
      { hasCodegraph: true, issues: [] },
    );
    const nonHeaderBracketInsideSection = [
      "[mcp_servers.codegraph]",
      'command = "codegraph"',
      "nested_a = [",
      '  ["a", "b"],',
      "  [],",
      "]",
      'args = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]',
      "",
      "[mcp_servers.codegraph.env]",
      'CODEGRAPH_NO_DAEMON = "1"',
      'CODEGRAPH_NO_DOWNLOAD = "1"',
      'CODEGRAPH_NO_WATCHDOG = "1"',
      'DO_NOT_TRACK = "1"',
      "",
      "[[ profiles ]]",
      'trailing_after_array = "must-not-belong-to-codegraph"',
      "",
    ].join("\n");
    const strippedBracketMerge = mergeHostMcpConfig("codex", nonHeaderBracketInsideSection, spec);
    expect(strippedBracketMerge.ok).toBe(true);
    if (strippedBracketMerge.ok) {
      expect(strippedBracketMerge.text).not.toContain('["a", "b"]');
      expect(strippedBracketMerge.text).not.toContain("nested_a");
      expect(strippedBracketMerge.text).toContain("[[ profiles ]]");
    }
    const invalidNestedBrackets = "[mcp_servers.codegraph]\nnested_b = [\n[[a]x\n]\n";
    expect(
      inspectHostMcpConfig("codex", ".codex/config.toml", invalidNestedBrackets, "/workspace/demo").issues.join("\n"),
    ).toMatch(/unbalanced brackets/iu);
    expect(mergeHostMcpConfig("codex", invalidNestedBrackets, spec).ok).toBe(false);
  });

  test("inspectCodexMcpConfig and mergeCodexMcpConfig fail closed on root dotted keys, inline tables, duplicate headers, and duplicate env keys", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const hardenedTomlRejects: Array<[string, RegExp]> = [
      ['mcp_servers.codegraph.command = "npx"\n', /inline\/dotted|unsupported/iu],
      ['mcp_servers = { codegraph = { command = "npx" } }\n', /inline\/dotted|unsupported/iu],
      ['[mcp_servers]\ncodegraph.command = "npx"\n', /inline\/dotted|unsupported/iu],
      ['[mcp_servers]\ncodegraph = { command = "npx", args = ["install"] }\n', /inline\/dotted|unsupported/iu],
      [
        '[mcp_servers.codegraph]\ncommand = "codegraph"\n[mcp_servers.codegraph]\nargs = []\n',
        /duplicate table header/iu,
      ],
      [
        '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]\n[mcp_servers.codegraph.env]\nDO_NOT_TRACK = "1"\n[mcp_servers.codegraph.env]\nCODEGRAPH_NO_DAEMON = "1"\n',
        /duplicate table header/iu,
      ],
      [
        '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]\n[mcp_servers.codegraph.env]\nDO_NOT_TRACK = "1"\nDO_NOT_TRACK = "0"\n',
        /duplicate.*DO_NOT_TRACK/iu,
      ],
      [
        '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]\nenv = { DO_NOT_TRACK = "1", DO_NOT_TRACK = "0" }\n',
        /env must be a string table/iu,
      ],
      [`[mcp_servers.codegraph]\ncommand = 'code'graph'\nargs = []\n`, /unexpected trailing token/iu],
      ['[[mcp_servers.codegraph]]\ncommand = "npx"\n', /array of tables/iu],
      [
        '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", , "--mcp"]\n',
        /args must be a string array/iu,
      ],
      ['[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = [, "serve"]\n', /args must be a string array/iu],
      [
        '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve"]\nenv = { A = "1", }\n',
        /env must be a string table/iu,
      ],
    ];
    for (const [toml, pattern] of hardenedTomlRejects) {
      const inspected = inspectHostMcpConfig("codex", ".codex/config.toml", toml, "/workspace/demo");
      expect(inspected.hasCodegraph, toml).toBe(true);
      expect(inspected.issues.join("\n"), toml).toMatch(pattern);
      expect(mergeHostMcpConfig("codex", toml, spec).ok, toml).toBe(false);
    }
  });

  test("inspectCodexMcpConfig finds Unicode-escaped and dotted codegraph keys in an inline mcp_servers table, ignores codegraph in sibling values, and fails closed on unscannable tables", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const unicodeInlineMcp = 'mcp_servers = { "\\u0063odegraph" = { command = "npx", args = ["install"] } }\n';
    const unicodeInlineInspected = inspectHostMcpConfig(
      "codex",
      ".codex/config.toml",
      unicodeInlineMcp,
      "/workspace/demo",
    );
    expect(unicodeInlineInspected.hasCodegraph).toBe(true);
    expect(unicodeInlineInspected.issues.join("\n")).toMatch(/inline\/dotted|unsupported/iu);
    expect(mergeHostMcpConfig("codex", unicodeInlineMcp, spec).ok).toBe(false);

    const dottedInlineMcp =
      'mcp_servers = { docs = { enabled = true, note = """a,b""" }, other = \'\'\'x\'\'\', "codegraph".command = "npx" }\n';
    expect(inspectHostMcpConfig("codex", ".codex/config.toml", dottedInlineMcp, "/workspace/demo").hasCodegraph).toBe(
      true,
    );
    expect(mergeHostMcpConfig("codex", dottedInlineMcp, spec).ok).toBe(false);

    const siblingMentionsCodegraph =
      'mcp_servers = {\tdocs = { command = "docs-mcp", args = ["--topic", "codegraph"] }, arr = ["codegraph"], ml = """a,b""", ml2 = \'\'\'c,d\'\'\', flag = true, count = 2, note = "codegraph", lit = \'codegraph\' }\n';
    expect(inspectHostMcpConfig("codex", ".codex/config.toml", siblingMentionsCodegraph, "/workspace/demo")).toEqual({
      harness: "codex",
      file: ".codex/config.toml",
      hasCodegraph: false,
      issues: [],
    });
    const emptyInlineMcp = "mcp_servers = { # empty\n}\n";
    expect(inspectHostMcpConfig("codex", ".codex/config.toml", emptyInlineMcp, "/workspace/demo")).toEqual({
      harness: "codex",
      file: ".codex/config.toml",
      hasCodegraph: false,
      issues: [],
    });
    for (const unscannableMcp of [
      'mcp_servers = "not-an-inline-table"\n',
      "mcp_servers = 'a = 1 '\n",
      "mcp_servers = { badentry }\n",
      "mcp_servers = { docs:1 }\n",
      "mcp_servers = { docs = }\n",
      'mcp_servers = { a = , b = "1" }\n',
      "mcp_servers = { a = 1 b = 2 }\n",
      "mcp_servers = { docs = 1 ;other = 2 }\n",
      "mcp_servers = { a = 1, }\n",
      'mcp_servers = { a = x"y" }\n',
      "mcp_servers = { a..b = 1 }\n",
    ]) {
      const res = inspectHostMcpConfig("codex", ".codex/config.toml", unscannableMcp, "/workspace/demo");
      expect(res.hasCodegraph, unscannableMcp).toBe(true);
      expect(res.issues.join("\n"), unscannableMcp).toMatch(/inline\/dotted|unsupported/iu);
      expect(mergeHostMcpConfig("codex", unscannableMcp, spec).ok, unscannableMcp).toBe(false);
    }
  });

  test("inspectCodexMcpConfig and mergeCodexMcpConfig reject duplicate or reopened mcp_servers.codegraph.env tables", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const duplicateOrReopenedEnvCases: Array<[string, RegExp]> = [
      [
        '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]\nenv = { CODEGRAPH_NO_DAEMON = "1" }\nenv = { DO_NOT_TRACK = "1" }\n',
        /duplicate.*env/iu,
      ],
      [
        '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]\nenv.CODEGRAPH_NO_DAEMON = "1"\nenv = { DO_NOT_TRACK = "1" }\n',
        /duplicate.*env/iu,
      ],
      [
        '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]\nenv = { CODEGRAPH_NO_DAEMON = "1" }\n[mcp_servers.codegraph.env]\nDO_NOT_TRACK = "1"\n',
        /reopen.*env/iu,
      ],
      [
        '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]\nenv.CODEGRAPH_NO_DAEMON = "1"\n[mcp_servers.codegraph.env]\nDO_NOT_TRACK = "1"\n',
        /reopen.*env/iu,
      ],
      [
        '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]\nenv = { CODEGRAPH_NO_DAEMON = "1" }\nenv.DO_NOT_TRACK = "1"\n',
        /mix dotted.*env/iu,
      ],
      [
        '[mcp_servers.codegraph.env]\nCODEGRAPH_NO_DAEMON = "1"\n[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]\nenv.DO_NOT_TRACK = "1"\n',
        /mix dotted.*env/iu,
      ],
      [
        '[mcp_servers.codegraph.env]\nCODEGRAPH_NO_DAEMON = "1"\n[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]\nenv = { DO_NOT_TRACK = "1" }\n',
        /duplicate.*env/iu,
      ],
    ];
    for (const [toml, pattern] of duplicateOrReopenedEnvCases) {
      const inspected = inspectHostMcpConfig("codex", ".codex/config.toml", toml, "/workspace/demo");
      expect(inspected.hasCodegraph, toml).toBe(true);
      expect(inspected.issues.join("\n"), toml).toMatch(pattern);
      expect(mergeHostMcpConfig("codex", toml, spec).ok, toml).toBe(false);
    }
  });

  test("inspectCodexMcpConfig and mergeCodexMcpConfig decode and replace Unicode-escaped codegraph table headers", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const unicodeEscapedCodex =
      '[mcp_servers."\\u0063odegraph"]\ncommand = "npx"\nargs = ["install"]\n[mcp_servers.codegraph.env]\nDO_NOT_TRACK = "1"\n';
    const unicodeInspected = inspectHostMcpConfig(
      "codex",
      ".codex/config.toml",
      unicodeEscapedCodex,
      "/workspace/demo",
    );
    expect(unicodeInspected.hasCodegraph).toBe(true);
    expect(unicodeInspected.issues.join("\n")).toMatch(/forbidden launch-time installer/iu);
    const unicodeMerged = mergeHostMcpConfig("codex", unicodeEscapedCodex, spec);
    expect(unicodeMerged.ok).toBe(true);
    if (unicodeMerged.ok) {
      expect(unicodeMerged.alreadyMatched).toBe(false);
      expect(unicodeMerged.text).not.toContain("npx");
      expect(inspectHostMcpConfig("codex", ".codex/config.toml", unicodeMerged.text, "/workspace/demo").issues).toEqual(
        [],
      );
    }
  });

  test("inspectCodexMcpConfig ignores fake table headers inside multiline strings and triple quotes inside single-line strings", () => {
    const multilineSafe = [
      'note = """',
      "[mcp_servers.codegraph]",
      'command = "npx"',
      'escaped \\\\"""',
      `other = '"""'`,
      "",
      "[mcp_servers.codegraph]",
      'command = "codegraph"',
      'args = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]',
      "",
      "[mcp_servers.codegraph.env]",
      'CODEGRAPH_NO_DAEMON = "1"',
      'CODEGRAPH_NO_DOWNLOAD = "1"',
      'CODEGRAPH_NO_WATCHDOG = "1"',
      'DO_NOT_TRACK = "1"',
      "",
      "[[ profiles ]]",
      'trailing_after_array = "must-not-belong-to-codegraph"',
      "",
    ].join("\n");
    expect(inspectHostMcpConfig("codex", ".codex/config.toml", multilineSafe, "/workspace/demo").issues).toEqual([]);
  });

  test("stripJsonc preserves comment and comma sequences inside string literals and separates tokens around block comments", () => {
    const trickyJsonc = [
      "{",
      '  "note": "keep ,} and ,] and // and /* inside strings",',
      '  "mcp": /* block */ {',
      '    "codegraph": {',
      '      "type": "local",',
      '      "command": ["codegraph", "serve", "--mcp", "--no-watch", "--path", "/workspace/demo"],',
      '      "environment": {',
      '        "CODEGRAPH_NO_DAEMON": "1",',
      '        "CODEGRAPH_NO_DOWNLOAD": "1",',
      '        "CODEGRAPH_NO_WATCHDOG": "1",',
      '        "DO_NOT_TRACK": "1",',
      "      },",
      '      "enabled": true,',
      "    },",
      "  },",
      "}",
    ].join("\n");
    expect(inspectHostMcpConfig("opencode", "opencode.jsonc", trickyJsonc, "/workspace/demo").issues).toEqual([]);
  });

  test("mergeOpenCodeMcpConfig replaces empty or non-string $schema with the default schema URL", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const emptySchema = mergeHostMcpConfig("opencode", '{"$schema": ""}\n', spec);
    expect(emptySchema.ok).toBe(true);
    if (emptySchema.ok) {
      expect(JSON.parse(emptySchema.text).$schema).toBe("https://opencode.ai/config.json");
    }
    const nonStringSchema = mergeHostMcpConfig("opencode", '{"$schema": 42}\n', spec);
    expect(nonStringSchema.ok).toBe(true);
    if (nonStringSchema.ok) {
      expect(JSON.parse(nonStringSchema.text).$schema).toBe("https://opencode.ai/config.json");
    }
  });

  test("validateCodegraphExecutable names the reason for each refusal class, including a relative codegraph-1.6.2 path", () => {
    expect(validateCodegraphExecutable("")).toContain("non-empty path without whitespace or control characters");
    expect(validateCodegraphExecutable("/opt/codegraph ")).toContain(
      "non-empty path without whitespace or control characters",
    );
    expect(validateCodegraphExecutable("/opt/codegraph/")).toContain('must not contain ".", "..", or trailing slashes');
    expect(validateCodegraphExecutable("/opt/./codegraph")).toContain(
      'must not contain ".", "..", or trailing slashes',
    );
    expect(validateCodegraphExecutable("/opt/../codegraph")).toContain(
      'must not contain ".", "..", or trailing slashes',
    );
    expect(validateCodegraphExecutable("/usr/bin/python3.12")).toContain("forbidden launch-time installer or shell");
    expect(validateCodegraphExecutable("/opt/bin/n.shpx")).toContain("must name an independently provisioned");
    expect(validateCodegraphExecutable("/opt/bin/mypython")).toContain("must name an independently provisioned");
    expect(validateCodegraphExecutable("/opt/codegraph_evil")).toContain("must name an independently provisioned");
    expect(validateCodegraphExecutable("/opt/evil-codegraph")).toContain("must name an independently provisioned");
    expect(validateCodegraphExecutable("codegraph-1.6.2")).toContain('must be "codegraph" or an absolute path');
  });

  test("buildCodegraphProbeEnv omits undefined keys from the returned env object", () => {
    const probeEnv = buildCodegraphProbeEnv({ PATH: "/usr/bin", UNSET: undefined });
    expect(Object.hasOwn(probeEnv, "UNSET")).toBe(false);
    expect(probeEnv.PATH).toBe("/usr/bin");
  });

  test("validateCodegraphLaunch validates each argv slot and distinguishes missing vs mismatched opt-out env vars", () => {
    for (const badArgs of [
      ["run", "--mcp", "--no-watch", "--path", "/workspace/demo"],
      ["serve", "--stdio", "--no-watch", "--path", "/workspace/demo"],
      ["serve", "--mcp", "--quiet", "--path", "/workspace/demo"],
      ["serve", "--mcp", "--no-watch", "--dir", "/workspace/demo"],
      ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo", "--extra"],
    ]) {
      expect(
        validateCodegraphLaunch(
          { command: "codegraph", args: badArgs, env: { ...CODEGRAPH_OPT_OUT_ENV } },
          "/workspace/demo",
        ),
        badArgs.join(" "),
      ).toContain("argv must be exactly serve --mcp --no-watch --path <absolute-repo>");
    }
    const envIssues = validateCodegraphLaunch(
      {
        command: "codegraph",
        args: ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"],
        env: { CODEGRAPH_NO_DAEMON: "1", CODEGRAPH_NO_WATCHDOG: "1", DO_NOT_TRACK: "0" },
      },
      "/workspace/demo",
    );
    expect(envIssues).toContain('required opt-out CODEGRAPH_NO_DOWNLOAD must be "1" (got missing)');
    expect(envIssues).toContain('required opt-out DO_NOT_TRACK must be "1" (got "0")');
  });

  test("mergeClaudeMcpConfig and mergeOpenCodeMcpConfig refuse comments and a non-object mcpServers, report alreadyMatched false for entries that differ from the launch spec, and keep a custom $schema", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    expect(mergeHostMcpConfig("claude", "// comment\n{}\n", spec).ok).toBe(false);
    expect(mergeHostMcpConfig("claude", '{"mcpServers": 123}\n', spec).ok).toBe(false);
    const claudeNoServers = mergeHostMcpConfig("claude", '{"other": true}\n', spec);
    expect(claudeNoServers.ok).toBe(true);
    if (claudeNoServers.ok) expect(claudeNoServers.alreadyMatched).toBe(false);
    expect(mergeHostMcpConfig("opencode", "// comment\n{}\n", spec).ok).toBe(false);
    const freshOpenCode = mergeHostMcpConfig("opencode", undefined, spec);
    expect(freshOpenCode.ok).toBe(true);
    if (freshOpenCode.ok) expect(freshOpenCode.alreadyMatched).toBe(false);

    const claudeMismatches = [
      { mcpServers: { codegraph: { type: "http", command: "codegraph", args: [...spec.args], env: spec.env } } },
      { mcpServers: { codegraph: { type: "stdio", command: "/opt/codegraph", args: [...spec.args], env: spec.env } } },
      { mcpServers: { codegraph: { type: "stdio", command: "codegraph", args: "bad", env: spec.env } } },
      { mcpServers: { codegraph: { type: "stdio", command: "codegraph", args: ["serve"], env: spec.env } } },
      {
        mcpServers: {
          codegraph: {
            type: "stdio",
            command: "codegraph",
            args: ["serve", "--mcp", "--no-watch", "--path", "/workspace/other"],
            env: spec.env,
          },
        },
      },
      { mcpServers: { codegraph: { type: "stdio", command: "codegraph", args: [...spec.args], env: "bad" } } },
      {
        mcpServers: {
          codegraph: {
            type: "stdio",
            command: "codegraph",
            args: [...spec.args],
            env: { ...spec.env, EXTRA: "1" },
          },
        },
      },
      {
        mcpServers: {
          codegraph: { type: "stdio", command: "codegraph", args: [...spec.args], env: spec.env, extra: 1 },
        },
      },
    ];
    for (const candidate of claudeMismatches) {
      const merged = mergeHostMcpConfig("claude", JSON.stringify(candidate), spec);
      expect(merged.ok).toBe(true);
      if (merged.ok) expect(merged.alreadyMatched).toBe(false);
    }

    const openCodeMismatches = [
      {
        $schema: "https://custom.example/schema.json",
        mcp: {
          codegraph: { type: "remote", command: ["codegraph", ...spec.args], environment: spec.env, enabled: true },
        },
      },
      {
        mcp: { codegraph: { type: "local", command: ["codegraph", "serve"], environment: spec.env, enabled: true } },
      },
      {
        mcp: {
          codegraph: {
            type: "local",
            command: ["codegraph", ...spec.args],
            environment: { ...spec.env, DO_NOT_TRACK: "0" },
            enabled: true,
          },
        },
      },
      {
        mcp: {
          codegraph: { type: "local", command: ["codegraph", ...spec.args], environment: spec.env, enabled: false },
        },
      },
      {
        mcp: {
          codegraph: {
            type: "local",
            command: ["codegraph", ...spec.args],
            environment: spec.env,
            enabled: true,
            extra: 1,
          },
        },
      },
    ];
    for (const [idx, candidate] of openCodeMismatches.entries()) {
      const merged = mergeHostMcpConfig("opencode", JSON.stringify(candidate), spec);
      expect(merged.ok).toBe(true);
      if (merged.ok) {
        expect(merged.alreadyMatched).toBe(false);
        if (idx === 0) expect(JSON.parse(merged.text).$schema).toBe("https://custom.example/schema.json");
      }
    }
  });

  test("stripJsonc handles trailing commas inside path literals, edge-case comment endings, escaped quotes, and unclosed strings", () => {
    const commaRepo = "/workspace/a,]b,}";
    const jsoncEdge = [
      '// comment ending with "',
      "/* comment ending with /*",
      "*/",
      "{",
      '  "note": "escaped \\" ,} // /*",',
      '  "mcp": {',
      '    "codegraph": {',
      '      "type": "local",',
      `      "command": ["codegraph", "serve", "--mcp", "--no-watch", "--path", ${JSON.stringify(commaRepo)},],`,
      '      "environment": {"CODEGRAPH_NO_DAEMON":"1","CODEGRAPH_NO_DOWNLOAD":"1","CODEGRAPH_NO_WATCHDOG":"1","DO_NOT_TRACK":"1",},',
      '      "enabled": true,',
      "    },",
      "  },",
      "}",
    ].join("\n");
    expect(inspectHostMcpConfig("opencode", "opencode.jsonc", jsoncEdge, commaRepo).issues).toEqual([]);
    expect(
      inspectHostMcpConfig(
        "opencode",
        "opencode.jsonc",
        '{"mcp":{"codegraph":{"enabled":tru/*x*/e}}}',
        "/workspace/demo",
      ).issues,
    ).toContain("opencode.jsonc is not a valid JSON object");
    expect(inspectHostMcpConfig("opencode", "opencode.jsonc", '{"a": "unclosed', "/workspace/demo").issues).toContain(
      "opencode.jsonc is not a valid JSON object",
    );
  });

  test("inspectClaudeMcpConfig and inspectOpenCodeMcpConfig handle missing root keys, invalid env values, and mixed-type arrays", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    expect(inspectHostMcpConfig("claude", ".mcp.json", "{}", "/workspace/demo")).toEqual({
      harness: "claude",
      file: ".mcp.json",
      hasCodegraph: false,
      issues: [],
    });
    expect(inspectHostMcpConfig("claude", ".mcp.json", '{"mcpServers": 123}', "/workspace/demo").hasCodegraph).toBe(
      false,
    );
    expect(
      inspectHostMcpConfig("claude", ".mcp.json", '{"mcpServers":{"codegraph":42}}', "/workspace/demo").hasCodegraph,
    ).toBe(true);
    expect(
      inspectHostMcpConfig(
        "claude",
        ".mcp.json",
        JSON.stringify({
          mcpServers: { codegraph: { type: "stdio", command: "codegraph", args: ["serve", 42], env: "bad" } },
        }),
        "/workspace/demo",
      ).issues,
    ).toEqual([
      ".mcp.json mcpServers.codegraph.args must be a string array",
      ".mcp.json mcpServers.codegraph.env must be an object of string values",
    ]);
    expect(
      inspectHostMcpConfig(
        "claude",
        ".mcp.json",
        JSON.stringify({
          mcpServers: { codegraph: { type: "stdio", command: 42, args: [...spec.args], env: spec.env } },
        }),
        "/workspace/demo",
      ).issues,
    ).toEqual([".mcp.json mcpServers.codegraph.command must be a string"]);
    expect(
      inspectHostMcpConfig(
        "claude",
        ".mcp.json",
        JSON.stringify({
          mcpServers: { codegraph: { type: "stdio", command: "codegraph", args: [...spec.args], env: "bad" } },
        }),
        "/workspace/demo",
      ).issues,
    ).toEqual([".mcp.json mcpServers.codegraph.env must be an object of string values"]);
    expect(
      inspectHostMcpConfig(
        "opencode",
        "opencode.json",
        JSON.stringify({ mcp: { codegraph: { type: "local", command: [], environment: "bad", enabled: true } } }),
        "/workspace/demo",
      ).issues,
    ).toEqual([
      "opencode.json mcp.codegraph.command must be a non-empty string array",
      "opencode.json mcp.codegraph.environment must be an object of string values",
    ]);
    expect(
      inspectHostMcpConfig(
        "opencode",
        "opencode.json",
        JSON.stringify({
          mcp: { codegraph: { type: "local", command: ["codegraph", 42], environment: spec.env, enabled: true } },
        }),
        "/workspace/demo",
      ).issues,
    ).toEqual(["opencode.json mcp.codegraph.command must be a non-empty string array"]);
    expect(
      inspectHostMcpConfig(
        "opencode",
        "opencode.json",
        JSON.stringify({
          mcp: {
            codegraph: { type: "local", command: ["codegraph", ...spec.args], environment: "bad", enabled: true },
          },
        }),
        "/workspace/demo",
      ).issues,
    ).toEqual(["opencode.json mcp.codegraph.environment must be an object of string values"]);
  });

  test("mergeCodexMcpConfig renders env keys in sorted order", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const freshCodex = mergeHostMcpConfig("codex", undefined, {
      ...spec,
      env: {
        DO_NOT_TRACK: "1",
        CODEGRAPH_NO_WATCHDOG: "1",
        CODEGRAPH_NO_DOWNLOAD: "1",
        CODEGRAPH_NO_DAEMON: "1",
      },
    });
    expect(freshCodex.ok).toBe(true);
    if (freshCodex.ok) {
      expect(freshCodex.alreadyMatched).toBe(false);
      expect(freshCodex.text.indexOf("CODEGRAPH_NO_DAEMON")).toBeLessThan(
        freshCodex.text.indexOf("CODEGRAPH_NO_DOWNLOAD"),
      );
      expect(freshCodex.text.indexOf("CODEGRAPH_NO_DOWNLOAD")).toBeLessThan(
        freshCodex.text.indexOf("CODEGRAPH_NO_WATCHDOG"),
      );
      expect(freshCodex.text.indexOf("CODEGRAPH_NO_WATCHDOG")).toBeLessThan(freshCodex.text.indexOf("DO_NOT_TRACK"));
    }
  });

  test("inspectCodexMcpConfig accepts a leading BOM, comments, escapes, single quotes, and a multiline inline env, and ignores codegraph mentions in other tables", () => {
    const codexValidRich = [
      "\uFEFF# leading comment",
      'model = "gpt-5" # trailing comment',
      'description = "codegraph"',
      'other.codegraph = "x"',
      'mcp_servers.other = "codegraph"',
      'mcp_servers.other.command = "other"',
      'mcp_servers = { other = { command = "x" } }',
      "[mcp_servers]",
      'other.command = "x"',
      "[[profiles]]",
      'mcp_servers.codegraph.command = "npx"',
      "[[mcp_servers]]",
      'codegraph = "ignored-array-table"',
      "[other]",
      'mcp_servers.codegraph.command = "npx"',
      "",
      "[mcp_servers.codegraph]",
      "   ",
      'command = "codegraph" # bin',
      "args = [",
      "  'serve', # don't change subcommand",
      '  "--mcp", # escaped quote "\\" inside basic string next',
      "  '--no-watch',",
      '  "--path",',
      '  "/workspace/a\\"b\\\\c,d=e#keep", # literal hash stays inside quotes',
      "]",
      "env = {",
      '  CODEGRAPH_NO_DAEMON = "1",',
      "  CODEGRAPH_NO_DOWNLOAD = '1',",
      '  CODEGRAPH_NO_WATCHDOG = "1",',
      '  DO_NOT_TRACK = "1"',
      "}",
      "",
    ].join("\n");
    expect(
      inspectHostMcpConfig("codex", ".codex/config.toml", codexValidRich, '/workspace/a"b\\c,d=e#keep').issues,
    ).toEqual([]);
  });

  test("inspectCodexMcpConfig preserves commas, equals, and hashes inside single-quoted multiline args and inline env", () => {
    const singleQuotedSpecials = [
      "[mcp_servers.codegraph]",
      "command = 'codegraph'",
      "args = [",
      "  'serve', # comment after literal",
      "  '--mcp',",
      "  '--no-watch',",
      "  '--path',",
      "  '/workspace/a,b=c#keep',",
      "]",
      "env = { CODEGRAPH_NO_DAEMON = '1', CODEGRAPH_NO_DOWNLOAD = '1', CODEGRAPH_NO_WATCHDOG = '1', DO_NOT_TRACK = '1' }",
    ].join("\n");
    expect(
      inspectHostMcpConfig("codex", ".codex/config.toml", singleQuotedSpecials, "/workspace/a,b=c#keep").issues,
    ).toEqual([]);
  });

  test("inspectCodexMcpConfig preserves an interior U+FEFF inside a path value", () => {
    const interiorBomPath = "/workspace/\uFEFFdemo";
    const interiorBomToml = [
      "[mcp_servers.codegraph]",
      'command = "codegraph"',
      `args = ["serve", "--mcp", "--no-watch", "--path", "${interiorBomPath}"]`,
      "[mcp_servers.codegraph.env]",
      'CODEGRAPH_NO_DAEMON = "1"',
      'CODEGRAPH_NO_DOWNLOAD = "1"',
      'CODEGRAPH_NO_WATCHDOG = "1"',
      'DO_NOT_TRACK = "1"',
    ].join("\n");
    expect(inspectHostMcpConfig("codex", ".codex/config.toml", interiorBomToml, interiorBomPath).issues).toEqual([]);
  });

  test("parseTomlStatements drops a trailing comment after a bare scalar", () => {
    expect(parseTomlStatements("count = 42 # trailing comment\n")).toEqual({
      statements: [{ kind: "assignment", segments: ["count"], rawValue: "42" }],
    });
  });

  test("inspectCodexMcpConfig and mergeCodexMcpConfig fail closed on malformed TOML outside mcp_servers.codegraph", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const malformedRootToml = "not an assignment line\n";
    expect(inspectHostMcpConfig("codex", ".codex/config.toml", malformedRootToml, "/workspace/demo")).toEqual({
      harness: "codex",
      file: ".codex/config.toml",
      hasCodegraph: false,
      issues: [".codex/config.toml: malformed Codex config.toml: expected '=' after key"],
    });
    expect(mergeHostMcpConfig("codex", malformedRootToml, spec).ok).toBe(false);
  });

  test("inspectCodexMcpConfig handles escaped quotes, escaped backslashes, and empty basic strings in args", () => {
    const escapedPath = '/workspace/a"b\\c,d=e';
    const codexEscaped = [
      "[mcp_servers.codegraph]",
      'command = "codegraph"',
      `args = ["serve", "--mcp", "--no-watch", "--path", ${JSON.stringify(escapedPath)}]`,
      `env = { CODEGRAPH_NO_DAEMON = '1', CODEGRAPH_NO_DOWNLOAD = "1", CODEGRAPH_NO_WATCHDOG = "1", DO_NOT_TRACK = "1" }`,
    ].join("\n");
    expect(inspectHostMcpConfig("codex", ".codex/config.toml", codexEscaped, escapedPath).issues).toEqual([]);
    const emptyArgStringIssues = inspectHostMcpConfig(
      "codex",
      ".codex/config.toml",
      '[mcp_servers.codegraph]\ncommand = \'\'\nargs = ["", # empty first arg kills escaped=true\n  "--mcp"\n]\nenv = {   }\n',
      "/workspace/demo",
    ).issues;
    expect(emptyArgStringIssues.some((m: string) => m.includes("command must be a string"))).toBe(false);
    expect(emptyArgStringIssues.some((m: string) => m.includes("args must be a string array"))).toBe(false);
    expect(emptyArgStringIssues.some((m: string) => m.includes("env must be a string table"))).toBe(false);
    expect(emptyArgStringIssues.some((m: string) => m.includes("non-empty path"))).toBe(true);
    expect(emptyArgStringIssues.some((m: string) => m.includes("serve --mcp --no-watch --path"))).toBe(true);
  });

  test("inspectCodexMcpConfig rejects subtables under mcp_servers.codegraph and mcp_servers.codegraph.env", () => {
    for (const badSubtable of [
      '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]\n[mcp_servers.codegraph.sub]\na = "b"\n',
      '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]\n[mcp_servers.codegraph.env.nested]\nDO_NOT_TRACK = "1"\n',
    ]) {
      const subIssues = inspectHostMcpConfig("codex", ".codex/config.toml", badSubtable, "/workspace/demo").issues;
      expect(
        subIssues.some((m: string) => m.includes("unexpected field")),
        badSubtable,
      ).toBe(true);
      expect(
        subIssues.some((m: string) => m.includes("env is missing")),
        badSubtable,
      ).toBe(true);
    }
  });

  test("inspectCodexMcpConfig handles single-character keys, whitespace-padded empty arrays, extra subtables, and dotted keys", () => {
    const codexEmptyValues = [
      "[mcp_servers.codegraph]",
      'command = ""',
      "args = [   ]",
      "env = {}",
      'a=""',
      'other.sub = "1"',
      'env.a.b = "1"',
      "[mcp_servers.codegraph.extra.nested]",
      'k = "v"',
    ].join("\n");
    const emptyValIssues = inspectHostMcpConfig(
      "codex",
      ".codex/config.toml",
      codexEmptyValues,
      "/workspace/demo",
    ).issues;
    expect(emptyValIssues.some((m: string) => m.includes('unexpected field "a"'))).toBe(true);
    expect(emptyValIssues.some((m: string) => m.includes("args must be a string array"))).toBe(false);
    expect(emptyValIssues.some((m: string) => m.includes("bare invocation is forbidden"))).toBe(true);
    expect(emptyValIssues.some((m: string) => m.includes('unexpected field "other.sub"'))).toBe(true);
    expect(emptyValIssues.some((m: string) => m.includes('unexpected field "env.a.b"'))).toBe(true);
    expect(emptyValIssues.some((m: string) => m.includes('unexpected field "extra.nested"'))).toBe(true);
    expect(emptyValIssues.some((m: string) => m.includes("env is missing"))).toBe(false);
  });

  test("inspectCodexMcpConfig suppresses launch validation cascade when only command or only args is missing", () => {
    expect(
      inspectHostMcpConfig(
        "codex",
        ".codex/config.toml",
        '[mcp_servers.codegraph]\nargs = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]\n[mcp_servers.codegraph.env]\nCODEGRAPH_NO_DAEMON = "1"\nCODEGRAPH_NO_DOWNLOAD = "1"\nCODEGRAPH_NO_WATCHDOG = "1"\nDO_NOT_TRACK = "1"\n',
        "/workspace/demo",
      ).issues,
    ).toEqual([".codex/config.toml mcp_servers.codegraph.command is missing"]);
    expect(
      inspectHostMcpConfig(
        "codex",
        ".codex/config.toml",
        '[mcp_servers.codegraph]\ncommand = "codegraph"\n[mcp_servers.codegraph.env]\nCODEGRAPH_NO_DAEMON = "1"\nCODEGRAPH_NO_DOWNLOAD = "1"\nCODEGRAPH_NO_WATCHDOG = "1"\nDO_NOT_TRACK = "1"\n',
        "/workspace/demo",
      ).issues,
    ).toEqual([".codex/config.toml mcp_servers.codegraph.args is missing"]);
  });

  test("inspectCodexMcpConfig treats an empty mcp_servers.codegraph.env table as present and still reports the missing DO_NOT_TRACK", () => {
    const codexEmptyEnvTable = [
      "[mcp_servers.codegraph]",
      'command = "codegraph"',
      'args = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]',
      "[mcp_servers.codegraph.env]",
    ].join("\n");
    const emptyEnvTableIssues = inspectHostMcpConfig(
      "codex",
      ".codex/config.toml",
      codexEmptyEnvTable,
      "/workspace/demo",
    ).issues;
    expect(emptyEnvTableIssues.some((m: string) => m.includes("env is missing"))).toBe(false);
    expect(emptyEnvTableIssues.some((m: string) => m.includes("DO_NOT_TRACK"))).toBe(true);
  });

  test("inspectCodexMcpConfig lists every missing field of an empty codegraph table but only the type error when command is a number", () => {
    expect(
      inspectHostMcpConfig("codex", ".codex/config.toml", "[mcp_servers.codegraph]\n", "/workspace/demo").issues,
    ).toEqual([
      ".codex/config.toml mcp_servers.codegraph.command is missing",
      ".codex/config.toml mcp_servers.codegraph.args is missing",
      ".codex/config.toml mcp_servers.codegraph.env is missing",
    ]);
    expect(
      inspectHostMcpConfig("codex", ".codex/config.toml", "[mcp_servers.codegraph]\ncommand = 123\n", "/workspace/demo")
        .issues,
    ).toEqual([".codex/config.toml mcp_servers.codegraph.command must be a string"]);
  });

  test("inspectCodexMcpConfig rejects malformed TOML tokens and assignments", () => {
    const malformedCodexCases: Array<[string, string]> = [
      ["[mcp_servers.codegraph]\ncommand = '\n", "unterminated string"],
      ['[mcp_servers.codegraph]\ncommand = "\n', "unterminated string"],
      ['[mcp_servers.codegraph]\ncommand = "unclosed\n', "unterminated string"],
      ['[mcp_servers.codegraph]\ncommand = unopened"\n', "invalid bare value"],
      ["[mcp_servers.codegraph]\ncommand = 'unclosed\n", "unterminated string"],
      ["[mcp_servers.codegraph]\ncommand = unopened'\n", "invalid bare value"],
      ['[mcp_servers.codegraph]\ncommand = "\\uZZZZ"\n', "invalid escape sequence"],
      ["[mcp_servers.codegraph]\ncommand = 123 # bare scalar with comment\n", "command must be a string"],
      ['[mcp_servers.codegraph]\n= "no-key"\n', "invalid key"],
      ["[mcp_servers.codegraph]\nbarekey\n", "expected '=' after key"],
      ['[mcp_servers.codegraph]\na..b = "bad-key"\n', "invalid key"],
      ['[mcp_servers.codegraph]\nargs = "not-array"\n', "args must be a string array"],
      ["[mcp_servers.codegraph]\nargs = \"'serve'\"\n", "args must be a string array"],
      ["[mcp_servers.codegraph]\nargs = x]\n", "invalid bare value"],
      ['[mcp_servers.codegraph]\nargs = [] "unclosed]\n', "unexpected trailing token"],
      ['[mcp_servers.codegraph]\nargs = ["serve" extra]\n', "args must be a string array"],
      ["[mcp_servers.codegraph]\nargs = ['serve' extra]\n", "args must be a string array"],
      ['[mcp_servers.codegraph]\nargs = ["bad\\q"]\n', "invalid escape sequence"],
      ["[mcp_servers.codegraph]\nargs = ['unterminated\n", "unterminated string"],
      ['[mcp_servers.codegraph]\nenv = "not-table"\n', "env must be a string table"],
      ["[mcp_servers.codegraph]\nenv = 'A = \"1\"'\n", "env must be a string table"],
      ["[mcp_servers.codegraph]\nenv = x}\n", "invalid bare value"],
      ['[mcp_servers.codegraph]\nenv = {} "unclosed}\n', "unexpected trailing token"],
      ["[mcp_servers.codegraph]\nenv = { badentry }\n", "env must be a string table"],
      ['[mcp_servers.codegraph]\nenv = { a"1" }\n', "env must be a string table"],
      ['[mcp_servers.codegraph]\nenv = { a:"1" }\n', "env must be a string table"],
      ['[mcp_servers.codegraph]\nenv = { A.B = "1" }\n', "env must be a string table"],
      ['[mcp_servers.codegraph]\nenv = { A B = "1" }\n', "env must be a string table"],
      ['[mcp_servers.codegraph]\nenv = { a..b = "1" }\n', "env must be a string table"],
      ['[mcp_servers.codegraph]\nenv = { = "1" }\n', "env must be a string table"],
      ["[mcp_servers.codegraph]\nenv = { A = 123 }\n", "env must be a string table"],
      ['[mcp_servers.codegraph]\nenv = { A = "1" trailing }\n', "env must be a string table"],
      ["[mcp_servers.codegraph]\nenv = { A = '1' trailing }\n", "env must be a string table"],
    ];
    for (const [toml, expected] of malformedCodexCases) {
      expect(
        inspectHostMcpConfig("codex", ".codex/config.toml", toml, "/workspace/demo").issues.join("\n"),
        toml,
      ).toContain(expected);
    }
  });

  test("mergeCodexMcpConfig replaces the sole mcp_servers.codegraph section when no other sections exist", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const replaceOnlyCodex = mergeHostMcpConfig(
      "codex",
      [
        "[mcp_servers.codegraph]",
        'command = "/opt/other/codegraph"',
        'args = ["serve", "--mcp", "--no-watch", "--path", "/workspace/demo"]',
        "[mcp_servers.codegraph.env]",
        'CODEGRAPH_NO_DAEMON = "1"',
        'CODEGRAPH_NO_DOWNLOAD = "1"',
        'CODEGRAPH_NO_WATCHDOG = "1"',
        'DO_NOT_TRACK = "1"',
      ].join("\n"),
      spec,
    );
    expect(replaceOnlyCodex.ok).toBe(true);
    if (replaceOnlyCodex.ok) {
      expect(replaceOnlyCodex.alreadyMatched).toBe(false);
      expect(replaceOnlyCodex.text.startsWith("[mcp_servers.codegraph]\n")).toBe(true);
    }
  });

  test("mergeCodexMcpConfig preserves CRLF line endings when merging into a CRLF Codex config", () => {
    const spec = buildCodegraphLaunchSpec("/workspace/demo");
    const crlfMerged = mergeHostMcpConfig("codex", 'model = "gpt-5"\r\n', spec);
    expect(crlfMerged.ok).toBe(true);
    if (crlfMerged.ok) {
      expect(crlfMerged.alreadyMatched).toBe(false);
      expect(crlfMerged.text).toContain('model = "gpt-5"\r\n\r\n[mcp_servers.codegraph]\r\n');
      expect(crlfMerged.text.replaceAll("\r\n", "")).not.toContain("\n");
    }
  });

  test("inspectCodegraphGitignore accepts trailing unescaped spaces, refuses leading spaces, escaped trailing spaces, and repeated slashes, and counts a leading ! as a negation", () => {
    expect(inspectCodegraphGitignore("  /.codegraph/  \n# /.codegraph-wsl/\n.codegraph-wsl/sub\n")).toEqual([
      "/.codegraph/",
      "/.codegraph-wsl/",
    ]);
    expect(inspectCodegraphGitignore("/.codegraph/   \t\n/.codegraph-wsl/  \n")).toEqual([]);
    expect(inspectCodegraphGitignore("/.codegraph/\\ \n/.codegraph-wsl/\n")).toEqual(["/.codegraph/"]);
    expect(inspectCodegraphGitignore(".code/graph\n.code/graph-wsl\n")).toEqual(["/.codegraph/", "/.codegraph-wsl/"]);
    expect(inspectCodegraphGitignore("///.codegraph///\n///.codegraph-wsl///\n")).toEqual([
      "/.codegraph/",
      "/.codegraph-wsl/",
    ]);
    expect(inspectCodegraphGitignore("/.codegraph/\n/.codegraph-wsl/\n! /.codegraph/\n")).toEqual(["/.codegraph/"]);
    expect(inspectCodegraphGitignore("/.codegraph/\n/.codegraph-wsl/\n  !/.codegraph/\n")).toEqual([]);
  });

  test("buildCodegraphProbeEnv forwards only allowlisted OS/runtime variables and strips daemon overrides, secrets, and hijack vars", () => {
    const allowlisted: Record<string, string> = {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: "/home/dev",
      TMPDIR: "/tmp/superman-probe",
      TEMP: "/tmp/win-temp",
      TMP: "/tmp/win-tmp",
      USER: "dev",
      LOGNAME: "dev",
      LANG: "en_US.UTF-8",
      LC_ALL: "C.UTF-8",
      LC_CTYPE: "UTF-8",
      TERM: "xterm-256color",
      TZ: "UTC",
      SYSTEMROOT: "C:\\Windows",
      COMSPEC: "C:\\Windows\\System32\\cmd.exe",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      WINDIR: "C:\\Windows",
      USERPROFILE: "C:\\Users\\dev",
      XDG_CACHE_HOME: "/home/dev/.cache",
      XDG_CONFIG_HOME: "/home/dev/.config",
      XDG_RUNTIME_DIR: "/run/user/1000",
    };

    const forbidden: Record<string, string> = {
      CODEGRAPH_DAEMON_SOCKET: "/tmp/evil-daemon.sock",
      CODEGRAPH_DAEMON_HOST: "127.0.0.1:9999",
      CODEGRAPH_DAEMON_INTERNAL: "1",
      CODEGRAPH_FORCE_WATCH: "1",
      CODEGRAPH_EXTRA: "untrusted",
      SUPERMAN_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----",
      SUPERMAN_APP_KEY_PATH: "/secret/superman-app.pem",
      SUPERMAN_APP_ID: "123456",
      SUPERMAN_DENO_BIN: "/opt/deno/bin/deno",
      GH_TOKEN: "ghs_secret_token",
      GITHUB_TOKEN: "ghp_secret_token",
      NPM_TOKEN: "npm_secret_token",
      AWS_SECRET_ACCESS_KEY: "aws_secret",
      SECRET_TOKEN: "arbitrary-secret",
      NODE_OPTIONS: "--require=/tmp/hijack.cjs",
      NODE_EXTRA_CA_CERTS: "/tmp/rogue-ca.pem",
      NODE_PATH: "/tmp/hijack-modules",
      DENO_DIR: "/tmp/deno-cache",
      DENO_AUTH_TOKENS: "secret@registry.example",
      DENO_CERT: "/tmp/rogue-deno-ca.pem",
      LD_PRELOAD: "/tmp/evil.so",
      LD_LIBRARY_PATH: "/tmp/evil-lib",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      DYLD_LIBRARY_PATH: "/tmp/evil-dylib",
      HTTP_PROXY: "http://127.0.0.1:8080",
      HTTPS_PROXY: "http://127.0.0.1:8080",
      ALL_PROXY: "socks5://127.0.0.1:1080",
      NO_PROXY: "*",
      BASH_ENV: "/tmp/evil.sh",
    };

    const result = buildCodegraphProbeEnv({
      ...allowlisted,
      ...forbidden,
      CODEGRAPH_NO_DAEMON: "0",
      CODEGRAPH_NO_DOWNLOAD: "0",
      CODEGRAPH_NO_WATCHDOG: "0",
      DO_NOT_TRACK: "0",
    });

    expect(result).toEqual({ ...allowlisted, ...CODEGRAPH_OPT_OUT_ENV });
    for (const key of Object.keys(forbidden)) {
      expect(Object.hasOwn(result, key), `leaked env var ${key}`).toBe(false);
    }
  });

  test("buildCodegraphProbeEnv omits undefined and empty-string allowlisted variables", () => {
    const emptyAndUnset = buildCodegraphProbeEnv({
      PATH: undefined,
      HOME: "",
      TMPDIR: "",
      USER: undefined,
      SECRET_TOKEN: "leaked",
    });
    expect(emptyAndUnset).toEqual({ ...CODEGRAPH_OPT_OUT_ENV });
    expect(Object.hasOwn(emptyAndUnset, "PATH")).toBe(false);
    expect(Object.hasOwn(emptyAndUnset, "HOME")).toBe(false);
    expect(Object.hasOwn(emptyAndUnset, "TMPDIR")).toBe(false);
    expect(Object.hasOwn(emptyAndUnset, "USER")).toBe(false);
    expect(Object.hasOwn(emptyAndUnset, "SECRET_TOKEN")).toBe(false);
  });
});
