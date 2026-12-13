/**
 * Pure TypeScript Python affected provider (spec §3, §5.7, ADR 0003, ADR 0010,
 * SUP-001, SUP-003). Auto-detected by `pyproject.toml`, `setup.cfg`, or
 * `pytest.ini`. Parses `.py` files as text from TS (never ships or spawns
 * Python), resolves static/relative imports, `src/` and configured roots,
 * `__init__.py` re-exports, and `conftest.py` directory scoping across base
 * and candidate snapshots, and fails closed on any dynamic or unproved impact.
 */
import type { SupermanConfig } from "../config.ts";
import { matchesAny } from "../glob.ts";
import { compareText, expandChangedPaths, normalizeRepoPath, type PathTouch } from "./forceFull.ts";
import {
  checkAddoptsTokens,
  DEFAULT_PYTHON_TEST_PATTERNS,
  matchesPythonFilePattern,
  parsePythonRepoConfig,
} from "./pythonConfig.ts";
import { type PythonImportSpec, parsePythonSource } from "./pythonParser.ts";
import type { AffectedProvider, AffectedProviderInput, ProviderOutput, ProviderTarget, RepoContext } from "./types.ts";

const PROVIDER_VERSION = "superman 0.0.0";
const PYTHON_MARKER_FILES = new Set([
  "pyproject.toml",
  "setup.cfg",
  "pytest.ini",
  ".pytest.ini",
  "pytest.toml",
  ".pytest.toml",
]);
const UNAVAILABLE_TYPECHECK = {
  status: "unavailable" as const,
  reason:
    "Python static test-import graph does not prove a typecheck project; use verified affected.typecheck.projects or full configured typecheck",
};

type ReverseEdge = { dependent: string; kind: "import" | "conftest" };

type ProvedSnapshotGraph = {
  pyFiles: string[];
  testFiles: string[];
  testFileSet: Set<string>;
  deps: Map<string, Set<string>>;
  reverse: Map<string, ReverseEdge[]>;
};

type SnapshotGraph = ({ ok: true } & ProvedSnapshotGraph) | { ok: false; reason: string; fallbackTests: string[] };

type ResolveContext = {
  file: string;
  searchRoots: readonly string[];
  ownershipRoots: readonly string[];
  pyFiles: readonly string[];
  pySet: ReadonlySet<string>;
  localTopLevels: ReadonlySet<string>;
};

type ResolveOutcome = { ok: true; targets: string[] } | { ok: false; reason: string };
type SingleRootOutcome = { matched: false } | { matched: true; outcome: ResolveOutcome };

function basenameOf(path: string): string {
  return path.split("/").at(-1) as string;
}

function dirnameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

function hasPythonMarker(files: readonly string[]): boolean {
  return files.some((file) => PYTHON_MARKER_FILES.has(normalizeRepoPath(file)));
}

function isPythonTestFile(file: string, pythonFiles: readonly string[], config: SupermanConfig): boolean {
  const base = basenameOf(file);
  if (base === "conftest.py" || base === "__init__.py") return false;
  return pythonFiles.some((pattern) => matchesPythonFilePattern(pattern, file)) || matchesAny(config.paths.tests, file);
}

function findMatchingRoot(file: string, ownershipRoots: readonly string[]): { root: string; relPath: string } {
  for (const root of ownershipRoots) {
    if (file.startsWith(`${root}/`)) return { root, relPath: file.slice(root.length + 1) };
  }
  return { root: "", relPath: file };
}

function collectLocalTopLevelNames(pyFiles: readonly string[], ownershipRoots: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (const file of pyFiles) {
    const { relPath } = findMatchingRoot(file, ownershipRoots);
    const parts = relPath.split("/");
    names.add(parts.length === 1 ? relPath.slice(0, -3) : (parts[0] as string));
  }
  return names;
}

function findPytestBasedir(file: string, pySet: ReadonlySet<string>): string {
  const dir = dirnameOf(file);
  const parts = dir.split("/");
  let end = parts.length;
  for (const idx of [...parts.keys()].reverse()) {
    const candidate = parts.slice(0, idx + 1).join("/");
    if (!pySet.has(`${candidate}/__init__.py`)) break;
    end = idx;
  }
  return parts.slice(0, end).join("/");
}

