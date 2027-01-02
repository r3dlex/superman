import type { CommentsGateConfig, SupermanConfig } from "../config.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import { type ReviewedSelfHostedProfile, validateSelfHostedRouting } from "../gates/ciAccounting.ts";
import type { ShardMergeMetadata } from "../gates/mutationShard.ts";
import type { TicketKind } from "../gates/pathPolicy.ts";
import { isG11AbsenceOnlyNa, readG11FallbackAudit } from "../gates/qualityPolicy.ts";
import { assertToolAssetAllowed, validateToolAssets } from "../gates/toolAssets.ts";
import { isHostedRunnerName, sameLabelSet } from "../runnerRouting.ts";
import type { CoverageRetirementDecision } from "./coverageRetirement.ts";
import type { ProtectedPolicyBundle } from "./policyLoader.ts";
import { evaluateQualityAccounting, validateShardMergeMetadata } from "./qualityAccounting.ts";
import {
  claimsSlowJob,
  isNativePlatform,
  isPositiveInt,
  isSha256Hex,
  isValidIso,
  jobRunAttempt,
  type NativePlatformId,
  type PairedJobReceipt,
  platformOsArch,
  type ShardRuntimeCandidate,
  type ShardTreeEvidence,
  type ShardWorkflowEvidence,
  SLOW_JOB,
  stringArray,
  toAssetPlatform,
  versionMajor,
} from "./types.ts";

type ApprovedExecutionProfile = ReviewedSelfHostedProfile & {
  jobs: string[];
  os: "macos" | "linux";
  arch: "arm64" | "x64";
  runnerGroupId: number;
  imageDigest?: string;
  imageProvenance?: string;
  nativeInventory?: { recordedAt: string; host: string; runnerVersion: string };
  approvedRunners: { id: number; name: string }[];
  profileHash: string;
};

export type ExecutionIdentityInput = {
  bundle: ProtectedPolicyBundle;
  coverageRetirement?: CoverageRetirementDecision;
  commentsConfig: CommentsGateConfig | undefined;
  wikiConfig?: SupermanConfig["gates"]["wiki"];
  prKind?: "spec" | "ticket" | "chore";
  ticketKind?: TicketKind;
  paired: readonly PairedJobReceipt[];
  shard?: ShardWorkflowEvidence;
  tree?: ShardTreeEvidence;
};

export type ExecutionIdentityResult = {
  reasons: string[];
  legPlatforms: Map<string, NativePlatformId>;
  shardRuntime: readonly ShardRuntimeCandidate[];
};

function isReadOnlyAccess(raw: unknown): boolean {
  const access = asObject(raw);
  return (
    access !== undefined &&
    access.tokenPermission === "read-only" &&
    access.persistedCredentials === false &&
    access.privilegedSecrets === false
  );
}

function parseApprovedRunners(raw: unknown, id: string, errors: string[]): { id: number; name: string }[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    errors.push(`execution identity: profile ${id} must declare approvedRunners`);
    return [];
  }
  const out: { id: number; name: string }[] = [];
  for (const item of raw) {
    const obj = asObject(item);
    if (!obj) {
      errors.push(`execution identity: profile ${id} contains invalid approvedRunners entry`);
      continue;
    }
    const name = nonEmptyText(obj.name);
    if (!isPositiveInt(obj.id) || !name) {
      errors.push(`execution identity: profile ${id} contains invalid approvedRunners entry`);
      continue;
    }
    out.push({ id: obj.id, name });
  }
  return out;
}

function parseEnvironmentIdentity(
  obj: Record<string, unknown>,
  id: string,
  errors: string[],
):
  | Pick<ApprovedExecutionProfile, "environmentKind" | "imageDigest" | "imageProvenance" | "nativeInventory">
  | undefined {
  const kind = obj.environmentKind;
  if (kind === "existing-image") {
    const imageDigest = nonEmptyText(obj.imageDigest);
    const imageProvenance = nonEmptyText(obj.imageProvenance);
    if (!imageDigest || !imageDigest.startsWith("sha256:") || !isSha256Hex(imageDigest.slice(7)) || !imageProvenance) {
      errors.push(
        `execution identity: existing-image profile ${id} requires immutable sha256 imageDigest and imageProvenance`,
      );
      return undefined;
    }
    return { environmentKind: kind, imageDigest, imageProvenance };
  }
  if (kind === "existing-native") {
    const inv = asObject(obj.nativeInventory);
    if (!inv) {
      errors.push(`execution identity: existing-native profile ${id} requires dated nativeInventory`);
      return undefined;
    }
    const host = nonEmptyText(inv.host);
    const runnerVersion = nonEmptyText(inv.runnerVersion);
    if (!isValidIso(inv.recordedAt) || !host || !runnerVersion) {
      errors.push(`execution identity: existing-native profile ${id} requires dated nativeInventory`);
      return undefined;
    }
    return { environmentKind: kind, nativeInventory: { recordedAt: inv.recordedAt, host, runnerVersion } };
  }
  errors.push(`execution identity: profile ${id} has unsupported environmentKind ${String(kind)}`);
  return undefined;
}

