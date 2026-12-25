import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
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
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import { renderCopilotMarketplace } from "../src/harness.ts";
import { runSkillsLock, runSkillsSync, runSkillsVerify } from "../src/skills.ts";
import { RELEASE_VERSION } from "../src/version.ts";

const directories: string[] = [];
const suiteDirectories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
afterAll(() => {
  for (const directory of suiteDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const valid = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const POCOCK_SHA = "59db609eb1e18aaf59b63284d0e52255aff0c63c";
const NEXT_SHA = "1111111111111111111111111111111111111111";

const TWELVE_SKILLS = [
  { name: "grill-with-docs", subdir: "./engineering/grill-with-docs" },
  { name: "grilling", subdir: "./productivity/grilling" },
  { name: "domain-modeling", subdir: "./engineering/domain-modeling" },
  { name: "to-spec", subdir: "./engineering/to-spec" },
  { name: "to-tickets", subdir: "./engineering/to-tickets" },
  { name: "implement", subdir: "./engineering/implement" },
  { name: "tdd", subdir: "./engineering/tdd" },
  { name: "code-review", subdir: "./engineering/code-review" },
  { name: "pr", subdir: "./engineering/pr" },
  { name: "diagnosing-bugs", subdir: "./engineering/diagnosing-bugs" },
  { name: "handoff", subdir: "./productivity/handoff" },
  { name: "setup-matt-pocock-skills", subdir: "./engineering/setup-matt-pocock-skills" },
] as const;

const OVERLAY_SKILLS = ["ship", "adr-rule", "wiki-ingest", "wiki-lint"] as const;

function sha256(content: string | Buffer): string {
  return `sha256-${createHash("sha256").update(content).digest("hex")}`;
}

function upstreamFiles(tag = "v1"): Record<string, string> {
  const files: Record<string, string> = {};
  for (const skill of TWELVE_SKILLS) {
    const base = `skills/${skill.subdir.slice(2)}`;
    const body =
      skill.name === "implement"
        ? `---\nname: implement\n---\nCall the Skill tool with "tdd".\nCall the Skill tool with "code-review".\n(${tag})\n`
        : skill.name === "grill-with-docs"
          ? `---\nname: grill-with-docs\n---\nCall the Skill tool twice, for "grilling" and "domain-modeling".\n(${tag})\n`
          : `---\nname: ${skill.name}\n---\n# ${skill.name} (${tag})\n`;
    files[`${base}/SKILL.md`] = body;
    files[`${base}/agents/openai.yaml`] = `interface:\n  display_name: ${skill.name}\n`;
  }
  files["skills/engineering/tdd/tests.md"] = `# TDD tests (${tag})\n`;
  files["skills/engineering/implement-spec/SKILL.md"] = "---\nname: implement-spec\n---\nForbidden merger skill.\n";
  files["skills/engineering/ask-matt/SKILL.md"] = "---\nname: ask-matt\n---\nUnconfigured router.\n";
  return files;
}

function expectedPocockFiles(files: Record<string, string | Buffer>): Record<string, string | Buffer> {
  const expected: Record<string, string | Buffer> = {};
  const allowedPrefixes = TWELVE_SKILLS.map((skill) => `skills/${skill.subdir.slice(2)}/`);
  for (const path of Object.keys(files).sort()) {
    if (allowedPrefixes.some((prefix) => path.startsWith(prefix))) {
      expected[path] = files[path] ?? "";
    }
  }
  return expected;
}

function expectedPocockLockFiles(files: Record<string, string | Buffer>): Record<string, string> {
  const expected: Record<string, string> = {};
  for (const [path, content] of Object.entries(expectedPocockFiles(files))) {
    expected[path] = sha256(content);
  }
  return expected;
}

function marketplaceJson(sha = POCOCK_SHA, skillPaths: string[] = TWELVE_SKILLS.map((skill) => skill.subdir)) {
  return {
    name: "superman",
    owner: { name: "r3dlex" },
    description: "Pinned Matt Pocock flow skills and superman overlays",
    plugins: [
      {
        name: "pocock",
        description: "Pinned subset of Matt Pocock's flow skills",
        source: {
          source: "git-subdir",
          url: "mattpocock/skills",
          path: "skills",
          sha,
        },
        strict: false,
        skills: skillPaths,
      },
      {
        name: "superman",
        description: "Superman overlay skills",
        source: "./",
      },
    ],
  };
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function createRepoFixture(
  options: {
    pocock?: string[];
    overlay?: string[];
    sha?: string;
    onDrift?: "warn" | "fail";
    forgeRepo?: string;
    withCatalog?: boolean;
    withOverlayTree?: boolean;
    withLock?: boolean;
    existingSettings?: Record<string, unknown>;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "superman-skills-"));
  directories.push(root);
  const config = JSON.parse(valid) as Record<string, unknown>;
  const overlayList = options.overlay ?? [...OVERLAY_SKILLS];
  (config.forge as Record<string, unknown>).repo = options.forgeRepo ?? "r3dlex/superman";
  config.skills = {
    pocock: options.pocock ?? TWELVE_SKILLS.map((skill) => skill.name),
    overlay: overlayList,
    delivery: "plugin",
    catalog: { repo: "r3dlex/superman", pocockSha: options.sha ?? POCOCK_SHA },
    onDrift: options.onDrift ?? "warn",
  };
  writeJson(join(root, "superman.config.json"), config);

  if (options.withCatalog !== false) {
    writeJson(join(root, ".claude-plugin", "marketplace.json"), marketplaceJson(options.sha ?? POCOCK_SHA));
  }

  const overlayFiles: Record<string, string> = {};
  if (options.withOverlayTree !== false) {
    for (const name of overlayList) {
      const rel = `skills/${name}/SKILL.md`;
      const content = `---\nname: ${name}\ndisable-model-invocation: true\n---\n# ${name}\n`;
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), content);
      overlayFiles[rel] = sha256(content);
    }
  }

  if (options.withLock !== false) {
    writeJson(join(root, "superman.lock.json"), {
      version: 1,
      pocock: {
        repo: "mattpocock/skills",
        sha: options.sha ?? POCOCK_SHA,
        files: expectedPocockLockFiles(upstreamFiles()),
      },
      overlay: {
        repo: "r3dlex/superman",
        version: "0.1.0",
        files: Object.keys(overlayFiles).length ? overlayFiles : { "skills/ship/SKILL.md": sha256("ship-canonical\n") },
      },
      tools: {
        deno: "2.9.9",
        node: "26",
        pnpm: "12.29.0",
        archgate: "0.63.0",
        biome: "2.6.11",
        trivy: "0.77.0",
      },
    });
  }

  if (options.existingSettings) {
    writeJson(join(root, ".claude", "settings.json"), options.existingSettings);
  }

  return { root, overlayFiles };
}

type FakeTreeEntry = string | Buffer | { content: string | Buffer; mode?: string };
type FakeCommitTree = Record<string, FakeTreeEntry>;

function entryContent(entry: FakeTreeEntry): string | Buffer {
  return typeof entry === "string" || Buffer.isBuffer(entry) ? entry : entry.content;
}

function entryMode(entry: FakeTreeEntry): string {
  return typeof entry === "string" || Buffer.isBuffer(entry) ? "100644" : (entry.mode ?? "100644");
}

function handleFakeGit(
  program: string,
  args: string[],
  cwd: string | undefined,
  commits: Record<string, FakeCommitTree>,
  options: { unsortedTree?: boolean; rawLsTree?: string } = {},
): { stdout: string; stderr: string; code: number } {
  if (program !== "git") return { stdout: "", stderr: `unexpected ${program}`, code: 1 };
  const sub = args[0];
  if (sub === "init") return { stdout: "", stderr: "", code: 0 };
  if (sub === "fetch") {
    const sha = args[4] ?? "";
    return commits[sha] ? { stdout: "", stderr: "", code: 0 } : { stdout: "", stderr: `missing ${sha}\n`, code: 1 };
  }
  if (sub === "ls-tree") {
    if (options.rawLsTree !== undefined) return { stdout: options.rawLsTree, stderr: "", code: 0 };
    const sha = args[3] ?? "";
    const tree = commits[sha];
    if (!tree) return { stdout: "", stderr: "bad tree\n", code: 1 };
    const ordered = options.unsortedTree ? Object.keys(tree) : Object.keys(tree).sort();
    const oid = "b".repeat(40);
    const out = ordered.map((path) => `${entryMode(tree[path] as FakeTreeEntry)} blob ${oid}\t${path}\0`).join("");
    return { stdout: out, stderr: "", code: 0 };
  }
  const checkoutIdx = args.indexOf("checkout");
  if (checkoutIdx !== -1) {
    const sha = args[checkoutIdx + 1] ?? "";
    const sepIdx = args.indexOf("--", checkoutIdx);
    const paths = sepIdx === -1 ? [] : args.slice(sepIdx + 1);
    const tree = commits[sha];
    if (!tree || !cwd) return { stdout: "", stderr: "bad checkout\n", code: 1 };
    for (const rel of paths) {
      const entry = tree[rel];
      if (entry === undefined) return { stdout: "", stderr: `missing ${rel}\n`, code: 1 };
      const dest = join(cwd, rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, entryContent(entry));
    }
    return { stdout: "", stderr: "", code: 0 };
  }
  return { stdout: "", stderr: `unexpected git ${args.join(" ")}`, code: 1 };
}

function fakeGitHost(
  commits: Record<string, FakeCommitTree>,
  options: { unsortedTree?: boolean; rawLsTree?: string } = {},
): {
  host: ExecHost;
  calls: { program: string; args: string[]; cwd?: string; env?: Record<string, string>; clearEnv?: boolean }[];
} {
  const calls: { program: string; args: string[]; cwd?: string; env?: Record<string, string>; clearEnv?: boolean }[] =
    [];
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly outcome: { stdout: string; stderr: string; code: number };
    constructor(
      program: string,
      cmdOptions: { args: string[]; cwd?: string; env?: Record<string, string>; clearEnv?: boolean },
    ) {
      calls.push({
        program,
        args: cmdOptions.args,
        cwd: cmdOptions.cwd,
        env: cmdOptions.env,
        clearEnv: cmdOptions.clearEnv,
      });
      this.outcome = handleFakeGit(program, cmdOptions.args, cmdOptions.cwd, commits, options);
    }
    spawn() {
      return {
        pid: 1,
        stdout: stream(this.outcome.stdout),
        stderr: stream(this.outcome.stderr),
        status: Promise.resolve({ code: this.outcome.code, signal: null }),
        kill() {},
      };
    }
  }
  return { host: { Command: FakeCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" }, calls };
}

function createPluginCache(
  files: Record<string, string | Buffer>,
  options: { sha?: string; marketplace?: string } = {},
): { claudeConfigDir: string; installPath: string } {
  const claudeConfigDir = mkdtempSync(join(tmpdir(), "superman-claude-cache-"));
  directories.push(claudeConfigDir);
  const sha = options.sha ?? POCOCK_SHA;
  const marketplace = options.marketplace ?? "superman";
  const installPath = join(claudeConfigDir, "plugins", "cache", marketplace, "pocock", `${sha.slice(0, 12)}-fixture`);
  for (const [repoPath, content] of Object.entries(files)) {
    const subPath = repoPath.startsWith("skills/") ? repoPath.slice("skills/".length) : repoPath;
    const full = join(installPath, subPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  writeJson(join(claudeConfigDir, "plugins", "installed_plugins.json"), {
    version: 2,
    plugins: {
      [`pocock@${marketplace}`]: [
        {
          scope: "user",
          installPath,
          version: `${sha.slice(0, 12)}-fixture`,
          gitCommitSha: sha,
        },
      ],
    },
  });
  return { claudeConfigDir, installPath };
}

test("skills sync writes deterministic Claude settings without undocumented skillOverrides, locks exact 12 Pocock skills, preserves lock.tools, and cleans temp dir", async () => {
  const upstream = upstreamFiles();
  const { root } = createRepoFixture({
    existingSettings: {
      permissions: { allow: ["Read"] },
      extraKnownMarketplaces: { external: { source: { source: "github", repo: "acme/ext" } } },
      enabledPlugins: { "other@external": true },
      skillOverrides: { legacy: "off" },
    },
  });
  const shipPath = join(root, "skills", "ship", "SKILL.md");
  const shipBefore = readFileSync(shipPath);

  const fake = fakeGitHost({ [POCOCK_SHA]: upstream });
  const first = await run(["skills", "sync"], { cwd: root, host: fake.host, env: { PATH: "/custom-skills-bin" } });
  expect(first.code, first.stderr).toBe(0);
  expect(first.stdout).toContain("skills sync:");
  expect(fake.calls.every((call) => call.env?.GIT_TERMINAL_PROMPT === "0")).toBe(true);
  expect(fake.calls[0]?.env?.PATH).toBe("/custom-skills-bin");
  const initCwd = fake.calls.find((call) => call.args[0] === "init")?.cwd;
  expect(initCwd).toBeDefined();
  expect(existsSync(initCwd as string)).toBe(false);
  expect(existsSync(join(root, ".agents", "skills"))).toBe(false);
  expect(readFileSync(shipPath).equals(shipBefore)).toBe(true);

  const settingsPath = join(root, ".claude", "settings.json");
  expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
    permissions: { allow: ["Read"] },
    extraKnownMarketplaces: {
      external: { source: { source: "github", repo: "acme/ext" } },
      superman: { source: { source: "github", repo: "r3dlex/superman" } },
    },
    enabledPlugins: { "other@external": true, "pocock@superman": true, "superman@superman": true },
    skillOverrides: { legacy: "off" },
  });

  const lock = JSON.parse(readFileSync(join(root, "superman.lock.json"), "utf8")) as {
    pocock: { repo: string; sha: string; files: Record<string, string> };
    overlay: { files: Record<string, string> };
    tools: Record<string, string>;
  };
  expect(lock.pocock).toEqual({ repo: "mattpocock/skills", sha: POCOCK_SHA, files: expectedPocockLockFiles(upstream) });
  expect(Object.keys(lock.pocock.files).some((p) => p.includes("implement-spec") || p.includes("ask-matt"))).toBe(
    false,
  );
  expect(lock.overlay.files["skills/ship/SKILL.md"]).toBe(sha256(shipBefore));
  expect(lock.tools.deno).toBe("2.9.9");

  utimesSync(settingsPath, 1_000_000, 1_000_000);
  const second = await run(["skills", "sync"], { cwd: root, host: fake.host, env: { PATH: "/bin" } });
  expect(second.code, second.stderr).toBe(0);
  expect(Math.trunc(statSync(settingsPath).mtimeMs)).toBe(1_000_000_000);
});

async function syncCopiedSkillsFixture() {
  const upstream = upstreamFiles();
  const { root } = createRepoFixture();
  const staleForbidden = join(root, ".agents", "skills", "implement-spec", "SKILL.md");
  const preservedOverlay = join(root, ".agents", "skills", "ship", "SKILL.md");
  const staleInTdd = join(root, ".agents", "skills", "tdd", "stale.md");
  mkdirSync(dirname(staleForbidden), { recursive: true });
  mkdirSync(dirname(staleInTdd), { recursive: true });
  const canonicalShip = readFileSync(join(root, "skills", "ship", "SKILL.md"), "utf8");
  for (const name of OVERLAY_SKILLS) {
    const dest = join(root, ".agents", "skills", name, "SKILL.md");
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(join(root, "skills", name, "SKILL.md"), "utf8"));
  }
  writeFileSync(staleForbidden, "stale forbidden skill\n");
  writeFileSync(staleInTdd, "old file\n");

  const fake = fakeGitHost({ [POCOCK_SHA]: upstream });
  const result = await run(["skills", "sync", "--copy"], { cwd: root, host: fake.host, env: { PATH: "/bin" } });
  return { upstream, root, staleForbidden, preservedOverlay, staleInTdd, canonicalShip, fake, result };
}

test("skills sync --copy writes byte-identical configured skills, preserves overlay dirs, replaces stale files, and purges implement-spec", async () => {
  const { upstream, root, staleForbidden, preservedOverlay, staleInTdd, canonicalShip, result } =
    await syncCopiedSkillsFixture();
  expect(result.code, result.stderr).toBe(0);
  expect(existsSync(staleForbidden)).toBe(false);
  expect(existsSync(staleInTdd)).toBe(false);
  expect(readFileSync(preservedOverlay, "utf8")).toBe(canonicalShip);
  expect(readFileSync(join(root, ".agents", "skills", "tdd", "SKILL.md"), "utf8")).toBe(
    upstream["skills/engineering/tdd/SKILL.md"],
  );
  expect(readFileSync(join(root, ".agents", "skills", "tdd", "tests.md"), "utf8")).toBe(
    upstream["skills/engineering/tdd/tests.md"],
  );
  expect(existsSync(join(root, ".agents", "skills", "ask-matt"))).toBe(false);
});

test("skills verify passes locally with no warnings against a clean .agents/skills copy", async () => {
  const { root, fake } = await syncCopiedSkillsFixture();
  const cleanVerify = await run(["skills", "verify"], {
    cwd: root,
    host: fake.host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(root, "no-claude-cache") },
  });
  expect(cleanVerify).toEqual({ code: 0, stdout: "skills verify: ok\n", stderr: "" });
});

