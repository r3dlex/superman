/**
 * Per-gate governing scopes derived from the shared change model (spec §5.7
 * "Gate selection and cache eligibility", ADR 0010). Every gate reads its own
 * scope from this one plan, and the stage records it with the gate's result,
 * so a shared affected-test list never silently becomes another gate's corpus.
 */
import { matchesAny } from "../glob.ts";
import { compareText } from "./forceFull.ts";
import { expandChangedPaths } from "./providers.ts";
import type { AffectedReceiptBlock } from "./types.ts";

type GateScope = {
  mode: "affected" | "full";
  cache: "eligible" | "never";
  reason: string;
  targets?: string[];
  argvs?: string[][];
  files?: string[];
};

export type GateScopePlan = {
  G1: GateScope;
  G2: { tests: GateScope; critical: GateScope; typecheck: GateScope; denoCheck: GateScope; coverage: GateScope };
  G3: GateScope;
  G4: GateScope;
  G5: GateScope;
  G6: GateScope;
  G7: GateScope;
  G8: GateScope;
  G9: GateScope;
  G10: GateScope;
  G11: GateScope;
  G12: GateScope;
};

export type GateScopeInputs = {
  fullTestArgv: readonly string[];
  fullTypecheckArgv: readonly string[];
  /** One argv per `model.criticalAcceptance.cases` entry, in the same order. */
  criticalArgvs: readonly string[][];
  duplicationCorpus: string;
};

type Target = AffectedReceiptBlock["targets"][number];

const FRESH_POLICY = "fresh policy, integrity, trace and replay checks are not narrowed by test selection";

/** Argvs in first-seen order, each once. */
export function uniqueArgvs(argvs: readonly (readonly string[])[]): string[][] {
  const unique = new Map<string, string[]>();
  for (const argv of argvs) unique.set(JSON.stringify(argv), [...argv]);
  return [...unique.values()];
}

function cacheFor(model: AffectedReceiptBlock, gate: string): GateScope["cache"] {
  const { cacheReuseAllowed, freshOnlyGates } = model.execution;
  return cacheReuseAllowed && !freshOnlyGates.includes(gate) ? "eligible" : "never";
}

function forcedReason(model: AffectedReceiptBlock): string | undefined {
  return model.forceFull ? `change model forced full selection: ${model.forceFull.reason}` : undefined;
}

function uncoveredChangedInput(model: AffectedReceiptBlock, tested: readonly Target[]): boolean {
  const covered = new Set(tested.flatMap((target) => target.files));
  return expandChangedPaths(model.changedFiles).some(
    ({ path }) => !covered.has(path) && model.targets.some((target) => target.files.includes(path)),
  );
}

function fullTestsReason(
  model: AffectedReceiptBlock,
  tested: readonly Target[],
  inputs: GateScopeInputs,
): string | undefined {
  const forced = forcedReason(model);
  if (forced) return forced;
  if (model.targets.some((target) => !target.commands.test?.length && !target.commands.typecheck?.length)) {
    return "a selected target declares no test or typecheck command";
  }
  if (model.targets.length > 0 && tested.length === 0) return "no selected target declares a test command";
  if (uncoveredChangedInput(model, tested)) return "a changed input of a selected target has no selected test target";
  if (tested.length === 0 && inputs.criticalArgvs.length === 0) {
    return "no ordinary test target or critical case is selected; the configured suite runs";
  }
  return undefined;
}

function testScope(model: AffectedReceiptBlock, inputs: GateScopeInputs): GateScope {
  const cache = cacheFor(model, "G2");
  const tested = model.targets.filter((target) => target.commands.test?.length);
  const reason = fullTestsReason(model, tested, inputs);
  if (reason) return { mode: "full", cache, reason, argvs: [[...inputs.fullTestArgv]] };
  return {
    mode: "affected",
    cache,
    reason: "conservatively selected test targets",
    targets: tested.map((target) => target.id),
    argvs: uniqueArgvs(tested.map((target) => target.commands.test ?? [])),
  };
}

