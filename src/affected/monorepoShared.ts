/**
 * Shared monorepo provider core (Ticket 15, ADR 0010, spec §5.4–5.7):
 * native project/package graph validation, root ownership & overlap checks,
 * bounded reverse-dependent transitive closure (zero `while` loops),
 * SUP-008 runner command refusal, conservative required-test closure,
 * verified complete-project typecheck scoping, and fail-closed subprocess execution.
 */
import type { AffectedTargetConfig, AffectedTargetKind, SupermanConfig } from "../config.ts";
import { type ExecHost, exec } from "../exec.ts";
import { matchesAny } from "../glob.ts";
import { compareText, expandChangedPaths, normalizeRepoPath } from "./forceFull.ts";
import type { AffectedProviderInput, ChangedFile, ProviderOutput, ProviderTarget } from "./types.ts";

const MAX_TOOL_BYTES = 16_777_216;

const FORBIDDEN_MONOREPO_BINARIES = new Set(["moon", "nx", "turbo"]);
const FORBIDDEN_MONOREPO_PACKAGES = new Set(["moon", "nx", "turbo", "@moonrepo/cli", "@nrwl/cli"]);
const PKG_MANAGER_LAUNCHERS = new Set(["pnpm", "npm", "yarn", "bun"]);
const PKG_MANAGER_SUBCOMMANDS = new Set(["exec", "dlx", "x", "run"]);
const DIRECT_EXEC_LAUNCHERS = new Set(["npx", "pnpx", "bunx", "node", "corepack"]);
const PACKAGE_VALUE_FLAGS = new Set(["-p", "--package"]);
const LAUNCHER_VALUE_FLAGS = new Set([
  "-u",
  "--unset",
  "-C",
  "--chdir",
  "--dir",
  "--cwd",
  "--prefix",
  "-F",
  "--filter",
  "-w",
  "--workspace",
  "-r",
  "--require",
  "--import",
]);
const ROOT_WORKSPACE_CONFIG_PATTERNS = [
  "nx.json",
  "turbo.json",
  "turbo.jsonc",
  "package.json",
  "pnpm-workspace.yaml",
  "tsconfig*.json",
] as const;

type MonorepoProviderId = "moon" | "nx" | "turbo";

export type MonorepoProjectNode = {
  id: string;
  root: string;
  dependencies: readonly string[];
  extraInputs?: readonly string[];
};

export type MonorepoNativeGraph = {
  providerId: MonorepoProviderId;
  precision: "project" | "package";
  projects: readonly MonorepoProjectNode[];
  reportedAffected: readonly string[];
  globalTriggerReason?: string;
  compilerGraphVerified: boolean;
  compilerGraphReason: string;
  toolReasons?: ReadonlyMap<string, readonly string[]>;
};

export type MonorepoToolOptions = {
  providerId: MonorepoProviderId;
  argv: readonly string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  extraEnv?: Record<string, string>;
  input?: string;
  host?: ExecHost;
  allowNonZero?: boolean;
};

export type MonorepoToolOutput = {
  status: number;
  stdout: string;
  stderr: string;
};

type ValidatedProject = {
  id: string;
  root: string;
  dependencies: string[];
  extraInputs: string[];
};

type ResolvedCommands = {
  test?: string[];
  typecheck?: string[];
  kind: AffectedTargetKind;
  runtimeAssets: string[];
  nonImportInputs: string[];
  sourceDependencies: string[];
};

/** Collects deduplicated, code-unit sorted repo-relative paths across changes, deletes, and renames. */
export function uniqueChangedPaths(changed: readonly ChangedFile[]): string[] {
  return [...new Set(expandChangedPaths(changed).map((touch) => touch.path))].sort(compareText);
}

/** Returns exact sorted candidate paths matching any of the given repo-relative filenames (case-insensitively). */
export function findRepoFiles(files: readonly string[], names: readonly string[]): string[] {
  const wanted = new Set(names.map((name) => normalizeRepoPath(name).toLowerCase()));
  const matched = new Set<string>();
  for (const file of files) {
    const normalized = normalizeRepoPath(file);
    if (wanted.has(normalized.toLowerCase())) matched.add(normalized);
  }
  return [...matched].sort(compareText);
}

