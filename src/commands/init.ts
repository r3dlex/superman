import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalJson } from "../canonicalJson.ts";
import {
  buildCodegraphLaunchSpec,
  CODEGRAPH_HOST_CONFIG_PATHS,
  mergeCodegraphGitignore,
  mergeHostMcpConfig,
  validateCodegraphExecutable,
} from "../codegraph.ts";
import { unifiedDiff } from "../diff.ts";
import type { ExecHost } from "../exec.ts";
import { CARGO_MUTANTS_DEFAULT_VERSION, CARGO_MUTANTS_ENGINE_NAME } from "../gates/cargoMutantsEngine.ts";
import { DEFAULT_COMMENT_BASELINE_PATH } from "../gates/commentBaselines.ts";
import {
  isEngineDeclaration,
  type MutationEngineConfigEntry,
  resolveEngineLeg,
  validateMutationEnginesConfig,
} from "../gates/mutationEngine.ts";
import { configValue, type GitOptions, gitPath, isLinkedWorktree, repoRoot, setLocalConfig } from "../git.ts";
import { type Harness, parseHarness } from "../harness.ts";
import { HOOK_MANAGER_PATHS } from "../lefthookPaths.ts";
import { npmrcTemplate, provisionArgv, provisioningErrors } from "../provision.ts";
import { codeownersTemplate, mergeAgents } from "../templates/agents.ts";
import {
  CI_WORKFLOW,
  type CiProfile,
  ciProfileErrors,
  ciTemplate,
  MUTATION_DELEGATIONS_PATH,
  mutationDelegationsTemplate,
  requiredChecks,
} from "../templates/ci.ts";
import { commentBaselineTemplate } from "../templates/comments.ts";
import {
  type ConfigOptions,
  configTemplate,
  isSafeRepoPath,
  normalizeAdrsDir,
  type RepoKind,
} from "../templates/config.ts";
import { gen001AdrTemplate, gen001RulesTemplate } from "../templates/gen001.ts";
import { isLogin, parseAppId } from "../templates/identity.ts";
import { lefthookTemplate } from "../templates/lefthook.ts";
import { lockTemplate } from "../templates/lock.ts";
import { DENO_VERSION, denoConfigTemplate, hookTemplate, runtimeTemplate } from "../templates/runtime.ts";
import { vaultPolicyTemplate, wikiIndexTemplate, wikiLogTemplate } from "../templates/vault.ts";
import {
  findSymlinkSegment,
  VAULT_CANDIDATES_DIR,
  VAULT_POLICY_PATH,
  VAULT_RAW_DIR,
  WIKI_INDEX_PATH,
  WIKI_LOG_PATH,
} from "../vault.ts";

export type InitResult = { code: 0 | 1 | 2; stdout: string; stderr: string };
export type InitOptions = { host?: ExecHost; env?: Record<string, string | undefined> };

const USAGE =
  "usage: superman init --ci-profile <path> --approver <login> --app-slug <slug> [--force] [--repo-kind ts|polyglot] [--why-adrs <path>] [--glossary <path>] [--codegraph-harness claude|codex|opencode] [--codegraph-bin <path>]\n";

type Flags = {
  force: boolean;
  repoKind: RepoKind;
  whyAdrs?: string;
  glossary?: string;
  ciProfile?: string;
  approver?: string;
  appSlug?: string;
  codegraphHarness?: Harness;
  codegraphBin?: string;
};

