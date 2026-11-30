/** Answers the CLI's arguments with an exit code from spec §5.2 and the text of both streams. */

import { runDoctor } from "./doctor.ts";
import type { ExecHost } from "./exec.ts";
import type { Http } from "./identity.ts";
import { runPrOpen } from "./pr.ts";

export type RunOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  http?: Http;
  now?: () => number;
};
export type RunResult = { code: 0 | 1 | 2; stdout: string; stderr: string; receipt?: string };

const USAGE = "usage: superman --version | doctor | pr open <ticket> [--draft]\n";

export async function run(args: readonly string[], options: RunOptions = { cwd: process.cwd() }): Promise<RunResult> {
  if (args.length === 1 && args[0] === "--version") {
    return { code: 0, stdout: "superman 0.0.0\n", stderr: "" };
  }
  if (args.length === 1 && args[0] === "doctor") {
    try {
      return await runDoctor({
        cwd: options.cwd,
        host: options.host,
        env: options.env,
        http: options.http,
        now: options.now,
      });
    } catch {
      return { code: 2, stdout: "", stderr: "doctor: tool failure\n" };
    }
  }
  if (args[0] === "pr" && args[1] === "open") {
    const rest = args.slice(2);
    const draft = rest.includes("--draft");
    const positional = rest.filter((argument) => argument !== "--draft");
    if (positional.length !== 1) return { code: 2, stdout: "", stderr: USAGE };
    try {
      return await runPrOpen({
        cwd: options.cwd,
        host: options.host,
        env: options.env,
        http: options.http,
        now: options.now,
        draft,
        ticket: positional[0] as string,
      });
    } catch {
      return { code: 2, stdout: "", stderr: "pr open: tool failure\n" };
    }
  }
  return { code: 2, stdout: "", stderr: USAGE };
}
