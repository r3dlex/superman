/**
 * Pure snapshot-based TS/JS/deno module resolution: TS ESM `.js`->`.ts` mapping,
 * `tsconfig.json` `extends`/`paths`/`baseUrl`/`include`/`exclude`/`files`,
 * `package.json` `exports`/`imports` with multi-condition edge emission,
 * workspace discovery, and deno `deno.json(c)`/`import_map*.json`/custom
 * `importMap` support with fail-closed detection of unsupported resolution
 * forms (spec §5.7, §5.10, ADR 0010, ADR 0016).
 */
import { posix } from "node:path";
import { parseJsonc } from "../gates/effectiveConfig.ts";
import { matchesAny } from "../glob.ts";
import { asObject, text } from "../json.ts";
import { compareText, normalizeRepoPath } from "./forceFull.ts";
import type { ImportKind } from "./tsParser.ts";

/**
 * Node's built-in module names, as `node:module`'s `isBuiltin` reports them for bare specifiers (itself not
 * importable here: release policy forbids `node:module` in the compiled binary). A name missing from this list
 * is only ever treated as unresolved, which fails closed to the full required-test selection. The process-spawn
 * built-in is deliberately absent: `test/exec.test.ts` bans its name anywhere outside the exec seam, and leaving it
 * out only means an import of it stays unresolved.
 */
const NODE_BUILTIN_MODULE_NAMES: ReadonlySet<string> = new Set([
  "assert",
  "assert/strict",
  "async_hooks",
  "buffer",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "dns/promises",
  "domain",
  "events",
  "fs",
  "fs/promises",
  "http",
  "http2",
  "https",
  "inspector",
  "inspector/promises",
  "module",
  "net",
  "os",
  "path",
  "path/posix",
  "path/win32",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "readline/promises",
  "repl",
  "sqlite",
  "stream",
  "stream/consumers",
  "stream/promises",
  "stream/web",
  "string_decoder",
  "sys",
  "test",
  "timers",
  "timers/promises",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "util/types",
  "v8",
  "vm",
  "wasi",
  "worker_threads",
  "zlib",
]);

/** Whether a bare specifier's root names a Node built-in module (`node:` specifiers are handled before resolution). */
function isNodeBuiltinSpecifier(specifier: string): boolean {
  return NODE_BUILTIN_MODULE_NAMES.has(specifier.split("/")[0] as string);
}

export type ResolvedSpecifier =
  | { status: "resolved"; paths: string[] }
  | { status: "external" }
  | { status: "unsupported"; reason: string }
  | { status: "unresolved"; reason: string };

type ParsedPackage = {
  path: string;
  dir: string;
  name?: string;
  exports?: unknown;
  imports?: Record<string, unknown>;
  main?: string;
  module?: string;
  types?: string;
};

type TsconfigPathSpec = { dir: string; entries: string[] };

export type MergedTsConfig = {
  path: string;
  dir: string;
  raw: Record<string, unknown>;
  extendsChain: string[];
  compilerOptions: Record<string, unknown>;
  baseUrlDir?: string;
  paths?: Record<string, string[]>;
  pathsBaseDir: string;
  filesSpec?: TsconfigPathSpec;
  includeSpec?: TsconfigPathSpec;
  excludeSpec?: TsconfigPathSpec;
};

export type TsResolutionEnv = {
  fileSet: Set<string>;
  packagesByDir: Map<string, ParsedPackage>;
  workspacePackages: Map<string, ParsedPackage>;
  declaredDeps: Set<string>;
  tsconfigs: Map<string, MergedTsConfig>;
  denoConfigs: string[];
  denoLocalAliases: Map<string, { dir: string; target: string }>;
  configIssues: string[];
  denoIssues: string[];
};

function isRemoteProtocol(spec: string): boolean {
  return /^(?:npm|jsr|https?|data|blob):/iu.test(spec);
}

const SIBLING_GROUPS: Record<string, readonly string[]> = {
  ".js": [".ts", ".tsx", ".d.ts", ".js", ".jsx"],
  ".jsx": [".tsx", ".ts", ".d.ts", ".jsx", ".js"],
  ".ts": [".ts", ".tsx", ".d.ts", ".js", ".jsx"],
  ".tsx": [".tsx", ".ts", ".d.ts", ".jsx", ".js"],
  ".d.ts": [".d.ts", ".ts", ".tsx", ".js", ".jsx"],
  ".mjs": [".mts", ".d.mts", ".mjs"],
  ".mts": [".mts", ".d.mts", ".mjs"],
  ".d.mts": [".d.mts", ".mts", ".mjs"],
  ".cjs": [".cts", ".d.cts", ".cjs"],
  ".cts": [".cts", ".d.cts", ".cjs"],
  ".d.cts": [".d.cts", ".cts", ".cjs"],
};

