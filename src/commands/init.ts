import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalJson } from "../canonicalJson.ts";
import { unifiedDiff } from "../diff.ts";
import { type ExecHost, exec } from "../exec.ts";
import { configValue, isLinkedWorktree } from "../git.ts";
import { HOOK_MANAGER_PATHS } from "../lefthookPaths.ts";
import { npmrcTemplate, provisionArgv, provisioningErrors } from "../provision.ts";
import { codeownersTemplate, mergeAgents } from "../templates/agents.ts";
import { CI_WORKFLOW, type CiProfile, ciProfileErrors, ciTemplate, requiredChecks } from "../templates/ci.ts";
import { type ConfigOptions, configTemplate, type RepoKind } from "../templates/config.ts";
import { isLogin, parseAppId } from "../templates/identity.ts";
import { lefthookTemplate } from "../templates/lefthook.ts";
import { lockTemplate } from "../templates/lock.ts";
import { DENO_VERSION, denoConfigTemplate, hookTemplate, runtimeTemplate } from "../templates/runtime.ts";

export type InitResult = { code: 0 | 1 | 2; stdout: string; stderr: string };
export type InitOptions = { host?: ExecHost };

const USAGE =
  "usage: superman init --ci-profile <path> --approver <login> --app-slug <slug> [--force] [--repo-kind ts|polyglot] [--why-adrs <path>] [--glossary <path>]\n";

type Flags = {
  force: boolean;
  repoKind: RepoKind;
  whyAdrs?: string;
  glossary?: string;
  ciProfile?: string;
  approver?: string;
  appSlug?: string;
};

type Generated = {
  file: string;
  text: string;
  mode?: number;
  /** A polyglot config's gate argv belongs to the user; init never owns it. */
  userOwnedGates?: boolean;
  diffOnConflict?: boolean;
  /** The hook compares this file's bytes, so init does too, not its JSON meaning. */
  exact?: boolean;
};

/** The reviewed wrapper's one static job and no file/argument placeholders. */
const HOOKS_PATH = ".superman/hooks";

/** The flags that take one non-empty path or name. */
const VALUE_FLAGS = new Map<string, "whyAdrs" | "glossary" | "ciProfile" | "approver" | "appSlug">([
  ["--why-adrs", "whyAdrs"],
  ["--glossary", "glossary"],
  ["--ci-profile", "ciProfile"],
  ["--approver", "approver"],
  ["--app-slug", "appSlug"],
]);

function parse(args: readonly string[]): Flags | undefined {
  const flags: Flags = { force: false, repoKind: "ts" };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const key = VALUE_FLAGS.get(arg);
    if (arg === "--force") flags.force = true;
    else if (arg === "--repo-kind") {
      const value = args[++index];
      if (value !== "ts" && value !== "polyglot") return undefined;
      flags.repoKind = value;
    } else if (key === undefined) return undefined;
    else {
      const value = args[++index];
      if (!value) return undefined;
      flags[key] = value;
    }
  }
  return flags;
}

function lockTools(): Record<string, string> {
  const tools = (JSON.parse(lockTemplate()) as { tools: Record<string, string> }).tools;
  return { ...tools, deno: DENO_VERSION };
}

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function sameText(file: string, existing: string | undefined, generated: Generated): boolean {
  if (existing === undefined) return false;
  if (generated.exact || !file.endsWith(".json")) return existing === generated.text;
  try {
    const left = JSON.parse(existing) as Record<string, unknown>;
    const right = JSON.parse(generated.text) as Record<string, unknown>;
    if (generated.userOwnedGates) left.gates = right.gates;
    return canonicalJson(left) === canonicalJson(right);
  } catch {
    return false;
  }
}

function forceText(existing: string | undefined, generated: Generated): string {
  if (!generated.userOwnedGates || existing === undefined) return generated.text;
  try {
    const current = JSON.parse(existing) as Record<string, unknown>;
    const next = JSON.parse(generated.text) as Record<string, unknown>;
    next.gates = current.gates;
    return `${JSON.stringify(next, null, 2)}\n`;
  } catch {
    return generated.text;
  }
}

type Identity = { appId: number; approver: string; appSlug: string };

