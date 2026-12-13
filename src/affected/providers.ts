/**
 * Built-in affected providers: the configured `glob` fallback provider and the
 * verified compiler-project provider (`projects`), plus provider resolution.
 * Real ecosystem adapters follow in tickets 14–20 using the same `AffectedProvider` interface.
 */
import {
  type AffectedGlobRule,
  type AffectedTargetKind,
  type AffectedTypecheckProject,
  type SupermanConfig,
  typecheckArgvs,
} from "../config.ts";
import { matchesAny } from "../glob.ts";
import { expandChangedPaths, type PathTouch, repositoryFiles, tagSuffix } from "./changedPaths.ts";
import { projectEdgeRefusal, verifyCompilerProjects } from "./compilerProjects.ts";
import { walkDependents } from "./dependents.ts";
import { createElixirProvider } from "./elixir.ts";
import { compareText } from "./forceFull.ts";
import { createHaskellProvider } from "./haskell.ts";
import { createMoonProvider } from "./moonProvider.ts";
import { createNxProvider } from "./nxProvider.ts";
import { createPythonProvider } from "./python.ts";
import { createRustProvider } from "./rust.ts";
import { createTsProvider } from "./ts.ts";
import { createTurboProvider } from "./turboProvider.ts";
import type { AffectedProvider, AffectedProviderInput, ProviderOutput, ProviderTarget } from "./types.ts";

export { expandChangedPaths } from "./changedPaths.ts";

const PROVIDER_VERSION = "superman 0.0.0";

type TargetDraft = {
  id: string;
  kind: AffectedTargetKind;
  files: Set<string>;
  reasons: Set<string>;
  commands: { test?: string[]; typecheck?: string[] };
  runtimeAssets: Set<string>;
  nonImportInputs: Set<string>;
};

function isDefaultCliProcessSource(path: string, config: SupermanConfig): boolean {
  if (matchesAny(config.paths.tests, path) || matchesAny(config.paths.testSupport, path)) return false;
  return path.startsWith("src/");
}

function globTargetId(rule: AffectedGlobRule): string {
  return rule.target.includes(":") ? rule.target : `glob:${rule.target}`;
}

function collectMatchingFiles(allFiles: readonly string[], patterns: readonly string[]): string[] {
  return allFiles.filter((file) => matchesAny(patterns, file));
}

function collectCliProcessSources(
  rule: AffectedGlobRule,
  allFiles: readonly string[],
  config: SupermanConfig,
): string[] {
  if (rule.kind !== "cli-process") return [];
  if (rule.sourceDependencies?.length) return collectMatchingFiles(allFiles, rule.sourceDependencies);
  return allFiles.filter((file) => isDefaultCliProcessSource(file, config));
}

function getOrCreateGlobDraft(
  drafts: Map<string, TargetDraft>,
  rule: AffectedGlobRule,
  allFiles: readonly string[],
  config: SupermanConfig,
): TargetDraft {
  const id = globTargetId(rule);
  const existing = drafts.get(id);
  if (existing) return existing;
  const runtimeAssets = new Set<string>(collectMatchingFiles(allFiles, rule.runtimeAssets ?? []));
  const nonImportInputs = new Set<string>(collectMatchingFiles(allFiles, rule.nonImportInputs ?? []));
  const cliSources = collectCliProcessSources(rule, allFiles, config);
  const draft: TargetDraft = {
    id,
    kind: rule.kind ?? "ordinary",
    files: new Set<string>([
      ...collectMatchingFiles(allFiles, [rule.match]),
      ...runtimeAssets,
      ...nonImportInputs,
      ...cliSources,
    ]),
    reasons: new Set<string>(),
    commands: {
      ...(rule.test?.length ? { test: [...rule.test] } : {}),
      ...(rule.typecheck?.length ? { typecheck: [...rule.typecheck] } : {}),
    },
    runtimeAssets,
    nonImportInputs,
  };
  drafts.set(id, draft);
  return draft;
}

