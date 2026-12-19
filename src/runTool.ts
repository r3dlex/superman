import { type ExecHost, type ExecResult, runOwned } from "./exec.ts";
import { toolEnvironment } from "./toolEnv.ts";

export type ToolRunOptions = {
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  maxBytes?: number;
};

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
