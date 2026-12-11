/**
 * Per-gate governing scopes derived from the shared change model (spec §5.7
 * "Gate selection and cache eligibility", ADR 0010). Every gate reads its own
 * scope from this one plan, and the stage records it with the gate's result,
 * so a shared affected-test list never silently becomes another gate's corpus.
 */
import { expandChangedPaths } from "./providers.ts";
import type { AffectedReceiptBlock } from "./types.ts";

type GateScope = {
  mode: "affected" | "full";
  cache: "eligible" | "never";
  reason: string;
  targets?: string[];
  argvs?: string[][];
};

export type GateScopePlan = {
  G2: { tests: GateScope };
};

export type GateScopeInputs = {
  fullTestArgv: readonly string[];
};

type Target = AffectedReceiptBlock["targets"][number];

function uncoveredChangedInput(model: AffectedReceiptBlock, tested: readonly Target[]): boolean {
  const covered = new Set(tested.flatMap((target) => target.files));
  return expandChangedPaths(model.changedFiles).some(
    ({ path }) => !covered.has(path) && model.targets.some((target) => target.files.includes(path)),
  );
}

function fullTestsReason(model: AffectedReceiptBlock, tested: readonly Target[]): string | undefined {
  if (model.forceFull) return `change model forced full selection: ${model.forceFull.reason}`;
  if (model.targets.some((target) => !target.commands.test?.length && !target.commands.typecheck?.length)) {
    return "a selected target declares no test or typecheck command";
  }
  if (model.targets.length > 0 && tested.length === 0) return "no selected target declares a test command";
  if (uncoveredChangedInput(model, tested)) return "a changed input of a selected target has no selected test target";
  return undefined;
}

function testScope(model: AffectedReceiptBlock, inputs: GateScopeInputs): GateScope {
  const tested = model.targets.filter((target) => target.commands.test?.length);
  const reason = fullTestsReason(model, tested);
  if (reason) return { mode: "full", cache: "eligible", reason, argvs: [[...inputs.fullTestArgv]] };
  const argvs = new Map(tested.map((target) => [JSON.stringify(target.commands.test), target.commands.test ?? []]));
  return {
    mode: "affected",
    cache: "eligible",
    reason: "conservatively selected test targets",
    targets: tested.map((target) => target.id),
    argvs: [...argvs.values()],
  };
}

/** Derives every gate's governing scope from the change model before any gate runs. */
export function planGateScopes(model: AffectedReceiptBlock, inputs: GateScopeInputs): GateScopePlan {
  return { G2: { tests: testScope(model, inputs) } };
}