function parseProfileEntry(raw: unknown, errors: string[]): ApprovedExecutionProfile | undefined {
  const obj = asObject(raw);
  if (!obj) {
    errors.push("execution identity: execution-profiles.json contains a profile without id");
    return undefined;
  }
  const id = nonEmptyText(obj.id);
  if (!id) {
    errors.push("execution identity: execution-profiles.json contains a profile without id");
    return undefined;
  }
  const jobs = stringArray(obj.jobs);
  const runsOn = stringArray(obj.runsOn);
  const runnerGroup = nonEmptyText(obj.runnerGroup);
  const trustProfile = nonEmptyText(obj.trustProfile);
  const platform = obj.platform;
  if (
    !jobs ||
    jobs.length === 0 ||
    !runsOn ||
    runsOn.length === 0 ||
    !runnerGroup ||
    !trustProfile ||
    !isSha256Hex(obj.profileHash)
  ) {
    errors.push(`execution identity: profile ${id} is missing required routing or profileHash fields`);
    return undefined;
  }
  const profileHash = obj.profileHash;
  if (!isNativePlatform(platform)) {
    errors.push(`execution identity: profile ${id} has invalid platform ${String(platform)}`);
    return undefined;
  }
  const spec = platformOsArch(platform);
  if (obj.os !== spec.os || obj.arch !== spec.arch) {
    errors.push(`execution identity: profile ${id} os/arch disagrees with platform ${platform}`);
    return undefined;
  }
  if (!isPositiveInt(obj.runnerGroupId)) {
    errors.push(`execution identity: profile ${id} requires positive integer runnerGroupId`);
    return undefined;
  }
  const envId = parseEnvironmentIdentity(obj, id, errors);
  if (!isReadOnlyAccess(obj.access)) {
    errors.push(
      `execution identity: profile ${id} must declare read-only access without persistedCredentials or privilegedSecrets`,
    );
    return undefined;
  }
  const approvedRunners = parseApprovedRunners(obj.approvedRunners, id, errors);
  if (!envId || approvedRunners.length === 0) return undefined;
  return {
    id,
    jobs,
    platform,
    os: spec.os,
    arch: spec.arch,
    runnerGroup,
    runnerGroupId: obj.runnerGroupId,
    runsOn,
    trustProfile,
    available: obj.available !== false,
    ...envId,
    approvedRunners,
    profileHash,
  };
}

function loadApprovedProfiles(bundle: ProtectedPolicyBundle, reasons: string[]): ApprovedExecutionProfile[] {
  if (bundle.executionProfiles.status === "absent") {
    reasons.push("execution identity: protected .superman/ci/execution-profiles.json is missing");
    return [];
  }
  if (bundle.executionProfiles.status === "invalid") {
    reasons.push(`execution identity: ${bundle.executionProfiles.reason}`);
    return [];
  }
  const doc = bundle.executionProfiles.data;
  if (doc.version !== 1 || !Array.isArray(doc.profiles) || doc.profiles.length === 0) {
    reasons.push("execution identity: execution-profiles.json must declare version 1 and non-empty profiles");
    return [];
  }
  const profiles: ApprovedExecutionProfile[] = [];
  for (const entry of doc.profiles) {
    const parsed = parseProfileEntry(entry, reasons);
    if (parsed) profiles.push(parsed);
  }
  return profiles;
}

