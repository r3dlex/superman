import { type ExecHost, type ExecResult, runOwned } from "./exec.ts";
import { toolEnvironment } from "./toolEnv.ts";

export type ToolRunOptions = {
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  maxBytes?: number;
};

/** One bounded child process through the product's only spawn seam. */
export function runTool(
  root: string,
  argv: readonly string[],
  options: ToolRunOptions,
  fallbackTimeoutMs: number,
  fallbackMaxBytes?: number,
): Promise<ExecResult> {
  return runOwned(
    argv,
    {
      cwd: root,
      env: toolEnvironment(root, options.env),
      timeoutMs: options.timeoutMs ?? fallbackTimeoutMs,
      maxBytes: options.maxBytes ?? fallbackMaxBytes,
    },
    options.host,
  );
}

/** One or more commands, each an argv. */
type CommandList = readonly [readonly string[], ...(readonly string[])[]];

/** A command and what it did. */
type CommandRun = Pick<ExecResult, "status" | "stdout" | "stderr" | "error"> & { argv: readonly string[] };

/**
 * Runs a list one command at a time, never two at once, and runs every command even after one fails, so the
 * caller can report every failing command. G2's and pre-commit's typecheck and tests, and the G9 replay's
 * typecheck, run their lists through it.
 */
export async function runInTurn<Run>(
  commands: CommandList,
  run: (argv: readonly string[]) => Promise<Run>,
): Promise<[Run, ...Run[]]> {
  const [first, ...rest] = commands;
  const runs: [Run, ...Run[]] = [await run(first)];
  for (const argv of rest) runs.push(await run(argv));
  return runs;
}

/** Why a run failed: its tool is missing, it errored (a timeout, output over the bound), or it exited non-zero. */
export function failureReason(run: CommandRun): string | undefined {
  if (run.error) return run.error.code === "ENOENT" ? `missing tool: ${run.argv[0]}` : run.error.message;
  return run.status === 0 ? undefined : `exit ${String(run.status)}`;
}

/**
 * A failing run's report, or "" for a run that passed: its command line, then what it printed. The line names
 * why it failed when it errored or printed nothing, so every report says what went wrong.
 */
export function failureReport(run: CommandRun): string {
  const why = failureReason(run);
  if (why === undefined) return "";
  const output = `${run.stdout}${run.stderr}`.trimEnd();
  const command = run.argv.join(" ");
  const head = output && !run.error ? command : `${command}: ${why}`;
  return output ? `${head}\n${output}\n` : `${head}\n`;
}

/**
 * What a typecheck list's runs, in order, add up to. The first failing run decides the outcome; with none, the
 * last run does. `report` holds every failing run's {@link failureReport} in order, so a run that errors, say on
 * a timeout, never hides a later run's type errors; it is "" when every run passed.
 */
export function listOutcome<Run extends CommandRun>(runs: readonly [Run, ...Run[]]): { decisive: Run; report: string } {
  const reports = runs.map(failureReport);
  return { decisive: runs[reports.findIndex(Boolean)] ?? runs[runs.length - 1], report: reports.join("") };
}
