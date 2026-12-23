import { posix } from "node:path";
import type { AffectedTypecheckProject } from "../config.ts";
import { matchesAny } from "../glob.ts";
import { asObject } from "../json.ts";
import { normalizeRepoPath } from "./forceFull.ts";
import {
  type Found,
  localPackageRefusal,
  symlinkRefusal,
  workingTreeEntries,
  workspaceLinkRefusal,
} from "./workingTree.ts";

type Verdict = { ok: true } | { ok: false; reason: string };

type Refusal = string | undefined;

type ConfigReader = (path: string) => Promise<string | undefined>;

type ConfigFile = { path: string; config: Record<string, unknown> };

type LoadedProject = { project: AffectedTypecheckProject; path: string; chain: ConfigFile[] };

type Checkout = { candidateFiles: readonly string[]; root: string };

type OutputRule = { where: string; dir: string; holds: (file: string) => boolean };

const UNREFERENCED_IMPORTS = [".d.ts", ".d.mts", ".d.cts", ".json"];

const PATH_OPTIONS = ["baseUrl", "rootDir", "rootDirs", "typeRoots"] as const;

const OUTPUT_DIRS = ["outDir", "declarationDir"] as const;

const OUTPUT_FILES = ["outFile", "tsBuildInfoFile"] as const;

const DECLARATIONS = [
  [".tsx", ".d.ts"],
  [".ts", ".d.ts"],
  [".mts", ".d.mts"],
  [".cts", ".d.cts"],
] as const;

const CONFIG_DIR = `\${configDir}`;

const PROJECT_FLAGS = ["-p", "--project"];

const LAUNCHERS = [[], ["pnpm", "exec"]];

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
}

function tsconfigFile(path: string): string {
  return path.endsWith(".json") ? path : `${path}/tsconfig.json`;
}

function parseObject(raw: string): Record<string, unknown> | undefined {
  try {
    return asObject(JSON.parse(raw));
  } catch {}
}

function ownConfig(loaded: LoadedProject): Record<string, unknown> {
  return (loaded.chain[0] as ConfigFile).config;
}

function resolveOption(file: ConfigFile, ownDir: string, value: string): string {
  if (value.startsWith("/")) return value;
  return value.startsWith(CONFIG_DIR)
    ? posix.join(ownDir, value.slice(CONFIG_DIR.length))
    : posix.join(posix.dirname(file.path), value);
}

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

function chainInputs(loaded: LoadedProject): { file: string; key: string; path: string }[] {
  const ownDir = posix.dirname(loaded.path);
  return loaded.chain.flatMap((file, index) =>
    compilerInputs(file, ownDir, index === 0).map(([key, path]) => ({ file: file.path, key, path })),
  );
}

function projectRoot(project: AffectedTypecheckProject): string {
  return normalizeRepoPath(project.root).replace(/\/$/u, "");
}

function outsideInputs(loaded: LoadedProject): { file: string; key: string; path: string }[] {
  const root = projectRoot(loaded.project);
  return chainInputs(loaded).filter(({ path }) => path !== root && !path.startsWith(`${root}/`));
}

const WILDCARDS = ["*", "?"];

function inputDirectory(path: string): string {
  const dir = posix.dirname(path);
  return WILDCARDS.some((wildcard) => dir.includes(wildcard)) ? inputDirectory(dir) : dir;
}

function ambientRefusal(loaded: LoadedProject): Refusal {
  const { project } = loaded;
  const reach = outsideInputs(loaded).find(({ path }) => !matchesAny(project.inputs ?? [], path));
  return (
    reach &&
    `${reach.file} reaches ${reach.path} (${reach.key}) outside compiler project ${project.id} without a declared input`
  );
}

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

function besideOutput(file: string, candidateFiles: readonly string[]): boolean {
  return (
    file.endsWith(".tsbuildinfo") ||
    DECLARATIONS.some(
      ([source, declaration]) =>
        file.endsWith(declaration) && candidateFiles.includes(`${file.slice(0, -declaration.length)}${source}`),
    )
  );
}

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
    candidateFiles.filter((file) => ownDir === "." || file.startsWith(`${ownDir}/`)).map((file) => posix.dirname(file)),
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

function escapesRepoRoot(path: string): boolean {
  return path.startsWith("/") || path === ".." || path.startsWith("../") || path.includes("/../");
}

function outputRefusal(loaded: LoadedProject, checkout: Checkout): Refusal {
  const { id } = loaded.project;
  const rules = outputRules(loaded, checkout.candidateFiles);
  const escaping = rules.find((rule) => escapesRepoRoot(rule.dir));
  if (escaping) {
    return `compiler project ${id} output path ${escaping.dir} escapes repository root`;
  }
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

function compositeRefusal(loaded: LoadedProject): Refusal {
  const values = loaded.chain
    .map((file) => asObject(file.config.compilerOptions)?.composite)
    .filter((value) => value !== undefined);
  if (values.length > 0 && values.every((value) => value === true)) return undefined;
  return `${loaded.path} does not set compilerOptions.composite: true, so the compiler does not refuse an import outside compiler project ${loaded.project.id}; an undeclared project edge is not proven absent`;
}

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

export async function verifyCompilerProjects(params: {
  projects: readonly AffectedTypecheckProject[];
  changedPaths: readonly string[];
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
  const loaded = [...byPath.values()];
  const projectRefusal = loaded
    .map(
      (loaded) =>
        ambientRefusal(loaded) ??
        referenceRefusal(loaded, byPath) ??
        compositeRefusal(loaded) ??
        outputRefusal(loaded, params.checkout) ??
        compiledRefusal(loaded, params.changedPaths),
    )
    .find(Boolean);
  const read = loaded.flatMap((each) => [
    projectRoot(each.project),
    ...outsideInputs(each).map(({ path }) => inputDirectory(path)),
  ]);
  return (
    projectRefusal ??
    (await localPackageRefusal(params.checkout.candidateFiles, params.readConfig)) ??
    symlinkRefusal(read, params.checkout.root) ??
    workspaceLinkRefusal(read, params.checkout.root)
  );
}