type Generated = {
  file: string;
  text: string;
  mode?: number;
  /** A polyglot config's gate argv belongs to the user; init never owns it. */
  userOwnedGates?: boolean;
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
    } else if (arg === "--codegraph-harness") {
      const value = parseHarness(args[++index] ?? "");
      if (!value || flags.codegraphHarness !== undefined) return undefined;
      flags.codegraphHarness = value;
    } else if (arg === "--codegraph-bin") {
      const value = args[++index];
      if (!value || flags.codegraphBin !== undefined) return undefined;
      flags.codegraphBin = value;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasUserGates(value: unknown): value is Record<string, unknown> & { gates: unknown } {
  return isRecord(value) && Object.hasOwn(value, "gates") && isRecord(value.gates);
}

function sameText(file: string, existing: string | undefined, generated: Generated): boolean {
  if (existing === undefined) return false;
  if (generated.exact || !file.endsWith(".json")) return existing === generated.text;
  try {
    const left: unknown = JSON.parse(existing);
    const right = JSON.parse(generated.text) as Record<string, unknown>;
    if (!isRecord(left)) return false;
    if (generated.userOwnedGates && hasUserGates(left)) left.gates = right.gates;
    return canonicalJson(left) === canonicalJson(right);
  } catch {
    return false;
  }
}

function forceText(existing: string | undefined, generated: Generated): string {
  if (!generated.userOwnedGates || existing === undefined) return generated.text;
  try {
    const current: unknown = JSON.parse(existing);
    if (!hasUserGates(current)) return generated.text;
    const next = JSON.parse(generated.text) as Record<string, unknown>;
    next.gates = current.gates;
    return `${JSON.stringify(next, null, 2)}\n`;
  } catch {
    return generated.text;
  }
}

type Identity = { appId: number; approver: string; appSlug: string };

function readPolyglotMutationEngines(root: string, profile: CiProfile): MutationEngineConfigEntry[] | undefined {
  if (profile.mutationEngines?.length) return profile.mutationEngines;
  let parsed: unknown;
  try {
    parsed = JSON.parse(read(join(root, "superman.config.json")) as string);
  } catch {}
  const gates = isRecord(parsed) && isRecord(parsed.gates) ? parsed.gates : undefined;
  const mutation = gates && isRecord(gates.mutation) ? gates.mutation : undefined;
  const entries =
    mutation && Array.isArray(mutation.engines) ? (mutation.engines as MutationEngineConfigEntry[]) : undefined;
  if (!entries || validateMutationEnginesConfig(entries).length > 0) return undefined;
  const hasInvalidNonStrykerLeg = entries.some(
    (entry) => isEngineDeclaration(entry) && entry.tool !== "stryker" && resolveEngineLeg(entry) === "all",
  );
  return hasInvalidNonStrykerLeg ? undefined : entries;
}

function readExistingCargoMutantsPin(root: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(read(join(root, "superman.lock.json")) as string);
  } catch {}
  const tools = isRecord(parsed) && isRecord(parsed.tools) ? parsed.tools : undefined;
  const raw = tools?.[CARGO_MUTANTS_ENGINE_NAME];
  return typeof raw === "string" ? raw : undefined;
}

function resolveInitCargoMutantsPin(
  profile: CiProfile,
  mutationEngines: readonly MutationEngineConfigEntry[] | undefined,
  existingPin: string | undefined,
): string | undefined {
  const entry = mutationEngines?.find((item) => isEngineDeclaration(item) && item.tool === CARGO_MUTANTS_ENGINE_NAME);
  if (!entry || !isEngineDeclaration(entry)) return undefined;
  const platform = profile.profiles.find(
    (item) => item.id === resolveEngineLeg(entry),
  ) as CiProfile["profiles"][number];
  return existingPin ?? platform.tools[CARGO_MUTANTS_ENGINE_NAME] ?? CARGO_MUTANTS_DEFAULT_VERSION;
}

function generatedFiles(
  flags: Flags,
  agents: string,
  profile: CiProfile,
  identity: Identity,
  mutationEngines?: readonly MutationEngineConfigEntry[],
  cargoMutantsPin?: string,
): Generated[] {
  const configOptions: ConfigOptions = {
    ...identity,
    repo: profile.repository,
    requiredChecks: requiredChecks(profile, mutationEngines),
    repoKind: flags.repoKind,
    whyAdrs: flags.whyAdrs,
    glossary: flags.glossary,
    mutationEngines,
  };
  const whyAdrs = normalizeAdrsDir(flags.whyAdrs);
  const files: Generated[] = [
    {
      file: "superman.config.json",
      text: configTemplate(configOptions),
      userOwnedGates: flags.repoKind === "polyglot",
    },
    {
      file: "superman.lock.json",
      text: lockTemplate({
        codegraph: flags.codegraphHarness !== undefined,
        cargoMutantsVersion: cargoMutantsPin,
      }),
    },
    { file: ".archgate/adrs/GEN-001-adr-source.md", text: gen001AdrTemplate(whyAdrs) },
    { file: ".archgate/adrs/GEN-001-adr-source.rules.ts", text: gen001RulesTemplate(whyAdrs) },
    { file: DEFAULT_COMMENT_BASELINE_PATH, text: commentBaselineTemplate() },
    { file: "lefthook.yml", text: lefthookTemplate() },
    { file: ".superman/runtime.json", text: runtimeTemplate() },
    { file: ".superman/deno.json", text: denoConfigTemplate(), exact: true },
    { file: ".superman/hooks/pre-commit", text: hookTemplate(), mode: 0o755 },
    { file: VAULT_POLICY_PATH, text: vaultPolicyTemplate(), exact: true },
    { file: `${VAULT_RAW_DIR}/.gitkeep`, text: "" },
    { file: `${VAULT_CANDIDATES_DIR}/.gitkeep`, text: "" },
    { file: WIKI_INDEX_PATH, text: wikiIndexTemplate() },
    { file: WIKI_LOG_PATH, text: wikiLogTemplate() },
    { file: "AGENTS.md", text: agents },
    { file: "CODEOWNERS", text: codeownersTemplate(identity.approver) },
    { file: ".npmrc", text: npmrcTemplate() },
    {
      file: CI_WORKFLOW,
      text: ciTemplate(
        profile,
        mutationEngines,
        cargoMutantsPin ? { [CARGO_MUTANTS_ENGINE_NAME]: cargoMutantsPin } : undefined,
      ),
    },
  ];
  if (mutationEngines?.some(isEngineDeclaration)) {
    files.push({
      file: MUTATION_DELEGATIONS_PATH,
      text: mutationDelegationsTemplate(mutationEngines),
      exact: true,
    });
  }
  return files;
}

