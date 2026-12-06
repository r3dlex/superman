// Deterministic receipt writer. The shipped schema owns the accepted shape;
// this module maps a gate observation to the one status vocabulary, refuses a
// disabled gate reported as pass, and refuses a missing tool or report
// reported as n/a. It writes only when the result validates against the
// schema and only after sorting every object key.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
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
type ReceiptStatus = "pass" | "n/a" | "unarmed" | "fail";
type ResultKind = "unimplemented";
type ResultFields = {
  kind?: ResultKind;
  reason?: string;
  target?: string;
  durationMs?: number;
  score?: number;
  baseScore?: number;
  survivors?: Record<string, unknown>[];
  cached?: { key: string; tier: "local" | "actions" | "remote"; producerSha?: string };
};
export type ReceiptResult = { gate: string; status: ReceiptStatus } & ResultFields;
export type Receipt = {
  schema: "superman.receipt/1";
  kind: "gate.pre-commit" | "gate.pre-pr" | "gate.ci" | "doctor" | "merge-ready";
  repo?: string;
  baseSha?: string;
  headSha?: string;
  testedMergeSha?: string;
  evaluatedSha?: string;
  branch?: string;
  prKind?: "spec" | "ticket" | "chore";
  tools?: Record<string, unknown>;
  results: ReceiptResult[];
  unarmed?: { rule: string; reason: string }[];
  /** A pre-commit receipt is partial staged feedback, never the full bar. */
  feedback?: "partial" | "full";
  /** The gate's own exit code, which Lefthook collapses to 1. */
  exitCode?: 0 | 1 | 2;
  /** A merge-ready receipt's admission evidence (spec §5.5); the shipped schema owns its shape. */
  mergeReady?: Record<string, unknown>;
  /** G9 behavior replay evidence (spec §5.4). */
  behaviorReplay?: BehaviorReplay;
  /** G9 refactor commit-history replay evidence (spec §5.4). */
  refactorReplay?: RefactorReplay;
  verdict: "pass" | "fail";
  startedAt: string;
  durationMs: number;
};
export type ReceiptResultInput = {
  gate: string;
  status?: ReceiptStatus;
  applicable?: boolean;
  evidence?: "missing-tool" | "missing-report";
} & ResultFields;
export type ReceiptInput = {
  kind: Receipt["kind"];
  repo?: string;
  baseSha?: string;
  headSha?: string;
  testedMergeSha?: string;
  evaluatedSha?: string;
  branch?: string;
  prKind?: Receipt["prKind"];
  tools?: Record<string, unknown>;
  results: ReceiptResultInput[];
  unarmed?: { rule: string; reason: string }[];
  feedback?: Receipt["feedback"];
  exitCode?: Receipt["exitCode"];
  mergeReady?: Record<string, unknown>;
  behaviorReplay?: BehaviorReplay;
  refactorReplay?: RefactorReplay;
  verdict?: Receipt["verdict"];
  startedAt: string;
  durationMs: number;
};

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

function result(input: ReceiptResultInput): ReceiptResult {
  const base = { gate: input.gate } as ReceiptResult;
  const duration = input.durationMs === undefined ? {} : { durationMs: input.durationMs };
  if (input.kind === "unimplemented") {
    if (input.status !== undefined && input.status !== "fail") {
      throw new Error(`${input.gate}: unimplemented cannot be reported as ${input.status}`);
    }
    if (!input.reason) throw new Error(`${input.gate}: unimplemented needs a reason`);
    return { ...base, ...duration, status: "fail", kind: "unimplemented", reason: input.reason };
  }
  if (input.evidence) {
    if (input.status !== undefined && input.status !== "fail") {
      throw new Error(`${input.gate}: ${input.evidence} cannot be reported as ${input.status}`);
    }
    return {
      ...base,
      ...duration,
      status: "fail",
      reason: input.evidence === "missing-tool" ? "missing tool" : "missing report",
    };
  }
  if (input.applicable === false) {
    if (input.status !== undefined && input.status !== "n/a") {
      throw new Error(`${input.gate}: a disabled gate cannot be reported as ${input.status}`);
    }
    if (!input.reason) throw new Error(`${input.gate}: a disabled gate needs a reason`);
    return { ...base, ...duration, status: "n/a", reason: input.reason };
  }
  if (input.status === undefined) throw new Error(`${input.gate}: an applicable gate needs a status`);
  if ((input.status === "n/a" || input.status === "unarmed") && !input.reason) {
    throw new Error(`${input.gate}: ${input.status} needs a reason`);
  }
  return {
    ...base,
    ...duration,
    status: input.status,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    ...(input.target === undefined ? {} : { target: input.target }),
    ...(input.score === undefined ? {} : { score: input.score }),
    ...(input.baseScore === undefined ? {} : { baseScore: input.baseScore }),
    ...(input.survivors === undefined ? {} : { survivors: input.survivors }),
    ...(input.cached === undefined ? {} : { cached: input.cached }),
  };
}

function identity(kind: Receipt["kind"], input: ReceiptInput): void {
  for (const key of ["baseSha", "headSha", "testedMergeSha", "evaluatedSha"] as const) {
    const value = input[key];
    if (value !== undefined && !SHA.test(value)) throw new Error(`${key} is not a commit id`);
  }
  if (kind !== "gate.pre-pr" && kind !== "gate.ci") return;
  for (const key of ["baseSha", "headSha", "testedMergeSha", "evaluatedSha"] as const) {
    if (input[key] === undefined) throw new Error(`${kind}: ${key} is required`);
  }
  if (input.evaluatedSha !== input.testedMergeSha) {
    throw new Error(`${kind}: evaluatedSha must be the tested merge`);
  }
}

export function createReceipt(input: ReceiptInput): Receipt {
  identity(input.kind, input);
  const results = input.results.map(result);
  const derived: Receipt["verdict"] = results.some((entry) => entry.status === "fail") ? "fail" : "pass";
  const verdict = input.verdict ?? derived;
  if (verdict === "pass" && derived === "fail") throw new Error("a passing verdict cannot contain a failing result");
  if (verdict === "pass" && (results.length === 0 || results.every((entry) => entry.status !== "pass"))) {
    throw new Error("a receipt with no passing result cannot pass");
  }
  return {
    schema: "superman.receipt/1",
    kind: input.kind,
    ...(input.repo === undefined ? {} : { repo: input.repo }),
    ...(input.baseSha === undefined ? {} : { baseSha: input.baseSha }),
    ...(input.headSha === undefined ? {} : { headSha: input.headSha }),
    ...(input.testedMergeSha === undefined ? {} : { testedMergeSha: input.testedMergeSha }),
    ...(input.evaluatedSha === undefined ? {} : { evaluatedSha: input.evaluatedSha }),
    ...(input.branch === undefined ? {} : { branch: input.branch }),
    ...(input.prKind === undefined ? {} : { prKind: input.prKind }),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    results,
    ...(input.unarmed === undefined ? {} : { unarmed: input.unarmed }),
    ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
    ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
    ...(input.mergeReady === undefined ? {} : { mergeReady: input.mergeReady }),
    ...(input.behaviorReplay === undefined ? {} : { behaviorReplay: input.behaviorReplay }),
    ...(input.refactorReplay === undefined ? {} : { refactorReplay: input.refactorReplay }),
    verdict,
    startedAt: input.startedAt,
    durationMs: input.durationMs,
  };
}

export function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.keys(value as Record<string, unknown>)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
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
