/**
 * Zero-runtime-dependency TypeScript/JavaScript import-graph provider
 * (spec §5.7, §5.10, ADR 0003, ADR 0010, ADR 0016). Computes base+candidate
 * reverse closure with exact deterministic reason chains, respects declared
 * broad CLI-process tests and runtime assets, independently verifies tsconfig
 * project references, and fails closed to all required targets whenever
 * closure is unproved.
 */
import type { SupermanConfig } from "../config.ts";
import { matchesAny } from "../glob.ts";
import { compareText, expandChangedPaths, type PathTouch } from "./forceFull.ts";
import { type ParsedTsSource, parseTsSource } from "./tsParser.ts";
import { evaluateTsCompilerProjects } from "./tsProjects.ts";
import {
  buildResolutionEnv,
  isDeclFile,
  isTsJsFile,
  isTsManifest,
  resolveTsSpecifier,
  type TsResolutionEnv,
} from "./tsResolve.ts";
import {
  collectDeclaredAndLinks,
  collectTransitiveInputs,
  ensureDraft,
  finalizeDraftTargets,
  type GraphDraft,
  isExcludedFromGraph,
  isTestFile,
  matchDeclaredRuleReason,
  ruleDraftInit,
  ruleTargetId,
  ruleTestArgv,
} from "./tsRules.ts";
import type { AffectedProvider, AffectedProviderInput, ProviderOutput, RepoContext } from "./types.ts";

const PROVIDER_VERSION = "superman 0.0.0";

type SnapshotGraph = {
  env: TsResolutionEnv;
  forward: Map<string, Set<string>>;
  issues: string[];
  parsedByFile: Map<string, ParsedTsSource>;
  resolvedSpecs: Map<string, Map<string, string[]>>;
};

function formatParseIssue(
  file: string,
  kind: "dynamic-import" | "dynamic-require" | "syntax-error",
  detail: string,
): string {
  if (kind === "syntax-error") return `syntax error in ${file}: ${detail}`;
  const label = kind === "dynamic-import" ? "dynamic import" : "dynamic require";
  return `non-literal ${label} in ${file}: ${detail}; unproved impact closure forces full required-test selection`;
}

type SnapshotRead = {
  graph: SnapshotGraph;
  sourceCount: number;
  unreadableSources: number;
};

/**
 * Reads one revision's import graph. Sources whose blob cannot be read are reported as issues, and the counts let the
 * caller tell a revision that is unavailable as a whole from one where only some evidence is missing.
 */
async function readSnapshotGraph(params: {
  revision: string;
  files: readonly string[];
  config: SupermanConfig;
  readBlob: (revision: string, path: string) => Promise<string | undefined>;
  baseResolvedTargets?: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
  deletedSet?: ReadonlySet<string>;
  omitTsconfigIssues?: boolean;
}): Promise<SnapshotRead> {
  const { revision, files, config, readBlob, baseResolvedTargets, deletedSet, omitTsconfigIssues } = params;
  const deleted = deletedSet ?? new Set<string>();
  const read = (path: string) => readBlob(revision, path);
  const env = await buildResolutionEnv(files, read, { omitTsconfigIssues });
  const issues: string[] = [...env.configIssues, ...env.denoIssues];
  const forward = new Map<string, Set<string>>();
  const parsedByFile = new Map<string, ParsedTsSource>();
  const resolvedSpecs = new Map<string, Map<string, string[]>>();
  const sourceFiles = files.filter((f) => isTsJsFile(f) && !isExcludedFromGraph(f, config));
  let unreadable = 0;

  await Promise.all(
    sourceFiles.map(async (file) => {
      const textContent = await read(file);
      if (textContent === undefined) {
        unreadable += 1;
        issues.push(`unreadable source file: ${file}`);
        return;
      }
      const parsed = parseTsSource(textContent, /\.[jt]sx$/iu.test(file));
      parsedByFile.set(file, parsed);
      for (const issue of parsed.issues) issues.push(formatParseIssue(file, issue.kind, issue.detail));
      const edges = new Set<string>();
      const specMap = new Map<string, string[]>();
      for (const spec of parsed.specifiers) {
        const res = resolveTsSpecifier(file, spec.specifier, spec.kind, env);
        if (res.status === "resolved") {
          for (const targetPath of res.paths) edges.add(targetPath);
          specMap.set(spec.specifier, res.paths);
        } else if (res.status === "unsupported") issues.push(res.reason);
        else if (res.status === "unresolved") {
          const priorTargets = baseResolvedTargets?.get(file)?.get(spec.specifier);
          if (!priorTargets?.length || !priorTargets.every((t) => deleted.has(t))) issues.push(res.reason);
        }
      }
      forward.set(file, edges);
      resolvedSpecs.set(file, specMap);
    }),
  );

  return {
    graph: { env, forward, issues: [...new Set(issues)], parsedByFile, resolvedSpecs },
    sourceCount: sourceFiles.length,
    unreadableSources: unreadable,
  };
}