type Inputs = { ciProfile: string; approver: string; appSlug: string };

/**
 * The adopting repository's own inputs, one refusal at a time. The
 * repository comes from the CI profile, which also yields the required
 * checks; nothing falls back to a built-in identity.
 */
function requiredInputs({
  ciProfile,
  approver,
  appSlug,
  whyAdrs,
  glossary,
  codegraphHarness,
  codegraphBin,
}: Flags): Inputs | string {
  if (ciProfile === undefined) return "init: --ci-profile <path> is required";
  if (approver === undefined) return "init: --approver <login> is required";
  if (appSlug === undefined) return "init: --app-slug <slug> is required";
  if (!isLogin(approver)) return `init: --approver is not a GitHub login: ${approver}`;
  if (!isLogin(appSlug)) return `init: --app-slug is not a GitHub App slug: ${appSlug}`;
  if (whyAdrs !== undefined && !isSafeRepoPath(whyAdrs)) {
    return `init: --why-adrs must be a safe repo-relative path: ${whyAdrs}`;
  }
  if (glossary !== undefined && !isSafeRepoPath(glossary)) {
    return `init: --glossary must be a safe repo-relative path: ${glossary}`;
  }
  if (codegraphBin !== undefined && codegraphHarness === undefined) {
    return "init: --codegraph-bin requires --codegraph-harness";
  }
  if (codegraphBin !== undefined) {
    const execError = validateCodegraphExecutable(codegraphBin);
    if (execError) return `init: ${execError}`;
  }
  return { ciProfile, approver, appSlug };
}

function codegraphGeneratedFiles(
  root: string,
  harness: Harness,
  executable?: string,
): { ok: true; files: Generated[] } | { ok: false; error: string } {
  const mcpFile = CODEGRAPH_HOST_CONFIG_PATHS[harness];
  const pathsToCheck = harness === "opencode" ? [mcpFile, "opencode.jsonc", ".gitignore"] : [mcpFile, ".gitignore"];
  const linkError = symlinkConflict(root, pathsToCheck);
  if (linkError) return { ok: false, error: linkError };
  if (harness === "opencode" && existsSync(join(root, "opencode.jsonc"))) {
    return {
      ok: false,
      error: "init: opencode.jsonc exists; migrate to opencode.json before enabling CodeGraph MCP\n",
    };
  }
  const existingMcp = read(join(root, mcpFile));
  const spec = buildCodegraphLaunchSpec(root, executable);
  const merged = mergeHostMcpConfig(harness, existingMcp, spec);
  if (!merged.ok) return { ok: false, error: `init: ${merged.error}\n` };
  const gitignore = mergeCodegraphGitignore(read(join(root, ".gitignore")));
  return {
    ok: true,
    files: [
      { file: mcpFile, text: merged.text },
      { file: ".gitignore", text: gitignore.text },
    ],
  };
}

