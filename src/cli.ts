/** Answers the CLI's arguments with an exit code from spec §5.2 and the text of both streams. */
import { runAudit } from "./audit.ts";
import { init } from "./commands/init.ts";
import { runDoctor } from "./doctor.ts";
import type { ExecHost } from "./exec.ts";
import { preCommit } from "./gates/preCommit.ts";
import { hookPreCommit } from "./hooks/preCommit.ts";
import type { Http } from "./identity.ts";
import { runMergeReady } from "./merge-ready.ts";
import { runPrOpen } from "./pr.ts";

export type RunOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  http?: Http;
  now?: () => number;
};
export type RunResult = { code: 0 | 1 | 2; stdout: string; stderr: string; receipt?: string };

const USAGE =
  "usage: superman --version | doctor | pr open <ticket> [--draft] | init [--force] | gate pre-commit | merge-ready <pr> | audit [--since <date>]\n";
const DAY = 86_400_000;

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
  const nowFn = options.now;
  const dateNow = nowFn ? () => new Date(nowFn()) : undefined;
  if (args[0] === "init") {
    try {
      return await init(options.cwd, args.slice(1), { host: options.host, env: options.env });
    } catch {
      return { code: 2, stdout: "", stderr: "init: tool failure\n" };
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
  if (args[0] === "gate" && args.length === 2 && args[1] === "pre-commit") {
    try {
      return await preCommit(options.cwd, { host: options.host, env: options.env, now: dateNow });
    } catch {
      return { code: 2, stdout: "", stderr: "gate pre-commit: tool failure\n" };
    }
  }
  if (args[0] === "hook" && args[1] === "pre-commit") {
    try {
      return await hookPreCommit(options.cwd, args.slice(2), { host: options.host, env: options.env, now: dateNow });
    } catch {
      return { code: 2, stdout: "", stderr: "hook pre-commit: tool failure\n" };
    }
  }
  if (args[0] === "merge-ready") return mergeReady(args.slice(1), options);
  if (args[0] === "audit") return audit(args.slice(1), options);
  return { code: 2, stdout: "", stderr: USAGE };
}

/** `superman audit [--since <date>]`: an ISO date, or by default the last seven days. */
async function audit(rest: readonly string[], options: RunOptions): Promise<RunResult> {
  const [flag, date = ""] = rest;
  const given = rest.length === 2 && flag === "--since";
  if (rest.length !== 0 && !(given && /^\d{4}-\d{2}-\d{2}/u.test(date) && !Number.isNaN(Date.parse(date)))) {
    return { code: 2, stdout: "", stderr: USAGE };
  }
  const since = given ? date : new Date((options.now ?? Date.now)() - 7 * DAY).toISOString().slice(0, 10);
  try {
    const result = await runAudit({ cwd: options.cwd, host: options.host, env: options.env, since });
    return { code: result.code, stdout: result.stdout, stderr: result.stderr };
  } catch {
    return { code: 2, stdout: "", stderr: "audit: tool failure\n" };
  }
}

/** `superman merge-ready <pr>`: exactly one PR number, as GitHub numbers them. */
async function mergeReady(rest: readonly string[], options: RunOptions): Promise<RunResult> {
  const [pr = ""] = rest;
  if (rest.length !== 1 || !/^[1-9]\d*$/u.test(pr)) return { code: 2, stdout: "", stderr: USAGE };
  try {
    return await runMergeReady({ cwd: options.cwd, host: options.host, env: options.env, now: options.now, pr });
  } catch {
    return { code: 2, stdout: "", stderr: "merge-ready: tool failure\n" };
  }
}
