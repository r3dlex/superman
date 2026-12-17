// §5.4 / Gate 1 M07 mutation-audit consequences for `merge-ready`.
// Consumes protected base-branch `.superman/ci/broad-audit-state.json` via
// Ticket 06's `evaluateBroadAuditClock` and `verifyBroadMutationDelegation`.
// Kept strictly separate from Ticket 23's optimization-safety ledger.
import { type BroadAuditAttempt, type BroadAuditFinding, evaluateBroadAuditClock } from "../gates/broadAudit.ts";
import { type BroadMutationDelegationInput, verifyBroadMutationDelegation } from "../gates/ciAccounting.ts";
import { matchesAnchored } from "../gates/effectiveConfig.ts";
import { matchesAny } from "../glob.ts";
import { asObject, nonEmptyText } from "../json.ts";
import type { ProtectedPolicyBundle } from "./policyLoader.ts";
import { isCommitSha, isSha256Hex, isValidIso, stringArray } from "./types.ts";

export type MutationAuditInput = {
  bundle: ProtectedPolicyBundle;
  approvers: readonly string[];
  nowMs: number;
  changedFiles: readonly string[];
};

export type MutationAuditOutcome =
  | { status: "n/a"; reason: string; reasons: [] }
  | { status: "pass"; reasons: [] }
  | { status: "fail"; reasons: string[] };

const ATTEMPT_STATUSES = new Set(["accepted", "failed", "partial", "incomplete", "unrelated"]);
const FINDING_KINDS = new Set(["noncritical-regression", "incomplete-audit", "missed-audit", "critical"]);
const FINDING_SEVERITIES = new Set(["noncritical", "critical"]);
const FINDING_STATUSES = new Set(["open", "triaged", "resolved"]);
const DOCS_ONLY_PATTERNS = [
  "wiki/**.md",
  ".superman/vault/candidates/**.md",
  "docs/**.md",
  ".scratch/**.md",
  "README.md",
  "WORKFLOW.md",
  "GLOSSARY.md",
  "CONTEXT.md",
  "AGENTS.md",
] as const;

type ContractMapEntry = { contract: string; paths: string[] };

function isDocsOnlyFile(path: string): boolean {
  return matchesAnchored(DOCS_ONLY_PATTERNS, path);
}

function resolveTargetDocsOnly(changedFiles: readonly string[]): boolean {
  return changedFiles.length > 0 && changedFiles.every(isDocsOnlyFile);
}

function parseContractMap(raw: unknown, errors: string[]): ContractMapEntry[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    errors.push("mutation audit: contractMap must be an array");
    return undefined;
  }
  const map: ContractMapEntry[] = [];
  for (const item of raw) {
    const obj = asObject(item);
    if (!obj) {
      errors.push("mutation audit: contractMap contains an invalid entry");
      continue;
    }
    const contract = nonEmptyText(obj.contract);
    const paths = stringArray(obj.paths);
    if (!contract || !paths || paths.length === 0) {
      errors.push("mutation audit: contractMap contains an invalid entry");
      continue;
    }
    map.push({ contract, paths });
  }
  return map;
}

function resolveAffectedContracts(
  changedFiles: readonly string[],
  contractMap: readonly ContractMapEntry[] | undefined,
): string[] | undefined {
  if (!contractMap?.length) return undefined;
  const sourceFiles = changedFiles.filter((file) => !isDocsOnlyFile(file));
  if (sourceFiles.length === 0) return undefined;
  const affected = new Set<string>();
  for (const file of sourceFiles) {
    const matched = contractMap.filter((entry) => matchesAny(entry.paths, file));
    if (matched.length === 0) return undefined;
    for (const entry of matched) affected.add(entry.contract);
  }
  return [...affected];
}

function approvedLinuxX64Profiles(bundle: ProtectedPolicyBundle): string[] {
  if (bundle.executionProfiles.status !== "ok" || !Array.isArray(bundle.executionProfiles.data.profiles)) return [];
  const fromPolicy: string[] = [];
  for (const raw of bundle.executionProfiles.data.profiles) {
    const obj = asObject(raw);
    if (!obj) continue;
    const id = nonEmptyText(obj.id);
    if (obj.platform === "linux-x64" && id) fromPolicy.push(id);
  }
  return fromPolicy;
}