/** Checks whether the evaluated candidate file list contains any of the specified root config files. */
export function hasRepoFile(files: readonly string[], names: readonly string[]): boolean {
  return findRepoFiles(files, names).length > 0;
}

/** Rejects glob syntax outside `src/glob.ts`'s `*`/`**`/`?` subset so patterns never silently under-match. */
export function assertSupportedGlobPattern(pattern: string, label: string): void {
  if (/[{}[\]]/u.test(pattern) || /[@+!*?]\(/u.test(pattern)) {
    throw new Error(`${label} uses unsupported dynamic/glob syntax: ${pattern}`);
  }
}

/** Validates a git revision argument before passing it to `nx` or `turbo` CLI queries. */
export function isSafeGitRevision(ref: string): boolean {
  if (!ref || ref === "STAGED" || ref === "UNBORN" || ref === "WORKTREE" || ref.startsWith("-") || ref.includes("..")) {
    return false;
  }
  return /^[A-Za-z0-9._/~^@+-]+$/u.test(ref);
}

/** Parses tool JSON strictly and fails closed on empty or malformed output. */
export function parseJsonStrict(raw: string, label: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`${label} returned empty JSON output`);
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    throw new Error(`${label} returned invalid JSON: ${(error as Error).message}`);
  }
}

/** Executes a monorepo query tool through `src/exec.ts` with explicit env and `provider-missing:<id>` mapping. */
export async function runMonorepoTool(options: MonorepoToolOptions): Promise<MonorepoToolOutput> {
  const childEnv: Record<string, string | undefined> = {
    ...(options.env ?? process.env),
    ...(options.extraEnv ?? {}),
  };
  const outcome = await exec(
    options.argv,
    {
      cwd: options.cwd,
      env: childEnv,
      input: options.input,
      maxBytes: MAX_TOOL_BYTES,
    },
    options.host,
  );
  if (outcome.error?.code === "ENOENT" || outcome.status === 127) {
    throw new Error(`provider-missing:${options.providerId}`);
  }
  if (outcome.error) {
    throw new Error(`${options.argv.join(" ")} failed: ${outcome.error.message}`);
  }
  if (outcome.status !== 0 && !options.allowNonZero) {
    const detail = outcome.stderr.trim() || `exit ${String(outcome.status)}`;
    throw new Error(`${options.argv.join(" ")} failed (${String(outcome.status)}): ${detail}`);
  }
  return { status: outcome.status ?? 1, stdout: outcome.stdout, stderr: outcome.stderr };
}

/** Validates a repo-relative path or pattern; rejects empty, root-claiming `.`, absolute, or traversal paths. */
export function normalizeRelativeRepoInput(rawPath: string, label: string): string {
  if (!rawPath || /^[A-Za-z]:/u.test(rawPath)) {
    throw new Error(`${label}: ${rawPath}`);
  }
  const normalized = normalizeRepoPath(rawPath).replace(/\/$/u, "");
  if (!normalized || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    throw new Error(`${label}: ${rawPath}`);
  }
  return normalized;
}

/** Validates a repo-relative project root; rejects empty, root-claiming `.`, absolute, or traversal paths. */
function normalizeProjectRoot(rawRoot: string, providerId: MonorepoProviderId, projectId: string): string {
  return normalizeRelativeRepoInput(rawRoot, `${providerId} project ${projectId} has invalid root path`);
}

/** Returns true when a repo-relative path lies strictly inside a validated project root. */
export function isUnderProjectRoot(filePath: string, root: string): boolean {
  return filePath === root || filePath.startsWith(`${root}/`);
}

function executableBasename(token: string): string {
  const segment = token.split(/[\\/]/u).at(-1) as string;
  return segment.toLowerCase().replace(/\.(?:exe|cmd|bat|mjs|cjs|js)$/u, "");
}

