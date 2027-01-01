import * as fs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { run } from "../src/cli.ts";
import { init as initCommand } from "../src/commands/init.ts";
import { readSchema, validateSchema } from "../src/schema.ts";
import { lockTemplate } from "../src/templates/lock.ts";
import { DENO_VERSION } from "../src/templates/runtime.ts";
import { nodeHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

const fsMock = vi.hoisted(() => ({
  realLstatSync: undefined as unknown as typeof import("node:fs").lstatSync,
  realWriteFileSync: undefined as unknown as typeof import("node:fs").writeFileSync,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  fsMock.realLstatSync = actual.lstatSync;
  fsMock.realWriteFileSync = actual.writeFileSync;
  return { ...actual, lstatSync: vi.fn(actual.lstatSync), writeFileSync: vi.fn(actual.writeFileSync) };
});

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(): string {
  const directory = initRepo("superman-init-");
  directories.push(directory);
  writeFileSync(join(directory, ".gitignore"), "node_modules\n");
  mkdirSync(join(directory, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(directory, "node_modules", ".bin", "superman"), "#!/usr/bin/env node\nprocess.exit(0);\n", {
    mode: 0o755,
  });
  return directory;
}

function writeExternalCiProfilePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-init-profile-"));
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

async function init(cwd: string, args: string[] = [], direct = false) {
  const previous = process.env.SUPERMAN_APP_ID;
  process.env.SUPERMAN_APP_ID = "123456";
  const inputs = [
    "--ci-profile",
    writeExternalCiProfilePath(),
    "--approver",
    "octo-approver",
    "--app-slug",
    "acme-agent",
  ];
  const initArgs = [...args, ...inputs];
  try {
    if (direct) return await initCommand(cwd, initArgs, { host: nodeHost(), env: process.env });
    return await run(["init", ...initArgs], { cwd, host: nodeHost() });
  } finally {
    if (previous === undefined) delete process.env.SUPERMAN_APP_ID;
    else process.env.SUPERMAN_APP_ID = previous;
  }
}

test("init is byte-stable and doctor accepts the generated config", async () => {
  const cwd = fixture();
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  const bytes = readFileSync(join(cwd, "superman.config.json"), "utf8");
  const lock = readFileSync(join(cwd, "superman.lock.json"), "utf8");
  expect(validateSchema(JSON.parse(lock), readSchema("lock"))).toEqual([]);
  expect(await run(["doctor"], { cwd })).toEqual({
    code: 0,
    stdout: "doctor: ok\n",
    stderr: "",
  });
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(readFileSync(join(cwd, "superman.config.json"), "utf8")).toBe(bytes);
  expect(readFileSync(join(cwd, "superman.lock.json"), "utf8")).toBe(lock);
  expect(git(cwd, "status", "--porcelain")).toBe("");
});

test("a failed non-atomic write fails before writing either config pair file", async () => {
  const cwd = fixture();
  mkdirSync(join(cwd, ".npmrc"));
  const result = await init(cwd, ["--force"]);
  expect(result).toEqual({ code: 2, stdout: "", stderr: "init: cannot write .npmrc\n" });
  expect(existsSync(join(cwd, "superman.config.json"))).toBe(false);
  expect(existsSync(join(cwd, "superman.lock.json"))).toBe(false);
  expect(lstatSync(join(cwd, ".npmrc")).isDirectory()).toBe(true);
});

test("a failed lock write leaves no new config behind", async () => {
  const cwd = fixture();
  mkdirSync(join(cwd, "superman.lock.json"));
  const result = await init(cwd, ["--force"]);
  expect(result).toEqual({ code: 2, stdout: "", stderr: "init: cannot write superman.lock.json\n" });
  expect(existsSync(join(cwd, "superman.config.json"))).toBe(false);
  expect(existsSync(join(cwd, ".npmrc"))).toBe(true);
  expect(lstatSync(join(cwd, "superman.lock.json")).isDirectory()).toBe(true);
});

test("a failed lock write restores a pre-existing config byte-for-byte", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const configPath = join(cwd, "superman.config.json");
  const edited = readFileSync(configPath, "utf8").replace('"whyAdrs": "docs/adr"', '"whyAdrs": "docs/decisions"');
  writeFileSync(configPath, edited);
  rmSync(join(cwd, "superman.lock.json"));
  mkdirSync(join(cwd, "superman.lock.json"));
  const result = await init(cwd, ["--force"]);
  expect(result).toEqual({ code: 2, stdout: "", stderr: "init: cannot write superman.lock.json\n" });
  expect(readFileSync(configPath, "utf8")).toBe(edited);
  expect(lstatSync(join(cwd, "superman.lock.json")).isDirectory()).toBe(true);
});

test("an unreadable existing config fails init before writing either pair file", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const configPath = join(cwd, "superman.config.json");
  const lockPath = join(cwd, "superman.lock.json");
  const configBefore = readFileSync(configPath, "utf8");
  chmodSync(configPath, 0o200);
  rmSync(lockPath);
  mkdirSync(lockPath);
  const result = await init(cwd, ["--force"]);
  chmodSync(configPath, 0o600);
  expect(result).toEqual({ code: 2, stdout: "", stderr: "init: cannot read superman.config.json\n" });
  expect(readFileSync(configPath, "utf8")).toBe(configBefore);
  expect(lstatSync(lockPath).isDirectory()).toBe(true);
});

test("a failed config write leaves no new lock behind", async () => {
  const cwd = fixture();
  mkdirSync(join(cwd, "superman.config.json"));
  const result = await init(cwd, ["--force"]);
  expect(result).toEqual({ code: 2, stdout: "", stderr: "init: cannot write superman.config.json\n" });
  expect(existsSync(join(cwd, "superman.lock.json"))).toBe(false);
  expect(lstatSync(join(cwd, "superman.config.json")).isDirectory()).toBe(true);
});

test("an interrupted pair write recovers on the next init", async () => {
  const cwd = fixture();
  const configPath = join(cwd, "superman.config.json");
  const lockPath = join(cwd, "superman.lock.json");
  const journalPath = join(cwd, ".superman-init-pair.json");
  const writeMock = vi.mocked(fs.writeFileSync);
  const interruption = new Error("simulated process interruption");
  interruption.name = "AbortError";
  writeMock.mockImplementation(((
    pathLike: fs.PathOrFileDescriptor,
    data: string | NodeJS.ArrayBufferView,
    options?: fs.WriteFileOptions,
  ) => {
    if (String(pathLike).endsWith("superman.lock.json")) throw interruption;
    return fsMock.realWriteFileSync(pathLike, data, options);
  }) as typeof fs.writeFileSync);
  try {
    await expect(init(cwd, ["--force"], true)).rejects.toBe(interruption);
    expect(existsSync(configPath)).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(journalPath)).toBe(true);
  } finally {
    writeMock.mockImplementation(fsMock.realWriteFileSync);
  }
  mkdirSync(join(cwd, ".husky"));
  expect(await init(cwd, ["--force"])).toEqual({
    code: 1,
    stdout: "",
    stderr: "init: conflicting hook manager: .husky\n",
  });
  expect(existsSync(configPath)).toBe(false);
  expect(existsSync(lockPath)).toBe(false);
  expect(existsSync(journalPath)).toBe(false);
});

