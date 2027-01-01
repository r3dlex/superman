import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalJson } from "../canonicalJson.ts";
import {
  buildCodegraphLaunchSpec,
  CODEGRAPH_HOST_CONFIG_PATHS,
  type CodegraphHarness,
  mergeCodegraphGitignore,
  mergeHostMcpConfig,
  validateCodegraphExecutable,
} from "../codegraph.ts";
import type { AffectedProviderName } from "../config.ts";
import { validateAffectedIgnore } from "../config.ts";
import { findSymlinkSegment } from "../core/fsSafe.ts";
import { hasDangerousKeys } from "../core/json.ts";
import { unifiedDiff } from "../diff.ts";
import { detectInitProviders } from "../doctorAffected.ts";
import { type ExecHost, requestedStop } from "../exec.ts";
import { CARGO_MUTANTS_DEFAULT_VERSION, CARGO_MUTANTS_ENGINE_NAME } from "../gates/cargoMutantsEngine.ts";
import { DEFAULT_COMMENT_BASELINE_PATH } from "../gates/commentBaselines.ts";
import {
  isEngineDeclaration,
  type MutationEngineConfigEntry,
  resolveEngineLeg,
  validateMutationConfig,
} from "../gates/mutationEngine.ts";
import { configValue, type GitOptions, gitPath, isLinkedWorktree, repoRoot, setLocalConfig } from "../git.ts";
import { parseHarness } from "../harness.ts";
import { HOOK_MANAGER_PATHS } from "../lefthookPaths.ts";
import { normalizeAdrsDir } from "../policy/defaults.ts";
import { npmrcTemplate, provisionArgv, provisioningErrors } from "../provision.ts";
import { readSchema, validateSchema } from "../schema.ts";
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
import { type ConfigOptions, configTemplate, isSafeRepoPath, type RepoKind } from "../templates/config.ts";
import { gen001AdrTemplate, gen001RulesTemplate } from "../templates/gen001.ts";
import { gen002AdrTemplate, gen002RulesTemplate, gen002WhyAdrPath, gen002WhyAdrTemplate } from "../templates/gen002.ts";
import { isLogin, parseAppId } from "../templates/identity.ts";
import { lefthookTemplate } from "../templates/lefthook.ts";
import { lockTemplate } from "../templates/lock.ts";
import { DENO_VERSION, denoConfigTemplate, hookTemplate, runtimeTemplate } from "../templates/runtime.ts";
import { vaultPolicyTemplate, wikiIndexTemplate, wikiLogTemplate } from "../templates/vault.ts";
import { VAULT_CANDIDATES_DIR, VAULT_POLICY_PATH, VAULT_RAW_DIR, WIKI_INDEX_PATH, WIKI_LOG_PATH } from "../vault.ts";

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
  codegraphHarness?: CodegraphHarness;
  codegraphBin?: string;
};

type Generated = {
  file: string;
  text: string;
  mode?: number;
  userOwnedGates?: boolean;
  exact?: boolean;
};

const HOOKS_PATH = ".superman/hooks";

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
      if (!value || value === "copilot" || flags.codegraphHarness !== undefined) return undefined;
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

const ADOPTED_CONFIG_KEYS = ["affected", "skills", "branches", "tracker"] as const;
const ADOPTED_TS_GATES = ["wiki", "trivy", "mutation"] as const;
const FORBIDDEN_TRIVY_FLAGS = new Set(["--ignorefile", "--ignore-policy", "--skip-files", "--skip-dirs"]);

function hasValidTrivyExitCode(args: readonly string[]): boolean {
  let exitCodeOne = false;
  let expectExitCodeValue = false;
  for (const token of args) {
    if (expectExitCodeValue) {
      if (token !== "1") return false;
      exitCodeOne = true;
      expectExitCodeValue = false;
    } else if (FORBIDDEN_TRIVY_FLAGS.has(token.split("=")[0] as string)) {
      return false;
    } else if (token === "--exit-code=1") {
      exitCodeOne = true;
    } else if (token.startsWith("--exit-code=")) {
      return false;
    } else if (token === "--exit-code") {
      expectExitCodeValue = true;
    }
  }
  return exitCodeOne && !expectExitCodeValue;
}

