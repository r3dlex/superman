/** Answers the CLI's arguments with an exit code from spec §5.2 and the text of both streams. */
import { parseSince, runAudit } from "./audit.ts";
import { runClaim } from "./claim.ts";
import { init } from "./commands/init.ts";
import { runDoctor } from "./doctor.ts";
import type { ExecHost } from "./exec.ts";
import { type GateStage, runStageGate } from "./gates/gateRunner.ts";
import { preCommit } from "./gates/preCommit.ts";
import { hookPreCommit } from "./hooks/preCommit.ts";
import type { Http } from "./identity.ts";
import { runMergeReady } from "./merge-ready.ts";
import { runNext } from "./next.ts";
import { runPrOpen } from "./pr.ts";
import { runSkillsLock, runSkillsSync, runSkillsVerify } from "./skills.ts";

export type RunOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  http?: Http;
  now?: () => number;
};
export type RunResult = { code: 0 | 1 | 2; stdout: string; stderr: string; receipt?: string };

const USAGE =
  "usage: superman --version | doctor | pr open <ticket> [--draft] | init [--force] | gate pre-commit | gate pre-pr|ci [--base <ref>] [--gate <gate>] [--receipt <path>] | next | claim <ticket> [--release|--reclaim] | skills sync [--copy] | skills lock --pocock <sha> | skills verify [--ci] | merge-ready <pr> | audit [--since <date>]\n";
const DAY = 86_400_000;

async function guarded(label: string, action: () => Promise<RunResult>): Promise<RunResult> {
  try {
    return await action();
  } catch {
    return { code: 2, stdout: "", stderr: `${label}: tool failure\n` };
  }
}

async function dispatchPrOpen(rest: readonly string[], options: RunOptions): Promise<RunResult> {
  const draft = rest.includes("--draft");
  const positional = rest.filter((argument) => argument !== "--draft");
  if (positional.length !== 1) return { code: 2, stdout: "", stderr: USAGE };
  return guarded("pr open", () =>
    runPrOpen({
      cwd: options.cwd,
      host: options.host,
      env: options.env,
      http: options.http,
      now: options.now,
      draft,
      ticket: positional[0] as string,
    }),
  );
}

async function dispatchClaim(rest: readonly string[], options: RunOptions): Promise<RunResult> {
  const release = rest.includes("--release");
  const reclaim = rest.includes("--reclaim");
  const positional = rest.filter((argument) => argument !== "--release" && argument !== "--reclaim");
  const ticket = positional[0];
  if (positional.length !== 1 || !ticket || ticket.startsWith("-")) return { code: 2, stdout: "", stderr: USAGE };
  return guarded("claim", () =>
    runClaim({
      cwd: options.cwd,
      host: options.host,
      env: options.env,
      http: options.http,
      now: options.now,
      ticket,
      release,
      reclaim,
    }),
  );
}

async function dispatchSkills(args: readonly string[], options: RunOptions): Promise<RunResult> {
  const sub = args[1];
  const rest = args.slice(2);
  if (sub === "sync") {
    if (rest.some((argument) => argument !== "--copy")) return { code: 2, stdout: "", stderr: USAGE };
    return guarded("skills sync", () =>
      runSkillsSync({ cwd: options.cwd, host: options.host, env: options.env, copy: rest.includes("--copy") }),
    );
  }
  if (sub === "lock") {
    const pocockSha = rest[1];
    if (rest.length !== 2 || rest[0] !== "--pocock" || !pocockSha) return { code: 2, stdout: "", stderr: USAGE };
    return guarded("skills lock", () =>
      runSkillsLock({ cwd: options.cwd, host: options.host, env: options.env, pocockSha }),
    );
  }
  if (sub === "verify") {
    if (rest.some((argument) => argument !== "--ci")) return { code: 2, stdout: "", stderr: USAGE };
    return guarded("skills verify", () =>
      runSkillsVerify({ cwd: options.cwd, host: options.host, env: options.env, ci: rest.includes("--ci") }),
    );
  }
  return { code: 2, stdout: "", stderr: USAGE };
}

