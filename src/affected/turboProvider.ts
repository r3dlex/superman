/**
 * Turborepo monorepo affected provider (Ticket 15, ADR 0010, spec §5.4–5.7).
 * Recorded against `turbo 2.11.14`:
 * - Primary affected query: `turbo ls --filter=...[<base>...<head>] --output=json`
 * - Workspace package inventory: `turbo ls --output=json`
 * - Native task-graph & fallback query: `turbo run test --dry-run=json [--filter=...[<base>...<head>]]`
 */
import { posix } from "node:path";
import { matchesAny } from "../glob.ts";
import { asObject, nonEmptyText } from "../json.ts";
import { normalizeRepoPath } from "./forceFull.ts";
import {
  assertSupportedGlobPattern,
  evaluateMonorepoGraph,
  findRepoFiles,
  hasRepoFile,
  isSafeGitRevision,
  isUnderProjectRoot,
  type MonorepoProjectNode,
  normalizeRelativeRepoInput,
  parseJsonStrict,
  runMonorepoTool,
  uniqueChangedPaths,
} from "./monorepoShared.ts";
import type { AffectedProvider, AffectedProviderInput } from "./types.ts";

const TURBO_RECORDED_VERSION = "turbo 2.11.14";
const TURBO_CONFIG_FILES = ["turbo.json", "turbo.jsonc"] as const;
const TURBO_ENV: Record<string, string> = {
  CI: "true",
  TURBO_TELEMETRY_DISABLED: "1",
};
const PKG_DEP_SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
const TURBO_ROOT_PREFIX = "$TURBO_ROOT$/";

type ParsedTurboLs = {
  packages: Map<string, string>;
};

type ParsedTurboTask = {
  pkg: string;
  directory: string;
  dependencies: string[];
  dependents: string[];
  extraInputs: string[];
};

type ParsedTurboDryRun = {
  packages: string[];
  globalFiles: Set<string>;
  tasks: ParsedTurboTask[];
};

function packageFromTaskId(taskId: string): string {
  const parts = taskId.split("#");
  return parts.length > 1 ? (parts[0] as string) : "";
}

function parseTurboLs(raw: string, label: string): ParsedTurboLs {
  const parsed = asObject(parseJsonStrict(raw, label));
  const pkgsObj = parsed ? asObject(parsed.packages) : undefined;
  if (!pkgsObj || !Array.isArray(pkgsObj.items)) {
    throw new Error(`${label} is missing packages.items array`);
  }
  const packages = new Map<string, string>();
  for (const item of pkgsObj.items) {
    const obj = asObject(item);
    const name = obj ? nonEmptyText(obj.name) : undefined;
    const path = obj ? nonEmptyText(obj.path) : undefined;
    if (!name || !path) {
      throw new Error(`${label} contains package item missing name or path`);
    }
    if (packages.has(name)) {
      throw new Error(`${label} contains duplicate package name: ${name}`);
    }
    packages.set(name, normalizeRepoPath(path).replace(/\/$/u, ""));
  }
  return { packages };
}

