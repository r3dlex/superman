/**
 * G6 mutation consumer on top of the shared change model (Ticket 12 AC 13,
 * spec §5.4, §5.7). Retains risk-affected product and owned operational
 * enforcement inputs, handles non-source invalidations, requires explicit
 * proof for function narrowing, preserves equivalent base/candidate vs new
 * populations, and keeps mutation execution fresh (`cacheReuseAllowed: false`).
 */
import { resolveEnclosingSelectors } from "../gates/mutationScope.ts";
import { matchesAny } from "../glob.ts";
import { compareText, normalizeRepoPath } from "./forceFull.ts";
import { expandChangedPaths } from "./providers.ts";
import type { AffectedReceiptBlock, ForceFullGroup } from "./types.ts";

type MutationEnclosingUnit = {
  file: string;
  kind: "function";
  startLine: number;
  endLine: number;
};

export type MutationConsumerOptions = {
  lane: "normal" | "slow" | "broad";
  baseFiles: readonly string[];
  candidateFiles: readonly string[];
  productScope: readonly string[];
  operationalEnforcementScope?: readonly string[];
  testToSourceMap?: Record<string, string[]>;
  reverseImportGraph?: Record<string, string[]>;
  criticalModules?: readonly { module: string; case: string }[];
  addedLinesByFile?: Record<string, number[]>;
  sourceByFile?: Record<string, string>;
  functionNarrowingProof?: { proved: boolean; reason?: string };
  /** Why the caller already measures the whole scope (G6's ratchet tightening); it broadens like a force-full trigger. */
  broadenedBy?: "ratchet-tightening";
};

export type MutationChangeSelection = {
  lane: "normal" | "slow" | "broad";
  existingFiles: string[];
  productExistingFiles: string[];
  operationalExistingFiles: string[];
  newFiles: string[];
  productNewFiles: string[];
  operationalNewFiles: string[];
  removedFiles: string[];
  selectors: string[];
  enclosingUnits: MutationEnclosingUnit[];
  functionNarrowingApplied: boolean;
  functionNarrowingReason: string;
  broadened: boolean;
  broadenedReasons: string[];
  categories: string[];
  selectionReasons: string[];
  freshExecutionRequired: true;
  cacheReuseAllowed: false;
};

type Category =
  | "source"
  | "test"
  | "fixture"
  | "dependency"
  | "runtime"
  | "policy"
  | "shared-contract"
  | "non-executable"
  | "unknown";

const DEPENDENCY_PATTERNS = [
  "package.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  ".npmrc",
  "deno.lock",
  "Cargo.lock",
  "mix.lock",
  "poetry.lock",
  "uv.lock",
];

const RUNTIME_PATTERNS = [
  ".nvmrc",
  ".node-version",
  ".deno-version",
  "**/deno.json",
  "**/deno.jsonc",
  "**/import_map*.json",
  "**/import-map*.json",
  ".superman/runtime.json",
  ".superman/permissions*.json",
  ".superman/capabilities*.json",
  ".superman/launch*.json",
  ".superman/env*.json",
  ".superman/compile*.json",
  ".superman/denort*.json",
  ".superman/build*.json",
  ".superman/release*.json",
  ".superman/hooks/**",
  ".superman/ci/tool-assets.json",
  "superman.lock.json",
  "**/deno*.d.ts",
  "**/lib.deno*.d.ts",
  "**/denort*",
  "**/build-manifest*.json",
  "**/release-assets*.json",
];

const POLICY_PATTERNS = [
  "superman.config.json",
  "superman.ratchet.json",
  "**/stryker.config.*",
  "**/vitest.config.*",
  "**/tsconfig*.json",
  "biome.json",
  "biome.jsonc",
  "**/knip.json",
  "**/knip.jsonc",
  "**/.jscpd.json",
  ".superman/ci/**",
  ".archgate/**",
];

const SHARED_CONTRACT_PATTERNS = ["schema/**"];
const NON_EXEC_DOC_PATTERNS = ["docs/**", ".scratch/**", "LICENSE", "README.md", "GLOSSARY.md", "WORKFLOW.md"];

const FORCE_FULL_BROADEN_REASON: Partial<Record<ForceFullGroup, string>> = {
  policy: "policy-change",
  "deno-runtime": "runtime-change",
  "lock-toolchain": "dependency-change",
  "root-build": "policy-change",
  "provider-global": "policy-change",
  "configured-force-full": "policy-change",
  "unknown-ownership": "unknown-impact",
  unclaimed: "unknown-impact",
  "shallow-clone": "unknown-impact",
  "provider-error": "unknown-impact",
  "safety-ledger": "unknown-impact",
};