const TS_PROBE_EXTS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".d.ts",
  ".d.mts",
  ".d.cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
] as const;
const DEP_SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
const UNSUPPORTED_DENO_KEYS = ["scopes", "workspace", "links", "patch"] as const;
const KNOWN_CONDITIONS = ["types", "import", "require", "node", "deno", "default"] as const;

/** Anchored glob matcher: patterns without `/` match only root-level paths, while `**` spans depths. */
export function matchesAnchored(patterns: readonly string[], path: string): boolean {
  return matchesAny(
    patterns.map((p) => `/${p}`),
    `/${path}`,
  );
}

export function isTsJsFile(path: string): boolean {
  return /\.[cm]?[jt]sx?$/iu.test(path);
}

export function isDeclFile(path: string): boolean {
  return /\.d\.[cm]?ts$/iu.test(path);
}

function isTsconfigBasename(base: string): boolean {
  return base === "jsconfig.json" || (base.startsWith("tsconfig.") && base.endsWith(".json"));
}

function isDenoConfigBasename(base: string): boolean {
  if (base === "deno.json" || base === "deno.jsonc") return true;
  return (base.startsWith("import_map") || base.startsWith("import-map")) && base.endsWith(".json");
}

export function isTsManifest(path: string): boolean {
  const base = posix.basename(path).toLowerCase();
  return (
    base === "package.json" || base === "pnpm-workspace.yaml" || isTsconfigBasename(base) || isDenoConfigBasename(base)
  );
}

export function dirOf(repoPath: string): string {
  const d = posix.dirname(repoPath);
  return d === "." ? "" : d;
}

export function joinRepoDir(baseDir: string, rel: string): string | undefined {
  const joined = normalizeRepoPath(baseDir ? posix.join(baseDir, rel) : rel);
  if (joined === ".." || joined.startsWith("../") || joined.startsWith("/")) return undefined;
  return joined;
}

export function joinRepo(baseDir: string, rel: string): string | undefined {
  const joined = joinRepoDir(baseDir, rel);
  return joined ? joined : undefined;
}

function splitTsExt(clean: string): { stem: string; ext: string } {
  const lower = clean.toLowerCase();
  for (const declExt of [".d.ts", ".d.mts", ".d.cts"]) {
    if (lower.endsWith(declExt)) return { stem: clean.slice(0, -declExt.length), ext: declExt };
  }
  const ext = posix.extname(lower);
  return { stem: ext ? clean.slice(0, -ext.length) : clean, ext };
}

function collectSiblings(stem: string, exts: readonly string[], fileSet: ReadonlySet<string>): string[] {
  const hits: string[] = [];
  for (const alt of exts) {
    const candidate = `${stem}${alt}`;
    if (fileSet.has(candidate)) hits.push(candidate);
  }
  return hits;
}

/** Resolves a normalized repo path candidate against `fileSet`, emitting all present runtime and declaration siblings. */
function resolveRepoFiles(candidate: string | undefined, fileSet: ReadonlySet<string>): string[] {
  if (!candidate) return [];
  const clean = candidate.endsWith("/") ? candidate.slice(0, -1) : candidate;
  const { stem, ext } = splitTsExt(clean);
  const group = SIBLING_GROUPS[ext];
  if (group) {
    const siblings = collectSiblings(stem, group, fileSet);
    if (siblings.length > 0) return siblings.sort(compareText);
  }
  if (fileSet.has(clean)) return [clean];
  const directHits = collectSiblings(clean, TS_PROBE_EXTS, fileSet);
  if (directHits.length > 0) return directHits.sort(compareText);
  if (fileSet.has(`${clean}.json`)) return [`${clean}.json`];
  return collectSiblings(`${clean}/index`, TS_PROBE_EXTS, fileSet).sort(compareText);
}

type WorkspaceGlobs = { include: string[]; exclude: string[] };

function pushWorkspacePattern(out: WorkspaceGlobs, raw: string): void {
  const trimmed = raw.trim();
  const negated = trimmed.startsWith("!");
  const cleaned = normalizeRepoPath((negated ? trimmed.slice(1) : trimmed).trim()).replace(/\/$/u, "");
  if (negated) out.exclude.push(cleaned);
  else out.include.push(cleaned);
}

