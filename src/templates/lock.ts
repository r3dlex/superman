import { CODEGRAPH_PIN } from "../codegraph.ts";
import { DENO_VERSION } from "./runtime.ts";

/**
 * The initial reviewed lock. It records the exact pins the bootstrap already
 * uses; it contains no per-file skill hashes until `skills sync` runs.
 */
export function lockTemplate(options?: { codegraph?: boolean }): string {
  const tools: Record<string, string> = {
    deno: DENO_VERSION,
    archgate: "0.61.0",
    tsrs: "0.20.1-ts7.1.0-beta",
    biome: "2.6.4",
    trivy: "0.76.1",
    lefthook: "2.2.2",
    ...(options?.codegraph ? { codegraph: CODEGRAPH_PIN.version } : {}),
    node: "26",
    pnpm: "12.16.1",
  };
  const lock = {
    version: 1,
    pocock: {
      repo: "mattpocock/skills",
      sha: "59db609eb1e18aaf59b63284d0e52255aff0c63c",
      files: {},
    },
    overlay: {
      repo: "r3dlex/superman",
      version: "0.1.0",
      files: {},
    },
    tools,
  };
  return `${JSON.stringify(lock, null, 2)}\n`;
}
