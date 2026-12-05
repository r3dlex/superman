import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Git without the host's system config, with the fixture's own `node_modules/.bin`
 * first on PATH so an installed hook finds the fixture's `superman` binary.
 */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      PATH: `${join(cwd, "node_modules", ".bin")}:${process.env.PATH ?? ""}`,
    },
  }).trim();
}

/** A fresh repository whose commits need no host Git identity or signing. */
export function initRepo(prefix: string, options: { parent?: string } = {}): string {
  const directory = mkdtempSync(join(options.parent ?? tmpdir(), prefix));
  git(directory, "init", "-q", "-b", "main");
  git(directory, "config", "user.email", "fixture@example.test");
  git(directory, "config", "user.name", "fixture");
  git(directory, "config", "commit.gpgsign", "false");
  return directory;
}
