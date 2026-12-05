import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const valid = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
const POCOCK_SHA = "59db609eb1e18aaf59b63284d0e52255aff0c63c";
const NEXT_SHA = "1111111111111111111111111111111111111111";

// Exact 12 configured flow skills from spec §5.3 and §5.6 (verified against
// mattpocock/skills@59db609eb1e18aaf59b63284d0e52255aff0c63c and Claude Code 2.1.334).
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
  // Upstream also ships implement-spec and ask-matt; superman must exclude both.
  files["skills/engineering/implement-spec/SKILL.md"] = "---\nname: implement-spec\n---\nForbidden merger skill.\n";
  files["skills/engineering/ask-matt/SKILL.md"] = "---\nname: ask-matt\n---\nUnconfigured router.\n";
  return files;
}

function expectedPocockLockFiles(files: Record<string, string>): Record<string, string> {
  const expected: Record<string, string> = {};
  const allowedPrefixes = TWELVE_SKILLS.map((skill) => `skills/${skill.subdir.slice(2)}/`);
  for (const path of Object.keys(files).sort()) {
    if (allowedPrefixes.some((prefix) => path.startsWith(prefix))) {
      expected[path] = sha256(files[path] ?? "");
    }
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
  (config.forge as Record<string, unknown>).repo = options.forgeRepo ?? "r3dlex/superman";
  config.skills = {
    pocock: options.pocock ?? TWELVE_SKILLS.map((skill) => skill.name),
    overlay: [...OVERLAY_SKILLS],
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
    for (const name of OVERLAY_SKILLS) {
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
        deno: "2.9.8",
        node: "26",
        pnpm: "12.16.1",
        archgate: "0.61.0",
        biome: "2.6.4",
        trivy: "0.76.1",
      },
    });
  }

  if (options.existingSettings) {
    writeJson(join(root, ".claude", "settings.json"), options.existingSettings);
  }

  return { root, overlayFiles };
}

function handleFakeGit(
  program: string,
  args: string[],
  commits: Record<string, Record<string, string>>,
): { stdout: string; stderr: string; code: number } {
  if (program !== "git") return { stdout: "", stderr: `unexpected ${program}`, code: 1 };
  const sub = args[0];
  if (sub === "init") return { stdout: "", stderr: "", code: 0 };
  if (sub === "fetch") {
    const sha = args[4] ?? "";
    return commits[sha] ? { stdout: "", stderr: "", code: 0 } : { stdout: "", stderr: `missing ${sha}\n`, code: 1 };
  }
  if (sub === "ls-tree") {
    const tree = commits[args[3] ?? ""];
    return tree
      ? { stdout: `${Object.keys(tree).sort().join("\n")}\n`, stderr: "", code: 0 }
      : { stdout: "", stderr: "bad tree\n", code: 1 };
  }
  if (sub === "show") {
    const spec = args[1] ?? "";
    const colon = spec.indexOf(":");
    const content = commits[spec.slice(0, colon)]?.[spec.slice(colon + 1)];
    return content !== undefined
      ? { stdout: content, stderr: "", code: 0 }
      : { stdout: "", stderr: "missing\n", code: 1 };
  }
  return { stdout: "", stderr: `unexpected git ${args.join(" ")}`, code: 1 };
}