function normalizePackageSpecifier(token: string): string {
  const lower = token.toLowerCase();
  const at = lower.startsWith("@") ? lower.indexOf("@", 1) : lower.indexOf("@");
  return at === -1 ? lower : lower.slice(0, at);
}

function isForbiddenPackageSpecifier(token: string): boolean {
  return FORBIDDEN_MONOREPO_PACKAGES.has(normalizePackageSpecifier(token));
}

function splitEnvSplitString(raw: string): { ok: true; tokens: string[] } | { ok: false } {
  if (/[\\$]/u.test(raw)) return { ok: false };
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | "" = "";
  for (const ch of raw) {
    if (quote) {
      if (ch === quote) quote = "";
      else current += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/u.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (quote) return { ok: false };
  if (current) tokens.push(current);
  return { ok: true, tokens };
}

function extractEnvSplitPayload(
  token: string,
  argv: readonly string[],
  index: number,
): { payload: string; restIndex: number } | undefined {
  if (token === "--split-string") {
    const next = argv[index + 1];
    return next === undefined ? undefined : { payload: next, restIndex: index + 2 };
  }
  if (token.startsWith("--split-string=")) {
    return { payload: token.slice("--split-string=".length), restIndex: index + 1 };
  }
  if (/^-[A-Za-z]*S/u.test(token)) {
    const inline = token.slice(token.indexOf("S") + 1);
    if (inline) return { payload: inline, restIndex: index + 1 };
    const next = argv[index + 1];
    return next === undefined ? undefined : { payload: next, restIndex: index + 2 };
  }
  return undefined;
}

function checkForbiddenRunnerArgv(argv: readonly string[], fromEnvSplit: boolean): boolean {
  let inLauncher = false;
  let allowEnvAssign = false;
  let allowPkgSubcommand = false;
  let allowPkgSpec = false;
  let skipNext = false;
  let checkNextPkg = false;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index] as string;
    if (checkNextPkg) {
      checkNextPkg = false;
      if (isForbiddenPackageSpecifier(token)) return true;
      continue;
    }
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (inLauncher) {
      if (token === "--") {
        inLauncher = false;
        allowEnvAssign = false;
        allowPkgSubcommand = false;
        continue;
      }
      if (allowEnvAssign) {
        const split = extractEnvSplitPayload(token, argv, index);
        if (split) {
          if (fromEnvSplit) return true;
          const parsed = splitEnvSplitString(split.payload);
          if (!parsed.ok) return true;
          return checkForbiddenRunnerArgv(["env", ...parsed.tokens, ...argv.slice(split.restIndex)], true);
        }
        if (/^-[A-Za-z]+[uC]$/u.test(token)) {
          skipNext = true;
          continue;
        }
      } else if (token === "-c" || token === "--call" || token.startsWith("--call=")) {
        return true;
      }
      if (PACKAGE_VALUE_FLAGS.has(token)) {
        checkNextPkg = true;
        continue;
      }
      if (token.startsWith("--package=") || token.startsWith("-p=")) {
        if (isForbiddenPackageSpecifier(token.slice(token.indexOf("=") + 1))) return true;
        continue;
      }
      if (LAUNCHER_VALUE_FLAGS.has(token)) {
        skipNext = true;
        continue;
      }
      if (token.startsWith("-")) continue;
    }
    if (allowEnvAssign && token.includes("=")) continue;
    if (allowPkgSubcommand) {
      const sub = token.toLowerCase();
      if (sub === "workspace") {
        skipNext = true;
        continue;
      }
      if (PKG_MANAGER_SUBCOMMANDS.has(sub)) {
        allowPkgSubcommand = false;
        allowPkgSpec = true;
        continue;
      }
    }
    if (allowPkgSpec && isForbiddenPackageSpecifier(token)) return true;
    const tool = executableBasename(allowPkgSpec ? normalizePackageSpecifier(token) : token);
    if (FORBIDDEN_MONOREPO_BINARIES.has(tool)) return true;
    if (tool === "env") {
      inLauncher = true;
      allowEnvAssign = true;
      allowPkgSubcommand = false;
      allowPkgSpec = false;
    } else if (PKG_MANAGER_LAUNCHERS.has(tool)) {
      inLauncher = true;
      allowEnvAssign = false;
      allowPkgSubcommand = true;
      allowPkgSpec = false;
    } else if (DIRECT_EXEC_LAUNCHERS.has(tool)) {
      inLauncher = true;
      allowEnvAssign = false;
      allowPkgSubcommand = false;
      allowPkgSpec = true;
    } else {
      return false;
    }
  }
  return false;
}

