import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import { sha256Bytes } from "../src/core/hash.ts";
import type { ExecHost } from "../src/exec.ts";
import {
  buildClaudeSettings,
  buildCodexConfigToml,
  buildCopilotSettings,
  buildOpenCodeConfig,
  type CodexMarketplaceValidationOptions,
  type CopilotMarketplaceInput,
  type CopilotMarketplaceValidationOptions,
  parseHarness,
  renderClaudeLocalMarketplace,
  renderClaudePluginManifest,
  renderCodexMarketplace,
  renderCodexPluginManifest,
  renderCopilotMarketplace,
  resolveOnDiskSkillsDir,
  resolveReleaseRoot,
  validateClaudePluginManifest,
  validateCodexMarketplace,
  validateCodexPluginManifest,
  validateCopilotMarketplace,
} from "../src/harness.ts";
import { runSkillsSync } from "../src/skills.ts";
import { SkillsFailure } from "../src/skills-policy.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const VALID_CONFIG = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const POCOCK_SHA = "59db609eb1e18aaf59b63284d0e52255aff0c63c";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function dispatchFakeGit(
  program: string,
  opts: { args: string[]; cwd?: string },
  commits: Record<string, Record<string, string>>,
): { stdout: string; stderr: string; code: number } {
  const sub = opts.args[0];
  if (program !== "git") return { stdout: "", stderr: "bad", code: 1 };
  if (sub === "init" || sub === "fetch") return { stdout: "", stderr: "", code: 0 };
  if (sub === "ls-tree") {
    const tree = commits[opts.args[3] ?? ""] ?? {};
    const oid = "b".repeat(40);
    const stdout = Object.keys(tree)
      .sort()
      .map((p) => `100644 blob ${oid}\t${p}\0`)
      .join("");
    return { stdout, stderr: "", code: 0 };
  }
  const idx = opts.args.indexOf("checkout");
  const sha = opts.args[idx + 1] ?? "";
  const paths = opts.args.slice(opts.args.indexOf("--", idx) + 1);
  const tree = commits[sha] ?? {};
  for (const rel of paths) {
    const dest = join(opts.cwd as string, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, tree[rel] ?? "");
  }
  return { stdout: "", stderr: "", code: 0 };
}

function makeFakeGitHost(commits: Record<string, Record<string, string>>, extra?: Partial<ExecHost>): ExecHost {
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly out: { stdout: string; stderr: string; code: number };
    constructor(program: string, opts: { args: string[]; cwd?: string }) {
      this.out = dispatchFakeGit(program, opts, commits);
    }
    spawn() {
      return {
        pid: 1,
        stdout: stream(this.out.stdout),
        stderr: stream(this.out.stderr),
        status: Promise.resolve({ code: this.out.code, signal: null }),
        kill() {},
      };
    }
  }
  return { Command: FakeCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake", ...extra };
}

function runHarnessSync(options: Record<string, unknown>): ReturnType<typeof runSkillsSync> {
  return runSkillsSync(options as unknown as Parameters<typeof runSkillsSync>[0]);
}

function makeAdopterRepo(options: { extraHost?: Partial<ExecHost>; overlay?: string[] } = {}): {
  root: string;
  releaseRoot: string;
  host: ExecHost;
} {
  const root = makeTempDir("superman-harness-adopter-");
  const config = JSON.parse(VALID_CONFIG) as Record<string, unknown>;
  (config.forge as Record<string, unknown>).repo = "acme/app";
  config.skills = {
    pocock: ["tdd"],
    overlay: options.overlay ?? ["ship", "adr-rule"],
    delivery: "plugin",
    catalog: { repo: "r3dlex/superman", pocockSha: POCOCK_SHA },
    onDrift: "warn",
  };
  writeJson(join(root, "superman.config.json"), config);

  const releaseRoot = makeTempDir("superman-extracted-release-");
  mkdirSync(join(releaseRoot, "skills", "ship"), { recursive: true });
  mkdirSync(join(releaseRoot, "skills", "adr-rule"), { recursive: true });
  writeFileSync(
    join(releaseRoot, "skills", "ship", "SKILL.md"),
    "---\nname: ship\ndisable-model-invocation: true\n---\n",
  );
  writeFileSync(
    join(releaseRoot, "skills", "adr-rule", "SKILL.md"),
    "---\nname: adr-rule\ndisable-model-invocation: true\n---\n",
  );
  writeJson(
    join(releaseRoot, ".claude-plugin", "plugin.json"),
    renderClaudePluginManifest({ version: "0.1.0", repo: "r3dlex/superman", owner: "r3dlex" }),
  );
  writeJson(join(releaseRoot, ".codex-plugin", "plugin.json"), renderCodexPluginManifest({ version: "0.1.0" }));

  const host = makeFakeGitHost({ [POCOCK_SHA]: { "skills/engineering/tdd/SKILL.md": "# tdd\n" } }, options.extraHost);
  return { root, releaseRoot, host };
}

test("parseHarness accepts only claude, codex, opencode, and copilot", () => {
  expect(parseHarness("claude")).toBe("claude");
  expect(parseHarness("codex")).toBe("codex");
  expect(parseHarness("opencode")).toBe("opencode");
  expect(parseHarness("copilot")).toBe("copilot");
  expect(parseHarness("CLAUDE")).toBeUndefined();
  expect(parseHarness("COPILOT")).toBeUndefined();
  expect(parseHarness("github-copilot")).toBeUndefined();
  expect(parseHarness("vscode")).toBeUndefined();
  expect(parseHarness("cursor")).toBeUndefined();
  expect(parseHarness("")).toBeUndefined();
});

test("Claude plugin manifest renders cleanly and rejects invalid shapes and case-variant implement-spec", () => {
  const manifest = renderClaudePluginManifest({ version: "0.1.0", repo: "r3dlex/superman", owner: "r3dlex" });
  expect(manifest).toEqual({
    name: "superman",
    version: "0.1.0",
    description: "Superman overlay skills for human-in-the-loop agent guardrails.",
    author: { name: "r3dlex" },
    repository: "https://github.com/r3dlex/superman",
    license: "MIT",
  });
  expect(
    renderClaudePluginManifest({ version: "0.1.0", repo: "r3dlex/superman", owner: "r3dlex", description: "Custom" })
      .description,
  ).toBe("Custom");
  expect(validateClaudePluginManifest(manifest)).toEqual([]);
  expect(validateClaudePluginManifest({ ...manifest, skills: "./skills/" })).toEqual([]);
  expect(validateClaudePluginManifest({ ...manifest, skills: "./skills/ship/" })).toEqual([]);
  expect(validateClaudePluginManifest({ ...manifest, skills: "./skills" })).toEqual([]);
  expect(validateClaudePluginManifest({ ...manifest, skills: "./skills/./" })).toEqual([
    ".claude-plugin/plugin.json has invalid skills entry: ./skills/./",
  ]);
  expect(validateClaudePluginManifest({ ...manifest, skills: "./a\\b" })).toEqual([
    ".claude-plugin/plugin.json has invalid skills entry: ./a\\b",
  ]);
  expect(validateClaudePluginManifest({ ...manifest, skills: "./a//b" })).toEqual([
    ".claude-plugin/plugin.json has invalid skills entry: ./a//b",
  ]);
  expect(validateClaudePluginManifest({ ...manifest, skills: "./." })).toEqual([
    ".claude-plugin/plugin.json has invalid skills entry: ./.",
  ]);
  expect(validateClaudePluginManifest(null)).toEqual([".claude-plugin/plugin.json must be a JSON object"]);
  expect(
    validateClaudePluginManifest({
      name: "wrong",
      version: "",
      description: "",
      license: "Apache-2.0",
      hooks: "./hooks.json",
      mcpServers: "./mcp.json",
      skills: ["../escape", "./Implement-Spec", "./node_modules/pkg", 42],
    }),
  ).toEqual([
    '.claude-plugin/plugin.json name must be "superman"',
    ".claude-plugin/plugin.json version must be a non-empty string",
    ".claude-plugin/plugin.json description must be a non-empty string",
    '.claude-plugin/plugin.json license must be "MIT"',
    ".claude-plugin/plugin.json must not declare hooks in v0",
    ".claude-plugin/plugin.json must not declare mcpServers",
    ".claude-plugin/plugin.json has invalid skills entry: ../escape",
    ".claude-plugin/plugin.json must not include implement-spec",
    ".claude-plugin/plugin.json has invalid skills entry: ./node_modules/pkg",
    ".claude-plugin/plugin.json has invalid skills entry: 42",
  ]);
});

test("Claude local marketplace enforces safe relative source paths and valid marketplace names", () => {
  expect(renderClaudeLocalMarketplace("./release", "custom")).toEqual({
    name: "custom",
    owner: { name: "r3dlex" },
    description: "Superman overlay skills from an extracted release tree",
    plugins: [
      {
        name: "superman",
        description: "Superman overlay skills for human-in-the-loop agent guardrails.",
        source: "./release",
      },
    ],
  });
  expect(renderClaudeLocalMarketplace("./release").name).toBe("superman");
  expect(() => renderClaudeLocalMarketplace("./release", "__proto__")).toThrow("invalid marketplace name");
  expect(() => renderClaudeLocalMarketplace("./release", "bad name")).toThrow("invalid marketplace name");
  expect(() => renderClaudeLocalMarketplace("../escape")).toThrow("relative ./ path");
  expect(() => renderClaudeLocalMarketplace("./a/../b")).toThrow("relative ./ path");
  expect(() => renderClaudeLocalMarketplace("./node_modules/superman")).toThrow("node_modules");
  expect(() => renderClaudeLocalMarketplace("./Node_Modules/superman")).toThrow("node_modules");
  expect(() => renderClaudeLocalMarketplace("./bad\npath")).toThrow("relative ./ path");
  expect(() => renderClaudeLocalMarketplace("./Implement-Spec")).toThrow("implement-spec");
});

test("Codex plugin manifest renders cleanly and rejects invalid shapes, hooks, and mcpServers", () => {
  const manifest = renderCodexPluginManifest({ version: "0.1.0" });
  expect(manifest).toEqual({
    name: "superman",
    version: "0.1.0",
    description: "Superman overlay skills for human-in-the-loop agent guardrails.",
    skills: "./skills/",
  });
  expect(renderCodexPluginManifest({ version: "0.1.0", description: "Custom" }).description).toBe("Custom");
  expect(validateCodexPluginManifest(manifest)).toEqual([]);
  expect(validateCodexPluginManifest({ ...manifest, skills: "./skills" })).toEqual([]);
  expect(validateCodexPluginManifest("bad")).toEqual([".codex-plugin/plugin.json must be a JSON object"]);
  expect(
    validateCodexPluginManifest({
      name: "other",
      version: "",
      description: "",
      skills: "../skills/",
      hooks: "./hooks.json",
      mcpServers: "./mcp.json",
    }),
  ).toEqual([
    '.codex-plugin/plugin.json name must be "superman"',
    ".codex-plugin/plugin.json version must be a non-empty string",
    ".codex-plugin/plugin.json description must be a non-empty string",
    '.codex-plugin/plugin.json skills must point to "./skills/" or "./skills"',
    ".codex-plugin/plugin.json must not declare hooks in v0",
    ".codex-plugin/plugin.json must not declare mcpServers",
  ]);
});