function profileErrors(path: string, existingCargoMutantsPin?: string): { errors: string[]; profile?: CiProfile } {
  const text = read(path);
  if (text === undefined) return { errors: [`init: cannot read ci profile: ${path}`] };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { errors: [`init: ci profile is not JSON: ${path}`] };
  }
  const tools = {
    ...lockTools(),
    ...(existingCargoMutantsPin !== undefined ? { [CARGO_MUTANTS_ENGINE_NAME]: existingCargoMutantsPin } : {}),
  };
  const errors = ciProfileErrors(value, tools);
  return errors.length
    ? { errors: errors.map((error) => `init: ${error}`) }
    : { errors: [], profile: value as CiProfile };
}

/**
 * `--git-path hooks` is the directory Git runs hooks from: the shared common
 * dir in a linked worktree, or `core.hooksPath` when set. Superman's own
 * hooksPath is not a conflict; any other pre-commit there is.
 */
async function conflictingHookManager(root: string, target: GitOptions): Promise<string | undefined> {
  for (const manager of HOOK_MANAGER_PATHS) if (existsSync(join(root, manager))) return manager;
  const hooks = await gitPath(root, "hooks", target);
  if (hooks !== undefined) {
    const directory = resolve(root, hooks);
    if (directory === resolve(root, HOOKS_PATH)) return undefined;
    const native = join(directory, "pre-commit");
    if (existsSync(native)) return native;
  }
  return undefined;
}

async function hooksPathConflict(cwd: string, target: GitOptions): Promise<string | undefined> {
  const global = await configValue(cwd, "core.hooksPath", "--global", target);
  if (global !== undefined && global !== HOOKS_PATH)
    return `init: global core.hooksPath is ${global}; refusing to change it`;
  const local = await configValue(cwd, "core.hooksPath", "--local", target);
  if (local !== undefined && local !== HOOKS_PATH) {
    return `init: core.hooksPath is ${local}; refusing to replace another hook manager`;
  }
  const worktree = await configValue(cwd, "core.hooksPath", "--worktree", target);
  if (worktree !== undefined && worktree !== HOOKS_PATH) {
    return `init: worktree core.hooksPath is ${worktree}; refusing to replace another hook manager`;
  }
  return undefined;
}

async function enableHooks(cwd: string, target: GitOptions): Promise<string | undefined> {
  const local = await configValue(cwd, "core.hooksPath", "--local", target);
  if (local === HOOKS_PATH) return undefined;
  const worktree = await configValue(cwd, "core.hooksPath", "--worktree", target);
  if (worktree === HOOKS_PATH) return undefined;
  if (worktree !== undefined) {
    return "init: cannot set the repo-local core.hooksPath; a worktree-scoped value takes precedence\n";
  }
  if (await isLinkedWorktree(cwd, target)) {
    return "init: linked worktree: the shared core.hooksPath is left unchanged, so the pre-commit hook is not enabled; run init in the main worktree\n";
  }
  if (!(await setLocalConfig(cwd, "core.hooksPath", HOOKS_PATH, target))) {
    return "init: cannot set the repo-local core.hooksPath\n";
  }
  return undefined;
}

function symlinkConflict(root: string, files: readonly string[]): string | undefined {
  for (const file of files) {
    let link: string | undefined;
    try {
      link = findSymlinkSegment(root, file);
    } catch (error) {
      return `init: cannot inspect ${file}: ${(error as Error).message}\n`;
    }
    if (link) return `init: ${link} is a symlink; refusing to follow it\n`;
  }
  return undefined;
}

