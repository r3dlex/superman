import { runAffectedCommand } from "./affected/cli.ts";
import { parseSince, runAudit } from "./audit.ts";
import { runCachePublishCommand } from "./cache/writerCli.ts";
import { runClaim } from "./claim.ts";
import { init } from "./commands/init.ts";
import { runCommentsRecord } from "./comments.ts";
import { runDoctor } from "./doctor.ts";
import type { ExecHost } from "./exec.ts";
import { COVERAGE_MODES, collectCoverage } from "./gates/coverage/collector.ts";
import { type GateRunnerOptions, type GateStage, runSlowPlan, runStageGate } from "./gates/gateRunner.ts";
import {
  parseMutationShardLegOrder,
  parseMutationShardSpec,
  parseMutationShardWeights,
} from "./gates/mutationShard.ts";
import { MAX_EXPECTED_SHARDS, runNightlyMerge, runSlowMerge } from "./gates/mutationShardMerge.ts";
import { preCommit } from "./gates/preCommit.ts";
import { type Harness, parseHarness } from "./harness.ts";
import { hookPreCommit } from "./hooks/preCommit.ts";
import type { Http } from "./identity.ts";
import { runMergeReady } from "./merge-ready.ts";
import { runNext } from "./next.ts";
import { runPrOpen } from "./pr.ts";
import { runSkillsLock, runSkillsSync, runSkillsVerify } from "./skills.ts";
import { RELEASE_VERSION_LINE } from "./version.ts";
import { runWikiCheckCommand } from "./wiki/cli.ts";

export type RunOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  http?: Http;
  now?: () => number;
};
export type RunResult = { code: 0 | 1 | 2; stdout: string; stderr: string; receipt?: string };

const USAGE =
  "usage: superman --version | doctor | pr open <ticket> [--draft] [--body-file <path>] | init [--force] | gate pre-commit | gate pre-pr|ci|nightly [--base <ref>] [--gate <gate>] [--receipt <path>] [--mutation-lane <fast|slow>] [--incremental] [--affected] [--broad-audit] [--release-revision <sha>] | affected [--base <ref>] [--staged] [--json] | comments record | next | claim <ticket> [--release|--reclaim] | skills sync [--harness claude|codex|opencode|copilot] [--copy] | skills lock --pocock <sha> | skills verify [--ci] | merge-ready <pr> | audit [--since <date>] | wiki check [--base <ref>] [--staged] [--full] [--pr <number>] [--receipt <path>] | cache publish --policy <path> --artifacts <dir> --receipt <path>\n";
const DAY = 86_400_000;

async function guarded(label: string, action: () => Promise<RunResult>): Promise<RunResult> {
  try {
    return await action();
  } catch {
    return { code: 2, stdout: "", stderr: `${label}: tool failure\n` };
  }
}

type PrOpenArgs = { ticket: string; draft: boolean; bodyFile?: string };

function parsePrOpenArgs(rest: readonly string[]): PrOpenArgs | undefined {
  let draft = false;
  let bodyFile: string | undefined;
  let ticket: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] as string;
    if (token === "--draft") {
      draft = true;
      continue;
    }
    if (token === "--body-file") {
      const value = rest[i + 1];
      if (bodyFile !== undefined || !value || value.startsWith("-")) return undefined;
      bodyFile = value;
      i += 1;
      continue;
    }
    if (!token || token.startsWith("-") || ticket !== undefined) return undefined;
    ticket = token;
  }
  return ticket === undefined ? undefined : { ticket, draft, bodyFile };
}