function typecheckScope(model: AffectedReceiptBlock, inputs: GateScopeInputs): GateScope {
  const cache = cacheFor(model, "G2");
  const full = (reason: string, argv: readonly string[]): GateScope => ({
    mode: "full",
    cache,
    reason,
    argvs: [[...argv]],
  });
  const forced = forcedReason(model);
  if (forced) return full(forced, inputs.fullTypecheckArgv);
  if (model.typecheckFallback) return full(model.typecheckFallback.reason, model.typecheckFallback.command);
  const projects = model.targets.filter((target) => target.commands.typecheck?.length);
  if (projects.length === 0) {
    return full(
      "no selected target declares a typecheck command; the configured typecheck runs",
      inputs.fullTypecheckArgv,
    );
  }
  return {
    mode: "affected",
    cache,
    reason: "verified compiler projects and their reverse dependents",
    targets: projects.map((target) => target.id),
    argvs: uniqueArgvs(projects.map((target) => target.commands.typecheck ?? [])),
  };
}

/**
 * The governed knowledge roots of spec §5.8: a wiki link may reach any wiki file (pages, images,
 * assets), a candidate or a retained raw source, and vault.json pins the budgets G12 checks.
 */
const KNOWLEDGE_INPUT_PATTERNS = ["wiki/**", ".superman/vault/**"];

/** Changed or deleted knowledge inputs: never blanket-ignored, whatever `affected.ignore` says. */
function knowledgeInputs(model: AffectedReceiptBlock): string[] {
  return expandChangedPaths(model.changedFiles)
    .map(({ path }) => path)
    .filter((path) => matchesAny(KNOWLEDGE_INPUT_PATTERNS, path))
    .sort(compareText);
}

/** Derives every gate's governing scope from the change model before any gate runs. */
export function planGateScopes(model: AffectedReceiptBlock, inputs: GateScopeInputs): GateScopePlan {
  const full = (gate: string, reason: string): GateScope => ({ mode: "full", cache: cacheFor(model, gate), reason });
  return {
    G1: full(
      "G1",
      "archgate check <files> drops rules whose inputs reach beyond their files globs (GEN-001 reads docs/adr/**); the full check runs",
    ),
    G2: {
      tests: testScope(model, inputs),
      critical: {
        ...full("critical-acceptance", "owner-governed critical cases run fresh outside affected selection"),
        targets: model.criticalAcceptance.cases.map((entry) => entry.id),
        argvs: inputs.criticalArgvs.map((argv) => [...argv]),
      },
      typecheck: typecheckScope(model, inputs),
      denoCheck: full("G2", "the supplemental Deno entry-graph check covers every product source"),
      coverage: {
        mode: "full",
        cache: "never",
        reason: "complete combined coverage inventory, never narrowed to selected tests; bootstrap reuse is off",
      },
    },
    G3: full("G3", "knip checks the whole repository"),
    G4: full("G4", FRESH_POLICY),
    G5: {
      ...full("G5", "the whole approved corpus and its total-percentage ratchet, irrespective of affected test scope"),
      files: [inputs.duplicationCorpus],
    },
    G6: full(
      "G6",
      "G6 runs its reviewed profile's lane fresh; the change model can only broaden that lane's scope and adds no broad audit",
    ),
    G7: full("G7", FRESH_POLICY),
    G8: full("G8", FRESH_POLICY),
    G9: full("G9", FRESH_POLICY),
    G10: full(
      "G10",
      "Biome's rule and import-cycle graph is not proven complete for a narrower set; the whole repository is checked",
    ),
    G11: full("G11", "fresh repository security and forge evidence"),
    G12: {
      ...full("G12", "wiki impact closure is ticket 28's; unknown impact runs the full check and never reuses a pass"),
      files: knowledgeInputs(model),
    },
  };
}
