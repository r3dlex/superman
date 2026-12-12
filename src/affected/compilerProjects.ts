/**
 * Compiler evidence for configured typecheck projects (spec §5.7 "Verified typecheck scope", ADR 0010). A
 * narrowed typecheck runs a subset of the configured full typecheck's own commands (André, 2026-12-12): the
 * full typecheck must be exactly one `tsrs --noEmit -p <config>` command per declared project, each declared
 * project edge must match the project's own compiler config, no declared project may have emitted outputs a
 * compile could read in place of its sources, no project may compile a changed file it does not select, and no
 * workspace package may be linked into a node_modules a project resolves through. Every check returns the
 * reason it refuses narrowing, or undefined.
 */
import { readdirSync, realpathSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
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

/** What a project's command may start with: nothing, or the `pnpm exec` launcher superman's own config uses. */
const LAUNCHERS = [[], ["pnpm", "exec"]];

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
 * The tsconfig a project's command compiles, when the command is exactly `tsrs --noEmit -p|--project <config>`,
 * alone or after a known launcher (André, 2026-12-12). Any other flag can change what the compile proves: under
 * `--composite false` tsrs 0.20.1 no longer refuses an undeclared edge (TS6307), and build mode or a second `-p`
 * (tsrs compiles only the last) is not one compile under the project's own config.
 */
function compiledConfig(command: readonly string[]): string | undefined {
  const [tool, noEmit, flag, config] = command.slice(-4);
  const launcher = JSON.stringify(command.slice(0, -4));
  const exact =
    LAUNCHERS.some((known) => JSON.stringify(known) === launcher) &&
    tool === "tsrs" &&
    noEmit === "--noEmit" &&
    PROJECT_FLAGS.includes(flag);
  return exact ? config : undefined;
}

async function loadProject(
  project: AffectedTypecheckProject,
  read: ConfigReader,
  byPath: Map<string, LoadedProject>,
): Promise<Refusal> {
  const value = compiledConfig(project.command);
  if (!value) {
    return `compiler project ${project.id} argv ${project.command.join(" ")} is not exactly tsrs --noEmit -p <config>, alone or after pnpm exec`;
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

/** Every path-valued compiler input of a project's config chain, with the config and option naming it. */
function chainInputs(loaded: LoadedProject): { file: string; key: string; path: string }[] {
  const ownDir = posix.dirname(loaded.path);
  return loaded.chain.flatMap((file, index) =>
    compilerInputs(file, ownDir, index === 0).map(([key, path]) => ({ file: file.path, key, path })),
  );
}

/** A project's root, from the repository root, without a trailing slash. */
function projectRoot(project: AffectedTypecheckProject): string {
  return normalizeRepoPath(project.root).replace(/\/$/u, "");
}

function ambientRefusal(loaded: LoadedProject): Refusal {
  const { project } = loaded;
  const root = projectRoot(project);
  const reach = chainInputs(loaded).find(
    ({ path }) => path !== root && !path.startsWith(`${root}/`) && !matchesAny(project.inputs ?? [], path),
  );
  return (
    reach &&
    `${reach.file} reaches ${reach.path} (${reach.key}) outside compiler project ${project.id} without a declared input`
  );
}

/**
 * A project is selected by its match and inputs, but compiles what its include and files name (a name without a
 * wildcard may be a directory, so each also covers what lies below it). A changed file it could compile but does
 * not select would be skipped by a narrowed typecheck: two configs sharing a root, say, one of them a test config.
 */
function compiledRefusal(loaded: LoadedProject, changedPaths: readonly string[]): Refusal {
  const { project } = loaded;
  const compiled = chainInputs(loaded)
    .filter(({ key }) => key === "include" || key === "files")
    .flatMap(({ path }) => [path, `${path}/**`]);
  const selecting = [...project.match, ...(project.inputs ?? [])];
  const skipped = changedPaths.find((path) => matchesAny(compiled, path) && !matchesAny(selecting, path));
  return (
    skipped &&
    `compiler project ${project.id} can compile changed ${skipped} (include/files), which its match and inputs do not select, so a narrowed typecheck could skip it`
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

/** A project root and every directory above it, up to the repository root ("."). */
function ancestry(root: string): string[] {
  const segments = root.split("/");
  return [".", ...segments.map((_, index) => segments.slice(0, index + 1).join("/"))];
}

/** Each entry of the node_modules `dirs`, and of every scope (`@scope`) among them, or why one cannot be listed. */
function packageEntries(root: string, dirs: readonly string[]): Found<string[]> {
  const top = workingTreeEntries(root, dirs);
  if (!top.ok) return top;
  const scoped = workingTreeEntries(
    root,
    top.value.filter((entry) => posix.basename(entry).startsWith("@")),
  );
  return scoped.ok ? { ok: true, value: [...top.value, ...scoped.value] } : scoped;
}

/** Where a working-tree entry resolves, as segments from the repository root, or why it does not resolve. */
function resolvedEntry(root: string, entry: string): Found<string[]> {
  try {
    return { ok: true, value: relative(realpathSync(root), realpathSync(join(root, entry))).split(sep) };
  } catch (error) {
    return { ok: false, reason: `cannot resolve ${entry} in the working tree (${(error as { code?: string }).code})` };
  }
}

/**
 * An import resolved through a node_modules link into the repository compiles that package's sources with no
 * project reference, and composite never raises TS6307 for it (tsrs 0.20.1): a pnpm or hoisted workspace link
 * is an undeclared project edge. Read in the root's node_modules and each one up a declared project's root: every
 * package entry, scoped ones included.
 */
function workspaceLinkRefusal(projects: readonly AffectedTypecheckProject[], root: string): Refusal {
  const dirs = projects.flatMap((project) =>
    ancestry(projectRoot(project)).map((dir) => posix.join(dir, "node_modules")),
  );
  const entries = packageEntries(root, dirs);
  if (!entries.ok) return `${entries.reason}, so no workspace package link is proven absent`;
  for (const entry of entries.value) {
    const target = resolvedEntry(root, entry);
    if (!target.ok) return `${target.reason}, so no workspace package link is proven absent`;
    if (target.value[0] !== ".." && !target.value.includes("node_modules")) {
      return `${entry} links to ${target.value.join("/")}, inside the repository: a compiler project imports it by package name with no project reference and no TS6307, so an undeclared project edge is not proven absent`;
    }
  }
  return undefined;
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
  const projectRefusal = [...byPath.values()]
    .map(
      (loaded) =>
        ambientRefusal(loaded) ??
        referenceRefusal(loaded, byPath) ??
        compositeRefusal(loaded) ??
        outputRefusal(loaded, params.checkout) ??
        compiledRefusal(loaded, params.changedPaths),
    )
    .find(Boolean);
  return projectRefusal ?? workspaceLinkRefusal(params.projects, params.checkout.root);
}