function collectTestBasedirs(
  pyFiles: readonly string[],
  testFileSet: ReadonlySet<string>,
  pySet: ReadonlySet<string>,
): { dirs: string[]; topLevelsByDir: Map<string, Set<string>> } {
  const dirSet = new Set<string>();
  for (const file of pyFiles) {
    if (!testFileSet.has(file) && basenameOf(file) !== "conftest.py") continue;
    dirSet.add(findPytestBasedir(file, pySet));
  }
  // Longest basedir first so a nested test directory resolves its own modules before its parent's.
  const dirs = [...dirSet].sort((left, right) => right.length - left.length);
  const topLevelsByDir = new Map<string, Set<string>>();
  for (const dir of dirs) {
    const prefix = `${dir}/`;
    const names = new Set<string>();
    for (const file of pyFiles) {
      if (!file.startsWith(prefix)) continue;
      const rel = file.slice(prefix.length);
      const parts = rel.split("/");
      names.add(parts.length === 1 ? rel.slice(0, -3) : (parts[0] as string));
    }
    topLevelsByDir.set(dir, names);
  }
  return { dirs, topLevelsByDir };
}

function resolveModuleInRoot(
  root: string,
  segments: readonly string[],
  pySet: ReadonlySet<string>,
): { target: string; isPackage: boolean; ancestors: string[] } | undefined {
  const prefix = root ? `${root}/` : "";
  const joined = segments.join("/");
  const pkgInit = `${prefix}${joined}/__init__.py`;
  const modFile = `${prefix}${joined}.py`;
  let target: string | undefined;
  let isPackage = false;
  if (pySet.has(pkgInit)) {
    target = pkgInit;
    isPackage = true;
  } else if (pySet.has(modFile)) {
    target = modFile;
  }
  if (!target) return undefined;
  const ancestors: string[] = [];
  let dir = root;
  for (const segment of segments) {
    dir = dir ? `${dir}/${segment}` : segment;
    const initPath = `${dir}/__init__.py`;
    if (pySet.has(initPath)) ancestors.push(initPath);
  }
  return { target, isPackage, ancestors };
}

function hasSubmodulesUnder(root: string, segments: readonly string[], pyFiles: readonly string[]): boolean {
  const prefix = `${root ? `${root}/` : ""}${segments.join("/")}/`;
  return pyFiles.some((file) => file.startsWith(prefix) && file !== `${prefix}__init__.py`);
}

function resolveAbsoluteImport(moduleName: string, ctx: ResolveContext): ResolveOutcome {
  const segments = moduleName.split(".");
  const top = segments[0] as string;
  for (const root of ctx.searchRoots) {
    const resolved = resolveModuleInRoot(root, segments, ctx.pySet);
    if (resolved) return { ok: true, targets: [resolved.target, ...resolved.ancestors] };
  }
  if (ctx.localTopLevels.has(top)) {
    return { ok: false, reason: `unresolved local import '${moduleName}' in ${ctx.file}` };
  }
  return { ok: true, targets: [] };
}

function resolveFromSingleRoot(
  root: string,
  baseSegments: readonly string[],
  imp: Extract<PythonImportSpec, { kind: "from" }>,
  ctx: ResolveContext,
): SingleRootOutcome {
  const baseHit = resolveModuleInRoot(root, baseSegments, ctx.pySet);
  if (imp.isStar) {
    if (!baseHit) return { matched: false };
    if (baseHit.isPackage && hasSubmodulesUnder(root, baseSegments, ctx.pyFiles)) {
      return { matched: true, outcome: { ok: false, reason: `unproved wildcard package import in ${ctx.file}` } };
    }
    return { matched: true, outcome: { ok: true, targets: [baseHit.target, ...baseHit.ancestors] } };
  }
  const targets = new Set<string>();
  let matchedAny = false;
  if (baseHit) {
    matchedAny = true;
    targets.add(baseHit.target);
    for (const anc of baseHit.ancestors) targets.add(anc);
  }
  let missingSubmodule = false;
  for (const name of imp.names) {
    const subHit = resolveModuleInRoot(root, [...baseSegments, name], ctx.pySet);
    if (subHit) {
      matchedAny = true;
      targets.add(subHit.target);
      for (const anc of subHit.ancestors) targets.add(anc);
    } else if (!baseHit) {
      missingSubmodule = true;
    }
  }
  if (!matchedAny) return { matched: false };
  if (missingSubmodule) {
    return {
      matched: true,
      outcome: { ok: false, reason: `unresolved local import from '${imp.module || "."}' in ${ctx.file}` },
    };
  }
  return { matched: true, outcome: { ok: true, targets: [...targets] } };
}

