import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import { lockTemplate } from "../src/templates/lock.ts";
import { DENO_VERSION } from "../src/templates/runtime.ts";
import { nodeHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const profileDir = mkdtempSync(join(tmpdir(), "superman-init-validation-profile-"));
const sharedProfile = join(profileDir, "profile.json");
{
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
  writeFileSync(
    sharedProfile,
    `${JSON.stringify(
      {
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
      },
      null,
      2,
    )}\n`,
  );
}
afterAll(() => {
  rmSync(profileDir, { recursive: true, force: true });
});

function fixture(): string {
  const directory = initRepo("superman-init-validation-");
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

async function init(cwd: string, args: string[] = []) {
  const previous = process.env.SUPERMAN_APP_ID;
  process.env.SUPERMAN_APP_ID = "123456";
  try {
    return await run(
      ["init", ...args, "--ci-profile", sharedProfile, "--approver", "octo-approver", "--app-slug", "acme-agent"],
      { cwd, host: nodeHost() },
    );
  } finally {
    if (previous === undefined) delete process.env.SUPERMAN_APP_ID;
    else process.env.SUPERMAN_APP_ID = previous;
  }
}

test("hand-edited generated adapter, wrapper and GEN-001 files are refused with unified diffs", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");

  for (const [file, replacement] of [
    [".superman/hooks/pre-commit", "#!/usr/bin/env deno\n// hand edit\n"],
    ["lefthook.yml", "min_version: 2.2.2\n# hand edit\n"],
    [".archgate/adrs/GEN-001-adr-source.md", "# hand edit\n"],
    [".archgate/adrs/GEN-001-adr-source.rules.ts", "export default { rules: {} };\n"],
  ] as const) {
    const path = join(cwd, file);
    const original = readFileSync(path, "utf8");
    writeFileSync(path, replacement);
    const refused = await init(cwd);
    expect(refused.code, file).toBe(1);
    expect(refused.stderr, file).toContain(`init: ${file} differs; rerun with --force\n`);
    expect(refused.stderr, file).toContain(`--- a/${file}\n+++ b/${file}\n`);
    expect((await init(cwd, ["--force"])).code, file).toBe(0);
    expect(readFileSync(path, "utf8"), file).toBe(original);
  }
});

test("GEN-001 honors custom --why-adrs path and stays byte-stable", async () => {
  const cwd = fixture();
  expect((await init(cwd, ["--repo-kind", "polyglot", "--why-adrs", "docs/architecture/adr"])).code).toBe(0);
  const adr = readFileSync(join(cwd, ".archgate", "adrs", "GEN-001-adr-source.md"), "utf8");
  const rules = readFileSync(join(cwd, ".archgate", "adrs", "GEN-001-adr-source.rules.ts"), "utf8");
  expect(adr).toContain("Source: docs/architecture/adr/0001-record-decisions.md");
  expect(rules).toContain("docs\\/architecture\\/adr\\/");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "polyglot gen-001");
  expect((await init(cwd, ["--repo-kind", "polyglot", "--why-adrs", "docs/architecture/adr"])).code).toBe(0);
  expect(git(cwd, "status", "--porcelain")).toBe("");
});

test("init refuses an existing .npmrc without ignore-scripts, writes no superman.config.json, and reports LEFTHOOK=0 as no suppression", async () => {
  const cwd = fixture();
  writeFileSync(join(cwd, ".npmrc"), "registry=https://registry.npmjs.org/\n");
  const unsafe = await init(cwd);
  expect(unsafe.code).toBe(2);
  expect(unsafe.stderr).toContain("provision: lifecycle scripts must be suppressed by --ignore-scripts or .npmrc");
  expect(existsSync(join(cwd, "superman.config.json"))).toBe(false);

  const previousLefthook = process.env.LEFTHOOK;
  process.env.LEFTHOOK = "0";
  try {
    const withLefthook = await init(cwd);
    expect(withLefthook.code).toBe(2);
    expect(withLefthook.stderr).toContain("provision: LEFTHOOK is not a lifecycle-script suppression");
  } finally {
    if (previousLefthook === undefined) delete process.env.LEFTHOOK;
    else process.env.LEFTHOOK = previousLefthook;
  }
});

test("init treats an existing .npmrc with ignore-scripts=true that differs from the template as a generated-file diff", async () => {
  const cwd = fixture();
  writeFileSync(join(cwd, ".npmrc"), "ignore-scripts=true\n");
  const diffOnly = await init(cwd);
  expect(diffOnly.code).toBe(1);
  expect(diffOnly.stderr).toContain("init: .npmrc differs; rerun with --force");
  expect(diffOnly.stderr).toContain("--- a/.npmrc\n+++ b/.npmrc\n");
});

test("init --force replaces an unsafe .npmrc with the reviewed template", async () => {
  const cwd = fixture();
  writeFileSync(join(cwd, ".npmrc"), "ignore-scripts=false\n");
  expect((await init(cwd, ["--force"])).code).toBe(0);
  expect(readFileSync(join(cwd, ".npmrc"), "utf8")).toContain("ignore-scripts=true");
});

test("init refuses unsafe --why-adrs and --glossary paths before writing anything", async () => {
  const cwd = fixture();
  for (const [label, args] of [
    ["why-adrs with quote", ["--why-adrs", 'docs/"evil"']],
    ["why-adrs with backslash", ["--why-adrs", "docs\\adr"]],
    ["why-adrs with newline", ["--why-adrs", "docs/adr\nevil"]],
    ["why-adrs with leading slash", ["--why-adrs", "/etc/adr"]],
    ["why-adrs with parent escape", ["--why-adrs", "../outside"]],
    ["glossary with parent escape", ["--glossary", "docs/../../GLOSSARY.md"]],
    ["glossary with leading slash", ["--glossary", "/GLOSSARY.md"]],
  ] as [string, string[]][]) {
    const result = await init(cwd, args);
    expect(result.code, label).toBe(1);
    expect(result.stderr, label).toContain("must be a safe repo-relative path");
    expect(existsSync(join(cwd, "superman.config.json")), label).toBe(false);
  }
});

test("init normalizes trailing slash in --why-adrs across config and GEN-001", async () => {
  const cwd = fixture();
  expect((await init(cwd, ["--why-adrs", "docs/architecture/adr/"])).code).toBe(0);
  const config = JSON.parse(readFileSync(join(cwd, "superman.config.json"), "utf8")) as {
    paths: { whyAdrs: string; protected: string[] };
  };
  expect(config.paths.whyAdrs).toBe("docs/architecture/adr");
  expect(config.paths.protected).toContain("docs/architecture/adr/**");
  expect(readFileSync(join(cwd, ".archgate", "adrs", "GEN-001-adr-source.md"), "utf8")).toContain(
    "Source: docs/architecture/adr/0001-record-decisions.md",
  );
});