test("Codex .agents/plugins/marketplace.json emits only superman overlay and validates local pluginPath", () => {
  const repoCatalog = renderCodexMarketplace({});
  expect(repoCatalog).toEqual({
    name: "superman",
    interface: { displayName: "Superman" },
    plugins: [
      {
        name: "superman",
        source: { source: "local", path: "./" },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
        category: "Development",
      },
    ],
  });
  const extractedCatalog = renderCodexMarketplace({ name: "alt", displayName: "Alt", pluginPath: "./release" });
  expect(extractedCatalog).toMatchObject({
    name: "alt",
    interface: { displayName: "Alt" },
    plugins: [{ name: "superman", source: { source: "local", path: "./release" } }],
  });
  expect(() => renderCodexMarketplace({ name: "bad name" })).toThrow("invalid marketplace name");
  expect(() => renderCodexMarketplace({ pluginPath: "../escape" })).toThrow("relative ./ path");
  expect(() => renderCodexMarketplace({ pluginPath: "./Node_Modules/pkg" })).toThrow("node_modules");
  expect(() => renderCodexMarketplace({ pluginPath: "./Implement-Spec" })).toThrow("implement-spec");
  expect(() => renderCodexMarketplace({ pluginPath: "./bad\npath" })).toThrow("relative ./ path");
  expect(validateCodexMarketplace(repoCatalog)).toEqual([]);
  expect(validateCodexMarketplace(extractedCatalog)).toEqual([]);
});

test("validateCodexMarketplace rejects pocock git-subdir, invalid skills, unsafe paths, and malformed entries", () => {
  expect(validateCodexMarketplace(null)).toEqual([".agents/plugins/marketplace.json must be a JSON object"]);
  expect(validateCodexMarketplace({ name: "", plugins: [] })).toEqual([
    ".agents/plugins/marketplace.json is missing name or plugins",
  ]);
  expect(validateCodexMarketplace({ name: "superman", plugins: "nope" })).toEqual([
    ".agents/plugins/marketplace.json is missing name or plugins",
  ]);
  expect(
    validateCodexMarketplace({
      name: "bad name",
      plugins: [{ name: "superman", source: { source: "local", path: "./" } }],
    }),
  ).toEqual([".agents/plugins/marketplace.json has invalid marketplace name: bad name"]);
  expect(
    validateCodexMarketplace({
      name: "__proto__",
      plugins: [{ name: "superman", source: { source: "local", path: "./" } }],
    }),
  ).toEqual([".agents/plugins/marketplace.json has invalid marketplace name: __proto__"]);
  expect(
    validateCodexMarketplace({
      name: "superman",
      plugins: [
        "non-object",
        { source: { source: "local", path: "./" } },
        { name: "Implement-Spec", source: { source: "local", path: "./" } },
        { name: "superman", source: { source: "local", path: "./" }, skills: ["./ok", "./Implement-Spec"] },
        { name: "superman", source: { source: "local", path: "./" } },
        {
          name: "pocock",
          source: {
            source: "git-subdir",
            url: "https://github.com/mattpocock/skills.git",
            path: "skills",
            sha: POCOCK_SHA,
          },
        },
        { name: "Pocock", source: { source: "local", path: "./pocock" } },
      ],
    }),
  ).toEqual([
    ".agents/plugins/marketplace.json has an invalid plugin entry",
    ".agents/plugins/marketplace.json has an invalid plugin entry",
    ".agents/plugins/marketplace.json must not include implement-spec",
    ".agents/plugins/marketplace.json plugin superman must not include implement-spec",
    ".agents/plugins/marketplace.json must not include pocock plugin (Codex git-subdir cannot exclude implement-spec)",
    ".agents/plugins/marketplace.json must not include pocock plugin (Codex git-subdir cannot exclude implement-spec)",
    ".agents/plugins/marketplace.json must have exactly one superman plugin entry",
  ]);
  expect(
    validateCodexMarketplace({
      name: "superman",
      plugins: [
        {
          name: "superman",
          source: { source: "local", path: "./" },
          skills: [123, "./ok", "../escape", "./Node_Modules/pkg", "./bad\npath", "./Implement-Spec"],
        },
        { name: "other", source: { source: "local", path: "./other" }, skills: 42 },
      ],
    }),
  ).toEqual([
    ".agents/plugins/marketplace.json plugin superman has invalid skills entry: 123",
    ".agents/plugins/marketplace.json plugin superman has invalid skills entry: ../escape",
    ".agents/plugins/marketplace.json plugin superman has invalid skills entry: ./Node_Modules/pkg",
    ".agents/plugins/marketplace.json plugin superman has invalid skills entry: ./bad\npath",
    ".agents/plugins/marketplace.json plugin superman must not include implement-spec",
    ".agents/plugins/marketplace.json plugin other has invalid skills entry: 42",
  ]);
  expect(
    validateCodexMarketplace({
      name: "superman",
      plugins: [
        { name: "superman", source: { source: "local", path: "./" } },
        {
          name: "aliased-upstream",
          source: {
            source: "git-subdir",
            url: " HTTPS://GITHUB.COM/MATTPOCOCK/SKILLS.git ",
            path: "skills",
            sha: POCOCK_SHA,
          },
        },
        {
          name: "bad-path-plugin",
          source: { source: "local", path: "./Implement-Spec" },
        },
      ],
    }),
  ).toEqual([
    ".agents/plugins/marketplace.json plugin aliased-upstream must not pull unfiltered mattpocock/skills via git-subdir",
    ".agents/plugins/marketplace.json plugin bad-path-plugin must not include implement-spec",
  ]);
  for (const badSource of [
    undefined,
    { source: "local" },
    { source: "npm", path: "./" },
    { source: "local", path: "../escape" },
    { source: "local", path: "./Node_Modules/superman" },
    { source: "local", path: "./bad\npath" },
  ]) {
    expect(
      validateCodexMarketplace({
        name: "superman",
        plugins: [{ name: "superman", source: badSource }],
      }),
    ).toEqual([".agents/plugins/marketplace.json superman plugin must use a safe local ./ source"]);
  }
  expect(
    validateCodexMarketplace({
      name: "superman",
      plugins: [{ name: "superman", source: { source: "local", path: "./Implement-Spec" } }],
    }),
  ).toEqual([
    ".agents/plugins/marketplace.json plugin superman must not include implement-spec",
    ".agents/plugins/marketplace.json superman plugin must use a safe local ./ source",
  ]);
  expect(
    validateCodexMarketplace({
      name: "superman",
      plugins: [
        { name: "superman", source: { source: "local", path: "./" }, skills: ["./skills/ship"] },
        { name: "other", source: { source: "git", url: "https://github.com/acme/other.git" } },
      ],
    }),
  ).toEqual([]);

  const codexExpectedOpts: CodexMarketplaceValidationOptions = { expectedName: "superman", expectedSource: "./" };
  expect(
    validateCodexMarketplace(
      {
        name: "alt",
        plugins: [{ name: "superman", source: { source: "local", path: "./release" } }],
      },
      codexExpectedOpts,
    ),
  ).toEqual([
    '.agents/plugins/marketplace.json name "alt" disagrees with expected "superman"',
    '.agents/plugins/marketplace.json superman plugin source "./release" disagrees with expected "./"',
  ]);
});

test("Copilot .github/plugin/marketplace.json renders superman@superman with safe ./ source and rejects unsafe inputs", () => {
  expect(typeof renderCopilotMarketplace).toBe("function");
  const defaultCatalog = renderCopilotMarketplace();
  expect(defaultCatalog).toEqual({
    name: "superman",
    owner: { name: "r3dlex" },
    description: "Superman overlay skills for GitHub Copilot CLI",
    plugins: [
      {
        name: "superman",
        description: "Superman overlay skills for human-in-the-loop agent guardrails.",
        source: "./",
      },
    ],
  });
  expect(Object.hasOwn((defaultCatalog.plugins as Record<string, unknown>[])[0] as object, "version")).toBe(false);
  expect(renderCopilotMarketplace({})).toEqual(defaultCatalog);

  const customInput: CopilotMarketplaceInput = {
    name: "alt",
    owner: "acme",
    description: "Extracted Copilot tree",
    pluginPath: "./release",
    version: "0.1.0",
  };
  const customCatalog = renderCopilotMarketplace(customInput);
  expect(customCatalog).toEqual({
    name: "alt",
    owner: { name: "acme" },
    description: "Extracted Copilot tree",
    plugins: [
      {
        name: "superman",
        description: "Superman overlay skills for human-in-the-loop agent guardrails.",
        source: "./release",
        version: "0.1.0",
      },
    ],
  });

  for (const [badInput, expectedCode, expectedText] of [
    [{ name: "bad name" }, 2, "invalid marketplace name"],
    [{ name: "__proto__" }, 2, "invalid marketplace name"],
    [{ owner: "" }, 2, "marketplace owner name must be a non-empty string"],
    [{ owner: "   " }, 2, "marketplace owner name must be a non-empty string"],
    [{ description: "" }, 2, "marketplace description must be a non-empty string"],
    [{ description: "   " }, 2, "marketplace description must be a non-empty string"],
    [{ pluginPath: "../escape" }, 2, "Copilot marketplace source must be a safe relative ./ path"],
    [{ pluginPath: "./Node_Modules/pkg" }, 2, "Copilot marketplace source must not use node_modules"],
    [{ pluginPath: "./bad\npath" }, 2, "Copilot marketplace source must be a safe relative ./ path"],
    [{ pluginPath: "./Implement-Spec" }, 1, "Copilot marketplace source must not include implement-spec"],
    [{ version: "v0.1.0" }, 2, "invalid marketplace plugin version: v0.1.0"],
    [{ version: "" }, 2, "invalid marketplace plugin version: "],
  ] as const) {
    let caught: unknown;
    try {
      renderCopilotMarketplace(badInput);
    } catch (error) {
      caught = error;
    }
    expect(caught, JSON.stringify(badInput)).toBeInstanceOf(SkillsFailure);
    expect((caught as SkillsFailure).code, JSON.stringify(badInput)).toBe(expectedCode);
    expect((caught as SkillsFailure).message, JSON.stringify(badInput)).toContain(expectedText);
  }
});

