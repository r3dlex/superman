// Deterministic receipt writer. The shipped schema owns the accepted shape;
// this module maps a gate observation to the one status vocabulary, refuses a
// disabled gate reported as pass, and refuses a missing tool or report
// reported as n/a. It writes only when the result validates against the
// schema and only after sorting every object key.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { AffectedReceiptBlock } from "./affected/types.ts";
import { nonEmptyText } from "./json.ts";
import { readSchema, validateSchema } from "./schema.ts";

export type ReplayOutcome = {
  status: "pass" | "feature-red" | "blocked";
  classification?: "assertion" | "missing-symbol" | "missing-module";
  reason?: string;
  total?: number;
  passed?: number;
  failed?: number;
  skipped?: number;
  pending?: number;
  todo?: number;
  suites?: number;
  failedSuites?: number;
};
export type BehaviorReplay = {
  baseSha: string;
  candidateSha: string;
  tests: string[];
  testInputs?: string[];
  testInputsHash: string;
  baseOutcome: ReplayOutcome;
  candidateOutcome: ReplayOutcome;
};
export type RefactorReplayCommit = {
  sha: string;
  status: "pass" | "fail";
  reason?: string;
};
export type RefactorReplay = {
  baseSha: string;
  candidateSha: string;
  commits: RefactorReplayCommit[];
};
export type InputIntegrityRecord = {
  status: "pass" | "fail";
  scope: "index" | "gate-inputs" | "whole-tree";
  reason?: string;
};
type ReceiptStatus = "pass" | "n/a" | "unarmed" | "fail" | "deferred";
export type ResultKind =
  | "unimplemented"
  | "missing-tool"
  | "failed-command"
  | "incomplete-report"
  | "stale-report"
  | "skipped-required-work"
  | "policy-refusal"
  | "critical-survivor"
  | "mutation-survivor"
  | "slow-lane-required"
  | "deadline-exceeded";
type ResultFields = {
  kind?: ResultKind;
  reason?: string;
  delegatedTo?: string;
  toolVersion?: string;
  engine?: string;
  version?: string;
  leg?: string;
  selectionRule?: string;
  notMeasured?: string[];
  omissions?: string[];
  rawCounts?: Record<string, number>;
  engines?: Record<string, unknown>[];
  target?: string;
  durationMs?: number;
  score?: number;
  baseScore?: number;
  survivors?: Record<string, unknown>[];
  advisories?: Record<string, unknown>;
  metrics?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
  cached?: { key: string; tier: "local" | "actions" | "remote"; producerSha?: string };
};
export type ReceiptResult = { gate: string; status: ReceiptStatus } & ResultFields;
type ReceiptOptionalFields = {
  stage?: "pre-commit" | "pre-pr" | "ci" | "nightly" | "scoped";
  scope?: string[];
  satisfiesFullBar?: boolean;
  repo?: string;
  baseSha?: string;
  headSha?: string;
  testedMergeSha?: string;
  evaluatedSha?: string;
  branch?: string;
  prKind?: "spec" | "ticket" | "chore";
  tools?: Record<string, unknown>;
  unarmed?: { rule: string; reason: string }[];
  /** A pre-commit or scoped CI receipt is partial/scoped feedback, never the full bar. */
  feedback?: "partial" | "full" | "scoped";
  /** The gate's own exit code, which Lefthook collapses to 1. */
  exitCode?: 0 | 1 | 2;
  /** A merge-ready receipt's admission evidence (spec §5.5); the shipped schema owns its shape. */
  mergeReady?: Record<string, unknown>;
  /** G9 behavior replay evidence (spec §5.4). */
  behaviorReplay?: BehaviorReplay;
  /** G9 refactor commit-history replay evidence (spec §5.4). */
  refactorReplay?: RefactorReplay;
  inputIntegrity?: InputIntegrityRecord;
  profile?: Record<string, unknown>;
  executionIdentity?: Record<string, unknown>;
  runtimeIdentity?: Record<string, unknown>;
  declarations?: Record<string, unknown>[];
  coverage?: Record<string, unknown>;
  quality?: Record<string, unknown>;
  broadAudit?: Record<string, unknown>;
  wiki?: Record<string, unknown>;
  affected?: AffectedReceiptBlock;
  annotations?: string[];
};

export type Receipt = ReceiptOptionalFields & {
  schema: "superman.receipt/1";
  kind: "gate.pre-commit" | "gate.pre-pr" | "gate.ci" | "gate.nightly" | "doctor" | "merge-ready" | "wiki.check";
  results: ReceiptResult[];
  verdict: "pass" | "fail" | "deferred" | "partial-feedback";
  startedAt: string;
  durationMs: number;
};
export type ReceiptResultInput = {
  gate: string;
  status?: ReceiptStatus;
  applicable?: boolean;
  evidence?: "missing-tool" | "missing-report" | Record<string, unknown>;
} & Omit<ResultFields, "evidence">;
export type ReceiptInput = ReceiptOptionalFields & {
  kind: Receipt["kind"];
  results: ReceiptResultInput[];
  verdict?: Receipt["verdict"];
  startedAt: string;
  durationMs: number;
};

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const LEG_NAME = /^[a-z0-9][a-z0-9._-]*$/iu;