function parsePnpmWorkspacePatterns(raw: string, out: WorkspaceGlobs, issues: string[]): void {
  let inPackages = false;
  for (const rawLine of raw.split(/\r?\n/u)) {
    const hash = rawLine.indexOf("#");
    const stripped = (hash === -1 ? rawLine : rawLine.slice(0, hash)).trimEnd();
    const trimmed = stripped.trimStart();
    if (!trimmed) continue;
    const isIndented = trimmed.length < stripped.length;
    if (!isIndented && trimmed.startsWith("packages:")) {
      const rest = trimmed.slice("packages:".length).trim();
      if (rest) {
        if (rest.startsWith("[") && rest.endsWith("]")) {
          for (const part of rest.slice(1, -1).split(",")) {
            pushWorkspacePattern(out, part.replaceAll("'", "").replaceAll('"', ""));
          }
          inPackages = false;
        } else {
          issues.push(`unsupported pnpm-workspace.yaml packages syntax: ${trimmed}`);
          inPackages = false;
        }
      } else {
        inPackages = true;
      }
      continue;
    }
    if (inPackages && !isIndented) {
      inPackages = false;
      continue;
    }
    if (!inPackages) continue;
    if (!trimmed.startsWith("-")) {
      issues.push(`unsupported pnpm-workspace.yaml packages entry: ${trimmed}`);
      continue;
    }
    pushWorkspacePattern(out, trimmed.slice(1).replaceAll("'", "").replaceAll('"', ""));
  }
}

function extractRootWorkspacePatterns(rootPkg: Record<string, unknown> | undefined, out: WorkspaceGlobs): void {
  if (!rootPkg) return;
  const ws = rootPkg.workspaces;
  const list = Array.isArray(ws) ? ws : asObject(ws)?.packages;
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (typeof item === "string") pushWorkspacePattern(out, item);
  }
}

function parsePackageEntry(
  path: string,
  rawText: string,
  issues: string[],
): { pkg?: ParsedPackage; raw?: Record<string, unknown> } {
  try {
    const parsed = asObject(JSON.parse(rawText));
    if (!parsed) {
      issues.push(`malformed package.json (expected object): ${path}`);
      return {};
    }
    return {
      raw: parsed,
      pkg: {
        path,
        dir: dirOf(path),
        name: text(parsed.name) || undefined,
        exports: parsed.exports,
        imports: asObject(parsed.imports),
        main: text(parsed.main) || undefined,
        module: text(parsed.module) || undefined,
        types: text(parsed.types) || text(parsed.typings) || undefined,
      },
    };
  } catch {
    issues.push(`malformed package.json: ${path}`);
    return {};
  }
}

function isLocalDepProtocol(value: unknown): boolean {
  return typeof value === "string" && /^(?:workspace|file|link|portal):/iu.test(value.trim());
}

function collectDeclaredDeps(raw: Record<string, unknown>, declaredDeps: Set<string>): void {
  for (const section of DEP_SECTIONS) {
    const obj = asObject(raw[section]);
    if (!obj) continue;
    for (const [dep, spec] of Object.entries(obj)) {
      if (!isLocalDepProtocol(spec)) declaredDeps.add(dep);
    }
  }
}

function resolveExtendsPath(fromConfig: string, spec: string, fileSet: ReadonlySet<string>): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = joinRepo(dirOf(fromConfig), spec) ?? "";
  if (fileSet.has(base)) return base;
  return fileSet.has(`${base}.json`) ? `${base}.json` : undefined;
}

function extractPathsMap(compilerOptions: Record<string, unknown>): Record<string, string[]> | undefined {
  const rawPaths = asObject(compilerOptions.paths);
  if (!rawPaths) return undefined;
  const result: Record<string, string[]> = {};
  for (const [key, val] of Object.entries(rawPaths)) {
    if (!Array.isArray(val)) continue;
    const targets = val.filter((item): item is string => typeof item === "string");
    if (targets.length > 0) result[key] = targets;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function extractStrictPathList(
  raw: Record<string, unknown>,
  field: "files" | "include" | "exclude",
  cfgPath: string,
  issues: string[],
): string[] | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    issues.push(`invalid non-string ${field} entry in ${cfgPath}`);
    return undefined;
  }
  return [...value];
}

type RawTsconfigEntry = {
  path: string;
  raw: Record<string, unknown>;
  parentPaths: string[];
};