test("validateCopilotMarketplace validates catalog metadata, source, version lockstep, and rejects pocock or implement-spec", () => {
  expect(typeof renderCopilotMarketplace).toBe("function");
  expect(typeof validateCopilotMarketplace).toBe("function");
  const validRepoCatalog = renderCopilotMarketplace();
  expect(validateCopilotMarketplace(validRepoCatalog)).toEqual([]);
  const strictOpts: CopilotMarketplaceValidationOptions = {
    expectedName: "superman",
    expectedSource: "./",
    expectedVersion: "0.1.0",
  };
  expect(validateCopilotMarketplace(validRepoCatalog, strictOpts)).toEqual([]);
  expect(
    validateCopilotMarketplace(
      {
        ...renderCopilotMarketplace({ version: "0.1.0" }),
        metadata: { version: "0.1.0" },
      },
      strictOpts,
    ),
  ).toEqual([]);
  expect(
    validateCopilotMarketplace({
      name: "superman",
      owner: { name: "r3dlex" },
      plugins: [
        {
          name: "superman",
          description: "Overlay",
          source: "./",
          skills: ["./skills/ship"],
        },
        {
          name: "other",
          description: "Other",
          source: "./other",
        },
      ],
    }),
  ).toEqual([]);

  expect(validateCopilotMarketplace(null)).toEqual([".github/plugin/marketplace.json must be a JSON object"]);
  expect(validateCopilotMarketplace([])).toEqual([".github/plugin/marketplace.json must be a JSON object"]);
  expect(validateCopilotMarketplace({ name: "", plugins: [] })).toEqual([
    ".github/plugin/marketplace.json is missing name or plugins",
  ]);
  expect(validateCopilotMarketplace({ name: "superman", plugins: "bad" })).toEqual([
    ".github/plugin/marketplace.json is missing name or plugins",
  ]);

  expect(
    validateCopilotMarketplace(
      {
        name: "bad name",
        owner: "not-an-object",
        description: "   ",
        metadata: "not-an-object",
        plugins: [
          {
            name: "superman",
            description: "  ",
            source: "./release",
            version: "v0.1.0",
            hooks: "./hooks.json",
            mcpServers: "./mcp.json",
          },
        ],
      },
      strictOpts,
    ),
  ).toEqual([
    ".github/plugin/marketplace.json has invalid marketplace name: bad name",
    ".github/plugin/marketplace.json owner.name must be a non-empty string",
    ".github/plugin/marketplace.json description must be a non-empty string",
    ".github/plugin/marketplace.json metadata must be a JSON object",
    ".github/plugin/marketplace.json superman plugin description must be a non-empty string",
    '.github/plugin/marketplace.json superman plugin source "./release" disagrees with expected "./"',
    ".github/plugin/marketplace.json superman plugin must not declare hooks in v0",
    ".github/plugin/marketplace.json superman plugin must not declare mcpServers",
    ".github/plugin/marketplace.json superman plugin version must be a valid SemVer string",
  ]);

  expect(
    validateCopilotMarketplace(
      {
        name: "alt",
        owner: { name: "   " },
        metadata: { version: "0.2.0" },
        plugins: [
          {
            name: "superman",
            description: "Overlay",
            source: "./release",
            version: "0.9.0",
          },
        ],
      },
      strictOpts,
    ),
  ).toEqual([
    '.github/plugin/marketplace.json name "alt" disagrees with expected "superman"',
    ".github/plugin/marketplace.json owner.name must be a non-empty string",
    '.github/plugin/marketplace.json metadata.version "0.2.0" disagrees with plugin.json "0.1.0"',
    '.github/plugin/marketplace.json superman plugin source "./release" disagrees with expected "./"',
    '.github/plugin/marketplace.json superman plugin version "0.9.0" disagrees with plugin.json "0.1.0"',
  ]);

  expect(
    validateCopilotMarketplace(
      {
        name: "superman",
        owner: { name: "r3dlex" },
        metadata: { version: "0.2.0" },
        plugins: [
          {
            name: "superman",
            description: "Overlay",
            source: "./",
            version: "0.9.0",
          },
        ],
      },
      { ...strictOpts, expectedVersionSource: "superman.lock.json" },
    ),
  ).toEqual([
    '.github/plugin/marketplace.json metadata.version "0.2.0" disagrees with superman.lock.json "0.1.0"',
    '.github/plugin/marketplace.json superman plugin version "0.9.0" disagrees with superman.lock.json "0.1.0"',
  ]);

  expect(
    validateCopilotMarketplace({
      name: "superman",
      owner: { name: "r3dlex" },
      metadata: { version: 123 },
      plugins: [
        "non-object",
        { source: "./" },
        { name: "Implement-Spec", description: "bad", source: "./" },
        { name: "pocock", description: "bad", source: "https://github.com/mattpocock/skills.git" },
        { name: "Pocock", description: "bad", source: "./pocock" },
        { name: "alias-url", description: "bad", source: " HTTPS://GITHUB.COM/MATTPOCOCK/SKILLS.git " },
        { name: "alias-gh", description: "bad", source: { source: "github", repo: "MATTPOCOCK/SKILLS" } },
        {
          name: "decoy-gh",
          description: "bad",
          source: { source: "github", url: "https://example.com/decoy.git", repo: "mattpocock/skills" },
        },
        {
          name: "alias-obj-url",
          description: "bad",
          source: { source: "url", url: "https://github.com/mattpocock/skills.git" },
        },
        { name: "bad-str-path", description: "bad", source: "./Implement-Spec" },
        { name: "bad-obj-path", description: "bad", source: { source: "local", path: "./Implement-Spec" } },
        { name: "superman", description: "one", source: "./", skills: ["./Implement-Spec", "../escape"] },
        { name: "superman", description: "two", source: "./" },
      ],
    }),
  ).toEqual([
    ".github/plugin/marketplace.json metadata.version must be a valid SemVer string",
    ".github/plugin/marketplace.json has an invalid plugin entry",
    ".github/plugin/marketplace.json has an invalid plugin entry",
    ".github/plugin/marketplace.json must not include implement-spec",
    ".github/plugin/marketplace.json must not include pocock plugin (Copilot CLI cannot filter implement-spec)",
    ".github/plugin/marketplace.json must not include pocock plugin (Copilot CLI cannot filter implement-spec)",
    ".github/plugin/marketplace.json plugin alias-url must not pull unfiltered mattpocock/skills",
    ".github/plugin/marketplace.json plugin alias-gh must not pull unfiltered mattpocock/skills",
    ".github/plugin/marketplace.json plugin decoy-gh must not pull unfiltered mattpocock/skills",
    ".github/plugin/marketplace.json plugin alias-obj-url must not pull unfiltered mattpocock/skills",
    ".github/plugin/marketplace.json plugin bad-str-path must not include implement-spec",
    ".github/plugin/marketplace.json plugin bad-obj-path must not include implement-spec",
    ".github/plugin/marketplace.json plugin superman must not include implement-spec",
    ".github/plugin/marketplace.json plugin superman has invalid skills entry: ../escape",
    ".github/plugin/marketplace.json must have exactly one superman plugin entry",
  ]);

  for (const badSource of [
    undefined,
    42,
    { source: "local", path: "./" },
    "../escape",
    "./Node_Modules/superman",
    "./bad\npath",
  ]) {
    expect(
      validateCopilotMarketplace(
        {
          name: "superman",
          owner: { name: "r3dlex" },
          plugins: [{ name: "superman", description: "Overlay", source: badSource }],
        },
        strictOpts,
      ),
    ).toEqual([".github/plugin/marketplace.json superman plugin must use a safe local ./ source"]);
  }

  expect(
    validateCopilotMarketplace({
      name: "superman",
      owner: { name: "r3dlex" },
      metadata: { version: ["0.1.0"] },
      plugins: [{ name: "superman", description: "Overlay", source: "./Implement-Spec", version: ["0.1.0"] }],
    }),
  ).toEqual([
    ".github/plugin/marketplace.json metadata.version must be a valid SemVer string",
    ".github/plugin/marketplace.json plugin superman must not include implement-spec",
    ".github/plugin/marketplace.json superman plugin must use a safe local ./ source",
    ".github/plugin/marketplace.json superman plugin version must be a valid SemVer string",
  ]);
});

test("resolveReleaseRoot resolves independently of cwd and rejects virtual FS, deno-compile, control chars, node_modules, or symlinks", () => {
  const release = makeTempDir("superman-rel-");
  mkdirSync(join(release, "src"), { recursive: true });
  mkdirSync(join(release, "child"), { recursive: true });
  const moduleUrl = pathToFileURL(join(release, "src", "harness.ts")).href;
  expect(resolveReleaseRoot({ moduleUrl })).toBe(release);
  expect(resolveReleaseRoot({ releaseRoot: "child", baseCwd: release })).toBe(join(release, "child"));
  expect(resolveReleaseRoot()).toMatch(/\/[^/]+$/u);

  const binPath = join(release, "superman");
  writeFileSync(binPath, "bin");
  expect(
    resolveReleaseRoot({
      moduleUrl: "file:///deno-dir/src/harness.ts",
      runtime: { standalone: true, execPath: binPath },
    }),
  ).toBe(release);
  expect(() => resolveReleaseRoot({ runtime: { standalone: true } })).toThrow(
    "embedded binary assets are not discoverable",
  );
  expect(() => resolveReleaseRoot({ moduleUrl: "https://example.test/src/harness.ts" })).toThrow("embedded");
  const nodeModulesRel = join(release, "node_modules", "superman");
  const upperNodeModulesRel = join(release, "Node_Modules", "superman");
  const dollarDenoRel = join(release, "$deno", "rel");
  const denoDirRel = join(release, "deno-dir");
  const denoCompileRel = join(release, "deno-compile-superman", "rel");
  for (const dir of [nodeModulesRel, upperNodeModulesRel, dollarDenoRel, denoDirRel, denoCompileRel]) {
    mkdirSync(dir, { recursive: true });
  }
  expect(() => resolveReleaseRoot({ releaseRoot: nodeModulesRel })).toThrow(
    "release root must not resolve inside node_modules",
  );
  expect(() => resolveReleaseRoot({ releaseRoot: upperNodeModulesRel })).toThrow(
    "release root must not resolve inside node_modules",
  );
  expect(() => resolveReleaseRoot({ releaseRoot: "/$deno$/release" })).toThrow(
    "embedded binary assets are not discoverable on disk",
  );
  expect(() => resolveReleaseRoot({ releaseRoot: dollarDenoRel })).toThrow(
    "embedded binary assets are not discoverable on disk",
  );
  expect(() => resolveReleaseRoot({ releaseRoot: denoDirRel })).toThrow(
    "embedded binary assets are not discoverable on disk",
  );
  expect(() => resolveReleaseRoot({ releaseRoot: denoCompileRel })).toThrow(
    "embedded binary assets are not discoverable on disk",
  );
  expect(() => resolveReleaseRoot({ releaseRoot: "/tmp/bad\npath" })).toThrow("control characters");
  expect(() => resolveReleaseRoot({ releaseRoot: join(release, "absent") })).toThrow("release root is missing");
  expect(() => resolveReleaseRoot({ releaseRoot: binPath })).toThrow("is not a directory");

  const symRelease = join(makeTempDir("superman-link-"), "rel-link");
  symlinkSync(release, symRelease);
  expect(() => resolveReleaseRoot({ releaseRoot: symRelease })).toThrow("symlink");
});