function fakeGitHost(commits: Record<string, Record<string, string>>): {
  host: ExecHost;
  calls: { program: string; args: string[] }[];
} {
  const calls: { program: string; args: string[] }[] = [];
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly outcome: { stdout: string; stderr: string; code: number };
    constructor(program: string, options: { args: string[] }) {
      calls.push({ program, args: options.args });
      this.outcome = handleFakeGit(program, options.args, commits);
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
  files: Record<string, string>,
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

test("skills sync writes deterministic Claude settings with code-review override, locks exact 12 Pocock skills excluding implement-spec, preserves lock.tools, and never edits skill files", async () => {
  const upstream = upstreamFiles();
  const { root } = createRepoFixture({
    existingSettings: { permissions: { allow: ["Read"] }, skillOverrides: { legacy: "off" } },
  });
  const shipPath = join(root, "skills", "ship", "SKILL.md");
  const shipBefore = readFileSync(shipPath);

  const fake = fakeGitHost({ [POCOCK_SHA]: upstream });
  const first = await run(["skills", "sync"], { cwd: root, host: fake.host, env: { PATH: "/bin" } });
  expect(first.code, first.stderr).toBe(0);
  expect(first.stdout).toContain("skills sync:");

  // Assert canonical overlay skill file is byte-identical after sync.
  expect(readFileSync(shipPath).equals(shipBefore)).toBe(true);

  const settings = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8")) as Record<string, unknown>;
  expect(settings).toEqual({
    permissions: { allow: ["Read"] },
    extraKnownMarketplaces: { superman: { source: { source: "github", repo: "r3dlex/superman" } } },
    enabledPlugins: { "pocock@superman": true, "superman@superman": true },
    skillOverrides: { legacy: "off", "code-review": "off" },
  });

  const lock = JSON.parse(readFileSync(join(root, "superman.lock.json"), "utf8")) as {
    version: number;
    pocock: { repo: string; sha: string; files: Record<string, string> };
    overlay: { repo: string; version: string; files: Record<string, string> };
    tools: Record<string, string>;
  };
  expect(lock.pocock).toEqual({ repo: "mattpocock/skills", sha: POCOCK_SHA, files: expectedPocockLockFiles(upstream) });
  expect(Object.keys(lock.pocock.files).some((p) => p.includes("implement-spec") || p.includes("ask-matt"))).toBe(
    false,
  );
  expect(lock.overlay.files["skills/ship/SKILL.md"]).toBe(sha256(shipBefore));
  expect(lock.tools).toEqual({
    deno: "2.9.8",
    node: "26",
    pnpm: "12.16.1",
    archgate: "0.61.0",
    biome: "2.6.4",
    trivy: "0.76.1",
  });

  const settingsRaw = readFileSync(join(root, ".claude", "settings.json"), "utf8");
  const lockRaw = readFileSync(join(root, "superman.lock.json"), "utf8");
  const second = await run(["skills", "sync"], { cwd: root, host: fake.host, env: { PATH: "/bin" } });
  expect(second.code, second.stderr).toBe(0);
  expect(readFileSync(join(root, ".claude", "settings.json"), "utf8")).toBe(settingsRaw);
  expect(readFileSync(join(root, "superman.lock.json"), "utf8")).toBe(lockRaw);
});

test("skills sync --copy writes byte-identical configured skills to .agents/skills and purges unconfigured implement-spec", async () => {
  const upstream = upstreamFiles();
  const { root } = createRepoFixture();
  const staleForbidden = join(root, ".agents", "skills", "implement-spec", "SKILL.md");
  mkdirSync(dirname(staleForbidden), { recursive: true });
  writeFileSync(staleForbidden, "stale forbidden skill\n");

  const fake = fakeGitHost({ [POCOCK_SHA]: upstream });
  const result = await run(["skills", "sync", "--copy"], { cwd: root, host: fake.host, env: { PATH: "/bin" } });
  expect(result.code, result.stderr).toBe(0);
  expect(existsSync(staleForbidden)).toBe(false);
  expect(readFileSync(join(root, ".agents", "skills", "tdd", "SKILL.md"), "utf8")).toBe(
    upstream["skills/engineering/tdd/SKILL.md"],
  );
  expect(readFileSync(join(root, ".agents", "skills", "tdd", "tests.md"), "utf8")).toBe(
    upstream["skills/engineering/tdd/tests.md"],
  );
  expect(existsSync(join(root, ".agents", "skills", "ask-matt"))).toBe(false);

  // Verify against clean copy passes locally.
  const cleanVerify = await run(["skills", "verify"], {
    cwd: root,
    host: fake.host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(root, "no-claude-cache") },
  });
  expect(cleanVerify.code, cleanVerify.stderr).toBe(0);

  // A 1-byte edit in .agents/skills warns locally and exits 0 with non-waiver note.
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

test("skills verify warns on a 1-byte edit or SHA drift in the Claude plugin cache locally (exit 0) and fails when onDrift is fail", async () => {
  const upstream = upstreamFiles();
  const { root } = createRepoFixture();
  const { claudeConfigDir, installPath } = createPluginCache(upstream);
  const host = fakeGitHost({}).host;

  // Unmodified plugin cache passes cleanly.
  const clean = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: claudeConfigDir },
  });
  expect(clean).toEqual({ code: 0, stdout: "skills verify: ok\n", stderr: "" });

  // 1-byte edit inside the installed Claude plugin cache triggers local warning + exit 0.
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

  // Same 1-byte edit fails with exit 1 when config sets onDrift: "fail".
  const configPath = join(root, "superman.config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as { skills: { onDrift: string } };
  config.skills.onDrift = "fail";
  writeJson(configPath, config);
  const strict = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: claudeConfigDir },
  });
  expect(strict.code).toBe(1);
  expect(strict.stderr).toContain("skills/engineering/tdd/SKILL.md");

  // SHA drift in installed_plugins.json warns locally under onDrift: "warn".
  config.skills.onDrift = "warn";
  writeJson(configPath, config);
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

