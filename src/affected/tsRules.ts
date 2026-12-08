/**
 * Declared broad process rules, runtime assets, non-import inputs, and
 * `affected.links` target drafting helpers for the TS/JS provider (ADR 0010,
 * spec §5.7, §5.10).
 */
import type { AffectedGlobRule, AffectedTargetKind, SupermanConfig } from "../config.ts";
import { matchesAny } from "../glob.ts";
import { compareText, DEFAULT_AFFECTED_IGNORE, normalizeRepoPath, type PathTouch } from "./forceFull.ts";
import { isTsJsFile } from "./tsResolve.ts";
import type { ProviderTarget } from "./types.ts";

export type GraphDraft = {
  id: string;
  kind: AffectedTargetKind;
  files: Set<string>;
  reasons: Set<string>;
  testArgv: string[];
  runtimeAssets: Set<string>;
  nonImportInputs: Set<string>;
};

export function isTestFile(path: string, config: SupermanConfig): boolean {
  return isTsJsFile(path) && matchesAny(config.paths.tests, path);
}

export function isExcludedFromGraph(path: string, config: SupermanConfig): boolean {
  if (path.startsWith("node_modules/") || path.startsWith(".git/")) return true;
  if (matchesAny(config.paths.tests, path) || matchesAny(config.paths.testSupport, path)) return false;
  if (path.startsWith(".archgate/") || path.startsWith(".superman/")) return true;
  return matchesAny(config.affected?.ignore ?? DEFAULT_AFFECTED_IGNORE, path);
}

const DEFAULT_BOOTSTRAP_PROCESS_PREFIXES = [
  "src/",
  ".superman/deno-bootstrap/",
  ".superman/ci/",
  ".superman/hooks/",
] as const;

function isDefaultProcessSource(
  kind: "cli-process" | "bootstrap-process",
  path: string,
  config: SupermanConfig,
): boolean {
  if (matchesAny(config.paths.tests, path) || matchesAny(config.paths.testSupport, path)) return false;
  if (kind === "cli-process") return path.startsWith("src/");
  return DEFAULT_BOOTSTRAP_PROCESS_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export function ruleTargetId(rule: AffectedGlobRule): string {
  return rule.target.includes(":") ? rule.target : `glob:${rule.target}`;
}

export function ruleTestArgv(
  rule: AffectedGlobRule,
  candidateFiles: readonly string[],
  config: SupermanConfig,
): string[] {
  if (rule.test?.length) return [...rule.test];
  const matched = candidateFiles.filter((f) => matchesAny([rule.match], f) && isTestFile(f, config)).sort(compareText);
  return matched.length > 0 && config.gates.test.length > 0 ? [...config.gates.test, ...matched] : [];
}

export function ensureDraft(
  drafts: Map<string, GraphDraft>,
  id: string,
  init: Omit<GraphDraft, "id" | "reasons">,
): GraphDraft {
  const existing = drafts.get(id);
  if (!existing) {
    const created: GraphDraft = { id, ...init, reasons: new Set<string>() };
    drafts.set(id, created);
    return created;
  }
  if (init.kind !== "ordinary") existing.kind = init.kind;
  for (const f of init.files) existing.files.add(f);
  for (const a of init.runtimeAssets) existing.runtimeAssets.add(a);
  for (const n of init.nonImportInputs) existing.nonImportInputs.add(n);
  return existing;
}

function collectProcessSources(rule: AffectedGlobRule, allFiles: readonly string[], config: SupermanConfig): string[] {
  if (rule.kind !== "cli-process" && rule.kind !== "bootstrap-process") return [];
  if (rule.sourceDependencies?.length) {
    return allFiles.filter((f) => matchesAny(rule.sourceDependencies as string[], f));
  }
  const kind = rule.kind;
  return allFiles.filter((f) => isDefaultProcessSource(kind, f, config));
}

export function collectTransitiveInputs(
  testFile: string,
  forward: ReadonlyMap<string, ReadonlySet<string>>,
  nodeCount: number,
): Set<string> {
  const files = new Set<string>();
  const seen = new Set<string>([testFile]);
  const queue = [testFile];
  for (const _ of new Uint8Array(nodeCount + 1)) {
    if (queue.length === 0) break;
    const cur = queue.shift() as string;
    files.add(cur);
    for (const dep of forward.get(cur) ?? []) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      queue.push(dep);
    }
  }
  return files;
}

export function ruleDraftInit(params: {
  rule: AffectedGlobRule;
  allFiles: readonly string[];
  testArgv: string[];
  config: SupermanConfig;
  forward: ReadonlyMap<string, ReadonlySet<string>>;
  nodeCount: number;
}): Omit<GraphDraft, "id" | "reasons"> {
  const { rule, allFiles, testArgv, config, forward, nodeCount } = params;
  const matched = (patterns: readonly string[] | undefined) =>
    patterns?.length ? allFiles.filter((f) => matchesAny(patterns, f)) : [];
  const ruleFiles = matched([rule.match]);
  const runtimeAssets = matched(rule.runtimeAssets);
  const nonImportInputs = matched(rule.nonImportInputs);
  const processSources = collectProcessSources(rule, allFiles, config);
  const files = new Set<string>([...ruleFiles, ...runtimeAssets, ...nonImportInputs, ...processSources]);
  for (const file of ruleFiles) {
    for (const dep of collectTransitiveInputs(file, forward, nodeCount)) files.add(dep);
  }
  return {
    kind: rule.kind ?? "ordinary",
    files,
    testArgv,
    runtimeAssets: new Set<string>(runtimeAssets),
    nonImportInputs: new Set<string>(nonImportInputs),
  };
}

