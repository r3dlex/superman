import { asObject, nonEmptyText } from "../core/json.ts";
import type { CoverageInventoryPolicy, CoverageMetricTotals } from "../gates/coverage.ts";
import type { TicketKind } from "../gates/traceability.ts";
import { type CoverageRetirementDecision, retirementRefusalReason } from "./coverageRetirement.ts";
import { isCommitSha, isSha256Hex, stringArray } from "./types.ts";

const METRICS = ["lines", "statements", "branches", "functions"] as const;

export type ReplayQualityInput = {
  receipt: Record<string, unknown>;
  jobName: string;
  requiredReplay?: TicketKind;
};

function validateInventoryFiles(
  invName: string,
  expectedFiles: readonly string[],
  reportedFiles: readonly string[],
  seenAcross: Set<string>,
  jobName: string,
  reasons: string[],
): void {
  const expectedSet = new Set(expectedFiles);
  const reportedSet = new Set<string>();
  for (const file of reportedFiles) {
    if (reportedSet.has(file)) {
      reasons.push(`execution identity: job ${jobName} coverage (${invName}) duplicate reported file ${file}`);
    }
    reportedSet.add(file);
    if (!expectedSet.has(file)) {
      reasons.push(`execution identity: job ${jobName} coverage (${invName}) unexpected reported file ${file}`);
    }
    if (seenAcross.has(file)) {
      reasons.push(
        `execution identity: job ${jobName} coverage (${invName}) duplicate file across inventories: ${file}`,
      );
    }
    seenAcross.add(file);
  }
  for (const expected of expectedFiles) {
    if (!reportedSet.has(expected)) {
      reasons.push(`execution identity: job ${jobName} coverage (${invName}) omitted inventoried file ${expected}`);
    }
  }
}

function validateCoverageTotals(
  invName: string,
  totalsObj: Record<string, unknown> | undefined,
  expectedCount: number,
  policy: CoverageInventoryPolicy | undefined,
  jobName: string,
  reasons: string[],
): void {
  if (!totalsObj) {
    reasons.push(`execution identity: job ${jobName} coverage (${invName}) is missing totals`);
    return;
  }
  const linesObj = asObject(totalsObj.lines);
  const stmtsObj = asObject(totalsObj.statements);
  if (expectedCount > 0 && linesObj?.total === 0 && stmtsObj?.total === 0) {
    reasons.push(
      `execution identity: job ${jobName} coverage (${invName}) non-empty inventory cannot report 0 lines and 0 statements`,
    );
  }
  for (const metric of METRICS) {
    const counts = asObject(totalsObj[metric]) as CoverageMetricTotals[typeof metric] | undefined;
    if (
      !counts ||
      !Number.isSafeInteger(counts.total) ||
      !Number.isSafeInteger(counts.covered) ||
      !Number.isSafeInteger(counts.skipped) ||
      !Number.isFinite(counts.pct) ||
      counts.covered < 0 ||
      counts.covered > counts.total
    ) {
      reasons.push(`execution identity: job ${jobName} coverage (${invName}) has invalid ${metric} counts`);
      continue;
    }
    if (counts.skipped !== 0) {
      reasons.push(`execution identity: job ${jobName} coverage (${invName}) skipped ${metric} counts are forbidden`);
    }
    const expectedPct = counts.total === 0 ? 100 : (counts.covered * 100) / counts.total;
    if (!(Math.abs(Math.round(counts.pct * 100) - Math.round(expectedPct * 100)) <= 1)) {
      reasons.push(`execution identity: job ${jobName} coverage (${invName}) ${metric} pct disagrees with totals`);
    }
    const floor = Math.max(policy?.minimum[metric] ?? 90, policy?.inventoryFloors?.[invName] ?? 0);
    if (counts.covered * 100 < floor * counts.total) {
      reasons.push(
        `execution identity: job ${jobName} coverage (${invName}) ${metric} ${counts.covered}/${counts.total} is below ${floor}%`,
      );
    }
  }
}

