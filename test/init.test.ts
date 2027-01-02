import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { run } from "../src/cli.ts";
import { init as initCommand } from "../src/commands/init.ts";
import { loadConfigOrFail } from "../src/config.ts";
import type { StopHost } from "../src/exec.ts";
import { loadLock } from "../src/lock.ts";
import { readSchema, validateSchema } from "../src/schema.ts";
import { lockTemplate } from "../src/templates/lock.ts";
import { DENO_VERSION } from "../src/templates/runtime.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";
import { hostStoppedDuring } from "./support/stopRun.ts";

const fsMock = vi.hoisted(() => ({
  realLstatSync: undefined as unknown as typeof import("node:fs").lstatSync,
  realWriteFileSync: undefined as unknown as typeof import("node:fs").writeFileSync,
  realRenameSync: undefined as unknown as typeof import("node:fs").renameSync,
  realRmSync: undefined as unknown as typeof import("node:fs").rmSync,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  fsMock.realLstatSync = actual.lstatSync;
  fsMock.realWriteFileSync = actual.writeFileSync;
  fsMock.realRenameSync = actual.renameSync;
  fsMock.realRmSync = actual.rmSync;
  return {
    ...actual,
    lstatSync: vi.fn(actual.lstatSync),
    writeFileSync: vi.fn(actual.writeFileSync),
    renameSync: vi.fn(actual.renameSync),
    rmSync: vi.fn(actual.rmSync),
  };
});

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const INTERRUPTION = new Error("simulated process interruption");
INTERRUPTION.name = "AbortError";
const IO_ERROR = Object.assign(new Error("simulated I/O failure"), { code: "EIO" });

type FsFault = (path: string) => Error | undefined;

function throwsAt(error: Error, ...names: string[]): FsFault {
  return (path) => (names.includes(basename(path)) ? error : undefined);
}

function throwsAtExisting(error: Error, ...names: string[]): FsFault {
  return (path) => (names.includes(basename(path)) && existsSync(path) ? error : undefined);
}

function faultInWriteFileSync(fault: FsFault): void {
  vi.mocked(fs.writeFileSync).mockImplementation(((
    pathLike: fs.PathOrFileDescriptor,
    data: string | NodeJS.ArrayBufferView,
    options?: fs.WriteFileOptions,
  ) => {
    const error = fault(String(pathLike));
    if (error) throw error;
    return fsMock.realWriteFileSync(pathLike, data, options);
  }) as typeof fs.writeFileSync);
}

function faultInRenameSync(fault: FsFault): void {
  vi.mocked(fs.renameSync).mockImplementation(((oldPath: fs.PathLike, newPath: fs.PathLike) => {
    const error = fault(String(newPath));
    if (error) throw error;
    return fsMock.realRenameSync(oldPath, newPath);
  }) as typeof fs.renameSync);
}

function faultInRmSync(fault: FsFault): void {
  vi.mocked(fs.rmSync).mockImplementation(((pathLike: fs.PathLike, options?: fs.RmOptions) => {
    const error = fault(String(pathLike));
    if (error) throw error;
    return fsMock.realRmSync(pathLike, options);
  }) as typeof fs.rmSync);
}

function restoreFsMocks(): void {
  vi.mocked(fs.lstatSync).mockImplementation(fsMock.realLstatSync);
  vi.mocked(fs.writeFileSync).mockImplementation(fsMock.realWriteFileSync);
  vi.mocked(fs.renameSync).mockImplementation(fsMock.realRenameSync);
  vi.mocked(fs.rmSync).mockImplementation(fsMock.realRmSync);
}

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

function pairPaths(cwd: string) {
  const config = join(cwd, "superman.config.json");
  const lock = join(cwd, "superman.lock.json");
  return {
    config,
    lock,
    configTemp: `${config}.tmp`,
    lockTemp: `${lock}.tmp`,
    backup: `${config}.bak`,
  };
}

function expectPairTempsCleared(cwd: string): void {
  const { configTemp, lockTemp, backup } = pairPaths(cwd);
  for (const temp of [configTemp, lockTemp, backup]) {
    expect(lstatSync(temp, { throwIfNoEntry: false }), temp).toBeUndefined();
  }
}

const EARLY_EXIT = { code: 1 as const, stdout: "", stderr: "init: conflicting hook manager: .husky\n" };

function stopAfterRecovery(cwd: string): void {
  mkdirSync(join(cwd, ".husky"));
}

function pendingMessage(temp: string): string {
  return `${temp} is pending from an interrupted init, so the config/lock pair is refused until a full, valid superman init completes it; do not commit the untracked temp`;
}

function pendingFailure(temp: string, file: "superman.config.json" | "superman.lock.json") {
  return { code: 2, stdout: "", stderr: `${file}: ${pendingMessage(temp)}\n` };
}

async function interruptBetweenPairRenames(cwd: string): Promise<void> {
  faultInRenameSync(throwsAt(INTERRUPTION, "superman.lock.json"));
  try {
    const error = await init(cwd, [], true).catch((caught: unknown) => caught);
    expect(error).toBe(INTERRUPTION);
  } finally {
    restoreFsMocks();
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

test("a read-only existing config fails init before writing either pair file", async () => {
  const cwd = fixture();
  const { config, lock, configTemp, lockTemp } = pairPaths(cwd);
  writeFileSync(config, "{}\n");
  chmodSync(config, 0o400);
  const result = await init(cwd, ["--force"]);
  chmodSync(config, 0o600);
  expect(result).toEqual({ code: 2, stdout: "", stderr: "init: cannot write superman.config.json\n" });
  expect(readFileSync(config, "utf8")).toBe("{}\n");
  expect(existsSync(lock)).toBe(false);
  expect(existsSync(configTemp)).toBe(false);
  expect(existsSync(lockTemp)).toBe(false);
});

test("a failed config rename writes neither pair file and clears the pending temps", async () => {
  const cwd = fixture();
  const { config, lock, configTemp, lockTemp } = pairPaths(cwd);
  faultInRenameSync(throwsAt(IO_ERROR, "superman.config.json"));
  try {
    expect(await init(cwd)).toEqual({ code: 2, stdout: "", stderr: "init: cannot write superman.config.json\n" });
  } finally {
    restoreFsMocks();
  }
  expect(existsSync(config)).toBe(false);
  expect(existsSync(lock)).toBe(false);
  expect(existsSync(configTemp)).toBe(false);
  expect(existsSync(lockTemp)).toBe(false);
});

test("a failed lock temp write writes neither pair file and clears the pending temps", async () => {
  const cwd = fixture();
  const { config, lock, configTemp, lockTemp } = pairPaths(cwd);
  faultInWriteFileSync(throwsAt(IO_ERROR, "superman.lock.json.tmp"));
  try {
    expect(await init(cwd)).toEqual({ code: 2, stdout: "", stderr: "init: cannot write superman.lock.json\n" });
  } finally {
    restoreFsMocks();
  }
  expect(existsSync(config)).toBe(false);
  expect(existsSync(lock)).toBe(false);
  expect(existsSync(configTemp)).toBe(false);
  expect(existsSync(lockTemp)).toBe(false);
});

test("a failed lock rename on a first init leaves no pair file behind and clears every pair temp", async () => {
  const cwd = fixture();
  const { config, lock } = pairPaths(cwd);
  faultInRenameSync(throwsAt(IO_ERROR, "superman.lock.json"));
  try {
    expect(await init(cwd)).toEqual({ code: 2, stdout: "", stderr: "init: cannot write superman.lock.json\n" });
  } finally {
    restoreFsMocks();
  }
  expect(existsSync(config)).toBe(false);
  expect(existsSync(lock)).toBe(false);
  expectPairTempsCleared(cwd);
});

test("a failed lock rename restores a pre-existing config byte-for-byte with its mode and clears the pending temp", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const { config, lock } = pairPaths(cwd);
  const edited = readFileSync(config, "utf8").replace('"whyAdrs": "docs/adr"', '"whyAdrs": "docs/decisions"');
  writeFileSync(config, edited);
  chmodSync(config, 0o600);
  rmSync(lock);
  faultInRenameSync(throwsAt(IO_ERROR, "superman.lock.json"));
  try {
    expect(await init(cwd, ["--force"])).toEqual({
      code: 2,
      stdout: "",
      stderr: "init: cannot write superman.lock.json\n",
    });
  } finally {
    restoreFsMocks();
  }
  expect(readFileSync(config, "utf8")).toBe(edited);
  expect(lstatSync(config).mode & 0o777).toBe(0o600);
  expect(existsSync(lock)).toBe(false);
  expectPairTempsCleared(cwd);
  expect((await loadConfigOrFail(cwd)).ok).toBe(true);
});

test("a failed lock rename whose config restore fails keeps the pair pending so readers keep refusing, and the next init rolls it forward", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const { config, lock, lockTemp, backup } = pairPaths(cwd);
  const generatedConfig = readFileSync(config, "utf8");
  const generatedLock = readFileSync(lock, "utf8");
  writeFileSync(config, generatedConfig.replace('"whyAdrs": "docs/adr"', '"whyAdrs": "docs/decisions"'));
  rmSync(lock);
  vi.mocked(fs.renameSync).mockImplementation(((oldPath: fs.PathLike, newPath: fs.PathLike) => {
    if (
      basename(String(newPath)) === "superman.lock.json" ||
      basename(String(oldPath)) === "superman.config.json.bak"
    ) {
      throw IO_ERROR;
    }
    return fsMock.realRenameSync(oldPath, newPath);
  }) as typeof fs.renameSync);
  try {
    expect(await init(cwd, ["--force"])).toEqual({
      code: 2,
      stdout: "",
      stderr: "init: cannot write superman.lock.json\ninit: cannot restore superman.config.json\n",
    });
  } finally {
    restoreFsMocks();
  }
  expect(readFileSync(config, "utf8")).toBe(generatedConfig);
  expect(existsSync(lock)).toBe(false);
  expect(lstatSync(lockTemp).isFile()).toBe(true);
  expect(lstatSync(backup).isFile()).toBe(true);
  expect(loadConfigOrFail(cwd)).toEqual({
    ok: false,
    failure: pendingFailure("superman.lock.json.tmp", "superman.config.json"),
  });
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(readFileSync(config, "utf8")).toBe(generatedConfig);
  expect(readFileSync(lock, "utf8")).toBe(generatedLock);
  expectPairTempsCleared(cwd);
  expect(loadLock(cwd).errors).toEqual([]);
});

test("a failed lock rename whose staged pair cannot be cleared reports it and leaves readers refusing until the next init discards it before an early exit", async () => {
  const cwd = fixture();
  const { config, lock, configTemp, lockTemp, backup } = pairPaths(cwd);
  faultInRenameSync(throwsAt(IO_ERROR, "superman.lock.json"));
  faultInRmSync(throwsAtExisting(IO_ERROR, "superman.lock.json.tmp"));
  try {
    expect(await init(cwd)).toEqual({
      code: 2,
      stdout: "",
      stderr: "init: cannot write superman.lock.json\ninit: cannot clear the pending config/lock pair\n",
    });
  } finally {
    restoreFsMocks();
  }
  expect(existsSync(config)).toBe(false);
  expect(existsSync(lock)).toBe(false);
  expect(lstatSync(configTemp).isFile()).toBe(true);
  expect(lstatSync(lockTemp).isFile()).toBe(true);
  expect(existsSync(backup)).toBe(false);
  expect(loadConfigOrFail(cwd)).toEqual({
    ok: false,
    failure: pendingFailure("superman.config.json.tmp", "superman.config.json"),
  });
  stopAfterRecovery(cwd);
  expect(await init(cwd)).toEqual(EARLY_EXIT);
  expect(existsSync(config)).toBe(false);
  expect(existsSync(lock)).toBe(false);
  expectPairTempsCleared(cwd);
  expect(loadConfigOrFail(cwd)).toEqual({
    ok: false,
    failure: { code: 2, stdout: "", stderr: "superman.config.json: not found\n" },
  });
  expect(loadLock(cwd)).toEqual({ errors: [{ pointer: "", message: "not found" }] });
});

test("an interrupted lock rename leaves a pending pair that readers refuse until the next init completes it", async () => {
  const cwd = fixture();
  const { config, lock, lockTemp, backup } = pairPaths(cwd);
  await interruptBetweenPairRenames(cwd);
  expect(existsSync(config)).toBe(true);
  expect(existsSync(lock)).toBe(false);
  expect(lstatSync(lockTemp).isFile()).toBe(true);
  expect(lstatSync(backup).isFile()).toBe(true);
  const pending = pendingFailure("superman.lock.json.tmp", "superman.config.json");
  expect(loadConfigOrFail(cwd)).toEqual({ ok: false, failure: pending });
  expect(loadLock(cwd)).toEqual({
    errors: [{ pointer: "", message: pendingMessage("superman.lock.json.tmp") }],
  });
  expect(await run(["doctor"], { cwd })).toEqual(pending);
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expectPairTempsCleared(cwd);
  expect(await run(["doctor"], { cwd })).toEqual({ code: 0, stdout: "doctor: ok\n", stderr: "" });
});

test("an interrupted pair with its backup is rolled forward to a consistent pair before an init that then exits early", async () => {
  const cwd = fixture();
  const reference = fixture();
  expect((await init(reference)).code).toBe(0);
  const { config, lock } = pairPaths(cwd);
  await interruptBetweenPairRenames(cwd);
  stopAfterRecovery(cwd);
  expect(await init(cwd)).toEqual(EARLY_EXIT);
  expect(readFileSync(config, "utf8")).toBe(readFileSync(join(reference, "superman.config.json"), "utf8"));
  expect(readFileSync(lock, "utf8")).toBe(readFileSync(join(reference, "superman.lock.json"), "utf8"));
  expectPairTempsCleared(cwd);
  expect((await loadConfigOrFail(cwd)).ok).toBe(true);
  expect(loadLock(cwd).errors).toEqual([]);
});

test("a lone lock temp beside the previous pair is discarded, never promoted, and the pair stays consistent when init then exits early", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const { config, lock, lockTemp } = pairPaths(cwd);
  const previousConfig = readFileSync(config, "utf8").replace('"whyAdrs": "docs/adr"', '"whyAdrs": "docs/decisions"');
  const previousLock = readFileSync(lock, "utf8");
  writeFileSync(config, previousConfig);
  writeFileSync(lockTemp, "{}");
  expect(loadConfigOrFail(cwd)).toEqual({
    ok: false,
    failure: pendingFailure("superman.lock.json.tmp", "superman.config.json"),
  });
  stopAfterRecovery(cwd);
  expect(await init(cwd)).toEqual(EARLY_EXIT);
  expect(readFileSync(config, "utf8")).toBe(previousConfig);
  expect(readFileSync(lock, "utf8")).toBe(previousLock);
  expectPairTempsCleared(cwd);
  expect((await loadConfigOrFail(cwd)).ok).toBe(true);
  expect(loadLock(cwd).errors).toEqual([]);
});