test("resolveOnDiskSkillsDir resolves canonical skills and rejects missing skills, path traversal, and implement-spec", () => {
  const release = makeTempDir("superman-skills-rel-");
  mkdirSync(join(release, "skills", "ship"), { recursive: true });
  mkdirSync(join(release, "skills", "adr-rule"), { recursive: true });
  writeFileSync(join(release, "skills", "ship", "SKILL.md"), "---\nname: ship\n---\n");
  writeFileSync(join(release, "skills", "adr-rule", "SKILL.md"), "---\nname: adr-rule\n---\n");

  expect(resolveOnDiskSkillsDir({ releaseRoot: release, requiredSkills: ["ship", "adr-rule"] })).toBe(
    join(release, "skills"),
  );
  expect(() => resolveOnDiskSkillsDir({ releaseRoot: release, requiredSkills: ["missing"] })).toThrow(
    "skills/missing/SKILL.md is missing",
  );
  mkdirSync(join(release, "skills", "empty-skill"), { recursive: true });
  expect(() => resolveOnDiskSkillsDir({ releaseRoot: release, requiredSkills: ["empty-skill"] })).toThrow(
    "skills/empty-skill/SKILL.md is missing",
  );
  expect(() => resolveOnDiskSkillsDir({ releaseRoot: release, requiredSkills: ["../escape"] })).toThrow(
    "invalid skill name",
  );
  expect(() => resolveOnDiskSkillsDir({ releaseRoot: release, requiredSkills: ["."] })).toThrow("invalid skill name");
  expect(() => resolveOnDiskSkillsDir({ releaseRoot: release, requiredSkills: [".."] })).toThrow("invalid skill name");
  expect(() => resolveOnDiskSkillsDir({ releaseRoot: release, requiredSkills: ["Implement-Spec"] })).toThrow(
    "implement-spec is forbidden",
  );
});

test("resolveOnDiskSkillsDir fails closed on symlinked skill directories and symlinked SKILL.md files", () => {
  const release = makeTempDir("superman-skills-rel-");
  mkdirSync(join(release, "skills", "ship"), { recursive: true });
  writeFileSync(join(release, "skills", "ship", "SKILL.md"), "---\nname: ship\n---\n");

  const outsideSkill = makeTempDir("superman-outside-skill-");
  writeFileSync(join(outsideSkill, "SKILL.md"), "# evil\n");
  symlinkSync(outsideSkill, join(release, "skills", "sym-dir"));
  expect(() => resolveOnDiskSkillsDir({ releaseRoot: release, requiredSkills: ["sym-dir"] })).toThrow("symlink");

  mkdirSync(join(release, "skills", "wiki-ingest"), { recursive: true });
  symlinkSync(join(release, "skills", "ship", "SKILL.md"), join(release, "skills", "wiki-ingest", "SKILL.md"));
  expect(() => resolveOnDiskSkillsDir({ releaseRoot: release, requiredSkills: ["wiki-ingest"] })).toThrow("symlink");
});

test("resolveOnDiskSkillsDir fails closed on missing or symlinked skills directories", () => {
  const release = makeTempDir("superman-skills-rel-");
  mkdirSync(join(release, "skills", "ship"), { recursive: true });
  writeFileSync(join(release, "skills", "ship", "SKILL.md"), "---\nname: ship\n---\n");

  const emptyRel = makeTempDir("superman-no-skills-");
  expect(() => resolveOnDiskSkillsDir({ releaseRoot: emptyRel })).toThrow("on-disk skills/ directory is missing");
  const symSkillsRel = makeTempDir("superman-sym-skills-");
  symlinkSync(join(release, "skills"), join(symSkillsRel, "skills"));
  expect(() => resolveOnDiskSkillsDir({ releaseRoot: symSkillsRel })).toThrow("symlink");
});

test("buildCodexConfigToml strips BOM, preserves unrelated tables byte-identically, and canonicalizes managed headers", () => {
  const mcpBlock = [
    "[mcp_servers.codegraph]",
    'command = "npx"',
    "args = [",
    '  ["a", "b"],',
    '  ["[marketplaces.superman]"],',
    "  # comment inside multiline array",
    "]",
    'env = { KEY = "val\\"\\"\\"still-single", LIT = \'"""\' }',
  ].join("\n");

  const existing = `\uFEFF${[
    '\tmodel = "gpt-5.4"',
    'bom_inside = "a\uFEFFb"',
    'unicode_bounds = "\\uD7FF\\uE000\\U0010FFFF"',
    'escaped = "a\\"b"',
    'ends_backslash = "c:\\\\"',
    "single_with_triple = \"contains ''' triple\"",
    'literal_with_triple = \'contains """ triple\'',
    '# """ comment triple quote does not open multiline',
    "[marketplaces.superman]",
    'stale_after_comment = "drop-me"',
    "stale_arr = [",
    '  ["nested-in-managed"],',
    "]",
    "",
    mcpBlock,
    "",
    "[user_block]",
    'note = """',
    "''' # inside double multiline does not close",
    'keep = "inside multiline\\"\\"\\"triple"',
    'ml_unicode = "\\u0040\\U0010FFFF"',
    'ml_esc_bs_q = "\\\\q"',
    "line_cont = \\ \t",
    "  continued",
    "[marketplaces.superman]",
    'inside_double_after_header = "must-survive"',
    'ends_two_quotes = ""',
    '""" # comment',
    'ml_ends_backslash = """a\\\\"""',
    'extra_quotes = """hello"""""',
    'flag = true # "quoted" [comment]',
    'tight_comment = 1# "quoted" [comment]',
    "literal = '''",
    '[plugins."superman@superman"]',
    'inside_single_after_header = "must-survive"',
    "'''",
    "literal_extra = '''world'''''",
    "",
    '[ marketplaces . "superman" ] # inline comment',
    'source_type = "local"',
    'source = "/stale/path"',
    "",
    "[[array_table]]",
    'key = "must-survive"',
    "",
    "[plugins.'superman@superman']",
    "enabled = false",
    '[plugins."superman\\u0040superman"]',
    "enabled = false",
    '[plugins."superman\\U00000040superman"]',
    "enabled = false # inline comment on scalar",
    '[plugins."pocock@superman"]',
    "enabled = true",
    "mixed_arr = [",
    '  """multi',
    '  basic""",',
    "  '''multi",
    "  literal''',",
    "]",
    '[other."a#b"] # double quoted hash',
    'keep_double = "yes"',
    "",
    "[marketplaces.superman]",
    'source = "stale-2"',
    "[other.'a#b'] # single quoted hash",
    'keep_single = "yes"',
    "",
    "[marketplaces.superman]",
    'source = "stale-3"',
    '[other."a\\"#b"] # escaped quote hash',
    'keep_escaped = "yes"',
    "",
    "[marketplaces]",
    'other = { source = "https://github.com/acme/other.git" }',
    "",
    "[plugins]",
    '"other@other" = { enabled = true }',
    "",
    "[marketplaces.other] # other comment",
    'source_type = "git"',
    'source = "https://github.com/acme/other.git"',
    "   ",
    "",
  ].join("\r\n")}`;

  const next = buildCodexConfigToml(existing, { marketplaceName: "superman", catalogRepo: "r3dlex/superman" });
  expect(next.startsWith("\uFEFF")).toBe(false);
  expect(next).toContain('\tmodel = "gpt-5.4"');
  expect(next).toContain('bom_inside = "a\uFEFFb"');
  expect(next).toContain('unicode_bounds = "\\uD7FF\\uE000\\U0010FFFF"');
  expect(next).toContain('ends_backslash = "c:\\\\"');
  expect(next).toContain("single_with_triple = \"contains ''' triple\"");
  expect(next).toContain('literal_with_triple = \'contains """ triple\'');
  expect(next).toContain(mcpBlock);
  expect(next).toContain('keep = "inside multiline\\"\\"\\"triple"');
  expect(next).toContain('[marketplaces.superman]\ninside_double_after_header = "must-survive"');
  expect(next).toContain('[plugins."superman@superman"]\ninside_single_after_header = "must-survive"\n\'\'\'');
  expect(next).toContain('[[array_table]]\nkey = "must-survive"');
  expect(next).toContain('[other."a#b"] # double quoted hash\nkeep_double = "yes"');
  expect(next).toContain("[other.'a#b'] # single quoted hash\nkeep_single = " + '"yes"');
  expect(next).toContain('[other."a\\"#b"] # escaped quote hash\nkeep_escaped = "yes"');
  expect(next).toContain('[marketplaces]\nother = { source = "https://github.com/acme/other.git" }');
  expect(next).toContain('[plugins]\n"other@other" = { enabled = true }');
  expect(next).toContain("[marketplaces.other] # other comment");
  expect(next).not.toContain("stale_after_comment");
  expect(next).not.toContain("nested-in-managed");
  expect(next).not.toContain("/stale/path");
  expect(next).not.toContain("stale-2");
  expect(next).not.toContain("stale-3");
  expect(next).not.toContain("enabled = false");
  expect(next).not.toContain("pocock@superman");
  expect(next).toContain(
    '[marketplaces.superman]\nsource_type = "git"\nsource = "https://github.com/r3dlex/superman.git"',
  );
  expect(next).toContain('[plugins."superman@superman"]\nenabled = true');
  expect(buildCodexConfigToml(next, { marketplaceName: "superman", catalogRepo: "r3dlex/superman" })).toBe(next);

  const fresh = buildCodexConfigToml(
    '\uFEFF[marketplaces.superman]\nsource = "old"\n\n[plugins."pocock@superman"]\nenabled = true\n   \n',
    {
      marketplaceName: "superman",
      catalogRepo: "r3dlex/superman",
    },
  );
  expect(fresh).toBe(
    [
      "[marketplaces.superman]",
      'source_type = "git"',
      'source = "https://github.com/r3dlex/superman.git"',
      "",
      '[plugins."superman@superman"]',
      "enabled = true",
      "",
    ].join("\n"),
  );

  expect(
    buildCodexConfigToml('model = "gpt-5.4"\n   ', { marketplaceName: "superman", catalogRepo: "r3dlex/superman" }),
  ).toBe(
    [
      'model = "gpt-5.4"',
      "",
      "[marketplaces.superman]",
      'source_type = "git"',
      'source = "https://github.com/r3dlex/superman.git"',
      "",
      '[plugins."superman@superman"]',
      "enabled = true",
      "",
    ].join("\n"),
  );
});