function validateForgeRunnerEvidence(
  item: PairedJobReceipt,
  profile: ApprovedExecutionProfile,
  execId: Record<string, unknown>,
  reasons: string[],
): void {
  const { job } = item;
  const labels = stringArray(job.labels);
  if (!labels?.length) {
    reasons.push(`execution identity: forge job ${job.name} is missing runner labels`);
  } else {
    for (const label of labels) {
      if (/^(?:ubuntu|macos|windows)-/iu.test(label)) {
        reasons.push(`execution identity: forge job ${job.name} ran on hosted label ${label}`);
      }
    }
    if (!labels.includes("self-hosted") || !sameLabelSet(labels, profile.runsOn)) {
      reasons.push(`execution identity: forge job ${job.name} labels do not match approved profile ${profile.id}`);
    }
  }
  const runnerName = nonEmptyText(job.runner_name);
  if (!isPositiveInt(job.runner_id) || !runnerName) {
    reasons.push(
      `execution identity: forge job ${job.name} is missing runner_id/runner_name; labels alone prove nothing`,
    );
    return;
  }
  if (isHostedRunnerName(runnerName)) {
    reasons.push(`execution identity: forge job ${job.name} ran on hosted runner ${runnerName}`);
  }
  if (!isPositiveInt(job.runner_group_id) || !nonEmptyText(job.runner_group_name)) {
    reasons.push(`execution identity: forge job ${job.name} is missing runner_group metadata`);
    return;
  }
  if (job.runner_group_name !== profile.runnerGroup || job.runner_group_id !== profile.runnerGroupId) {
    reasons.push(`execution identity: forge job ${job.name} runner group does not match profile ${profile.id}`);
  }
  const approvedRunner = profile.approvedRunners.some(
    (runner) => runner.id === job.runner_id && runner.name === runnerName,
  );
  if (!approvedRunner) {
    reasons.push(
      `execution identity: forge job ${job.name} executed on unapproved runner ${runnerName} (${job.runner_id})`,
    );
  }
  if (
    execId.runnerId !== job.runner_id ||
    execId.runnerName !== runnerName ||
    execId.runnerGroup !== job.runner_group_name ||
    execId.runnerGroupId !== job.runner_group_id
  ) {
    reasons.push(`execution identity: job ${job.name} receipt runner identity disagrees with forge job evidence`);
  }
}

function validateReceiptEnvironmentAndAccess(
  jobName: string,
  profile: ApprovedExecutionProfile,
  execId: Record<string, unknown>,
  reasons: string[],
): void {
  if (execId.environmentKind !== profile.environmentKind) {
    reasons.push(
      `execution identity: job ${jobName} environmentKind ${String(execId.environmentKind)} disagrees with ${profile.environmentKind}`,
    );
  } else if (profile.environmentKind === "existing-image") {
    if (execId.imageDigest !== profile.imageDigest || execId.imageProvenance !== profile.imageProvenance) {
      reasons.push(
        `execution identity: job ${jobName} existing-image digest or provenance does not match approved profile ${profile.id}`,
      );
    }
  } else {
    if (execId.imageDigest !== undefined) {
      reasons.push(`execution identity: job ${jobName} existing-native profile cannot claim imageDigest`);
    }
    const inv = asObject(execId.nativeInventory);
    const expected = profile.nativeInventory as { recordedAt: string; host: string; runnerVersion: string };
    if (
      !inv ||
      inv.recordedAt !== expected.recordedAt ||
      inv.host !== expected.host ||
      inv.runnerVersion !== expected.runnerVersion
    ) {
      reasons.push(`execution identity: job ${jobName} nativeInventory does not match approved profile ${profile.id}`);
    }
  }
  if (!isReadOnlyAccess(execId.access)) {
    reasons.push(
      `execution identity: job ${jobName} access boundary violates read-only / no-persisted-credentials / no-privileged-secrets`,
    );
  }
}

