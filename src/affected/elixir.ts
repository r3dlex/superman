/**
 * Elixir affected provider (Ticket 16, ADR 0010, spec §5.7).
 *
 * Detects Elixir repositories by root `mix.exs`, discovers umbrella apps from
 * `apps/*\/mix.exs` (or root `apps_path`) and their `in_umbrella: true` / sibling
 * `path:` edges across base and candidate revisions, and runs `elixir --version`
 * plus `mix xref graph --format json --output -` (Elixir >= 1.19) strictly
 * through `src/exec.ts` (SUP-002).
 *
 * Q16/Q35 conservative rules: required tests always select complete affected
 * apps and transitive reverse dependents using each app's complete configured
 * `mix test` command (never `--stale`, `--failed`, or `--dry-run`; never
 * narrowed by module-name hints). Missing, unsupported, incomplete, or
 * ambiguous evidence selects all required targets and falls back to the
 * configured whole-repository typecheck command. Elixir < 1.19 degrades cleanly
 * to app-level `precision: "package"` using the verified umbrella graph.
 */
import { posix } from "node:path";
import { type SupermanConfig, typecheckArgvs } from "../config.ts";
import { exec } from "../exec.ts";
import { asObject } from "../json.ts";
import {
  isSafeElixirPathSegment,
  lexElixir,
  type ParsedElixirApp,
  parseAppAtom,
  parseAppMixExs,
  parseRootAppsPath,
} from "./elixirMix.ts";
import { compareText, expandChangedPaths, normalizeRepoPath, type PathTouch } from "./forceFull.ts";
import type { AffectedProvider, AffectedProviderInput, ProviderOutput, ProviderTarget, RepoContext } from "./types.ts";

const RECORDED_ELIXIR_VERSION = "1.20.5";
const PROVIDER_VERSION = `superman 0.0.0 (recorded Elixir ${RECORDED_ELIXIR_VERSION})`;
const ELIXIR_TIMEOUT_MS = 60_000;
const MAX_XREF_BYTES = 16_777_216;

const FORBIDDEN_MIX_TEST_FLAGS = new Set([
  "--stale",
  "--failed",
  "--dry-run",
  "--profile-require",
  "--listen-on-stdin",
]);

const MIX_TEST_VALUE_FLAGS = new Set([
  "--only",
  "--exclude",
  "--include",
  "--seed",
  "--max-cases",
  "--max-failures",
  "--timeout",
  "--formatter",
  "--partitions",
  "--repeat-until-failure",
  "--slowest",
  "--slowest-modules",
  "--exit-status",
  "--export-coverage",
]);

export type ElixirVersion = {
  raw: string;
  major: number;
  minor: number;
  patch: number;
};

type XrefLabel = "compile" | "export" | "runtime";
type XrefGraph = Map<string, Map<string, XrefLabel>>;

type VerifiedElixirWorkspace = {
  ok: true;
  layout: "umbrella" | "single";
  apps: ParsedElixirApp[];
  appsByName: Map<string, ParsedElixirApp>;
  inUmbrellaReverse: Map<string, Set<string>>;
  deletedAppDirs: Set<string>;
};

type ElixirWorkspace = VerifiedElixirWorkspace | { ok: false; reason: string };
type ReverseEdge = { dependent: string; reason: string };