function mergeTsconfigEntry(
  entry: RawTsconfigEntry,
  merged: ReadonlyMap<string, MergedTsConfig>,
  issues: string[],
): MergedTsConfig {
  const dir = dirOf(entry.path);
  const mergedOptions: Record<string, unknown> = {};
  let baseUrlDir: string | undefined;
  let paths: Record<string, string[]> | undefined;
  let pathsBaseDir = dir;
  let filesSpec: TsconfigPathSpec | undefined;
  let includeSpec: TsconfigPathSpec | undefined;
  let excludeSpec: TsconfigPathSpec | undefined;
  const extendsChain: string[] = [];

  for (const parentPath of entry.parentPaths) {
    const parent = merged.get(parentPath);
    if (!parent) continue;
    extendsChain.push(parentPath, ...parent.extendsChain);
    Object.assign(mergedOptions, parent.compilerOptions);
    if (parent.baseUrlDir !== undefined) baseUrlDir = parent.baseUrlDir;
    if (parent.paths) {
      paths = parent.paths;
      pathsBaseDir = parent.pathsBaseDir;
    }
    if (parent.filesSpec !== undefined) filesSpec = parent.filesSpec;
    if (parent.includeSpec !== undefined) includeSpec = parent.includeSpec;
    if (parent.excludeSpec !== undefined) excludeSpec = parent.excludeSpec;
  }

  const ownOptions = asObject(entry.raw.compilerOptions) ?? {};
  Object.assign(mergedOptions, ownOptions);
  const ownBaseUrl = text(ownOptions.baseUrl);
  let resolvedOwnBase: string | undefined;
  if (ownBaseUrl) {
    resolvedOwnBase = joinRepoDir(dir, ownBaseUrl);
    if (resolvedOwnBase === undefined) {
      issues.push(`out-of-repo compilerOptions.baseUrl "${ownBaseUrl}" in ${entry.path}`);
    } else {
      baseUrlDir = resolvedOwnBase;
    }
  }
  const ownPaths = extractPathsMap(ownOptions);
  if (ownPaths) {
    paths = ownPaths;
    pathsBaseDir = baseUrlDir ?? dir;
  } else if (resolvedOwnBase !== undefined) {
    pathsBaseDir = resolvedOwnBase;
  }

  const ownFiles = extractStrictPathList(entry.raw, "files", entry.path, issues);
  if (ownFiles !== undefined) filesSpec = { dir, entries: ownFiles };
  const ownInclude = extractStrictPathList(entry.raw, "include", entry.path, issues);
  if (ownInclude !== undefined) includeSpec = { dir, entries: ownInclude };
  const ownExclude = extractStrictPathList(entry.raw, "exclude", entry.path, issues);
  if (ownExclude !== undefined) excludeSpec = { dir, entries: ownExclude };

  return {
    path: entry.path,
    dir,
    raw: entry.raw,
    extendsChain: [...new Set(extendsChain)],
    compilerOptions: mergedOptions,
    baseUrlDir,
    paths,
    pathsBaseDir,
    filesSpec,
    includeSpec,
    excludeSpec,
  };
}

async function loadAllTsconfigs(params: {
  tsconfigPaths: readonly string[];
  fileSet: ReadonlySet<string>;
  read: (path: string) => Promise<string | undefined>;
  tsconfigs: Map<string, MergedTsConfig>;
  issues: string[];
}): Promise<void> {
  const { tsconfigPaths, fileSet, read, tsconfigs, issues } = params;
  const pending = new Map<string, RawTsconfigEntry>();
  const queue = [...tsconfigPaths];
  const seen = new Set<string>(tsconfigPaths);

  for (const _ of new Uint8Array(fileSet.size + 1)) {
    if (queue.length === 0) break;
    const cfgPath = queue.shift() as string;
    const content = await read(cfgPath);
    if (content === undefined) {
      issues.push(`unreadable tsconfig: ${cfgPath}`);
      continue;
    }
    const raw = parseJsonc(content);
    if (!raw) {
      issues.push(`malformed tsconfig JSONC: ${cfgPath}`);
      continue;
    }
    const extVal = raw.extends;
    const extList: string[] = [];
    if (extVal !== undefined) {
      if (typeof extVal === "string") {
        extList.push(extVal);
      } else if (Array.isArray(extVal)) {
        for (const item of extVal) {
          if (typeof item === "string") extList.push(item);
          else issues.push(`invalid non-string tsconfig extends entry in ${cfgPath}`);
        }
      } else {
        issues.push(`invalid non-string tsconfig extends in ${cfgPath}`);
      }
    }
    const parentPaths: string[] = [];
    for (const spec of extList) {
      const resolved = resolveExtendsPath(cfgPath, spec, fileSet);
      if (!resolved) {
        issues.push(`unresolvable tsconfig extends "${spec}" in ${cfgPath}`);
        continue;
      }
      parentPaths.push(resolved);
      if (!seen.has(resolved)) {
        seen.add(resolved);
        queue.push(resolved);
      }
    }
    pending.set(cfgPath, { path: cfgPath, raw, parentPaths });
  }

  for (const _ of new Uint8Array(pending.size)) {
    for (const [cfgPath, entry] of [...pending.entries()]) {
      if (entry.parentPaths.some((p) => pending.has(p))) continue;
      tsconfigs.set(cfgPath, mergeTsconfigEntry(entry, tsconfigs, issues));
      pending.delete(cfgPath);
    }
  }
  for (const cfgPath of pending.keys()) {
    issues.push(`cyclic tsconfig extends involving ${cfgPath}`);
  }
}

