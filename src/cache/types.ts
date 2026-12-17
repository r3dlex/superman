export type CacheTier = "local" | "actions" | "remote";

export type LatestTrustedAuditIdentity = {
  workflow: string;
  runId: string;
  attempt: number;
  runNumber: number;
  commitSha: string;
  completedAt: string;
  conclusion: "success" | "failure";
  source: "forge-verified" | "remote-unverified";
  artifactDigest?: string;
};

export type CacheEligibleGate = "G2-typecheck" | "G2-test" | "G3" | "G5" | "G10";

export type CorpusScope = "full-corpus" | "target-scope" | "selected-files";

export type RefKind = "main" | "pr" | "local";

export type CheckerIdentity = {
  name: string;
  version: string;
  contentDigest: string;
  integrity?: string;
};

type ImageIdentity = {
  digest: string;
  version?: string;
};

type HostCharacteristics = {
  kernel: string;
  libc?: string;
  cpu: string;
  virtualization: string;
  nativeToolInventoryHash?: string;
};

export type ExecutionIdentityInput = {
  os: string;
  arch: string;
  platform: string;
  provider: string;
  profilePolicyHash: string;
  runnerSoftware: string;
  imageIdentity?: ImageIdentity;
  hostCharacteristics: HostCharacteristics;
};

type CompiledRuntimeIdentity = {
  denortDigest: string;
  compilerDigest: string;
  buildInputsDigest: string;
  artifactDigest: string;
};

export type RuntimeCacheIdentity = {
  engine: "deno" | "node";
  version: string;
  channel: string;
  launchForm: "source" | "compiled";
  hostExecutableDigest: string;
  nodeToolHostVersion?: string;
  nodeToolHostDigest?: string;
  realNodeHostVerified?: boolean;
  v8Version: string;
  bundledCheckerVersion: string;
  declarationsDigest: string;
  effectiveConfigDigest: string;
  capabilityPolicyDigest: string;
  envPolicyDigest: string;
  assetsDigest: string;
  compiledIdentity?: CompiledRuntimeIdentity;
  profileApproved?: boolean;
};

export type GateCacheFileInputs = {
  sources: Record<string, string>;
  tests: Record<string, string>;
  fixtures: Record<string, string>;
  dependencies: Record<string, string>;
  configFiles: Record<string, string>;
  runtimeAssets: Record<string, string>;
  complete: boolean;
  incompleteReason?: string;
};

export type ComparisonInputs = {
  corpusScope: CorpusScope;
  baseSha?: string;
  baselineDigest?: string;
  baselinePct?: number;
  proposedPct?: number;
  corpusFilesDigest?: string;
};

export type GateCacheKeyInput = {
  gate: string;
  target: string;
  argv: readonly string[];
  checkerIdentity: CheckerIdentity;
  tools: Record<string, CheckerIdentity>;
  policyHash: string;
  executionIdentity: ExecutionIdentityInput;
  runtimeIdentity: RuntimeCacheIdentity;
  os: string;
  arch: string;
  env: Record<string, string | undefined>;
  envAllowlist?: readonly string[];
  inputs: GateCacheFileInputs;
  comparisonInputs: ComparisonInputs;
};

export type AttemptProvenance = {
  runId: string;
  attempt: number;
  workerId?: string;
  branch: string;
  refKind: RefKind;
  sha: string;
  repo: string;
};

type GateCacheEntryResult = {
  status: "pass";
  toolVersion?: string;
  metrics?: Record<string, unknown>;
  advisories?: Record<string, unknown>;
};

export type GateCacheEntry = {
  schema: "superman.gate-cache-entry/1";
  key: string;
  innerKeyDigest: string;
  gate: CacheEligibleGate;
  target: string;
  tier: CacheTier;
  namespace: string;
  producerRefKind: RefKind;
  producerBranch: string;
  producerSha: string;
  producerRunId: string;
  producerAttempt: number;
  producerWorkerId?: string;
  corpusScope: CorpusScope;
  repo: string;
  recordedAt: string;
  result: GateCacheEntryResult;
};

export type StalePassLockoutRecord = {
  version: 1;
  gate: string;
  inputModelHash: string;
  key: string;
  detectedAt: string;
  reason: string;
  status: "locked" | "cleared";
  clearedAt?: string;
  clearedBy?: {
    commitSha: string;
    reviewRef: string;
    newInputModelHash: string;
    invalidationFixtures: string[];
    receiptSha: string;
    evaluatedSha: string;
  };
};

export type RemoteCacheLookup = (params: {
  key: string;
  gate: CacheEligibleGate;
  target: string;
  repo: string;
  consumerRefKind: RefKind;
  corpusScope: CorpusScope;
}) => Promise<{ hit: true; entry: GateCacheEntry } | { hit: false; rejectionReason?: string }>;

export type GateCacheRuntimeOptions = {
  localCacheDir?: string;
  actionsCacheDir?: string;
  executionIdentity?: Partial<ExecutionIdentityInput>;
  runtimeIdentity?: Partial<RuntimeCacheIdentity>;
  checkerDigests?: Record<string, string>;
  checkerPaths?: Record<string, string>;
  allowlistedEnv?: readonly string[];
  attempt?: Partial<Pick<AttemptProvenance, "runId" | "attempt" | "workerId">>;
  lockouts?: readonly StalePassLockoutRecord[];
  requireCompleteModel?: boolean;
  remoteReader?: RemoteCacheLookup;
  latestTrustedAudit?: LatestTrustedAuditIdentity;
  requireSignedLedger?: boolean;
};