function isValidAdoptedTrivy(argv: readonly string[]): boolean {
  const exe = argv[0] as string;
  if ((exe !== "trivy" && !exe.endsWith("/trivy")) || argv[1] !== "fs") return false;
  return hasValidTrivyExitCode(argv);
}

function isValidAdoptedMutation(value: Record<string, unknown>): boolean {
  const mutation = value as { enabled: boolean; engines?: MutationEngineConfigEntry[] };
  if (validateMutationConfig(mutation).length > 0) return false;
  return mutation.enabled === true || (Array.isArray(mutation.engines) && mutation.engines.length > 0);
}

function isValidAdoptedCandidate(candidate: Record<string, unknown>): boolean {
  if (hasDangerousKeys(candidate)) return false;
  const gates = { ...(candidate.gates as Record<string, unknown>) };
  for (const key of ["typecheck", "lint", "test"] as const) {
    if (Array.isArray(gates[key]) && gates[key].length === 0) gates[key] = ["true"];
  }
  if (validateSchema({ ...candidate, gates }, readSchema("config")).length > 0) return false;
  const affected = candidate.affected as { ignore?: string[] };
  if (validateAffectedIgnore(affected.ignore).length > 0) return false;
  const archgate = gates.archgate as { strict?: boolean } | undefined;
  if (archgate?.strict !== true) return false;
  if (gates.trivy !== undefined && !isValidAdoptedTrivy(gates.trivy as readonly string[])) return false;
  return gates.mutation === undefined || isValidAdoptedMutation(gates.mutation as Record<string, unknown>);
}

function preserveAdoptedGates(current: Record<string, unknown>, target: Record<string, unknown>): void {
  if (!hasUserGates(current)) return;
  const currentGates = current.gates as Record<string, unknown>;
  const targetGates = target.gates as Record<string, unknown>;
  for (const gateKey of ADOPTED_TS_GATES) {
    const candidateValue = currentGates[gateKey];
    const trial = { ...target, gates: { ...targetGates, [gateKey]: candidateValue } };
    if (isValidAdoptedCandidate(trial)) targetGates[gateKey] = candidateValue;
  }
}

function preserveAdoptedConfigFields(current: Record<string, unknown>, target: Record<string, unknown>): void {
  for (const key of ADOPTED_CONFIG_KEYS) {
    const trial = { ...target, [key]: current[key] };
    if (isValidAdoptedCandidate(trial)) target[key] = current[key];
  }
  preserveAdoptedGates(current, target);
}

function mergeAdoptedJson(current: Record<string, unknown>, generated: Generated): Record<string, unknown> {
  const next = JSON.parse(generated.text) as Record<string, unknown>;
  if (generated.userOwnedGates && isValidAdoptedCandidate({ ...next, gates: current.gates })) {
    next.gates = current.gates;
  }
  preserveAdoptedConfigFields(current, next);
  return next;
}

function sameText(file: string, existing: string | undefined, generated: Generated): boolean {
  if (existing === undefined) return false;
  if (generated.exact || !file.endsWith(".json")) return existing === generated.text;
  try {
    const left: unknown = JSON.parse(existing);
    if (!isRecord(left)) return false;
    return canonicalJson(left) === canonicalJson(mergeAdoptedJson(left, generated));
  } catch {
    return false;
  }
}

function forceText(existing: string | undefined, generated: Generated): string {
  try {
    const current: unknown = JSON.parse(existing as string);
    return `${JSON.stringify(mergeAdoptedJson(current as Record<string, unknown>, generated), null, 2)}\n`;
  } catch {
    return generated.text;
  }
}

type Identity = { appId: number; approver: string; appSlug: string };

const ALLOWED_ENGINE_KEYS = new Set(["language", "tool", "scope", "options", "leg", "normalLane"]);
const ALLOWED_ENGINE_NA_KEYS = new Set(["language", "status", "reason"]);

function hasAllowedEngineKeys(entry: MutationEngineConfigEntry): boolean {
  const allowed = isEngineDeclaration(entry) ? ALLOWED_ENGINE_KEYS : ALLOWED_ENGINE_NA_KEYS;
  return Object.keys(entry).every((key) => allowed.has(key));
}