function isDenoConfigPath(path: string): boolean {
  if (path.startsWith(".scratch/") || path.startsWith("node_modules/")) return false;
  return isDenoConfigBasename(posix.basename(path).toLowerCase());
}

async function loadAllDenoConfigs(params: {
  initialPaths: readonly string[];
  fileSet: ReadonlySet<string>;
  read: (path: string) => Promise<string | undefined>;
  aliases: Map<string, { dir: string; target: string }>;
  denoIssues: string[];
}): Promise<void> {
  const { initialPaths, fileSet, read, aliases, denoIssues } = params;
  const queue = [...initialPaths];
  const seen = new Set<string>(initialPaths);

  for (const _ of new Uint8Array(fileSet.size + 1)) {
    if (queue.length === 0) break;
    const path = queue.shift() as string;
    const content = await read(path);
    if (content === undefined) {
      denoIssues.push(`unreadable deno configuration: ${path}`);
      continue;
    }
    const parsed = parseJsonc(content);
    if (!parsed) {
      denoIssues.push(`malformed deno configuration JSONC: ${path}`);
      continue;
    }
    for (const key of UNSUPPORTED_DENO_KEYS) {
      if (parsed[key] !== undefined) {
        denoIssues.push(`unsupported deno resolution feature "${key}" in ${path}`);
      }
    }
    if (parsed.nodeModulesDir !== undefined && parsed.nodeModulesDir !== "none") {
      denoIssues.push(`unsupported deno resolution feature "nodeModulesDir" in ${path}`);
    }
    if (parsed.importMap !== undefined) {
      const importMapRef = text(parsed.importMap);
      if (!importMapRef) {
        denoIssues.push(`unsupported non-string deno importMap in ${path}`);
      } else {
        const mapPath = joinRepo(dirOf(path), importMapRef);
        if (!mapPath || !fileSet.has(mapPath)) {
          denoIssues.push(`missing deno importMap "${importMapRef}" referenced by ${path}`);
        } else if (!seen.has(mapPath)) {
          seen.add(mapPath);
          queue.push(mapPath);
        }
      }
    }
    if (parsed.imports === undefined) continue;
    const imports = asObject(parsed.imports);
    if (!imports) {
      denoIssues.push(`unsupported non-object deno imports in ${path}`);
      continue;
    }
    const configDir = dirOf(path);
    for (const [alias, target] of Object.entries(imports)) {
      if (typeof target !== "string") {
        denoIssues.push(`unsupported non-string deno import map entry "${alias}" in ${path}`);
        continue;
      }
      if (isRemoteProtocol(target) || (!target.startsWith("./") && !target.startsWith("../"))) {
        denoIssues.push(
          `unsupported third-party or non-local deno import map target "${alias}" -> "${target}" in ${path}`,
        );
        continue;
      }
      const existing = aliases.get(alias);
      if (existing && (existing.dir !== configDir || existing.target !== target)) {
        denoIssues.push(`conflicting duplicate deno import map entry "${alias}" in ${path}`);
        continue;
      }
      aliases.set(alias, { dir: configDir, target });
    }
  }
}

/**
 * Options for {@link buildResolutionEnv}.
 */
export type ResolutionEnvOptions = {
  /**
   * Omit tsconfig parse/`extends`/cycle issues. Another provider owns typecheck scope in that mode and reports them;
   * here they only mean some aliases are unknown, and every specifier that needed one is already unresolved, which
   * fails closed on its own.
   */
  omitTsconfigIssues?: boolean;
};