function matchGlobRule(
  rule: AffectedGlobRule,
  touch: PathTouch,
  config: SupermanConfig,
  skipMatchPaths?: ReadonlySet<string>,
): string | undefined {
  const id = globTargetId(rule);
  const suffix = tagSuffix(touch.tag);
  if (!skipMatchPaths?.has(touch.path) && matchesAny([rule.match], touch.path)) {
    return `${touch.path} → ${id} (glob: ${rule.match}${suffix})`;
  }
  if (rule.runtimeAssets?.length && matchesAny(rule.runtimeAssets, touch.path)) {
    return `${touch.path} → ${id} (runtime-asset${suffix})`;
  }
  if (rule.nonImportInputs?.length && matchesAny(rule.nonImportInputs, touch.path)) {
    return `${touch.path} → ${id} (non-import-input${suffix})`;
  }
  if (rule.kind === "cli-process") {
    if (rule.sourceDependencies?.length) {
      return matchesAny(rule.sourceDependencies, touch.path)
        ? `${touch.path} → ${id} (cli-process: source-dependency${suffix})`
        : undefined;
    }
    if (isDefaultCliProcessSource(touch.path, config)) {
      return `${touch.path} → ${id} (cli-process: source change${suffix})`;
    }
  }
  return undefined;
}

function attachLinkTarget(params: {
  rawTarget: string;
  touch: PathTouch;
  from: string;
  config: SupermanConfig;
  allFiles: readonly string[];
  rulesById: ReadonlyMap<string, AffectedGlobRule>;
  drafts: Map<string, TargetDraft>;
}): void {
  const { rawTarget, touch, from, config, allFiles, rulesById, drafts } = params;
  const suffix = tagSuffix(touch.tag);
  const rule = rulesById.get(rawTarget) ?? rulesById.get(`glob:${rawTarget}`);
  if (rule) {
    const draft = getOrCreateGlobDraft(drafts, rule, allFiles, config);
    draft.files.add(touch.path);
    draft.nonImportInputs.add(touch.path);
    draft.reasons.add(`${touch.path} → ${draft.id} (link: ${from}${suffix})`);
    return;
  }
  const id = rawTarget.includes(":") ? rawTarget : `glob:${rawTarget}`;
  const existing = drafts.get(id) ?? {
    id,
    kind: "ordinary" as const,
    files: new Set<string>(),
    reasons: new Set<string>(),
    commands: {},
    runtimeAssets: new Set<string>(),
    nonImportInputs: new Set<string>(),
  };
  existing.files.add(touch.path);
  existing.nonImportInputs.add(touch.path);
  existing.reasons.add(`${touch.path} → ${id} (link: ${from}${suffix})`);
  drafts.set(id, existing);
}

function applyLinks(params: {
  touches: readonly PathTouch[];
  config: SupermanConfig;
  allFiles: readonly string[];
  rulesById: ReadonlyMap<string, AffectedGlobRule>;
  drafts: Map<string, TargetDraft>;
  claimed: Set<string>;
}): void {
  const { touches, config, allFiles, rulesById, drafts, claimed } = params;
  for (const link of config.affected?.links ?? []) {
    for (const touch of touches) {
      if (!matchesAny([link.from], touch.path)) continue;
      claimed.add(touch.path);
      for (const rawTarget of link.to) {
        attachLinkTarget({ rawTarget, touch, from: link.from, config, allFiles, rulesById, drafts });
      }
    }
  }
}

function finalizeDrafts(drafts: ReadonlyMap<string, TargetDraft>): ProviderTarget[] {
  return [...drafts.values()]
    .map(
      (draft): ProviderTarget => ({
        id: draft.id,
        kind: draft.kind,
        files: [...draft.files].sort(compareText),
        reasons: [...draft.reasons].sort(compareText),
        commands: draft.commands,
        ...(draft.runtimeAssets.size > 0 ? { runtimeAssets: [...draft.runtimeAssets].sort(compareText) } : {}),
        ...(draft.nonImportInputs.size > 0 ? { nonImportInputs: [...draft.nonImportInputs].sort(compareText) } : {}),
      }),
    )
    .sort((left, right) => compareText(left.id, right.id));
}

function applyRuleMatches(params: {
  rule: AffectedGlobRule;
  touches: readonly PathTouch[];
  config: SupermanConfig;
  allFiles: readonly string[];
  drafts: Map<string, TargetDraft>;
  claimed: Set<string>;
  skipMatchPaths?: ReadonlySet<string>;
}): void {
  const { rule, touches, config, allFiles, drafts, claimed, skipMatchPaths } = params;
  for (const touch of touches) {
    const reason = matchGlobRule(rule, touch, config, skipMatchPaths);
    if (!reason) continue;
    claimed.add(touch.path);
    const draft = getOrCreateGlobDraft(drafts, rule, allFiles, config);
    draft.reasons.add(reason);
  }
}