function parseDelegationInput(
  raw: unknown,
  expectedSha: string,
  approvedProfiles: readonly string[],
): BroadMutationDelegationInput | undefined {
  const obj = asObject(raw);
  if (!obj) return undefined;
  const canonicalRaw = asObject(obj.canonicalRun);
  const rawLegs = Array.isArray(obj.delegatedLegs) ? obj.delegatedLegs : [];
  const delegatedLegs = rawLegs
    .map(asObject)
    .filter((leg): leg is Record<string, unknown> => leg !== undefined && Array.isArray(leg.boundaryControls))
    .map((leg) => leg as unknown as BroadMutationDelegationInput["delegatedLegs"][number]);
  return {
    expectedEvaluatedSha: expectedSha,
    approvedCanonicalProfiles: approvedProfiles,
    canonicalRun: canonicalRaw as BroadMutationDelegationInput["canonicalRun"],
    delegatedLegs,
    platformClassificationChanged: obj.platformClassificationChanged === true,
    delegationProofRefreshed: obj.delegationProofRefreshed === true,
  };
}

function parseAttempts(raw: unknown, approvedProfiles: readonly string[], errors: string[]): BroadAuditAttempt[] {
  if (!Array.isArray(raw)) {
    errors.push("mutation audit: broad-audit-state.json attempts must be an array");
    return [];
  }
  const attempts: BroadAuditAttempt[] = [];
  for (const item of raw) {
    const obj = asObject(item);
    if (!obj) {
      errors.push("mutation audit: broad-audit-state.json contains an invalid attempt entry");
      continue;
    }
    const id = nonEmptyText(obj.id);
    const profile = nonEmptyText(obj.profile);
    if (
      !id ||
      !isCommitSha(obj.sha) ||
      !isValidIso(obj.completedAt) ||
      !ATTEMPT_STATUSES.has(obj.status as string) ||
      !profile ||
      !isSha256Hex(obj.qualityInputsHash)
    ) {
      errors.push("mutation audit: broad-audit-state.json contains an invalid attempt entry");
      continue;
    }
    const sha = obj.sha;
    const qualityInputsHash = obj.qualityInputsHash;
    let effectiveStatus = obj.status as BroadAuditAttempt["status"];
    if (effectiveStatus === "accepted") {
      const delegationInput = parseDelegationInput(obj.delegation, sha, approvedProfiles);
      if (!delegationInput) {
        errors.push(`mutation audit: accepted attempt ${id} is missing canonical delegation proof`);
        effectiveStatus = "failed";
      } else {
        const verified = verifyBroadMutationDelegation(delegationInput);
        if (!verified.ok) {
          for (const err of verified.reasons) errors.push(`mutation audit: attempt ${id}: ${err}`);
          effectiveStatus = "failed";
        }
      }
    }
    attempts.push({
      id,
      sha,
      completedAt: obj.completedAt,
      status: effectiveStatus,
      profile,
      qualityInputsHash,
    });
  }
  return attempts;
}

function parseFindings(raw: unknown, errors: string[]): BroadAuditFinding[] {
  if (!Array.isArray(raw)) {
    errors.push("mutation audit: broad-audit-state.json findings must be an array");
    return [];
  }
  const findings: BroadAuditFinding[] = [];
  for (const item of raw) {
    const obj = asObject(item);
    if (!obj) {
      errors.push("mutation audit: broad-audit-state.json contains an invalid finding entry");
      continue;
    }
    const id = nonEmptyText(obj.id);
    if (
      !id ||
      !FINDING_KINDS.has(obj.kind as string) ||
      !FINDING_SEVERITIES.has(obj.severity as string) ||
      !FINDING_STATUSES.has(obj.status as string) ||
      !isValidIso(obj.openedAt)
    ) {
      errors.push("mutation audit: broad-audit-state.json contains an invalid finding entry");
      continue;
    }
    let contracts: string[] | undefined;
    if (obj.contracts !== undefined) {
      contracts = stringArray(obj.contracts);
      if (!contracts) {
        errors.push(`mutation audit: finding ${id} has invalid contracts list`);
        continue;
      }
    }
    findings.push({
      id,
      kind: obj.kind as BroadAuditFinding["kind"],
      severity: obj.severity as BroadAuditFinding["severity"],
      status: obj.status as BroadAuditFinding["status"],
      owner: nonEmptyText(obj.owner),
      openedAt: obj.openedAt,
      confirmed: obj.confirmed === true,
      contracts,
    });
  }
  return findings;
}