async function dispatchPrOpen(rest: readonly string[], options: RunOptions): Promise<RunResult> {
  const parsed = parsePrOpenArgs(rest);
  if (!parsed) return { code: 2, stdout: "", stderr: USAGE };
  return guarded("pr open", () =>
    runPrOpen({
      cwd: options.cwd,
      host: options.host,
      env: options.env,
      http: options.http,
      now: options.now,
      draft: parsed.draft,
      ticket: parsed.ticket,
      bodyFile: parsed.bodyFile,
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

type SyncFlags = { copy: boolean; harness?: Harness };

function parseSkillsSyncFlags(rest: readonly string[]): SyncFlags | undefined {
  const flags: SyncFlags = { copy: false };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--copy" && !flags.copy) {
      flags.copy = true;
      continue;
    }
    if (arg === "--harness" && flags.harness === undefined) {
      const parsed = parseHarness(rest[index + 1] ?? "");
      if (!parsed) return undefined;
      flags.harness = parsed;
      index += 1;
      continue;
    }
    return undefined;
  }
  return flags;
}

async function dispatchSkills(args: readonly string[], options: RunOptions): Promise<RunResult> {
  const sub = args[1];
  const rest = args.slice(2);
  if (sub === "sync") {
    const parsed = parseSkillsSyncFlags(rest);
    if (!parsed) return { code: 2, stdout: "", stderr: USAGE };
    return guarded("skills sync", () =>
      runSkillsSync({
        cwd: options.cwd,
        host: options.host,
        env: options.env,
        copy: parsed.copy,
        harness: parsed.harness,
      }),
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

type StageFlags = Pick<
  GateRunnerOptions,
  | "base"
  | "gate"
  | "receipt"
  | "mutationLane"
  | "mutationEngine"
  | "mutationShard"
  | "shardLegOrder"
  | "shardWeights"
  | "incremental"
  | "affected"
  | "broadAudit"
  | "releaseRevision"
> & { error?: string };

const SHA_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

type NightlyMergeArgs = { shards: string; expectedShards: number; receipt: string };

function hasControlChar(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) as number;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function isSafeCliPath(value: string | undefined): boolean {
  if (!value || value.startsWith("-") || hasControlChar(value)) return false;
  return !value.split(/[\\/]/u).includes("..");
}

function parseExpectedShardCount(raw: string): number | undefined {
  if (!raw.match(/^[1-9]\d*$/u)) return undefined;
  const count = Number(raw);
  return count <= MAX_EXPECTED_SHARDS ? count : undefined;
}

type CommonMergeArgs = { shards?: string; expectedShards?: number; receipt?: string };

function applyCommonMergeFlag(state: CommonMergeArgs, flag: string, value: string): boolean {
  if (flag === "--shards" && state.shards === undefined && isSafeCliPath(value)) {
    state.shards = value;
    return true;
  }
  if (flag === "--expected-shards" && state.expectedShards === undefined) {
    const parsed = parseExpectedShardCount(value);
    if (parsed === undefined) return false;
    state.expectedShards = parsed;
    return true;
  }
  if (flag === "--receipt" && state.receipt === undefined && isSafeCliPath(value)) {
    state.receipt = value;
    return true;
  }
  return false;
}

function parseNightlyMergeArgs(rest: readonly string[]): NightlyMergeArgs | undefined {
  const state: CommonMergeArgs = {};
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index + 1];
    if (value === undefined) return undefined;
    if (applyCommonMergeFlag(state, rest[index] as string, value)) {
      index += 1;
      continue;
    }
    return undefined;
  }
  if (state.shards === undefined || state.expectedShards === undefined || state.receipt === undefined) {
    return undefined;
  }
  return { shards: state.shards, expectedShards: state.expectedShards, receipt: state.receipt };
}

type SlowPlanArgs = { base?: string };

type SlowMergeArgs = {
  base?: string;
  shards: string;
  expectedShards: number;
  shardLegOrder?: string[];
  shardWeights?: number[];
  receipt: string;
};

type ParsedSlowMerge = SlowMergeArgs | { error: string };

function parseSlowMergeArgs(rest: readonly string[]): ParsedSlowMerge | undefined {
  let base: string | undefined;
  let shardLegOrder: string[] | undefined;
  let shardWeights: number[] | undefined;
  const state: CommonMergeArgs = {};
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index] as string;
    const value = rest[index + 1];
    if (value === undefined) return undefined;
    if (applyCommonMergeFlag(state, flag, value)) {
      index += 1;
      continue;
    }
    if (flag === "--base" && base === undefined) {
      if (!value || value.startsWith("-") || hasControlChar(value)) return undefined;
      base = value;
      index += 1;
      continue;
    }
    if (flag === "--shard-leg" && shardLegOrder === undefined) {
      const legs = parseMutationShardLegOrder(value);
      if (!legs) return { error: `gate slow-merge: invalid --shard-leg value ${value}\n` };
      shardLegOrder = legs;
      index += 1;
      continue;
    }
    if (flag === "--shard-weights" && shardWeights === undefined) {
      const weights = parseMutationShardWeights(value);
      if (!weights) return { error: `gate slow-merge: invalid --shard-weights value ${value}\n` };
      shardWeights = weights;
      index += 1;
      continue;
    }
    return undefined;
  }
  if (state.shards === undefined || state.expectedShards === undefined || state.receipt === undefined) {
    return undefined;
  }
  if (shardLegOrder !== undefined && shardLegOrder.length > state.expectedShards) {
    return { error: "gate slow-merge: --shard-leg order cannot exceed shard count\n" };
  }
  if (shardWeights !== undefined && shardWeights.length !== state.expectedShards) {
    return { error: "gate slow-merge: --shard-weights count must equal shard count\n" };
  }
  return {
    base,
    shards: state.shards,
    expectedShards: state.expectedShards,
    shardLegOrder,
    shardWeights,
    receipt: state.receipt,
  };
}

function parseSlowPlanArgs(rest: readonly string[]): SlowPlanArgs | undefined {
  let base: string | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (flag !== "--base" || base !== undefined) return undefined;
    const value = rest[index + 1];
    if (!value || value.startsWith("-")) return undefined;
    base = value;
    index += 1;
  }
  return { base };
}

