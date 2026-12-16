import { compareText, normalizeRepoPath } from "../affected/forceFull.ts";
import type { AffectedReceiptBlock } from "../affected/types.ts";
import type { AffectedTypecheckProject, TypecheckCommands } from "../config.ts";
import { matchesAny } from "../glob.ts";
import { type G2Scopes, g2Commands } from "./gateScopes.ts";

export type G2TargetUnit = {
  target: string;
  argv: readonly string[];
  files?: readonly string[];
  runtimeAssets?: readonly string[];
  nonImportInputs?: readonly string[];
};

type ResolvedG2TargetUnit = {
  target: string;
  argv: string[];
  files: string[];
  runtimeAssets: string[];
  nonImportInputs: string[];
};

export type BuildG2UnitsInput = {
  affected?: { model: AffectedReceiptBlock; scopes: G2Scopes };
  candidateFiles: readonly string[];
  fullTypecheckArgvs: TypecheckCommands;
  fullTestArgv: readonly string[];
  projects?: readonly AffectedTypecheckProject[];
  uncachedFullReason?: string;
  hasCoveragePolicy?: boolean;
};

export type G2UnitPlan = {
  typecheckMode: "affected" | "full";
  typecheckArgvs: TypecheckCommands;
  typecheckUnits: ResolvedG2TargetUnit[];
  testMode: "affected" | "full";
  testArgvs: string[][];
  testUnits: ResolvedG2TargetUnit[];
  bypassCacheReason?: string;
};

const TYPECHECK_INPUT_PATTERNS = [
  "**/*.ts",
  "**/*.tsx",
  "**/*.mts",
  "**/*.cts",
  "**/*.js",
  "**/*.jsx",
  "**/*.mjs",
  "**/*.cjs",
  "**/*.d.ts",
  "**/*.d.mts",
  "**/*.d.cts",
  "**/*.json",
  "tsconfig*.json",
  "**/tsconfig*.json",
];

const FULL_TEST_RUNTIME_ASSET_PATTERNS = ["schema/**", "**/schema/**/*.json", "skills/**"];
const UNCLOSED_TEST_TARGET_PREFIXES = ["rust:", "elixir:"] as const;

function requiresFullCandidateTestFiles(targetId: string): boolean {
  return UNCLOSED_TEST_TARGET_PREFIXES.some((prefix) => targetId.startsWith(prefix));
}

export function isTypecheckInputFile(path: string): boolean {
  return matchesAny(TYPECHECK_INPUT_PATTERNS, path, { caseInsensitive: true });
}

export function expandProjectTypecheckFiles(
  targetId: string,
  projects: readonly AffectedTypecheckProject[],
  normalizedCandidates: readonly string[],
): string[] {
  if (!targetId.startsWith("projects:")) return [];
  const rootId = targetId.slice("projects:".length);
  const byId = new Map(projects.map((p) => [p.id, p]));
  if (!byId.has(rootId)) return [];
  const visited = new Set<string>([rootId]);
  const queue: string[] = [rootId];
  for (const id of queue) {
    const proj = byId.get(id) as AffectedTypecheckProject;
    for (const refId of proj.references ?? []) {
      if (byId.has(refId) && !visited.has(refId)) {
        visited.add(refId);
        queue.push(refId);
      }
    }
  }
  const patterns: string[] = ["tsconfig*.json", "**/*.d.ts", "**/*.d.mts", "**/*.d.cts", "**/*.json"];
  for (const id of visited) {
    const proj = byId.get(id) as AffectedTypecheckProject;
    patterns.push(...proj.match, ...(proj.inputs ?? []));
  }
  return normalizedCandidates.filter((f) => matchesAny(patterns, f, { caseInsensitive: true })).sort(compareText);
}

function dedupG2TargetUnits(units: readonly ResolvedG2TargetUnit[]): ResolvedG2TargetUnit[] {
  const byArgv = new Map<string, ResolvedG2TargetUnit>();
  for (const unit of units) {
    const key = JSON.stringify(unit.argv);
    const existing = byArgv.get(key);
    if (!existing) {
      byArgv.set(key, {
        target: unit.target,
        argv: [...unit.argv],
        files: [...unit.files],
        runtimeAssets: [...unit.runtimeAssets],
        nonImportInputs: [...unit.nonImportInputs],
      });
    } else {
      existing.files = [...new Set([...existing.files, ...unit.files])].sort(compareText);
      existing.runtimeAssets = [...new Set([...existing.runtimeAssets, ...unit.runtimeAssets])].sort(compareText);
      existing.nonImportInputs = [...new Set([...existing.nonImportInputs, ...unit.nonImportInputs])].sort(compareText);
    }
  }
  return [...byArgv.values()];
}

