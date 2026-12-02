/**
 * The controlled hook adapter. The generated Git hook is an accepted-runtime entry that
 * calls `superman hook pre-commit`; this module validates the actual runtime,
 * the reviewed inventory, the pinned Lefthook executable and its *effective*
 * config, then delegates exactly one static argv:
 *
 *   lefthook run pre-commit --no-auto-install --no-stage-fixed
 *
 * Lefthook executes even that static `run` through `sh -c`. That is the
 * bounded external-wrapper exception in §5.6, not permission for shell gate
 * commands: the gate itself is argv-only and Superman owns staged selection.
 * The adapter never installs, syncs, stages, stashes or rewrites Git config.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalJson } from "../canonicalJson.ts";
import { type ExecHost, type ExecResult, hostRuntimeVersion, runOwned } from "../exec.ts";
import { headSha, receiptDirectory } from "../git.ts";
import { DISCOVERED_LEFTHOOK_PATHS } from "../lefthookPaths.ts";
import { line } from "../line.ts";
import { sorted } from "../receipt.ts";
import { loadRepoConfig } from "../repoConfig.ts";
import { readSchema, validateSchema } from "../schema.ts";
import { LEFTHOOK_VERSION, lefthookEffective, lefthookTemplate } from "../templates/lefthook.ts";
import { DENO_CHANNEL, DENO_VERSION, denoConfigTemplate, hookTemplate } from "../templates/runtime.ts";
import { toolEnvironment } from "../toolEnv.ts";

export type HookOptions = {
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  runtime?: { denoVersion?: string; channel?: string };
  timeoutMs?: number;
  maxBytes?: number;
  now?: () => Date;
};

export type HookResult = { code: 0 | 1 | 2; stdout: string; stderr: string };

const RUN_ARGV = ["lefthook", "run", "pre-commit", "--no-auto-install", "--no-stage-fixed"] as const;
const FORBIDDEN_ENV = [
  "LEFTHOOK",
  "LEFTHOOK_CONFIG",
  "LEFTHOOK_EXCLUDE",
  "LEFTHOOK_FILES",
  "LEFTHOOK_TAGS",
  "LEFTHOOK_JOBS",
  "LEFTHOOK_FORCE",
  "LEFTHOOK_ALL_FILES",
  "LEFTHOOK_STAGE_FIXED",
] as const;
type RuntimeInventory = {
  version: 1;
  deno: { version: string; channel: string; executable: string };
  launch: string[];
  permissions: { read?: string[]; write?: string[]; env?: boolean; run?: string[] };
  config: string;
  inputs: string[];
};

function actualRuntime(options: HookOptions): { denoVersion?: string; channel?: string } {
  if (options.runtime) return options.runtime;
  return { denoVersion: hostRuntimeVersion() };
}

function runtimeErrors(cwd: string, actual: { denoVersion?: string; channel?: string }): string[] {
  let text: string;
  try {
    text = readFileSync(join(cwd, ".superman", "runtime.json"), "utf8");
  } catch {
    return ["hook pre-commit: .superman/runtime.json is missing"];
  }
  let inventory: RuntimeInventory;
  try {
    inventory = JSON.parse(text) as RuntimeInventory;
  } catch {
    return ["hook pre-commit: .superman/runtime.json is not JSON"];
  }
  const errors: string[] = [];
  if (inventory.version !== 1) errors.push("hook pre-commit: unsupported runtime inventory version");
  if (inventory.deno?.version !== DENO_VERSION) {
    errors.push(
      `hook pre-commit: runtime inventory selects ${String(inventory.deno?.version)}, not the reviewed ${DENO_VERSION}`,
    );
  }
  if (inventory.deno?.channel !== DENO_CHANNEL)
    errors.push("hook pre-commit: runtime inventory is not the stable channel");
  if (actual.denoVersion === undefined) errors.push("hook pre-commit: actual runtime is not available");
  else if (actual.denoVersion !== inventory.deno?.version) {
    errors.push(
      `hook pre-commit: actual runtime ${actual.denoVersion} is not the reviewed ${String(inventory.deno?.version)}`,
    );
  }
  const launch = inventory.launch ?? [];
  const expected = ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"];
  if (JSON.stringify(launch) !== JSON.stringify(expected)) {
    errors.push("hook pre-commit: launch flags differ from the reviewed profile");
  }
  const grants = [
    ...(inventory.permissions?.read ?? []),
    ...(inventory.permissions?.write ?? []),
    ...(inventory.permissions?.run ?? []),
  ];
  if (grants.some((grant) => grant === "-A" || grant === "--allow-all")) {
    errors.push("hook pre-commit: a blanket permission grant is not a reviewed profile");
  }
  if (inventory.config !== ".superman/deno.json")
    errors.push("hook pre-commit: the owned runtime config is not the reviewed input");
  try {
    if (readFileSync(join(cwd, ".superman", "deno.json"), "utf8") !== denoConfigTemplate()) {
      errors.push("hook pre-commit: the owned runtime config differs from the reviewed input");
    }
  } catch {
    errors.push("hook pre-commit: the owned runtime config is missing");
  }
  try {
    if (readFileSync(join(cwd, ".superman", "hooks", "pre-commit"), "utf8") !== hookTemplate()) {
      errors.push("hook pre-commit: the hook adapter differs from the reviewed asset");
    }
  } catch {
    errors.push("hook pre-commit: the hook adapter is missing");
  }
  for (const input of [".superman/hooks/pre-commit", "lefthook.yml", "superman.config.json", "superman.lock.json"]) {
    if (!(inventory.inputs ?? []).includes(input))
      errors.push(`hook pre-commit: runtime inventory does not name ${input}`);
  }
  return errors;
}

function environmentErrors(env: Record<string, string | undefined>): string[] {
  return FORBIDDEN_ENV.filter((key) => env[key] !== undefined).map(
    (key) => `hook pre-commit: ${key} is a bypass override; refusing to run`,
  );
}

function configErrors(cwd: string): string[] {
  const errors: string[] = [];
  for (const name of DISCOVERED_LEFTHOOK_PATHS) {
    if (existsSync(join(cwd, name))) errors.push(`hook pre-commit: unexpected discovered config: ${name}`);
  }
  const reviewed = join(cwd, "lefthook.yml");
  if (!existsSync(reviewed)) return [...errors, "hook pre-commit: lefthook.yml is missing"];
  const text = readFileSync(reviewed, "utf8");
  if (text !== lefthookTemplate()) {
    errors.push("hook pre-commit: lefthook.yml differs from the reviewed wrapper");
  }
  return errors;
}

async function tool(
  root: string,
  argv: readonly string[],
  options: HookOptions,
  timeoutMs = 30_000,
): Promise<ExecResult> {
  return runOwned(
    argv,
    {
      cwd: root,
      env: toolEnvironment(root, options.env),
      timeoutMs: options.timeoutMs ?? timeoutMs,
      maxBytes: options.maxBytes ?? 16 * 1024 * 1024,
    },
    options.host,
  );
}

type GateReceipt = { state: "ok"; exitCode: number } | { state: "missing" | "invalid" };

/**
 * The gate receipt this run produced. Names sort by HEAD sha, not time, so a
 * name cannot bind a receipt to a run: only a receipt whose `startedAt` is at
 * or after this run's start counts, and two such receipts are ambiguous.
 */