const DIRECT_BROADEN: Partial<Record<Category, string>> = {
  dependency: "dependency-change",
  runtime: "runtime-change",
  policy: "policy-change",
  "shared-contract": "shared-contract-change",
  unknown: "unknown-impact",
};

type Population = {
  baseScopeSet: Set<string>;
  candidateScopeSet: Set<string>;
  allExisting: string[];
  newFiles: string[];
  removedFiles: string[];
  productScope: readonly string[];
  operationalScope: readonly string[];
};

type MutationAccum = {
  population: Population;
  selectedExisting: Set<string>;
  categories: Set<Category>;
  broadenedReasons: Set<string>;
  selectionReasons: Set<string>;
};

function classifyMutationPath(
  path: string,
  baseScopeSet: ReadonlySet<string>,
  candidateScopeSet: ReadonlySet<string>,
): Category {
  if (candidateScopeSet.has(path) || baseScopeSet.has(path)) return "source";
  if (matchesAny(DEPENDENCY_PATTERNS, path, { caseInsensitive: true })) return "dependency";
  if (matchesAny(RUNTIME_PATTERNS, path, { caseInsensitive: true })) return "runtime";
  if (matchesAny(POLICY_PATTERNS, path, { caseInsensitive: true })) return "policy";
  if (matchesAny(SHARED_CONTRACT_PATTERNS, path)) return "shared-contract";
  if (path.includes("/fixtures/") || path.startsWith("fixtures/") || /\.fixture\./u.test(path)) return "fixture";
  if (path.startsWith("test/") || /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(path)) return "test";
  if (matchesAny(NON_EXEC_DOC_PATTERNS, path) && !path.startsWith("docs/adr/")) return "non-executable";
  return "unknown";
}

function addReverseDependents(
  origin: string,
  graph: Record<string, string[]> | undefined,
  selected: Set<string>,
  reasons: Set<string>,
): void {
  if (!graph) return;
  const visited = new Set<string>([origin]);
  for (const node of visited) {
    for (const dep of graph[node] ?? []) {
      selected.add(dep);
      reasons.add(`${origin} → ${dep} (reverse-import)`);
      visited.add(dep);
    }
  }
}

function computePopulation(options: MutationConsumerOptions): Population {
  const operationalScope = options.operationalEnforcementScope ?? [];
  const inManagedScope = (file: string): boolean =>
    matchesAny(options.productScope, file) || matchesAny(operationalScope, file);
  const baseScoped = options.baseFiles.map(normalizeRepoPath).filter(inManagedScope);
  const candidateScoped = options.candidateFiles.map(normalizeRepoPath).filter(inManagedScope);
  const baseScopeSet = new Set(baseScoped);
  const candidateScopeSet = new Set(candidateScoped);
  return {
    baseScopeSet,
    candidateScopeSet,
    allExisting: candidateScoped.filter((f) => baseScopeSet.has(f)).sort(compareText),
    newFiles: candidateScoped.filter((f) => !baseScopeSet.has(f)).sort(compareText),
    removedFiles: baseScoped.filter((f) => !candidateScopeSet.has(f)).sort(compareText),
    productScope: options.productScope,
    operationalScope,
  };
}

function applyTestFixture(
  path: string,
  category: "test" | "fixture",
  options: MutationConsumerOptions,
  acc: MutationAccum,
): void {
  const mapped = new Set<string>(options.testToSourceMap?.[path] ?? []);
  for (const critical of options.criticalModules ?? []) {
    if (normalizeRepoPath(critical.case) === path) mapped.add(normalizeRepoPath(critical.module));
  }
  const existingMapped = [...mapped].filter(
    (mod) => acc.population.baseScopeSet.has(mod) && acc.population.candidateScopeSet.has(mod),
  );
  if (existingMapped.length === 0) {
    const reason = category === "test" ? "unknown-test-impact" : "unknown-fixture-impact";
    acc.broadenedReasons.add(reason);
    acc.selectionReasons.add(`${path} → broadens existing scope (${reason})`);
    return;
  }
  for (const mod of existingMapped) {
    acc.selectedExisting.add(mod);
    acc.selectionReasons.add(`${path} → ${mod} (${category}-to-source)`);
  }
}