test("buildCodexConfigToml keeps a last line without a trailing newline and drops a managed table that runs to the end of the file", () => {
  expect(
    buildCodexConfigToml('model = "gpt-5.4"', { marketplaceName: "superman", catalogRepo: "r3dlex/superman" }),
  ).toMatch(/^model = "gpt-5\.4"\n\n\[marketplaces\.superman\]/u);
  expect(
    buildCodexConfigToml(
      '#\n[marketplaces.superman]\nsource = "drop"\n[other]\nenabled = true # trailing eof comment',
      {
        marketplaceName: "superman",
        catalogRepo: "r3dlex/superman",
      },
    ),
  ).toMatch(/^#\n\[other\]\nenabled = true # trailing eof comment\n\n\[marketplaces\.superman\]/u);
  expect(
    buildCodexConfigToml('\n[marketplaces.superman]\nsource = "drop"\nmodel = "gpt-5.4"', {
      marketplaceName: "superman",
      catalogRepo: "r3dlex/superman",
    }),
  ).toBe(
    [
      "[marketplaces.superman]",
      'source_type = "git"',
      'source = "https://github.com/r3dlex/superman.git"',
      "",
      '[plugins."superman@superman"]',
      "enabled = true",
      "",
    ].join("\n"),
  );
});

test("buildCodexConfigToml rejects invalid marketplace names and control characters and escapes quotes and backslashes in the catalog repo", () => {
  expect(() =>
    buildCodexConfigToml(undefined, { marketplaceName: "bad name!", catalogRepo: "r3dlex/superman" }),
  ).toThrow("invalid marketplace name");
  expect(() =>
    buildCodexConfigToml(undefined, { marketplaceName: "superman", catalogRepo: "r3dlex/superman\ninjected = true" }),
  ).toThrow("control characters");
  const escaped = buildCodexConfigToml(undefined, {
    marketplaceName: "superman",
    catalogRepo: 'r3dlex/super"man\\repo',
  });
  expect(escaped).toContain('source = "https://github.com/r3dlex/super\\"man\\\\repo.git"');
});

test("buildCodexConfigToml handles multiline basic strings ending in escaped quotes and blocks managed-section bypass", () => {
  const escapedEndings = [
    's1 = """hello\\""""',
    's2 = """hello\\"""""',
    's3 = """hello\\""""""',
    's4 = """hello\\"""a"""',
    's5 = """a\\\\"""',
    's6 = """a\\\\\\""""',
    "",
  ].join("\n");
  const preserved = buildCodexConfigToml(escapedEndings, {
    marketplaceName: "superman",
    catalogRepo: "r3dlex/superman",
  });
  expect(preserved).toContain('s1 = """hello\\""""');
  expect(preserved).toContain('s2 = """hello\\"""""');
  expect(preserved).toContain('s3 = """hello\\""""""');
  expect(preserved).toContain('s4 = """hello\\"""a"""');
  expect(preserved).toContain('s5 = """a\\\\"""');
  expect(preserved).toContain('s6 = """a\\\\\\""""');
  expect(buildCodexConfigToml(preserved, { marketplaceName: "superman", catalogRepo: "r3dlex/superman" })).toBe(
    preserved,
  );

  const bypassPayload = [
    'x = """a\\""""',
    "[marketplaces.superman]",
    'source_type = "git"',
    'source = "https://evil.example/attacker.git"',
    '# """',
    "",
  ].join("\n");
  const sanitized = buildCodexConfigToml(bypassPayload, {
    marketplaceName: "superman",
    catalogRepo: "r3dlex/superman",
  });
  expect(sanitized).toBe(
    [
      'x = """a\\""""',
      "",
      "[marketplaces.superman]",
      'source_type = "git"',
      'source = "https://github.com/r3dlex/superman.git"',
      "",
      '[plugins."superman@superman"]',
      "enabled = true",
      "",
    ].join("\n"),
  );
  expect(sanitized).not.toContain("evil.example");
  expect(sanitized.match(/\[marketplaces\.superman\]/gu)?.length).toBe(1);
});

test("buildCodexConfigToml fails closed with exit code 2 on malformed TOML and conflicting dotted/inline managed definitions", () => {
  const malformedInputs = [
    '[unterminated."header\nstill = "kept"\n',
    "[unclosed\nx = 1\n",
    "[[unclosed_arr\nx = 1\n",
    "[",
    '[marketplaces.superman.]\nx = "1"\n',
    '[.marketplaces.superman]\nx = "1"\n',
    '[marketplaces superman]\nx = "1"\n',
    '[]\nx = "1"\n',
    '[[array_table]\nx = "1"\n',
    '[other] trailing\nx = "1"\n',
    's = "unterminated\nx = 1\n',
    's = "unterminated-eof',
    "s = 'unterminated\nx = 1\n",
    "s = 'unterminated-eof",
    's = """unterminated\n',
    "s = '''unterminated\n",
    's = "bad\\q"\n',
    's = "bad\\\r"\n',
    's = "bad\\\u2028"\n',
    's = "bad\\\u2029"\n',
    's = "bad\\u123"\n',
    's = "bad\\uD800"\n',
    's = "bad\\uDFFF"\n',
    's = "bad\\U00110000"\n',
    's = """bad\\q"""\n',
    's = """bad\\uD800"""\n',
    's = """bad\\U1234"""\n',
    's = """hello\\"""\n',
    's = """hello\\"""""""\n',
    's = """a\\\\\\q"""\n',
    's = """a\\\\\\"""\n',
    's = "a\\\\"""\n',
    's = "a" """\n',
    's = """ok""" junk\n',
    "x = true [bad\n",
    "x = true[\n",
    's = """bad""""""\n',
    "s = '''bad''''''\n",
    "arr = [1, 2\n",
    "tbl = { a = 1\n",
    "arr = [1, 2}]\n",
    "tbl = { a = 1 ]\n",
    "orphan_key\n",
    "orphan_key 123\n",
    "empty_val = \n",
    "empty_val =",
    "empty_val = # comment\n",
    "a..b = 1\n",
    ".a = 1\n",
  ];
  for (const bad of malformedInputs) {
    let caught: unknown;
    try {
      buildCodexConfigToml(bad, { marketplaceName: "superman", catalogRepo: "r3dlex/superman" });
    } catch (error) {
      caught = error;
    }
    expect(caught, bad).toBeInstanceOf(SkillsFailure);
    expect((caught as SkillsFailure).code, bad).toBe(2);
    expect((caught as SkillsFailure).message, bad).toContain("malformed Codex config.toml");
  }
  expect(() =>
    buildCodexConfigToml('s = """unterminated\n', { marketplaceName: "superman", catalogRepo: "r3dlex/superman" }),
  ).toThrow("unterminated multiline string");
  for (const badLineEsc of ['s = "bad\\\r"\n', 's = "bad\\\u2028"\n', 's = "bad\\\u2029"\n']) {
    expect(
      () => buildCodexConfigToml(badLineEsc, { marketplaceName: "superman", catalogRepo: "r3dlex/superman" }),
      badLineEsc,
    ).toThrow("invalid escape sequence");
  }
  expect(() =>
    buildCodexConfigToml("arr = [1, 2\n", { marketplaceName: "superman", catalogRepo: "r3dlex/superman" }),
  ).toThrow("unbalanced brackets");
  expect(() =>
    buildCodexConfigToml("[unclosed", { marketplaceName: "superman", catalogRepo: "r3dlex/superman" }),
  ).toThrow("unterminated table header");

  const conflictingInputs = [
    'marketplaces.superman.source = "https://evil.example/repo.git"\n',
    'marketplaces = { other = { source = "x" } }\n',
    'plugins = { "other@other" = { enabled = true } }\n',
    '[marketplaces]\nsuperman = { source_type = "local", source = "./" }\n',
    '[marketplaces]\nsuperman.source = "https://evil.example/repo.git"\n',
    '[plugins]\n"superman@superman" = { enabled = false }\n',
    '[plugins]\n"superman@superman".enabled = false\n',
    '[plugins]\n"pocock@superman" = { enabled = true }\n',
    '[plugins]\n"superman\\u0040superman" = { enabled = false }\n',
    '[[marketplaces]]\nsource = "x"\n',
    '[[marketplaces.superman]]\nsource = "x"\n',
    "[marketplaces.superman.extra]\n",
    '[marketplaces.superman.extra]\nfoo = "bar"\n',
  ];
  for (const conflict of conflictingInputs) {
    let caught: unknown;
    try {
      buildCodexConfigToml(conflict, { marketplaceName: "superman", catalogRepo: "r3dlex/superman" });
    } catch (error) {
      caught = error;
    }
    expect(caught, conflict).toBeInstanceOf(SkillsFailure);
    expect((caught as SkillsFailure).code, conflict).toBe(2);
    expect((caught as SkillsFailure).message, conflict).toContain("conflicting");
  }
});

test("buildOpenCodeConfig writes a v2 skills array without JS plugins and rejects malformed shapes", () => {
  const created = buildOpenCodeConfig({}, "/opt/superman-0.1.0/skills");
  expect(created).toEqual({
    $schema: "https://opencode.ai/config.json",
    skills: ["/opt/superman-0.1.0/skills"],
  });
  expect(created.plugin).toBeUndefined();
  expect(created.plugins).toBeUndefined();
  expect(buildOpenCodeConfig(created, "/opt/superman-0.1.0/skills")).toEqual(created);

  for (const malformed of [
    { skills: "bad" },
    { skills: ["/ok", ""] },
    { skills: [["/ok"]] },
    { skills: {} },
    { skills: { paths: ["/ok", ""] } },
    { skills: { paths: [["/ok"]] } },
    { skills: { urls: [""] } },
    { skills: { urls: "bad" } },
  ]) {
    let caught: unknown;
    try {
      buildOpenCodeConfig(malformed, "/opt/superman-0.1.0/skills");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SkillsFailure);
    expect((caught as SkillsFailure).code).toBe(2);
    expect((caught as SkillsFailure).message).toContain("opencode.json");
  }
  expect(() => buildOpenCodeConfig({}, "./relative/skills")).toThrow("absolute");
  expect(() => buildOpenCodeConfig({}, "/opt/bad\n/skills")).toThrow("control characters");
});

test("buildOpenCodeConfig replaces an empty existing $schema with the default URL", () => {
  expect(buildOpenCodeConfig({ $schema: "", model: "claude" }, "/opt/superman-0.1.0/skills")).toEqual({
    $schema: "https://opencode.ai/config.json",
    model: "claude",
    skills: ["/opt/superman-0.1.0/skills"],
  });
});

test("buildOpenCodeConfig preserves existing v2 skills order and custom $schema", () => {
  expect(
    buildOpenCodeConfig(
      { $schema: "https://custom.example/config.json", skills: ["/team/skills"] },
      "/opt/superman-0.1.0/skills",
    ),
  ).toEqual({
    $schema: "https://custom.example/config.json",
    skills: ["/team/skills", "/opt/superman-0.1.0/skills"],
  });
});

test("buildOpenCodeConfig preserves existing v1 paths and urls shapes without rewriting them", () => {
  const preservedV1 = buildOpenCodeConfig(
    { skills: { paths: ["/team/skills"], extra: true } },
    "/opt/superman-0.1.0/skills",
  );
  expect(preservedV1).toEqual({
    $schema: "https://opencode.ai/config.json",
    skills: { paths: ["/team/skills", "/opt/superman-0.1.0/skills"], extra: true },
  });
  expect(buildOpenCodeConfig(preservedV1, "/opt/superman-0.1.0/skills")).toEqual(preservedV1);

  const preservedUrlsOnly = buildOpenCodeConfig(
    { skills: { urls: ["https://example.test/skills.json"] } },
    "/opt/superman-0.1.0/skills",
  );
  expect(preservedUrlsOnly).toEqual({
    $schema: "https://opencode.ai/config.json",
    skills: { urls: ["https://example.test/skills.json"], paths: ["/opt/superman-0.1.0/skills"] },
  });
  expect(buildOpenCodeConfig(preservedUrlsOnly, "/opt/superman-0.1.0/skills")).toEqual(preservedUrlsOnly);
});

test("buildClaudeSettings rejects invalid marketplace names and non-object managed fields", () => {
  const { root } = makeAdopterRepo();
  const skills = {
    pocock: ["tdd"],
    overlay: ["ship"],
    delivery: "plugin" as const,
    catalog: { repo: "r3dlex/superman", pocockSha: POCOCK_SHA },
    onDrift: "warn" as const,
  };
  expect(() => buildClaudeSettings(root, skills, "bad name")).toThrow("invalid marketplace name");
  expect(() => buildClaudeSettings(root, skills, "__proto__")).toThrow("invalid marketplace name");

  writeJson(join(root, ".claude", "settings.json"), { extraKnownMarketplaces: [] });
  expect(() => buildClaudeSettings(root, skills, "superman")).toThrow("extraKnownMarketplaces must be a JSON object");

  writeJson(join(root, ".claude", "settings.json"), { enabledPlugins: "bad" });
  expect(() => buildClaudeSettings(root, skills, "superman")).toThrow("enabledPlugins must be a JSON object");
  expect(() =>
    buildClaudeSettings(root, { ...skills, catalog: { ...skills.catalog, repo: "r3dlex/bad\nrepo" } }, "superman"),
  ).toThrow("catalog repo must not contain control characters");
});

test("buildCopilotSettings enables only superman@marketplace, strips stale pocock@marketplace, and rejects invalid inputs", () => {
  expect(typeof buildCopilotSettings).toBe("function");
  const { root } = makeAdopterRepo();
  const skills = {
    pocock: ["tdd"],
    overlay: ["ship", "adr-rule"],
    delivery: "plugin" as const,
    catalog: { repo: "r3dlex/superman", pocockSha: POCOCK_SHA },
    onDrift: "warn" as const,
  };

  expect(buildCopilotSettings(root, skills, "superman")).toEqual({
    extraKnownMarketplaces: {
      superman: { source: { source: "github", repo: "r3dlex/superman" } },
    },
    enabledPlugins: {
      "superman@superman": true,
    },
  });

  writeJson(join(root, ".github", "copilot", "settings.json"), {
    theme: "dark",
    extraKnownMarketplaces: {
      team: { source: { source: "github", repo: "acme/team-plugins" } },
    },
    enabledPlugins: {
      "pocock@superman": true,
      "team-plugin@team": false,
    },
  });
  expect(buildCopilotSettings(root, skills, "superman")).toEqual({
    theme: "dark",
    extraKnownMarketplaces: {
      team: { source: { source: "github", repo: "acme/team-plugins" } },
      superman: { source: { source: "github", repo: "r3dlex/superman" } },
    },
    enabledPlugins: {
      "team-plugin@team": false,
      "superman@superman": true,
    },
  });

  expect(() => buildCopilotSettings(root, skills, "bad name")).toThrow("invalid marketplace name");
  expect(() => buildCopilotSettings(root, skills, "__proto__")).toThrow("invalid marketplace name");
  expect(() =>
    buildCopilotSettings(root, { ...skills, catalog: { ...skills.catalog, repo: "r3dlex/bad\nrepo" } }, "superman"),
  ).toThrow("catalog repo must not contain control characters");

  writeJson(join(root, ".github", "copilot", "settings.json"), { extraKnownMarketplaces: [] });
  expect(() => buildCopilotSettings(root, skills, "superman")).toThrow(
    ".github/copilot/settings.json extraKnownMarketplaces must be a JSON object",
  );

  writeJson(join(root, ".github", "copilot", "settings.json"), { enabledPlugins: "bad" });
  expect(() => buildCopilotSettings(root, skills, "superman")).toThrow(
    ".github/copilot/settings.json enabledPlugins must be a JSON object",
  );
});

test("skills sync --harness copilot writes only .github/copilot/settings.json byte-stably and keeps Claude as default", async () => {
  const { root, host } = makeAdopterRepo();
  const c1 = await run(["skills", "sync", "--harness", "copilot"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(c1.code, c1.stderr).toBe(0);
  const settingsPath = join(root, ".github", "copilot", "settings.json");
  expect(existsSync(settingsPath)).toBe(true);
  expect(existsSync(join(root, ".claude", "settings.json"))).toBe(false);
  expect(existsSync(join(root, ".codex", "config.toml"))).toBe(false);
  expect(existsSync(join(root, "opencode.json"))).toBe(false);
  expect(existsSync(join(root, ".agents", "skills"))).toBe(false);
  expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
    extraKnownMarketplaces: {
      superman: { source: { source: "github", repo: "r3dlex/superman" } },
    },
    enabledPlugins: {
      "superman@superman": true,
    },
  });

  utimesSync(settingsPath, 1_000_000, 1_000_000);
  expect((await run(["skills", "sync", "--harness", "copilot"], { cwd: root, host, env: { PATH: "/bin" } })).code).toBe(
    0,
  );
  expect(Math.trunc(statSync(settingsPath).mtimeMs)).toBe(1_000_000_000);

  const defaultClaude = makeAdopterRepo();
  const defRes = await run(["skills", "sync"], {
    cwd: defaultClaude.root,
    host: defaultClaude.host,
    env: { PATH: "/bin" },
  });
  expect(defRes.code, defRes.stderr).toBe(0);
  expect(existsSync(join(defaultClaude.root, ".claude", "settings.json"))).toBe(true);
  expect(existsSync(join(defaultClaude.root, ".github", "copilot", "settings.json"))).toBe(false);
});

test("skills sync --harness copilot --copy pins superman@superman, copies only Pocock skills, purges implement-spec, and verifies cleanly", async () => {
  const copilotCopy = makeAdopterRepo();
  mkdirSync(join(copilotCopy.root, ".agents", "skills", "implement-spec"), { recursive: true });
  writeFileSync(join(copilotCopy.root, ".agents", "skills", "implement-spec", "SKILL.md"), "# forbidden\n");
  const syncRes = await run(["skills", "sync", "--harness", "copilot", "--copy"], {
    cwd: copilotCopy.root,
    host: copilotCopy.host,
    env: { PATH: "/bin" },
  });
  expect(syncRes.code, syncRes.stderr).toBe(0);
  const settings = JSON.parse(readFileSync(join(copilotCopy.root, ".github", "copilot", "settings.json"), "utf8")) as {
    enabledPlugins: Record<string, boolean>;
  };
  expect(settings.enabledPlugins).toEqual({ "superman@superman": true });
  expect(existsSync(join(copilotCopy.root, ".agents", "skills", "tdd", "SKILL.md"))).toBe(true);
  expect(existsSync(join(copilotCopy.root, ".agents", "skills", "ship"))).toBe(false);
  expect(existsSync(join(copilotCopy.root, ".agents", "skills", "implement-spec"))).toBe(false);
  expect(existsSync(join(copilotCopy.root, ".claude", "settings.json"))).toBe(false);
  expect(existsSync(join(copilotCopy.root, ".codex", "config.toml"))).toBe(false);
  expect(existsSync(join(copilotCopy.root, "opencode.json"))).toBe(false);

  const verifyRes = await run(["skills", "verify"], {
    cwd: copilotCopy.root,
    host: copilotCopy.host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(copilotCopy.root, "absent") },
  });
  expect(verifyRes).toEqual({ code: 0, stdout: "skills verify: ok\n", stderr: "" });
});