function generatedFiles(flags: Flags, agents: string, profile: CiProfile, identity: Identity): Generated[] {
  const configOptions: ConfigOptions = {
    ...identity,
    repo: profile.repository,
    requiredChecks: requiredChecks(profile),
    repoKind: flags.repoKind,
    ...(flags.whyAdrs === undefined ? {} : { whyAdrs: flags.whyAdrs }),
    ...(flags.glossary === undefined ? {} : { glossary: flags.glossary }),
  };
  return [
    {
      file: "superman.config.json",
      text: configTemplate(configOptions),
      userOwnedGates: flags.repoKind === "polyglot",
    },
    { file: "superman.lock.json", text: lockTemplate() },
    { file: "lefthook.yml", text: lefthookTemplate() },
    { file: ".superman/runtime.json", text: runtimeTemplate() },
    { file: ".superman/deno.json", text: denoConfigTemplate(), exact: true },
    { file: ".superman/hooks/pre-commit", text: hookTemplate(), mode: 0o755 },
    { file: "AGENTS.md", text: agents, diffOnConflict: true },
    { file: "CODEOWNERS", text: codeownersTemplate(identity.approver) },
    { file: ".npmrc", text: npmrcTemplate() },
    { file: CI_WORKFLOW, text: ciTemplate(profile) },
  ];
}

type Inputs = { ciProfile: string; approver: string; appSlug: string };

/**
 * The adopting repository's own inputs, one refusal at a time. The
 * repository comes from the CI profile, which also yields the required
 * checks; nothing falls back to a built-in identity.
 */
function requiredInputs({ ciProfile, approver, appSlug }: Flags): Inputs | string {
  if (ciProfile === undefined) return "init: --ci-profile <path> is required";
  if (approver === undefined) return "init: --approver <login> is required";
  if (appSlug === undefined) return "init: --app-slug <slug> is required";
  if (!isLogin(approver)) return `init: --approver is not a GitHub login: ${approver}`;
  if (!isLogin(appSlug)) return `init: --app-slug is not a GitHub App slug: ${appSlug}`;
  return { ciProfile, approver, appSlug };
}

function profileErrors(path: string): { errors: string[]; profile?: CiProfile } {
  const text = read(path);
  if (text === undefined) return { errors: [`init: cannot read ci profile: ${path}`] };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { errors: [`init: ci profile is not JSON: ${path}`] };
  }
  const errors = ciProfileErrors(value, lockTools());
  return errors.length
    ? { errors: errors.map((error) => `init: ${error}`) }
    : { errors: [], profile: value as CiProfile };
}

/**
 * `--git-path hooks` is the directory Git runs hooks from: the shared common
 * dir in a linked worktree, or `core.hooksPath` when set. Superman's own
 * hooksPath is not a conflict; any other pre-commit there is.
 */
async function conflictingHookManager(root: string, host?: ExecHost): Promise<string | undefined> {
  for (const manager of HOOK_MANAGER_PATHS) if (existsSync(join(root, manager))) return manager;
  const hooks = await exec(["git", "rev-parse", "--git-path", "hooks"], { cwd: root, env: { ...process.env } }, host);
  if (!hooks.error && hooks.status === 0) {
    const directory = resolve(root, hooks.stdout.trim());
    if (directory === resolve(root, HOOKS_PATH)) return undefined;
    const native = join(directory, "pre-commit");
    if (existsSync(native)) return native;
  }
  return undefined;
}

async function hooksPathConflict(cwd: string, host?: ExecHost): Promise<string | undefined> {
  const global = await configValue(cwd, "core.hooksPath", "--global", host);
  if (global !== undefined && global !== HOOKS_PATH)
    return `init: global core.hooksPath is ${global}; refusing to change it`;
  const local = await configValue(cwd, "core.hooksPath", "--local", host);
  if (local !== undefined && local !== HOOKS_PATH) {
    return `init: core.hooksPath is ${local}; refusing to replace another hook manager`;
  }
  const worktree = await configValue(cwd, "core.hooksPath", "--worktree", host);
  if (worktree !== undefined && worktree !== HOOKS_PATH) {
    return `init: worktree core.hooksPath is ${worktree}; refusing to replace another hook manager`;
  }
  return undefined;
}

async function enableHooks(cwd: string, host?: ExecHost): Promise<string | undefined> {
  const local = await configValue(cwd, "core.hooksPath", "--local", host);
  if (local === HOOKS_PATH) return undefined;
  const worktree = await configValue(cwd, "core.hooksPath", "--worktree", host);
  if (worktree === HOOKS_PATH) return undefined;
  if (worktree !== undefined) {
    return "init: cannot set the repo-local core.hooksPath; a worktree-scoped value takes precedence\n";
  }
  if (await isLinkedWorktree(cwd, host)) {
    return "init: linked worktree: the shared core.hooksPath is left unchanged, so the pre-commit hook is not enabled; run init in the main worktree\n";
  }
  const result = await exec(
    ["git", "config", "--local", "core.hooksPath", HOOKS_PATH],
    { cwd, env: { ...process.env } },
    host,
  );
  if (result.error || result.status !== 0) return "init: cannot set the repo-local core.hooksPath\n";
  return undefined;
}

