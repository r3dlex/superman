import { asObject, nonEmptyText } from "../core/json.ts";
import { type ForgeContext, gh, ToolFailure } from "../forge.ts";
import { type CoverageInventoryPolicy, parseCoverageInventoryPolicy } from "../gates/coverage.ts";
import { isSafeRelativePath } from "../gates/mutationEngine.ts";
import { matchesAny } from "../glob.ts";
import { type PolicyLoadResult, readProtectedPolicyJson } from "./policyLoader.ts";
import { isCommitSha, type PairedJobReceipt } from "./types.ts";

const COVERAGE_POLICY_PATH = ".superman/ci/coverage.json";
const MAX_TREE_BYTES = 16_777_216;

type RetirementCondition = 1 | 2 | 3 | 4 | 5;

type CoverageRetirementFailure = { condition: RetirementCondition; detail: string };

type InventoryRetirementDecision =
  { inventory: string; retired: true } | { inventory: string; retired: false; failures: CoverageRetirementFailure[] };

type RefusedInventoryRetirement = Extract<InventoryRetirementDecision, { retired: false }>;

export type CoverageRetirementDecision = { inventories: readonly InventoryRetirementDecision[] };

export type CoverageRetirementInput = {
  context: ForgeContext;
  baseCoverage: PolicyLoadResult;
  baseSha: string;
  headSha: string;
  prKind?: "spec" | "ticket" | "chore";
  paired: readonly PairedJobReceipt[];
};

function parsedPolicy(result: PolicyLoadResult): CoverageInventoryPolicy | undefined {
  const parsed = parseCoverageInventoryPolicy((result as { data?: unknown }).data);
  return parsed.ok ? parsed.policy : undefined;
}

function missingDeclaredInventories(paired: readonly PairedJobReceipt[], declared: readonly string[]): string[] {
  const declaredSet = new Set(declared);
  const missing = new Set<string>();
  for (const item of paired) {
    const coverage = asObject(item.receipt.coverage);
    if (!coverage || !Array.isArray(coverage.inventories) || coverage.inventories.length === 0) continue;
    const reported = new Set<string>();
    let malformed = false;
    for (const rawInventory of coverage.inventories) {
      const name = nonEmptyText(asObject(rawInventory)?.name);
      if (name) reported.add(name);
      else malformed = true;
    }
    if (malformed) continue;
    for (const name of declaredSet) {
      if (!reported.has(name)) missing.add(name);
    }
  }
  return [...missing].sort();
}

async function readMergeBase(context: ForgeContext, baseSha: string, headSha: string): Promise<string> {
  const compare = asObject(
    await gh<unknown>(context, ["api", `repos/${context.repo}/compare/${baseSha}...${headSha}`], "the PR merge-base"),
  );
  const sha = asObject(compare?.merge_base_commit)?.sha;
  if (!isCommitSha(sha)) throw new ToolFailure("cannot parse the PR merge-base");
  return sha;
}

type HeadTree = { truncated: boolean; paths: string[] };

const CONTROL_CHARACTER = /\p{Cc}/u;
const GIT_TREE_MODE = /^[0-7]{6}$/u;
const GIT_TREE_TYPES: ReadonlySet<unknown> = new Set(["blob", "tree", "commit"]);

function parseHeadTreeEntry(rawEntry: unknown, headSha: string, seen: Set<string>): string {
  const failure = new ToolFailure(`cannot parse head ${headSha}'s Git tree`);
  const entry = asObject(rawEntry);
  if (!entry) throw failure;
  const { path, mode, type, sha, size } = entry;
  if (!isSafeRelativePath(path) || CONTROL_CHARACTER.test(path) || seen.has(path)) throw failure;
  seen.add(path);
  if (typeof mode !== "string" || !GIT_TREE_MODE.test(mode)) throw failure;
  if (!GIT_TREE_TYPES.has(type)) throw failure;
  if (!isCommitSha(sha)) throw failure;
  if (size !== undefined && (!Number.isSafeInteger(size) || (size as number) < 0)) throw failure;
  if (type === "blob" && size === undefined) throw failure;
  return path;
}