test("a staged pair with its backup is discarded as uncommitted before an init that then exits early", async () => {
  const cwd = fixture();
  const { config, lock, configTemp, lockTemp, backup } = pairPaths(cwd);
  writeFileSync(configTemp, "{}");
  writeFileSync(lockTemp, "{}");
  writeFileSync(backup, "");
  stopAfterRecovery(cwd);
  expect(await init(cwd)).toEqual(EARLY_EXIT);
  expect(existsSync(config)).toBe(false);
  expect(existsSync(lock)).toBe(false);
  expectPairTempsCleared(cwd);
  expect(loadConfigOrFail(cwd)).toEqual({
    ok: false,
    failure: { code: 2, stdout: "", stderr: "superman.config.json: not found\n" },
  });
  expect(loadLock(cwd)).toEqual({ errors: [{ pointer: "", message: "not found" }] });
});

test("a lone backup left after both renames is cleared and the committed pair stays readable when init then exits early", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const { config, lock, backup } = pairPaths(cwd);
  const committedConfig = readFileSync(config, "utf8");
  const committedLock = readFileSync(lock, "utf8");
  writeFileSync(backup, "");
  expect(loadConfigOrFail(cwd)).toEqual({
    ok: false,
    failure: pendingFailure("superman.config.json.bak", "superman.config.json"),
  });
  stopAfterRecovery(cwd);
  expect(await init(cwd)).toEqual(EARLY_EXIT);
  expect(readFileSync(config, "utf8")).toBe(committedConfig);
  expect(readFileSync(lock, "utf8")).toBe(committedLock);
  expectPairTempsCleared(cwd);
  expect((await loadConfigOrFail(cwd)).ok).toBe(true);
  expect(loadLock(cwd).errors).toEqual([]);
});

