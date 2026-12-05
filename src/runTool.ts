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