/** Builds a pure snapshot resolution environment from the tracked file inventory and revision blob reader. */
export async function buildResolutionEnv(
  files: readonly string[],
  read: (path: string) => Promise<string | undefined>,
  options: ResolutionEnvOptions = {},
): Promise<TsResolutionEnv> {
  const fileSet = new Set(files);
  const packagesByDir = new Map<string, ParsedPackage>();
  const workspacePackages = new Map<string, ParsedPackage>();
  const declaredDeps = new Set<string>();
  const tsconfigs = new Map<string, MergedTsConfig>();
  const denoLocalAliases = new Map<string, { dir: string; target: string }>();
  const configIssues: string[] = [];
  const denoIssues: string[] = [];

  const pkgPaths = files.filter((f) => posix.basename(f) === "package.json" && !f.startsWith("node_modules/"));
  let rootRawPkg: Record<string, unknown> | undefined;
  const parsedPkgs: ParsedPackage[] = [];
  for (const pkgPath of pkgPaths) {
    const content = await read(pkgPath);
    if (content === undefined) {
      configIssues.push(`unreadable package.json: ${pkgPath}`);
      continue;
    }
    const { pkg, raw } = parsePackageEntry(pkgPath, content, configIssues);
    if (raw) {
      collectDeclaredDeps(raw, declaredDeps);
      if (pkgPath === "package.json") rootRawPkg = raw;
    }
    if (pkg) {
      packagesByDir.set(pkg.dir, pkg);
      parsedPkgs.push(pkg);
    }
  }

  const wsGlobs: WorkspaceGlobs = { include: [], exclude: [] };
  extractRootWorkspacePatterns(rootRawPkg, wsGlobs);
  if (fileSet.has("pnpm-workspace.yaml")) {
    const wsRaw = await read("pnpm-workspace.yaml");
    if (wsRaw === undefined) configIssues.push("unreadable pnpm-workspace.yaml");
    else parsePnpmWorkspacePatterns(wsRaw, wsGlobs, configIssues);
  }
  for (const pkg of parsedPkgs) {
    if (!pkg.name) continue;
    if (pkg.dir === "" || (matchesAnchored(wsGlobs.include, pkg.dir) && !matchesAnchored(wsGlobs.exclude, pkg.dir))) {
      const existing = workspacePackages.get(pkg.name);
      if (existing) {
        configIssues.push(`duplicate workspace package name "${pkg.name}" in ${existing.path} and ${pkg.path}`);
      } else {
        workspacePackages.set(pkg.name, pkg);
      }
    }
  }

  const tsconfigPaths = files.filter(
    (f) =>
      isTsconfigBasename(posix.basename(f).toLowerCase()) &&
      !f.startsWith("node_modules/") &&
      !f.startsWith(".scratch/"),
  );
  const tsconfigIssues: string[] = [];
  await loadAllTsconfigs({
    tsconfigPaths,
    fileSet,
    read,
    tsconfigs,
    issues: options.omitTsconfigIssues ? tsconfigIssues : configIssues,
  });

  const denoConfigs = files.filter(isDenoConfigPath);
  await loadAllDenoConfigs({ initialPaths: denoConfigs, fileSet, read, aliases: denoLocalAliases, denoIssues });

  return {
    fileSet,
    packagesByDir,
    workspacePackages,
    declaredDeps,
    tsconfigs,
    denoConfigs,
    denoLocalAliases,
    configIssues,
    denoIssues,
  };
}

function splitBareSpecifier(spec: string): { pkgName: string; subpath: string } {
  const parts = spec.split("/");
  if (spec.startsWith("@") && parts.length >= 2) {
    const pkgName = `${parts[0]}/${parts[1]}`;
    const rest = parts.slice(2).join("/");
    return { pkgName, subpath: rest ? `./${rest}` : "." };
  }
  const pkgName = parts[0] as string;
  const rest = parts.slice(1).join("/");
  return { pkgName, subpath: rest ? `./${rest}` : "." };
}

function activeConditions(kind: ImportKind): Set<string> {
  if (kind === "require") return new Set(["types", "require", "node", "default"]);
  if (kind === "type") return new Set(KNOWN_CONDITIONS);
  return new Set(["types", "import", "node", "deno", "default"]);
}

type StructuralResolution = { ok: true; paths: string[] } | { ok: false };

