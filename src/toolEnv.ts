import { join } from "node:path";

/**
 * The child environment for a reviewed tool: the caller's environment with
 * the repository's `node_modules/.bin` first on PATH and `TSRS_FAST`
 * removed. Both the gate and the hook adapter use this one helper so a tool
 * sees the same environment whichever entrypoint ran it.
 */
export function toolEnvironment(
  root: string,
  extra: Record<string, string | undefined> | undefined,
): Record<string, string | undefined> {
  const source = extra ?? process.env;
  const path = source.PATH ?? "";
  const local = join(root, "node_modules", ".bin");
  return {
    ...source,
    PATH: path ? `${local}:${path}` : local,
    TSRS_FAST: undefined,
  };
}