/** Parses the `Elixir X.Y.Z` line from `elixir --version` output. */
export function parseElixirVersion(output: string): ElixirVersion | undefined {
  const match = /^Elixir\s+((\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?)\b/mu.exec(output);
  if (!match) return undefined;
  return {
    raw: match[1] as string,
    major: Number(match[2]),
    minor: Number(match[3]),
    patch: Number(match[4]),
  };
}

/** `mix xref graph --format json` was introduced in Elixir 1.19.0. */
export function supportsXrefJson(version: Pick<ElixirVersion, "major" | "minor">): boolean {
  return version.major > 1 || (version.major === 1 && version.minor >= 19);
}

async function readRevisionFile(repo: RepoContext, revision: string, path: string): Promise<string | undefined> {
  if (revision === "UNBORN") return undefined;
  if (repo.staged && revision === "STAGED") {
    return (await repo.readBlob("", path)) ?? (await repo.readBlob(revision, path));
  }
  return repo.readBlob(revision, path);
}

function findUmbrellaManifests(files: readonly string[], appsDir: string): string[] {
  const prefix = `${appsDir}/`;
  const manifests: string[] = [];
  for (const file of files) {
    if (!file.startsWith(prefix) || !file.endsWith("/mix.exs")) continue;
    const sub = file.slice(prefix.length, -"/mix.exs".length);
    if (sub && !sub.includes("/")) manifests.push(file);
  }
  return [...new Set(manifests)].sort(compareText);
}

function addReverseDep(reverse: Map<string, Set<string>>, dependency: string, dependent: string): void {
  const set = reverse.get(dependency) ?? new Set<string>();
  set.add(dependent);
  reverse.set(dependency, set);
}

function resolveSiblingPathDep(
  appDir: string,
  relPath: string,
  appsByDir: ReadonlyMap<string, ParsedElixirApp>,
): ParsedElixirApp | undefined {
  const resolved = posix.normalize(`${appDir}/${relPath}`).replace(/\/$/u, "");
  return appsByDir.get(resolved);
}

function wireCandidateEdges(
  appsByName: ReadonlyMap<string, ParsedElixirApp>,
  appsByDir: ReadonlyMap<string, ParsedElixirApp>,
  reverse: Map<string, Set<string>>,
): { ok: true } | { ok: false; reason: string } {
  for (const app of appsByName.values()) {
    for (const dep of app.deps) {
      if (!appsByName.has(dep)) {
        return { ok: false, reason: `app :${app.name} references unknown umbrella dependency :${dep}` };
      }
      addReverseDep(reverse, dep, app.name);
    }
    for (const relPath of app.pathDeps) {
      const sibling = resolveSiblingPathDep(app.dir, relPath, appsByDir);
      if (!sibling) {
        return { ok: false, reason: `app :${app.name} uses unsupported external path dependency ${relPath}` };
      }
      addReverseDep(reverse, sibling.name, app.name);
    }
  }
  return { ok: true };
}

function wireBaseAppEdges(
  app: ParsedElixirApp,
  appsByName: ReadonlyMap<string, ParsedElixirApp>,
  appsByDir: ReadonlyMap<string, ParsedElixirApp>,
  reverse: Map<string, Set<string>>,
): void {
  if (!appsByName.has(app.name)) return;
  for (const dep of app.deps) addReverseDep(reverse, dep, app.name);
  for (const relPath of app.pathDeps) {
    const sibling = resolveSiblingPathDep(app.dir, relPath, appsByDir);
    if (sibling) addReverseDep(reverse, sibling.name, app.name);
  }
}

async function parseBaseUmbrellaEdges(params: {
  input: AffectedProviderInput;
  baseManifests: readonly string[];
  appsByName: ReadonlyMap<string, ParsedElixirApp>;
  appsByDir: ReadonlyMap<string, ParsedElixirApp>;
  reverse: Map<string, Set<string>>;
}): Promise<{ ok: true; deletedAppDirs: Set<string> } | { ok: false; reason: string }> {
  const { input, baseManifests, appsByName, appsByDir, reverse } = params;
  const deletedAppDirs = new Set<string>();
  if (input.base === "UNBORN") return { ok: true, deletedAppDirs };
  for (const manifest of baseManifests) {
    const dir = manifest.slice(0, -"/mix.exs".length);
    if (!appsByDir.has(dir)) {
      deletedAppDirs.add(dir);
      continue;
    }
    const content = await readRevisionFile(input.repo, input.base, manifest);
    if (content === undefined) return { ok: false, reason: `cannot read base ${manifest}` };
    const parsed = parseAppMixExs(content, dir);
    if (!parsed.ok) return parsed;
    wireBaseAppEdges(parsed.app, appsByName, appsByDir, reverse);
  }
  return { ok: true, deletedAppDirs };
}

async function discoverUmbrellaWorkspace(input: AffectedProviderInput, appsDir: string): Promise<ElixirWorkspace> {
  const candidateManifests = findUmbrellaManifests(input.repo.candidateFiles, appsDir);
  if (candidateManifests.length === 0) {
    return { ok: false, reason: `no umbrella app mix.exs files found under ${appsDir}/` };
  }
  const appsByName = new Map<string, ParsedElixirApp>();
  const appsByDir = new Map<string, ParsedElixirApp>();
  const reverse = new Map<string, Set<string>>();

  for (const manifest of candidateManifests) {
    const dir = manifest.slice(0, -"/mix.exs".length);
    const sub = dir.slice(appsDir.length + 1);
    if (!isSafeElixirPathSegment(sub)) {
      return { ok: false, reason: `unsafe umbrella app directory ${dir}` };
    }
    const content = await readRevisionFile(input.repo, input.head, manifest);
    if (content === undefined) return { ok: false, reason: `cannot read ${manifest}` };
    const parsed = parseAppMixExs(content, dir);
    if (!parsed.ok) return parsed;
    if (appsByName.has(parsed.app.name)) {
      return { ok: false, reason: `duplicate umbrella app name :${parsed.app.name}` };
    }
    appsByName.set(parsed.app.name, parsed.app);
    appsByDir.set(dir, parsed.app);
  }
  const edgeRes = wireCandidateEdges(appsByName, appsByDir, reverse);
  if (!edgeRes.ok) return edgeRes;
  const baseManifests = findUmbrellaManifests(input.repo.baseFiles, appsDir);
  const baseResult = await parseBaseUmbrellaEdges({ input, baseManifests, appsByName, appsByDir, reverse });
  if (!baseResult.ok) return baseResult;

  const apps = [...appsByName.values()].sort((left, right) => compareText(left.name, right.name));
  return {
    ok: true,
    layout: "umbrella",
    apps,
    appsByName,
    inUmbrellaReverse: reverse,
    deletedAppDirs: baseResult.deletedAppDirs,
  };
}

async function discoverElixirWorkspace(input: AffectedProviderInput): Promise<ElixirWorkspace> {
  const rootContent =
    (await readRevisionFile(input.repo, input.head, "mix.exs")) ??
    (await readRevisionFile(input.repo, input.base, "mix.exs"));
  if (rootContent === undefined) return { ok: false, reason: "cannot read root mix.exs" };
  const lexRes = lexElixir(rootContent);
  if (!lexRes.ok) return { ok: false, reason: `mix.exs: ${lexRes.reason}` };
  const appsPathRes = parseRootAppsPath(lexRes.lexed);
  if (!appsPathRes.ok) return appsPathRes;

  const appsDir = appsPathRes.appsPath ?? "apps";
  const rootAppRes = parseAppAtom(lexRes.lexed, "mix.exs");
  if (!rootAppRes.ok) return rootAppRes;
  const hasRootApp = rootAppRes.app !== undefined;
  const hasImplicitUmbrella =
    !hasRootApp &&
    (findUmbrellaManifests(input.repo.candidateFiles, appsDir).length > 0 ||
      findUmbrellaManifests(input.repo.baseFiles, appsDir).length > 0);
  if (appsPathRes.appsPath !== undefined || hasImplicitUmbrella) {
    return discoverUmbrellaWorkspace(input, appsDir);
  }

  const parsed = parseAppMixExs(rootContent, "");
  if (!parsed.ok) return parsed;
  if (parsed.app.deps.length > 0) {
    return {
      ok: false,
      reason: `mix.exs uses in_umbrella dependency :${parsed.app.deps[0] as string} without an umbrella workspace`,
    };
  }
  if (parsed.app.pathDeps.length > 0) {
    return { ok: false, reason: `mix.exs uses external path dependency ${parsed.app.pathDeps[0] as string}` };
  }
  const app = parsed.app;
  return {
    ok: true,
    layout: "single",
    apps: [app],
    appsByName: new Map([[app.name, app]]),
    inUmbrellaReverse: new Map([[app.name, new Set<string>()]]),
    deletedAppDirs: new Set<string>(),
  };
}

function extractXrefJsonText(stdout: string): string | undefined {
  const lines = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const banner = /^(?:==> |Compiling \d+ files?|Generated \S+ app)/u;
  const preludeOk = lines.slice(0, -1).every((line) => banner.test(line));
  return preludeOk ? lines[lines.length - 1] : undefined;
}

function isXrefLabel(value: unknown): value is XrefLabel {
  return value === "compile" || value === "export" || value === "runtime";
}

function parseXrefGraphJson(stdout: string): { ok: true; graph: XrefGraph } | { ok: false; reason: string } {
  const jsonText = extractXrefJsonText(stdout);
  if (!jsonText) return { ok: false, reason: "mix xref graph output is not valid JSON" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { ok: false, reason: "mix xref graph output is malformed JSON" };
  }
  const rootObj = asObject(parsed);
  if (!rootObj) return { ok: false, reason: "mix xref graph JSON root must be an object" };
  const graph: XrefGraph = new Map();
  for (const [source, rawSinks] of Object.entries(rootObj)) {
    const sinksObj = asObject(rawSinks);
    if (!sinksObj) return { ok: false, reason: `mix xref graph entry for ${source} must be an object` };
    const sinks = new Map<string, XrefLabel>();
    for (const [sink, label] of Object.entries(sinksObj)) {
      if (!isXrefLabel(label)) {
        return { ok: false, reason: `mix xref graph has unsupported edge label for ${source} -> ${sink}` };
      }
      sinks.set(sink, label);
    }
    graph.set(source, sinks);
  }
  return { ok: true, graph };
}

type ResolvedXrefNode =
  | { status: "ok"; repoPath: string; appName: string }
  | { status: "ambiguous" }
  | { status: "unresolved" };

function isExternalXrefPath(rawPath: string): boolean {
  const normalized = normalizeRepoPath(rawPath);
  return normalized.startsWith("deps/") || normalized.startsWith("_build/");
}

function resolveXrefPath(
  rawPath: string,
  workspace: VerifiedElixirWorkspace,
  candidateSet: ReadonlySet<string>,
): ResolvedXrefNode {
  const normalized = normalizeRepoPath(rawPath);
  if (workspace.layout === "single") {
    return candidateSet.has(normalized)
      ? { status: "ok", repoPath: normalized, appName: (workspace.apps[0] as ParsedElixirApp).name }
      : { status: "unresolved" };
  }
  for (const app of workspace.apps) {
    if (normalized.startsWith(`${app.dir}/`)) {
      return candidateSet.has(normalized)
        ? { status: "ok", repoPath: normalized, appName: app.name }
        : { status: "unresolved" };
    }
  }
  const matches = workspace.apps.filter((app) => candidateSet.has(`${app.dir}/${normalized}`));
  if (matches.length === 1) {
    const app = matches[0] as ParsedElixirApp;
    return { status: "ok", repoPath: `${app.dir}/${normalized}`, appName: app.name };
  }
  return matches.length === 0 ? { status: "unresolved" } : { status: "ambiguous" };
}

function isNonTestElixircDir(srcDir: string, app: ParsedElixirApp): boolean {
  return !app.testPaths.some((tp) => srcDir === tp || srcDir.startsWith(`${tp}/`));
}

function isAppCompiledExFile(path: string, app: ParsedElixirApp): boolean {
  if (!path.endsWith(".ex")) return false;
  const rel = app.dir ? path.slice(app.dir.length + 1) : path;
  return app.elixircPaths.some((dir) => isNonTestElixircDir(dir, app) && rel.startsWith(`${dir}/`));
}

function validateXrefNode(
  rawPath: string,
  resolved: ResolvedXrefNode,
): { ok: true; node?: { repoPath: string; appName: string } } | { ok: false; reason: string } {
  if (resolved.status === "ambiguous") {
    return { ok: false, reason: `mix xref graph path ${rawPath} is ambiguous across umbrella apps` };
  }
  if (resolved.status === "unresolved") {
    return isExternalXrefPath(rawPath)
      ? { ok: true }
      : { ok: false, reason: `mix xref graph contains unresolved local path ${rawPath}` };
  }
  return { ok: true, node: { repoPath: resolved.repoPath, appName: resolved.appName } };
}

function collectXrefEntryEdges(params: {
  sourceRaw: string;
  sinks: ReadonlyMap<string, XrefLabel>;
  workspace: VerifiedElixirWorkspace;
  candidateSet: ReadonlySet<string>;
  knownNodes: Set<string>;
  reverseEdges: Map<string, ReverseEdge[]>;
}): { ok: true } | { ok: false; reason: string } {
  const { sourceRaw, sinks, workspace, candidateSet, knownNodes, reverseEdges } = params;
  const sourceRes = validateXrefNode(sourceRaw, resolveXrefPath(sourceRaw, workspace, candidateSet));
  if (!sourceRes.ok) return sourceRes;
  if (sourceRes.node) knownNodes.add(sourceRes.node.repoPath);
  for (const [sinkRaw, label] of sinks.entries()) {
    const sinkRes = validateXrefNode(sinkRaw, resolveXrefPath(sinkRaw, workspace, candidateSet));
    if (!sinkRes.ok) return sinkRes;
    if (!sinkRes.node) continue;
    knownNodes.add(sinkRes.node.repoPath);
    if (sourceRes.node && sourceRes.node.appName !== sinkRes.node.appName) {
      const list = reverseEdges.get(sinkRes.node.appName) ?? [];
      list.push({
        dependent: sourceRes.node.appName,
        reason: `xref-${label}: ${sourceRes.node.repoPath} → ${sinkRes.node.repoPath}`,
      });
      reverseEdges.set(sinkRes.node.appName, list);
    }
  }
  return { ok: true };
}

function validateXrefCompleteness(params: {
  knownNodes: ReadonlySet<string>;
  workspace: VerifiedElixirWorkspace;
  candidateFiles: readonly string[];
}): { ok: true } | { ok: false; reason: string } {
  const { knownNodes, workspace, candidateFiles } = params;
  const sortedCandidates = [...candidateFiles].sort(compareText);
  const compiledFiles = sortedCandidates.filter((file) => {
    const owner = findOwningApp(file, workspace);
    return owner !== undefined && isAppCompiledExFile(file, owner);
  });
  if (knownNodes.size === 0 && compiledFiles.length > 0) {
    return { ok: false, reason: "mix xref graph is empty despite Elixir lib source files" };
  }
  for (const file of compiledFiles) {
    if (!knownNodes.has(file)) {
      return { ok: false, reason: `mix xref graph is incomplete: missing ${file}` };
    }
  }
  return { ok: true };
}

function analyzeXrefGraph(params: {
  graph: XrefGraph;
  workspace: VerifiedElixirWorkspace;
  candidateFiles: readonly string[];
}): { ok: true; reverseEdges: Map<string, ReverseEdge[]> } | { ok: false; reason: string } {
  const { graph, workspace, candidateFiles } = params;
  const candidateSet = new Set(candidateFiles);
  const knownNodes = new Set<string>();
  const reverseEdges = new Map<string, ReverseEdge[]>();

  for (const [sourceRaw, sinks] of graph.entries()) {
    const entryRes = collectXrefEntryEdges({ sourceRaw, sinks, workspace, candidateSet, knownNodes, reverseEdges });
    if (!entryRes.ok) return entryRes;
  }
  const completeRes = validateXrefCompleteness({ knownNodes, workspace, candidateFiles });
  if (!completeRes.ok) return completeRes;
  return { ok: true, reverseEdges };
}

function isElixirRootGlobal(path: string): boolean {
  const lower = path.toLowerCase();
  return lower === "mix.exs" || lower === "mix.lock" || lower.startsWith("config/");
}

function singleAppPrefixes(app: ParsedElixirApp): string[] {
  return ["priv/", ...app.elixircPaths.map((dir) => `${dir}/`), ...app.testPaths.map((tp) => `${tp}/`)];
}

function findOwningApp(path: string, workspace: VerifiedElixirWorkspace): ParsedElixirApp | undefined {
  if (workspace.layout === "umbrella") {
    return workspace.apps.find((app) => path.startsWith(`${app.dir}/`));
  }
  const app = workspace.apps[0] as ParsedElixirApp;
  return singleAppPrefixes(app).some((prefix) => path.startsWith(prefix)) ? app : undefined;
}

function isTestSupportPath(path: string, app: ParsedElixirApp): boolean {
  const rel = app.dir ? path.slice(app.dir.length + 1) : path;
  return app.testPaths.some((tp) => rel.startsWith(`${tp}/support/`) || rel === `${tp}/test_helper.exs`);
}

function isPlainAppTestFile(path: string, app: ParsedElixirApp): boolean {
  const rel = app.dir ? path.slice(app.dir.length + 1) : path;
  return (
    !isTestSupportPath(path, app) && app.testPaths.some((tp) => rel.startsWith(`${tp}/`)) && rel.endsWith("_test.exs")
  );
}

function conventionalTestHint(
  path: string,
  app: ParsedElixirApp,
  allFilesSet: ReadonlySet<string>,
): string | undefined {
  const libPrefix = app.dir ? `${app.dir}/lib/` : "lib/";
  if (!path.startsWith(libPrefix) || !path.endsWith(".ex")) return undefined;
  const relUnderLib = path.slice(libPrefix.length, -".ex".length);
  for (const tp of app.testPaths) {
    const candidate = app.dir ? `${app.dir}/${tp}/${relUnderLib}_test.exs` : `${tp}/${relUnderLib}_test.exs`;
    if (allFilesSet.has(candidate)) return candidate;
  }
  return undefined;
}

function findForbiddenMixTestFlag(argv: readonly string[]): string | undefined {
  return argv.find((token) => FORBIDDEN_MIX_TEST_FLAGS.has(token.split("=", 1)[0] as string));
}

function isScopeableMixTest(argv: readonly string[]): { ok: true } | { ok: false; reason: string } {
  const forbidden = findForbiddenMixTestFlag(argv);
  if (forbidden) {
    return { ok: false, reason: `gates.test uses ${forbidden}, which is forbidden for conservative Elixir selection` };
  }
  if (argv[0] !== "mix" || argv[1] !== "test") {
    return { ok: false, reason: "gates.test is not a verifiable complete-app mix test command" };
  }
  let expectValue = false;
  for (const token of argv.slice(2)) {
    if (expectValue) {
      expectValue = false;
      continue;
    }
    if (token === "--" || !token.startsWith("-")) {
      return { ok: false, reason: "gates.test includes positional arguments that cannot be scoped per app" };
    }
    if (MIX_TEST_VALUE_FLAGS.has(token)) expectValue = true;
  }
  if (expectValue) return { ok: false, reason: "gates.test value flag is missing its value" };
  return { ok: true };
}

function isScopeableMixCompile(argv: readonly string[]): boolean {
  if (argv[0] !== "mix" || argv[1] !== "compile") return false;
  return argv.slice(2).every((token) => token.startsWith("-") && token !== "--" && !token.endsWith(","));
}

/**
 * The one configured typecheck argv, or `undefined` when the config lists several argvs (one per compiler
 * project). A multi-argv typecheck cannot be rewritten per Elixir app, so it keeps the full-command fallback.
 */
function singleTypecheckArgv(config: SupermanConfig): readonly string[] | undefined {
  const argvs = typecheckArgvs(config.gates.typecheck);
  return argvs.length === 1 ? argvs[0] : undefined;
}

function safeFallbackTestArgv(config: SupermanConfig): string[] {
  return findForbiddenMixTestFlag(config.gates.test) ? ["mix", "test"] : [...config.gates.test];
}

function hasDirectoryFiles(dirPrefix: string, candidateFiles: readonly string[]): boolean {
  return candidateFiles.some((file) => file.startsWith(dirPrefix));
}

function findInvalidExplicitTestPath(
  apps: readonly ParsedElixirApp[],
  candidateFiles: readonly string[],
): string | undefined {
  for (const app of apps) {
    if (!app.explicitTestPaths) continue;
    for (const tp of app.testPaths) {
      const prefix = app.dir ? `${app.dir}/${tp}/` : `${tp}/`;
      if (!hasDirectoryFiles(prefix, candidateFiles)) {
        return `app :${app.name} test_paths entry ${tp} does not match an existing test directory`;
      }
    }
  }
  return undefined;
}

function appHasRunnableTests(
  app: ParsedElixirApp,
  layout: "umbrella" | "single",
  candidateFiles: readonly string[],
): boolean {
  if (layout === "single") return true;
  return app.testPaths.every((tp) => hasDirectoryFiles(`${app.dir}/${tp}/`, candidateFiles));
}

function appTestArgv(app: ParsedElixirApp, config: SupermanConfig, layout: "umbrella" | "single"): string[] {
  if (layout === "single") return [...config.gates.test];
  return [...config.gates.test, ...app.testPaths.map((tp) => `${app.dir}/${tp}`)];
}

function appCompileArgv(
  app: ParsedElixirApp,
  typecheckArgv: readonly string[],
  layout: "umbrella" | "single",
): string[] {
  if (layout === "single") return [...typecheckArgv];
  return ["mix", "do", "--app", app.name, ...typecheckArgv.slice(1)];
}

function collectAppFiles(
  app: ParsedElixirApp,
  layout: "umbrella" | "single",
  allFiles: readonly string[],
): { files: string[]; nonImportInputs: string[] } {
  const files =
    layout === "umbrella"
      ? allFiles.filter((file) => file.startsWith(`${app.dir}/`)).sort(compareText)
      : allFiles
          .filter((file) => singleAppPrefixes(app).some((prefix) => file.startsWith(prefix)) || file === "mix.exs")
          .sort(compareText);
  const nonImportInputs = files.filter(
    (file) =>
      file === (app.dir ? `${app.dir}/mix.exs` : "mix.exs") ||
      isTestSupportPath(file, app) ||
      file.startsWith(app.dir ? `${app.dir}/config/` : "config/") ||
      file.startsWith(app.dir ? `${app.dir}/priv/` : "priv/"),
  );
  return { files, nonImportInputs };
}

function buildAppTarget(params: {
  app: ParsedElixirApp;
  layout: "umbrella" | "single";
  config: SupermanConfig;
  allFiles: readonly string[];
  reasons: string[];
  includeTest: boolean;
  typecheckArgv?: readonly string[];
}): ProviderTarget {
  const { app, layout, config, allFiles, reasons, includeTest, typecheckArgv } = params;
  const { files, nonImportInputs } = collectAppFiles(app, layout, allFiles);
  return {
    id: `elixir:${app.name}`,
    kind: "ordinary",
    files,
    commands: {
      ...(includeTest ? { test: appTestArgv(app, config, layout) } : {}),
      ...(typecheckArgv ? { typecheck: appCompileArgv(app, typecheckArgv, layout) } : {}),
    },
    reasons,
    nonImportInputs,
  };
}

function validateElixirTestConfig(
  workspace: VerifiedElixirWorkspace,
  config: SupermanConfig,
): { ok: true } | { ok: false; reason: string } {
  if (workspace.layout === "single") {
    const forbidden = findForbiddenMixTestFlag(config.gates.test);
    return forbidden
      ? { ok: false, reason: `gates.test uses ${forbidden}, which is forbidden for conservative Elixir selection` }
      : { ok: true };
  }
  return isScopeableMixTest(config.gates.test);
}

function buildFallbackTargets(params: {
  workspace: ElixirWorkspace;
  config: SupermanConfig;
  candidateFiles: readonly string[];
  allFiles: readonly string[];
  reason: string;
}): ProviderTarget[] {
  const { workspace, config, candidateFiles, allFiles, reason } = params;
  if (
    workspace.ok &&
    validateElixirTestConfig(workspace, config).ok &&
    workspace.apps.every((app) => appHasRunnableTests(app, workspace.layout, candidateFiles))
  ) {
    return workspace.apps.map((app) =>
      buildAppTarget({
        app,
        layout: workspace.layout,
        config,
        allFiles,
        reasons: [`elixir:${app.name} (all required targets: ${reason})`],
        includeTest: true,
      }),
    );
  }
  return [
    {
      id: "elixir:all",
      kind: "ordinary",
      files: [...allFiles].sort(compareText),
      commands: { test: safeFallbackTestArgv(config) },
      reasons: [`elixir:all (all required targets: ${reason})`],
    },
  ];
}

function buildUnverifiedOutput(params: {
  workspace: ElixirWorkspace;
  config: SupermanConfig;
  candidateFiles: readonly string[];
  allFiles: readonly string[];
  reason: string;
}): ProviderOutput {
  const { workspace, config, candidateFiles, allFiles, reason } = params;
  return {
    targets: buildFallbackTargets({ workspace, config, candidateFiles, allFiles, reason }),
    claimed: [],
    precision: workspace.ok ? "package" : "project",
    confidence: "heuristic",
    typecheckGraph: { status: "unavailable", reason },
  };
}

function mergeReverseEdges(
  workspace: VerifiedElixirWorkspace,
  xrefReverse: ReadonlyMap<string, readonly ReverseEdge[]>,
): Map<string, ReverseEdge[]> {
  const merged = new Map<string, ReverseEdge[]>();
  for (const [dep, dependents] of workspace.inUmbrellaReverse.entries()) {
    const list: ReverseEdge[] = [];
    for (const dependent of dependents) {
      list.push({ dependent, reason: "in_umbrella" });
    }
    merged.set(dep, list);
  }
  for (const [dep, edges] of xrefReverse.entries()) {
    const list = merged.get(dep) ?? [];
    list.push(...edges);
    merged.set(dep, list);
  }
  return merged;
}

function propagateAppDependents(params: {
  startApp: string;
  originPath: string;
  suffix: string;
  versionTag: string;
  workspace: VerifiedElixirWorkspace;
  reverseGraph: ReadonlyMap<string, readonly ReverseEdge[]>;
  selectedReasons: Map<string, Set<string>>;
}): void {
  const { startApp, originPath, suffix, versionTag, workspace, reverseGraph, selectedReasons } = params;
  const visited = new Set<string>([startApp]);
  let frontier: { app: string; chain: string }[] = [{ app: startApp, chain: `elixir:${startApp}` }];
  for (const _step of workspace.apps) {
    const nextFrontier: { app: string; chain: string }[] = [];
    for (const current of frontier) {
      const edges = [...(reverseGraph.get(current.app) ?? [])].sort((left, right) =>
        compareText(left.dependent, right.dependent),
      );
      for (const edge of edges) {
        const nextChain = `${current.chain} → elixir:${edge.dependent}`;
        const reasons = selectedReasons.get(edge.dependent) ?? new Set<string>();
        reasons.add(`${originPath} → ${nextChain} (${edge.reason}${suffix}${versionTag})`);
        selectedReasons.set(edge.dependent, reasons);
        if (!visited.has(edge.dependent)) {
          visited.add(edge.dependent);
          nextFrontier.push({ app: edge.dependent, chain: nextChain });
        }
      }
    }
    frontier = nextFrontier;
  }
}

async function runElixirTool(
  argv: readonly string[],
  repo: RepoContext,
  maxBytes?: number,
): Promise<{ ok: true; stdout: string } | { ok: false; reason: string }> {
  const result = await exec(
    argv,
    { cwd: repo.root, env: { ...(repo.env ?? process.env) }, timeoutMs: ELIXIR_TIMEOUT_MS, maxBytes },
    repo.host,
  );
  if (result.error) return { ok: false, reason: `${argv[0]} failed: ${result.error.message}` };
  if (result.status !== 0) {
    const detail = result.stderr.trim() || `exit ${String(result.status)}`;
    return { ok: false, reason: `${argv[0]} exited non-zero (${detail})` };
  }
  return { ok: true, stdout: result.stdout };
}

function isRelevantElixirPath(path: string, workspace: ElixirWorkspace): boolean {
  if (isElixirRootGlobal(path)) return true;
  if (!workspace.ok) {
    return (
      /\.(?:ex|exs|eex|heex|leex|sface|erl|hrl|xrl|yrl)$/iu.test(path) || /^(?:apps|lib|test|priv|rel)\//iu.test(path)
    );
  }
  if (findOwningApp(path, workspace)) return true;
  return [...workspace.deletedAppDirs].some((dir) => path.startsWith(`${dir}/`));
}

async function resolveXrefReverseEdges(params: {
  elixirVersion: ElixirVersion;
  workspace: VerifiedElixirWorkspace;
  input: AffectedProviderInput;
}): Promise<
  { ok: true; reverseEdges: Map<string, ReverseEdge[]>; mode: "xref" | "app-level" } | { ok: false; reason: string }
> {
  const { elixirVersion, workspace, input } = params;
  if (!supportsXrefJson(elixirVersion)) {
    return { ok: true, reverseEdges: new Map<string, ReverseEdge[]>(), mode: "app-level" };
  }
  const xrefOut = await runElixirTool(
    ["mix", "xref", "graph", "--format", "json", "--output", "-"],
    input.repo,
    MAX_XREF_BYTES,
  );
  if (!xrefOut.ok) return xrefOut;
  const parsedGraph = parseXrefGraphJson(xrefOut.stdout);
  if (!parsedGraph.ok) return parsedGraph;
  const analyzed = analyzeXrefGraph({
    graph: parsedGraph.graph,
    workspace,
    candidateFiles: input.repo.candidateFiles,
  });
  if (!analyzed.ok) return analyzed;
  return { ok: true, reverseEdges: analyzed.reverseEdges, mode: "xref" };
}

function tagSuffix(tag: PathTouch["tag"]): string {
  return tag === "changed" ? "" : `, ${tag}`;
}

function selectAffectedApps(params: {
  touches: readonly PathTouch[];
  workspace: VerifiedElixirWorkspace;
  allFilesSet: ReadonlySet<string>;
  reverseGraph: ReadonlyMap<string, readonly ReverseEdge[]>;
  versionTag: string;
}): { claimed: string[]; selectedReasons: Map<string, Set<string>> } {
  const { touches, workspace, allFilesSet, reverseGraph, versionTag } = params;
  const claimed = new Set<string>();
  const selectedReasons = new Map<string, Set<string>>();

  for (const touch of touches) {
    const app = findOwningApp(touch.path, workspace);
    if (!app) continue;
    claimed.add(touch.path);
    const reasons = selectedReasons.get(app.name) ?? new Set<string>();
    const suffix = tagSuffix(touch.tag);
    const kindTag = isTestSupportPath(touch.path, app)
      ? "test-support, whole app selected"
      : isPlainAppTestFile(touch.path, app)
        ? "app-test"
        : "app-source";
    reasons.add(`${touch.path} → elixir:${app.name} (${kindTag}${suffix}${versionTag})`);
    const hint = conventionalTestHint(touch.path, app, allFilesSet);
    if (hint) {
      reasons.add(`hint (informational only, full app selected): ${touch.path} → ${hint}`);
    }
    selectedReasons.set(app.name, reasons);

    if (!isPlainAppTestFile(touch.path, app)) {
      propagateAppDependents({
        startApp: app.name,
        originPath: touch.path,
        suffix,
        versionTag,
        workspace,
        reverseGraph,
        selectedReasons,
      });
    }
  }
  return { claimed: [...claimed].sort(compareText), selectedReasons };
}

function buildVerifiedOutput(params: {
  workspace: VerifiedElixirWorkspace;
  config: SupermanConfig;
  candidateFiles: readonly string[];
  allFiles: readonly string[];
  claimed: string[];
  selectedReasons: ReadonlyMap<string, ReadonlySet<string>>;
  elixirVersion: ElixirVersion;
  mode: "xref" | "app-level";
}): ProviderOutput {
  const { workspace, config, candidateFiles, allFiles, claimed, selectedReasons, elixirVersion, mode } = params;
  const typecheckArgv = singleTypecheckArgv(config);
  const compileVerified = typecheckArgv !== undefined && isScopeableMixCompile(typecheckArgv);
  const targets: ProviderTarget[] = [];
  for (const [appName, reasons] of [...selectedReasons.entries()].sort(([left], [right]) => compareText(left, right))) {
    const app = workspace.appsByName.get(appName) as ParsedElixirApp;
    const includeTest = appHasRunnableTests(app, workspace.layout, candidateFiles);
    if (!includeTest && !compileVerified) continue;
    targets.push(
      buildAppTarget({
        app,
        layout: workspace.layout,
        config,
        allFiles,
        reasons: [...reasons].sort(compareText),
        includeTest,
        ...(compileVerified && typecheckArgv ? { typecheckArgv } : {}),
      }),
    );
  }

  return {
    targets,
    claimed,
    precision: "package",
    confidence: "exact",
    typecheckGraph: compileVerified
      ? {
          status: "verified",
          reason:
            mode === "xref"
              ? `verified Elixir ${elixirVersion.raw} app graph and explicit mix compile argv`
              : `verified Elixir ${elixirVersion.raw} (< 1.19) umbrella app graph and explicit mix compile argv`,
        }
      : {
          status: "unavailable",
          reason: "configured gates.typecheck is not a verifiable complete-app mix compile argv",
        },
  };
}

async function resolveElixirToolchain(params: {
  workspace: VerifiedElixirWorkspace;
  input: AffectedProviderInput;
}): Promise<
  | { ok: true; elixirVersion: ElixirVersion; reverseEdges: Map<string, ReverseEdge[]>; mode: "xref" | "app-level" }
  | { ok: false; reason: string }
> {
  const { workspace, input } = params;
  const versionOut = await runElixirTool(["elixir", "--version"], input.repo);
  if (!versionOut.ok) return versionOut;
  const elixirVersion = parseElixirVersion(versionOut.stdout);
  if (!elixirVersion) return { ok: false, reason: "cannot parse Elixir version from elixir --version output" };
  const xrefRes = await resolveXrefReverseEdges({ elixirVersion, workspace, input });
  if (!xrefRes.ok) return xrefRes;
  return { ok: true, elixirVersion, reverseEdges: xrefRes.reverseEdges, mode: xrefRes.mode };
}

async function evaluateVerifiedWorkspace(params: {
  workspace: VerifiedElixirWorkspace;
  touches: readonly PathTouch[];
  allFiles: readonly string[];
  input: AffectedProviderInput;
  unverified: (reason: string) => ProviderOutput;
}): Promise<ProviderOutput> {
  const { workspace, touches, allFiles, input, unverified } = params;
  const touchedDeletedApp = touches.find((touch) =>
    [...workspace.deletedAppDirs].some((dir) => touch.path.startsWith(`${dir}/`)),
  );
  if (touchedDeletedApp) return unverified(`deleted umbrella app input changed: ${touchedDeletedApp.path}`);
  const invalidTestPath = findInvalidExplicitTestPath(workspace.apps, input.repo.candidateFiles);
  if (invalidTestPath) return unverified(invalidTestPath);
  const testCheck = validateElixirTestConfig(workspace, input.repo.config);
  if (!testCheck.ok) return unverified(testCheck.reason);
  const toolchain = await resolveElixirToolchain({ workspace, input });
  if (!toolchain.ok) return unverified(toolchain.reason);
  const reverseGraph = mergeReverseEdges(workspace, toolchain.reverseEdges);
  const versionTag =
    toolchain.mode === "xref"
      ? `, Elixir ${toolchain.elixirVersion.raw}`
      : `, Elixir ${toolchain.elixirVersion.raw} < 1.19 app-level`;
  const { claimed, selectedReasons } = selectAffectedApps({
    touches,
    workspace,
    allFilesSet: new Set(allFiles),
    reverseGraph,
    versionTag,
  });
  return buildVerifiedOutput({
    workspace,
    config: input.repo.config,
    candidateFiles: input.repo.candidateFiles,
    allFiles,
    claimed,
    selectedReasons,
    elixirVersion: toolchain.elixirVersion,
    mode: toolchain.mode,
  });
}

async function evaluateElixir(input: AffectedProviderInput): Promise<ProviderOutput> {
  const touches = expandChangedPaths(input.changed);
  const allFiles = [...new Set([...input.repo.baseFiles, ...input.repo.candidateFiles, ...touches.map((t) => t.path)])];
  const workspace = await discoverElixirWorkspace(input);
  const unverified = (reason: string) =>
    buildUnverifiedOutput({
      workspace,
      config: input.repo.config,
      candidateFiles: input.repo.candidateFiles,
      allFiles,
      reason,
    });
  if (!touches.some((touch) => isRelevantElixirPath(touch.path, workspace))) {
    return {
      targets: [],
      claimed: [],
      precision: "package",
      confidence: "exact",
      typecheckGraph: { status: "verified", reason: "no Elixir inputs changed" },
    };
  }
  const rootGlobals = touches.filter((touch) => isElixirRootGlobal(touch.path)).map((touch) => touch.path);
  if (rootGlobals.length > 0) {
    return unverified(`root Elixir input changed: ${[...new Set(rootGlobals)].sort(compareText).join(", ")}`);
  }
  if (!workspace.ok) return unverified(workspace.reason);
  return evaluateVerifiedWorkspace({ workspace, touches, allFiles, input, unverified });
}

/** Creates the built-in Elixir affected provider (`id: "elixir"`). */
export function createElixirProvider(): AffectedProvider {
  return {
    id: "elixir",
    version: PROVIDER_VERSION,
    async detect(repo) {
      return repo.candidateFiles.includes("mix.exs") || repo.baseFiles.includes("mix.exs");
    },
    async affected(input) {
      return evaluateElixir(input);
    },
  };
}