/** Refuses configured test/typecheck commands that resolve to moon/Nx/Turborepo binaries (SUP-008). */
export function isForbiddenMonorepoRunnerArgv(argv: readonly string[]): boolean {
  return checkForbiddenRunnerArgv(argv, false);
}

function validateAndIndexProjects(
  providerId: MonorepoProviderId,
  rawProjects: readonly MonorepoProjectNode[],
): {
  byId: Map<string, ValidatedProject>;
  reverse: Map<string, Set<string>>;
  ordered: ValidatedProject[];
} {
  if (rawProjects.length === 0) {
    throw new Error(`${providerId} native graph contains no projects`);
  }
  const byId = new Map<string, ValidatedProject>();
  const reverse = new Map<string, Set<string>>();
  for (const raw of rawProjects) {
    const id = raw.id.trim();
    if (!id) throw new Error(`${providerId} native graph contains a project with an empty id`);
    if (byId.has(id)) throw new Error(`${providerId} native graph contains duplicate project id: ${id}`);
    const root = normalizeProjectRoot(raw.root, providerId, id);
    const extraInputs = (raw.extraInputs ?? []).map((inputPath) =>
      normalizeProjectRoot(inputPath, providerId, `${id} input`),
    );
    byId.set(id, { id, root, dependencies: [...new Set(raw.dependencies)], extraInputs });
    reverse.set(id, new Set<string>());
  }
  const ordered = [...byId.values()].sort((left, right) => compareText(left.id, right.id));
  for (const outer of ordered) {
    for (const inner of ordered) {
      if (outer.id !== inner.id && isUnderProjectRoot(inner.root, outer.root)) {
        throw new Error(
          `${providerId} native graph has overlapping project roots: ${outer.id} (${outer.root}) and ${inner.id} (${inner.root})`,
        );
      }
    }
  }
  for (const project of ordered) {
    for (const depId of project.dependencies) {
      const dependents = reverse.get(depId);
      if (!dependents) {
        throw new Error(`${providerId} project ${project.id} references unknown dependency ${depId}`);
      }
      dependents.add(project.id);
    }
  }
  return { byId, reverse, ordered };
}

function resolveProjectCommands(
  config: SupermanConfig,
  providerId: MonorepoProviderId,
  project: ValidatedProject,
): ResolvedCommands {
  const namespaced = `${providerId}:${project.id}`;
  const targetsMap = config.affected?.targets;
  const targetCfg: AffectedTargetConfig | undefined =
    targetsMap?.[namespaced] ?? targetsMap?.[project.id] ?? targetsMap?.[project.root];
  const globRule = (config.affected?.globs ?? []).find(
    (rule) => rule.target === namespaced || rule.target === project.id,
  );
  const tcProject = (config.affected?.typecheck.projects ?? []).find(
    (entry) =>
      entry.id === namespaced ||
      entry.id === project.id ||
      normalizeRepoPath(entry.root).replace(/\/$/u, "") === project.root,
  );
  const test = targetCfg?.test ?? globRule?.test;
  const typecheck = targetCfg?.typecheck ?? tcProject?.command ?? globRule?.typecheck;
  return {
    ...(test?.length ? { test: [...test] } : {}),
    ...(typecheck?.length ? { typecheck: [...typecheck] } : {}),
    kind: targetCfg?.kind ?? globRule?.kind ?? "ordinary",
    runtimeAssets: targetCfg?.runtimeAssets ?? globRule?.runtimeAssets ?? [],
    nonImportInputs: targetCfg?.nonImportInputs ?? globRule?.nonImportInputs ?? [],
    sourceDependencies: targetCfg?.sourceDependencies ?? globRule?.sourceDependencies ?? [],
  };
}