async function readHeadTree(context: ForgeContext, headSha: string): Promise<HeadTree> {
  const raw = asObject(
    await gh<unknown>(
      context,
      ["api", `repos/${context.repo}/git/trees/${headSha}?recursive=1`],
      `head ${headSha}'s Git tree`,
      { maxBytes: MAX_TREE_BYTES },
    ),
  );
  if (!raw || !Array.isArray(raw.tree)) throw new ToolFailure(`cannot parse head ${headSha}'s Git tree`);
  if (raw.truncated !== undefined && typeof raw.truncated !== "boolean") {
    throw new ToolFailure(`cannot parse head ${headSha}'s Git tree`);
  }
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const item of raw.tree) {
    paths.push(parseHeadTreeEntry(item, headSha, seen));
  }
  return { truncated: raw.truncated === true, paths };
}

function headPolicyFailures(
  headCoverage: PolicyLoadResult,
  headSha: string,
  inventory: string,
): { policy?: CoverageInventoryPolicy; failure?: CoverageRetirementFailure } {
  if (headCoverage.status === "absent") {
    return {
      failure: {
        condition: 3,
        detail: `${COVERAGE_POLICY_PATH} is absent at ${headSha}`,
      },
    };
  }
  if (headCoverage.status === "invalid") {
    return {
      failure: {
        condition: 3,
        detail: `${COVERAGE_POLICY_PATH} at ${headSha} is invalid: ${headCoverage.reason}`,
      },
    };
  }
  const parsed = parseCoverageInventoryPolicy(headCoverage.data);
  if (!parsed.ok) {
    return {
      failure: {
        condition: 3,
        detail: `${COVERAGE_POLICY_PATH} at ${headSha} is invalid: ${parsed.errors.join("; ")}`,
      },
    };
  }
  if (Object.hasOwn(parsed.policy.inventories, inventory)) {
    return {
      policy: parsed.policy,
      failure: {
        condition: 3,
        detail: `${COVERAGE_POLICY_PATH} at ${headSha} still declares inventory ${inventory}`,
      },
    };
  }
  return { policy: parsed.policy };
}

export async function decideCoverageRetirement(input: CoverageRetirementInput): Promise<CoverageRetirementDecision> {
  const basePolicy = parsedPolicy(input.baseCoverage);
  if (!basePolicy) return { inventories: [] };
  const missing = missingDeclaredInventories(input.paired, Object.keys(basePolicy.inventories));
  if (missing.length === 0) return { inventories: [] };

  const mergeBase = await readMergeBase(input.context, input.baseSha, input.headSha);
  const headCoverage = await readProtectedPolicyJson(input.context, input.headSha, COVERAGE_POLICY_PATH);
  const headTree = await readHeadTree(input.context, input.headSha);
  const baseExclude = new Set(basePolicy.exclude);
  const sharedFailures: CoverageRetirementFailure[] = [];
  if (input.prKind !== "spec") {
    sharedFailures.push({
      condition: 1,
      detail: `PR kind is ${input.prKind ?? "unknown"}, not spec`,
    });
  }
  if (mergeBase !== input.baseSha) {
    sharedFailures.push({
      condition: 2,
      detail: `merge base ${mergeBase} is not the base ${input.baseSha}`,
    });
  }

  const inventories = missing.map((inventory): InventoryRetirementDecision => {
    const failures: CoverageRetirementFailure[] = [...sharedFailures];
    const head = headPolicyFailures(headCoverage, input.headSha, inventory);
    if (head.failure) failures.push(head.failure);
    if (headTree.truncated) {
      failures.push({
        condition: 4,
        detail: `head Git tree at ${input.headSha} is truncated`,
      });
    } else {
      const patterns = basePolicy.inventories[inventory] ?? [];
      const match = headTree.paths.find((path) => matchesAny(patterns, path));
      if (match !== undefined) {
        failures.push({
          condition: 4,
          detail: `head tree entry ${match} matches the base patterns for ${inventory}`,
        });
      }
    }
    if (head.policy) {
      const added = [...new Set(head.policy.exclude.filter((pattern) => !baseExclude.has(pattern)))];
      if (added.length > 0) {
        failures.push({
          condition: 5,
          detail: `head exclude adds ${added.join(", ")}`,
        });
      }
    }
    return failures.length === 0 ? { inventory, retired: true } : { inventory, retired: false, failures };
  });
  return { inventories };
}

export function retirementRefusalReason(decision: RefusedInventoryRetirement): string {
  const failed = decision.failures.map((failure) => `condition ${failure.condition}: ${failure.detail}`).join("; ");
  return `execution identity: coverage inventory ${decision.inventory} cannot be retired: ${failed}`;
}
