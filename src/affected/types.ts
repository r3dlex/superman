/**
 * Domain types for the shared change model, provider interface, and the receipt
 * `affected` block (GLOSSARY.md, ADR 0010, ADR 0016, spec §5.5, §5.7, §5.10).
 */
import type { AffectedTargetKind, ConfiguredTypecheck, SupermanConfig } from "../config.ts";
import type { ExecHost } from "../exec.ts";

export type GitChangeStatus = "A" | "M" | "D" | "R" | "C" | "T" | "U" | "X";

export type ChangedFile = {
  path: string;
  status: GitChangeStatus;
  oldPath?: string;
};

type ProviderPrecision = "file" | "package" | "project";
type ProviderConfidence = "exact" | "heuristic";

type TypecheckGraphStatus = {
  /**
   * `not-applicable` means the provider maps files and tests but does not own typecheck scope (another provider
   * verifies it), so it contributes no typecheck fallback reason.
   */
  status: "verified" | "unavailable" | "not-applicable";
  reason: string;
};

export type TargetCommands = {
  test?: string[];
  typecheck?: string[];
};

export type TargetIdentities = {
  test?: string;
  typecheck?: string;
};

export type ProviderTarget = {
  id: string;
  files: string[];
  commands: TargetCommands;
  reasons: string[];
  kind?: AffectedTargetKind;
  runtimeAssets?: string[];
  nonImportInputs?: string[];
};

/** A force-full trigger as a provider reports it; the model adds the group and the provider id. */
export type ProviderForceFullTrigger = Pick<ForceFullTrigger, "reason" | "file">;

export type ProviderOutput = {
  targets: ProviderTarget[];
  claimed: string[];
  /** Paths owned strictly under a project/package root (used for downstream precedence and verified compiler scope). */
  rootClaimed?: string[];
  precision: ProviderPrecision;
  confidence: ProviderConfidence;
  typecheckGraph: TypecheckGraphStatus;
  /** Set true only when a heuristic provider has proved conservative coverage per spec §5.7. */
  conservativeCoverage?: boolean;
  /** Explicit reasons forcing full required-target selection when impact closure is unproved. */
  forceFullReasons?: string[];
  /** Force-full triggers: inputs the provider cannot map, each forcing full selection (spec §5.7). */
  forceFullTriggers?: ProviderForceFullTrigger[];
  /** The real tool version the adapter ran (spec §5.7); the receipt records it as the provider's version. */
  toolVersion?: string;
};

export type RepoContext = {
  root: string;
  config: SupermanConfig;
  baseFiles: readonly string[];
  candidateFiles: readonly string[];
  staged?: boolean;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  monorepoClaimed?: ReadonlySet<string>;
  readBlob: (revision: string, path: string) => Promise<string | undefined>;
};

export type AffectedProviderInput = {
  changed: ChangedFile[];
  base: string;
  head: string;
  repo: RepoContext;
};

/** One ecosystem-specific mapping from changed inputs to affected targets (spec §5.7). */
export interface AffectedProvider {
  readonly id: string;
  readonly version?: string;
  detect(repo: RepoContext): Promise<boolean>;
  affected(input: AffectedProviderInput): Promise<ProviderOutput>;
}

export type ForceFullGroup =
  | "policy"
  | "lock-toolchain"
  | "root-build"
  | "provider-global"
  | "deno-runtime"
  | "unclaimed"
  | "shallow-clone"
  | "provider-error"
  | "base-branch-push"
  | "affected-disabled"
  | "safety-ledger"
  | "configured-force-full"
  | "unknown-ownership";

export type ForceFullTrigger = {
  group: ForceFullGroup;
  file?: string;
  provider?: string;
  reason: string;
};

export type ForceFullRecord = {
  group: ForceFullGroup;
  file?: string;
  provider?: string;
  reason: string;
  triggers: ForceFullTrigger[];
};

export type TypecheckFallbackRecord = {
  reason: string;
  /** The configured full typecheck, as configured. */
  command: ConfiguredTypecheck;
};

type SafetyLedgerState = "on" | "off" | "quarantined" | "missing" | "untrustworthy";

export type SafetyLedgerSummary = {
  state: SafetyLedgerState;
  selectionMissRate: number | null;
  cacheQuarantines: string[];
  reason?: string;
};

export type AffectedExecutionPolicy = {
  selectionMode: "affected" | "full";
  cacheReuseAllowed: boolean;
  uncachedFullRequired: boolean;
  completeScopeGates: string[];
  freshOnlyGates: string[];
  reason?: string;
};

export type AffectedRuntimeIdentity = {
  engine: "deno" | "node";
  version: string;
  channel: string;
  form: "source" | "compiled";
  executableHash?: string;
  nodeToolHostVersion?: string;
  inputHashes: Record<string, string>;
};

export type CriticalAcceptanceCase = {
  id: string;
  module: string;
  case: string;
  runner: "vitest" | "node-test";
  reason: string;
};

export type CriticalAcceptanceRecord = {
  outsideOrdinarySelection: true;
  cacheReuseAllowed: false;
  policyProtected: true;
  cases: CriticalAcceptanceCase[];
};

export type AffectedTarget = {
  id: string;
  provider: string;
  kind: AffectedTargetKind;
  files: string[];
  reasons: string[];
  commands: TargetCommands;
  identities: TargetIdentities;
  runtimeAssets?: string[];
  nonImportInputs?: string[];
};

export type AffectedProviderSummary = {
  id: string;
  version: string;
  precision: ProviderPrecision;
  confidence: ProviderConfidence;
  status?: "ok" | "error";
  error?: string;
};

/** The receipt `affected` block and `superman affected --json` output (spec §5.5, §5.7). */
export type AffectedReceiptBlock = {
  mode: "affected" | "full";
  base: string;
  head: string;
  testedMergeSha?: string;
  evaluatedSha?: string;
  snapshotHash: string;
  modelHash: string;
  changedFiles: ChangedFile[];
  providers: AffectedProviderSummary[];
  targets: AffectedTarget[];
  forceFull: ForceFullRecord | null;
  typecheckFallback: TypecheckFallbackRecord | null;
  safetyLedger: SafetyLedgerSummary;
  execution: AffectedExecutionPolicy;
  runtimeIdentity: AffectedRuntimeIdentity;
  criticalAcceptance: CriticalAcceptanceRecord;
};

export type SelectionReuseCheck = {
  reusable: boolean;
  reasons: string[];
};