/**
 * A revision whose every source read failed is not a snapshot at all (a shallow clone or unborn base), so a caller
 * that needs it only for stale edges can pass over it; a deleted input still has to be proved.
 */
function isAbsentSnapshot(read: SnapshotRead, tolerateUnreadable: boolean): boolean {
  return tolerateUnreadable && read.unreadableSources === read.sourceCount;
}

function mergeGraphs(
  base: SnapshotGraph | undefined,
  candidate: SnapshotGraph,
): { forward: Map<string, Set<string>>; reverse: Map<string, Set<string>>; nodeCount: number } {
  const forward = new Map<string, Set<string>>();
  const reverse = new Map<string, Set<string>>();
  const allNodes = new Set<string>();
  for (const src of [base?.forward, candidate.forward]) {
    if (!src) continue;
    for (const [from, targets] of src.entries()) {
      allNodes.add(from);
      const fwd = forward.get(from) ?? new Set<string>();
      forward.set(from, fwd);
      for (const to of targets) {
        allNodes.add(to);
        fwd.add(to);
        const rev = reverse.get(to) ?? new Set<string>();
        rev.add(from);
        reverse.set(to, rev);
      }
    }
  }
  return { forward, reverse, nodeCount: allNodes.size };
}

function ensureTestFileDraft(
  drafts: Map<string, GraphDraft>,
  testFile: string,
  forward: ReadonlyMap<string, ReadonlySet<string>>,
  nodeCount: number,
  config: SupermanConfig,
): GraphDraft {
  return ensureDraft(drafts, `ts:${testFile}`, {
    kind: "ordinary",
    files: collectTransitiveInputs(testFile, forward, nodeCount),
    testArgv: [...config.gates.test, testFile],
    runtimeAssets: new Set<string>(),
    nonImportInputs: new Set<string>(),
  });
}

function selectReverseTests(params: {
  touches: readonly PathTouch[];
  reverse: ReadonlyMap<string, ReadonlySet<string>>;
  forward: ReadonlyMap<string, ReadonlySet<string>>;
  nodeCount: number;
  candidateSet: ReadonlySet<string>;
  config: SupermanConfig;
  drafts: Map<string, GraphDraft>;
  claimed: Set<string>;
}): void {
  const { touches, reverse, forward, nodeCount, candidateSet, config, drafts, claimed } = params;
  for (const touch of touches) {
    const suffix = touch.tag === "deleted" ? " (deleted)" : "";
    const visited = new Set<string>([touch.path]);
    const queue: { node: string; chain: string }[] = [{ node: touch.path, chain: touch.path }];
    let reachedAny = false;
    for (const _ of new Uint8Array(nodeCount + 1)) {
      if (queue.length === 0) break;
      const cur = queue.shift() as { node: string; chain: string };
      if (isTestFile(cur.node, config)) {
        reachedAny = true;
        if (candidateSet.has(cur.node) && config.gates.test.length > 0) {
          const draft = ensureTestFileDraft(drafts, cur.node, forward, nodeCount, config);
          draft.reasons.add(`${cur.chain}${suffix}`);
        }
      }
      for (const importer of [...(reverse.get(cur.node) ?? [])].sort(compareText)) {
        if (visited.has(importer)) continue;
        visited.add(importer);
        queue.push({ node: importer, chain: `${cur.chain} → ${importer}` });
      }
    }
    if (reachedAny) claimed.add(touch.path);
  }
}

