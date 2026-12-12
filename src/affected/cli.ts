/**
 * Read-only `superman affected [--base <ref>] [--staged] [--json]` CLI command
 * (spec §5.2, §5.7). Emits the exact same `AffectedReceiptBlock` written to
 * gate receipts.
 */
import { typecheckArgvs } from "../config.ts";
import type { ExecHost } from "../exec.ts";
import { line } from "../line.ts";
import { sorted } from "../receipt.ts";
import { loadRepoConfig } from "../repoConfig.ts";
import { computeAffectedForRepo } from "./model.ts";
import type { AffectedProvider, AffectedReceiptBlock } from "./types.ts";

export type AffectedCommandOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  providers?: readonly AffectedProvider[];
};

export type AffectedCommandResult = {
  code: 0 | 2;
  stdout: string;
  stderr: string;
};

type ParsedAffectedFlags = {
  base?: string;
  staged: boolean;
  json: boolean;
};

const AFFECTED_USAGE = "usage: superman affected [--base <ref>] [--staged] [--json]\n";

function applyFlagToken(state: ParsedAffectedFlags, token: string): "ok" | "need-base" | "bad" {
  if (token === "--base") return state.base === undefined ? "need-base" : "bad";
  if (token === "--staged") {
    if (state.staged) return "bad";
    state.staged = true;
    return "ok";
  }
  if (token === "--json") {
    if (state.json) return "bad";
    state.json = true;
    return "ok";
  }
  return "bad";
}

function parseAffectedFlags(args: readonly string[]): ParsedAffectedFlags | undefined {
  const state: ParsedAffectedFlags = { staged: false, json: false };
  let expectingBase = false;
  for (const token of args) {
    if (expectingBase) {
      if (!token || token.startsWith("-")) return undefined;
      state.base = token;
      expectingBase = false;
      continue;
    }
    const status = applyFlagToken(state, token);
    if (status === "bad") return undefined;
    expectingBase = status === "need-base";
  }
  if (expectingBase || (state.staged && state.base !== undefined)) return undefined;
  return state;
}

function formatHumanSummary(model: AffectedReceiptBlock): string {
  const lines: string[] = [
    `affected: mode=${model.mode} base=${model.base} head=${model.head}`,
    `changedFiles (${model.changedFiles.length}):`,
  ];
  for (const file of model.changedFiles) {
    const suffix = file.oldPath ? ` (from ${file.oldPath})` : "";
    lines.push(`  ${file.status} ${file.path}${suffix}`);
  }
  if (model.forceFull) {
    const fileNote = model.forceFull.file ? ` file=${model.forceFull.file}` : "";
    lines.push(`forceFull: group=${model.forceFull.group}${fileNote} (${model.forceFull.reason})`);
  }
  lines.push(`targets (${model.targets.length}):`);
  for (const target of model.targets) {
    lines.push(`  ${target.id} [${target.provider}]`);
    for (const reason of target.reasons) lines.push(`    reason: ${reason}`);
  }
  if (model.typecheckFallback) {
    const commands = typecheckArgvs(model.typecheckFallback.command).map((argv) => argv.join(" "));
    lines.push(`typecheckFallback: ${commands.join("; ")} (${model.typecheckFallback.reason})`);
  }
  return `${lines.join("\n")}\n`;
}

/** Executes read-only `superman affected [--base <ref>] [--staged] [--json]`. */
export async function runAffectedCommand(
  args: readonly string[],
  options: AffectedCommandOptions,
): Promise<AffectedCommandResult> {
  const flags = parseAffectedFlags(args);
  if (!flags) return { code: 2, stdout: "", stderr: AFFECTED_USAGE };

  const target = { host: options.host, env: options.env };
  const repo = await loadRepoConfig(options.cwd, target, "affected");
  if (!repo.ok) return { code: 2, stdout: "", stderr: repo.stderr };

  const computed = await computeAffectedForRepo({
    root: repo.root,
    config: repo.config,
    stage: "affected",
    affectedRequested: true,
    staged: flags.staged,
    baseRef: flags.base,
    providers: options.providers,
    host: options.host,
    env: options.env,
  });
  if (!computed.ok) return { code: 2, stdout: "", stderr: line("affected: ", computed.error) };

  const stdout = flags.json
    ? `${JSON.stringify(sorted(computed.model), null, 2)}\n`
    : formatHumanSummary(computed.model);
  return { code: 0, stdout, stderr: "" };
}