test("an interrupted lock temp write leaves the pair unwritten, refused by readers, and cleared by the next init", async () => {
  const cwd = fixture();
  const { config, lock, configTemp, lockTemp } = pairPaths(cwd);
  faultInWriteFileSync(throwsAt(INTERRUPTION, "superman.lock.json.tmp"));
  try {
    const error = await init(cwd, [], true).catch((caught: unknown) => caught);
    expect(error).toBe(INTERRUPTION);
  } finally {
    restoreFsMocks();
  }
  expect(existsSync(config)).toBe(false);
  expect(existsSync(lock)).toBe(false);
  expect(existsSync(configTemp)).toBe(true);
  expect(existsSync(lockTemp)).toBe(false);
  expect(loadConfigOrFail(cwd)).toEqual({
    ok: false,
    failure: pendingFailure("superman.config.json.tmp", "superman.config.json"),
  });
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(existsSync(configTemp)).toBe(false);
  expect(existsSync(lock)).toBe(true);
});

test("init and the loaders refuse a symlinked pair temp without following it", async () => {
  for (const temp of ["superman.config.json.tmp", "superman.lock.json.tmp", "superman.config.json.bak"] as const) {
    const cwd = fixture();
    const link = join(cwd, temp);
    const { configTemp, lockTemp, backup } = pairPaths(cwd);
    const target = join(cwd, "elsewhere.json");
    symlinkSync(target, link);
    expect(await init(cwd), temp).toEqual({
      code: 1,
      stdout: "",
      stderr: `init: ${temp} is a symlink; refusing to follow it\n`,
    });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(false);
    for (const other of [configTemp, lockTemp, backup].filter((path) => path !== link)) {
      expect(lstatSync(other, { throwIfNoEntry: false }), other).toBeUndefined();
    }
    const pending = pendingMessage(temp);
    expect(loadConfigOrFail(cwd), temp).toEqual({
      ok: false,
      failure: { code: 2, stdout: "", stderr: `superman.config.json: ${pending}\n` },
    });
    expect(loadLock(cwd), temp).toEqual({ errors: [{ pointer: "", message: pending }] });
  }
});

