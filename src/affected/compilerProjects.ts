/**
 * Compiler evidence for configured typecheck projects (spec §5.7 "Verified typecheck scope", ADR 0010). A
 * narrowed typecheck runs a subset of the configured full typecheck's own commands (André, 2026-12-12): the
 * full typecheck must be one `tsrs --noEmit -p <config>` command per declared project, each declared project
 * edge must match the project's own compiler config, and no declared project may have emitted outputs a
 * compile could read in place of its sources. Every check returns the reason it refuses narrowing, or undefined.
 */
import { readdirSync } from "node:fs";
import { join, posix } from "node:path";
import type { AffectedTypecheckProject } from "../config.ts";
import { matchesAny } from "../glob.ts";
import { asObject } from "../json.ts";
import { normalizeRepoPath } from "./forceFull.ts";

type Verdict = { ok: true } | { ok: false; reason: string };

/** What a check read, or why it could not read it. */
type Found<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Why narrowing is refused, or undefined when the compiler evidence holds. */
type Refusal = string | undefined;

type ConfigReader = (path: string) => Promise<string | undefined>;

type ConfigFile = { path: string; config: Record<string, unknown> };

/** A project's own tsconfig first, then every tsconfig it extends by relative path. */
type LoadedProject = { project: AffectedTypecheckProject; path: string; chain: ConfigFile[] };

/** The candidate's tracked files and the working tree a narrowed typecheck compiles in. */
type Checkout = { candidateFiles: readonly string[]; root: string };

/** A place a declared project emits files: the directory to list, and which files there are its outputs. */
type OutputRule = { where: string; dir: string; holds: (file: string) => boolean };

/** Files the compiler never emits, so even a composite project imports them with no reference (no TS6307). */
const UNREFERENCED_IMPORTS = [".d.ts", ".d.mts", ".d.cts", ".json"];

const PATH_OPTIONS = ["baseUrl", "rootDir", "rootDirs", "typeRoots"] as const;

/** Options naming a directory that receives emitted files. */
const OUTPUT_DIRS = ["outDir", "declarationDir"] as const;

/** Options naming one emitted file; an `outFile`'s declarations and build info are named after its stem. */
const OUTPUT_FILES = ["outFile", "tsBuildInfoFile"] as const;

/** Each source extension and the declaration the compiler emits beside it. */
const DECLARATIONS = [
  [".tsx", ".d.ts"],
  [".ts", ".d.ts"],
  [".mts", ".d.mts"],
  [".cts", ".d.cts"],
] as const;

/** TypeScript's template for the directory of the config being compiled, at the start of a path option. */
const CONFIG_DIR = `\${configDir}`;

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

/** A path `file` names, from the repository root; `${configDir}` is the compiled project's own directory. */
function resolveOption(file: ConfigFile, ownDir: string, value: string): string {
  return value.startsWith(CONFIG_DIR)
    ? posix.join(ownDir, value.slice(CONFIG_DIR.length))
    : posix.join(posix.dirname(file.path), value);
}

/**
 * Reads `path` and every tsconfig it extends into `chain`. A Set visits each path once, so an extends cycle
 * ends without a guard a mutant could remove. A package config is not read here, so its options are unknown.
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
      if (!parent.startsWith(".")) {
        return `${next} extends ${parent}, which is not a relative path, so compiler project ${owner}'s inherited options are not verified`;
      }
      pending.add(posix.join(posix.dirname(next), parent));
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

/** Path-valued compiler inputs as `[key, resolved path]`; an absolute path stays as written. */
function compilerInputs(file: ConfigFile, ownDir: string, own: boolean): [string, string][] {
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
  return fields.flatMap(([key, raw]) =>
    asList(raw).map((entry): [string, string] => {
      const value = String(entry);
      return [key, value.startsWith("/") ? value : resolveOption(file, ownDir, value)];
    }),
  );
}

function ambientRefusal(loaded: LoadedProject): Refusal {
  const { project } = loaded;
  const root = normalizeRepoPath(project.root).replace(/\/$/u, "");
  const ownDir = posix.dirname(loaded.path);
  const reach = loaded.chain
    .flatMap((file, index) =>
      compilerInputs(file, ownDir, index === 0).map(([key, path]) => ({ file: file.path, key, path })),
    )
    .find(({ path }) => path !== root && !path.startsWith(`${root}/`) && !matchesAny(project.inputs ?? [], path));
  return (
    reach &&
    `${reach.file} reaches ${reach.path} (${reach.key}) outside compiler project ${project.id} without a declared input`
  );
}

function dirRule(option: string, path: string): OutputRule {
  return { where: `${option} ${path}`, dir: path, holds: (file) => file.startsWith(`${path}/`) };
}

function fileRule(option: string, path: string): OutputRule {
  const { dir, name } = posix.parse(path);
  const stem = posix.join(dir, name);
  return { where: `${option} ${path}`, dir, holds: (file) => file === path || file.startsWith(`${stem}.`) };
}

/** A build info file, or the declaration the compiler emits beside a tracked source. */
function besideOutput(file: string, candidateFiles: readonly string[]): boolean {
  return (
    file.endsWith(".tsbuildinfo") ||
    DECLARATIONS.some(
      ([source, declaration]) =>
        file.endsWith(declaration) && candidateFiles.includes(`${file.slice(0, -declaration.length)}${source}`),
    )
  );
}