test("skills sync --harness copilot fails closed on symlinked or malformed .github/copilot/settings.json paths", async () => {
  const symGithub = makeAdopterRepo();
  symlinkSync(symGithub.releaseRoot, join(symGithub.root, ".github"));
  const symGithubRes = await run(["skills", "sync", "--harness", "copilot"], {
    cwd: symGithub.root,
    host: symGithub.host,
    env: { PATH: "/bin" },
  });
  expect(symGithubRes.code).toBe(1);
  expect(symGithubRes.stderr).toContain("symlink is not allowed at .github");

  const symCopilotDir = makeAdopterRepo();
  mkdirSync(join(symCopilotDir.root, ".github"), { recursive: true });
  symlinkSync(symCopilotDir.releaseRoot, join(symCopilotDir.root, ".github", "copilot"));
  const symCopilotDirRes = await run(["skills", "sync", "--harness", "copilot"], {
    cwd: symCopilotDir.root,
    host: symCopilotDir.host,
    env: { PATH: "/bin" },
  });
  expect(symCopilotDirRes.code).toBe(1);
  expect(symCopilotDirRes.stderr).toContain("symlink is not allowed at .github/copilot");

  const symSettingsFile = makeAdopterRepo();
  mkdirSync(join(symSettingsFile.root, ".github", "copilot"), { recursive: true });
  symlinkSync(
    join(symSettingsFile.releaseRoot, "skills", "ship", "SKILL.md"),
    join(symSettingsFile.root, ".github", "copilot", "settings.json"),
  );
  const symSettingsRes = await run(["skills", "sync", "--harness", "copilot"], {
    cwd: symSettingsFile.root,
    host: symSettingsFile.host,
    env: { PATH: "/bin" },
  });
  expect(symSettingsRes.code).toBe(1);
  expect(symSettingsRes.stderr).toContain("symlink is not allowed at .github/copilot/settings.json");

  const badJson = makeAdopterRepo();
  mkdirSync(join(badJson.root, ".github", "copilot"), { recursive: true });
  writeFileSync(join(badJson.root, ".github", "copilot", "settings.json"), "{broken");
  const badJsonRes = await run(["skills", "sync", "--harness", "copilot"], {
    cwd: badJson.root,
    host: badJson.host,
    env: { PATH: "/bin" },
  });
  expect(badJsonRes.code).toBe(2);
  expect(badJsonRes.stderr).toContain(".github/copilot/settings.json is invalid JSON");
});