function validateG11ResultPins(
  jobName: string,
  entry: Record<string, unknown>,
  ctx: { observedTools: Record<string, unknown> | undefined; trivy?: string; deno?: string },
  reasons: string[],
): void {
  const entryTrivy = nonEmptyText(entry.toolVersion);
  if (entryTrivy) {
    if (ctx.trivy && entryTrivy !== ctx.trivy) {
      reasons.push(
        `execution identity: job ${jobName} G11 toolVersion ${entryTrivy} disagrees with pinned trivy ${ctx.trivy}`,
      );
    }
    const observedTrivy = nonEmptyText(ctx.observedTools?.trivy);
    if (observedTrivy && entryTrivy !== observedTrivy) {
      reasons.push(
        `execution identity: job ${jobName} G11 toolVersion ${entryTrivy} disagrees with receipt tools.trivy ${observedTrivy}`,
      );
    }
  }
  if (entry.status !== "pass") return;
  const fallback = readG11FallbackAudit(entry);
  if (!fallback) return;
  if (!fallback.ok) {
    reasons.push(`execution identity: job ${jobName}: ${fallback.reason}`);
    return;
  }
  if (ctx.deno && fallback.evidence.version !== ctx.deno) {
    reasons.push(
      `execution identity: job ${jobName} G11 fallback audit deno ${fallback.evidence.version} disagrees with pinned ${ctx.deno}`,
    );
  }
  const observedDeno = nonEmptyText(ctx.observedTools?.deno);
  if (observedDeno && fallback.evidence.version !== observedDeno) {
    reasons.push(
      `execution identity: job ${jobName} G11 fallback audit deno ${fallback.evidence.version} disagrees with receipt tools.deno ${observedDeno}`,
    );
  }
}

function validateToolsAndAssets(
  item: PairedJobReceipt,
  profile: ApprovedExecutionProfile,
  bootstrapTools: Record<string, unknown> | undefined,
  toolAssets: Record<string, unknown> | undefined,
  reasons: string[],
): void {
  const assetPlatform = toAssetPlatform(profile.platform);
  const results = Array.isArray(item.receipt.results) ? item.receipt.results.map(asObject) : [];
  const observedTools = asObject(item.receipt.tools);
  const pinCtx = {
    observedTools,
    trivy: nonEmptyText(bootstrapTools?.trivy) ?? nonEmptyText(asObject(toolAssets?.trivy)?.version),
    deno: nonEmptyText(bootstrapTools?.deno) ?? nonEmptyText(asObject(toolAssets?.deno)?.version),
  };
  let g11Local = false;
  for (const r of results) {
    if (r?.gate !== "G11" || (r.status !== "pass" && !isG11AbsenceOnlyNa(r))) continue;
    g11Local = true;
    validateG11ResultPins(item.job.name, r, pinCtx, reasons);
  }
  if (toolAssets) {
    for (const tool of g11Local ? ["deno", "archgate", "trivy"] : ["deno", "archgate"]) {
      const admission = assertToolAssetAllowed(toolAssets, tool, assetPlatform, { legKind: "required" });
      if (!admission.ok) reasons.push(`execution identity: job ${item.job.name}: ${admission.reason}`);
    }
  }
  if (!bootstrapTools) return;
  if (!observedTools) {
    reasons.push(`execution identity: job ${item.job.name} receipt is missing required tools versions`);
    return;
  }
  for (const [toolName, rawPinned] of Object.entries(bootstrapTools)) {
    const pinned = nonEmptyText(rawPinned);
    if (!pinned) {
      reasons.push(`execution identity: bootstrap.json has invalid tool pin for ${toolName}`);
      continue;
    }
    const rawObserved = observedTools[toolName];
    if (rawObserved === undefined && toolName === "trivy" && !g11Local) continue;
    const observed = nonEmptyText(rawObserved);
    if (!observed) {
      reasons.push(`execution identity: job ${item.job.name} reports missing or invalid tool version for ${toolName}`);
      continue;
    }
    if (toolName === "node") {
      if (versionMajor(observed) !== versionMajor(pinned)) {
        reasons.push(
          `execution identity: job ${item.job.name} node version ${observed} disagrees with pinned major ${pinned}`,
        );
      }
    } else if (observed !== pinned) {
      reasons.push(
        `execution identity: job ${item.job.name} tool ${toolName} version ${observed} disagrees with pinned ${pinned}`,
      );
    }
  }
}

