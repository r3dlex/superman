import { CODEGRAPH_PIN } from "../codegraph.ts";
import { DENO_VERSION } from "./runtime.ts";

/**
 * The initial reviewed lock. It records the exact pins the bootstrap already
 * uses; it contains no per-file skill hashes until `skills sync` runs.
 */
export function lockTemplate(options?: { codegraph?: boolean; cargoMutantsVersion?: string }): string {
  const tools: Record<string, string> = {
    deno: DENO_VERSION,
    archgate: "0.63.0",
    tsrs: "7.1.0-rc.4",
    biome: "2.6.11",
    trivy: "0.77.0",
    lefthook: "2.3.2",
    ...(options?.codegraph ? { codegraph: CODEGRAPH_PIN.version } : {}),
    ...(options?.cargoMutantsVersion ? { "cargo-mutants": options.cargoMutantsVersion } : {}),
    node: "26",
    pnpm: "12.29.0",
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
