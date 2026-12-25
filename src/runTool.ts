import { type ExecHost, type ExecOptions, type ExecResult, runOwned } from "./exec.ts";
import {
  countLeftOut,
  type LeftOut,
  type ToolNeeds,
  toolEnvironment,
  wholeCallerEnvironment,
  withLeftOut,
} from "./toolEnv.ts";

export type ToolRunOptions = ToolNeeds &
  Pick<ExecOptions, "env" | "input" | "timeoutMs" | "maxBytes" | "stopOnStdoutLine"> & {
    host?: ExecHost;
    keepsCallerEnvironment?: boolean;
    repositoryCommand?: boolean;
  };

export type ToolRun = ExecResult & LeftOut;

export async function runTool(
  root: string,
  argv: readonly string[],
  options: ToolRunOptions,
  fallbackTimeoutMs: number,
  fallbackMaxBytes?: number,
): Promise<ToolRun> {
  const env = options.keepsCallerEnvironment
    ? wholeCallerEnvironment(root, options.env)
    : toolEnvironment(root, options.env, options);
  const result = await runOwned(
    argv,
    {
      cwd: root,
      env,
      input: options.input,
      timeoutMs: options.timeoutMs ?? fallbackTimeoutMs,
      maxBytes: options.maxBytes ?? fallbackMaxBytes,
      stopOnStdoutLine: options.stopOnStdoutLine,
    },
    options.host,
  );
  return options.repositoryCommand ? { ...result, leftOut: countLeftOut(options.env, env) } : result;
}

export function explainFailure<Outcome extends object>(
  outcome: Outcome,
  run: Pick<ToolRun, "error" | "status" | "leftOut">,
): Outcome {
  const failed = run.error !== undefined || run.status !== 0;
  const reason = (outcome as { reason?: unknown }).reason;
  if (!failed || typeof reason !== "string") return outcome;
  return { ...outcome, reason: withLeftOut(reason, run) };
}

type CommandList = readonly [readonly string[], ...(readonly string[])[]];

type CommandRun = Pick<ExecResult, "status" | "stdout" | "stderr" | "error"> & { argv: readonly string[] };

export async function runInTurn<Run>(
  commands: CommandList,
  run: (argv: readonly string[]) => Promise<Run>,
): Promise<[Run, ...Run[]]> {
  const [first, ...rest] = commands;
  const runs: [Run, ...Run[]] = [await run(first)];
  for (const argv of rest) runs.push(await run(argv));
  return runs;
}

export function failureReason(run: CommandRun): string | undefined {
  if (run.error) return run.error.code === "ENOENT" ? `missing tool: ${run.argv[0]}` : run.error.message;
  return run.status === 0 ? undefined : `exit ${String(run.status)}`;
}

export function failureReport(run: CommandRun): string {
  const why = failureReason(run);
  if (why === undefined) return "";
  const output = `${run.stdout}${run.stderr}`.trimEnd();
  const command = run.argv.join(" ");
  const head = output && !run.error ? command : `${command}: ${why}`;
  return output ? `${head}\n${output}\n` : `${head}\n`;
}

export function listOutcome<Run extends CommandRun>(runs: readonly [Run, ...Run[]]): { decisive: Run; report: string } {
  const reports = runs.map(failureReport);
  return { decisive: runs[reports.findIndex(Boolean)] ?? runs[runs.length - 1], report: reports.join("") };
}