function parseStageFlags(rest: readonly string[]): { base?: string; gate?: string; receipt?: string } | undefined {
  const parsed: { base?: string; gate?: string; receipt?: string } = {};
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (!value) return undefined;
    if (flag === "--base" && parsed.base === undefined) parsed.base = value;
    else if (flag === "--gate" && parsed.gate === undefined) parsed.gate = value;
    else if (flag === "--receipt" && parsed.receipt === undefined) parsed.receipt = value;
    else return undefined;
  }
  return parsed;
}

function dispatchGate(args: readonly string[], options: RunOptions): Promise<RunResult> | undefined {
  const nowFn = options.now;
  const dateNow = nowFn ? () => new Date(nowFn()) : undefined;
  if (args[0] === "gate" && args.length === 2 && args[1] === "pre-commit") {
    return guarded("gate pre-commit", () =>
      preCommit(options.cwd, { host: options.host, env: options.env, now: dateNow }),
    );
  }
  if (args[0] === "gate" && (args[1] === "pre-pr" || args[1] === "ci")) {
    const stage: GateStage = args[1];
    const parsed = parseStageFlags(args.slice(2));
    if (!parsed) return Promise.resolve({ code: 2, stdout: "", stderr: USAGE });
    return guarded(`gate ${stage}`, () =>
      runStageGate({
        cwd: options.cwd,
        stage,
        base: parsed.base,
        gate: parsed.gate,
        receipt: parsed.receipt,
        host: options.host,
        env: options.env,
        now: dateNow,
      }),
    );
  }
  if (args[0] === "hook" && args[1] === "pre-commit") {
    return guarded("hook pre-commit", () =>
      hookPreCommit(options.cwd, args.slice(2), { host: options.host, env: options.env, now: dateNow }),
    );
  }
  return undefined;
}

export async function run(args: readonly string[], options: RunOptions = { cwd: process.cwd() }): Promise<RunResult> {
  const command = args[0];
  if (args.length === 1 && command === "--version") return { code: 0, stdout: "superman 0.0.0\n", stderr: "" };
  if (args.length === 1 && command === "doctor") return guarded("doctor", () => runDoctor(options));
  if (args.length === 1 && command === "next") return guarded("next", () => runNext(options));
  if (command === "init") {
    return guarded("init", () => init(options.cwd, args.slice(1), { host: options.host, env: options.env }));
  }
  if (command === "pr" && args[1] === "open") return dispatchPrOpen(args.slice(2), options);
  if (command === "claim") return dispatchClaim(args.slice(1), options);
  if (command === "skills") return dispatchSkills(args, options);
  const gateResult = dispatchGate(args, options);
  if (gateResult) return gateResult;
  if (command === "merge-ready") return mergeReady(args.slice(1), options);
  if (command === "audit") return audit(args.slice(1), options);
  return { code: 2, stdout: "", stderr: USAGE };
}

/** `superman audit [--since <date>]`: an ISO date, or by default the last seven days. */
async function audit(rest: readonly string[], options: RunOptions): Promise<RunResult> {
  const [flag, date = ""] = rest;
  const given = rest.length === 2 && flag === "--since";
  if (rest.length !== 0 && !(given && parseSince(date) !== undefined)) {
    return { code: 2, stdout: "", stderr: USAGE };
  }
  const since = given ? date : new Date((options.now ?? Date.now)() - 7 * DAY).toISOString().slice(0, 10);
  return guarded("audit", async () => {
    const result = await runAudit({ cwd: options.cwd, host: options.host, env: options.env, since });
    return { code: result.code, stdout: result.stdout, stderr: result.stderr };
  });
}

/** `superman merge-ready <pr>`: exactly one PR number, as GitHub numbers them. */
async function mergeReady(rest: readonly string[], options: RunOptions): Promise<RunResult> {
  const [pr = ""] = rest;
  if (rest.length !== 1 || !/^[1-9]\d*$/u.test(pr)) return { code: 2, stdout: "", stderr: USAGE };
  return guarded("merge-ready", () =>
    runMergeReady({ cwd: options.cwd, host: options.host, env: options.env, now: options.now, pr }),
  );
}