/** One line per existing generated file that differs, followed by unified diffs. */
function conflictReport(root: string, files: Generated[]): string | undefined {
  const conflicts: string[] = [];
  const diffs: string[] = [];
  for (const generated of files) {
    const existing = read(join(root, generated.file));
    if (existing === undefined || sameText(generated.file, existing, generated)) continue;
    conflicts.push(`init: ${generated.file} differs; rerun with --force\n`);
    diffs.push(unifiedDiff(generated.file, existing, forceText(existing, generated)));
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
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
      if (generated.mode !== undefined) chmodSync(path, generated.mode);
    } catch {
      return `init: cannot write ${generated.file}\n`;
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
  const env = options.env ?? process.env;
  const gitTarget: GitOptions = { host: options.host, env };
  const flags = parse(args);
  if (!flags) return { code: 2, stdout: "", stderr: USAGE };
  const inputs = requiredInputs(flags);
  if (typeof inputs === "string") return { code: 1, stdout: "", stderr: `${inputs}\n` };
  const appId = parseAppId(env.SUPERMAN_APP_ID);
  if (appId === undefined) {
    return { code: 2, stdout: "", stderr: "init: SUPERMAN_APP_ID must be a positive integer\n" };
  }
  const root = await repoRoot(cwd, gitTarget);
  if (root === undefined) return { code: 2, stdout: "", stderr: "init: not a Git repository\n" };
  if (!root || /[\r\n]/u.test(root)) {
    return { code: 2, stdout: "", stderr: "init: the repository root is empty or contains a line break\n" };
  }

  const earlyLink = symlinkConflict(root, [".npmrc", "AGENTS.md"]);
  if (earlyLink) return { code: 1, stdout: "", stderr: earlyLink };

  // Validate the repository's actual `.npmrc` against provisioning rules when
  // present (unless `--force` will replace it with the reviewed template).
  const existingNpmrc = read(join(root, ".npmrc"));
  const checkExistingNpmrc = existingNpmrc !== undefined && !flags.force;
  const provisioning = provisioningErrors(
    checkExistingNpmrc ? ["pnpm", "install", "--frozen-lockfile"] : provisionArgv(),
    checkExistingNpmrc ? existingNpmrc : npmrcTemplate(),
    env,
  );
  if (provisioning.length) return { code: 2, stdout: "", stderr: `${provisioning.join("\n")}\n` };

  const manager = await conflictingHookManager(root, gitTarget);
  if (manager) return { code: 1, stdout: "", stderr: `init: conflicting hook manager: ${manager}\n` };
  const pathConflict = await hooksPathConflict(root, gitTarget);
  if (pathConflict) return { code: 1, stdout: "", stderr: `${pathConflict}\n` };

  const existingCargoMutantsPin = readExistingCargoMutantsPin(root);
  const loaded = profileErrors(resolve(cwd, inputs.ciProfile), existingCargoMutantsPin);
  if (!loaded.profile) return { code: 2, stdout: "", stderr: `${loaded.errors.join("\n")}\n` };

  const agents = mergeAgents(read(join(root, "AGENTS.md")));
  if (agents === undefined) {
    return {
      code: 1,
      stdout: "",
      stderr: "init: AGENTS.md has <!-- superman:start --> without a later <!-- superman:end -->; fix the markers\n",
    };
  }
  const polyglotEngines = flags.repoKind === "polyglot" ? readPolyglotMutationEngines(root, loaded.profile) : [];
  const cargoMutantsPin = resolveInitCargoMutantsPin(loaded.profile, polyglotEngines, existingCargoMutantsPin);
  if (cargoMutantsPin !== undefined) {
    const resolvedErrors = ciProfileErrors(loaded.profile, {
      ...lockTools(),
      [CARGO_MUTANTS_ENGINE_NAME]: cargoMutantsPin,
    });
    if (resolvedErrors.length) {
      return {
        code: 2,
        stdout: "",
        stderr: `${resolvedErrors.map((error) => `init: ${error}`).join("\n")}\n`,
      };
    }
  }
  const files = generatedFiles(
    flags,
    agents,
    loaded.profile,
    {
      appId,
      approver: inputs.approver,
      appSlug: inputs.appSlug,
    },
    polyglotEngines,
    cargoMutantsPin,
  );
  if (flags.codegraphHarness !== undefined) {
    const codegraph = codegraphGeneratedFiles(root, flags.codegraphHarness, flags.codegraphBin);
    if (!codegraph.ok) return { code: 1, stdout: "", stderr: codegraph.error };
    files.push(...codegraph.files);
  }
  const linked = symlinkConflict(
    root,
    files.map((generated) => generated.file),
  );
  if (linked) return { code: 1, stdout: "", stderr: linked };
  if (!flags.force) {
    const refused = conflictReport(root, files);
    if (refused) return { code: 1, stdout: "", stderr: refused };
  }
  const unwritable = writeFiles(root, files, flags.force);
  if (unwritable) return { code: 2, stdout: "", stderr: unwritable };

  // Files written with the hook left off is not "ok": the commit path is not the reviewed one.
  const hooksOff = await enableHooks(root, gitTarget);
  if (hooksOff) return { code: 1, stdout: "", stderr: hooksOff };
  return { code: 0, stdout: "init: ok\n", stderr: "" };
}