function validatePairedExecution(
  item: PairedJobReceipt,
  profiles: readonly ApprovedExecutionProfile[],
  bootstrapTools: Record<string, unknown> | undefined,
  toolAssets: Record<string, unknown> | undefined,
  legPlatforms: Map<string, NativePlatformId>,
  reasons: string[],
): ApprovedExecutionProfile | undefined {
  const { check, run, job, receipt } = item;
  const execId = asObject(receipt.executionIdentity);
  if (receipt.historical === true || execId?.historical === true) {
    reasons.push(`execution identity: job ${job.name} receipt is historical and cannot admit this PR`);
    return undefined;
  }
  if (receipt.aggregator === true || execId?.aggregator === true) {
    reasons.push(`execution identity: job ${job.name} aggregator check cannot substitute for a required leg`);
    return undefined;
  }
  if (!execId) {
    reasons.push(`execution identity: job ${job.name} receipt is missing executionIdentity`);
    return undefined;
  }
  if (execId.source === "env-only" || execId.forged === true || execId.candidateAsserted === true) {
    reasons.push(`execution identity: job ${job.name} forged environment-only or candidate-only identity is refused`);
    return undefined;
  }
  if (execId.runnerEnvironment !== undefined && execId.runnerEnvironment !== "self-hosted") {
    reasons.push(
      `execution identity: job ${job.name} runnerEnvironment ${String(execId.runnerEnvironment)} is not self-hosted`,
    );
  }
  const profileId = nonEmptyText(execId.profileId);
  const profile = profiles.find((entry) => entry.id === profileId && entry.jobs.includes(job.name));
  if (!profile) {
    reasons.push(`execution identity: job ${job.name} uses unknown or unapproved profile ${String(execId.profileId)}`);
    return undefined;
  }
  legPlatforms.set(job.name, profile.platform);

  if (execId.profileHash !== profile.profileHash) {
    reasons.push(`execution identity: job ${job.name} profileHash disagrees with approved profile ${profile.id}`);
  }
  if (
    execId.workflow !== check.workflow ||
    execId.job !== check.job ||
    execId.runId !== run.id ||
    execId.attempt !== (job.run_attempt ?? run.run_attempt)
  ) {
    reasons.push(`execution identity: job ${job.name} workflow/job/runId/attempt binding disagrees with forge run`);
  }
  if (
    execId.platform !== profile.platform ||
    execId.os !== profile.os ||
    execId.arch !== profile.arch ||
    (execId.leg !== undefined && execId.leg !== profile.platform && execId.leg !== toAssetPlatform(profile.platform))
  ) {
    reasons.push(`execution identity: job ${job.name} platform/os/arch disagrees with approved profile ${profile.id}`);
  }
  const runsOn = stringArray(execId.runsOn) ?? [];
  const routing = validateSelfHostedRouting(
    {
      platform: profile.platform,
      runnerGroup: nonEmptyText(execId.runnerGroup) ?? "",
      runsOn,
      trustProfile: nonEmptyText(execId.trustProfile),
      candidateTrustProfile: nonEmptyText(execId.candidateTrustProfile),
      continueOnError: execId.continueOnError === true,
      requiresNewVmDelivery: execId.requiresNewVmDelivery === true,
      fallbackSemantics: execId.fallbackSemantics === "ordered-fallback" ? "ordered-fallback" : "cumulative",
    },
    [profile],
  );
  if (!routing.ok) {
    for (const err of routing.reasons) reasons.push(`execution identity: job ${job.name}: ${err}`);
  }
  if (execId.trustProfile !== profile.trustProfile) {
    reasons.push(`execution identity: job ${job.name} trustProfile disagrees with ${profile.trustProfile}`);
  }

  validateForgeRunnerEvidence(item, profile, execId, reasons);
  validateReceiptEnvironmentAndAccess(job.name, profile, execId, reasons);
  validateToolsAndAssets(item, profile, bootstrapTools, toolAssets, reasons);
  return profile;
}

function shardSummaryReasons(
  metadata: ShardMergeMetadata,
  receipt: Record<string, unknown>,
  input: ShardWorkflowEvidence,
  slowAttempt: number,
  prKind: "spec" | "ticket" | "chore" | undefined,
  reasons: string[],
): void {
  const expected: [string, unknown, unknown][] = [
    ["headSha", metadata.headSha, receipt.headSha],
    ["baseSha", metadata.baseSha, receipt.baseSha],
    ["testedMergeSha", metadata.testedMergeSha, receipt.testedMergeSha],
    ["evaluatedSha", metadata.evaluatedSha, receipt.evaluatedSha],
    ["runId", metadata.runId, input.run.id],
    ["attempt", metadata.attempt, slowAttempt],
    ["repository", metadata.repository, input.repository],
    ["workflow", metadata.workflow, input.workflow],
  ];
  for (const [field, actual, expectedValue] of expected) {
    if (actual !== expectedValue) {
      reasons.push(
        `execution identity: quality.shardMerge ${field} disagrees with the g6-slow receipt, forge run, or repository`,
      );
    }
  }
  if (prKind !== undefined && metadata.prKind !== prKind) {
    reasons.push("execution identity: quality.shardMerge prKind disagrees with the pull request kind");
  }
  if (typeof receipt.prKind === "string" && metadata.prKind !== receipt.prKind) {
    reasons.push("execution identity: quality.shardMerge prKind disagrees with the g6-slow receipt");
  }
}

