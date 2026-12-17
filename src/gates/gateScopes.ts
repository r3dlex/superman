/**
 * Per-gate governing scopes derived from the shared change model (spec §5.7
 * "Gate selection and cache eligibility", ADR 0010). The stage plans every
 * scope before any gate runs and hands each gate its own scope, so a shared
 * affected-test list never silently becomes another gate's corpus. G6 has no
 * plan entry: it records the scope of the mutation lane that actually ran.
 */
import { compareText } from "../affected/forceFull.ts";
import { expandChangedPaths } from "../affected/providers.ts";
import type { AffectedReceiptBlock, ForceFullTrigger } from "../affected/types.ts";
import { type TypecheckCommands, typecheckArgvs } from "../config.ts";
import { matchesAny } from "../glob.ts";
import { asObject } from "../json.ts";
import type { ReceiptResult, ReceiptResultInput } from "../receipt.ts";
import { targetsGovernedRoot } from "../vault.ts";

export type GateScope = {
  mode: "affected" | "full";
  cache: "eligible" | "never";
  reason: string;
  targets?: string[];
  argvs?: string[][];
  files?: string[];
};

/** A scope its gate never narrows: the handler runs its whole configured check. */
type FullScope = GateScope & { mode: "full" };

/** G2's parts: only its ordinary tests and its typecheck may narrow. */
export type G2Scopes = {
  tests: GateScope;
  critical: FullScope;
  typecheck: GateScope;
  denoCheck: FullScope;
  coverage: FullScope;
  /** G2 as a whole is never reused: its critical cases execute fresh. Per-target reuse is ticket 21's. */
  cache: "never";
};

/** A reused pass as spec §5.5 records it on the result: its cache key, tier and producing commit. */
type CachedPass = NonNullable<ReceiptResult["cached"]>;

/**
 * The seam through which a gate run looks up a cached pass for a planned scope. Only a scope labelled
 * `cache: "eligible"` is looked up. Production runs pass none; ticket 21 supplies the real storage.
 */
export type CachedPassLookup = { lookup(gate: keyof GateScopePlan, scope: GateScope): CachedPass | undefined };

export type GateScopePlan = {
  G1: FullScope;
  G2: G2Scopes;
  G3: FullScope;
  G4: FullScope;
  G5: FullScope;
  G7: FullScope;
  G8: FullScope;
  G9: FullScope;
  G10: FullScope;
  G11: FullScope;
  G12: GateScope;
  G13: FullScope;
};

/** One owner-governed critical case and the argv that runs it fresh. */
type CriticalCaseRun = { id: string; argv: readonly string[] };

type GateScopeInputs = {
  fullTestArgv: readonly string[];
  /** The configured full typecheck: every command runs when G2's typecheck is not narrowed. */
  fullTypecheckArgvs: TypecheckCommands;
  criticalCases: readonly CriticalCaseRun[];
  duplicationCorpus: string;
};

type Target = AffectedReceiptBlock["targets"][number];

const FRESH_POLICY = "fresh policy, integrity, trace and replay checks are not narrowed by test selection";

/**
 * The governed knowledge roots of spec §5.8: a wiki link may reach any wiki file (pages, images,
 * assets), a candidate or a retained raw source, and vault.json pins the budgets G12 checks.
 */
const KNOWLEDGE_INPUT_PATTERNS = ["wiki/**", ".superman/vault/**"];

/** Argvs in first-seen order, each once. */
function uniqueArgvs(argvs: readonly (readonly string[])[]): string[][] {
  const unique = new Map<string, string[]>();
  for (const argv of argvs) unique.set(JSON.stringify(argv), [...argv]);
  return [...unique.values()];
}

/** G2's commands from its planned scopes: the typecheck's (none when unplanned), then tests and critical cases. */
export function g2Commands(scopes: G2Scopes): {
  typecheckCommands: TypecheckCommands | undefined;
  testArgvs: string[][];
} {
  const [first, ...rest] = scopes.typecheck.argvs ?? [];
  return {
    typecheckCommands: first && [first, ...rest],
    testArgvs: uniqueArgvs([...(scopes.tests.argvs ?? []), ...(scopes.critical.argvs ?? [])]),
  };
}

function cacheFor(model: AffectedReceiptBlock, gate: keyof GateScopePlan | "critical-acceptance"): GateScope["cache"] {
  const { cacheReuseAllowed, freshOnlyGates } = model.execution;
  return cacheReuseAllowed && !freshOnlyGates.includes(gate) ? "eligible" : "never";
}

/** The gates that check fresh policy, integrity, trace or replay evidence. */
type FreshPolicyGate = "G4" | "G7" | "G8" | "G9";