function readPolyglotMutationEngines(root: string, profile: CiProfile): MutationEngineConfigEntry[] | undefined {
  if (profile.mutationEngines?.length) return profile.mutationEngines;
  let parsed: unknown;
  try {
    parsed = JSON.parse(read(join(root, "superman.config.json")) as string);
  } catch {}
  const gates = isRecord(parsed) && isRecord(parsed.gates) ? parsed.gates : undefined;
  const mutation = gates && isRecord(gates.mutation) ? gates.mutation : undefined;
  if (!mutation || mutation.enabled === false) {
    return undefined;
  }
  const entries = Array.isArray(mutation.engines) ? (mutation.engines as MutationEngineConfigEntry[]) : undefined;
  if (
    !entries ||
    validateMutationConfig({ enabled: true, engines: entries }).length > 0 ||
    !entries.every(hasAllowedEngineKeys)
  ) {
    return undefined;
  }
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

type GeneratedFilesInput = {
  flags: Flags;
  agents: string;
  profile: CiProfile;
  identity: Identity;
  affectedProviders: "auto" | AffectedProviderName[];
  mutationEngines?: readonly MutationEngineConfigEntry[];
  cargoMutantsPin?: string;
};

function generatedFiles(input: GeneratedFilesInput): Generated[] {
  const { flags, agents, profile, identity, affectedProviders, mutationEngines, cargoMutantsPin } = input;
  const configOptions: ConfigOptions = {
    ...identity,
    repo: profile.repository,
    requiredChecks: requiredChecks(profile, mutationEngines),
    repoKind: flags.repoKind,
    whyAdrs: flags.whyAdrs,
    glossary: flags.glossary,
    mutationEngines,
    affectedProviders,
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
    { file: gen002WhyAdrPath(whyAdrs), text: gen002WhyAdrTemplate(whyAdrs, flags.glossary) },
    { file: ".archgate/adrs/GEN-001-adr-source.md", text: gen001AdrTemplate(whyAdrs) },
    { file: ".archgate/adrs/GEN-001-adr-source.rules.ts", text: gen001RulesTemplate(whyAdrs) },
    { file: ".archgate/adrs/GEN-002-tests-through-superman.md", text: gen002AdrTemplate(whyAdrs, flags.glossary) },
    { file: ".archgate/adrs/GEN-002-tests-through-superman.rules.ts", text: gen002RulesTemplate(whyAdrs) },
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
  harness: CodegraphHarness,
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

const CONFIG_PAIR_FILES = ["superman.config.json", "superman.lock.json"] as const;
const ATOMIC_CONFIG_PAIR = new Set<string>(CONFIG_PAIR_FILES);
const CONFIG_PAIR_JOURNAL = ".superman-init-pair.json";
const CONFIG_PAIR_JOURNAL_TEMP = `${CONFIG_PAIR_JOURNAL}.tmp`;

type FileBackup = { state: "missing" } | { state: "file"; bytes: Buffer } | { state: "other" };

type PlannedWrite = { generated: Generated; path: string; text: string };
type PairSnapshot = { entry: PlannedWrite; backup: FileBackup; after: Buffer };
type ConfigPairJournalEntry = { file: string; before: FileBackup; after: Buffer };

function backupFile(path: string): FileBackup | undefined {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(path);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return { state: "missing" };
    return undefined;
  }
  if (!info.isFile()) return { state: "other" };
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    return undefined;
  }
  return { state: "file", bytes };
}

function restoreFile(path: string, backup: FileBackup): boolean {
  if (backup.state === "other") return true;
  try {
    if (backup.state === "missing") {
      rmSync(path, { force: true });
      return true;
    }
    writeFileSync(path, backup.bytes);
    return true;
  } catch {
    return false;
  }
}

function writePlannedFile(entry: PlannedWrite): boolean {
  try {
    mkdirSync(dirname(entry.path), { recursive: true });
    writeFileSync(entry.path, entry.text, "utf8");
    if (entry.generated.mode !== undefined) chmodSync(entry.path, entry.generated.mode);
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    return false;
  }
}

function decodeJournalBytes(value: unknown): Buffer | undefined {
  if (typeof value !== "string" || value.length % 4 !== 0) return undefined;
  const bytes = Buffer.from(value, "base64");
  return bytes.toString("base64") === value ? bytes : undefined;
}

function parseJournalBackup(value: unknown): FileBackup | undefined {
  if (!isRecord(value)) return undefined;
  if (value.state === "missing") return { state: "missing" };
  if (value.state === "other") return { state: "other" };
  if (value.state !== "file") return undefined;
  const bytes = decodeJournalBytes(value.bytes);
  return bytes === undefined ? undefined : { state: "file", bytes };
}

function parseConfigPairJournal(text: string): ConfigPairJournalEntry[] | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (
      !isRecord(value) ||
      value.version !== 1 ||
      !Array.isArray(value.files) ||
      value.files.length !== CONFIG_PAIR_FILES.length
    ) {
      return undefined;
    }
    const entries: ConfigPairJournalEntry[] = [];
    for (const raw of value.files) {
      if (!isRecord(raw) || typeof raw.file !== "string" || !ATOMIC_CONFIG_PAIR.has(raw.file)) return undefined;
      if (entries.some((entry) => entry.file === raw.file)) return undefined;
      const before = parseJournalBackup(raw.before);
      const after = decodeJournalBytes(raw.after);
      if (before === undefined || after === undefined) return undefined;
      entries.push({ file: raw.file, before, after });
    }
    const ordered: ConfigPairJournalEntry[] = [];
    for (const file of CONFIG_PAIR_FILES) {
      const entry = entries.find((candidate) => candidate.file === file);
      if (entry === undefined) return undefined;
      ordered.push(entry);
    }
    return ordered;
  } catch {
    return undefined;
  }
}

