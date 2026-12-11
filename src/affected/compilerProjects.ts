/**
 * Compiler evidence for configured typecheck projects (spec §5.7 "Verified
 * typecheck scope", ADR 0010): each declared project edge must match the
 * project's own compiler config before its argv may narrow G2's typecheck.
 */
import { posix } from "node:path";
import type { AffectedTypecheckProject } from "../config.ts";
import { matchesAny } from "../glob.ts";
import { asObject } from "../json.ts";
import { normalizeRepoPath } from "./forceFull.ts";

type Verdict = { ok: true } | { ok: false; reason: string };

/** Files the compiler never emits, so even a composite project imports them with no reference (no TS6307). */
const UNREFERENCED_IMPORTS = [".d.ts", ".d.mts", ".d.cts", ".json"];

type LoadedProject = { project: AffectedTypecheckProject; path: string; config: Record<string, unknown> };

function configPath(project: AffectedTypecheckProject): string | undefined {
  const flag = project.command.findIndex((arg) => arg === "-p" || arg === "--project");
  const value = flag === -1 ? undefined : project.command[flag + 1];
  if (!value) return undefined;
  const path = normalizeRepoPath(value);
  return path.endsWith(".json") ? path : `${path}/tsconfig.json`;
}

function parseObject(raw: string): Record<string, unknown> | undefined {
  try {
    return asObject(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

async function loadProject(
  project: AffectedTypecheckProject,
  readConfig: (path: string) => Promise<string | undefined>,
): Promise<LoadedProject | string> {
  const path = configPath(project);
  if (!path) return `compiler project ${project.id} argv does not name its tsconfig (-p/--project)`;
  const raw = await readConfig(path);
  if (raw === undefined) return `cannot read ${path} for compiler project ${project.id}`;
  const config = parseObject(raw);
  if (!config) return `${path} for compiler project ${project.id} is not a strict JSON object`;
  return { project, path, config };
}

function evidencedReferences(
  loaded: LoadedProject,
  byPath: ReadonlyMap<string, LoadedProject>,
): { ok: true; ids: Set<string> } | { ok: false; reason: string } {
  const raw = Array.isArray(loaded.config.references) ? loaded.config.references : [];
  const declared = new Set(loaded.project.references ?? []);
  const ids = new Set<string>();
  for (const entry of raw) {
    const ref = asObject(entry)?.path;
    if (typeof ref !== "string") return { ok: false, reason: `${loaded.path} has a reference without a path` };
    const resolved = normalizeRepoPath(posix.join(posix.dirname(loaded.path), ref));
    const path = resolved.endsWith(".json") ? resolved : `${resolved}/tsconfig.json`;
    const target = byPath.get(path);
    if (!target)
      return { ok: false, reason: `${loaded.path} references ${path}, which is not a declared compiler project` };
    const id = target.project.id;
    if (!declared.has(id)) {
      return {
        ok: false,
        reason: `${loaded.path} references compiler project ${id}, which ${loaded.project.id} does not declare`,
      };
    }
    ids.add(id);
  }
  return { ok: true, ids };
}

function trackedOutputs(
  referrer: LoadedProject,
  target: LoadedProject,
  candidateFiles: readonly string[],
): string | undefined {
  const options = asObject(target.config.compilerOptions);
  for (const option of ["outDir", "declarationDir"] as const) {
    const value = options?.[option];
    if (typeof value !== "string") continue;
    const dir = posix.normalize(posix.join(posix.dirname(target.path), value));
    if (!candidateFiles.some((file) => file.startsWith(`${dir}/`))) continue;
    return `compiler project ${referrer.project.id} references ${target.project.id}, whose ${option} ${dir} holds tracked outputs; stale generated declarations are not proof`;
  }
  return undefined;
}

function verifyReferences(
  loaded: LoadedProject,
  byId: ReadonlyMap<string, LoadedProject>,
  byPath: ReadonlyMap<string, LoadedProject>,
  candidateFiles: readonly string[],
): string | undefined {
  const evidenced = evidencedReferences(loaded, byPath);
  if (!evidenced.ok) return evidenced.reason;
  for (const ref of loaded.project.references ?? []) {
    if (!evidenced.ids.has(ref)) {
      return `compiler project ${loaded.project.id} declares reference ${ref}, but ${loaded.path} does not reference it`;
    }
    const stale = trackedOutputs(loaded, byId.get(ref) as LoadedProject, candidateFiles);
    if (stale) return stale;
  }
  return undefined;
}

function listed(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
}

function compilerOptionPaths(options: Record<string, unknown> | undefined): [string, unknown][] {
  const paths = asObject(options?.paths) ?? {};
  return [
    ...listed(options?.baseUrl).map((value): [string, unknown] => ["compilerOptions.baseUrl", value]),
    ...listed(options?.rootDir).map((value): [string, unknown] => ["compilerOptions.rootDir", value]),
    ...listed(options?.rootDirs).map((value): [string, unknown] => ["compilerOptions.rootDirs", value]),
    ...listed(options?.typeRoots).map((value): [string, unknown] => ["compilerOptions.typeRoots", value]),
    ...Object.values(paths)
      .flatMap(listed)
      .map((value): [string, unknown] => ["compilerOptions.paths", value]),
  ];
}

/** Path-valued compiler inputs as `[key, resolved path]`; a bare `extends` is a package specifier. */
function compilerInputs(loaded: LoadedProject): [string, string][] {
  const dir = posix.dirname(loaded.path);
  const { config } = loaded;
  const include = config.include === undefined && config.files === undefined ? ["**/*"] : config.include;
  const entries: [string, unknown][] = [
    ...listed(config.extends).map((value): [string, unknown] => ["extends", value]),
    ...listed(include).map((value): [string, unknown] => ["include", value]),
    ...listed(config.files).map((value): [string, unknown] => ["files", value]),
    ...compilerOptionPaths(asObject(config.compilerOptions)),
  ];
  return entries.map(([key, raw]) => {
    const value = String(raw);
    const verbatim = (key === "extends" && !value.startsWith(".")) || value.startsWith("/");
    return [key, verbatim ? value : posix.normalize(posix.join(dir, value))];
  });
}

function verifyAmbientInputs(loaded: LoadedProject): string | undefined {
  const { project } = loaded;
  const root = normalizeRepoPath(project.root).replace(/\/$/u, "");
  for (const [key, path] of compilerInputs(loaded)) {
    if (path === root || path.startsWith(`${root}/`) || matchesAny(project.inputs ?? [], path)) continue;
    return `${loaded.path} reaches ${path} (${key}) outside compiler project ${project.id} without a declared input`;
  }
  return undefined;
}

/**
 * A composite project's compiler refuses a source file outside its own file list (TS6307), unless a
 * project reference maps it to declarations; without `composite` an undeclared edge compiles silently.
 */
function verifyComposite(loaded: LoadedProject): string | undefined {
  if (asObject(loaded.config.compilerOptions)?.composite === true) return undefined;
  return `${loaded.path} does not set compilerOptions.composite: true, so the compiler does not refuse an import outside compiler project ${loaded.project.id}; an undeclared project edge is not proven absent`;
}

/** Verifies every declared project edge against the projects' compiler configs at the candidate revision. */
export async function verifyCompilerProjects(params: {
  projects: readonly AffectedTypecheckProject[];
  changedPaths: readonly string[];
  candidateFiles: readonly string[];
  readConfig: (path: string) => Promise<string | undefined>;
}): Promise<Verdict> {
  const unreferenced = params.changedPaths.find((path) => UNREFERENCED_IMPORTS.some((ext) => path.endsWith(ext)));
  if (unreferenced) {
    return {
      ok: false,
      reason: `${unreferenced} is a declaration or JSON file, which any compiler project may import without a project reference`,
    };
  }
  const byId = new Map<string, LoadedProject>();
  const byPath = new Map<string, LoadedProject>();
  for (const project of params.projects) {
    const entry = await loadProject(project, params.readConfig);
    if (typeof entry === "string") return { ok: false, reason: entry };
    const twin = byPath.get(entry.path);
    if (twin)
      return { ok: false, reason: `compiler projects ${twin.project.id} and ${project.id} both name ${entry.path}` };
    byId.set(project.id, entry);
    byPath.set(entry.path, entry);
  }
  for (const entry of byId.values()) {
    const reason =
      verifyAmbientInputs(entry) ??
      verifyReferences(entry, byId, byPath, params.candidateFiles) ??
      verifyComposite(entry);
    if (reason) return { ok: false, reason };
  }
  return { ok: true };
}
