import type { TypecheckCommands } from "./config.ts";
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

/**
 * Runs a typecheck list one command at a time, never two at once, and runs every command even after one fails,
 * so the caller can report every failing command. G2, pre-commit and the G9 replay all run a list through it.
 */
export async function runInTurn<Run>(
  commands: TypecheckCommands,
  run: (argv: readonly string[]) => Promise<Run>,
): Promise<[Run, ...Run[]]> {
  const [first, ...rest] = commands;
  const runs: [Run, ...Run[]] = [await run(first)];
  for (const argv of rest) runs.push(await run(argv));
  return runs;
}