function configPairJournalText(snapshots: readonly PairSnapshot[]): string {
  return `${JSON.stringify(
    {
      version: 1,
      files: snapshots.map((snapshot) => ({
        file: snapshot.entry.generated.file,
        before:
          snapshot.backup.state === "file"
            ? { state: "file", bytes: snapshot.backup.bytes.toString("base64") }
            : { state: snapshot.backup.state },
        after: snapshot.after.toString("base64"),
      })),
    },
    null,
    2,
  )}\n`;
}

function clearConfigPairJournal(root: string): boolean {
  try {
    rmSync(join(root, CONFIG_PAIR_JOURNAL), { force: true });
    rmSync(join(root, CONFIG_PAIR_JOURNAL_TEMP), { force: true });
    return true;
  } catch {
    return false;
  }
}

function writeConfigPairJournal(root: string, snapshots: readonly PairSnapshot[]): boolean {
  const path = join(root, CONFIG_PAIR_JOURNAL);
  const temp = join(root, CONFIG_PAIR_JOURNAL_TEMP);
  try {
    rmSync(temp, { force: true });
    writeFileSync(temp, configPairJournalText(snapshots), { encoding: "utf8", flag: "wx", mode: 0o600 });
    renameSync(temp, path);
    return true;
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {}
    return false;
  }
}

function writeRecoveryFile(path: string, bytes: Buffer | undefined): boolean {
  try {
    if (bytes === undefined) {
      rmSync(path, { force: true });
      return true;
    }
    try {
      if (readFileSync(path).equals(bytes)) return true;
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") return false;
    }
    writeFileSync(path, bytes);
    return true;
  } catch {
    return false;
  }
}

function recoverConfigPair(root: string): string | undefined {
  const journalLink = symlinkConflict(root, [CONFIG_PAIR_JOURNAL, CONFIG_PAIR_JOURNAL_TEMP]);
  if (journalLink) return journalLink;
  let text: string;
  try {
    text = readFileSync(join(root, CONFIG_PAIR_JOURNAL), "utf8");
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") return "init: cannot read config/lock recovery journal\n";
    return clearConfigPairJournal(root) ? undefined : "init: cannot clear config/lock recovery journal\n";
  }
  const pairLink = symlinkConflict(root, CONFIG_PAIR_FILES);
  if (pairLink) return pairLink;
  const entries = parseConfigPairJournal(text);
  if (entries === undefined) return "init: cannot parse config/lock recovery journal\n";
  const restoreBefore =
    entries.every((entry) => entry.before.state === "missing") ||
    entries.every((entry) => entry.before.state === "file");
  for (const entry of entries) {
    const bytes = restoreBefore ? (entry.before.state === "file" ? entry.before.bytes : undefined) : entry.after;
    if (!writeRecoveryFile(join(root, entry.file), bytes)) return `init: cannot recover ${entry.file}\n`;
  }
  return clearConfigPairJournal(root) ? undefined : "init: cannot clear config/lock recovery journal\n";
}