function validateShardExecution(
  input: ExecutionIdentityInput,
  profiles: readonly ApprovedExecutionProfile[],
  bootstrapTools: Record<string, unknown> | undefined,
  toolAssets: Record<string, unknown> | undefined,
  legPlatforms: Map<string, NativePlatformId>,
  reasons: string[],
): ShardRuntimeCandidate[] {
  const slowClaims = input.paired.filter(claimsSlowJob);
  if (slowClaims.length > 1) {
    reasons.push(`execution identity: duplicate ${SLOW_JOB} receipt claims are refused`);
    return [];
  }
  const shard = input.shard;
  if (!shard) return [];
  const slowItem = slowClaims.find((item) => item.check.job === SLOW_JOB && item.job.name === SLOW_JOB);
  const slowJob = slowItem?.job ?? shard.slowJobs.find((job) => job.name === SLOW_JOB) ?? shard.slowJobs[0];
  const slowAttempt = slowJob ? jobRunAttempt(slowJob, shard.run) : shard.run.run_attempt;
  const atAttempt = shard.shardJobs.filter(
    ({ job }) => job.conclusion !== "skipped" && jobRunAttempt(job, shard.run) === slowAttempt,
  );
  const receipt = slowItem?.receipt;
  const quality = receipt ? asObject(receipt.quality) : undefined;
  const parsed = quality ? validateShardMergeMetadata(quality.shardMerge) : undefined;
  const metadata = parsed?.ok ? parsed.metadata : undefined;
  const results =
    receipt && Array.isArray(receipt.results)
      ? receipt.results.map(asObject).filter((entry): entry is Record<string, unknown> => entry !== undefined)
      : [];
  const g6Entry = results.find((entry) => entry.gate === "G6");
  const g6Pass = g6Entry?.status === "pass";
  if (atAttempt.length > 0 && (!metadata || !receipt || !g6Pass)) {
    const g6 = g6Entry ? `G6 ${String(g6Entry.status)}` : "no G6 pass";
    reasons.push(
      `execution identity: job ${SLOW_JOB} lacks valid quality.shardMerge (${g6}) while non-skipped g6-slow-shard jobs exist at attempt ${slowAttempt}`,
    );
  }
  if (!metadata || !receipt) return [];
  shardSummaryReasons(metadata, receipt, shard, slowAttempt, input.prKind, reasons);
  for (const evidence of atAttempt) {
    const app = evidence.checkRunApp;
    if (app === undefined) {
      reasons.push(`condition 4: shard job ${evidence.job.name} check run producer could not be verified`);
    } else if (app !== "github-actions") {
      reasons.push(`condition 4: shard job ${evidence.job.name} check run comes from ${app}, not github-actions`);
    }
  }
  const expectedNames = Array.from({ length: metadata.shardCount }, (_, index) => `g6-slow-shard (${index})`);
  const expectedSet = new Set(expectedNames);
  const byName = new Map<string, typeof atAttempt>();
  for (const evidence of atAttempt) {
    const listed = byName.get(evidence.job.name);
    if (listed) listed.push(evidence);
    else byName.set(evidence.job.name, [evidence]);
    if (!expectedSet.has(evidence.job.name)) {
      reasons.push(
        `condition 4: shard job ${evidence.job.name} is malformed or unexpected for shardCount ${metadata.shardCount}`,
      );
    }
  }
  const runtime: ShardRuntimeCandidate[] = [];
  for (const [index, entry] of metadata.shards.entries()) {
    const name = expectedNames[index] as string;
    const jobs = byName.get(name) ?? [];
    if (jobs.length === 0)
      reasons.push(`condition 4: run ${shard.run.id} has no g6-slow-shard job ${name} at attempt ${slowAttempt}`);
    if (jobs.length > 1) reasons.push(`condition 4: shard job ${name} is duplicated at attempt ${slowAttempt}`);
    const evidence = jobs.length === 1 ? jobs[0] : undefined;
    const job = evidence?.job;
    if (job && job.conclusion !== "success") {
      reasons.push(`condition 4: shard job ${name} concluded ${String(job.conclusion)}, not success`);
    }
    let profile: ApprovedExecutionProfile | undefined;
    if (job) {
      const synthetic: PairedJobReceipt = {
        workflow: shard.workflow,
        check: { workflow: shard.workflow, job: name, app: "github-actions" },
        run: shard.run,
        job,
        artifact: "",
        receipt: {
          executionIdentity: entry.executionIdentity,
          tools: entry.tools,
          evaluatedSha: entry.evaluatedSha,
          results: [],
        },
      };
      profile = validatePairedExecution(synthetic, profiles, bootstrapTools, toolAssets, legPlatforms, reasons);
    } else {
      const profileId = nonEmptyText(entry.executionIdentity.profileId);
      profile = profiles.find((candidate) => candidate.id === profileId && candidate.jobs.includes(name));
    }
    const entryChecks: [string, unknown, unknown][] = [
      ["headSha", entry.headSha, receipt.headSha],
      ["baseSha", entry.baseSha, receipt.baseSha],
      ["testedMergeSha", entry.testedMergeSha, receipt.testedMergeSha],
      ["evaluatedSha", entry.evaluatedSha, receipt.evaluatedSha],
      ["runId", entry.runId, shard.run.id],
      ["attempt", entry.attempt, slowAttempt],
    ];
    for (const [field, actual, expectedValue] of entryChecks) {
      if (actual !== expectedValue) {
        reasons.push(
          `execution identity: quality.shardMerge shard ${index} ${field} disagrees with the g6-slow receipt or forge run`,
        );
      }
    }
    if (profile && entry.leg !== toAssetPlatform(profile.platform)) {
      reasons.push(
        `execution identity: quality.shardMerge shard ${index} leg ${entry.leg} disagrees with approved profile platform ${profile.platform}`,
      );
    }
    runtime.push({
      jobName: name,
      evaluatedSha: entry.evaluatedSha,
      runtimeIdentity: entry.runtimeIdentity,
      platform: profile?.platform,
    });
  }
  return runtime;
}