function selectAllRequiredTests(
  allCandidateFiles: readonly string[],
  forward: ReadonlyMap<string, ReadonlySet<string>>,
  nodeCount: number,
  config: SupermanConfig,
  reasons: readonly string[],
  drafts: Map<string, GraphDraft>,
): void {
  for (const testFile of allCandidateFiles.filter((f) => isTestFile(f, config))) {
    if (config.gates.test.length === 0) continue;
    const draft = ensureTestFileDraft(drafts, testFile, forward, nodeCount, config);
    for (const r of reasons) draft.reasons.add(r);
  }
  for (const rule of config.affected?.globs ?? []) {
    if (rule.kind !== "cli-process" && rule.kind !== "bootstrap-process") continue;
    const argv = ruleTestArgv(rule, allCandidateFiles, config);
    if (argv.length === 0) continue;
    const draft = ensureDraft(
      drafts,
      ruleTargetId(rule),
      ruleDraftInit({ rule, allFiles: allCandidateFiles, testArgv: argv, config, forward, nodeCount }),
    );
    for (const r of reasons) draft.reasons.add(r);
  }
}

function isAmbientParse(parsed: ParsedTsSource): boolean {
  return !parsed.hasModuleSyntax || parsed.hasAmbientAugmentation;
}

function isGraphInputFile(path: string, config: SupermanConfig): boolean {
  return (isTsJsFile(path) || path.toLowerCase().endsWith(".json")) && !isExcludedFromGraph(path, config);
}

function detectAmbientDeclTouches(
  touches: readonly PathTouch[],
  candidateGraph: SnapshotGraph,
  baseGraph: SnapshotGraph | undefined,
): string[] {
  const issues: string[] = [];
  for (const touch of touches) {
    const cand = candidateGraph.parsedByFile.get(touch.path);
    const base = baseGraph?.parsedByFile.get(touch.path);
    const isAmbient = isDeclFile(touch.path)
      ? (!cand && !base) || Boolean(cand && isAmbientParse(cand)) || Boolean(base && isAmbientParse(base))
      : Boolean(cand?.hasAmbientAugmentation || base?.hasAmbientAugmentation);
    if (isAmbient) {
      issues.push(
        `ambient declaration ${touch.path} has unproved global type impact; forcing full required-test selection`,
      );
    }
  }
  return issues;
}

function hasRelevantChanges(touches: readonly PathTouch[], config: SupermanConfig): boolean {
  const globs = config.affected?.globs ?? [];
  const links = config.affected?.links ?? [];
  return touches.some(
    (touch) =>
      isGraphInputFile(touch.path, config) ||
      globs.some((rule) => matchDeclaredRuleReason(rule, touch, config) !== undefined) ||
      links.some((link) => matchesAny([link.from], touch.path)),
  );
}