function applyTouch(path: string, options: MutationConsumerOptions, acc: MutationAccum): void {
  const category = classifyMutationPath(path, acc.population.baseScopeSet, acc.population.candidateScopeSet);
  acc.categories.add(category);
  const direct = DIRECT_BROADEN[category];
  if (direct) {
    acc.broadenedReasons.add(direct);
    acc.selectionReasons.add(`${path} → broadens existing scope (${direct})`);
    return;
  }
  if (category === "source") {
    if (acc.population.baseScopeSet.has(path)) {
      if (acc.population.candidateScopeSet.has(path)) {
        acc.selectedExisting.add(path);
        acc.selectionReasons.add(`${path} → existing source changed`);
      } else {
        acc.selectionReasons.add(`${path} → base source removed or renamed`);
      }
      addReverseDependents(path, options.reverseImportGraph, acc.selectedExisting, acc.selectionReasons);
    } else {
      acc.selectionReasons.add(`${path} → new source measured separately`);
    }
  } else if (category === "test" || category === "fixture") {
    applyTestFixture(path, category, options, acc);
  }
}

function resolveSelectors(
  existingFiles: readonly string[],
  broadened: boolean,
  options: MutationConsumerOptions,
): { selectors: string[]; enclosingUnits: MutationEnclosingUnit[]; applied: boolean; reason: string } {
  const proof = options.functionNarrowingProof;
  const canNarrow = options.lane !== "broad" && !broadened && proof?.proved === true;
  if (!canNarrow) {
    const reason =
      options.lane === "broad" || broadened
        ? "broadened or broad lane selects complete enclosing files"
        : (proof?.reason ?? "function narrowing unproved; selecting enclosing files");
    return { selectors: [...existingFiles], enclosingUnits: [], applied: false, reason };
  }
  const selectors: string[] = [];
  const enclosingUnits: MutationEnclosingUnit[] = [];
  for (const file of existingFiles) {
    const res = resolveEnclosingSelectors(file, options.addedLinesByFile?.[file], options.sourceByFile?.[file]);
    selectors.push(...res.selectors);
    enclosingUnits.push(...res.units);
  }
  const applied = enclosingUnits.length > 0;
  const reason = applied
    ? (proof.reason ?? "proved enclosing function narrowing applied")
    : "no enclosing function proof matched added lines; selected enclosing files";
  return { selectors, enclosingUnits, applied, reason };
}

/** Projects the shared `AffectedReceiptBlock` into G6's fresh mutation scope without recomputing git diffs. */
export function selectMutationFromChangeModel(
  model: Pick<AffectedReceiptBlock, "changedFiles" | "forceFull">,
  options: MutationConsumerOptions,
): MutationChangeSelection {
  const population = computePopulation(options);
  const acc: MutationAccum = {
    population,
    selectedExisting: new Set<string>(),
    categories: new Set<Category>(),
    broadenedReasons: new Set<string>(),
    selectionReasons: new Set<string>(),
  };
  for (const trigger of model.forceFull?.triggers ?? []) {
    const reason = FORCE_FULL_BROADEN_REASON[trigger.group];
    if (!reason) continue;
    acc.broadenedReasons.add(reason);
    acc.selectionReasons.add(`change-model force-full (${trigger.group}: ${trigger.reason})`);
  }
  if (options.broadenedBy) acc.broadenedReasons.add(options.broadenedBy);
  for (const touch of expandChangedPaths(model.changedFiles)) applyTouch(touch.path, options, acc);

  const broadened = acc.broadenedReasons.size > 0;
  const existingFiles =
    options.lane === "broad" || broadened
      ? population.allExisting
      : [...acc.selectedExisting]
          .filter((f) => population.baseScopeSet.has(f) && population.candidateScopeSet.has(f))
          .sort(compareText);
  const { selectors, enclosingUnits, applied, reason } = resolveSelectors(existingFiles, broadened, options);
  const isOperational = (file: string): boolean => matchesAny(population.operationalScope, file);
  const isProduct = (file: string): boolean => matchesAny(population.productScope, file) && !isOperational(file);
  return {
    lane: options.lane,
    existingFiles,
    productExistingFiles: existingFiles.filter(isProduct),
    operationalExistingFiles: existingFiles.filter(isOperational),
    newFiles: population.newFiles,
    productNewFiles: population.newFiles.filter(isProduct),
    operationalNewFiles: population.newFiles.filter(isOperational),
    removedFiles: population.removedFiles,
    selectors,
    enclosingUnits,
    functionNarrowingApplied: applied,
    functionNarrowingReason: reason,
    broadened,
    broadenedReasons: [...acc.broadenedReasons].sort(compareText),
    categories: [...acc.categories].sort(compareText),
    selectionReasons: [...acc.selectionReasons].sort(compareText),
    freshExecutionRequired: true,
    cacheReuseAllowed: false,
  };
}