test("skills verify warns locally with exit 0 and a non-waiver note after a 1-byte edit in .agents/skills", async () => {
  const { root, fake } = await syncCopiedSkillsFixture();
  const copiedTdd = join(root, ".agents", "skills", "tdd", "SKILL.md");
  writeFileSync(copiedTdd, `${readFileSync(copiedTdd, "utf8")} `);
  const driftedVerify = await run(["skills", "verify"], {
    cwd: root,
    host: fake.host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(root, "no-claude-cache") },
  });
  expect(driftedVerify.code).toBe(0);
  expect(driftedVerify.stderr).toContain("warning:");
  expect(driftedVerify.stderr).toContain("tdd/SKILL.md");
  expect(driftedVerify.stderr).toContain("does not waive");
});

test("skills verify passes with zero warnings on an unmodified stripped git-subdir plugin cache under onDrift fail", async () => {
  const upstream = upstreamFiles();
  const { root } = createRepoFixture({ onDrift: "fail" });
  const { claudeConfigDir } = createPluginCache(upstream);
  const host = fakeGitHost({}).host;

  const cleanStrict = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: claudeConfigDir },
  });
  expect(cleanStrict).toEqual({ code: 0, stdout: "skills verify: ok\n", stderr: "" });
});

test("skills verify fails under onDrift fail when .claude-plugin/plugin.json is injected into the pocock installPath", async () => {
  const upstream = upstreamFiles();
  const { root } = createRepoFixture({ onDrift: "fail" });
  const { claudeConfigDir, installPath } = createPluginCache(upstream);
  const host = fakeGitHost({}).host;

  mkdirSync(join(installPath, ".claude-plugin"), { recursive: true });
  writeJson(join(installPath, ".claude-plugin", "plugin.json"), { name: "pocock" });
  const injectedManifest = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: claudeConfigDir },
  });
  expect(injectedManifest.code).toBe(1);
  expect(injectedManifest.stderr).toContain(".claude-plugin");
});