test("init fails closed when a stale pending lock temp cannot be cleared", async () => {
  const cwd = fixture();
  const { config, lock, lockTemp } = pairPaths(cwd);
  mkdirSync(lockTemp);
  expect(await init(cwd)).toEqual({ code: 2, stdout: "", stderr: "init: cannot clear the pending config/lock pair\n" });
  expect(lstatSync(lockTemp).isDirectory()).toBe(true);
  expect(existsSync(config)).toBe(false);
  expect(existsSync(lock)).toBe(false);
});

test("init fails closed when a pending pair temp cannot be cleared", async () => {
  const cwd = fixture();
  const { configTemp } = pairPaths(cwd);
  mkdirSync(configTemp);
  expect(await init(cwd)).toEqual({ code: 2, stdout: "", stderr: "init: cannot clear the pending config/lock pair\n" });
  expect(lstatSync(configTemp).isDirectory()).toBe(true);
});

test("init refuses to complete a pending lock onto a symlinked lock path", async () => {
  const cwd = fixture();
  const { lock, lockTemp } = pairPaths(cwd);
  await interruptBetweenPairRenames(cwd);
  const target = join(cwd, "elsewhere.json");
  symlinkSync(target, lock);
  expect(await init(cwd)).toEqual({
    code: 1,
    stdout: "",
    stderr: "init: superman.lock.json is a symlink; refusing to follow it\n",
  });
  expect(lstatSync(lock).isSymbolicLink()).toBe(true);
  expect(existsSync(target)).toBe(false);
  expect(existsSync(lockTemp)).toBe(true);
});