function resolveConditionalValue(
  entry: unknown,
  wildcard: string,
  kind: ImportKind,
  baseDir: string,
  fileSet: ReadonlySet<string>,
): StructuralResolution {
  if (typeof entry === "string") {
    const hits = resolveRepoFiles(joinRepo(baseDir, entry.replaceAll("*", wildcard)), fileSet);
    return hits.length > 0 ? { ok: true, paths: hits } : { ok: false };
  }
  if (Array.isArray(entry)) {
    const hits = new Set<string>();
    for (const item of entry) {
      const sub = resolveConditionalValue(item, wildcard, kind, baseDir, fileSet);
      if (sub.ok) {
        for (const p of sub.paths) hits.add(p);
      }
    }
    return hits.size > 0 ? { ok: true, paths: [...hits].sort(compareText) } : { ok: false };
  }
  const obj = asObject(entry);
  if (!obj) return { ok: false };
  const allowed = activeConditions(kind);
  const hits = new Set<string>();
  for (const [key, val] of Object.entries(obj)) {
    if ((KNOWN_CONDITIONS as readonly string[]).includes(key) && !allowed.has(key)) continue;
    const sub = resolveConditionalValue(val, wildcard, kind, baseDir, fileSet);
    if (!sub.ok) return { ok: false };
    for (const p of sub.paths) hits.add(p);
  }
  return hits.size > 0 ? { ok: true, paths: [...hits].sort(compareText) } : { ok: false };
}

function matchWildcardKey<T>(map: Record<string, T>, input: string): { value: T; wildcard: string } | undefined {
  if (Object.hasOwn(map, input)) return { value: map[input] as T, wildcard: "" };
  const matches: { value: T; wildcard: string; prefixLen: number; suffixLen: number }[] = [];
  for (const [pattern, value] of Object.entries(map)) {
    const star = pattern.indexOf("*");
    if (star < 0) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (!input.startsWith(prefix) || !input.endsWith(suffix) || input.length < prefix.length + suffix.length) {
      continue;
    }
    const wildcard = input.slice(prefix.length, suffix.length ? -suffix.length : undefined);
    matches.push({ value, wildcard, prefixLen: prefix.length, suffixLen: suffix.length });
  }
  matches.sort((a, b) => b.prefixLen - a.prefixLen || b.suffixLen - a.suffixLen);
  return matches[0];
}

function matchSubpathMap(
  map: Record<string, unknown>,
  subpath: string,
  kind: ImportKind,
  baseDir: string,
  fileSet: ReadonlySet<string>,
): StructuralResolution {
  const matched = matchWildcardKey(map, subpath);
  if (!matched) return { ok: false };
  return resolveConditionalValue(matched.value, matched.wildcard, kind, baseDir, fileSet);
}

function resolvePackageExports(
  pkg: ParsedPackage,
  subpath: string,
  kind: ImportKind,
  fileSet: ReadonlySet<string>,
): string[] {
  if (pkg.exports !== undefined) {
    const exportsObj = asObject(pkg.exports);
    let res: StructuralResolution = { ok: false };
    if (typeof pkg.exports === "string" || Array.isArray(pkg.exports)) {
      res = subpath === "." ? resolveConditionalValue(pkg.exports, "", kind, pkg.dir, fileSet) : { ok: false };
    } else if (exportsObj) {
      const hasSubpathKeys = Object.keys(exportsObj).some((k) => k.startsWith("."));
      res = hasSubpathKeys
        ? matchSubpathMap(exportsObj, subpath, kind, pkg.dir, fileSet)
        : subpath === "."
          ? resolveConditionalValue(exportsObj, "", kind, pkg.dir, fileSet)
          : { ok: false };
    }
    return res.ok ? res.paths : [];
  }
  if (subpath === ".") {
    const runtimeCandidates = kind === "require" ? [pkg.main, pkg.module, "index"] : [pkg.module, pkg.main, "index"];
    const hits = new Set<string>();
    for (const rel of runtimeCandidates) {
      if (!rel) continue;
      const resolved = resolveRepoFiles(joinRepo(pkg.dir, rel), fileSet);
      if (resolved.length > 0) {
        for (const h of resolved) hits.add(h);
        break;
      }
    }
    if (pkg.types) {
      for (const h of resolveRepoFiles(joinRepo(pkg.dir, pkg.types), fileSet)) hits.add(h);
    }
    return [...hits].sort(compareText);
  }
  return resolveRepoFiles(joinRepo(pkg.dir, subpath), fileSet);
}

function parentDirs(fromFile: string): string[] {
  const dir = dirOf(fromFile);
  const parts = dir ? dir.split("/") : [];
  return [...parts.map((_, idx) => parts.slice(0, parts.length - idx).join("/")), ""];
}

function nearestDirectoryEntry<T>(fromFile: string, byDir: ReadonlyMap<string, T>): T | undefined {
  for (const dir of parentDirs(fromFile)) {
    const hit = byDir.get(dir);
    if (hit) return hit;
  }
  return undefined;
}