function optionalResultFields(input: ReceiptResultInput): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const keys = [
    "kind",
    "reason",
    "delegatedTo",
    "toolVersion",
    "engine",
    "version",
    "leg",
    "selectionRule",
    "notMeasured",
    "omissions",
    "rawCounts",
    "engines",
    "target",
    "score",
    "baseScore",
    "survivors",
    "advisories",
    "metrics",
    "cached",
  ] as const;
  for (const key of keys) {
    if (input[key] !== undefined) fields[key] = input[key];
  }
  if (typeof input.evidence === "object" && input.evidence !== null) fields.evidence = input.evidence;
  return fields;
}

function assertSpecialStatus(
  gate: string,
  label: string,
  actual: ReceiptStatus | undefined,
  expected: ReceiptStatus,
): void {
  if (actual !== undefined && actual !== expected) {
    throw new Error(`${gate}: ${label} cannot be reported as ${actual}`);
  }
}

function specialResult(
  input: ReceiptResultInput,
  prefix: Pick<ReceiptResult, "gate" | "durationMs">,
): ReceiptResult | undefined {
  if (input.kind === "unimplemented") {
    assertSpecialStatus(input.gate, "unimplemented", input.status, "fail");
    const reason = nonEmptyText(input.reason);
    if (!reason) throw new Error(`${input.gate}: unimplemented needs a reason`);
    return { ...prefix, status: "fail", kind: "unimplemented", reason };
  }
  if (input.evidence === "missing-tool" || input.evidence === "missing-report") {
    assertSpecialStatus(input.gate, input.evidence, input.status, "fail");
    return { ...prefix, status: "fail", reason: input.evidence === "missing-tool" ? "missing tool" : "missing report" };
  }
  if (input.applicable === false) {
    assertSpecialStatus(input.gate, "a disabled gate", input.status, "n/a");
    const reason = nonEmptyText(input.reason);
    if (!reason) throw new Error(`${input.gate}: a disabled gate needs a reason`);
    return { ...prefix, status: "n/a", reason };
  }
  return undefined;
}

const REASON_REQUIRED_STATUSES = new Set<ReceiptStatus>(["n/a", "unarmed", "deferred"]);

function result(input: ReceiptResultInput): ReceiptResult {
  const prefix: Pick<ReceiptResult, "gate" | "durationMs"> =
    input.durationMs === undefined ? { gate: input.gate } : { gate: input.gate, durationMs: input.durationMs };
  const special = specialResult(input, prefix);
  if (special) return special;
  if (input.status === undefined) throw new Error(`${input.gate}: an applicable gate needs a status`);
  if (REASON_REQUIRED_STATUSES.has(input.status) && !nonEmptyText(input.reason)) {
    throw new Error(`${input.gate}: ${input.status} needs a reason`);
  }
  return { ...prefix, status: input.status, ...optionalResultFields(input) };
}

function identity(kind: Receipt["kind"], input: ReceiptInput): void {
  for (const key of ["baseSha", "headSha", "testedMergeSha", "evaluatedSha"] as const) {
    const value = input[key];
    if (value !== undefined && !SHA.test(value)) throw new Error(`${key} is not a commit id`);
  }
  if (kind !== "gate.pre-pr" && kind !== "gate.ci" && kind !== "gate.nightly") return;
  for (const key of ["baseSha", "headSha", "testedMergeSha", "evaluatedSha"] as const) {
    if (input[key] === undefined) throw new Error(`${kind}: ${key} is required`);
  }
  if (input.evaluatedSha !== input.testedMergeSha) {
    throw new Error(`${kind}: evaluatedSha must be the tested merge`);
  }
}

const OPTIONAL_RECEIPT_KEYS = [
  "stage",
  "scope",
  "satisfiesFullBar",
  "repo",
  "baseSha",
  "headSha",
  "testedMergeSha",
  "evaluatedSha",
  "branch",
  "prKind",
  "tools",
  "unarmed",
  "feedback",
  "exitCode",
  "mergeReady",
  "behaviorReplay",
  "refactorReplay",
  "inputIntegrity",
  "profile",
  "executionIdentity",
  "runtimeIdentity",
  "declarations",
  "coverage",
  "quality",
  "broadAudit",
  "wiki",
  "affected",
  "annotations",
] as const;