test("init fails closed when a pending lock cannot be renamed onto a directory", async () => {
  const cwd = fixture();
  const { lock, lockTemp } = pairPaths(cwd);
  await interruptBetweenPairRenames(cwd);
  mkdirSync(lock);
  expect(await init(cwd)).toEqual({
    code: 2,
    stdout: "",
    stderr: "init: cannot complete the pending superman.lock.json\n",
  });
  expect(lstatSync(lock).isDirectory()).toBe(true);
  expect(existsSync(lockTemp)).toBe(true);
});

test("init fails closed when a pending lock temp beside a backup is a directory instead of renaming it into place", async () => {
  const cwd = fixture();
  const { config, lock, lockTemp, backup } = pairPaths(cwd);
  mkdirSync(lockTemp);
  writeFileSync(backup, "");
  expect(await init(cwd)).toEqual({
    code: 2,
    stdout: "",
    stderr: "init: cannot complete the pending superman.lock.json\n",
  });
  expect(lstatSync(lockTemp).isDirectory()).toBe(true);
  expect(lstatSync(backup).isFile()).toBe(true);
  expect(existsSync(config)).toBe(false);
  expect(existsSync(lock)).toBe(false);
  expect(loadConfigOrFail(cwd)).toEqual({
    ok: false,
    failure: pendingFailure("superman.lock.json.tmp", "superman.config.json"),
  });
});

test("a committed pair whose backup cannot be removed fails init closed and stays refused until the next init clears it", async () => {
  const cwd = fixture();
  const { config, lock, backup } = pairPaths(cwd);
  faultInRmSync(throwsAtExisting(IO_ERROR, "superman.config.json.bak"));
  try {
    expect(await init(cwd)).toEqual({
      code: 2,
      stdout: "",
      stderr: "init: cannot clear the pending config/lock pair\n",
    });
  } finally {
    restoreFsMocks();
  }
  expect(existsSync(config)).toBe(true);
  expect(validateSchema(JSON.parse(readFileSync(lock, "utf8")), readSchema("lock"))).toEqual([]);
  expect(lstatSync(backup).isFile()).toBe(true);
  expect(loadConfigOrFail(cwd)).toEqual({
    ok: false,
    failure: pendingFailure("superman.config.json.bak", "superman.config.json"),
  });
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expectPairTempsCleared(cwd);
  expect((await loadConfigOrFail(cwd)).ok).toBe(true);
});

test("a failed config rename whose temps cannot be cleared reports it and leaves readers refusing until the next init discards them", async () => {
  const cwd = fixture();
  const { config, lock, configTemp, lockTemp, backup } = pairPaths(cwd);
  faultInRenameSync(throwsAt(IO_ERROR, "superman.config.json"));
  faultInRmSync(throwsAtExisting(IO_ERROR, "superman.lock.json.tmp"));
  try {
    expect(await init(cwd)).toEqual({
      code: 2,
      stdout: "",
      stderr: "init: cannot write superman.config.json\ninit: cannot clear the pending config/lock pair\n",
    });
  } finally {
    restoreFsMocks();
  }
  expect(existsSync(config)).toBe(false);
  expect(existsSync(lock)).toBe(false);
  expect(lstatSync(configTemp).isFile()).toBe(true);
  expect(lstatSync(lockTemp).isFile()).toBe(true);
  expect(existsSync(backup)).toBe(false);
  expect(loadConfigOrFail(cwd)).toEqual({
    ok: false,
    failure: pendingFailure("superman.config.json.tmp", "superman.config.json"),
  });
  expect(await init(cwd)).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expectPairTempsCleared(cwd);
  expect((await loadConfigOrFail(cwd)).ok).toBe(true);
});

test("a failed backup write clears the staged pair and writes neither pair file", async () => {
  const cwd = fixture();
  const { config, lock } = pairPaths(cwd);
  faultInWriteFileSync(throwsAt(IO_ERROR, "superman.config.json.bak"));
  try {
    expect(await init(cwd)).toEqual({ code: 2, stdout: "", stderr: "init: cannot write superman.config.json\n" });
  } finally {
    restoreFsMocks();
  }
  expect(existsSync(config)).toBe(false);
  expect(existsSync(lock)).toBe(false);
  expectPairTempsCleared(cwd);
  expect(loadConfigOrFail(cwd)).toEqual({
    ok: false,
    failure: { code: 2, stdout: "", stderr: "superman.config.json: not found\n" },
  });
});

test("a rewritten config keeps its existing file mode and leaves no temp behind", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const { config, configTemp, lockTemp } = pairPaths(cwd);
  writeFileSync(config, readFileSync(config, "utf8").replace('"whyAdrs": "docs/adr"', '"whyAdrs": "docs/decisions"'));
  chmodSync(config, 0o600);
  expect(await init(cwd, ["--force"])).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  expect(readFileSync(config, "utf8")).toContain('"whyAdrs": "docs/adr"');
  expect(lstatSync(config).mode & 0o777).toBe(0o600);
  expect(existsSync(configTemp)).toBe(false);
  expect(existsSync(lockTemp)).toBe(false);
});