function applyNightlyValueFlag(parsed: StageFlags, flag: string, value: string): boolean {
  if (flag === "--mutation-shard" && parsed.mutationShard === undefined) {
    const shard = parseMutationShardSpec(value);
    if (!shard) return false;
    parsed.mutationShard = shard;
    return true;
  }
  if (flag === "--release-revision" && parsed.releaseRevision === undefined && SHA_PATTERN.test(value)) {
    parsed.releaseRevision = value;
    return true;
  }
  return false;
}

function applyValueFlag(stage: GateStage, parsed: StageFlags, flag: string, value: string): boolean {
  if (!value || value.startsWith("-")) return false;
  if (flag === "--base" && parsed.base === undefined) {
    parsed.base = value;
    return true;
  }
  if (flag === "--gate" && parsed.gate === undefined) {
    parsed.gate = value;
    return true;
  }
  if (flag === "--receipt" && parsed.receipt === undefined) {
    parsed.receipt = value;
    return true;
  }
  if (
    flag === "--mutation-lane" &&
    stage !== "nightly" &&
    parsed.mutationLane === undefined &&
    (value === "fast" || value === "slow")
  ) {
    parsed.mutationLane = value;
    return true;
  }
  if (flag === "--mutation-engine" && stage !== "nightly" && parsed.mutationEngine === undefined) {
    parsed.mutationEngine = value;
    return true;
  }
  if (flag === "--mutation-shard" && stage !== "pre-pr" && parsed.mutationShard === undefined) {
    const shard = parseMutationShardSpec(value);
    if (!shard) return false;
    parsed.mutationShard = shard;
    return true;
  }
  if (flag === "--shard-leg" && stage === "ci" && parsed.shardLegOrder === undefined) {
    const legs = parseMutationShardLegOrder(value);
    if (!legs) return false;
    parsed.shardLegOrder = legs;
    return true;
  }
  if (flag === "--shard-weights" && stage === "ci" && parsed.shardWeights === undefined) {
    const weights = parseMutationShardWeights(value);
    if (!weights) return false;
    parsed.shardWeights = weights;
    return true;
  }
  return stage === "nightly" ? applyNightlyValueFlag(parsed, flag, value) : false;
}