function assertAllowedArgv(
  argv: readonly string[] | undefined,
  providerId: MonorepoProviderId,
  projectId: string,
  kind: "test" | "typecheck",
): void {
  if (argv && isForbiddenMonorepoRunnerArgv(argv)) {
    throw new Error(
      `forbidden monorepo runner command in superman config ${kind} argv for ${providerId}:${projectId} (SUP-008): ${argv.join(" ")}`,
    );
  }
}

function propagateReverseDependents(params: {
  providerId: MonorepoProviderId;
  startIds: readonly string[];
  byId: ReadonlyMap<string, ValidatedProject>;
  reverse: ReadonlyMap<string, ReadonlySet<string>>;
  reasonsByProject: Map<string, Set<string>>;
}): Set<string> {
  const { providerId, startIds, byId, reverse, reasonsByProject } = params;
  const closure = new Set<string>(startIds);
  let frontier = new Map<string, string>();
  for (const id of [...startIds].sort(compareText)) {
    frontier.set(id, `${providerId}:${id}`);
  }
  byId.forEach(() => {
    const nextFrontier = new Map<string, string>();
    for (const [currentId, chain] of frontier) {
      for (const depId of reverse.get(currentId) as ReadonlySet<string>) {
        if (closure.has(depId)) continue;
        closure.add(depId);
        const nextChain = `${chain} → ${providerId}:${depId}`;
        const bucket = reasonsByProject.get(depId) ?? new Set<string>();
        bucket.add(`${nextChain} (${providerId}-dependent)`);
        reasonsByProject.set(depId, bucket);
        nextFrontier.set(depId, nextChain);
      }
    }
    frontier = nextFrontier;
  });
  return closure;
}

function collectForwardDependencies(startId: string, byId: ReadonlyMap<string, ValidatedProject>): Set<string> {
  const closure = new Set<string>([startId]);
  let frontier = new Set<string>([startId]);
  byId.forEach(() => {
    const nextFrontier = new Set<string>();
    for (const currentId of frontier) {
      for (const depId of (byId.get(currentId) as ValidatedProject).dependencies) {
        closure.add(depId);
        nextFrontier.add(depId);
      }
    }
    frontier = nextFrontier;
  });
  return closure;
}

function matchProcessTargetSource(
  resolved: ResolvedCommands,
  path: string,
  config: SupermanConfig,
): "source-dependency" | "source change" | undefined {
  if (resolved.kind !== "cli-process" && resolved.kind !== "bootstrap-process") return undefined;
  if (resolved.sourceDependencies.length > 0) {
    return matchesAny(resolved.sourceDependencies, path) ? "source-dependency" : undefined;
  }
  if (matchesAny(config.paths.tests, path) || matchesAny(config.paths.testSupport, path)) return undefined;
  return path.startsWith("src/") ? "source change" : undefined;
}