test("loaders refuse a pair with a pending temp and accept the same pair once the temp is gone", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const { lockTemp } = pairPaths(cwd);
  writeFileSync(lockTemp, "{}");
  expect(loadConfigOrFail(cwd)).toEqual({
    ok: false,
    failure: pendingFailure("superman.lock.json.tmp", "superman.config.json"),
  });
  expect(loadLock(cwd)).toEqual({
    errors: [{ pointer: "", message: pendingMessage("superman.lock.json.tmp") }],
  });
  rmSync(lockTemp);
  expect(loadConfigOrFail(cwd).ok).toBe(true);
  expect(loadLock(cwd).errors).toEqual([]);
});

test("a non-ENOENT backup inspection error fails init before writing either pair file", async () => {
  const cwd = fixture();
  const { config, lock, configTemp, lockTemp } = pairPaths(cwd);
  let configInspections = 0;
  vi.mocked(fs.lstatSync).mockImplementation(((pathLike: fs.PathLike, options?: fs.StatOptions) => {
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
    expect(existsSync(config)).toBe(false);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(configTemp)).toBe(false);
    expect(existsSync(lockTemp)).toBe(false);
  } finally {
    restoreFsMocks();
  }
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

test("pending pair detection treats a non-ENOENT lstat failure as pending", () => {
  const cwd = fixture();
  const lstatMock = vi.mocked(fs.lstatSync);
  lstatMock.mockImplementation(((pathLike: fs.PathLike, options?: fs.StatOptions) => {
    if (basename(String(pathLike)) === "superman.lock.json.tmp") {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    }
    return fsMock.realLstatSync(pathLike, options);
  }) as typeof fs.lstatSync);
  try {
    expect(loadConfigOrFail(cwd)).toEqual({
      ok: false,
      failure: pendingFailure("superman.lock.json.tmp", "superman.config.json"),
    });
    expect(loadLock(cwd)).toEqual({
      errors: [{ pointer: "", message: pendingMessage("superman.lock.json.tmp") }],
    });
  } finally {
    restoreFsMocks();
  }
});

test("a lock temp that vanishes during recovery fails closed instead of throwing", async () => {
  const cwd = fixture();
  await interruptBetweenPairRenames(cwd);
  const { lockTemp } = pairPaths(cwd);
  const lstatMock = vi.mocked(fs.lstatSync);
  let lockTempChecks = 0;
  lstatMock.mockImplementation(((pathLike: fs.PathLike, options?: fs.StatOptions) => {
    if (basename(String(pathLike)) === basename(lockTemp)) {
      lockTempChecks += 1;
      if (lockTempChecks >= 3) {
        if ((options as fs.StatOptions | undefined)?.throwIfNoEntry === false) return undefined;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
    }
    return fsMock.realLstatSync(pathLike, options);
  }) as typeof fs.lstatSync);
  try {
    expect(await init(cwd)).toEqual({
      code: 2,
      stdout: "",
      stderr: "init: cannot complete the pending superman.lock.json\n",
    });
  } finally {
    restoreFsMocks();
  }
});

test("an AbortError while writing a non-pair file is rethrown", async () => {
  const cwd = fixture();
  faultInWriteFileSync(throwsAt(INTERRUPTION, ".npmrc"));
  try {
    const error = await init(cwd, [], true).catch((caught: unknown) => caught);
    expect(error).toBe(INTERRUPTION);
  } finally {
    restoreFsMocks();
  }
  expect(existsSync(join(cwd, ".npmrc"))).toBe(false);
  expect(existsSync(join(cwd, "superman.config.json"))).toBe(false);
});

test("a non-Error write failure is reported as a write error", async () => {
  const cwd = fixture();
  const writeMock = vi.mocked(fs.writeFileSync);
  writeMock.mockImplementation(((
    pathLike: fs.PathOrFileDescriptor,
    data: string | NodeJS.ArrayBufferView,
    options?: fs.WriteFileOptions,
  ) => {
    if (String(pathLike).endsWith(".npmrc")) throw "not an error object";
    return fsMock.realWriteFileSync(pathLike, data, options);
  }) as typeof fs.writeFileSync);
  try {
    expect(await init(cwd)).toEqual({ code: 2, stdout: "", stderr: "init: cannot write .npmrc\n" });
  } finally {
    restoreFsMocks();
  }
});

test("a plain object named AbortError is reported as a write error", async () => {
  const cwd = fixture();
  const writeMock = vi.mocked(fs.writeFileSync);
  writeMock.mockImplementation(((
    pathLike: fs.PathOrFileDescriptor,
    data: string | NodeJS.ArrayBufferView,
    options?: fs.WriteFileOptions,
  ) => {
    if (String(pathLike).endsWith(".npmrc")) throw { name: "AbortError" };
    return fsMock.realWriteFileSync(pathLike, data, options);
  }) as typeof fs.writeFileSync);
  try {
    expect(await init(cwd)).toEqual({ code: 2, stdout: "", stderr: "init: cannot write .npmrc\n" });
  } finally {
    restoreFsMocks();
  }
});

test("a rewrite that stages only the config does not write a pair backup", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const { config, lock } = pairPaths(cwd);
  const originalConfig = readFileSync(config, "utf8");
  const originalLock = readFileSync(lock, "utf8");
  writeFileSync(config, originalConfig.replace('"whyAdrs": "docs/adr"', '"whyAdrs": "docs/decisions"'));
  faultInWriteFileSync(throwsAt(IO_ERROR, "superman.config.json.bak"));
  try {
    expect(await init(cwd, ["--force"])).toEqual({ code: 0, stdout: "init: ok\n", stderr: "" });
  } finally {
    restoreFsMocks();
  }
  expect(readFileSync(config, "utf8")).toBe(originalConfig);
  expect(readFileSync(lock, "utf8")).toBe(originalLock);
  expectPairTempsCleared(cwd);
});

test("a failed lock rename with only the lock staged reports the write and clears temps", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const { config, lock } = pairPaths(cwd);
  const originalConfig = readFileSync(config, "utf8");
  rmSync(lock);
  faultInRenameSync(throwsAt(IO_ERROR, "superman.lock.json"));
  try {
    expect(await init(cwd)).toEqual({
      code: 2,
      stdout: "",
      stderr: "init: cannot write superman.lock.json\n",
    });
  } finally {
    restoreFsMocks();
  }
  expect(readFileSync(config, "utf8")).toBe(originalConfig);
  expect(existsSync(lock)).toBe(false);
  expectPairTempsCleared(cwd);
});

test("a failed lock rename after a config rewrite reports both write and clear failures", async () => {
  const cwd = fixture();
  expect((await init(cwd)).code).toBe(0);
  const { config, lock, lockTemp, backup } = pairPaths(cwd);
  const edited = readFileSync(config, "utf8").replace('"whyAdrs": "docs/adr"', '"whyAdrs": "docs/decisions"');
  writeFileSync(config, edited);
  rmSync(lock);
  faultInRenameSync(throwsAt(IO_ERROR, "superman.lock.json"));
  faultInRmSync(throwsAtExisting(IO_ERROR, "superman.lock.json.tmp"));
  try {
    expect(await init(cwd, ["--force"])).toEqual({
      code: 2,
      stdout: "",
      stderr: "init: cannot write superman.lock.json\ninit: cannot clear the pending config/lock pair\n",
    });
  } finally {
    restoreFsMocks();
  }
  expect(readFileSync(config, "utf8")).toBe(edited);
  expect(lstatSync(lockTemp).isFile()).toBe(true);
  expect(existsSync(backup)).toBe(false);
  expect(loadConfigOrFail(cwd)).toEqual({
    ok: false,
    failure: pendingFailure("superman.lock.json.tmp", "superman.config.json"),
  });
});

async function runFreshStoppedInit(cwd: string, args: readonly string[], host: StopHost) {
  vi.resetModules();
  const freshExec = await import("../src/exec.ts");
  freshExec.listenForStop(host, () => {});
  const { init: freshInit } = await import("../src/commands/init.ts");
  return freshInit(cwd, args, {
    host,
    env: { PATH: process.env.PATH, SUPERMAN_APP_ID: "123456" },
  });
}

test("init skips recovery and leaves pending markers untouched when stopped before recovery", async () => {
  const baseArgs = [
    "--ci-profile",
    writeExternalCiProfilePath(),
    "--approver",
    "octo-approver",
    "--app-slug",
    "acme-agent",
  ];
  const lockBytes = lockTemplate();

  const duringRootDir = fixture();
  writeFileSync(join(duringRootDir, "superman.config.json"), "{}\n");
  writeFileSync(join(duringRootDir, "superman.lock.json.tmp"), lockBytes);
  writeFileSync(join(duringRootDir, "superman.config.json.bak"), "");
  const duringListeners = new Map<string, () => void>();
  const { host: duringBaseHost } = responderHost([
    [
      ({ program, args }) => program === "git" && args[0] === "rev-parse",
      () => {
        duringListeners.get("SIGINT")?.();
        return { stdout: `${duringRootDir}\n` };
      },
    ],
  ]);
  const duringStopHost: StopHost = {
    ...duringBaseHost,
    addSignalListener(signal, listener) {
      duringListeners.set(signal, listener);
    },
  };
  expect(await runFreshStoppedInit(duringRootDir, baseArgs, duringStopHost)).toEqual({
    code: 1,
    stdout: "",
    stderr: "init: stopped by SIGINT; nothing was written\n",
  });
  expect(existsSync(join(duringRootDir, "superman.lock.json"))).toBe(false);
  expect(lstatSync(join(duringRootDir, "superman.lock.json.tmp")).isFile()).toBe(true);
  expect(lstatSync(join(duringRootDir, "superman.config.json.bak")).isFile()).toBe(true);

  const afterRootDir = fixture();
  writeFileSync(join(afterRootDir, "superman.config.json"), "{}\n");
  writeFileSync(join(afterRootDir, "superman.lock.json.tmp"), lockBytes);
  writeFileSync(join(afterRootDir, "superman.config.json.bak"), "");
  const afterListeners = new Map<string, () => void>();
  const { host: afterBaseHost } = responderHost([
    [({ program, args }) => program === "git" && args[0] === "rev-parse", { stdout: `${afterRootDir}\n` }],
  ]);
  const OrigCommand = afterBaseHost.Command;
  const afterStopHost: StopHost = {
    ...afterBaseHost,
    Command: class extends OrigCommand {
      override spawn() {
        const child = super.spawn();
        return {
          ...child,
          status: child.status.then(
            (res) =>
              new Promise<typeof res>((resolve) => {
                setTimeout(() => {
                  queueMicrotask(() => afterListeners.get("SIGINT")?.());
                  resolve(res);
                }, 0);
              }),
          ),
        };
      }
    },
    addSignalListener(signal, listener) {
      afterListeners.set(signal, listener);
    },
  };
  expect(await runFreshStoppedInit(afterRootDir, baseArgs, afterStopHost)).toEqual({
    code: 1,
    stdout: "",
    stderr: "init: stopped by SIGINT; nothing was written\n",
  });
  expect(existsSync(join(afterRootDir, "superman.lock.json"))).toBe(false);
  expect(lstatSync(join(afterRootDir, "superman.lock.json.tmp")).isFile()).toBe(true);
  expect(lstatSync(join(afterRootDir, "superman.config.json.bak")).isFile()).toBe(true);
});

test("init distinguishes completed and cleared pair recovery from a clean stop when stopped after recovery", async () => {
  const baseArgs = [
    "--ci-profile",
    writeExternalCiProfilePath(),
    "--approver",
    "octo-approver",
    "--app-slug",
    "acme-agent",
  ];
  const lockBytes = lockTemplate();

  const rolledDir = fixture();
  writeFileSync(join(rolledDir, "superman.config.json"), "{}\n");
  writeFileSync(join(rolledDir, "superman.lock.json.tmp"), lockBytes);
  writeFileSync(join(rolledDir, "superman.config.json.bak"), "");
  expect(
    await runFreshStoppedInit(
      rolledDir,
      ["--force", ...baseArgs],
      hostStoppedDuring("config --local --get core.hooksPath"),
    ),
  ).toEqual({
    code: 1,
    stdout: "",
    stderr: "init: stopped by SIGINT; completed the pending superman.lock.json, no other files were written\n",
  });
  expect(readFileSync(join(rolledDir, "superman.lock.json"), "utf8")).toBe(lockBytes);
  expectPairTempsCleared(rolledDir);
  expect(existsSync(join(rolledDir, ".npmrc"))).toBe(false);

  const clearedDir = fixture();
  writeFileSync(join(clearedDir, "superman.config.json.tmp"), "{}\n");
  expect(
    await runFreshStoppedInit(clearedDir, baseArgs, hostStoppedDuring("config --local --get core.hooksPath")),
  ).toEqual({
    code: 1,
    stdout: "",
    stderr: "init: stopped by SIGINT; cleared the pending config/lock pair, no files were written\n",
  });
  expectPairTempsCleared(clearedDir);
  expect(existsSync(join(clearedDir, "superman.config.json"))).toBe(false);
  expect(existsSync(join(clearedDir, ".npmrc"))).toBe(false);

  const cleanDir = fixture();
  expect(
    await runFreshStoppedInit(cleanDir, baseArgs, hostStoppedDuring("config --local --get core.hooksPath")),
  ).toEqual({
    code: 1,
    stdout: "",
    stderr: "init: stopped by SIGINT; nothing was written\n",
  });
  expect(existsSync(join(cleanDir, "superman.config.json"))).toBe(false);
  expect(existsSync(join(cleanDir, ".npmrc"))).toBe(false);
});

test("init reports pending lock recovery failures before a post-recovery stop", async () => {
  const lockBytes = lockTemplate();

  const linkedDir = fixture();
  const linkedPair = pairPaths(linkedDir);
  writeFileSync(linkedPair.config, "{}\n");
  writeFileSync(linkedPair.lockTemp, lockBytes);
  writeFileSync(linkedPair.backup, "");
  const target = join(linkedDir, "elsewhere.json");
  symlinkSync(target, linkedPair.lock);
  stopAfterRecovery(linkedDir);
  expect(await init(linkedDir)).toEqual({
    code: 1,
    stdout: "",
    stderr: "init: superman.lock.json is a symlink; refusing to follow it\n",
  });
  expect(lstatSync(linkedPair.lock).isSymbolicLink()).toBe(true);
  expect(lstatSync(linkedPair.lockTemp).isFile()).toBe(true);
  expect(lstatSync(linkedPair.backup).isFile()).toBe(true);
  expect(existsSync(target)).toBe(false);

  const directoryDir = fixture();
  const directoryPair = pairPaths(directoryDir);
  writeFileSync(directoryPair.config, "{}\n");
  mkdirSync(directoryPair.lockTemp);
  writeFileSync(directoryPair.backup, "");
  stopAfterRecovery(directoryDir);
  expect(await init(directoryDir)).toEqual({
    code: 2,
    stdout: "",
    stderr: "init: cannot complete the pending superman.lock.json\n",
  });
  expect(readFileSync(directoryPair.config, "utf8")).toBe("{}\n");
  expect(lstatSync(directoryPair.lockTemp).isDirectory()).toBe(true);
  expect(lstatSync(directoryPair.backup).isFile()).toBe(true);
  expect(existsSync(directoryPair.lock)).toBe(false);
});