/**
 * Where a declared project emits files: every output option in its config chain, overridden or not, and each
 * directory holding its tracked files (declarations and build info beside its sources).
 */
function outputRules(loaded: LoadedProject, candidateFiles: readonly string[]): OutputRule[] {
  const ownDir = posix.dirname(loaded.path);
  const located = loaded.chain.flatMap((file) => {
    const options = asObject(file.config.compilerOptions) ?? {};
    const at = (option: string): string[] => {
      const value = options[option];
      return typeof value === "string" ? [resolveOption(file, ownDir, value)] : [];
    };
    return [
      ...OUTPUT_DIRS.flatMap((option) => at(option).map((path) => dirRule(option, path))),
      ...OUTPUT_FILES.flatMap((option) => at(option).map((path) => fileRule(option, path))),
    ];
  });
  const sourceDirs = new Set(
    candidateFiles.filter((file) => file.startsWith(`${ownDir}/`)).map((file) => posix.dirname(file)),
  );
  const beside = [...sourceDirs].map(
    (dir): OutputRule => ({
      where: "beside its sources",
      dir,
      holds: (file) => posix.dirname(file) === dir && besideOutput(file, candidateFiles),
    }),
  );
  return [...located, ...beside];
}

/**
 * The entries of each directory in the working tree, or why one cannot be listed. Only a directory that is
 * not there (ENOENT) or a file on its path (ENOTDIR) lists none; any other error proves nothing absent.
 */
function workingTreeEntries(root: string, dirs: readonly string[]): Found<string[]> {
  const entries: string[] = [];
  for (const dir of new Set(dirs)) {
    try {
      entries.push(...readdirSync(join(root, dir)).map((name) => posix.join(dir, name)));
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return { ok: false, reason: `cannot list ${dir} in the working tree (${code})` };
      }
    }
  }
  return { ok: true, value: entries };
}

/**
 * Emitted declarations and build info are not evidence of a project's current sources: a compile reads them
 * in their place (André, 2026-12-12: no declared project's outputs may be present). Tracked ones are checked,
 * then those an earlier build or typecheck left in the working tree, untracked or ignored.
 */
function outputRefusal(loaded: LoadedProject, checkout: Checkout): Refusal {
  const { id } = loaded.project;
  const rules = outputRules(loaded, checkout.candidateFiles);
  const present = workingTreeEntries(
    checkout.root,
    rules.map((rule) => rule.dir),
  );
  if (!present.ok) return `${present.reason}, so compiler project ${id}'s outputs are not proven absent`;
  for (const [label, files] of [
    ["tracked", checkout.candidateFiles],
    ["working-tree", present.value],
  ] as const) {
    for (const rule of rules) {
      const output = files.find(rule.holds);
      if (output)
        return `compiler project ${id} has ${label} output ${output} (${rule.where}); generated outputs are not proof`;
    }
  }
  return undefined;
}

/** The tsconfig each of `file`'s project references names, or why one names none. */
function referencedConfigs(file: ConfigFile): Found<string[]> {
  const paths: string[] = [];
  for (const entry of asList(file.config.references)) {
    const ref = asObject(entry)?.path;
    if (typeof ref !== "string") return { ok: false, reason: `${file.path} has a reference without a path` };
    paths.push(tsconfigFile(normalizeRepoPath(posix.join(posix.dirname(file.path), ref))));
  }
  return { ok: true, value: paths };
}

function referenceRefusal(loaded: LoadedProject, byPath: ReadonlyMap<string, LoadedProject>): Refusal {
  const declared = new Set(loaded.project.references ?? []);
  const evidenced = new Set<string>();
  const paths = referencedConfigs({ path: loaded.path, config: ownConfig(loaded) });
  if (!paths.ok) return paths.reason;
  for (const path of paths.value) {
    const target = byPath.get(path);
    if (!target) return `${loaded.path} references ${path}, which is not a declared compiler project`;
    const id = target.project.id;
    if (!declared.has(id))
      return `${loaded.path} references compiler project ${id}, which ${loaded.project.id} does not declare`;
    evidenced.add(id);
  }
  const missing = [...declared].find((id) => !evidenced.has(id));
  return (
    missing &&
    `compiler project ${loaded.project.id} declares reference ${missing}, but ${loaded.path} does not reference it`
  );
}

/**
 * A narrowed typecheck compiles each changed project alone under its own config, so a changed project with a
 * project reference, or one another project references, runs the full typecheck (André, 2026-12-12).
 */
export function projectEdgeRefusal(
  changed: readonly AffectedTypecheckProject[],
  reverse: ReadonlyMap<string, ReadonlySet<string>>,
): Refusal {
  for (const project of changed) {
    const reference = project.references?.[0];
    if (reference) {
      return `changed compiler project ${project.id} references ${reference}, so only the full typecheck compiles that edge`;
    }
    const [dependent] = reverse.get(project.id) as ReadonlySet<string>;
    if (dependent) {
      return `compiler project ${dependent} references changed compiler project ${project.id}, so only the full typecheck compiles that edge`;
    }
  }
  return undefined;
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
  /** The configured full typecheck, one argv per command. */
  typecheck: readonly (readonly string[])[];
  readConfig: ConfigReader;
  checkout: Checkout;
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
        referenceRefusal(loaded, byPath) ??
        compositeRefusal(loaded) ??
        outputRefusal(loaded, params.checkout),
    )
    .find(Boolean);
}
