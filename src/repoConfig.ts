import { asConfig, formatConfigError, loadConfig, type SupermanConfig } from "./config.ts";
import type { ExecHost } from "./exec.ts";
import { repoRoot } from "./git.ts";

export type RepoConfig = { ok: true; root: string; config: SupermanConfig } | { ok: false; stderr: string };

/**
 * Resolve the repository root, then load and validate the reviewed config
 * from that root. A nested caller cwd therefore reads the same config as the
 * root, and a failure is one deterministic set of lines.
 */
export async function loadRepoConfig(cwd: string, host: ExecHost | undefined, label: string): Promise<RepoConfig> {
  const root = await repoRoot(cwd, host);
  if (root === undefined) return { ok: false, stderr: `${label}: not a Git repository\n` };
  const loaded = loadConfig(root);
  if (loaded.errors.length) {
    return { ok: false, stderr: `${loaded.errors.map(formatConfigError).join("\n")}\n` };
  }
  return { ok: true, root, config: asConfig(loaded.config) };
}