function parseStageFlags(stage: GateStage, rest: readonly string[]): StageFlags | undefined {
  const parsed: StageFlags = {};
  let pendingFlag: string | undefined;
  for (const token of rest) {
    if (pendingFlag !== undefined) {
      if (!applyValueFlag(stage, parsed, pendingFlag, token)) {
        if (pendingFlag === "--shard-leg" || pendingFlag === "--shard-weights") {
          return {
            error:
              stage === "ci"
                ? `gate ci: invalid ${pendingFlag} value ${token}\n`
                : `gate ${stage}: ${pendingFlag} is not permitted on gate ${stage}\n`,
          };
        }
        return undefined;
      }
      pendingFlag = undefined;
      continue;
    }
    if (token === "--incremental") {
      if (parsed.incremental) return undefined;
      parsed.incremental = true;
      continue;
    }
    if (token === "--affected") {
      if (stage === "nightly") {
        return {
          error: "gate nightly: --affected is forbidden on nightly; nightly always runs uncached full checks\n",
        };
      }
      if (parsed.affected !== undefined) return undefined;
      parsed.affected = true;
      continue;
    }
    if (token === "--broad-audit" && stage === "nightly" && parsed.broadAudit === undefined) {
      parsed.broadAudit = true;
      continue;
    }
    pendingFlag = token;
  }
  if (pendingFlag !== undefined) return undefined;
  if (parsed.mutationShard && (parsed.broadAudit || parsed.releaseRevision !== undefined)) return undefined;
  if (stage === "ci") {
    if (
      parsed.mutationShard === undefined &&
      (parsed.shardLegOrder !== undefined || parsed.shardWeights !== undefined)
    ) {
      return { error: "gate ci: --shard-leg and --shard-weights require --mutation-shard\n" };
    }
    if (parsed.mutationShard !== undefined) {
      if (parsed.gate === undefined && parsed.mutationLane === undefined) return undefined;
      if (parsed.gate !== "G6") return { error: "gate ci: --mutation-shard requires --gate G6\n" };
      if (parsed.mutationLane !== "slow") return { error: "gate ci: --mutation-shard requires --mutation-lane slow\n" };
      if (parsed.affected || parsed.incremental) {
        return { error: "gate ci: --mutation-shard cannot be combined with --affected or --incremental\n" };
      }
      if (parsed.shardLegOrder !== undefined && parsed.shardLegOrder.length > parsed.mutationShard.shardCount) {
        return { error: "gate ci: --shard-leg order cannot exceed shard count\n" };
      }
      if (parsed.shardWeights !== undefined && parsed.shardWeights.length !== parsed.mutationShard.shardCount) {
        return { error: "gate ci: --shard-weights count must equal shard count\n" };
      }
    }
  }
  return parsed;
}

function parseCoverageMode(rest: readonly string[]): (typeof COVERAGE_MODES)[number] | undefined {
  if (rest.length === 0) return "full";
  const [flag, value] = rest;
  return rest.length === 2 && flag === "--mode" ? COVERAGE_MODES.find((mode) => mode === value) : undefined;
}