/** A gate that checks fresh policy, integrity, trace or replay evidence: test selection never narrows it. */
export function freshPolicyScope(model: AffectedReceiptBlock, gate: FreshPolicyGate): FullScope {
  return { mode: "full", cache: cacheFor(model, gate), reason: FRESH_POLICY };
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
  if (tested.length === 0 && inputs.criticalCases.length === 0) {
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
  const fullTypecheck = (reason: string, argvs: readonly (readonly string[])[]): GateScope => ({
    mode: "full",
    cache,
    reason,
    argvs: argvs.map((argv) => [...argv]),
  });
  const forced = forcedReason(model);
  if (forced) return fullTypecheck(forced, inputs.fullTypecheckArgvs);
  if (model.typecheckFallback) {
    return fullTypecheck(model.typecheckFallback.reason, typecheckArgvs(model.typecheckFallback.command));
  }
  const projects = model.targets.filter((target) => target.commands.typecheck?.length);
  if (projects.length === 0) {
    return fullTypecheck(
      "no selected target declares a typecheck command; the configured typecheck runs",
      inputs.fullTypecheckArgvs,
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

/** Changed or deleted knowledge inputs: never blanket-ignored, whatever `affected.ignore` says. */
function knowledgeInputs(model: AffectedReceiptBlock): string[] {
  return expandChangedPaths(model.changedFiles)
    .map(({ path }) => path)
    .filter((path) => matchesAny(KNOWLEDGE_INPUT_PATTERNS, path))
    .sort(compareText);
}

export function wikiForceFullTrigger(model: AffectedReceiptBlock | undefined): ForceFullTrigger | undefined {
  return model?.forceFull?.triggers.find(
    (trigger) => !(trigger.group === "unclaimed" && trigger.file !== undefined && targetsGovernedRoot(trigger.file)),
  );
}

function g12Scope(model: AffectedReceiptBlock): GateScope {
  const trigger = wikiForceFullTrigger(model);
  const files = knowledgeInputs(model);
  if (trigger) {
    return {
      mode: "full",
      cache: "never",
      reason: `change model forced full selection: ${trigger.reason}`,
      files,
    };
  }
  return {
    mode: "affected",
    cache: "never",
    reason: "wiki impact closure validates changed knowledge files, inbound dependents, index, log, and budgets fresh",
    files,
  };
}

/** Derives every planned gate's governing scope from the change model before any gate runs. */
export function planGateScopes(model: AffectedReceiptBlock, inputs: GateScopeInputs): GateScopePlan {
  const wholeCheck = (gate: keyof GateScopePlan | "critical-acceptance", reason: string): FullScope => ({
    mode: "full",
    cache: cacheFor(model, gate),
    reason,
  });
  return {
    G1: wholeCheck(
      "G1",
      "archgate check <files> drops rules whose inputs reach beyond their files globs (GEN-001 reads docs/adr/**); the full check runs",
    ),
    G2: {
      cache: "never",
      tests: testScope(model, inputs),
      critical: {
        ...wholeCheck("critical-acceptance", "owner-governed critical cases run fresh outside affected selection"),
        targets: inputs.criticalCases.map((entry) => entry.id),
        argvs: inputs.criticalCases.map((entry) => [...entry.argv]),
      },
      typecheck: typecheckScope(model, inputs),
      denoCheck: wholeCheck("G2", "the supplemental deno check of the entry graph covers every product source"),
      coverage: {
        mode: "full",
        cache: "never",
        reason: "complete combined coverage inventory, never narrowed to selected tests; bootstrap reuse is off",
      },
    },
    G3: wholeCheck("G3", "knip checks the whole repository"),
    G4: freshPolicyScope(model, "G4"),
    G5: {
      ...wholeCheck(
        "G5",
        "the whole approved corpus and its total-percentage ratchet, irrespective of affected test scope",
      ),
      files: [inputs.duplicationCorpus],
    },
    G7: freshPolicyScope(model, "G7"),
    G8: freshPolicyScope(model, "G8"),
    G9: freshPolicyScope(model, "G9"),
    G10: wholeCheck(
      "G10",
      "Biome's rule and import-cycle graph is not proven complete for a narrower set; the whole repository is checked",
    ),
    G11: wholeCheck("G11", "fresh repository security and forge evidence"),
    G12: g12Scope(model),
    G13: { mode: "full", cache: "never", reason: "prose-comment gate runs fresh over every tracked in-scope file" },
  };
}

/** Records the scope that governed a gate run (G2's per part) in its result's evidence, beside what the gate recorded itself. */
export function withScope(result: ReceiptResultInput, scope: GateScope | G2Scopes): ReceiptResultInput {
  return { ...result, evidence: { ...asObject(result.evidence), scope } };
}