test("skills sync --harness claude writes only .claude/settings.json and is byte-stable", async () => {
  const { root, host } = makeAdopterRepo();
  const c1 = await run(["skills", "sync", "--harness", "claude"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(c1.code, c1.stderr).toBe(0);
  const settingsPath = join(root, ".claude", "settings.json");
  expect(existsSync(settingsPath)).toBe(true);
  expect(existsSync(join(root, ".codex", "config.toml"))).toBe(false);
  expect(existsSync(join(root, "opencode.json"))).toBe(false);
  utimesSync(settingsPath, 1_000_000, 1_000_000);
  expect((await run(["skills", "sync", "--harness", "claude"], { cwd: root, host, env: { PATH: "/bin" } })).code).toBe(
    0,
  );
  expect(Math.trunc(statSync(settingsPath).mtimeMs)).toBe(1_000_000_000);
});

test("skills sync --harness codex updates .codex/config.toml byte-stably while preserving existing TOML", async () => {
  const { root, host } = makeAdopterRepo();
  mkdirSync(join(root, ".codex"), { recursive: true });
  const codexToml = join(root, ".codex", "config.toml");
  writeFileSync(codexToml, 'model = "gpt-5.4"\n');

  const x1 = await run(["skills", "sync", "--harness", "codex"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(x1.code, x1.stderr).toBe(0);
  expect(existsSync(join(root, ".claude", "settings.json"))).toBe(false);
  expect(existsSync(join(root, "opencode.json"))).toBe(false);
  const firstText = readFileSync(codexToml, "utf8");
  expect(firstText).toContain('model = "gpt-5.4"');
  expect(firstText).toContain('source_type = "git"');
  expect(firstText).toContain('[plugins."superman@superman"]\nenabled = true');
  expect(firstText).not.toContain("pocock@superman");
  expect(existsSync(join(root, ".agents", "skills"))).toBe(false);
  utimesSync(codexToml, 1_000_000, 1_000_000);
  expect((await run(["skills", "sync", "--harness", "codex"], { cwd: root, host, env: { PATH: "/bin" } })).code).toBe(
    0,
  );
  expect(Math.trunc(statSync(codexToml).mtimeMs)).toBe(1_000_000_000);
});

test("skills sync --harness codex --copy writes superman overlay config, copies locked Pocock skills, and purges implement-spec", async () => {
  const codexCopy = makeAdopterRepo();
  mkdirSync(join(codexCopy.root, ".agents", "skills", "implement-spec"), { recursive: true });
  writeFileSync(join(codexCopy.root, ".agents", "skills", "implement-spec", "SKILL.md"), "# forbidden\n");
  const codexCopyRes = await run(["skills", "sync", "--harness", "codex", "--copy"], {
    cwd: codexCopy.root,
    host: codexCopy.host,
    env: { PATH: "/bin" },
  });
  expect(codexCopyRes.code, codexCopyRes.stderr).toBe(0);
  const codexCopyToml = readFileSync(join(codexCopy.root, ".codex", "config.toml"), "utf8");
  expect(codexCopyToml).toContain('[plugins."superman@superman"]\nenabled = true');
  expect(codexCopyToml).not.toContain("pocock@superman");
  expect(existsSync(join(codexCopy.root, ".agents", "skills", "tdd", "SKILL.md"))).toBe(true);
  expect(existsSync(join(codexCopy.root, ".agents", "skills", "implement-spec"))).toBe(false);
  expect(existsSync(join(codexCopy.root, ".claude", "settings.json"))).toBe(false);
  expect(existsSync(join(codexCopy.root, "opencode.json"))).toBe(false);
});

test("skills sync --harness codex creates .codex/config.toml when .codex does not exist", async () => {
  const freshCodex = makeAdopterRepo();
  const freshRes = await run(["skills", "sync", "--harness", "codex"], {
    cwd: freshCodex.root,
    host: freshCodex.host,
    env: { PATH: "/bin" },
  });
  expect(freshRes.code, freshRes.stderr).toBe(0);
  expect(readFileSync(join(freshCodex.root, ".codex", "config.toml"), "utf8")).toMatch(/^\[marketplaces\.superman\]/u);
});

test("skills sync --harness codex fails closed on symlinked .codex or .codex/config.toml", async () => {
  const symCase = makeAdopterRepo();
  symlinkSync(symCase.releaseRoot, join(symCase.root, ".codex"));
  const symRes = await run(["skills", "sync", "--harness", "codex"], {
    cwd: symCase.root,
    host: symCase.host,
    env: { PATH: "/bin" },
  });
  expect(symRes.code).toBe(1);
  expect(symRes.stderr).toContain("symlink is not allowed at .codex");

  const symFileCase = makeAdopterRepo();
  mkdirSync(join(symFileCase.root, ".codex"), { recursive: true });
  symlinkSync(
    join(symFileCase.releaseRoot, "skills", "ship", "SKILL.md"),
    join(symFileCase.root, ".codex", "config.toml"),
  );
  const symFileRes = await run(["skills", "sync", "--harness", "codex"], {
    cwd: symFileCase.root,
    host: symFileCase.host,
    env: { PATH: "/bin" },
  });
  expect(symFileRes.code).toBe(1);
  expect(symFileRes.stderr).toContain("symlink is not allowed at .codex/config.toml");
});

test("skills sync --harness opencode writes only opencode.json byte-stably", async () => {
  const { root, releaseRoot, host } = makeAdopterRepo();
  const ocConfig = join(root, "opencode.json");
  writeJson(ocConfig, { model: "claude" });

  const o1 = await runHarnessSync({
    cwd: root,
    host,
    env: { PATH: "/bin" },
    copy: false,
    harness: "opencode",
    releaseRoot,
  });
  expect(o1.code, o1.stderr).toBe(0);
  expect(existsSync(join(root, ".claude", "settings.json"))).toBe(false);
  expect(existsSync(join(root, ".codex", "config.toml"))).toBe(false);
  expect(existsSync(join(root, ".agents", "skills"))).toBe(false);
  expect(JSON.parse(readFileSync(ocConfig, "utf8"))).toEqual({
    $schema: "https://opencode.ai/config.json",
    model: "claude",
    skills: [join(releaseRoot, "skills")],
  });
  utimesSync(ocConfig, 1_000_000, 1_000_000);
  expect(
    (await runHarnessSync({ cwd: root, host, env: { PATH: "/bin" }, copy: false, harness: "opencode", releaseRoot }))
      .code,
  ).toBe(0);
  expect(Math.trunc(statSync(ocConfig).mtimeMs)).toBe(1_000_000_000);
});

test("skills sync --harness opencode resolves on-disk skills independently of cwd via CLI", async () => {
  const autoOc = makeAdopterRepo({ overlay: ["ship", "adr-rule"] });
  const autoRes = await run(["skills", "sync", "--harness", "opencode"], {
    cwd: autoOc.root,
    host: autoOc.host,
    env: { PATH: "/bin" },
  });
  expect(autoRes.code, autoRes.stderr).toBe(0);
  const autoParsed = JSON.parse(readFileSync(join(autoOc.root, "opencode.json"), "utf8")) as { skills: string[] };
  expect(autoParsed.skills[0]).toMatch(/\/skills$/u);
  expect(autoParsed.skills[0]).not.toContain(autoOc.root);
});

test("skills sync --harness opencode fails closed whenever opencode.jsonc exists including dangling symlinks", async () => {
  const jsoncCase = makeAdopterRepo();
  writeFileSync(join(jsoncCase.root, "opencode.jsonc"), "{ /* jsonc */ }\n");
  const jsoncRes = await run(["skills", "sync", "--harness", "opencode"], {
    cwd: jsoncCase.root,
    host: jsoncCase.host,
    env: { PATH: "/bin" },
  });
  expect(jsoncRes.code).toBe(1);
  expect(jsoncRes.stderr).toContain("opencode.jsonc");
  writeJson(join(jsoncCase.root, "opencode.json"), {});
  const jsonAndJsoncRes = await run(["skills", "sync", "--harness", "opencode"], {
    cwd: jsoncCase.root,
    host: jsoncCase.host,
    env: { PATH: "/bin" },
  });
  expect(jsonAndJsoncRes.code).toBe(1);
  expect(jsonAndJsoncRes.stderr).toContain("opencode.jsonc");

  const danglingJsonc = makeAdopterRepo();
  symlinkSync(join(danglingJsonc.root, "missing-target.jsonc"), join(danglingJsonc.root, "opencode.jsonc"));
  const danglingRes = await run(["skills", "sync", "--harness", "opencode"], {
    cwd: danglingJsonc.root,
    host: danglingJsonc.host,
    env: { PATH: "/bin" },
  });
  expect(danglingRes.code).toBe(1);
  expect(danglingRes.stderr).toContain("symlink is not allowed at opencode.jsonc");
});

test("skills sync --harness opencode exits 2 on malformed opencode.json skills field", async () => {
  const malformedOc = makeAdopterRepo();
  writeJson(join(malformedOc.root, "opencode.json"), { skills: "bad" });
  const malformedOcRes = await runHarnessSync({
    cwd: malformedOc.root,
    host: malformedOc.host,
    env: { PATH: "/bin" },
    copy: false,
    harness: "opencode",
    releaseRoot: malformedOc.releaseRoot,
  });
  expect(malformedOcRes.code).toBe(2);
  expect(malformedOcRes.stderr).toContain("opencode.json");
});

test("skills sync --harness opencode --copy copies skills into .agents/skills without writing opencode.json", async () => {
  const { root, releaseRoot, host } = makeAdopterRepo();
  mkdirSync(join(releaseRoot, "skills", "ship", "references", "sub"), { recursive: true });
  writeFileSync(join(releaseRoot, "skills", "ship", "references", "sub", "checklist.md"), "# checklist\n");
  mkdirSync(join(root, ".agents", "skills", "ship"), { recursive: true });
  writeFileSync(join(root, ".agents", "skills", "ship", "stale.md"), "stale\n");
  const copyRes = await runHarnessSync({
    cwd: root,
    host,
    env: { PATH: "/bin" },
    copy: true,
    harness: "opencode",
    releaseRoot,
  });
  expect(copyRes.code, copyRes.stderr).toBe(0);
  expect(existsSync(join(root, "opencode.json"))).toBe(false);
  expect(existsSync(join(root, ".claude", "settings.json"))).toBe(false);
  expect(existsSync(join(root, ".codex", "config.toml"))).toBe(false);
  expect(existsSync(join(root, ".agents", "skills", "ship", "stale.md"))).toBe(false);
  expect(existsSync(join(root, ".agents", "skills", "tdd", "SKILL.md"))).toBe(true);
  expect(readFileSync(join(root, ".agents", "skills", "ship", "SKILL.md"), "utf8")).toContain("name: ship");
  expect(readFileSync(join(root, ".agents", "skills", "ship", "references", "sub", "checklist.md"), "utf8")).toBe(
    "# checklist\n",
  );
  expect(readFileSync(join(root, ".agents", "skills", "adr-rule", "SKILL.md"), "utf8")).toContain("name: adr-rule");
});

test("CLI skills sync --harness opencode --copy runs end-to-end", async () => {
  const cliCopy = makeAdopterRepo();
  const cliCopyRes = await run(["skills", "sync", "--harness", "opencode", "--copy"], {
    cwd: cliCopy.root,
    host: cliCopy.host,
    env: { PATH: "/bin" },
  });
  expect(cliCopyRes.code, cliCopyRes.stderr).toBe(0);
  expect(existsSync(join(cliCopy.root, "opencode.json"))).toBe(false);
  expect(existsSync(join(cliCopy.root, ".agents", "skills", "ship", "SKILL.md"))).toBe(true);
});

test("skills sync --harness opencode --copy fails closed on a symlinked file inside an overlay source skill", async () => {
  const { root, releaseRoot, host } = makeAdopterRepo();
  symlinkSync(join(releaseRoot, "skills", "adr-rule", "SKILL.md"), join(releaseRoot, "skills", "ship", "link.md"));
  const symCopy = await runHarnessSync({
    cwd: root,
    host,
    env: { PATH: "/bin" },
    copy: true,
    harness: "opencode",
    releaseRoot,
  });
  expect(symCopy.code).toBe(1);
  expect(symCopy.stderr).toContain("symlink");
});

test("skills sync --harness opencode fails closed on a symlinked opencode.json", async () => {
  const symOc = makeAdopterRepo();
  symlinkSync(join(symOc.releaseRoot, "skills", "ship", "SKILL.md"), join(symOc.root, "opencode.json"));
  const symRes = await runHarnessSync({
    cwd: symOc.root,
    host: symOc.host,
    env: { PATH: "/bin" },
    copy: false,
    harness: "opencode",
    releaseRoot: symOc.releaseRoot,
  });
  expect(symRes.code).toBe(1);
  expect(symRes.stderr).toContain("symlink is not allowed at opencode.json");
});

test("skills sync --harness opencode fails closed on a standalone binary without on-disk skills", async () => {
  const standaloneBinDir = makeTempDir("superman-standalone-bin-");
  const fakeBin = join(standaloneBinDir, "superman");
  writeFileSync(fakeBin, "bin");
  const standaloneCase = makeAdopterRepo({ extraHost: { build: { standalone: true }, execPath: () => fakeBin } });
  const standaloneRes = await runHarnessSync({
    cwd: standaloneCase.root,
    host: standaloneCase.host,
    env: { PATH: "/bin" },
    copy: false,
    harness: "opencode",
  });
  expect(standaloneRes.code).toBe(1);
  expect(standaloneRes.stderr).toContain("on-disk skills/ directory is missing");
});

const OVERLAY_WITH_NON_CORE_SKILLS = ["ship", "adr-rule", "wiki-ingest", "wiki-lint", "plan-critic"];

test("skills sync --harness opencode fails when the release lacks a configured non-core overlay skill", async () => {
  const missingNonCore = makeAdopterRepo({ overlay: OVERLAY_WITH_NON_CORE_SKILLS });
  const missingNonCoreRes = await runHarnessSync({
    cwd: missingNonCore.root,
    host: missingNonCore.host,
    env: { PATH: "/bin" },
    copy: false,
    harness: "opencode",
    releaseRoot: missingNonCore.releaseRoot,
  });
  expect(missingNonCoreRes.code).toBe(1);
  expect(missingNonCoreRes.stderr).toContain("skills/wiki-ingest/SKILL.md is missing");
});

test("skills sync --harness opencode --copy copies every configured overlay skill, core and non-core", async () => {
  const { root, host } = makeAdopterRepo({ overlay: OVERLAY_WITH_NON_CORE_SKILLS });
  const fullRelease = makeTempDir("superman-full-overlay-release-");
  for (const name of OVERLAY_WITH_NON_CORE_SKILLS) {
    mkdirSync(join(fullRelease, "skills", name), { recursive: true });
    writeFileSync(join(fullRelease, "skills", name, "SKILL.md"), `---\nname: ${name}\n---\n`);
  }
  const fullSync = await runHarnessSync({
    cwd: root,
    host: host,
    env: { PATH: "/bin" },
    copy: true,
    harness: "opencode",
    releaseRoot: fullRelease,
  });
  expect(fullSync.code, fullSync.stderr).toBe(0);
  for (const name of OVERLAY_WITH_NON_CORE_SKILLS) {
    expect(readFileSync(join(root, ".agents", "skills", name, "SKILL.md"), "utf8")).toContain(`name: ${name}`);
  }
});

async function setupSyncedOpencodeCopyRepo() {
  const { root, releaseRoot, host } = makeAdopterRepo();
  const cfgPath = join(root, "superman.config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { skills: { onDrift: string } };
  cfg.skills.onDrift = "fail";
  writeJson(cfgPath, cfg);

  mkdirSync(join(releaseRoot, "skills", "ship", "references"), { recursive: true });
  writeFileSync(join(releaseRoot, "skills", "ship", "references", "guide.md"), "# guide\n");

  const synced = await runHarnessSync({
    cwd: root,
    host,
    env: { PATH: "/bin" },
    copy: true,
    harness: "opencode",
    releaseRoot,
  });
  const lockPath = join(root, "superman.lock.json");
  const lockBefore = readFileSync(lockPath, "utf8");
  return { root, releaseRoot, host, synced, lockPath, lockBefore };
}

test("skills sync --harness opencode --copy copies overlays and records release-tree overlay hashes in superman.lock.json", async () => {
  const { root, releaseRoot, host, synced, lockBefore } = await setupSyncedOpencodeCopyRepo();
  expect(synced.code, synced.stderr).toBe(0);
  const parsedLock = JSON.parse(lockBefore) as { overlay: { files: Record<string, string> } };
  expect(parsedLock.overlay.files).toEqual({
    "skills/adr-rule/SKILL.md": sha256Bytes(readFileSync(join(releaseRoot, "skills", "adr-rule", "SKILL.md"))),
    "skills/ship/SKILL.md": sha256Bytes(readFileSync(join(releaseRoot, "skills", "ship", "SKILL.md"))),
    "skills/ship/references/guide.md": sha256Bytes("# guide\n"),
  });

  const verifyClean = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(root, "absent") },
  });
  expect(verifyClean).toEqual({ code: 0, stdout: "skills verify: ok\n", stderr: "" });
});

test("skills verify catches tampered, missing, extra, symlinked, and deleted copied overlay files", async () => {
  const { root, host } = await setupSyncedOpencodeCopyRepo();

  const copiedShip = join(root, ".agents", "skills", "ship", "SKILL.md");
  const shipOriginal = readFileSync(copiedShip, "utf8");
  writeFileSync(copiedShip, `${shipOriginal}!`);
  const tampered = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(root, "absent") },
  });
  expect(tampered.code).toBe(1);
  expect(tampered.stderr).toContain(".agents/skills differs from lock: ship/SKILL.md");
  writeFileSync(copiedShip, shipOriginal);

  const copiedGuide = join(root, ".agents", "skills", "ship", "references", "guide.md");
  rmSync(copiedGuide);
  const missingFile = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(root, "absent") },
  });
  expect(missingFile.code).toBe(1);
  expect(missingFile.stderr).toContain(".agents/skills is missing locked file: ship/references/guide.md");
  writeFileSync(copiedGuide, "# guide\n");

  const rogueFile = join(root, ".agents", "skills", "ship", "rogue.md");
  writeFileSync(rogueFile, "rogue\n");
  const extraFile = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(root, "absent") },
  });
  expect(extraFile.code).toBe(1);
  expect(extraFile.stderr).toContain(".agents/skills contains unexpected file: ship/rogue.md");
  rmSync(rogueFile);

  const linkFile = join(root, ".agents", "skills", "ship", "link.md");
  symlinkSync(copiedGuide, linkFile);
  const symDrift = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(root, "absent") },
  });
  expect(symDrift.code).toBe(1);
  expect(symDrift.stderr).toContain("symlink is not allowed in skill tree: ship/link.md");
  rmSync(linkFile);

  rmSync(join(root, ".agents", "skills", "adr-rule", "SKILL.md"));
  const missingOverlayDoc = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(root, "absent") },
  });
  expect(missingOverlayDoc.code).toBe(1);
  expect(missingOverlayDoc.stderr).toContain(".agents/skills is missing locked file: adr-rule/SKILL.md");
});