function parseTurboTask(rawTask: unknown): ParsedTurboTask {
  const obj = asObject(rawTask);
  if (!obj) {
    throw new Error("turbo dry-run task entry is missing package, directory, dependencies, dependents, or inputs");
  }
  const pkg = nonEmptyText(obj.package);
  const dirRaw = nonEmptyText(obj.directory);
  const inputs = asObject(obj.inputs);
  if (!pkg || !dirRaw || !inputs || !Array.isArray(obj.dependencies) || !Array.isArray(obj.dependents)) {
    throw new Error("turbo dry-run task entry is missing package, directory, dependencies, dependents, or inputs");
  }
  const directory = normalizeRepoPath(dirRaw).replace(/\/$/u, "");
  const dependencies: string[] = [];
  for (const rawDep of obj.dependencies) {
    const depPkg = typeof rawDep === "string" ? packageFromTaskId(rawDep) : "";
    if (!depPkg) throw new Error(`turbo dry-run task ${pkg} has malformed dependency id: ${String(rawDep)}`);
    dependencies.push(depPkg);
  }
  const dependents: string[] = [];
  for (const rawDep of obj.dependents) {
    const depPkg = typeof rawDep === "string" ? packageFromTaskId(rawDep) : "";
    if (!depPkg) throw new Error(`turbo dry-run task ${pkg} has malformed dependent id: ${String(rawDep)}`);
    dependents.push(depPkg);
  }
  const extraInputs: string[] = [];
  for (const inputKey of Object.keys(inputs)) {
    if (!inputKey || inputKey.startsWith("/") || inputKey.startsWith("\\") || /^[A-Za-z]:/u.test(inputKey)) {
      throw new Error(`turbo dry-run task ${pkg} has invalid input path: ${inputKey}`);
    }
    const resolved = normalizeRepoPath(posix.join(directory, inputKey.replaceAll("\\", "/"))).replace(/\/$/u, "");
    if (!resolved || resolved === ".." || resolved.startsWith("../")) {
      throw new Error(`turbo dry-run task ${pkg} input escapes repository or targets root: ${inputKey}`);
    }
    if (!isUnderProjectRoot(resolved, directory)) {
      extraInputs.push(resolved);
    }
  }
  return { pkg, directory, dependencies, dependents, extraInputs };
}

function parseTurboDryRun(raw: string, label: string): ParsedTurboDryRun {
  const parsed = asObject(parseJsonStrict(raw, label));
  if (!parsed) {
    throw new Error(`${label} is missing required globalCacheInputs.files, packages, or tasks`);
  }
  const globalCacheInputs = asObject(parsed.globalCacheInputs);
  const globalFilesObj = globalCacheInputs ? asObject(globalCacheInputs.files) : undefined;
  if (!globalFilesObj || !Array.isArray(parsed.packages) || !Array.isArray(parsed.tasks)) {
    throw new Error(`${label} is missing required globalCacheInputs.files, packages, or tasks`);
  }
  const packages: string[] = [];
  for (const entry of parsed.packages) {
    const name = nonEmptyText(entry);
    if (!name) throw new Error(`${label} contains invalid package name`);
    packages.push(name);
  }
  const globalFiles = new Set<string>(Object.keys(globalFilesObj).map(normalizeRepoPath));
  const tasks = parsed.tasks.map(parseTurboTask);
  return { packages, globalFiles, tasks };
}

/** Strips JSONC comments and trailing commas outside string literals without joining adjacent tokens. */
export function stripJsoncComments(raw: string): string {
  const withoutComments = raw.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu, (token) =>
    token.startsWith('"') ? token : " ",
  );
  return withoutComments.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/gu, (token, closing: string | undefined) =>
    closing !== undefined ? closing : token,
  );
}

function extractTurboGlobalDependencies(turboJsonRaw: string | undefined): string[] {
  if (turboJsonRaw === undefined) return [];
  const root = asObject(parseJsonStrict(stripJsoncComments(turboJsonRaw), "turbo.json"));
  if (!root || root.globalDependencies === undefined) return [];
  if (!Array.isArray(root.globalDependencies)) {
    throw new Error("turbo.json globalDependencies must be an array of strings");
  }
  const patterns: string[] = [];
  for (const item of root.globalDependencies) {
    const raw = nonEmptyText(item);
    if (!raw) throw new Error("turbo.json globalDependencies contains an empty or non-string entry");
    if (raw.startsWith("!")) {
      throw new Error(`turbo.json globalDependencies uses unsupported negation: ${raw}`);
    }
    const stripped = raw.startsWith(TURBO_ROOT_PREFIX) ? raw.slice(TURBO_ROOT_PREFIX.length) : raw;
    if (stripped.includes("$")) {
      throw new Error(`turbo.json globalDependencies uses unsupported token: ${raw}`);
    }
    assertSupportedGlobPattern(stripped, "turbo.json globalDependencies");
    patterns.push(normalizeRelativeRepoInput(stripped, "turbo.json globalDependencies has invalid path"));
  }
  return patterns;
}

