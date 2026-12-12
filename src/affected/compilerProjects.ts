/**
 * Compiler evidence for configured typecheck projects (spec §5.7 "Verified typecheck scope", ADR 0010). A
 * narrowed typecheck runs a subset of the configured full typecheck's own commands (André, 2026-12-12): the
 * full typecheck must be one `tsrs --noEmit -p <config>` command per declared project, and each declared
 * project edge must match the project's own compiler config. Every check returns the reason it refuses
 * narrowing, or undefined.
 */
import { readdirSync } from "node:fs";
import { join, posix } from "node:path";
import type { AffectedTypecheckProject } from "../config.ts";
import { matchesAny } from "../glob.ts";
import { asObject } from "../json.ts";
import { normalizeRepoPath } from "./forceFull.ts";

type Verdict = { ok: true } | { ok: false; reason: string };

/** Why narrowing is refused, or undefined when the compiler evidence holds. */
type Refusal = string | undefined;

type ConfigReader = (path: string) => Promise<string | undefined>;

type ConfigFile = { path: string; config: Record<string, unknown> };

/** A project's own tsconfig first, then every tsconfig it extends by relative path. */
type LoadedProject = { project: AffectedTypecheckProject; path: string; chain: ConfigFile[] };

/** Files the compiler never emits, so even a composite project imports them with no reference (no TS6307). */
const UNREFERENCED_IMPORTS = [".d.ts", ".d.mts", ".d.cts", ".json"];

const PATH_OPTIONS = ["baseUrl", "rootDir", "rootDirs", "typeRoots"] as const;

const OUTPUT_OPTIONS = ["outDir", "declarationDir"] as const;

const PROJECT_FLAGS = ["-p", "--project"];

const BUILD_FLAGS = ["-b", "--build"];

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
}

/** A `-p`/`--project` or reference path names a tsconfig file or the directory holding `tsconfig.json`. */
function tsconfigFile(path: string): string {
  return path.endsWith(".json") ? path : `${path}/tsconfig.json`;
}

