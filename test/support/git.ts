import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanAffectedEnv, runGitSync, type SyncGitOptions } from "./affectedEnv.ts";

export function git(cwd: string, ...args: string[]): string;
export function git(cwd: string, options: SyncGitOptions, ...args: string[]): string;
export function git(cwd: string, first: string | SyncGitOptions, ...rest: string[]): string {
  const options = typeof first === "string" ? {} : first;
  const args = typeof first === "string" ? [first, ...rest] : rest;
  const globalConfig = process.env.GIT_CONFIG_GLOBAL;
  return runGitSync(cwd, args, {
    ...options,
    env:
      options.env ??
      cleanAffectedEnv({
        GIT_CONFIG_GLOBAL:
          globalConfig !== undefined && args[0] === "config" && args.includes("--global") ? globalConfig : "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        PATH: `${join(cwd, "node_modules", ".bin")}:${process.env.PATH ?? ""}`,
      }),
  }).trim();
}

export function createDelayedExecutable(dir: string, name: string, pidFile: string, delayMs = 30_000): string {
  const script = join(dir, name);
  const body = [
    "#!/bin/sh",
    `printf '%s' "$$" > ${JSON.stringify(pidFile)}`,
    `exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(`setTimeout(() => {}, ${String(delayMs)})`)}`,
    "",
  ].join("\n");
  writeFileSync(script, body, { mode: 0o755 });
  chmodSync(script, 0o755);
  return script;
}

export function readRecordedPidDead(pidFile: string): number {
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`missing recorded pid in ${pidFile}`);
  try {
    process.kill(pid, 0);
    throw new Error(`expected child pid ${pid} to be dead`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  rmSync(pidFile, { force: true });
  return pid;
}

export function initRepo(prefix: string, options: { parent?: string } = {}): string {
  const directory = mkdtempSync(join(options.parent ?? tmpdir(), prefix));
  git(directory, "init", "-q", "-b", "main");
  git(directory, "config", "user.email", "fixture@example.test");
  git(directory, "config", "user.name", "fixture");
  git(directory, "config", "commit.gpgsign", "false");
  return directory;
}