/** One line per existing generated file that differs, then the diffs init shows. */
function conflictReport(root: string, files: Generated[]): string | undefined {
  const conflicts: string[] = [];
  const diffs: string[] = [];
  for (const generated of files) {
    const existing = read(join(root, generated.file));
    if (existing === undefined || sameText(generated.file, existing, generated)) continue;
    conflicts.push(`init: ${generated.file} differs; rerun with --force\n`);
    if (generated.diffOnConflict) diffs.push(unifiedDiff(generated.file, existing, generated.text));
  }
  return conflicts.length ? `${conflicts.join("")}${diffs.join("")}` : undefined;
}

/** Write each file whose bytes change; the hook asset is made executable. */
function writeFiles(root: string, files: Generated[], force: boolean): string | undefined {
  for (const generated of files) {
    const path = join(root, generated.file);
    const existing = read(path);
    if (sameText(generated.file, existing, generated) && !force) continue;
    const text = force ? forceText(existing, generated) : generated.text;
    if (existing === text) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, "utf8");
    if (generated.mode !== undefined) {
      // `writeFileSync` keeps an existing file's mode; a fresh hook must be
      // executable so Git can run it as the controlled adapter.
      try {
        chmodSync(path, generated.mode);
      } catch {
        return `init: cannot make ${generated.file} executable\n`;
      }
    }
  }
  return undefined;
}

/**
 * Write the reviewed files, then set only the safe repo-local hooksPath.
 * `--force` rewrites generated files; it is never translated into a native
 * Lefthook install, reset, stage or stash.
 */
export async function init(cwd: string, args: readonly string[], options: InitOptions = {}): Promise<InitResult> {
  const flags = parse(args);
  if (!flags) return { code: 2, stdout: "", stderr: USAGE };
  const inputs = requiredInputs(flags);
  if (typeof inputs === "string") return { code: 1, stdout: "", stderr: `${inputs}\n` };
  const appId = parseAppId(process.env.SUPERMAN_APP_ID);
  if (appId === undefined) {
    return { code: 2, stdout: "", stderr: "init: SUPERMAN_APP_ID must be a positive integer\n" };
  }
  const top = await exec(["git", "rev-parse", "--show-toplevel"], { cwd, env: { ...process.env } }, options.host);
  if (top.error || top.status !== 0) return { code: 2, stdout: "", stderr: "init: not a Git repository\n" };
  const root = top.stdout.trim();
  if (!root || /[\r\n]/u.test(root)) {
    return { code: 2, stdout: "", stderr: "init: the repository root is empty or contains a line break\n" };
  }

  // The reviewed provisioning command is validated here, before any file is
  // written: a lifecycle script, a native installer or `LEFTHOOK=0` alone is
  // not a safe install.
  const provisioning = provisioningErrors(provisionArgv(), npmrcTemplate(), process.env);
  if (provisioning.length) return { code: 2, stdout: "", stderr: `${provisioning.join("\n")}\n` };

  const manager = await conflictingHookManager(root, options.host);
  if (manager) return { code: 1, stdout: "", stderr: `init: conflicting hook manager: ${manager}\n` };
  const pathConflict = await hooksPathConflict(root, options.host);
  if (pathConflict) return { code: 1, stdout: "", stderr: `${pathConflict}\n` };

  const loaded = profileErrors(resolve(cwd, inputs.ciProfile));
  if (!loaded.profile) return { code: 2, stdout: "", stderr: `${loaded.errors.join("\n")}\n` };

  const agents = mergeAgents(read(join(root, "AGENTS.md")));
  if (agents === undefined) {
    return {
      code: 1,
      stdout: "",
      stderr: "init: AGENTS.md has <!-- superman:start --> without a later <!-- superman:end -->; fix the markers\n",
    };
  }
  const files = generatedFiles(flags, agents, loaded.profile, {
    appId,
    approver: inputs.approver,
    appSlug: inputs.appSlug,
  });
  if (!flags.force) {
    const refused = conflictReport(root, files);
    if (refused) return { code: 1, stdout: "", stderr: refused };
  }
  const unwritable = writeFiles(root, files, flags.force);
  if (unwritable) return { code: 2, stdout: "", stderr: unwritable };

  // Files written with the hook left off is not "ok": the commit path is not the reviewed one.
  const hooksOff = await enableHooks(root, options.host);
  if (hooksOff) return { code: 1, stdout: "", stderr: hooksOff };
  return { code: 0, stdout: "init: ok\n", stderr: "" };
}