export function validateReceiptCoverage(
  receipt: Record<string, unknown>,
  jobName: string,
  policy: CoverageInventoryPolicy | undefined,
  requireCoverage: boolean,
  reasons: string[],
  retirement: CoverageRetirementDecision,
): void {
  if (receipt.coverage === undefined) {
    if (requireCoverage) {
      reasons.push(`execution identity: job ${jobName} receipt is missing required coverage accounting`);
    }
    return;
  }
  const cov = asObject(receipt.coverage);
  if (!cov) {
    reasons.push(`execution identity: job ${jobName} coverage accounting must be an object`);
    return;
  }
  if (cov.reusedFiles !== 0) {
    reasons.push(`execution identity: job ${jobName} CI coverage must run uncached full (reusedFiles must be 0)`);
  }
  if (!Array.isArray(cov.inventories) || cov.inventories.length === 0) {
    reasons.push(`execution identity: job ${jobName} coverage accounting must report inventories`);
    return;
  }
  const declared = policy ? new Set(Object.keys(policy.inventories)) : undefined;
  const seenInventories = new Set<string>();
  const seenFilesAcross = new Set<string>();
  for (const rawInv of cov.inventories) {
    const inv = asObject(rawInv);
    const name = inv && nonEmptyText(inv.name);
    if (!name) {
      reasons.push(`execution identity: job ${jobName} coverage contains an invalid inventory entry`);
      continue;
    }
    if (seenInventories.has(name)) {
      reasons.push(`execution identity: job ${jobName} coverage contains duplicate inventory ${name}`);
    }
    seenInventories.add(name);
    if (declared && !declared.has(name)) {
      reasons.push(`execution identity: job ${jobName} coverage reported undeclared inventory ${name}`);
    }
    const expectedFiles = stringArray(inv.expectedFiles);
    const reportedFiles = stringArray(inv.reportedFiles);
    if (!expectedFiles || !reportedFiles) {
      reasons.push(`execution identity: job ${jobName} coverage (${name}) must report expectedFiles and reportedFiles`);
    } else {
      validateInventoryFiles(name, expectedFiles, reportedFiles, seenFilesAcross, jobName, reasons);
    }
    validateCoverageTotals(name, asObject(inv.totals), expectedFiles?.length ?? 0, policy, jobName, reasons);
  }
  if (declared) {
    const decisionNames = retirement.inventories.map((entry) => entry.inventory);
    const missingNames = [...new Set([...decisionNames, ...[...declared].sort()])].filter(
      (name) => !seenInventories.has(name),
    );
    for (const expectedName of missingNames) {
      const decision = retirement.inventories.find((entry) => entry.inventory === expectedName);
      if (decision?.retired) continue;
      reasons.push(`execution identity: job ${jobName} coverage omitted declared inventory ${expectedName}`);
      if (decision && !decision.retired) reasons.push(retirementRefusalReason(decision));
    }
  }
}

function validateBehaviorReplay(
  receipt: Record<string, unknown>,
  jobName: string,
  required: boolean,
  reasons: string[],
): void {
  if (receipt.behaviorReplay === undefined) {
    if (required) {
      reasons.push(`execution identity: job ${jobName} G9 passed for behavior ticket without behaviorReplay evidence`);
    }
    return;
  }
  const behavior = asObject(receipt.behaviorReplay);
  const baseOutcome = asObject(behavior?.baseOutcome);
  const candOutcome = asObject(behavior?.candidateOutcome);
  const tests = stringArray(behavior?.tests);
  if (
    !behavior ||
    behavior.baseSha !== receipt.baseSha ||
    (behavior.candidateSha !== receipt.headSha && behavior.candidateSha !== receipt.testedMergeSha) ||
    !tests ||
    tests.length === 0 ||
    !isSha256Hex(behavior.testInputsHash) ||
    baseOutcome?.status !== "feature-red" ||
    candOutcome?.status !== "pass"
  ) {
    reasons.push(`execution identity: job ${jobName} behaviorReplay does not bind passing feature-red replay`);
  }
}

function validateRefactorReplay(
  receipt: Record<string, unknown>,
  jobName: string,
  required: boolean,
  reasons: string[],
): void {
  if (receipt.refactorReplay === undefined) {
    if (required) {
      reasons.push(`execution identity: job ${jobName} G9 passed for refactor ticket without refactorReplay evidence`);
    }
    return;
  }
  const refactor = asObject(receipt.refactorReplay);
  const commits = refactor && Array.isArray(refactor.commits) ? refactor.commits.map(asObject) : [];
  const allPass =
    commits.length > 0 &&
    commits.every((commit) => commit !== undefined && isCommitSha(commit.sha) && commit.status === "pass");
  if (
    !refactor ||
    refactor.baseSha !== receipt.baseSha ||
    (refactor.candidateSha !== receipt.headSha && refactor.candidateSha !== receipt.testedMergeSha) ||
    !allPass
  ) {
    reasons.push(`execution identity: job ${jobName} refactorReplay does not bind passing commit replay`);
  }
}

export function validateReplayAndQuality(input: ReplayQualityInput, reasons: string[]): void {
  const { receipt, jobName, requiredReplay } = input;
  validateBehaviorReplay(receipt, jobName, requiredReplay === "behavior", reasons);
  validateRefactorReplay(receipt, jobName, requiredReplay === "refactor", reasons);
  const quality = asObject(receipt.quality);
  if (quality) {
    if (quality.ratchetOk === false) {
      reasons.push(`execution identity: job ${jobName} reports failed quality ratchet`);
    }
    if (typeof quality.criticalSurvivors === "number" && quality.criticalSurvivors > 0) {
      reasons.push(`execution identity: job ${jobName} reports ${quality.criticalSurvivors} critical survivors`);
    }
  }
}
