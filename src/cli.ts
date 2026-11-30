/** Answers the CLI's arguments with an exit code from spec §5.2 and the text of both streams. */

import { runDoctor } from "./doctor.ts";
import type { ExecHost } from "./exec.ts";
import type { Http } from "./identity.ts";

export type RunOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  http?: Http;
  now?: () => number;
};
export type RunResult = { code: 0 | 1 | 2; stdout: string; stderr: string; receipt?: string };

const USAGE = "usage: superman --version | doctor\n";

export async function run(args: readonly string[], options: RunOptions = { cwd: process.cwd() }): Promise<RunResult> {
  if (args.length === 1 && args[0] === "--version") {
    return { code: 0, stdout: "superman 0.0.0\n", stderr: "" };
  }
  if (args.length === 1 && args[0] === "doctor") {
    return runDoctor({
      cwd: options.cwd,
      host: options.host,
      env: options.env,
      http: options.http,
      now: options.now,
    });
  }
  return { code: 2, stdout: "", stderr: USAGE };
}