function writeFiles(root: string, files: Generated[], force: boolean): string | undefined {
  const planned: PlannedWrite[] = [];
  for (const generated of files) {
    const path = join(root, generated.file);
    const existing = read(path);
    if (sameText(generated.file, existing, generated) && !force) continue;
    const text = force ? forceText(existing, generated) : generated.text;
    if (existing === text) continue;
    planned.push({ generated, path, text });
  }
  const pairPlanned = planned.filter((entry) => ATOMIC_CONFIG_PAIR.has(entry.generated.file));
  const pairSnapshots: PairSnapshot[] = [];
  if (pairPlanned.length > 0) {
    for (const file of CONFIG_PAIR_FILES) {
      const generated = files.find((candidate) => candidate.file === file);
      if (generated === undefined) return `init: cannot read ${file}\n`;
      const path = join(root, file);
      const entry = pairPlanned.find((candidate) => candidate.generated.file === file);
      const backup = backupFile(path);
      if (!backup) return `init: cannot read ${file}\n`;
      if (entry !== undefined) {
        pairSnapshots.push({ entry, backup, after: Buffer.from(entry.text, "utf8") });
        continue;
      }
      if (backup.state !== "file") return `init: cannot read ${file}\n`;
      const existing = read(path);
      if (existing === undefined) return `init: cannot read ${file}\n`;
      pairSnapshots.push({ entry: { generated, path, text: existing }, backup, after: backup.bytes });
    }
  }
  const snapshots = pairSnapshots.filter((snapshot) => pairPlanned.includes(snapshot.entry));
  for (const entry of planned) {
    if (ATOMIC_CONFIG_PAIR.has(entry.generated.file)) continue;
    if (writePlannedFile(entry) === false) return `init: cannot write ${entry.generated.file}\n`;
  }
  if (pairSnapshots.length > 0 && !writeConfigPairJournal(root, pairSnapshots)) {
    return "init: cannot write config/lock recovery journal\n";
  }
  for (const target of snapshots) {
    if (writePlannedFile(target.entry) === true) continue;
    const unrestored = snapshots
      .filter((snapshot) => restoreFile(snapshot.entry.path, snapshot.backup) === false)
      .map((snapshot) => snapshot.entry.generated.file);
    const writeError = `init: cannot write ${target.entry.generated.file}\n`;
    if (unrestored.length === 0 && !clearConfigPairJournal(root)) {
      return `${writeError}init: cannot clear config/lock recovery journal\n`;
    }
    return unrestored.length ? `${writeError}init: cannot restore ${unrestored.join(", ")}\n` : writeError;
  }
  if (pairSnapshots.length > 0 && !clearConfigPairJournal(root)) {
    return "init: cannot clear config/lock recovery journal\n";
  }
  return undefined;
}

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
  const recoveryError = recoverConfigPair(root);
  if (recoveryError) return { code: 2, stdout: "", stderr: recoveryError };

  const earlyLink = symlinkConflict(root, [".npmrc", "AGENTS.md"]);
  if (earlyLink) return { code: 1, stdout: "", stderr: earlyLink };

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
  const files = generatedFiles({
    flags,
    agents,
    profile: loaded.profile,
    identity: {
      appId,
      approver: inputs.approver,
      appSlug: inputs.appSlug,
    },
    affectedProviders: detectInitProviders(root),
    mutationEngines: polyglotEngines,
    cargoMutantsPin,
  });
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
  const stop = requestedStop();
  if (stop) return { code: 1, stdout: "", stderr: `init: stopped by ${stop.signal}; nothing was written\n` };
  const unwritable = writeFiles(root, files, flags.force);
  if (unwritable) return { code: 2, stdout: "", stderr: unwritable };

  const hooksOff = await enableHooks(root, gitTarget);
  if (hooksOff) return { code: 1, stdout: "", stderr: hooksOff };
  return { code: 0, stdout: "init: ok\n", stderr: "" };
}