test("skills verify --ci (and CI=true) enforces hard gate G7 on lock, catalog, config, and canonical overlay integrity", async () => {
  const { root } = createRepoFixture();
  const host = fakeGitHost({}).host;

  // Clean repo passes in --ci mode even without any local ~/.claude plugin cache.
  const okCi = await run(["skills", "verify", "--ci"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(root, "absent") },
  });
  expect(okCi).toEqual({ code: 0, stdout: "skills verify: ok (ci)\n", stderr: "" });

  // CI=true enables CI mode without --ci flag.
  const okEnvCi = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CI: "true", CLAUDE_CONFIG_DIR: join(root, "absent") },
  });
  expect(okEnvCi).toEqual({ code: 0, stdout: "skills verify: ok (ci)\n", stderr: "" });

  // Catalog SHA disagrees with lock -> exit 1 in CI mode.
  writeJson(join(root, ".claude-plugin", "marketplace.json"), marketplaceJson(NEXT_SHA));
  const shaMismatch = await run(["skills", "verify", "--ci"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(shaMismatch.code).toBe(1);
  expect(shaMismatch.stderr).toContain("marketplace");

  // Catalog skill list includes implement-spec -> exit 1.
  writeJson(
    join(root, ".claude-plugin", "marketplace.json"),
    marketplaceJson(POCOCK_SHA, [...TWELVE_SKILLS.map((skill) => skill.subdir), "./engineering/implement-spec"]),
  );
  const forbiddenCatalog = await run(["skills", "verify", "--ci"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(forbiddenCatalog.code).toBe(1);
  expect(forbiddenCatalog.stderr).toContain("implement-spec");

  // Restore catalog, edit canonical overlay SKILL.md by 1 byte -> exit 1 in CI mode.
  writeJson(join(root, ".claude-plugin", "marketplace.json"), marketplaceJson(POCOCK_SHA));
  const shipPath = join(root, "skills", "ship", "SKILL.md");
  writeFileSync(shipPath, `${readFileSync(shipPath, "utf8")}!`);
  const overlayDrift = await run(["skills", "verify", "--ci"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(overlayDrift.code).toBe(1);
  expect(overlayDrift.stderr).toContain("skills/ship/SKILL.md");
});

test("skills lock --pocock <sha> bumps config, catalog, settings, and lock while preserving tools and canonical overlay hashes", async () => {
  const nextUpstream = upstreamFiles("v2");
  const { root } = createRepoFixture();
  const shipPath = join(root, "skills", "ship", "SKILL.md");
  const shipBefore = readFileSync(shipPath);

  const fake = fakeGitHost({ [NEXT_SHA]: nextUpstream });
  const badSha = await run(["skills", "lock", "--pocock", "not-a-sha"], {
    cwd: root,
    host: fake.host,
    env: { PATH: "/bin" },
  });
  expect(badSha.code).toBe(2);

  const bumped = await run(["skills", "lock", "--pocock", NEXT_SHA], {
    cwd: root,
    host: fake.host,
    env: { PATH: "/bin" },
  });
  expect(bumped.code, bumped.stderr).toBe(0);
  expect(readFileSync(shipPath).equals(shipBefore)).toBe(true);

  const updatedConfig = JSON.parse(readFileSync(join(root, "superman.config.json"), "utf8")) as {
    skills: { catalog: { pocockSha: string } };
  };
  expect(updatedConfig.skills.catalog.pocockSha).toBe(NEXT_SHA);

  const updatedMarketplace = JSON.parse(readFileSync(join(root, ".claude-plugin", "marketplace.json"), "utf8")) as {
    plugins: { name: string; source: { sha?: string }; skills?: string[] }[];
  };
  const pocockPlugin = updatedMarketplace.plugins.find((plugin) => plugin.name === "pocock");
  expect(pocockPlugin?.source.sha).toBe(NEXT_SHA);
  expect(pocockPlugin?.skills).toHaveLength(12);
  expect(pocockPlugin?.skills?.some((path) => path.includes("implement-spec"))).toBe(false);

  const updatedLock = JSON.parse(readFileSync(join(root, "superman.lock.json"), "utf8")) as {
    pocock: { sha: string; files: Record<string, string> };
    overlay: { version: string; files: Record<string, string> };
    tools: Record<string, string>;
  };
  expect(updatedLock.pocock.sha).toBe(NEXT_SHA);
  expect(updatedLock.pocock.files).toEqual(expectedPocockLockFiles(nextUpstream));
  expect(updatedLock.overlay.version).toBe("0.1.0");
  expect(updatedLock.overlay.files["skills/ship/SKILL.md"]).toBe(sha256(shipBefore));
  expect(updatedLock.tools.deno).toBe("2.9.8");

  // Post-bump CI verify succeeds cleanly.
  const verified = await run(["skills", "verify", "--ci"], { cwd: root, host: fake.host, env: { PATH: "/bin" } });
  expect(verified.code, verified.stderr).toBe(0);
});

test("skills refuses implement-spec in config and preserves adopter overlay hashes when no local skills/ tree exists", async () => {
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

  // Adopter repository (not r3dlex/superman, no local skills/ or marketplace.json).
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
  expect(lock.tools.deno).toBe("2.9.8");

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

test("skills sync works end-to-end with real git commands against a local pinned upstream fixture commit", async () => {
  const upstreamDir = mkdtempSync(join(tmpdir(), "superman-pocock-git-"));
  directories.push(upstreamDir);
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
  const files = upstreamFiles("real-git");
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(upstreamDir, rel)), { recursive: true });
    writeFileSync(join(upstreamDir, rel), content);
  }
  git("add", "-A");
  git("commit", "-qm", "pinned pocock snapshot");
  const realSha = git("rev-parse", "HEAD");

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
  expect(readFileSync(join(root, ".agents", "skills", "implement", "SKILL.md"), "utf8")).toBe(
    files["skills/engineering/implement/SKILL.md"],
  );
});

test("skills verify rejects catalog path mismatches, lock traversal/bad digests, overlay symlinks, and missing catalog locally", async () => {
  const host = fakeGitHost({}).host;
  const { root } = createRepoFixture();

  // Wrong category subdir in catalog disagrees with locked directory.
  const wrongPaths = TWELVE_SKILLS.map((s) => (s.name === "tdd" ? "./wrong-bucket/tdd" : s.subdir));
  writeJson(join(root, ".claude-plugin", "marketplace.json"), marketplaceJson(POCOCK_SHA, wrongPaths));
  const wrongSubdir = await run(["skills", "verify", "--ci"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(wrongSubdir.code).toBe(1);
  expect(wrongSubdir.stderr).toContain("disagrees with");

  // Missing catalog in catalog repo fails locally too (no local exemption).
  rmSync(join(root, ".claude-plugin", "marketplace.json"));
  const missingLocal = await run(["skills", "verify"], {
    cwd: root,
    host,
    env: { PATH: "/bin", CLAUDE_CONFIG_DIR: join(root, "absent") },
  });
  expect(missingLocal.code).toBe(1);
  expect(missingLocal.stderr).toContain("marketplace.json is missing");

  // Lock path traversal and bogus digest are refused.
  writeJson(join(root, ".claude-plugin", "marketplace.json"), marketplaceJson(POCOCK_SHA));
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

test("skills verify detects symlinks, extra copy files, malformed plugin cache, and never leaves partial lock writes", async () => {
  const upstream = upstreamFiles();
  const host = fakeGitHost({ [NEXT_SHA]: upstreamFiles("v2") }).host;
  const { root } = createRepoFixture();

  // Symlink inside canonical overlay tree is rejected by verify --ci.
  symlinkSync(join(root, "superman.config.json"), join(root, "skills", "ship", "link.md"));
  const symlinkRes = await run(["skills", "verify", "--ci"], { cwd: root, host, env: { PATH: "/bin" } });
  expect(symlinkRes.code).toBe(1);
  expect(symlinkRes.stderr).toContain("symlink");
  rmSync(join(root, "skills", "ship", "link.md"));

  // Extra injected file inside .agents/skills/tdd triggers local drift warning.
  const synced = await run(["skills", "sync", "--copy"], {
    cwd: root,
    host: fakeGitHost({ [POCOCK_SHA]: upstream }).host,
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

  // Malformed installed_plugins.json warns cleanly instead of silently passing.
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

  // skills lock leaves superman.config.json untouched if marketplace.json lacks pocock entry.
  const configBefore = readFileSync(join(root, "superman.config.json"), "utf8");
  writeJson(join(root, ".claude-plugin", "marketplace.json"), { name: "superman", plugins: [] });
  const failedLock = await run(["skills", "lock", "--pocock", NEXT_SHA], { cwd: root, host, env: { PATH: "/bin" } });
  expect(failedLock.code).toBe(1);
  expect(readFileSync(join(root, "superman.config.json"), "utf8")).toBe(configBefore);
});