function touchSuffix(tag: PathTouch["tag"]): string {
  return tag === "changed" ? "" : `, ${tag}`;
}

export function matchDeclaredRuleReason(
  rule: AffectedGlobRule,
  touch: PathTouch,
  config: SupermanConfig,
): string | undefined {
  const id = ruleTargetId(rule);
  const tag = touchSuffix(touch.tag);
  const assetGroups: readonly [readonly string[] | undefined, string][] = [
    [rule.runtimeAssets, "runtime-asset"],
    [rule.nonImportInputs, "non-import-input"],
  ];
  for (const [patterns, label] of assetGroups) {
    if (patterns?.length && matchesAny(patterns, touch.path)) return `${touch.path} → ${id} (${label}${tag})`;
  }
  if (rule.kind !== "cli-process" && rule.kind !== "bootstrap-process") return undefined;
  const srcDeps = rule.sourceDependencies;
  if (srcDeps?.length && matchesAny(srcDeps, touch.path)) {
    return `${touch.path} → ${id} (${rule.kind}: source-dependency${tag})`;
  }
  if (!srcDeps?.length && isDefaultProcessSource(rule.kind, touch.path, config)) {
    return `${touch.path} → ${id} (${rule.kind}: source change${tag})`;
  }
  return matchesAny([rule.match], touch.path) ? `${touch.path} → ${id} (${rule.kind}${tag})` : undefined;
}

export function collectDeclaredAndLinks(params: {
  touches: readonly PathTouch[];
  allFiles: readonly string[];
  candidateFiles: readonly string[];
  candidateSet: ReadonlySet<string>;
  config: SupermanConfig;
  forward: ReadonlyMap<string, ReadonlySet<string>>;
  nodeCount: number;
  drafts: Map<string, GraphDraft>;
  claimed: Set<string>;
  linkIssues: string[];
}): void {
  const { touches, allFiles, candidateFiles, candidateSet, config, forward, nodeCount, drafts, claimed, linkIssues } =
    params;
  for (const touch of touches) {
    for (const rule of config.affected?.globs ?? []) {
      const reason = matchDeclaredRuleReason(rule, touch, config);
      if (!reason) continue;
      const argv = ruleTestArgv(rule, candidateFiles, config);
      if (argv.length === 0) continue;
      claimed.add(touch.path);
      const draft = ensureDraft(
        drafts,
        ruleTargetId(rule),
        ruleDraftInit({ rule, allFiles, testArgv: argv, config, forward, nodeCount }),
      );
      draft.reasons.add(reason);
    }
    const suffix = touchSuffix(touch.tag);
    for (const link of config.affected?.links ?? []) {
      if (!matchesAny([link.from], touch.path)) continue;
      let emitted = false;
      for (const rawTarget of link.to) {
        const isTsTarget = rawTarget.startsWith("ts:");
        const targetFile = normalizeRepoPath(isTsTarget ? rawTarget.slice(3) : rawTarget);
        if (!isTestFile(targetFile, config) || !candidateSet.has(targetFile)) {
          if (isTsTarget) {
            linkIssues.push(`affected.links target "${rawTarget}" for ${touch.path} does not exist in candidate tests`);
          }
          continue;
        }
        if (!config.gates.test.length) continue;
        emitted = true;
        const id = `ts:${targetFile}`;
        const draft = ensureDraft(drafts, id, {
          kind: "ordinary",
          files: collectTransitiveInputs(targetFile, forward, nodeCount),
          testArgv: [...config.gates.test, targetFile],
          runtimeAssets: new Set<string>(),
          nonImportInputs: new Set<string>(),
        });
        draft.files.add(touch.path);
        draft.nonImportInputs.add(touch.path);
        draft.reasons.add(`${touch.path} → ${id} (link: ${link.from}${suffix})`);
      }
      if (emitted) claimed.add(touch.path);
    }
  }
}

export function finalizeDraftTargets(drafts: ReadonlyMap<string, GraphDraft>): ProviderTarget[] {
  return [...drafts.values()].map((draft) => ({
    id: draft.id,
    kind: draft.kind,
    files: [...draft.files].sort(compareText),
    commands: { test: draft.testArgv },
    reasons: [...draft.reasons].sort(compareText),
    ...(draft.runtimeAssets.size > 0 ? { runtimeAssets: [...draft.runtimeAssets].sort(compareText) } : {}),
    ...(draft.nonImportInputs.size > 0 ? { nonImportInputs: [...draft.nonImportInputs].sort(compareText) } : {}),
  }));
}