async function readWorkspacePackageDeps(
  input: AffectedProviderInput,
  rootsByName: ReadonlyMap<string, string>,
): Promise<Map<string, Set<string>>> {
  const depsByPkg = new Map<string, Set<string>>();
  for (const [name, root] of rootsByName) {
    const pkgDeps = new Set<string>();
    const pkgPath = `${root}/package.json`;
    const raw = (await input.repo.readBlob(input.head, pkgPath)) ?? (await input.repo.readBlob(input.base, pkgPath));
    if (!raw) {
      throw new Error(`turbo workspace package ${name} is missing readable ${pkgPath}`);
    }
    const obj = asObject(parseJsonStrict(raw, pkgPath));
    if (!obj) {
      throw new Error(`turbo workspace package ${name} has non-object ${pkgPath}`);
    }
    for (const section of PKG_DEP_SECTIONS) {
      const sectionObj = asObject(obj[section]);
      if (!sectionObj) continue;
      for (const depName of Object.keys(sectionObj)) {
        if (rootsByName.has(depName)) pkgDeps.add(depName);
      }
    }
    depsByPkg.set(name, pkgDeps);
  }
  return depsByPkg;
}

function mergeRoot(rootsByName: Map<string, string>, name: string, root: string): void {
  const existing = rootsByName.get(name);
  if (existing && existing !== root) {
    throw new Error(`turbo package ${name} path mismatch between ls (${existing}) and dry-run (${root})`);
  }
  rootsByName.set(name, root);
}

function findTurboGlobalTrigger(
  changedPaths: readonly string[],
  globalFiles: ReadonlySet<string>,
  globalDepPatterns: readonly string[],
): string | undefined {
  for (const path of changedPaths) {
    const base = (path.split("/").at(-1) as string).toLowerCase();
    if (base === "turbo.json" || base === "turbo.jsonc") {
      return `turbo package config changed: ${path}`;
    }
    if (globalFiles.has(path)) {
      return `turbo globalCacheInputs file changed: ${path}`;
    }
    if (matchesAny(globalDepPatterns, path)) {
      return `turbo globalDependencies input changed: ${path}`;
    }
  }
  return undefined;
}

function runTurbo(input: AffectedProviderInput, args: readonly string[], allowNonZero = false) {
  return runMonorepoTool({
    providerId: "turbo",
    argv: ["turbo", ...args],
    cwd: input.repo.root,
    env: input.repo.env,
    extraEnv: TURBO_ENV,
    host: input.repo.host,
    allowNonZero,
  });
}

async function runTurboDryRun(
  input: AffectedProviderInput,
  extraArgs: readonly string[],
  label: string,
): Promise<ParsedTurboDryRun> {
  const out = await runTurbo(input, ["run", "test", "--dry-run=json", ...extraArgs]);
  return parseTurboDryRun(out.stdout, label);
}