function withNoCacheFlag(argv: readonly string[]): string[] {
  return argv.includes("vitest") && !argv.includes("--no-cache") ? [...argv, "--no-cache"] : [...argv];
}

export function buildG2UnitsFromScopes(input: BuildG2UnitsInput): G2UnitPlan {
  const normalizedCandidates = input.candidateFiles.map(normalizeRepoPath);
  const allTypecheckFiles = normalizedCandidates.filter(isTypecheckInputFile);
  const allCandidateFiles = [...normalizedCandidates].sort(compareText);
  const fullTestRuntimeAssets = normalizedCandidates
    .filter((f) => matchesAny(FULL_TEST_RUNTIME_ASSET_PATTERNS, f, { caseInsensitive: true }))
    .sort(compareText);

  const forceFull = Boolean(input.uncachedFullReason);
  const affected = input.affected;
  const affectedTypecheck = !forceFull && affected?.scopes.typecheck.mode === "affected" ? affected : undefined;
  const affectedTests =
    !forceFull && !input.hasCoveragePolicy && affected?.scopes.tests.mode === "affected" ? affected : undefined;
  const testMode: "affected" | "full" = affectedTests ? "affected" : "full";

  const affectedTcUnits = affectedTypecheck
    ? dedupG2TargetUnits(
        affectedTypecheck.model.targets
          .filter((t) => Boolean(t.commands.typecheck?.length))
          .map((t) => {
            const extraRefFiles = input.projects
              ? expandProjectTypecheckFiles(t.id, input.projects, normalizedCandidates)
              : [];
            const boundClosure =
              extraRefFiles.length > 0
                ? extraRefFiles
                : t.id.startsWith("ts:project:")
                  ? allTypecheckFiles
                  : allCandidateFiles;
            return {
              target: t.id,
              argv: [...(t.commands.typecheck as string[])],
              files: [...new Set([...t.files, ...boundClosure])].sort(compareText),
              runtimeAssets: [...(t.runtimeAssets ?? [])],
              nonImportInputs: [...(t.nonImportInputs ?? [])],
            };
          }),
      )
    : [];
  const typecheckMode: "affected" | "full" = affectedTcUnits.length > 0 ? "affected" : "full";
  const typecheckUnits: ResolvedG2TargetUnit[] =
    affectedTcUnits.length > 0
      ? affectedTcUnits
      : (
          (!forceFull && affected ? g2Commands(affected.scopes).typecheckCommands : undefined) ??
          input.fullTypecheckArgvs
        ).map((argv, index, list) => ({
          target: list.length === 1 ? "repo:typecheck" : `repo:typecheck:${index}`,
          argv: [...argv],
          files: allCandidateFiles,
          runtimeAssets: [],
          nonImportInputs: [],
        }));
  const [firstTcArgv, ...restTcArgvs] = typecheckUnits.map((u) => u.argv);
  const typecheckArgvs: TypecheckCommands = [firstTcArgv as string[], ...restTcArgvs];

  const fullTestCmd =
    forceFull || input.hasCoveragePolicy ? withNoCacheFlag(input.fullTestArgv) : [...input.fullTestArgv];
  const testUnits: ResolvedG2TargetUnit[] = affectedTests
    ? dedupG2TargetUnits(
        affectedTests.model.targets
          .filter((t) => Boolean(t.commands.test?.length))
          .map((t) => ({
            target: t.id,
            argv: [...(t.commands.test as string[])],
            files: requiresFullCandidateTestFiles(t.id)
              ? [...new Set([...t.files, ...allCandidateFiles])].sort(compareText)
              : [...t.files].sort(compareText),
            runtimeAssets: [...(t.runtimeAssets ?? [])],
            nonImportInputs: [...(t.nonImportInputs ?? [])],
          })),
      )
    : [
        {
          target: "repo:test",
          argv: fullTestCmd,
          files: allCandidateFiles,
          runtimeAssets: fullTestRuntimeAssets,
          nonImportInputs: [],
        },
      ];

  const bypassCacheReason =
    input.uncachedFullReason ??
    (input.hasCoveragePolicy
      ? "coverage policy requires uncached full G2 execution without verified incremental coverage"
      : affected?.scopes.tests.cache === "never"
        ? (affected.model.execution.reason ?? "G2 scope disallows cache reuse")
        : undefined);

  return {
    typecheckMode,
    typecheckArgvs,
    typecheckUnits,
    testMode,
    testArgvs: testUnits.map((u) => u.argv),
    testUnits,
    ...(bypassCacheReason ? { bypassCacheReason } : {}),
  };
}