function collectDirectOwnership(params: {
  providerId: MonorepoProviderId;
  config: SupermanConfig;
  ordered: readonly ValidatedProject[];
  commandsByProject: ReadonlyMap<string, ResolvedCommands>;
  touches: ReturnType<typeof expandChangedPaths>;
}): {
  directIds: Set<string>;
  claimed: Set<string>;
  rootClaimed: Set<string>;
  reasonsByProject: Map<string, Set<string>>;
} {
  const { providerId, config, ordered, commandsByProject, touches } = params;
  const directIds = new Set<string>();
  const claimed = new Set<string>();
  const rootClaimed = new Set<string>();
  const reasonsByProject = new Map<string, Set<string>>();

  const addDirect = (projectId: string, reason: string) => {
    directIds.add(projectId);
    const bucket = reasonsByProject.get(projectId) ?? new Set<string>();
    bucket.add(reason);
    reasonsByProject.set(projectId, bucket);
  };

  for (const touch of touches) {
    const suffix = touch.tag === "changed" ? "" : `, ${touch.tag}`;
    for (const project of ordered) {
      if (isUnderProjectRoot(touch.path, project.root)) {
        claimed.add(touch.path);
        rootClaimed.add(touch.path);
        addDirect(project.id, `${touch.path} → ${providerId}:${project.id} (${providerId}-root${suffix})`);
      }
      if (project.extraInputs.includes(touch.path)) {
        claimed.add(touch.path);
        addDirect(project.id, `${touch.path} → ${providerId}:${project.id} (native-input${suffix})`);
      }
      const resolved = commandsByProject.get(project.id) as ResolvedCommands;
      if (matchesAny(resolved.runtimeAssets, touch.path)) {
        claimed.add(touch.path);
        addDirect(project.id, `${touch.path} → ${providerId}:${project.id} (runtime-asset${suffix})`);
      }
      if (matchesAny(resolved.nonImportInputs, touch.path)) {
        claimed.add(touch.path);
        addDirect(project.id, `${touch.path} → ${providerId}:${project.id} (non-import-input${suffix})`);
      }
      const processMatch = matchProcessTargetSource(resolved, touch.path, config);
      if (processMatch) {
        claimed.add(touch.path);
        addDirect(
          project.id,
          `${touch.path} → ${providerId}:${project.id} (${resolved.kind}: ${processMatch}${suffix})`,
        );
      }
    }
  }
  return { directIds, claimed, rootClaimed, reasonsByProject };
}