test("skills verify warns locally with exit 0 after a 1-byte edit inside the installed plugin cache under onDrift warn", async () => {
  const upstream = upstreamFiles();
  const { root } = createRepoFixture({ onDrift: "warn" });
  const { claudeConfigDir, installPath } = createPluginCache(upstream);
  const host = fakeGitHost({}).host;

  const cachedTdd = join(installPath, "engineering", "tdd", "SKILL.md");
  writeFileSync(cachedTdd, `${readFileSync(cachedTdd, "utf8")}!`);
  const edited = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: claudeConfigDir },
  });
  expect(edited.code).toBe(0);
  expect(edited.stderr).toContain("warning:");
  expect(edited.stderr).toContain("skills/engineering/tdd/SKILL.md");
  expect(edited.stderr).toContain("does not waive");
});

test("skills verify exits 1 after a 1-byte edit inside the installed plugin cache under onDrift fail", async () => {
  const upstream = upstreamFiles();
  const { root } = createRepoFixture({ onDrift: "fail" });
  const { claudeConfigDir, installPath } = createPluginCache(upstream);
  const host = fakeGitHost({}).host;

  const cachedTdd = join(installPath, "engineering", "tdd", "SKILL.md");
  writeFileSync(cachedTdd, `${readFileSync(cachedTdd, "utf8")}!`);
  const strict = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: claudeConfigDir },
  });
  expect(strict.code).toBe(1);
  expect(strict.stderr).toContain("skills/engineering/tdd/SKILL.md");
});

test("skills verify warns locally on SHA drift in installed_plugins.json under onDrift warn", async () => {
  const upstream = upstreamFiles();
  const { root } = createRepoFixture({ onDrift: "warn" });
  const host = fakeGitHost({}).host;

  const wrongShaCache = createPluginCache(upstream, { sha: NEXT_SHA });
  const shaDrift = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: wrongShaCache.claudeConfigDir },
  });
  expect(shaDrift.code).toBe(0);
  expect(shaDrift.stderr).toContain("warning:");
  expect(shaDrift.stderr).toContain(NEXT_SHA);
});

test("skills verify --ci passes on a clean repo without any local Claude plugin cache", async () => {
  const { root } = createRepoFixture();
  const host = fakeGitHost({}).host;

  const okCi = await run(["skills", "verify", "--ci"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(root, "absent") },
  });
  expect(okCi).toEqual({ code: 0, stdout: "skills verify: ok (ci)\n", stderr: "" });
});

test("skills verify honors CI=true without the --ci flag", async () => {
  const { root } = createRepoFixture();
  const host = fakeGitHost({}).host;

  const okEnvCi = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CI: "true", CLAUDE_CONFIG_DIR: join(root, "absent") },
  });
  expect(okEnvCi).toEqual({ code: 0, stdout: "skills verify: ok (ci)\n", stderr: "" });
});