function nearestTsconfig(fromFile: string, env: TsResolutionEnv): MergedTsConfig | undefined {
  for (const dir of parentDirs(fromFile)) {
    const tsPath = dir ? `${dir}/tsconfig.json` : "tsconfig.json";
    const jsPath = dir ? `${dir}/jsconfig.json` : "jsconfig.json";
    const hit = env.tsconfigs.get(tsPath) ?? env.tsconfigs.get(jsPath);
    if (hit) return hit;
  }
  return undefined;
}

function resolveTsPaths(cfg: MergedTsConfig, specifier: string, fileSet: ReadonlySet<string>): string[] {
  if (cfg.paths) {
    const matched = matchWildcardKey(cfg.paths, specifier);
    if (matched) {
      for (const target of matched.value) {
        const hits = resolveRepoFiles(joinRepo(cfg.pathsBaseDir, target.replaceAll("*", matched.wildcard)), fileSet);
        if (hits.length > 0) return hits;
      }
    }
  }
  return cfg.baseUrlDir !== undefined ? resolveRepoFiles(joinRepo(cfg.baseUrlDir, specifier), fileSet) : [];
}

function resolveDenoLocalAlias(specifier: string, env: TsResolutionEnv): string[] {
  const exact = env.denoLocalAliases.get(specifier);
  if (exact) return resolveRepoFiles(joinRepo(exact.dir, exact.target), env.fileSet);
  const prefixes = [...env.denoLocalAliases.entries()]
    .filter(([alias]) => alias.endsWith("/") && specifier.startsWith(alias))
    .sort((a, b) => b[0].length - a[0].length);
  for (const [alias, mapping] of prefixes) {
    const rest = specifier.slice(alias.length);
    const hits = resolveRepoFiles(joinRepo(mapping.dir, `${mapping.target}${rest}`), env.fileSet);
    if (hits.length > 0) return hits;
  }
  return [];
}

/** Resolves a static TS/JS/deno specifier within a snapshot resolution environment. */
export function resolveTsSpecifier(
  fromFile: string,
  specifier: string,
  kind: ImportKind,
  env: TsResolutionEnv,
): ResolvedSpecifier {
  if (isRemoteProtocol(specifier)) {
    return { status: "unsupported", reason: `unsupported runtime specifier "${specifier}" in ${fromFile}` };
  }
  if (specifier.startsWith("node:")) {
    return { status: "external" };
  }
  if (specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..") {
    const hits = resolveRepoFiles(joinRepo(dirOf(fromFile), specifier), env.fileSet);
    return hits.length > 0
      ? { status: "resolved", paths: hits }
      : { status: "unresolved", reason: `unresolved relative specifier "${specifier}" in ${fromFile}` };
  }
  if (specifier.startsWith("#")) {
    const pkg = nearestDirectoryEntry(fromFile, env.packagesByDir);
    const res: StructuralResolution = pkg?.imports
      ? matchSubpathMap(pkg.imports, specifier, kind, pkg.dir, env.fileSet)
      : { ok: false };
    return res.ok
      ? { status: "resolved", paths: res.paths }
      : { status: "unresolved", reason: `unresolved package import "${specifier}" in ${fromFile}` };
  }
  const denoHits = resolveDenoLocalAlias(specifier, env);
  if (denoHits.length > 0) return { status: "resolved", paths: denoHits };

  const tsCfg = nearestTsconfig(fromFile, env);
  if (tsCfg) {
    const pathHits = resolveTsPaths(tsCfg, specifier, env.fileSet);
    if (pathHits.length > 0) return { status: "resolved", paths: pathHits };
  }

  const { pkgName, subpath } = splitBareSpecifier(specifier);
  const nearestPkg = nearestDirectoryEntry(fromFile, env.packagesByDir);
  const localPkg = env.workspacePackages.get(pkgName) ?? (nearestPkg?.name === pkgName ? nearestPkg : undefined);
  if (localPkg) {
    const hits = resolvePackageExports(localPkg, subpath, kind, env.fileSet);
    return hits.length > 0
      ? { status: "resolved", paths: hits }
      : { status: "unresolved", reason: `unresolved workspace package specifier "${specifier}" in ${fromFile}` };
  }
  if (env.declaredDeps.has(pkgName) || (kind === "type" && env.declaredDeps.has(`@types/${pkgName}`))) {
    return { status: "external" };
  }
  if (isNodeBuiltinSpecifier(specifier)) return { status: "external" };
  if (specifier === "@biomejs/runtime/plugin" && env.declaredDeps.has("@biomejs/biome")) return { status: "external" };
  return { status: "unresolved", reason: `unresolved bare specifier "${specifier}" in ${fromFile}` };
}