test("a non-ENOENT backup inspection error fails init before writing either pair file", async () => {
  const cwd = fixture();
  const configPath = join(cwd, "superman.config.json");
  const lstatMock = vi.mocked(fs.lstatSync);
  let configInspections = 0;
  lstatMock.mockImplementation(((pathLike: fs.PathLike, options?: fs.StatOptions) => {
    if (String(pathLike).endsWith("superman.config.json")) {
      configInspections += 1;
      if (configInspections === 2) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
    }
    return fsMock.realLstatSync(pathLike, options);
  }) as typeof fs.lstatSync);
  try {
    const result = await init(cwd, ["--force"]);
    expect(result).toEqual({ code: 2, stdout: "", stderr: "init: cannot read superman.config.json\n" });
    expect(existsSync(configPath)).toBe(false);
    expect(existsSync(join(cwd, "superman.lock.json"))).toBe(false);
  } finally {
    lstatMock.mockImplementation(fsMock.realLstatSync);
  }
});

test("a failed restore reports the unrestored config pair file", async () => {
  const cwd = fixture();
  const configPath = join(cwd, "superman.config.json");
  writeFileSync(configPath, "{}\n");
  chmodSync(configPath, 0o400);
  const result = await init(cwd, ["--force"]);
  chmodSync(configPath, 0o600);
  expect(result).toEqual({
    code: 2,
    stdout: "",
    stderr: "init: cannot write superman.config.json\ninit: cannot restore superman.config.json\n",
  });
  expect(readFileSync(configPath, "utf8")).toBe("{}\n");
});

test("a hand-edited generated file is refused unless --force restores it", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  const path = join(cwd, "superman.config.json");
  const bytes = readFileSync(path, "utf8");
  const edited = JSON.parse(bytes) as { paths: { whyAdrs: string } };
  edited.paths.whyAdrs = "docs/decisions";
  writeFileSync(path, `${JSON.stringify(edited, null, 2)}\n`);
  const refused = await init(cwd);
  expect(refused.code).toBe(1);
  expect(refused.stdout).toBe("");
  expect(refused.stderr).toContain("init: superman.config.json differs; rerun with --force\n");
  expect(refused.stderr).toContain("--- a/superman.config.json\n+++ b/superman.config.json\n");
  expect(refused.stderr).toContain('-    "whyAdrs": "docs/decisions",');
  expect(refused.stderr).toContain('+    "whyAdrs": "docs/adr",');
  expect(await init(cwd, ["--force"])).toEqual({
    code: 0,
    stdout: "init: ok\n",
    stderr: "",
  });
  expect(readFileSync(path, "utf8")).toBe(bytes);
  expect(git(cwd, "status", "--porcelain")).toBe("");
});