function dispatchGate(args: readonly string[], options: RunOptions): Promise<RunResult> | undefined {
  const nowFn = options.now;
  const dateNow = nowFn ? () => new Date(nowFn()) : undefined;
  if (args[0] === "gate" && args.length === 2 && args[1] === "pre-commit") {
    return guarded("gate pre-commit", () =>
      preCommit(options.cwd, { host: options.host, env: options.env, now: dateNow }),
    );
  }
  if (args[0] === "gate" && args[1] === "slow-plan") {
    const parsed = parseSlowPlanArgs(args.slice(2));
    if (!parsed) return Promise.resolve({ code: 2, stdout: "", stderr: USAGE });
    return guarded("gate slow-plan", () =>
      runSlowPlan({
        cwd: options.cwd,
        base: parsed.base,
        host: options.host,
        env: options.env,
      }),
    );
  }
  if (args[0] === "gate" && args[1] === "slow-merge") {
    const parsed = parseSlowMergeArgs(args.slice(2));
    if (!parsed) return Promise.resolve({ code: 2, stdout: "", stderr: USAGE });
    if ("error" in parsed) return Promise.resolve({ code: 2, stdout: "", stderr: parsed.error });
    return guarded("gate slow-merge", () =>
      runSlowMerge({
        cwd: options.cwd,
        base: parsed.base,
        shards: parsed.shards,
        expectedShards: parsed.expectedShards,
        shardLegOrder: parsed.shardLegOrder,
        shardWeights: parsed.shardWeights,
        receipt: parsed.receipt,
        host: options.host,
        env: options.env,
        now: dateNow,
      }),
    );
  }
  if (args[0] === "gate" && args[1] === "coverage") {
    const mode = parseCoverageMode(args.slice(2));
    if (!mode) return Promise.resolve({ code: 2, stdout: "", stderr: USAGE });
    return guarded("gate coverage", () =>
      collectCoverage({ cwd: options.cwd, mode, host: options.host, env: options.env }),
    );
  }
  if (args[0] === "gate" && args[1] === "nightly-merge") {
    const parsed = parseNightlyMergeArgs(args.slice(2));
    if (!parsed) return Promise.resolve({ code: 2, stdout: "", stderr: USAGE });
    return guarded("gate nightly-merge", () =>
      runNightlyMerge({
        cwd: options.cwd,
        shards: parsed.shards,
        expectedShards: parsed.expectedShards,
        receipt: parsed.receipt,
        host: options.host,
        env: options.env,
        now: dateNow,
      }),
    );
  }
  if (args[0] === "gate" && (args[1] === "pre-pr" || args[1] === "ci" || args[1] === "nightly")) {
    const stage: GateStage = args[1];
    const parsed = parseStageFlags(stage, args.slice(2));
    if (!parsed) return Promise.resolve({ code: 2, stdout: "", stderr: USAGE });
    if (parsed.error) return Promise.resolve({ code: 2, stdout: "", stderr: parsed.error });
    return guarded(`gate ${stage}`, () =>
      runStageGate({
        cwd: options.cwd,
        stage,
        base: parsed.base,
        gate: parsed.gate,
        receipt: parsed.receipt,
        mutationLane: parsed.mutationLane,
        mutationEngine: parsed.mutationEngine,
        mutationShard: parsed.mutationShard,
        shardLegOrder: parsed.shardLegOrder,
        shardWeights: parsed.shardWeights,
        incremental: parsed.incremental,
        affected: parsed.affected,
        broadAudit: parsed.broadAudit,
        releaseRevision: parsed.releaseRevision,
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

function dispatchAuxCommand(args: readonly string[], options: RunOptions): Promise<RunResult> | undefined {
  const command = args[0];
  if (command === "affected") {
    return guarded("affected", () =>
      runAffectedCommand(args.slice(1), { cwd: options.cwd, host: options.host, env: options.env }),
    );
  }
  if (command === "comments") {
    if (args.length !== 2 || args[1] !== "record") return Promise.resolve({ code: 2, stdout: "", stderr: USAGE });
    return guarded("comments record", () =>
      runCommentsRecord({ cwd: options.cwd, host: options.host, env: options.env }),
    );
  }
  if (command === "wiki" && args[1] === "check") {
    return guarded("wiki check", () =>
      runWikiCheckCommand(args.slice(2), { cwd: options.cwd, host: options.host, env: options.env, now: options.now }),
    );
  }
  if (command === "cache" && args[1] === "publish") {
    const nowFn = options.now;
    return guarded("cache publish", () =>
      runCachePublishCommand(args.slice(2), {
        cwd: options.cwd,
        env: options.env,
        now: nowFn ? () => new Date(nowFn()) : undefined,
      }),
    );
  }
  return undefined;
}

export async function run(args: readonly string[], options: RunOptions = { cwd: process.cwd() }): Promise<RunResult> {
  const command = args[0];
  if (args.length === 1 && command === "--version") return { code: 0, stdout: RELEASE_VERSION_LINE, stderr: "" };
  if (args.length === 1 && command === "doctor") return guarded("doctor", () => runDoctor(options));
  if (args.length === 1 && command === "next") return guarded("next", () => runNext(options));
  if (command === "init") {
    return guarded("init", () => init(options.cwd, args.slice(1), { host: options.host, env: options.env }));
  }
  if (command === "pr" && args[1] === "open") return dispatchPrOpen(args.slice(2), options);
  if (command === "claim") return dispatchClaim(args.slice(1), options);
  if (command === "skills") return dispatchSkills(args, options);
  const auxResult = dispatchAuxCommand(args, options);
  if (auxResult) return auxResult;
  const gateResult = dispatchGate(args, options);
  if (gateResult) return gateResult;
  if (command === "merge-ready") return mergeReady(args.slice(1), options);
  if (command === "audit") return audit(args.slice(1), options);
  return { code: 2, stdout: "", stderr: USAGE };
}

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

async function mergeReady(rest: readonly string[], options: RunOptions): Promise<RunResult> {
  const [pr = ""] = rest;
  if (rest.length !== 1 || !/^[1-9]\d*$/u.test(pr)) return { code: 2, stdout: "", stderr: USAGE };
  return guarded("merge-ready", () =>
    runMergeReady({ cwd: options.cwd, host: options.host, env: options.env, now: options.now, pr }),
  );
}