function resolveFromInRoots(
  searchRoots: readonly string[],
  baseSegments: readonly string[],
  imp: Extract<PythonImportSpec, { kind: "from" }>,
  ctx: ResolveContext,
): ResolveOutcome {
  for (const root of searchRoots) {
    const step = resolveFromSingleRoot(root, baseSegments, imp, ctx);
    if (step.matched) return step.outcome;
  }
  if (imp.isStar) {
    return { ok: false, reason: `unproved wildcard import 'from ${imp.module || "."} import *' in ${ctx.file}` };
  }
  const isRelative = imp.level > 0;
  const top = baseSegments[0] as string;
  if (isRelative || ctx.localTopLevels.has(top)) {
    return {
      ok: false,
      reason: `unresolved ${isRelative ? "relative" : "local"} import '${imp.module || "."}' in ${ctx.file}`,
    };
  }
  return { ok: true, targets: [] };
}

function resolveImportSpec(imp: PythonImportSpec, ctx: ResolveContext): ResolveOutcome {
  if (imp.kind === "import") return resolveAbsoluteImport(imp.module, ctx);
  if (imp.level === 0) return resolveFromInRoots(ctx.searchRoots, imp.module.split("."), imp, ctx);
  const { root, relPath } = findMatchingRoot(ctx.file, ctx.ownershipRoots);
  const relDir = dirnameOf(relPath);
  const pkgSegments = relDir ? relDir.split("/") : [];
  if (pkgSegments.length < imp.level) {
    return { ok: false, reason: `relative import beyond top-level package in ${ctx.file}` };
  }
  const baseSegments = pkgSegments.slice(0, pkgSegments.length - (imp.level - 1));
  const fullSegments = imp.module ? [...baseSegments, ...imp.module.split(".")] : baseSegments;
  return resolveFromInRoots([root], fullSegments, imp, ctx);
}

function addEdge(params: {
  deps: Map<string, Set<string>>;
  reverse: Map<string, ReverseEdge[]>;
  from: string;
  to: string;
  kind: "import" | "conftest";
}): void {
  const { deps, reverse, from, to, kind } = params;
  const forward = deps.get(from) ?? new Set<string>();
  forward.add(to);
  deps.set(from, forward);
  const rev = reverse.get(to) ?? [];
  rev.push({ dependent: from, kind });
  reverse.set(to, rev);
}

function wireConftestAndInitEdges(
  pyFiles: readonly string[],
  testFiles: readonly string[],
  pySet: ReadonlySet<string>,
  deps: Map<string, Set<string>>,
  reverse: Map<string, ReverseEdge[]>,
): void {
  const conftests = pyFiles.filter((file) => basenameOf(file) === "conftest.py");
  for (const conftest of conftests) {
    const dir = dirnameOf(conftest);
    for (const testFile of testFiles) {
      if (dir === "" || testFile.startsWith(`${dir}/`)) {
        addEdge({ deps, reverse, from: testFile, to: conftest, kind: "conftest" });
      }
    }
  }
  for (const file of [...testFiles, ...conftests]) {
    const dir = dirnameOf(file);
    const parts = dir ? dir.split("/") : [];
    const candidates = [
      ...[...parts.keys()].reverse().map((idx) => `${parts.slice(0, idx + 1).join("/")}/__init__.py`),
      "__init__.py",
    ];
    for (const initPath of candidates) {
      if (!pySet.has(initPath)) break;
      addEdge({ deps, reverse, from: file, to: initPath, kind: "import" });
    }
  }
}