test("skills verify --ci exits 1 when catalog SHA disagrees with lock", async () => {
  const { root } = createRepoFixture();
  const host = fakeGitHost({}).host;

  writeJson(join(root, ".claude-plugin", "marketplace.json"), marketplaceJson(NEXT_SHA));
  const shaMismatch = await run(["skills", "verify", "--ci"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(shaMismatch.code).toBe(1);
  expect(shaMismatch.stderr).toContain("marketplace");
});

test("skills verify --ci exits 1 when catalog skill list includes implement-spec", async () => {
  const { root } = createRepoFixture();
  const host = fakeGitHost({}).host;

  writeJson(
    join(root, ".claude-plugin", "marketplace.json"),
    marketplaceJson(POCOCK_SHA, [...TWELVE_SKILLS.map((skill) => skill.subdir), "./engineering/implement-spec"]),
  );
  const forbiddenCatalog = await run(["skills", "verify", "--ci"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(forbiddenCatalog.code).toBe(1);
  expect(forbiddenCatalog.stderr).toContain("implement-spec");
});

test("skills verify --ci exits 1 after a 1-byte edit to a canonical overlay SKILL.md", async () => {
  const { root } = createRepoFixture();
  const host = fakeGitHost({}).host;

  const shipPath = join(root, "skills", "ship", "SKILL.md");
  writeFileSync(shipPath, `${readFileSync(shipPath, "utf8")}!`);
  const overlayDrift = await run(["skills", "verify", "--ci"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(overlayDrift.code).toBe(1);
  expect(overlayDrift.stderr).toContain("skills/ship/SKILL.md");
});

test("skills lock --pocock rejects non-40-hex SHAs and bumps config, catalog, settings, and lock while preserving siblings", async () => {
  const nextUpstream = upstreamFiles("v2");
  const { root } = createRepoFixture();
  const catalog = marketplaceJson(POCOCK_SHA);
  (catalog.plugins[0] as { source: Record<string, unknown> }).source.ref = "pinned";
  catalog.plugins.push({ name: "extra", description: "Extra plugin", source: "./extra" });
  writeJson(join(root, ".claude-plugin", "marketplace.json"), catalog);
  const shipBefore = readFileSync(join(root, "skills", "ship", "SKILL.md"));

  const fake = fakeGitHost({ [NEXT_SHA]: nextUpstream });
  const badShaErr = "skills lock: --pocock must be a 40-character lowercase hex commit SHA\n";
  for (const invalidSha of ["not-a-sha", `x${NEXT_SHA}`, `${NEXT_SHA}x`]) {
    const res = await run(["skills", "lock", "--pocock", invalidSha], {
      cwd: root,
      host: fake.host,
      env: { PATH: "/bin" },
    });
    expect(res).toEqual({ code: 2, stdout: "", stderr: badShaErr });
  }

  const bumped = await run(["skills", "lock", "--pocock", NEXT_SHA], {
    cwd: root,
    host: fake.host,
    env: { PATH: "/bin" },
  });
  expect(bumped.code, bumped.stderr).toBe(0);
  expect(readFileSync(join(root, "skills", "ship", "SKILL.md")).equals(shipBefore)).toBe(true);
  expect(existsSync(join(root, ".claude", "settings.json"))).toBe(true);
  expect(JSON.parse(readFileSync(join(root, "superman.config.json"), "utf8")).skills.catalog.pocockSha).toBe(NEXT_SHA);

  const mp = JSON.parse(readFileSync(join(root, ".claude-plugin", "marketplace.json"), "utf8")) as {
    plugins: { name: string; description?: string; source: unknown; skills?: string[] }[];
  };
  expect(mp.plugins.find((p) => p.name === "pocock")?.source).toMatchObject({ sha: NEXT_SHA, ref: "pinned" });
  expect(mp.plugins.find((p) => p.name === "pocock")?.skills).toHaveLength(12);
  expect(mp.plugins.find((p) => p.name === "superman")).toEqual({
    name: "superman",
    description: "Superman overlay skills",
    source: "./",
  });
  expect(mp.plugins.find((p) => p.name === "extra")).toEqual({
    name: "extra",
    description: "Extra plugin",
    source: "./extra",
  });

  const lock = JSON.parse(readFileSync(join(root, "superman.lock.json"), "utf8")) as Record<string, unknown>;
  expect(lock.pocock).toEqual({
    repo: "mattpocock/skills",
    sha: NEXT_SHA,
    files: expectedPocockLockFiles(nextUpstream),
  });
  expect(lock.overlay).toMatchObject({ version: "0.1.0", files: { "skills/ship/SKILL.md": sha256(shipBefore) } });
  expect((lock.tools as Record<string, string>).deno).toBe("2.9.9");
  expect((await run(["skills", "verify", "--ci"], { cwd: root, host: fake.host, env: { PATH: "/bin" } })).code).toBe(0);
});

test("skills lock --pocock replaces a non-object pocock.source entry cleanly", async () => {
  const nextUpstream = upstreamFiles("v2");
  const { root } = createRepoFixture();
  const fake = fakeGitHost({ [NEXT_SHA]: nextUpstream });
  const nullSourceMp = marketplaceJson(POCOCK_SHA);
  (nullSourceMp.plugins[0] as { source: unknown }).source = null;
  writeJson(join(root, ".claude-plugin", "marketplace.json"), nullSourceMp);
  expect(
    (await run(["skills", "lock", "--pocock", NEXT_SHA], { cwd: root, host: fake.host, env: { PATH: "/bin" } })).code,
  ).toBe(0);
});

test("skills sync and verify --ci refuse implement-spec when listed in superman.config.json", async () => {
  const forbidden = createRepoFixture({
    pocock: [...TWELVE_SKILLS.map((skill) => skill.name), "implement-spec"],
  });
  const host = fakeGitHost({ [POCOCK_SHA]: upstreamFiles() }).host;
  const refusedSync = await run(["skills", "sync"], { cwd: forbidden.root, host, env: { PATH: "/bin" } });
  expect(refusedSync.code).toBe(1);
  expect(refusedSync.stderr).toContain("implement-spec");

  const refusedVerify = await run(["skills", "verify", "--ci"], { cwd: forbidden.root, host, env: { PATH: "/bin" } });
  expect(refusedVerify.code).toBe(1);
  expect(refusedVerify.stderr).toContain("implement-spec");
});

test("skills sync keeps adopter overlay hashes and verify --ci passes when no local skills/ or marketplace.json exists", async () => {
  const host = fakeGitHost({ [POCOCK_SHA]: upstreamFiles() }).host;
  const adopter = createRepoFixture({
    forgeRepo: "r3dlex/legiox-workspace",
    withCatalog: false,
    withOverlayTree: false,
  });
  const synced = await run(["skills", "sync"], { cwd: adopter.root, host, env: { PATH: "/bin" } });
  expect(synced.code, synced.stderr).toBe(0);
  const lock = JSON.parse(readFileSync(join(adopter.root, "superman.lock.json"), "utf8")) as {
    overlay: { version: string; files: Record<string, string> };
    tools: Record<string, string>;
  };
  expect(lock.overlay.version).toBe("0.1.0");
  expect(lock.overlay.files).toEqual({ "skills/ship/SKILL.md": sha256("ship-canonical\n") });
  expect(lock.tools.deno).toBe("2.9.9");

  const verified = await run(["skills", "verify", "--ci"], { cwd: adopter.root, host, env: { PATH: "/bin" } });
  expect(verified.code, verified.stderr).toBe(0);
});

function createLocalGitProxyHost(root: string, upstreamDir: string): ExecHost {
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class RealGitProxyCommand {
    private readonly program: string;
    private readonly args: string[];
    private readonly cwd?: string;
    constructor(program: string, options: { args: string[]; cwd?: string }) {
      this.program = program;
      this.args = options.args.map((arg) => (arg === "https://github.com/mattpocock/skills.git" ? upstreamDir : arg));
      this.cwd = options.cwd;
    }
    spawn() {
      let stdout = "";
      let stderr = "";
      let code = 0;
      try {
        stdout = execFileSync(this.program, this.args, {
          cwd: this.cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
        });
      } catch (error) {
        const failed = error as { status?: number; stdout?: string; stderr?: string };
        code = failed.status ?? 1;
        stdout = failed.stdout ?? "";
        stderr = failed.stderr ?? "";
      }
      return {
        pid: 1,
        stdout: stream(stdout),
        stderr: stream(stderr),
        status: Promise.resolve({ code, signal: null }),
        kill() {},
      };
    }
  }
  return { Command: RealGitProxyCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => root };
}

function createRealGitUpstreamRepo() {
  const upstreamDir = mkdtempSync(join(tmpdir(), "superman-pocock-git-"));
  suiteDirectories.push(upstreamDir);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: upstreamDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "fixture@example.test");
  git("config", "user.name", "fixture");
  git("config", "commit.gpgsign", "false");
  const binaryAsset = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80]);
  const files: Record<string, string | Buffer> = {
    ...upstreamFiles("real-git"),
    "skills/engineering/tdd/diagram.png": binaryAsset,
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(upstreamDir, rel)), { recursive: true });
    writeFileSync(join(upstreamDir, rel), content);
  }
  git("add", "-A");
  git("commit", "-qm", "pinned pocock snapshot");
  const realSha = git("rev-parse", "HEAD");
  return { upstreamDir, binaryAsset, files, realSha };
}

let realGitUpstreamRepo: ReturnType<typeof createRealGitUpstreamRepo> | undefined;

function sharedRealGitUpstreamRepo() {
  realGitUpstreamRepo ??= createRealGitUpstreamRepo();
  return realGitUpstreamRepo;
}

test("skills sync runs end-to-end with real git commands and hashes binary non-UTF-8 assets", async () => {
  const { upstreamDir, binaryAsset, files, realSha } = sharedRealGitUpstreamRepo();
  const { root } = createRepoFixture({ sha: realSha, withLock: false });
  const result = await run(["skills", "sync", "--copy"], {
    cwd: root,
    host: createLocalGitProxyHost(root, upstreamDir),
    env: { PATH: "/bin" },
  });
  expect(result.code, result.stderr).toBe(0);
  const lock = JSON.parse(readFileSync(join(root, "superman.lock.json"), "utf8")) as {
    pocock: { sha: string; files: Record<string, string> };
  };
  expect(lock.pocock.sha).toBe(realSha);
  expect(lock.pocock.files).toEqual(expectedPocockLockFiles(files));
  expect(lock.pocock.files["skills/engineering/tdd/diagram.png"]).toBe(sha256(binaryAsset));
  expect(readFileSync(join(root, ".agents", "skills", "tdd", "diagram.png")).equals(binaryAsset)).toBe(true);
  expect(readFileSync(join(root, ".agents", "skills", "implement", "SKILL.md"), "utf8")).toBe(
    files["skills/engineering/implement/SKILL.md"],
  );
});

test("skills sync writes no skillOverrides entry when code-review is configured", async () => {
  const { upstreamDir, realSha } = sharedRealGitUpstreamRepo();
  const { root } = createRepoFixture({ sha: realSha, withLock: false });
  await run(["skills", "sync", "--copy"], {
    cwd: root,
    host: createLocalGitProxyHost(root, upstreamDir),
    env: { PATH: "/bin" },
  });
  const settings = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8")) as Record<string, unknown>;
  expect(settings.skillOverrides).toBeUndefined();
});

test("skills verify rejects a catalog category subdir mismatching the locked directory", async () => {
  const host = fakeGitHost({}).host;
  const { root } = createRepoFixture();

  const wrongPaths = TWELVE_SKILLS.map((s) => (s.name === "tdd" ? "./wrong-bucket/tdd" : s.subdir));
  writeJson(join(root, ".claude-plugin", "marketplace.json"), marketplaceJson(POCOCK_SHA, wrongPaths));
  const wrongSubdir = await run(["skills", "verify", "--ci"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(wrongSubdir.code).toBe(1);
  expect(wrongSubdir.stderr).toContain("disagrees with");
});

test("skills verify fails locally when marketplace.json is missing in the catalog repo", async () => {
  const host = fakeGitHost({}).host;
  const { root } = createRepoFixture();

  rmSync(join(root, ".claude-plugin", "marketplace.json"));
  const missingLocal = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(root, "absent") },
  });
  expect(missingLocal.code).toBe(1);
  expect(missingLocal.stderr).toContain("marketplace.json is missing");
});

test("skills verify --ci rejects a lock with a traversing pocock path and an implement-spec overlay path", async () => {
  const host = fakeGitHost({}).host;
  const { root } = createRepoFixture();

  const lockPath = join(root, "superman.lock.json");
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as {
    pocock: { files: Record<string, string> };
    overlay: { files: Record<string, string> };
  };
  lock.pocock.files["skills/tdd/../../../etc/passwd"] = "bogus";
  lock.overlay.files["skills/implement-spec/SKILL.md"] = sha256("bad");
  writeJson(lockPath, lock);
  const badLock = await run(["skills", "verify", "--ci"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(badLock.code).toBe(1);
  expect(badLock.stderr).toContain("invalid pocock file path");
  expect(badLock.stderr).toContain("implement-spec");
});

test("skills verify --ci rejects a symlink inside the canonical overlay tree", async () => {
  const host = fakeGitHost({}).host;
  const { root } = createRepoFixture();

  symlinkSync(join(root, "superman.config.json"), join(root, "skills", "ship", "link.md"));
  const symlinkRes = await run(["skills", "verify", "--ci"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(symlinkRes.code).toBe(1);
  expect(symlinkRes.stderr).toContain("symlink");
});

test("skills verify warns locally on an extra injected file inside .agents/skills/tdd", async () => {
  const upstream = upstreamFiles();
  const host = fakeGitHost({ [POCOCK_SHA]: upstream }).host;
  const { root } = createRepoFixture();

  const synced = await run(["skills", "sync", "--copy"], {
    cwd: root,
    host,
    env: { PATH: "/bin" },
  });
  expect(synced.code, synced.stderr).toBe(0);
  writeFileSync(join(root, ".agents", "skills", "tdd", "extra.md"), "injected\n");
  const extraCopy = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(root, "absent") },
  });
  expect(extraCopy.code).toBe(0);
  expect(extraCopy.stderr).toContain("unexpected file: tdd/extra.md");
});

test("skills verify warns cleanly on malformed installed_plugins.json", async () => {
  const host = fakeGitHost({}).host;
  const { root } = createRepoFixture();

  const badClaude = mkdtempSync(join(tmpdir(), "superman-bad-claude-"));
  directories.push(badClaude);
  writeJson(join(badClaude, "plugins", "installed_plugins.json"), { version: 2, plugins: "broken" });
  const badCache = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: badClaude },
  });
  expect(badCache.code).toBe(0);
  expect(badCache.stderr).toContain("invalid plugins structure");
});