function parseObject(raw: string): Record<string, unknown> | undefined {
  try {
    return asObject(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function ownConfig(loaded: LoadedProject): Record<string, unknown> {
  return (loaded.chain[0] as ConfigFile).config;
}

/**
 * Reads `path` and every tsconfig it extends by relative path into `chain`. A Set visits each path
 * once, so an extends cycle ends without a guard a mutant could remove.
 */
async function loadChain(owner: string, path: string, read: ConfigReader, chain: ConfigFile[]): Promise<Refusal> {
  const pending = new Set([path]);
  for (const next of pending) {
    const raw = await read(next);
    if (raw === undefined) return `cannot read ${next} for compiler project ${owner}`;
    const config = parseObject(raw);
    if (!config) return `${next} for compiler project ${owner} is not a strict JSON object`;
    chain.push({ path: next, config });
    for (const parent of asList(config.extends).map(String)) {
      if (parent.startsWith(".")) pending.add(posix.normalize(posix.join(posix.dirname(next), parent)));
    }
  }
  return undefined;
}

/**
 * The tsconfig a `tsrs --noEmit -p <config>` command compiles under its own config, the only place composite
 * refuses an undeclared project edge; build mode and a second `-p` (tsrs compiles only the last) are not one.
 */
function compiledConfig(command: readonly string[]): string | undefined {
  const values = command.flatMap((arg, index) => (PROJECT_FLAGS.includes(arg) ? [command[index + 1]] : []));
  const one =
    values.length === 1 &&
    command.includes("tsrs") &&
    command.includes("--noEmit") &&
    !command.some((arg) => BUILD_FLAGS.includes(arg));
  return one ? values[0] : undefined;
}

async function loadProject(
  project: AffectedTypecheckProject,
  read: ConfigReader,
  byPath: Map<string, LoadedProject>,
): Promise<Refusal> {
  const value = compiledConfig(project.command);
  if (!value) {
    return `compiler project ${project.id} argv ${project.command.join(" ")} is not one tsrs --noEmit -p <config> command`;
  }
  const path = tsconfigFile(normalizeRepoPath(value));
  const sameConfig = byPath.get(path);
  if (sameConfig) return `compiler projects ${sameConfig.project.id} and ${project.id} both name ${path}`;
  const chain: ConfigFile[] = [];
  byPath.set(path, { project, path, chain });
  return loadChain(project.id, path, read, chain);
}

/** Path-valued compiler inputs as `[key, resolved path]`; a bare `extends` is a package specifier. */
function compilerInputs(file: ConfigFile, own: boolean): [string, string][] {
  const { config } = file;
  const options = asObject(config.compilerOptions) ?? {};
  const defaultInclude = own && config.include === undefined && config.files === undefined;
  const fields: [string, unknown][] = [
    ["extends", config.extends],
    ["include", defaultInclude ? "**/*" : config.include],
    ["files", config.files],
    ...PATH_OPTIONS.map((key): [string, unknown] => [`compilerOptions.${key}`, options[key]]),
    ["compilerOptions.paths", Object.values(asObject(options.paths) ?? {}).flat()],
  ];
  const dir = posix.dirname(file.path);
  return fields.flatMap(([key, raw]) =>
    asList(raw).map((entry): [string, string] => {
      const value = String(entry);
      const verbatim = (key === "extends" && !value.startsWith(".")) || value.startsWith("/");
      return [key, verbatim ? value : posix.normalize(posix.join(dir, value))];
    }),
  );
}

function ambientRefusal(loaded: LoadedProject): Refusal {
  const { project } = loaded;
  const root = normalizeRepoPath(project.root).replace(/\/$/u, "");
  const reach = loaded.chain
    .flatMap((file, index) => compilerInputs(file, index === 0).map(([key, path]) => ({ file: file.path, key, path })))
    .find(({ path }) => path !== root && !path.startsWith(`${root}/`) && !matchesAny(project.inputs ?? [], path));
  return (
    reach &&
    `${reach.file} reaches ${reach.path} (${reach.key}) outside compiler project ${project.id} without a declared input`
  );
}

/** Where a project's own config chain sends its emitted files. */
function outputDirs(target: LoadedProject): { option: string; dir: string }[] {
  return target.chain.flatMap((file) => {
    const options = asObject(file.config.compilerOptions) ?? {};
    return OUTPUT_OPTIONS.flatMap((option) => {
      const value = options[option];
      return typeof value === "string"
        ? [{ option, dir: posix.normalize(posix.join(posix.dirname(file.path), value)) }]
        : [];
    });
  });
}

/**
 * The entries of each directory in the working tree, or why one cannot be listed. Only a directory that is
 * not there (ENOENT) or a file on its path (ENOTDIR) lists none; any other error proves nothing absent.
 */
function workingTreeEntries(root: string, dirs: readonly string[]): string[] | string {
  const entries: string[] = [];
  for (const dir of new Set(dirs)) {
    try {
      entries.push(...readdirSync(join(root, dir)).map((name) => `${dir}/${name}`));
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return `cannot list ${dir} in the working tree (${code}), so its outputs are not proven absent`;
      }
    }
  }
  return entries;
}

/** One listing of a referenced project's files: those searched for its output directories, and those beside its sources. */
type OutputListing = { label: string; outputs: readonly string[]; besideSources: readonly string[] };

function outputRefusal(
  edge: string,
  target: LoadedProject,
  listing: OutputListing,
  candidateFiles: readonly string[],
): Refusal {
  for (const { option, dir } of outputDirs(target)) {
    if (listing.outputs.some((file) => file.startsWith(`${dir}/`))) {
      return `${edge}, whose ${option} ${dir} holds ${listing.label} outputs; stale generated declarations are not proof`;
    }
  }
  const beside = listing.besideSources.find(
    (file) =>
      file.endsWith(".tsbuildinfo") ||
      (file.endsWith(".d.ts") && [".ts", ".tsx"].some((ext) => candidateFiles.includes(`${file.slice(0, -5)}${ext}`))),
  );
  return (
    beside &&
    `${edge}, whose outputs beside its sources include ${listing.label} ${beside}; stale generated declarations are not proof`
  );
}

/**
 * A referenced project's emitted declarations and build info are stale outputs, not evidence of its current
 * API: a narrowed `-p` compile reads them in place of the project's sources. Tracked ones are checked, then
 * those an earlier build left in the working tree, untracked or ignored.
 */
function staleOutputRefusal(
  referrer: LoadedProject,
  target: LoadedProject,
  candidateFiles: readonly string[],
  root: string,
): Refusal {
  const edge = `compiler project ${referrer.project.id} references ${target.project.id}`;
  const sourceDir = posix.dirname(target.path);
  const inSource = candidateFiles.filter((file) => file.startsWith(`${sourceDir}/`));
  const present = workingTreeEntries(root, [
    ...outputDirs(target).map(({ dir }) => dir),
    ...inSource.map((file) => posix.dirname(file)),
  ]);
  if (typeof present === "string") return `${edge}, but ${present}`;
  return (
    outputRefusal(
      edge,
      target,
      { label: "tracked", outputs: candidateFiles, besideSources: inSource },
      candidateFiles,
    ) ??
    outputRefusal(edge, target, { label: "working-tree", outputs: present, besideSources: present }, candidateFiles)
  );
}

/** The tsconfig each of `file`'s project references names, or why one names none. */
function referencedConfigs(file: ConfigFile): string[] | string {
  const paths: string[] = [];
  for (const entry of asList(file.config.references)) {
    const ref = asObject(entry)?.path;
    if (typeof ref !== "string") return `${file.path} has a reference without a path`;
    paths.push(tsconfigFile(normalizeRepoPath(posix.join(posix.dirname(file.path), ref))));
  }
  return paths;
}

function referenceRefusal(
  loaded: LoadedProject,
  byPath: ReadonlyMap<string, LoadedProject>,
  candidateFiles: readonly string[],
  root: string,
): Refusal {
  const declared = new Set(loaded.project.references ?? []);
  const evidenced = new Map<string, LoadedProject>();
  const paths = referencedConfigs({ path: loaded.path, config: ownConfig(loaded) });
  if (typeof paths === "string") return paths;
  for (const path of paths) {
    const target = byPath.get(path);
    if (!target) return `${loaded.path} references ${path}, which is not a declared compiler project`;
    const id = target.project.id;
    if (!declared.has(id))
      return `${loaded.path} references compiler project ${id}, which ${loaded.project.id} does not declare`;
    evidenced.set(id, target);
  }
  const missing = [...declared].find((id) => !evidenced.has(id));
  if (missing) {
    return `compiler project ${loaded.project.id} declares reference ${missing}, but ${loaded.path} does not reference it`;
  }
  return [...evidenced.values()]
    .map((target) => staleOutputRefusal(loaded, target, candidateFiles, root))
    .find(Boolean);
}

/**
 * A composite project's compiler refuses a source file outside its own file list (TS6307), unless a
 * project reference maps it to declarations; without `composite` an undeclared edge compiles silently.
 * Every `composite` in the extends chain must be true, so an override cannot hide a `false`.
 */
function compositeRefusal(loaded: LoadedProject): Refusal {
  const values = loaded.chain
    .map((file) => asObject(file.config.compilerOptions)?.composite)
    .filter((value) => value !== undefined);
  if (values.length > 0 && values.every((value) => value === true)) return undefined;
  return `${loaded.path} does not set compilerOptions.composite: true, so the compiler does not refuse an import outside compiler project ${loaded.project.id}; an undeclared project edge is not proven absent`;
}

/**
 * A narrowed typecheck runs the changed projects' own commands from the configured full typecheck, so that
 * full typecheck must be exactly the declared projects' commands.
 */
function fullTypecheckRefusal(
  typecheck: readonly (readonly string[])[],
  projects: readonly AffectedTypecheckProject[],
): Refusal {
  const key = (argv: readonly string[]) => JSON.stringify(argv);
  const declared = new Set(projects.map((project) => key(project.command)));
  const undeclared = typecheck.find((argv) => !declared.has(key(argv)));
  if (undeclared) {
    return `the configured typecheck runs ${undeclared.join(" ")}, which is no declared compiler project's command`;
  }
  const configured = new Set(typecheck.map(key));
  const unrun = projects.find((project) => !configured.has(key(project.command)));
  return (
    unrun && `the configured typecheck never runs compiler project ${unrun.id}'s command ${unrun.command.join(" ")}`
  );
}

/** Verifies every declared project edge against the projects' compiler configs at the candidate revision. */
export async function verifyCompilerProjects(params: {
  projects: readonly AffectedTypecheckProject[];
  changedPaths: readonly string[];
  candidateFiles: readonly string[];
  /** The configured full typecheck, one argv per command. */
  typecheck: readonly (readonly string[])[];
  readConfig: ConfigReader;
  /** The working tree a narrowed typecheck compiles in. */
  root: string;
}): Promise<Verdict> {
  const refusal = await firstRefusal(params);
  return refusal ? { ok: false, reason: refusal } : { ok: true };
}

async function firstRefusal(params: Parameters<typeof verifyCompilerProjects>[0]): Promise<Refusal> {
  const unreferenced = params.changedPaths.find((path) => UNREFERENCED_IMPORTS.some((ext) => path.endsWith(ext)));
  if (unreferenced) {
    return `${unreferenced} is a declaration or JSON file, which any compiler project may import without a project reference`;
  }
  const configured = fullTypecheckRefusal(params.typecheck, params.projects);
  if (configured) return configured;
  const byPath = new Map<string, LoadedProject>();
  for (const project of params.projects) {
    const refusal = await loadProject(project, params.readConfig, byPath);
    if (refusal) return refusal;
  }
  return [...byPath.values()]
    .map(
      (loaded) =>
        ambientRefusal(loaded) ??
        referenceRefusal(loaded, byPath, params.candidateFiles, params.root) ??
        compositeRefusal(loaded),
    )
    .find(Boolean);
}