function assertVerdictAllowed(
  verdict: Receipt["verdict"],
  state: {
    hasFail: boolean;
    hasDeferred: boolean;
    results: readonly ReceiptResult[];
    feedback: ReceiptInput["feedback"];
  },
): void {
  if (verdict === "pass") {
    if (state.hasFail) throw new Error("a passing verdict cannot contain a failing result");
    if (state.hasDeferred) throw new Error("a passing verdict cannot contain a deferred result");
    if (!state.results.some((entry) => entry.status === "pass")) {
      throw new Error("a receipt with no passing result cannot pass");
    }
    return;
  }
  if (verdict === "deferred" && (state.hasFail || !state.hasDeferred)) {
    throw new Error("a deferred verdict requires a deferred result and no failure");
  }
  if (
    verdict === "partial-feedback" &&
    (state.hasFail || state.hasDeferred || state.feedback !== "scoped" || state.results.length === 0)
  ) {
    throw new Error("a partial-feedback verdict requires scoped feedback with non-failing, non-deferred results");
  }
}

function resolveVerdict(results: readonly ReceiptResult[], input: ReceiptInput): Receipt["verdict"] {
  const hasFail = results.some((entry) => entry.status === "fail") || input.inputIntegrity?.status === "fail";
  const hasDeferred = results.some((entry) => entry.status === "deferred");
  const derived: Receipt["verdict"] = hasFail
    ? "fail"
    : hasDeferred
      ? "deferred"
      : input.feedback === "scoped"
        ? "partial-feedback"
        : "pass";
  const verdict = input.verdict ?? derived;
  assertVerdictAllowed(verdict, { hasFail, hasDeferred, results, feedback: input.feedback });
  return verdict;
}

export function createReceipt(input: ReceiptInput): Receipt {
  identity(input.kind, input);
  const results = input.results.map(result);
  const verdict = resolveVerdict(results, input);
  const receipt: Record<string, unknown> = {
    schema: "superman.receipt/1",
    kind: input.kind,
    results,
    verdict,
    startedAt: input.startedAt,
    durationMs: input.durationMs,
  };
  for (const key of OPTIONAL_RECEIPT_KEYS) {
    if (input[key] !== undefined) receipt[key] = input[key];
  }
  return receipt as Receipt;
}

/** Formats the CI receipt artifact name bound to run, attempt, evaluated SHA, and leg (spec §5.5). */
export function formatCiArtifactName(identity: {
  runId: number;
  attempt: number;
  evaluatedSha: string;
  leg: string;
}): string {
  if (!Number.isSafeInteger(identity.runId) || identity.runId < 1) {
    throw new Error("CI artifact runId must be a positive integer");
  }
  if (!Number.isSafeInteger(identity.attempt) || identity.attempt < 1) {
    throw new Error("CI artifact attempt must be a positive integer");
  }
  if (!SHA.test(identity.evaluatedSha)) {
    throw new Error("CI artifact evaluatedSha must be a valid commit SHA");
  }
  if (!LEG_NAME.test(identity.leg)) {
    throw new Error("CI artifact leg must be a safe platform/leg identifier");
  }
  return `superman-receipt-${identity.runId}-${identity.attempt}-${identity.evaluatedSha}-${identity.leg}`;
}

function escapeAnnotation(value: string): string {
  return value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

function escapeAnnotationProperty(value: string): string {
  return escapeAnnotation(value).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

/** Formats GitHub Actions annotations for failing and deferred gates, preserving H/B/M identities. */
export function formatCiAnnotations(
  results: readonly ReceiptResult[],
  context: { baseSha: string; headSha: string; testedMergeSha: string; leg: string },
): string[] {
  const hbm = escapeAnnotation(
    `H=${context.headSha.slice(0, 12)} B=${context.baseSha.slice(0, 12)} M=${context.testedMergeSha.slice(0, 12)}`,
  );
  const leg = escapeAnnotationProperty(context.leg);
  const lines: string[] = [];
  for (const entry of results) {
    if (entry.status !== "fail" && entry.status !== "deferred") continue;
    const level = entry.status === "fail" ? "error" : "warning";
    const title = `${escapeAnnotationProperty(entry.gate)} (${leg})`;
    const meta = entry.target ? `file=${escapeAnnotationProperty(entry.target)},title=${title}` : `title=${title}`;
    const body = escapeAnnotation(entry.reason ?? entry.status);
    lines.push(`::${level} ${meta}::[${hbm}] ${body}`);
  }
  return lines;
}

export function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
  );
}

export function serializeReceipt(receipt: Receipt): string {
  return `${JSON.stringify(sorted(receipt), null, 2)}\n`;
}

/**
 * The local receipt directory from `git rev-parse --git-path superman/receipts`.
 * A linked worktree's `.git` is a file, so the caller must use Git's answer
 * rather than append to `.git`; this helper only resolves that answer.
 */
export function receiptDirectory(cwd: string, gitPath: string): string {
  return resolve(cwd, gitPath);
}

export function writeReceipt(path: string, input: ReceiptInput): Receipt {
  const receipt = createReceipt(input);
  const errors = validateSchema(receipt, readSchema("receipt"));
  if (errors.length) throw new Error(`invalid receipt: ${JSON.stringify(errors)}`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, serializeReceipt(receipt), "utf8");
  return receipt;
}