export function evaluateExecutionIdentities(input: ExecutionIdentityInput): ExecutionIdentityResult {
  const reasons: string[] = [];
  const legPlatforms = new Map<string, NativePlatformId>();

  let bootstrapData: Record<string, unknown> | undefined;
  if (input.bundle.bootstrap.status !== "ok") {
    reasons.push(
      input.bundle.bootstrap.status === "absent"
        ? "execution identity: protected .superman/ci/bootstrap.json is missing"
        : `execution identity: ${input.bundle.bootstrap.reason}`,
    );
  } else {
    bootstrapData = input.bundle.bootstrap.data;
  }
  let toolAssetsData: Record<string, unknown> | undefined;
  if (input.bundle.toolAssets.status !== "ok") {
    reasons.push(
      input.bundle.toolAssets.status === "absent"
        ? "execution identity: protected .superman/ci/tool-assets.json is missing"
        : `execution identity: ${input.bundle.toolAssets.reason}`,
    );
  } else {
    toolAssetsData = input.bundle.toolAssets.data;
    const assetCheck = validateToolAssets(toolAssetsData);
    for (const err of assetCheck.errors) reasons.push(`execution identity: ${err}`);
  }

  const profiles = loadApprovedProfiles(input.bundle, reasons);
  const bootstrapTools = asObject(bootstrapData?.tools);

  for (const item of input.paired) {
    validatePairedExecution(item, profiles, bootstrapTools, toolAssetsData, legPlatforms, reasons);
  }
  const shardRuntime = validateShardExecution(input, profiles, bootstrapTools, toolAssetsData, legPlatforms, reasons);

  if (bootstrapData) {
    reasons.push(
      ...evaluateQualityAccounting({
        bootstrap: bootstrapData,
        toolAssets: toolAssetsData,
        coveragePolicy: input.bundle.coverage,
        coverageRetirement: input.coverageRetirement,
        commentsConfig: input.commentsConfig,
        wikiConfig: input.wikiConfig,
        prKind: input.prKind,
        ticketKind: input.ticketKind,
        paired: input.paired,
        legPlatforms,
        tree: input.tree,
      }),
    );
  }

  return { reasons: [...new Set(reasons)], legPlatforms, shardRuntime };
}