async function evaluateTsAffected(input: AffectedProviderInput): Promise<ProviderOutput> {
  const config = input.repo.config;
  const touches = expandChangedPaths(input.changed);
  if (!hasRelevantChanges(touches, config)) {
    return {
      targets: [],
      claimed: [],
      precision: "file",
      confidence: "exact",
      typecheckGraph: tsTypecheckGraph(config, "unavailable", "no TS/JS source or declared asset inputs changed"),
    };
  }

  const deletedSet = new Set(touches.filter((t) => t.tag === "deleted" || t.tag === "renamed-from").map((t) => t.path));
  const candidateSet = new Set(input.repo.candidateFiles);
  const allFiles = [...new Set([...input.repo.baseFiles, ...input.repo.candidateFiles, ...touches.map((t) => t.path)])];

  const projectsOwnTypecheck = Boolean(config.affected?.typecheck.projects?.length);
  // A deleted TS/JSON input is the one case that cannot be proved without the base snapshot, so a base revision that
  // cannot be read at all is unproved there and absent (a shallow or unborn base) everywhere else.
  const deletedGraphInput = [...deletedSet].some((path) => isGraphInputFile(path, config));
  const baseRead =
    input.base !== "UNBORN"
      ? await readSnapshotGraph({
          revision: input.base,
          files: input.repo.baseFiles,
          config,
          readBlob: input.repo.readBlob,
          omitTsconfigIssues: projectsOwnTypecheck,
        })
      : undefined;
  const baseGraph = baseRead && isAbsentSnapshot(baseRead, !deletedGraphInput) ? undefined : baseRead?.graph;
  const candidateGraph = (
    await readSnapshotGraph({
      revision: input.head,
      files: input.repo.candidateFiles,
      config,
      readBlob: input.repo.readBlob,
      baseResolvedTargets: baseGraph?.resolvedSpecs,
      deletedSet,
      omitTsconfigIssues: projectsOwnTypecheck,
    })
  ).graph;

  const { forward, reverse, nodeCount } = mergeGraphs(baseGraph, candidateGraph);
  const drafts = new Map<string, GraphDraft>();
  const claimed = new Set<string>();
  const linkIssues: string[] = [];
  selectReverseTests({ touches, reverse, forward, nodeCount, candidateSet, config, drafts, claimed });
  collectDeclaredAndLinks({
    touches,
    allFiles,
    candidateFiles: input.repo.candidateFiles,
    candidateSet,
    config,
    forward,
    nodeCount,
    drafts,
    claimed,
    linkIssues,
  });

  const ambientIssues = detectAmbientDeclTouches(touches, candidateGraph, baseGraph);
  const allIssues = [
    ...new Set([...candidateGraph.issues, ...(baseGraph?.issues ?? []), ...ambientIssues, ...linkIssues]),
  ].sort(compareText);
  if (allIssues.length > 0) {
    for (const touch of touches) {
      if (isGraphInputFile(touch.path, config)) claimed.add(touch.path);
    }
    selectAllRequiredTests(input.repo.candidateFiles, forward, nodeCount, config, allIssues, drafts);
    return {
      targets: finalizeDraftTargets(drafts).sort((a, b) => compareText(a.id, b.id)),
      claimed: [...claimed].sort(compareText),
      precision: "file",
      confidence: "heuristic",
      conservativeCoverage: false,
      forceFullReasons: allIssues,
      typecheckGraph: tsTypecheckGraph(config, "unavailable", allIssues[0] as string),
    };
  }

  const tcResult = projectsOwnTypecheck
    ? undefined
    : evaluateTsCompilerProjects({
        env: candidateGraph.env,
        allFiles,
        forwardEdges: forward,
        touches,
        config,
      });
  for (const c of tcResult?.claimed ?? []) claimed.add(c);
  return {
    targets: [...finalizeDraftTargets(drafts), ...(tcResult?.targets ?? [])].sort((a, b) => compareText(a.id, b.id)),
    claimed: [...claimed].sort(compareText),
    precision: "file",
    confidence: "exact",
    typecheckGraph: tsTypecheckGraph(config, tcResult?.status ?? "unavailable", tcResult?.reason ?? ""),
  };
}

function detectTsRepo(repo: RepoContext): boolean {
  const allFiles = [...repo.candidateFiles, ...repo.baseFiles];
  if (allFiles.some((f) => !f.startsWith("node_modules/") && isTsManifest(f))) return true;
  const configured = repo.config.affected?.providers;
  if (Array.isArray(configured) && configured.includes("ts")) {
    return allFiles.some((f) => isTsJsFile(f) && !isExcludedFromGraph(f, repo.config));
  }
  return false;
}

/**
 * This provider owns typecheck scope only when no declared compiler projects exist: with `affected.typecheck.projects`
 * configured, the verified `projects` provider (ticket 13) owns it, and a competing fallback reason here would make
 * that provider's receipt reasons depend on how many providers happen to be auto-detected.
 */
function tsTypecheckGraph(
  config: SupermanConfig,
  status: "verified" | "unavailable" | "not-applicable",
  reason: string,
): { status: "verified" | "unavailable" | "not-applicable"; reason: string } {
  if (config.affected?.typecheck.projects?.length) return { status: "not-applicable", reason: "" };
  return { status, reason };
}

/** Creates the built-in zero-dependency TS/JS import-graph `AffectedProvider`. */
export function createTsProvider(): AffectedProvider {
  return {
    id: "ts",
    version: PROVIDER_VERSION,
    detect: async (repo) => detectTsRepo(repo),
    affected: evaluateTsAffected,
  };
}