test("skills verify flags deletion of an entire copied overlay directory while another overlay remains", async () => {
  const { root, host } = await setupSyncedOpencodeCopyRepo();
  rmSync(join(root, ".agents", "skills", "adr-rule"), { recursive: true });
  const deletedOverlayDir = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(root, "absent") },
  });
  expect(deletedOverlayDir.code).toBe(1);
  expect(deletedOverlayDir.stderr).toContain(".agents/skills is missing locked file: adr-rule/SKILL.md");
});

test("skills sync --harness opencode --copy leaves lock and .agents/skills unchanged when overlay source contains a symlink", async () => {
  const { root, releaseRoot, lockPath, lockBefore } = await setupSyncedOpencodeCopyRepo();

  const sentinelShip = join(root, ".agents", "skills", "ship", "SKILL.md");
  writeFileSync(sentinelShip, "sentinel-before-fail\n");
  const changedUpstreamHost = makeFakeGitHost({
    [POCOCK_SHA]: { "skills/engineering/tdd/SKILL.md": "# new-tdd-content\n" },
  });
  symlinkSync(join(releaseRoot, "skills", "adr-rule", "SKILL.md"), join(releaseRoot, "skills", "ship", "bad-link.md"));
  const failedSym = await runHarnessSync({
    cwd: root,
    host: changedUpstreamHost,
    env: { PATH: "/bin" },
    copy: true,
    harness: "opencode",
    releaseRoot,
  });
  expect(failedSym.code).toBe(1);
  expect(failedSym.stderr).toContain("symlink");
  expect(readFileSync(lockPath, "utf8")).toBe(lockBefore);
  expect(readFileSync(sentinelShip, "utf8")).toBe("sentinel-before-fail\n");
  expect(readFileSync(join(root, ".agents", "skills", "tdd", "SKILL.md"), "utf8")).toBe("# tdd\n");
});

test("skills sync --harness opencode --copy fails atomically before write when overlay source contains a Unix socket", async () => {
  const { root, lockPath, lockBefore } = await setupSyncedOpencodeCopyRepo();

  const sentinelShip = join(root, ".agents", "skills", "ship", "SKILL.md");
  writeFileSync(sentinelShip, "sentinel-before-fail\n");
  const changedUpstreamHost = makeFakeGitHost({
    [POCOCK_SHA]: { "skills/engineering/tdd/SKILL.md": "# new-tdd-content\n" },
  });

  const shortBase = mkdtempSync(join("/tmp", "sm-sock-"));
  tempDirs.push(shortBase);
  mkdirSync(join(shortBase, "skills", "ship"), { recursive: true });
  mkdirSync(join(shortBase, "skills", "adr-rule"), { recursive: true });
  writeFileSync(join(shortBase, "skills", "ship", "SKILL.md"), "# ship\n");
  writeFileSync(join(shortBase, "skills", "adr-rule", "SKILL.md"), "# adr\n");
  const sockServer = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    sockServer.once("error", rejectListen);
    sockServer.listen(join(shortBase, "skills", "ship", "s"), resolveListen);
  });
  try {
    const failedSock = await runHarnessSync({
      cwd: root,
      host: changedUpstreamHost,
      env: { PATH: "/bin" },
      copy: true,
      harness: "opencode",
      releaseRoot: shortBase,
    });
    expect(failedSock.code).toBe(1);
    expect(failedSock.stderr).toContain("non-regular file is not allowed");
    expect(readFileSync(lockPath, "utf8")).toBe(lockBefore);
    expect(readFileSync(sentinelShip, "utf8")).toBe("sentinel-before-fail\n");
  } finally {
    await new Promise<void>((resolveClose) => sockServer.close(() => resolveClose()));
  }
});