/** Evaluates §5.4 broad mutation-audit merge consequences against protected base-branch state. */
export function evaluateMutationAudit(input: MutationAuditInput): MutationAuditOutcome {
  const bootstrapBroad =
    input.bundle.bootstrap.status === "ok" ? asObject(input.bundle.bootstrap.data.broadAudit) : undefined;
  const activatedInBootstrap =
    bootstrapBroad?.activated === true || nonEmptyText(bootstrapBroad?.activatedAt) !== undefined;

  if (input.bundle.broadAuditState.status === "absent") {
    if (!activatedInBootstrap) {
      return {
        status: "n/a",
        reason: "broad mutation audit not yet activated (pending spec/superman-v0-broad-audit)",
        reasons: [],
      };
    }
    return {
      status: "fail",
      reasons: [
        "mutation audit: broad audit is activated in bootstrap.json, but .superman/ci/broad-audit-state.json is missing",
      ],
    };
  }
  if (input.bundle.broadAuditState.status === "invalid") {
    return { status: "fail", reasons: [`mutation audit: ${input.bundle.broadAuditState.reason}`] };
  }

  const data = input.bundle.broadAuditState.data;
  if (
    data.schema === "superman.safety-ledger/1" ||
    data.kind === "optimization-safety-ledger" ||
    data.ledgerKind === "optimization-safety" ||
    data.contract === "ticket-23"
  ) {
    return {
      status: "fail",
      reasons: [
        "mutation audit: ticket 23 optimization-safety ledger is a separate contract and cannot substitute for §5.4 broad-audit state",
      ],
    };
  }
  const reasons: string[] = [];
  if (data.version !== 1 || (data.kind !== undefined && data.kind !== "broad-mutation-audit")) {
    reasons.push("mutation audit: broad-audit-state.json must declare version 1 and kind broad-mutation-audit");
  }
  if (!isValidIso(data.activatedAt)) {
    reasons.push("mutation audit: broad-audit-state.json requires a valid activatedAt timestamp");
    return { status: "fail", reasons };
  }
  const bootstrapActivatedAt = nonEmptyText(bootstrapBroad?.activatedAt);
  if (bootstrapActivatedAt && bootstrapActivatedAt !== data.activatedAt) {
    reasons.push("mutation audit: broad-audit-state.json activatedAt disagrees with bootstrap.json");
  }
  const bootstrapHash = nonEmptyText(bootstrapBroad?.expectedQualityInputsHash);
  const stateHash = nonEmptyText(data.expectedQualityInputsHash);
  if (bootstrapHash && stateHash && stateHash !== bootstrapHash) {
    reasons.push("mutation audit: broad-audit-state.json expectedQualityInputsHash disagrees with bootstrap.json");
  }

  const approvedProfiles = approvedLinuxX64Profiles(input.bundle);
  const attempts = parseAttempts(data.attempts, approvedProfiles, reasons);
  const findings = parseFindings(data.findings, reasons);
  const contractMap = parseContractMap(data.contractMap, reasons);
  const targetIsDocsOnly = resolveTargetDocsOnly(input.changedFiles);
  const affectedContracts = resolveAffectedContracts(input.changedFiles, contractMap);

  const clock = evaluateBroadAuditClock({
    now: new Date(input.nowMs),
    activatedAt: data.activatedAt,
    approvers: input.approvers,
    attempts,
    findings,
    expectedProfile: nonEmptyText(data.expectedProfile),
    expectedQualityInputsHash: bootstrapHash ?? stateHash,
    targetIsDocsOnly,
    affectedContracts,
  });

  if (clock.blocked) {
    for (const reason of clock.reasons) reasons.push(`mutation audit: ${reason}`);
  }

  const unique = [...new Set(reasons)];
  return unique.length > 0 ? { status: "fail", reasons: unique } : { status: "pass", reasons: [] };
}