async function runGateReceipt(cwd: string, runStartedAt: string, host?: ExecHost): Promise<GateReceipt> {
  const directory = await receiptDirectory(cwd, host);
  if (directory === undefined) return { state: "missing" };
  const resolved = resolve(cwd, directory);
  if (!existsSync(resolved)) return { state: "missing" };
  const names = readdirSync(resolved).filter((name) => name.startsWith("gate.pre-commit-") && name.endsWith(".json"));
  const fresh: { exitCode?: unknown }[] = [];
  for (const name of names) {
    let receipt: { exitCode?: unknown; startedAt?: unknown };
    try {
      receipt = JSON.parse(readFileSync(join(resolved, name), "utf8")) as typeof receipt;
    } catch {
      continue; // an unreadable receipt cannot be placed in time, so it vouches for no run
    }
    if (typeof receipt.startedAt === "string" && receipt.startedAt >= runStartedAt) fresh.push(receipt);
  }
  if (fresh.length !== 1) return { state: fresh.length ? "invalid" : "missing" };
  const exitCode = fresh[0]?.exitCode;
  return typeof exitCode === "number" ? { state: "ok", exitCode } : { state: "invalid" };
}

async function writeHookReceipt(
  cwd: string,
  supermanExit: number | undefined,
  lefthookExit: number | null,
  startedAt: string,
  durationMs: number,
  host?: ExecHost,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const directory = await receiptDirectory(cwd, host);
  if (directory === undefined) return { ok: false, message: "hook pre-commit: cannot resolve the receipt directory" };
  const resolved = resolve(cwd, directory);
  const head = (await headSha(cwd, host)) ?? "unborn";
  const unique = Math.random().toString(36).slice(2, 8);
  const name = `hook.pre-commit-${head}-${startedAt.replace(/[:.]/gu, "-")}-${process.pid}-${unique}.json`;
  const receipt = {
    schema: "superman.hook/1",
    kind: "hook.pre-commit",
    supermanExit: supermanExit ?? null,
    lefthookExit,
    startedAt,
    durationMs,
  };
  const errors = validateSchema(receipt, readSchema("hook"));
  if (errors.length)
    return { ok: false, message: `hook pre-commit: the receipt is not schema-valid: ${errors[0]?.pointer}` };
  try {
    mkdirSync(resolved, { recursive: true });
    writeFileSync(join(resolved, name), `${JSON.stringify(sorted(receipt), null, 2)}\n`, "utf8");
    return { ok: true };
  } catch (error) {
    return { ok: false, message: `hook pre-commit: cannot write the receipt: ${(error as Error).message}` };
  }
}