test("skills lock leaves superman.config.json untouched when marketplace.json lacks a pocock entry", async () => {
  const host = fakeGitHost({ [NEXT_SHA]: upstreamFiles("v2") }).host;
  const { root } = createRepoFixture();

  const configBefore = readFileSync(join(root, "superman.config.json"), "utf8");
  writeJson(join(root, ".claude-plugin", "marketplace.json"), { name: "superman", plugins: [] });
  const failedLock = await run(["skills", "lock", "--pocock", NEXT_SHA], { cwd: root, host, env: { PATH: "/bin" } });
  expect(failedLock.code).toBe(1);
  expect(readFileSync(join(root, "superman.config.json"), "utf8")).toBe(configBefore);
});

test("skills commands validate config, host, and rethrow non-SkillsFailure errors", async () => {
  const noConfigDir = mkdtempSync(join(tmpdir(), "superman-skills-noconfig-"));
  directories.push(noConfigDir);
  const noCfg = await runSkillsVerify({ cwd: noConfigDir, ci: false });
  expect(noCfg.code).toBe(2);
  expect(noCfg.stderr.endsWith("\n") && !noCfg.stderr.endsWith("\n\n")).toBe(true);

  const noSkillsDir = mkdtempSync(join(tmpdir(), "superman-skills-noskills-"));
  directories.push(noSkillsDir);
  const cfgNoSkills = JSON.parse(valid) as Record<string, unknown>;
  delete cfgNoSkills.skills;
  writeJson(join(noSkillsDir, "superman.config.json"), cfgNoSkills);
  expect(await runSkillsVerify({ cwd: noSkillsDir, ci: false })).toEqual({
    code: 2,
    stdout: "",
    stderr: "skills verify: superman.config.json has no skills configuration\n",
  });

  const { root } = createRepoFixture();
  expect(await runSkillsSync({ cwd: root, copy: false })).toEqual({
    code: 2,
    stdout: "",
    stderr: "skills sync: no exec host\n",
  });
  expect(await runSkillsLock({ cwd: root, pocockSha: NEXT_SHA })).toEqual({
    code: 2,
    stdout: "",
    stderr: "skills lock: no exec host\n",
  });

  const throwingHost: ExecHost = {
    Command: class {
      constructor() {
        throw new Error("boom-skills");
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
  };
  await expect(runSkillsSync({ cwd: root, host: throwingHost, copy: false })).rejects.toThrow("boom-skills");
  await expect(runSkillsLock({ cwd: root, host: throwingHost, pocockSha: NEXT_SHA })).rejects.toThrow("boom-skills");
  const unreadableOverlay = createRepoFixture({ withOverlayTree: true }).root;
  const skillsDir = join(unreadableOverlay, "skills");
  chmodSync(skillsDir, 0o000);
  try {
    await expect(runSkillsVerify({ cwd: unreadableOverlay, ci: true })).rejects.toThrow();
  } finally {
    chmodSync(skillsDir, 0o755);
  }
});

test("skills sync detects catalog drift and skills verify enforces missing lock and CI=1", async () => {
  const { root } = createRepoFixture();
  writeJson(join(root, ".claude-plugin", "marketplace.json"), marketplaceJson(NEXT_SHA));
  const syncCatalogFail = await runSkillsSync({
    cwd: root,
    host: fakeGitHost({ [POCOCK_SHA]: upstreamFiles() }).host,
    env: { PATH: "/bin" },
    copy: false,
  });
  expect(syncCatalogFail.code).toBe(1);
  expect(syncCatalogFail.stderr).toContain("skills sync: marketplace.json");

  const noLock = createRepoFixture({ withLock: false }).root;
  expect((await runSkillsVerify({ cwd: noLock, ci: false, env: { PATH: "/bin" } })).code).toBe(2);
  expect((await runSkillsVerify({ cwd: noLock, ci: true, env: { PATH: "/bin" } })).code).toBe(1);
  expect(await runSkillsVerify({ cwd: createRepoFixture().root, ci: false, env: { PATH: "/bin", CI: "1" } })).toEqual({
    code: 0,
    stdout: "skills verify: ok (ci)\n",
    stderr: "",
  });
});

test("skills sync/lock/verify handle adopter defaults, sorted show order, omitted code-review, and default env forwarding", async () => {
  const minimal = createRepoFixture({
    pocock: ["tdd"],
    overlay: ["ship"],
    forgeRepo: "acme/app",
    withCatalog: false,
    withOverlayTree: false,
    withLock: false,
  }).root;
  const unsortedUpstream: Record<string, string> = {
    "skills//SKILL.md": "ignored\n",
    "skills/engineering/tdd/z.md": "z\n",
    "skills/engineering/tdd/a.md": "a\n",
    "skills/engineering/tdd/SKILL.md": "# tdd\n",
  };
  const fakeUnsorted = fakeGitHost(
    { [POCOCK_SHA]: unsortedUpstream, [NEXT_SHA]: unsortedUpstream },
    { unsortedTree: true },
  );
  const minSync = await runSkillsSync({ cwd: minimal, host: fakeUnsorted.host, copy: false });
  expect(minSync.code, minSync.stderr).toBe(0);
  expect(fakeUnsorted.calls[0]?.clearEnv).toBe(true);
  expect(fakeUnsorted.calls[0]?.env?.PATH).toBe(process.env.PATH);
  const checkoutCall = fakeUnsorted.calls.find((call) => call.args.includes("checkout"));
  expect(checkoutCall?.args.slice(checkoutCall.args.indexOf("--") + 1)).toEqual([
    "skills/engineering/tdd/SKILL.md",
    "skills/engineering/tdd/a.md",
    "skills/engineering/tdd/z.md",
  ]);

  const minSettings = JSON.parse(readFileSync(join(minimal, ".claude", "settings.json"), "utf8")) as {
    enabledPlugins: Record<string, boolean>;
    skillOverrides?: Record<string, string>;
  };
  expect(minSettings.enabledPlugins).toEqual({ "pocock@superman": true, "superman@superman": true });
  expect(minSettings.skillOverrides).toBeUndefined();
  expect(JSON.parse(readFileSync(join(minimal, "superman.lock.json"), "utf8"))).toMatchObject({
    overlay: { repo: "r3dlex/superman", version: RELEASE_VERSION, files: {} },
    tools: {},
  });

  const fakeLockAdopter = fakeGitHost({ [NEXT_SHA]: unsortedUpstream });
  expect((await runSkillsLock({ cwd: minimal, host: fakeLockAdopter.host, pocockSha: NEXT_SHA })).code).toBe(0);
  expect(fakeLockAdopter.calls[0]?.clearEnv).toBe(true);
  expect(existsSync(join(minimal, ".claude-plugin", "marketplace.json"))).toBe(false);
  expect(JSON.parse(readFileSync(join(minimal, ".claude", "settings.json"), "utf8")).enabledPlugins).toEqual({
    "pocock@superman": true,
    "superman@superman": true,
  });

  const wrongCache = createPluginCache(unsortedUpstream, { sha: POCOCK_SHA, marketplace: "superman" });
  const adopterVerify = await runSkillsVerify({
    cwd: minimal,
    ci: false,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: wrongCache.claudeConfigDir },
  });
  expect(adopterVerify.code).toBe(0);
  expect(adopterVerify.stderr).toContain("pocock@superman");
});

test("skills sync handles empty, broken, and fresh canonical overlay trees", async () => {
  const upstreamTdd = { "skills/engineering/tdd/SKILL.md": "# tdd\n" };
  const tddHost = fakeGitHost({ [POCOCK_SHA]: upstreamTdd }).host;

  const emptyOverlayDir = createRepoFixture({
    pocock: ["tdd"],
    overlay: ["ship"],
    forgeRepo: "acme/app",
    withCatalog: false,
    withOverlayTree: false,
    withLock: true,
  }).root;
  mkdirSync(join(emptyOverlayDir, "skills"), { recursive: true });
  expect((await runSkillsSync({ cwd: emptyOverlayDir, host: tddHost, env: { PATH: "/bin" }, copy: false })).code).toBe(
    0,
  );
  mkdirSync(join(emptyOverlayDir, "skills", "ship"), { recursive: true });
  const broken = await runSkillsSync({ cwd: emptyOverlayDir, host: tddHost, env: { PATH: "/bin" }, copy: false });
  expect(broken.code).toBe(1);
  expect(broken.stderr).toContain("SKILL.md is missing");

  const freshOverlay = createRepoFixture({
    pocock: ["tdd"],
    overlay: ["ship"],
    forgeRepo: "acme/app",
    withCatalog: false,
    withOverlayTree: true,
    withLock: false,
  }).root;
  expect((await runSkillsSync({ cwd: freshOverlay, host: tddHost, env: { PATH: "/bin" }, copy: false })).code).toBe(0);
  expect(JSON.parse(readFileSync(join(freshOverlay, "superman.lock.json"), "utf8")).overlay).toMatchObject({
    repo: "r3dlex/superman",
    version: RELEASE_VERSION,
  });
});

test("skills commands reject forbidden lists without catalog and handle upstream git/skill failures", async () => {
  const fullHost = fakeGitHost({ [POCOCK_SHA]: upstreamFiles(), [NEXT_SHA]: upstreamFiles() }).host;
  for (const overrides of [
    { pocock: ["implement-spec"], overlay: ["ship"] },
    { pocock: ["tdd"], overlay: ["implement-spec"] },
  ]) {
    const dir = createRepoFixture({
      ...overrides,
      forgeRepo: "acme/app",
      withCatalog: false,
      withOverlayTree: false,
      withLock: false,
    }).root;
    expect((await runSkillsSync({ cwd: dir, host: fullHost, env: { PATH: "/bin" }, copy: false })).code).toBe(1);
    expect((await runSkillsLock({ cwd: dir, host: fullHost, env: { PATH: "/bin" }, pocockSha: NEXT_SHA })).code).toBe(
      1,
    );
    const verified = await runSkillsVerify({ cwd: dir, ci: false, env: { PATH: "/bin" } });
    expect(verified.code).toBe(1);
    expect(verified.stderr).toContain("implement-spec is forbidden");
  }

  const target = createRepoFixture({
    pocock: ["tdd"],
    overlay: ["ship"],
    forgeRepo: "acme/app",
    withCatalog: false,
    withOverlayTree: false,
  }).root;
  const missingHost = fakeGitHost({ [POCOCK_SHA]: { "skills/engineering/other/SKILL.md": "# other\n" } }).host;
  const missing = await runSkillsSync({ cwd: target, host: missingHost, env: { PATH: "/bin" }, copy: false });
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("missing Pocock skill tdd");

  const ambiguousHost = fakeGitHost({
    [POCOCK_SHA]: { "skills/engineering/tdd/SKILL.md": "# a\n", "skills/other/tdd/SKILL.md": "# b\n" },
  }).host;
  const ambiguous = await runSkillsSync({ cwd: target, host: ambiguousHost, env: { PATH: "/bin" }, copy: false });
  expect(ambiguous.code).toBe(1);
  expect(ambiguous.stderr).toContain("ambiguous Pocock skill tdd");

  expect(
    (await runSkillsSync({ cwd: target, host: fakeGitHost({}).host, env: { PATH: "/bin" }, copy: false })).code,
  ).toBe(2);
  const enoentHost: ExecHost = {
    Command: class {
      constructor() {
        throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
  };
  expect((await runSkillsSync({ cwd: target, host: enoentHost, env: { PATH: "/bin" }, copy: false })).code).toBe(2);
});

test("skills verify, sync, and lock fail closed on deleted catalog skills/ and symlinked or non-directory skills/ roots", async () => {
  const upstream = upstreamFiles();
  const host = fakeGitHost({ [POCOCK_SHA]: upstream, [NEXT_SHA]: upstream }).host;

  const deletedCatalog = createRepoFixture({ forgeRepo: "R3DLEX/SUPERMAN", withOverlayTree: false }).root;
  const deletedCi = await run(["skills", "verify", "--ci"], { cwd: deletedCatalog, host, env: { PATH: "/bin" } });
  expect(deletedCi.code).toBe(1);
  expect(deletedCi.stderr).toContain("canonical overlay skills/ directory is missing");

  const upperCatalogCfg = createRepoFixture({ withOverlayTree: false }).root;
  const upperCfgPath = join(upperCatalogCfg, "superman.config.json");
  const upperCfg = JSON.parse(readFileSync(upperCfgPath, "utf8")) as { skills: { catalog: { repo: string } } };
  upperCfg.skills.catalog.repo = "R3DLEX/SUPERMAN";
  writeJson(upperCfgPath, upperCfg);
  const upperDeletedCi = await run(["skills", "verify", "--ci"], { cwd: upperCatalogCfg, host, env: { PATH: "/bin" } });
  expect(upperDeletedCi.code).toBe(1);
  expect(upperDeletedCi.stderr).toContain("canonical overlay skills/ directory is missing");

  const symSkills = createRepoFixture({ withOverlayTree: false }).root;
  const externalOverlay = createRepoFixture().root;
  symlinkSync(join(externalOverlay, "skills"), join(symSkills, "skills"));
  const symVerify = await run(["skills", "verify", "--ci"], { cwd: symSkills, host, env: { PATH: "/bin" } });
  expect(symVerify.code).toBe(1);
  expect(symVerify.stderr).toContain("symlink is not allowed at skills/");
  const symSync = await run(["skills", "sync"], { cwd: symSkills, host, env: { PATH: "/bin" } });
  expect(symSync.code).toBe(1);
  expect(symSync.stderr).toContain("symlink is not allowed at skills/");
  const symLock = await run(["skills", "lock", "--pocock", NEXT_SHA], { cwd: symSkills, host, env: { PATH: "/bin" } });
  expect(symLock.code).toBe(1);
  expect(symLock.stderr).toContain("symlink is not allowed at skills/");

  const fileSkills = createRepoFixture({ withOverlayTree: false }).root;
  writeFileSync(join(fileSkills, "skills"), "not-a-dir\n");
  const fileVerify = await run(["skills", "verify", "--ci"], { cwd: fileSkills, host, env: { PATH: "/bin" } });
  expect(fileVerify.code).toBe(1);
  expect(fileVerify.stderr).toContain("skills/ is not a directory");
});

test("skills verify and sync fail closed on symlinked or non-directory .agents/skills without touching symlink targets", async () => {
  const upstream = upstreamFiles();
  const host = fakeGitHost({ [POCOCK_SHA]: upstream, [NEXT_SHA]: upstream }).host;

  const symCopy = createRepoFixture({ onDrift: "warn" }).root;
  const innocentTarget = mkdtempSync(join(tmpdir(), "superman-innocent-target-"));
  directories.push(innocentTarget);
  const sentinel = join(innocentTarget, "keep.txt");
  writeFileSync(sentinel, "keep\n");
  mkdirSync(join(symCopy, ".agents"), { recursive: true });
  symlinkSync(innocentTarget, join(symCopy, ".agents", "skills"));

  expect((await run(["skills", "verify", "--ci"], { cwd: symCopy, host, env: { PATH: "/bin" } })).code).toBe(1);
  const symLocal = await run(["skills", "verify"], {
    cwd: symCopy,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(symCopy, "absent") },
  });
  expect(symLocal.code).toBe(1);
  expect(symLocal.stderr).toContain("symlink is not allowed at .agents/skills");
  expect((await run(["skills", "sync"], { cwd: symCopy, host, env: { PATH: "/bin" } })).code).toBe(1);
  const symCopySync = await run(["skills", "sync", "--copy"], { cwd: symCopy, host, env: { PATH: "/bin" } });
  expect(symCopySync.code).toBe(1);
  expect(symCopySync.stderr).toContain("symlink is not allowed at .agents/skills");
  expect(readFileSync(sentinel, "utf8")).toBe("keep\n");

  const fileCopy = createRepoFixture().root;
  mkdirSync(join(fileCopy, ".agents"), { recursive: true });
  writeFileSync(join(fileCopy, ".agents", "skills"), "not-a-dir\n");
  expect((await run(["skills", "verify", "--ci"], { cwd: fileCopy, host, env: { PATH: "/bin" } })).stderr).toContain(
    ".agents/skills is not a directory",
  );
  expect((await run(["skills", "sync", "--copy"], { cwd: fileCopy, host, env: { PATH: "/bin" } })).code).toBe(1);
});

test("skills verify rejects tampered overlay.repo and all skills commands reject pocock/overlay name collisions", async () => {
  const upstream = upstreamFiles();
  const host = fakeGitHost({ [POCOCK_SHA]: upstream, [NEXT_SHA]: upstream }).host;

  const tamperedRepo = createRepoFixture().root;
  const lockPath = join(tamperedRepo, "superman.lock.json");
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { overlay: { repo: string } };
  lock.overlay.repo = "attacker/evil";
  writeJson(lockPath, lock);
  const tamperedRes = await run(["skills", "verify", "--ci"], { cwd: tamperedRepo, host, env: { PATH: "/bin" } });
  expect(tamperedRes.code).toBe(1);
  expect(tamperedRes.stderr).toContain("overlay.repo");

  const colliding = createRepoFixture({
    pocock: ["tdd"],
    overlay: ["tdd"],
    forgeRepo: "acme/app",
    withCatalog: false,
    withOverlayTree: false,
  }).root;
  for (const args of [
    ["skills", "sync"],
    ["skills", "lock", "--pocock", NEXT_SHA],
    ["skills", "verify", "--ci"],
  ]) {
    const res = await run(args, { cwd: colliding, host, env: { PATH: "/bin" } });
    expect(res.code, args.join(" ")).toBe(1);
    expect(res.stderr).toContain("both skills.pocock and skills.overlay: tdd");
  }
});

test("skills sync and skills lock fail closed when marketplace.json is missing in the catalog repo", async () => {
  const upstream = upstreamFiles();
  const host = fakeGitHost({ [POCOCK_SHA]: upstream, [NEXT_SHA]: upstream }).host;
  for (const forgeRepo of ["r3dlex/superman", "R3DLEX/SUPERMAN"]) {
    const missingCatalog = createRepoFixture({ forgeRepo, withCatalog: false }).root;
    const syncRes = await run(["skills", "sync"], { cwd: missingCatalog, host, env: { PATH: "/bin" } });
    expect(syncRes.code, forgeRepo).toBe(1);
    expect(syncRes.stderr).toContain(".claude-plugin/marketplace.json is missing");

    const lockRes = await run(["skills", "lock", "--pocock", NEXT_SHA], {
      cwd: missingCatalog,
      host,
      env: { PATH: "/bin" },
    });
    expect(lockRes.code, forgeRepo).toBe(1);
    expect(lockRes.stderr).toContain(".claude-plugin/marketplace.json is missing");
  }
});

function createEscapeTargetFixture() {
  const upstream = upstreamFiles();
  const host = fakeGitHost({ [POCOCK_SHA]: upstream, [NEXT_SHA]: upstream }).host;
  const innocent = mkdtempSync(join(tmpdir(), "superman-escape-target-"));
  directories.push(innocent);
  mkdirSync(join(innocent, "skills"), { recursive: true });
  const sentinel = join(innocent, "skills", "keep.txt");
  writeFileSync(sentinel, "keep\n");
  return { host, innocent, sentinel };
}

test("skills sync and verify fail closed when .agents itself is a symlink", async () => {
  const { host, innocent, sentinel } = createEscapeTargetFixture();

  const symAgents = createRepoFixture().root;
  symlinkSync(innocent, join(symAgents, ".agents"));
  expect((await run(["skills", "sync", "--copy"], { cwd: symAgents, host, env: { PATH: "/bin" } })).code).toBe(1);
  expect((await run(["skills", "verify", "--ci"], { cwd: symAgents, host, env: { PATH: "/bin" } })).stderr).toContain(
    "symlink is not allowed at .agents",
  );
  expect(readFileSync(sentinel, "utf8")).toBe("keep\n");
});

test("skills sync and verify fail closed on symlinked .claude or .claude/settings.json without touching targets, and verify on .claude as a regular file", async () => {
  const { host, innocent } = createEscapeTargetFixture();

  const symClaude = createRepoFixture().root;
  symlinkSync(innocent, join(symClaude, ".claude"));
  const syncSymClaude = await run(["skills", "sync"], { cwd: symClaude, host, env: { PATH: "/bin" } });
  expect(syncSymClaude.code).toBe(1);
  expect(syncSymClaude.stderr).toContain("symlink is not allowed at .claude");
  expect((await run(["skills", "verify", "--ci"], { cwd: symClaude, host, env: { PATH: "/bin" } })).code).toBe(1);
  expect(existsSync(join(innocent, "settings.json"))).toBe(false);

  const fileClaude = createRepoFixture().root;
  writeFileSync(join(fileClaude, ".claude"), "not-a-dir\n");
  const verifyFileClaude = await run(["skills", "verify", "--ci"], { cwd: fileClaude, host, env: { PATH: "/bin" } });
  expect(verifyFileClaude.code).toBe(1);
  expect(verifyFileClaude.stderr).toContain(".claude is not a directory");

  const symSettings = createRepoFixture().root;
  const targetSettings = join(innocent, "settings-target.json");
  writeFileSync(targetSettings, "{}\n");
  mkdirSync(join(symSettings, ".claude"), { recursive: true });
  symlinkSync(targetSettings, join(symSettings, ".claude", "settings.json"));
  const syncSymSettings = await run(["skills", "sync"], { cwd: symSettings, host, env: { PATH: "/bin" } });
  expect(syncSymSettings.code).toBe(1);
  expect(syncSymSettings.stderr).toContain("symlink is not allowed at .claude/settings.json");
  expect((await run(["skills", "verify", "--ci"], { cwd: symSettings, host, env: { PATH: "/bin" } })).stderr).toContain(
    "symlink is not allowed at .claude/settings.json",
  );
  expect(readFileSync(targetSettings, "utf8")).toBe("{}\n");
});

test("skills sync and lock fail closed on a symlinked .claude-plugin, and verify on a symlinked marketplace.json", async () => {
  const { host, innocent } = createEscapeTargetFixture();

  const symPluginDir = createRepoFixture({ withCatalog: false }).root;
  symlinkSync(innocent, join(symPluginDir, ".claude-plugin"));
  expect((await run(["skills", "sync"], { cwd: symPluginDir, host, env: { PATH: "/bin" } })).stderr).toContain(
    "symlink is not allowed at .claude-plugin",
  );
  expect(
    (await run(["skills", "lock", "--pocock", NEXT_SHA], { cwd: symPluginDir, host, env: { PATH: "/bin" } })).code,
  ).toBe(1);

  const symMarketplace = createRepoFixture({ withCatalog: false }).root;
  const targetMp = join(innocent, "mp.json");
  writeJson(targetMp, marketplaceJson());
  mkdirSync(join(symMarketplace, ".claude-plugin"), { recursive: true });
  symlinkSync(targetMp, join(symMarketplace, ".claude-plugin", "marketplace.json"));
  expect(
    (await run(["skills", "verify", "--ci"], { cwd: symMarketplace, host, env: { PATH: "/bin" } })).stderr,
  ).toContain("symlink is not allowed at .claude-plugin/marketplace.json");
});

function createAdopterForUpstreamFetch(pocock: string[] = ["tdd"]): string {
  return createRepoFixture({
    pocock,
    overlay: ["ship"],
    forgeRepo: "acme/app",
    withCatalog: false,
    withOverlayTree: false,
    withLock: false,
  }).root;
}

test("fetchUpstreamPocock rejects top-level skills/SKILL.md that lacks a skill directory segment", async () => {
  const rootSkillHost = fakeGitHost({
    [POCOCK_SHA]: {
      "skills/SKILL.md": "# root\n",
      "skills/engineering/implement-spec/SKILL.md": "# forbidden\n",
    },
  }).host;
  const rootSkillRes = await runSkillsSync({
    cwd: createAdopterForUpstreamFetch(["skills"]),
    host: rootSkillHost,
    env: { PATH: "/bin" },
    copy: false,
  });
  expect(rootSkillRes.code).toBe(1);
  expect(rootSkillRes.stderr).toContain("missing Pocock skill skills");
});

test("fetchUpstreamPocock rejects nested implement-spec inside a configured skill or as a parent dir", async () => {
  const forbiddenTrees: FakeCommitTree[] = [
    { "skills/implement-spec/tdd/SKILL.md": "# nested\n" },
    { "skills/engineering/tdd/SKILL.md": "# tdd\n", "skills/engineering/tdd/implement-spec/extra.md": "# bad\n" },
  ];
  for (const tree of forbiddenTrees) {
    const res = await runSkillsSync({
      cwd: createAdopterForUpstreamFetch(),
      host: fakeGitHost({ [POCOCK_SHA]: tree }).host,
      env: { PATH: "/bin" },
      copy: false,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("implement-spec");
  }
});

test("fetchUpstreamPocock rejects symlink 120000 and submodule 160000 modes inside selected skill dirs", async () => {
  for (const badMode of ["120000", "160000"]) {
    const res = await runSkillsSync({
      cwd: createAdopterForUpstreamFetch(),
      host: fakeGitHost({
        [POCOCK_SHA]: {
          "skills/engineering/tdd/SKILL.md": "# tdd\n",
          "skills/engineering/tdd/bad": { content: "x", mode: badMode },
        },
      }).host,
      env: { PATH: "/bin" },
      copy: false,
    });
    expect(res.code, badMode).toBe(1);
    expect(res.stderr).toContain(`non-regular mode ${badMode}`);
  }
});

test("fetchUpstreamPocock exits 2 on malformed ls-tree -z output and exits 1 on companion path traversal", async () => {
  const badTreeRes = await runSkillsSync({
    cwd: createAdopterForUpstreamFetch(),
    host: fakeGitHost({ [POCOCK_SHA]: {} }, { rawLsTree: "bad-entry-without-tab\0" }).host,
    env: { PATH: "/bin" },
    copy: false,
  });
  expect(badTreeRes.code).toBe(2);
  expect(badTreeRes.stderr).toContain("malformed git ls-tree output");

  const traversalRes = await runSkillsSync({
    cwd: createAdopterForUpstreamFetch(),
    host: fakeGitHost({
      [POCOCK_SHA]: {
        "skills/engineering/tdd/SKILL.md": "# tdd\n",
        "skills/engineering/tdd/../evil.md": "# escape\n",
      },
    }).host,
    env: { PATH: "/bin" },
    copy: false,
  });
  expect(traversalRes.code).toBe(1);
  expect(traversalRes.stderr).toContain("invalid upstream Pocock file path");
});

test("fetchUpstreamPocock accepts mode 100755 and hashes binary Buffer bytes identically", async () => {
  const binary = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x41]);
  const okDir = createAdopterForUpstreamFetch();
  const okRes = await runSkillsSync({
    cwd: okDir,
    host: fakeGitHost({
      [POCOCK_SHA]: {
        "skills/engineering/tdd/SKILL.md": "# tdd\n",
        "skills/engineering/tdd/run": { content: binary, mode: "100755" },
      },
    }).host,
    env: { PATH: "/bin" },
    copy: true,
  });
  expect(okRes.code, okRes.stderr).toBe(0);
  const lock = JSON.parse(readFileSync(join(okDir, "superman.lock.json"), "utf8")) as {
    pocock: { files: Record<string, string> };
  };
  expect(lock.pocock.files["skills/engineering/tdd/run"]).toBe(sha256(binary));
  expect(readFileSync(join(okDir, ".agents", "skills", "tdd", "run")).equals(binary)).toBe(true);
});

test("skills sync and skills verify validate .github/plugin/marketplace.json and .github/copilot/settings.json integrity", async () => {
  expect(typeof renderCopilotMarketplace).toBe("function");
  const { host, innocent } = createEscapeTargetFixture();
  const currentVersion: string = RELEASE_VERSION;
  const driftedVersion = currentVersion === "9.9.9" ? "9.9.8" : "9.9.9";

  const validRepo = createRepoFixture({ withLock: false }).root;
  writeJson(
    join(validRepo, ".github", "plugin", "marketplace.json"),
    renderCopilotMarketplace({ version: driftedVersion }),
  );
  const freshDriftedSync = await run(["skills", "sync", "--harness", "copilot"], {
    cwd: validRepo,
    host,
    env: { PATH: "/bin" },
  });
  expect(freshDriftedSync.code).toBe(1);
  expect(freshDriftedSync.stderr).toContain(
    `skills sync: .github/plugin/marketplace.json superman plugin version "${driftedVersion}" disagrees with release version "${RELEASE_VERSION}"`,
  );

  writeJson(
    join(validRepo, ".github", "plugin", "marketplace.json"),
    renderCopilotMarketplace({ version: RELEASE_VERSION }),
  );
  const freshSync = await run(["skills", "sync", "--harness", "copilot"], {
    cwd: validRepo,
    host,
    env: { PATH: "/bin" },
  });
  expect(freshSync.code, freshSync.stderr).toBe(0);
  expect((await run(["skills", "verify", "--ci"], { cwd: validRepo, host, env: { PATH: "/bin" } })).code).toBe(0);

  const lockDriftedRepo = createRepoFixture().root;
  const lockPath = join(lockDriftedRepo, "superman.lock.json");
  const lockData = JSON.parse(readFileSync(lockPath, "utf8")) as { overlay: { version: string } };
  lockData.overlay.version = driftedVersion;
  writeJson(lockPath, lockData);
  writeJson(
    join(lockDriftedRepo, ".github", "plugin", "marketplace.json"),
    renderCopilotMarketplace({ version: RELEASE_VERSION }),
  );
  const driftedLockSync = await run(["skills", "sync", "--harness", "copilot"], {
    cwd: lockDriftedRepo,
    host,
    env: { PATH: "/bin" },
  });
  expect(driftedLockSync.code).toBe(1);
  expect(driftedLockSync.stderr).toContain(
    `skills sync: .github/plugin/marketplace.json superman plugin version "${RELEASE_VERSION}" disagrees with superman.lock.json "${driftedVersion}"`,
  );
  const driftedLockVerify = await run(["skills", "verify", "--ci"], {
    cwd: lockDriftedRepo,
    host,
    env: { PATH: "/bin" },
  });
  expect(driftedLockVerify.code).toBe(1);
  expect(driftedLockVerify.stderr).toContain(
    `skills verify (ci): .github/plugin/marketplace.json superman plugin version "${RELEASE_VERSION}" disagrees with superman.lock.json "${driftedVersion}"`,
  );

  writeJson(
    join(validRepo, ".github", "plugin", "marketplace.json"),
    renderCopilotMarketplace({ name: "wrong-market", pluginPath: "./other" }),
  );
  const wrongMetaSync = await run(["skills", "sync", "--harness", "copilot"], {
    cwd: validRepo,
    host,
    env: { PATH: "/bin" },
  });
  expect(wrongMetaSync.code).toBe(1);
  expect(wrongMetaSync.stderr).toContain('.github/plugin/marketplace.json name "wrong-market" disagrees');
  const wrongMetaVerify = await run(["skills", "verify"], {
    cwd: validRepo,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(validRepo, "absent") },
  });
  expect(wrongMetaVerify.code).toBe(1);
  expect(wrongMetaVerify.stderr).toContain(
    '.github/plugin/marketplace.json superman plugin source "./other" disagrees with expected "./"',
  );

  writeFileSync(join(validRepo, ".github", "plugin", "marketplace.json"), "{corrupt");
  expect((await run(["skills", "sync"], { cwd: validRepo, host, env: { PATH: "/bin" } })).code).toBe(2);
  expect((await run(["skills", "verify", "--ci"], { cwd: validRepo, host, env: { PATH: "/bin" } })).code).toBe(2);

  const symPluginDir = createRepoFixture().root;
  const externalPluginDir = join(innocent, "plugin-target");
  writeJson(join(externalPluginDir, "marketplace.json"), renderCopilotMarketplace());
  mkdirSync(join(symPluginDir, ".github"), { recursive: true });
  symlinkSync(externalPluginDir, join(symPluginDir, ".github", "plugin"));
  expect((await run(["skills", "sync"], { cwd: symPluginDir, host, env: { PATH: "/bin" } })).stderr).toContain(
    "symlink is not allowed at .github/plugin",
  );
  expect(
    (await run(["skills", "verify", "--ci"], { cwd: symPluginDir, host, env: { PATH: "/bin" } })).stderr,
  ).toContain("symlink is not allowed at .github/plugin");

  const symCatalogFile = createRepoFixture().root;
  const externalCatalogFile = join(innocent, "copilot-mp.json");
  writeJson(externalCatalogFile, renderCopilotMarketplace());
  mkdirSync(join(symCatalogFile, ".github", "plugin"), { recursive: true });
  symlinkSync(externalCatalogFile, join(symCatalogFile, ".github", "plugin", "marketplace.json"));
  expect((await run(["skills", "sync"], { cwd: symCatalogFile, host, env: { PATH: "/bin" } })).stderr).toContain(
    "symlink is not allowed at .github/plugin/marketplace.json",
  );
  expect(
    (await run(["skills", "verify", "--ci"], { cwd: symCatalogFile, host, env: { PATH: "/bin" } })).stderr,
  ).toContain("symlink is not allowed at .github/plugin/marketplace.json");

  const symCopilotSettings = createRepoFixture().root;
  const externalSettings = join(innocent, "copilot-settings.json");
  writeFileSync(externalSettings, "{}\n");
  mkdirSync(join(symCopilotSettings, ".github", "copilot"), { recursive: true });
  symlinkSync(externalSettings, join(symCopilotSettings, ".github", "copilot", "settings.json"));
  expect(
    (await run(["skills", "verify", "--ci"], { cwd: symCopilotSettings, host, env: { PATH: "/bin" } })).stderr,
  ).toContain("symlink is not allowed at .github/copilot/settings.json");

  const fileCopilotDir = createRepoFixture().root;
  mkdirSync(join(fileCopilotDir, ".github"), { recursive: true });
  writeFileSync(join(fileCopilotDir, ".github", "copilot"), "not-a-dir\n");
  expect(
    (await run(["skills", "verify", "--ci"], { cwd: fileCopilotDir, host, env: { PATH: "/bin" } })).stderr,
  ).toContain(".github/copilot is not a directory");

  const customNameRepo = createRepoFixture().root;
  writeJson(join(customNameRepo, ".claude-plugin", "marketplace.json"), {
    ...marketplaceJson(),
    name: "custom-market",
  });
  writeJson(
    join(customNameRepo, ".github", "plugin", "marketplace.json"),
    renderCopilotMarketplace({ name: "custom-market" }),
  );
  expect((await run(["skills", "verify", "--ci"], { cwd: customNameRepo, host, env: { PATH: "/bin" } })).code).toBe(0);

  const adopterWithBadCopilotCatalog = createRepoFixture({
    forgeRepo: "acme/app",
    withCatalog: false,
    withOverlayTree: false,
  }).root;
  writeJson(
    join(adopterWithBadCopilotCatalog, ".github", "plugin", "marketplace.json"),
    renderCopilotMarketplace({ name: "wrong-adopter-market" }),
  );
  const adopterVerifyRes = await run(["skills", "verify", "--ci"], {
    cwd: adopterWithBadCopilotCatalog,
    host,
    env: { PATH: "/bin" },
  });
  expect(adopterVerifyRes.code).toBe(1);
  expect(adopterVerifyRes.stderr).toContain(
    '.github/plugin/marketplace.json name "wrong-adopter-market" disagrees with expected "superman"',
  );
});