function evaluateGlobProvider(input: AffectedProviderInput): ProviderOutput {
  const config = input.repo.config;
  const rules = config.affected?.globs ?? [];
  const touches = expandChangedPaths(input.changed);
  const allFiles = repositoryFiles(input.repo, touches);
  const drafts = new Map<string, TargetDraft>();
  const claimed = new Set<string>();
  const rulesById = new Map<string, AffectedGlobRule>();
  for (const rule of rules) {
    rulesById.set(globTargetId(rule), rule);
    applyRuleMatches({
      rule,
      touches,
      config,
      allFiles,
      drafts,
      claimed,
      skipMatchPaths: input.repo.monorepoClaimed,
    });
  }
  applyLinks({ touches, config, allFiles, rulesById, drafts, claimed });
  return {
    targets: finalizeDrafts(drafts),
    claimed: [...claimed].sort(compareText),
    precision: "package",
    confidence: "exact",
    typecheckGraph: {
      status: "unavailable",
      reason: "glob provider does not supply a verified compiler project graph",
    },
  };
}

function createGlobProvider(): AffectedProvider {
  return {
    id: "glob",
    version: PROVIDER_VERSION,
    async detect(repo) {
      const affected = repo.config.affected;
      return Boolean(affected?.globs?.length || affected?.links?.length);
    },
    async affected(input) {
      return evaluateGlobProvider(input);
    },
  };
}

type ProjectGraph =
  | { ok: true; byId: Map<string, AffectedTypecheckProject>; reverse: Map<string, Set<string>> }
  | { ok: false; reason: string };

type SelectedProject = { project: AffectedTypecheckProject; reasons: Set<string> };

function validateProjectGraph(projects: readonly AffectedTypecheckProject[]): ProjectGraph {
  const byId = new Map<string, AffectedTypecheckProject>();
  const reverse = new Map<string, Set<string>>();
  for (const project of projects) {
    if (byId.has(project.id)) {
      return { ok: false, reason: `duplicate compiler project id: ${project.id}` };
    }
    if (!project.command.length) {
      return { ok: false, reason: `compiler project ${project.id} is missing explicit typecheck argv` };
    }
    byId.set(project.id, project);
    reverse.set(project.id, new Set<string>());
  }
  for (const project of projects) {
    for (const ref of project.references ?? []) {
      const dependents = reverse.get(ref);
      if (!dependents) return { ok: false, reason: `compiler project ${project.id} references unknown project ${ref}` };
      dependents.add(project.id);
    }
  }
  return { ok: true, byId, reverse };
}

export function propagateDependents(params: {
  startId: string;
  originPath: string;
  tag: PathTouch["tag"];
  byId: ReadonlyMap<string, AffectedTypecheckProject>;
  reverse: ReadonlyMap<string, ReadonlySet<string>>;
  selected: Map<string, SelectedProject>;
}): void {
  const { startId, originPath, tag, byId, reverse, selected } = params;
  const suffix = tagSuffix(tag);
  for (const [depId, chain] of walkDependents(startId, reverse, (id) => `projects:${id}`)) {
    if (depId === startId) continue;
    const record = selected.get(depId) ?? {
      project: byId.get(depId) as AffectedTypecheckProject,
      reasons: new Set<string>(),
    };
    record.reasons.add(`${originPath} → ${chain} (project-reference${suffix})`);
    selected.set(depId, record);
  }
}

function finalizeProjectTargets(
  selected: ReadonlyMap<string, SelectedProject>,
  allFiles: readonly string[],
): ProviderTarget[] {
  return [...selected.values()]
    .map(({ project, reasons }) => {
      const patterns = [...project.match, ...(project.inputs ?? [])];
      const files = collectMatchingFiles(allFiles, patterns).sort(compareText);
      const nonImportInputs = project.inputs?.length
        ? collectMatchingFiles(allFiles, project.inputs).sort(compareText)
        : [];
      return {
        id: `projects:${project.id}`,
        kind: "ordinary" as const,
        files,
        reasons: [...reasons].sort(compareText),
        commands: { typecheck: [...project.command] },
        ...(nonImportInputs.length > 0 ? { nonImportInputs } : {}),
      };
    })
    .sort((left, right) => compareText(left.id, right.id));
}

function unavailableProjects(reason: string): ProviderOutput {
  return {
    targets: [],
    claimed: [],
    precision: "project",
    confidence: "exact",
    typecheckGraph: { status: "unavailable", reason },
  };
}