/** Verifies a native monorepo graph and produces conservative `ProviderOutput` or throws fail-closed. */
export function evaluateMonorepoGraph(graph: MonorepoNativeGraph, input: AffectedProviderInput): ProviderOutput {
  if (graph.globalTriggerReason) {
    throw new Error(`${graph.providerId} global/workspace input trigger: ${graph.globalTriggerReason}`);
  }
  const { byId, reverse, ordered } = validateAndIndexProjects(graph.providerId, graph.projects);
  const reportedSet = new Set<string>();
  for (const rawId of graph.reportedAffected) {
    if (!byId.has(rawId)) {
      throw new Error(`${graph.providerId} reported unknown affected project id not in native graph: ${rawId}`);
    }
    reportedSet.add(rawId);
  }

  const commandsByProject = new Map<string, ResolvedCommands>();
  for (const project of ordered) {
    commandsByProject.set(project.id, resolveProjectCommands(input.repo.config, graph.providerId, project));
  }

  const touches = expandChangedPaths(input.changed);
  const { directIds, claimed, rootClaimed, reasonsByProject } = collectDirectOwnership({
    providerId: graph.providerId,
    config: input.repo.config,
    ordered,
    commandsByProject,
    touches,
  });

  const directClosure = propagateReverseDependents({
    providerId: graph.providerId,
    startIds: [...directIds],
    byId,
    reverse,
    reasonsByProject,
  });

  for (const requiredId of [...directClosure].sort(compareText)) {
    if (!reportedSet.has(requiredId)) {
      const role = directIds.has(requiredId) ? "changed project" : "reverse dependent";
      throw new Error(`${graph.providerId} affected query omitted ${role} ${requiredId} present in native graph`);
    }
  }

  const reportedClosure = propagateReverseDependents({
    providerId: graph.providerId,
    startIds: [...reportedSet],
    byId,
    reverse,
    reasonsByProject,
  });
  for (const depId of [...reportedClosure].sort(compareText)) {
    if (!reportedSet.has(depId)) {
      throw new Error(`${graph.providerId} affected query omitted reverse dependent ${depId} of reported project`);
    }
  }

  for (const reportedId of reportedSet) {
    const bucket = reasonsByProject.get(reportedId) ?? new Set<string>();
    for (const extraReason of graph.toolReasons?.get(reportedId) ?? []) bucket.add(extraReason);
    if (bucket.size === 0) {
      bucket.add(`${graph.providerId}:${reportedId} (reported by ${graph.providerId} affected query)`);
    }
    reasonsByProject.set(reportedId, bucket);
  }

  const selectedIds = [...reportedClosure].sort(compareText);
  let missingTypecheckId: string | undefined;
  for (const id of selectedIds) {
    const resolved = commandsByProject.get(id) as ResolvedCommands;
    assertAllowedArgv(resolved.test, graph.providerId, id, "test");
    assertAllowedArgv(resolved.typecheck, graph.providerId, id, "typecheck");
    if (!resolved.test?.length) {
      throw new Error(`${graph.providerId} project ${id} has no configured test argv in superman.config.json`);
    }
    if (!resolved.typecheck?.length && missingTypecheckId === undefined) {
      missingTypecheckId = id;
    }
  }

  const typecheckVerified = graph.compilerGraphVerified && missingTypecheckId === undefined;
  const typecheckReason = !graph.compilerGraphVerified
    ? graph.compilerGraphReason
    : missingTypecheckId !== undefined
      ? `${graph.providerId} project ${missingTypecheckId} is missing explicit complete-project typecheck argv`
      : graph.compilerGraphReason;

  const allFiles = [...new Set([...input.repo.baseFiles, ...input.repo.candidateFiles, ...touches.map((t) => t.path)])];
  const workspaceConfigFiles = allFiles.filter(
    (file) =>
      file.toLowerCase().startsWith(".moon/") ||
      (!file.includes("/") && matchesAny(ROOT_WORKSPACE_CONFIG_PATTERNS, file, { caseInsensitive: true })),
  );
  const targets: ProviderTarget[] = selectedIds.map((id) => {
    const resolved = commandsByProject.get(id) as ResolvedCommands;
    const depClosure = collectForwardDependencies(id, byId);
    const rootFiles = new Set<string>();
    const runtimeAssetsSet = new Set<string>();
    const nonImportInputsSet = new Set<string>(workspaceConfigFiles);
    for (const depId of depClosure) {
      const depProject = byId.get(depId) as ValidatedProject;
      const depResolved = commandsByProject.get(depId) as ResolvedCommands;
      for (const extra of depProject.extraInputs) nonImportInputsSet.add(extra);
      for (const file of allFiles) {
        if (
          isUnderProjectRoot(file, depProject.root) ||
          matchProcessTargetSource(depResolved, file, input.repo.config)
        ) {
          rootFiles.add(file);
        }
        if (matchesAny(depResolved.runtimeAssets, file)) runtimeAssetsSet.add(file);
        if (matchesAny(depResolved.nonImportInputs, file)) nonImportInputsSet.add(file);
      }
    }
    const runtimeAssets = [...runtimeAssetsSet].sort(compareText);
    const nonImportInputs = [...nonImportInputsSet].sort(compareText);
    const files = [...new Set([...rootFiles, ...runtimeAssets, ...nonImportInputs])].sort(compareText);
    return {
      id: `${graph.providerId}:${id}`,
      kind: resolved.kind,
      files,
      reasons: [...(reasonsByProject.get(id) as ReadonlySet<string>)].sort(compareText),
      commands: {
        test: [...(resolved.test as string[])],
        ...(typecheckVerified ? { typecheck: [...(resolved.typecheck as string[])] } : {}),
      },
      ...(runtimeAssets.length > 0 ? { runtimeAssets } : {}),
      ...(nonImportInputs.length > 0 ? { nonImportInputs } : {}),
    };
  });

  return {
    targets,
    claimed: [...claimed].sort(compareText),
    rootClaimed: [...rootClaimed].sort(compareText),
    precision: graph.precision,
    confidence: "exact",
    typecheckGraph: {
      status: typecheckVerified ? "verified" : "unavailable",
      reason: typecheckReason,
    },
  };
}
