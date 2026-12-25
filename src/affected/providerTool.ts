import { type ExecHost, type ExecOptions, exec } from "../exec.ts";
import type { ToolRun } from "../runTool.ts";
import { countLeftOut, type Environment, toolEnvironment } from "../toolEnv.ts";

export type ProviderToolCaller = {
  root: string;
  host?: ExecHost;
  env?: Environment;
  declaredEnv?: readonly string[];
};

export async function runProviderTool(
  argv: readonly string[],
  { root, host, env: caller, declaredEnv }: ProviderToolCaller,
  { set, ...limits }: Pick<ExecOptions, "input" | "timeoutMs" | "maxBytes"> & { set?: Environment } = {},
): Promise<ToolRun> {
  const env = toolEnvironment(root, caller, { declared: declaredEnv, set });
  const result = await exec(argv, { cwd: root, env, ...limits }, host);
  return { ...result, leftOut: countLeftOut(caller, env) };
}