async function buildSnapshotGraph(params: {
  files: readonly string[];
  config: SupermanConfig;
  readFile: (path: string) => Promise<string | undefined>;
}): Promise<SnapshotGraph> {
  const { files, config, readFile } = params;
  const normalizedFiles = files.map(normalizeRepoPath).sort(compareText);
  const pyFiles = normalizedFiles.filter((file) => file.endsWith(".py"));
  const fallbackTests = pyFiles.filter((file) => isPythonTestFile(file, DEFAULT_PYTHON_TEST_PATTERNS, config));

  const parsedConfig = await parsePythonRepoConfig(normalizedFiles, readFile);
  if (!parsedConfig.ok) return { ok: false, reason: parsedConfig.reason, fallbackTests };

  const testFiles = pyFiles.filter((file) => isPythonTestFile(file, parsedConfig.pythonFiles, config));
  const testFileSet = new Set(testFiles);
  const pySet = new Set(pyFiles);
  const ownershipRoots = parsedConfig.roots.slice().sort((left, right) => right.length - left.length);
  const rootTopLevels = collectLocalTopLevelNames(pyFiles, ownershipRoots);
  const { dirs: testBasedirs, topLevelsByDir } = collectTestBasedirs(pyFiles, testFileSet, pySet);
  const deps = new Map<string, Set<string>>();
  const reverse = new Map<string, ReverseEdge[]>();

  const contents = await Promise.all(pyFiles.map((file) => readFile(file)));
  for (const [index, file] of pyFiles.entries()) {
    const content = contents[index];
    if (content === undefined) {
      return { ok: false, reason: `unreadable Python source blob: ${file}`, fallbackTests: testFiles };
    }
    const parsed = parsePythonSource(content);
    if (parsed.hazards.length > 0) {
      return { ok: false, reason: `${parsed.hazards[0]} in ${file}`, fallbackTests: testFiles };
    }
    const enclosingBasedirs = testBasedirs.filter((dir) => file.startsWith(`${dir}/`));
    const searchRoots = [...new Set([...enclosingBasedirs, ...parsedConfig.roots])];
    const localTopLevels = new Set<string>(rootTopLevels);
    for (const dir of enclosingBasedirs) {
      for (const name of topLevelsByDir.get(dir) as Set<string>) localTopLevels.add(name);
    }
    const ctx: ResolveContext = { file, searchRoots, ownershipRoots, pyFiles, pySet, localTopLevels };
    for (const imp of parsed.imports) {
      const resolved = resolveImportSpec(imp, ctx);
      if (!resolved.ok) return { ok: false, reason: resolved.reason, fallbackTests: testFiles };
      for (const target of resolved.targets) {
        addEdge({ deps, reverse, from: file, to: target, kind: "import" });
      }
    }
  }

  wireConftestAndInitEdges(pyFiles, testFiles, pySet, deps, reverse);
  return { ok: true, pyFiles, testFiles, testFileSet, deps, reverse };
}

function usesTestmon(argv: readonly string[] | undefined): boolean {
  if (!argv) return false;
  for (const [index, token] of argv.entries()) {
    if (
      token === "--testmon" ||
      token.startsWith("--testmon=") ||
      token === "pytest-testmon" ||
      token === "-ptestmon"
    ) {
      return true;
    }
    if (token === "-p" && argv[index + 1] === "testmon") return true;
  }
  return false;
}

function findPytestIndex(argv: readonly string[] | undefined): number {
  return argv ? argv.findIndex((token) => token === "pytest" || token.endsWith("/pytest")) : -1;
}

function resolvePytestPrefix(config: SupermanConfig): { ok: true; prefix: string[] } | { ok: false; reason: string } {
  if (usesTestmon(config.gates.test) || usesTestmon(config.gates.testRelated)) {
    return { ok: false, reason: "pytest-testmon cannot substitute for conservative affected selection" };
  }
  const relIdx = findPytestIndex(config.gates.testRelated);
  if (relIdx >= 0) {
    const err = checkAddoptsTokens(
      (config.gates.testRelated as readonly string[]).slice(relIdx + 1),
      "gates.testRelated",
    );
    if (err) return { ok: false, reason: err };
  }
  const testIdx = findPytestIndex(config.gates.test);
  if (testIdx >= 0) {
    const err = checkAddoptsTokens((config.gates.test as readonly string[]).slice(testIdx + 1), "gates.test");
    if (err) return { ok: false, reason: err };
  }
  if (relIdx >= 0) return { ok: true, prefix: [...(config.gates.testRelated as readonly string[])] };
  if (testIdx >= 0) return { ok: true, prefix: [...(config.gates.test as readonly string[])] };
  return { ok: true, prefix: ["pytest"] };
}

function pytestTargetArg(testFile: string): string {
  return testFile.startsWith("-") ? `./${testFile}` : testFile;
}