async function evaluateVerifiedProjects(input: AffectedProviderInput): Promise<ProviderOutput> {
  const projects = input.repo.config.affected?.typecheck.projects ?? [];
  const graph = validateProjectGraph(projects);
  if (!graph.ok) return unavailableProjects(graph.reason);
  const touches = expandChangedPaths(input.changed);
  const evidence = await verifyCompilerProjects({
    projects,
    changedPaths: touches.map((touch) => touch.path),
    typecheck: typecheckArgvs(input.repo.config.gates.typecheck),
    readConfig: (path) => input.repo.readBlob(input.head, path),
    checkout: { candidateFiles: input.repo.candidateFiles, root: input.repo.root },
  });
  if (!evidence.ok) return unavailableProjects(evidence.reason);
  const allFiles = repositoryFiles(input.repo, touches);
  const claimed = new Set<string>();
  const selected = new Map<string, SelectedProject>();
  for (const project of projects) {
    const patterns = [...project.match, ...(project.inputs ?? [])];
    for (const touch of touches) {
      if (!matchesAny(patterns, touch.path)) continue;
      claimed.add(touch.path);
      const record = selected.get(project.id) ?? { project, reasons: new Set<string>() };
      record.reasons.add(`${touch.path} → projects:${project.id} (compiler-project${tagSuffix(touch.tag)})`);
      selected.set(project.id, record);
      propagateDependents({
        startId: project.id,
        originPath: touch.path,
        tag: touch.tag,
        byId: graph.byId,
        reverse: graph.reverse,
        selected,
      });
    }
  }
  const edge = projectEdgeRefusal(
    [...selected.values()].map(({ project }) => project),
    graph.reverse,
  );
  if (edge) return unavailableProjects(edge);
  return {
    targets: finalizeProjectTargets(selected, allFiles),
    claimed: [...claimed].sort(compareText),
    precision: "project",
    confidence: "exact",
    typecheckGraph: { status: "verified", reason: "verified compiler project graph and explicit argv" },
  };
}

function createVerifiedProjectsProvider(): AffectedProvider {
  return {
    id: "projects",
    version: PROVIDER_VERSION,
    async detect(repo) {
      return Boolean(repo.config.affected?.typecheck.projects?.length);
    },
    async affected(input) {
      return evaluateVerifiedProjects(input);
    },
  };
}

function appendUniqueProvider(
  provider: AffectedProvider | undefined,
  ordered: AffectedProvider[],
  added: Set<string>,
): void {
  if (!provider || added.has(provider.id)) return;
  ordered.push(provider);
  added.add(provider.id);
}

const AUTO_PROVIDER_RANK: Readonly<Record<string, number>> = {
  moon: 0,
  nx: 1,
  turbo: 2,
  glob: 4,
};

function autoProviderRank(id: string): number {
  return AUTO_PROVIDER_RANK[id] ?? 3;
}

/** Resolves active providers in deterministic order from config plus any registered adapters. */
export function resolveProviders(
  config: SupermanConfig,
  extraProviders: readonly AffectedProvider[] = [],
): AffectedProvider[] {
  const hasProjects = Boolean(config.affected?.typecheck.projects?.length);
  const available = new Map<string, AffectedProvider>([
    ["moon", createMoonProvider()],
    ["nx", createNxProvider()],
    ["turbo", createTurboProvider()],
    ["elixir", createElixirProvider()],
    ["glob", createGlobProvider()],
    ["haskell", createHaskellProvider()],
    ["python", createPythonProvider()],
    ["ts", createTsProvider()],
  ]);
  if (hasProjects) available.set("projects", createVerifiedProjectsProvider());
  available.set("rust", createRustProvider());
  for (const provider of extraProviders) available.set(provider.id, provider);

  const configured = config.affected?.providers ?? "auto";
  if (configured === "auto") {
    return [...available.values()].sort(
      (left, right) => autoProviderRank(left.id) - autoProviderRank(right.id) || compareText(left.id, right.id),
    );
  }
  const ordered: AffectedProvider[] = [];
  const added = new Set<string>();
  for (const id of configured) appendUniqueProvider(available.get(id), ordered, added);
  for (const extra of extraProviders) appendUniqueProvider(extra, ordered, added);
  appendUniqueProvider(available.get("projects"), ordered, added);
  return ordered;
}
