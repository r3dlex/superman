import { readFileSync } from "node:fs";

/**
 * The reviewed runtime launch/config/capability/input inventory. It names the
 * accepted stable pin, the ambient-discovery flags, the capability classes
 * and the exact inputs the hook may read. It is a protected generated file:
 * an unreviewed version or profile cannot be selected by editing a flag at
 * hook time.
 */
export const DENO_VERSION = "2.9.8";
export const DENO_CHANNEL = "stable";

export function runtimeTemplate(): string {
  const runtime = {
    version: 1,
    deno: {
      version: DENO_VERSION,
      channel: DENO_CHANNEL,
      executable: "deno",
    },
    launch: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
    permissions: {
      read: ["."],
      write: [".git/superman"],
      env: true,
      run: ["superman", "lefthook"],
    },
    config: ".superman/deno.json",
    inputs: [
      ".superman/deno.json",
      ".superman/hooks/pre-commit",
      ".superman/runtime.json",
      "lefthook.yml",
      "superman.config.json",
      "superman.lock.json",
    ],
  };
  return `${JSON.stringify(runtime, null, 2)}\n`;
}

/**
 * The owned runtime configuration. The launch passes `--no-config`, so ambient
 * discovery is already off; this file is the explicit build/check input, not
 * an ambient import map. It declares no third-party import.
 */
export function denoConfigTemplate(): string {
  const config = {
    compilerOptions: {
      strict: true,
    },
    imports: {},
    lock: false,
    nodeModulesDir: "none",
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * The portable hook asset. It is a runtime entry, not a Node fallback: a user
 * of the compiled CLI still provisions the accepted runtime for this file. It
 * spawns exactly one reviewed argv, with no shell, and hands the hook to the
 * product adapter, which validates the runtime/Lefthook profile before
 * delegating. The asset lives outside the `.ts` graph because it is generated
 * text, not a module the product executes in-process.
 */
export function hookTemplate(): string {
  return readFileSync(new URL("./hook.pre-commit.txt", import.meta.url), "utf8");
}
