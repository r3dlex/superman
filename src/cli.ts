/** Answers the CLI's arguments with an exit code from spec §5.2 and the text of both streams. */
import { statSync } from "node:fs";
import { formatConfigError, loadConfig } from "./config.ts";
import { type ExecHost, exec } from "./exec.ts";

export type RunOptions = { cwd: string; host?: ExecHost };
export type RunResult = { code: 0 | 1 | 2; stdout: string; stderr: string };

const USAGE = "usage: superman --version | doctor\n";

type Identity = { approvers?: string[]; agent?: { mode?: string; login?: string } };

async function doctor(cwd: string, host?: ExecHost): Promise<RunResult> {
  const { config, errors } = loadConfig(cwd);
  if (errors.length) return { code: 2, stdout: "", stderr: `${errors.map(formatConfigError).join("\n")}\n` };
  const identity = (config as { identity?: Identity } | undefined)?.identity;
  if (host && identity?.agent?.mode === "app") {
    const keyPath = process.env.SUPERMAN_APP_KEY_PATH;
    if (!keyPath) return { code: 1, stdout: "", stderr: "doctor: SUPERMAN_APP_KEY_PATH is not set\n" };
    try {
      if ((statSync(keyPath).mode & 0o077) !== 0) {
        return { code: 1, stdout: "", stderr: `doctor: app key file is readable by others: ${keyPath}\n` };
      }
    } catch {
      return { code: 1, stdout: "", stderr: `doctor: app key file is missing: ${keyPath}\n` };
    }
  }
  if (host && identity?.agent?.mode === "machine-user") {
    const result = await exec(["gh", "api", "/user"], {}, host);
    if (result.error || result.status !== 0) {
      return { code: 2, stdout: "", stderr: "doctor: identity check failed\n" };
    }
    const login = (JSON.parse(result.stdout) as { login?: unknown }).login;
    if (typeof login !== "string") return { code: 2, stdout: "", stderr: "doctor: identity check failed\n" };
    if ((identity.approvers ?? []).includes(login)) {
      return { code: 1, stdout: "", stderr: `doctor: agent identity is an approver: ${login}\n` };
    }
  }
  return { code: 0, stdout: "doctor: config ok\n", stderr: "" };
}

export async function run(args: readonly string[], options: RunOptions = { cwd: process.cwd() }): Promise<RunResult> {
  if (args.length === 1 && args[0] === "--version") {
    return { code: 0, stdout: "superman 0.0.0\n", stderr: "" };
  }
  if (args.length === 1 && args[0] === "doctor") return doctor(options.cwd, options.host);
  return { code: 2, stdout: "", stderr: USAGE };
}