function mergeReverseEdges(
  baseReverse: ReadonlyMap<string, ReverseEdge[]>,
  candReverse: ReadonlyMap<string, ReverseEdge[]>,
): Map<string, ReverseEdge[]> {
  const merged = new Map<string, ReverseEdge[]>();
  const addFrom = (source: ReadonlyMap<string, ReverseEdge[]>) => {
    for (const [node, edges] of source.entries()) {
      const bucket = merged.get(node) ?? [];
      bucket.push(...edges);
      bucket.sort((left, right) => compareText(left.dependent, right.dependent) || compareText(left.kind, right.kind));
      merged.set(node, bucket);
    }
  };
  addFrom(baseReverse);
  addFrom(candReverse);
  return merged;
}

/** Collects transitive forward dependencies of a test file without revisiting cyclic nodes. */
export function collectForwardInputs(
  startFile: string,
  deps: ReadonlyMap<string, ReadonlySet<string>>,
  allNodes: ReadonlySet<string>,
): string[] {
  const visited = new Set<string>([startFile]);
  let frontier = new Set<string>([startFile]);
  allNodes.forEach(() => {
    const next = new Set<string>();
    for (const node of frontier) {
      for (const dep of deps.get(node) ?? []) {
        if (visited.has(dep)) continue;
        visited.add(dep);
        next.add(dep);
      }
    }
    frontier = next;
  });
  return [...visited];
}

function propagatePythonTests(params: {
  touch: PathTouch;
  allNodes: ReadonlySet<string>;
  reverse: ReadonlyMap<string, ReverseEdge[]>;
  candTests: ReadonlySet<string>;
  selectedReasons: Map<string, Set<string>>;
  selectedTouches: Map<string, Set<string>>;
}): void {
  const { touch, allNodes, reverse, candTests, selectedReasons, selectedTouches } = params;
  const tagSuffix = touch.tag === "changed" ? "" : `, ${touch.tag}`;
  const recordHit = (testFile: string, chain: string, edgeLabel: string) => {
    const reasons = selectedReasons.get(testFile) ?? new Set<string>();
    reasons.add(`${chain} (${edgeLabel}${tagSuffix})`);
    selectedReasons.set(testFile, reasons);
    const touchSet = selectedTouches.get(testFile) ?? new Set<string>();
    touchSet.add(touch.path);
    selectedTouches.set(testFile, touchSet);
  };

  if (candTests.has(touch.path)) recordHit(touch.path, `${touch.path} → python:${touch.path}`, "test-file");

  const visited = new Set<string>([touch.path]);
  let frontier = new Map<string, string>([[touch.path, touch.path]]);
  allNodes.forEach(() => {
    const nextFrontier = new Map<string, string>();
    for (const [node, chain] of frontier.entries()) {
      for (const edge of reverse.get(node) ?? []) {
        if (visited.has(edge.dependent)) continue;
        visited.add(edge.dependent);
        const targetLabel = candTests.has(edge.dependent) ? `python:${edge.dependent}` : edge.dependent;
        const nextChain = `${chain} → ${targetLabel}`;
        if (candTests.has(edge.dependent)) recordHit(edge.dependent, nextChain, edge.kind);
        nextFrontier.set(edge.dependent, nextChain);
      }
    }
    frontier = nextFrontier;
  });
}

function buildFailClosedOutput(params: {
  reason: string;
  fallbackTests: readonly string[];
  pyTouches: readonly PathTouch[];
  pytestPrefix: readonly string[];
}): ProviderOutput {
  const { reason, fallbackTests, pyTouches, pytestPrefix } = params;
  const claimed = [...new Set(pyTouches.map((t) => t.path))].sort(compareText);
  const sortedTests = [...new Set(fallbackTests)];
  const targets: ProviderTarget[] = sortedTests.map((testFile) => ({
    id: `python:${testFile}`,
    kind: "ordinary",
    files: [...new Set([testFile, ...claimed])].sort(compareText),
    commands: { test: [...pytestPrefix, pytestTargetArg(testFile)] },
    reasons: claimed.map((file) => `${file} → python:${testFile} (conservative-full: ${reason})`),
  }));
  return {
    targets,
    claimed,
    precision: "file",
    confidence: "heuristic",
    conservativeCoverage: false,
    forceFullReasons: [reason],
    typecheckGraph: UNAVAILABLE_TYPECHECK,
  };
}