/** Creates the built-in `turbo` monorepo provider (recorded against turbo 2.11.14). */
export function createTurboProvider(): AffectedProvider {
  return {
    id: "turbo",
    version: TURBO_RECORDED_VERSION,
    async detect(repo) {
      return hasRepoFile(repo.candidateFiles, TURBO_CONFIG_FILES);
    },
    async affected(input: AffectedProviderInput) {
      if (input.repo.staged || !isSafeGitRevision(input.base) || !isSafeGitRevision(input.head)) {
        throw new Error(
          "turbo affected requires committed git base/head revisions; staged index diffs force full mode",
        );
      }
      const changedPaths = uniqueChangedPaths(input.changed);
      const filterArg = `--filter=...[${input.base}...${input.head}]`;
      const lsAffectedOut = await runTurbo(input, ["ls", filterArg, "--output=json"], true);

      const rootsByName = new Map<string, string>();
      const dryRunPackages = new Set<string>();
      let reportedAffected: string[];
      const allTasks: ParsedTurboTask[] = [];
      let globalFiles: Set<string>;

      if (lsAffectedOut.status === 0) {
        const lsAffected = parseTurboLs(lsAffectedOut.stdout, "turbo ls --filter --output=json");
        const lsAllOut = await runTurbo(input, ["ls", "--output=json"]);
        const lsAll = parseTurboLs(lsAllOut.stdout, "turbo ls --output=json");
        for (const [name, path] of lsAll.packages) mergeRoot(rootsByName, name, path);
        for (const [name, path] of lsAffected.packages) mergeRoot(rootsByName, name, path);
        reportedAffected = [...lsAffected.packages.keys()];

        const fullDry = await runTurboDryRun(input, [], "turbo run test --dry-run=json");
        if (changedPaths.length > 0 && fullDry.tasks.length === 0) {
          throw new Error("turbo dry-run returned no task graph evidence for workspace");
        }
        globalFiles = fullDry.globalFiles;
        allTasks.push(...fullDry.tasks);
      } else {
        const fullDry = await runTurboDryRun(input, [], "turbo run test --dry-run=json");
        const filteredDry = await runTurboDryRun(input, [filterArg], "turbo run test --dry-run=json --filter");
        globalFiles = new Set([...fullDry.globalFiles, ...filteredDry.globalFiles]);
        allTasks.push(...fullDry.tasks, ...filteredDry.tasks);
        for (const pkg of fullDry.packages) dryRunPackages.add(pkg);
        for (const pkg of filteredDry.packages) dryRunPackages.add(pkg);
        reportedAffected = [...new Set(filteredDry.packages)];
      }

      for (const task of allTasks) mergeRoot(rootsByName, task.pkg, task.directory);
      for (const pkg of dryRunPackages) {
        if (!rootsByName.has(pkg)) {
          throw new Error(`turbo dry-run package ${pkg} has no task directory in native graph`);
        }
      }
      const depsByPkg = await readWorkspacePackageDeps(input, rootsByName);
      const extraInputsByPkg = new Map<string, Set<string>>();
      for (const task of allTasks) {
        const deps = depsByPkg.get(task.pkg) as Set<string>;
        for (const depPkg of task.dependencies) deps.add(depPkg);
        for (const depOfPkg of task.dependents) {
          const revDeps = depsByPkg.get(depOfPkg);
          if (!revDeps) {
            throw new Error(`turbo task ${task.pkg} lists dependent ${depOfPkg} missing from workspace packages`);
          }
          revDeps.add(task.pkg);
        }
        const extras = extraInputsByPkg.get(task.pkg) ?? new Set<string>();
        for (const extra of task.extraInputs) extras.add(extra);
        extraInputsByPkg.set(task.pkg, extras);
      }

      const projects: MonorepoProjectNode[] = [...rootsByName.entries()].map(([id, root]) => ({
        id,
        root,
        dependencies: [...(depsByPkg.get(id) as Set<string>)],
        extraInputs: [...(extraInputsByPkg.get(id) ?? [])],
      }));

      const turboConfigFiles = findRepoFiles(input.repo.candidateFiles, TURBO_CONFIG_FILES);
      if (turboConfigFiles.length > 1) {
        throw new Error(`turbo workspace has conflicting config files: ${turboConfigFiles.join(", ")}`);
      }
      let turboJsonRaw: string | undefined;
      if (turboConfigFiles.length === 1) {
        const configPath = turboConfigFiles[0] as string;
        turboJsonRaw = await input.repo.readBlob(input.head, configPath);
        if (turboJsonRaw === undefined) {
          throw new Error(`turbo workspace is missing readable ${configPath}`);
        }
      } else {
        turboJsonRaw =
          (await input.repo.readBlob(input.head, "turbo.json")) ??
          (await input.repo.readBlob(input.head, "turbo.jsonc"));
      }
      const globalTriggerReason = findTurboGlobalTrigger(
        changedPaths,
        globalFiles,
        extractTurboGlobalDependencies(turboJsonRaw),
      );

      return evaluateMonorepoGraph(
        {
          providerId: "turbo",
          precision: "package",
          projects,
          reportedAffected,
          globalTriggerReason,
          compilerGraphVerified: true,
          compilerGraphReason: "verified turbo native task/package graph and explicit complete-project typecheck argv",
        },
        input,
      );
    },
  };
}