/**
 * Validate, then delegate one static job. A missing/wrong tool, an unexpected
 * config, an environment bypass or a mismatched effective config is exit 2
 * before Lefthook runs. A gate failure is exit 1 because Git hooks cannot
 * carry more; the hook receipt keeps Superman's own 1 or 2.
 */
export async function hookPreCommit(
  cwd: string,
  args: readonly string[] = [],
  options: HookOptions = {},
): Promise<HookResult> {
  const startedAt = (options.now ?? (() => new Date()))().toISOString();
  const started = Date.now();
  if (args.length) return { code: 2, stdout: "", stderr: line("hook pre-commit: unexpected arguments") };
  const repo = await loadRepoConfig(cwd, options.host, "hook pre-commit");
  if (!repo.ok) return { code: 2, stdout: "", stderr: repo.stderr };
  const { root } = repo;
  const refuse = async (stderr: string): Promise<HookResult> => {
    // A fail-closed pre-run refusal still leaves the diagnostic hook receipt.
    await writeHookReceipt(root, 2, null, startedAt, Date.now() - started, options.host);
    return { code: 2, stdout: "", stderr };
  };

  const errors = [
    ...runtimeErrors(root, actualRuntime(options)),
    ...environmentErrors(options.env ?? process.env),
    ...configErrors(root),
  ];
  if (errors.length) return refuse(`${errors.join("\n")}\n`);

  const version = await tool(root, ["lefthook", "version"], options);
  if (version.error || version.status !== 0) {
    return refuse(line(`hook pre-commit: cannot run Lefthook: ${version.error?.message ?? "failed"}`));
  }
  const reported = /\b(\d+\.\d+\.\d+)\b/u.exec(`${version.stdout}${version.stderr}`)?.[1];
  if (reported !== LEFTHOOK_VERSION) {
    return refuse(line(`hook pre-commit: Lefthook ${String(reported)} is not the reviewed ${LEFTHOOK_VERSION}`));
  }

  const dumped = await tool(root, ["lefthook", "dump", "--format", "json"], options);
  if (dumped.error || dumped.status !== 0) {
    return refuse(line("hook pre-commit: cannot read the effective Lefthook config"));
  }
  let effective: unknown;
  try {
    effective = JSON.parse(dumped.stdout);
  } catch {
    return refuse(line("hook pre-commit: the effective Lefthook config is not JSON"));
  }
  if (canonicalJson(effective) !== canonicalJson(lefthookEffective())) {
    return refuse(line("hook pre-commit: the effective Lefthook config is not the reviewed wrapper"));
  }

  const run = await tool(root, RUN_ARGV, options, 600_000);
  if (run.error) {
    return refuse(line(`hook pre-commit: Lefthook could not run: ${run.error.message}`));
  }
  const receipt = await runGateReceipt(root, startedAt, options.host);
  const lefthookExit = run.status;
  const supermanExit = receipt.state === "ok" ? receipt.exitCode : undefined;
  const written = await writeHookReceipt(
    root,
    supermanExit,
    lefthookExit,
    startedAt,
    Date.now() - started,
    options.host,
  );
  if (!written.ok) return { code: 2, stdout: "", stderr: line(written.message) };

  const output = `${run.stdout}${run.stderr}`;
  if (receipt.state !== "ok") {
    return {
      code: 2,
      stdout: output,
      stderr: line("hook pre-commit: no matching Superman receipt; refusing to report a pass"),
    };
  }
  if (lefthookExit === 0 && receipt.exitCode === 0) return { code: 0, stdout: output, stderr: "" };
  if (lefthookExit !== 0 && receipt.exitCode !== 0) return { code: 1, stdout: output, stderr: "" };
  // Lefthook's exit and Superman's receipt disagree: a tool failure, not a pass.
  return {
    code: 2,
    stdout: output,
    stderr: line("hook pre-commit: Lefthook and the Superman receipt disagree; refusing to report a pass"),
  };
}