function selectAffectedPythonTargets(params: {
  baseGraph: ProvedSnapshotGraph;
  candGraph: ProvedSnapshotGraph;
  pyTouches: readonly PathTouch[];
  pytestPrefix: readonly string[];
}): ProviderOutput {
  const { baseGraph, candGraph, pyTouches, pytestPrefix } = params;
  const mergedReverse = mergeReverseEdges(baseGraph.reverse, candGraph.reverse);
  const allNodes = new Set<string>([...baseGraph.pyFiles, ...candGraph.pyFiles]);
  const selectedReasons = new Map<string, Set<string>>();
  const selectedTouches = new Map<string, Set<string>>();
  for (const touch of pyTouches) {
    propagatePythonTests({
      touch,
      allNodes,
      reverse: mergedReverse,
      candTests: candGraph.testFileSet,
      selectedReasons,
      selectedTouches,
    });
  }
  const targets: ProviderTarget[] = [...selectedReasons.entries()]
    .sort((left, right) => compareText(left[0], right[0]))
    .map(([testFile, reasons]) => {
      const inputs = collectForwardInputs(testFile, candGraph.deps, allNodes);
      for (const touched of selectedTouches.get(testFile) as Set<string>) inputs.push(touched);
      return {
        id: `python:${testFile}`,
        kind: "ordinary",
        files: [...new Set(inputs)].sort(compareText),
        commands: { test: [...pytestPrefix, pytestTargetArg(testFile)] },
        reasons: [...reasons].sort(compareText),
      };
    });
  return {
    targets,
    claimed: [...new Set(pyTouches.map((t) => t.path))].sort(compareText),
    precision: "file",
    confidence: "exact",
    typecheckGraph: UNAVAILABLE_TYPECHECK,
  };
}

const EMPTY_PROVED_GRAPH: ProvedSnapshotGraph = {
  pyFiles: [],
  testFiles: [],
  testFileSet: new Set(),
  deps: new Map(),
  reverse: new Map(),
};

async function evaluatePythonProvider(input: AffectedProviderInput): Promise<ProviderOutput> {
  const touches = expandChangedPaths(input.changed);
  const pyTouches = touches.filter((touch) => touch.path.endsWith(".py"));
  if (pyTouches.length === 0) {
    return { targets: [], claimed: [], precision: "file", confidence: "exact", typecheckGraph: UNAVAILABLE_TYPECHECK };
  }

  const pytestCmd = resolvePytestPrefix(input.repo.config);
  const readCand = (path: string): Promise<string | undefined> => input.repo.readBlob(input.head, path);
  const readBase = (path: string): Promise<string | undefined> => input.repo.readBlob(input.base, path);

  const candGraph = await buildSnapshotGraph({
    files: input.repo.candidateFiles,
    config: input.repo.config,
    readFile: readCand,
  });
  const fallbackTests = candGraph.ok ? candGraph.testFiles : candGraph.fallbackTests;

  if (!pytestCmd.ok) {
    return buildFailClosedOutput({ reason: pytestCmd.reason, fallbackTests, pyTouches, pytestPrefix: ["pytest"] });
  }
  if (!candGraph.ok) {
    return buildFailClosedOutput({
      reason: candGraph.reason,
      fallbackTests,
      pyTouches,
      pytestPrefix: pytestCmd.prefix,
    });
  }

  const hasBasePy = input.repo.baseFiles.some((file) => normalizeRepoPath(file).endsWith(".py"));
  let baseGraph: ProvedSnapshotGraph = EMPTY_PROVED_GRAPH;
  if (hasBasePy) {
    const built = await buildSnapshotGraph({
      files: input.repo.baseFiles,
      config: input.repo.config,
      readFile: readBase,
    });
    if (!built.ok) {
      return buildFailClosedOutput({
        reason: built.reason,
        fallbackTests: candGraph.testFiles,
        pyTouches,
        pytestPrefix: pytestCmd.prefix,
      });
    }
    baseGraph = built;
  }

  return selectAffectedPythonTargets({ baseGraph, candGraph, pyTouches, pytestPrefix: pytestCmd.prefix });
}

/** Creates the built-in pure-TS Python affected provider (`python`). */
export function createPythonProvider(): AffectedProvider {
  return {
    id: "python",
    version: PROVIDER_VERSION,
    async detect(repo: RepoContext): Promise<boolean> {
      return hasPythonMarker(repo.baseFiles) || hasPythonMarker(repo.candidateFiles);
    },
    async affected(input: AffectedProviderInput): Promise<ProviderOutput> {
      return evaluatePythonProvider(input);
    },
  };
}
