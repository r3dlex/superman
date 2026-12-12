// §5.10 actual runtime identity validation for `merge-ready` (plus Ticket 07 carried requirement).
// Verifies actual deno runtime version/channel/V8/TypeScript/executable SHA-256,
// source vs compiled launch form and provenance, reviewed config/capability/env/
// declaration digests, real Node tool host, permission constraints, and refuses
// Node-compat labels, candidate assertions, grant boundary claims, and historical
// Node / bounded SUP-005 fixture evidence.
import { asObject, nonEmptyText } from "../json.ts";
import type { ProtectedPolicyBundle } from "./policyLoader.ts";
import {
  isSha256Hex,
  type NativePlatformId,
  type PairedJobReceipt,
  stringArray,
  toAssetPlatform,
  versionMajor,
} from "./types.ts";

export type RuntimeIdentityInput = {
  bundle: ProtectedPolicyBundle;
  paired: readonly PairedJobReceipt[];
  legPlatforms: ReadonlyMap<string, NativePlatformId>;
};

type CompiledAssetPolicy = {
  denortSha256: string;
  artifactSha256: string;
  buildRecipeSha256: string;
};

type ExpectedDenoPolicy = {
  denoVersion: string;
  entrypoint: string;
  nodeMajor: string;
  digests: { name: string; sha256: string }[];
  binaries: Map<string, { binarySha256: string; compiled?: CompiledAssetPolicy }>;
};

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;
const FORBIDDEN_GRANT_CLAIMS = new Set(["sandbox", "credential-separation", "exact-head-approval"]);
const FORBIDDEN_ALLOW_ALL = "--allow-all";
const FORBIDDEN_ALLOW_ALL_SHORT = "-A";

function acceptedPlatformEntry(
  rawTool: unknown,
  platform: string,
  expectedVersion?: string,
): Record<string, unknown> | undefined {
  const root = asObject(rawTool);
  if (!root) return undefined;
  if (expectedVersion !== undefined && nonEmptyText(root.version) !== expectedVersion) return undefined;
  const entry = asObject(root[platform]);
  if (!entry) return undefined;
  const status = root.status === "candidate" ? "candidate" : (entry.status ?? root.status);
  const approval = nonEmptyText(entry.approval) ?? nonEmptyText(root.approval);
  if (status !== "accepted" || !approval) return undefined;
  return entry;
}

function extractCompiledPolicy(
  toolAssets: Record<string, unknown>,
  platform: string,
  denoVersion: string,
): CompiledAssetPolicy | undefined {
  const supermanEntry = acceptedPlatformEntry(toolAssets.superman, platform);
  const denortEntry = acceptedPlatformEntry(toolAssets.denort, platform, denoVersion);
  if (!supermanEntry || !denortEntry) return undefined;
  const hashes = stringArray([denortEntry.binarySha256, supermanEntry.binarySha256, supermanEntry.buildRecipeSha256]);
  if (!hashes || !hashes.every(isSha256Hex)) return undefined;
  return { denortSha256: hashes[0], artifactSha256: hashes[1], buildRecipeSha256: hashes[2] };
}

function parseExpectedDenoPolicy(bundle: ProtectedPolicyBundle, reasons: string[]): ExpectedDenoPolicy | undefined {
  if (bundle.toolAssets.status !== "ok" || bundle.bootstrap.status !== "ok") {
    reasons.push("runtime identity: protected tool-assets.json and bootstrap.json are required");
    return undefined;
  }
  const deno = asObject(bundle.toolAssets.data.deno);
  const denoVersion = nonEmptyText(deno?.version);
  const nodePin = nonEmptyText(asObject(bundle.bootstrap.data.tools)?.node);
  if (!denoVersion || !nodePin) {
    reasons.push("runtime identity: protected policy is missing deno version or node tool-host pin");
    return undefined;
  }
  const denoObj = deno as Record<string, unknown>;
  if (!Array.isArray(denoObj.digests) || denoObj.digests.length === 0) {
    reasons.push("runtime identity: protected tool-assets.json deno.digests is missing or empty");
    return undefined;
  }
  const digests: { name: string; sha256: string }[] = [];
  for (const item of denoObj.digests) {
    const obj = asObject(item);
    if (!obj) {
      reasons.push("runtime identity: protected tool-assets.json contains an invalid deno.digests entry");
      continue;
    }
    const name = nonEmptyText(obj.name);
    if (!name || !isSha256Hex(obj.sha256)) {
      reasons.push("runtime identity: protected tool-assets.json contains an invalid deno.digests entry");
      continue;
    }
    digests.push({ name, sha256: obj.sha256 });
  }
  const binaries = new Map<string, { binarySha256: string; compiled?: CompiledAssetPolicy }>();
  for (const platform of ["darwin-arm64", "linux-x64", "linux-arm64"] as const) {
    const entry = asObject(denoObj[platform]);
    if (!entry) continue;
    if (isSha256Hex(entry.binarySha256)) {
      binaries.set(platform, {
        binarySha256: entry.binarySha256,
        compiled: extractCompiledPolicy(bundle.toolAssets.data, platform, denoVersion),
      });
    }
  }
  return {
    denoVersion,
    entrypoint: nonEmptyText(denoObj.entrypoint) ?? "src/main.ts",
    nodeMajor: versionMajor(nodePin),
    digests,
    binaries,
  };
}

function parseSourcePath(mainModule: string): string | undefined {
  if (!mainModule.startsWith("file://")) {
    return mainModule.includes(":") ? undefined : mainModule;
  }
  let decoded: string | undefined;
  try {
    decoded = decodeURIComponent(new URL(mainModule).pathname);
  } catch {
    // Malformed file:// URI stays undefined.
  }
  return decoded;
}

function validateMasqueradeAndClaims(rt: Record<string, unknown>, jobName: string, reasons: string[]): void {
  if (rt.source === "candidate-assertion" || rt.candidateOnly === true || rt.labelOnly === true) {
    reasons.push(`runtime identity: job ${jobName} candidate-only or label-only runtime assertion is refused`);
  }
  if (
    rt.historicalNodeEvidence === true ||
    rt.boundedFixture === "SUP-005" ||
    rt.evidenceKind === "historical-node" ||
    rt.evidenceKind === "sup-005-bounded-fixture"
  ) {
    reasons.push(
      `runtime identity: job ${jobName} historical Node or bounded SUP-005 fixture evidence cannot serve as deno admission proof`,
    );
  }
  if (rt.verifiedBy === "process.versions.node" || rt.verifiedBy === "node-compat-label") {
    reasons.push(
      `runtime identity: job ${jobName} Node-compatible labels cannot establish actual deno runtime identity`,
    );
  }
  let grantClaims: string[] = [];
  if (rt.grantClaims !== undefined) {
    const parsedClaims = stringArray(rt.grantClaims);
    if (!parsedClaims) {
      reasons.push(`runtime identity: job ${jobName} grantClaims must be a string array`);
    } else {
      grantClaims = parsedClaims;
    }
  }
  if (
    rt.claimsSandbox === true ||
    rt.claimsCredentialSeparation === true ||
    rt.claimsExactHeadApproval === true ||
    grantClaims.some((claim) => FORBIDDEN_GRANT_CLAIMS.has(claim))
  ) {
    reasons.push(
      `runtime identity: job ${jobName} runtime grants cannot establish a sandbox, credential separation, or exact-head approval`,
    );
  }
}

function validatePermissions(rt: Record<string, unknown>, jobName: string, reasons: string[]): void {
  if (rt.allowAll === true) {
    reasons.push(`runtime identity: job ${jobName} blanket ${FORBIDDEN_ALLOW_ALL} grant is forbidden`);
  }
  if (rt.promptEnabled === true) {
    reasons.push(`runtime identity: job ${jobName} interactive runtime permission prompts are forbidden`);
  }
  const flags = stringArray(rt.launchFlags);
  if (!flags) {
    reasons.push(`runtime identity: job ${jobName} launchFlags must be a string array`);
    return;
  }
  if (flags.includes(FORBIDDEN_ALLOW_ALL) || flags.includes(FORBIDDEN_ALLOW_ALL_SHORT)) {
    reasons.push(
      `runtime identity: job ${jobName} launchFlags contains forbidden ${FORBIDDEN_ALLOW_ALL}/${FORBIDDEN_ALLOW_ALL_SHORT}`,
    );
  }
  if (!flags.includes("--no-prompt")) {
    reasons.push(`runtime identity: job ${jobName} launchFlags must include --no-prompt`);
  }
}

function validateSourceForm(rt: Record<string, unknown>, jobName: string, entrypoint: string, reasons: string[]): void {
  const execPath = nonEmptyText(rt.execPath);
  const mainModule = nonEmptyText(rt.mainModule);
  if (rt.standalone !== false) {
    reasons.push(`runtime identity: job ${jobName} source form requires standalone=false`);
  }
  if (!execPath || !mainModule) {
    reasons.push(`runtime identity: job ${jobName} source form requires mainModule and execPath`);
    return;
  }
  if (mainModule === execPath || mainModule === `file://${execPath}`) {
    reasons.push(`runtime identity: job ${jobName} source entrypoint cannot equal execPath`);
    return;
  }
  const path = parseSourcePath(mainModule);
  if (!path || !SOURCE_EXTENSIONS.some((ext) => path.endsWith(ext))) {
    reasons.push(`runtime identity: job ${jobName} source entrypoint ${mainModule} is not a source file`);
    return;
  }
  if (path !== entrypoint && !path.endsWith(`/${entrypoint}`)) {
    reasons.push(`runtime identity: job ${jobName} source entrypoint ${mainModule} does not match ${entrypoint}`);
  }
}

function validateCompiledForm(
  rt: Record<string, unknown>,
  ctx: { evaluatedSha: unknown; jobName: string; denoVersion: string; compiled?: CompiledAssetPolicy },
  reasons: string[],
): void {
  const { jobName, compiled } = ctx;
  if (!compiled) {
    reasons.push(`runtime identity: job ${jobName} compiled runtime form is not admitted by protected policy`);
    return;
  }
  if (rt.standalone !== true) {
    reasons.push(`runtime identity: job ${jobName} compiled runtime form requires standalone=true`);
  }
  const prov = asObject(rt.compiledProvenance);
  if (!prov) {
    reasons.push(`runtime identity: job ${jobName} compiled runtime form is missing compiledProvenance`);
    return;
  }
  if (prov.compilerVersion !== ctx.denoVersion) {
    reasons.push(`runtime identity: job ${jobName} compiled compilerVersion disagrees with ${ctx.denoVersion}`);
  }
  if (prov.denortSha256 !== compiled.denortSha256) {
    reasons.push(`runtime identity: job ${jobName} compiled denortSha256 disagrees with protected policy`);
  }
  if (prov.artifactSha256 !== compiled.artifactSha256) {
    reasons.push(`runtime identity: job ${jobName} compiled artifactSha256 disagrees with protected policy`);
  }
  if (prov.buildRecipeSha256 !== compiled.buildRecipeSha256) {
    reasons.push(`runtime identity: job ${jobName} compiled buildRecipeSha256 disagrees with protected policy`);
  }
  if (prov.measuredSourceSha !== ctx.evaluatedSha) {
    reasons.push(`runtime identity: job ${jobName} compiled measuredSourceSha disagrees with evaluatedSha`);
  }
  if (prov.nativeConformance !== "pass") {
    reasons.push(`runtime identity: job ${jobName} compiled nativeConformance did not pass`);
  }
}

function validateLaunchForm(
  rt: Record<string, unknown>,
  ctx: { evaluatedSha: unknown; jobName: string; policy: ExpectedDenoPolicy; compiled?: CompiledAssetPolicy },
  reasons: string[],
): void {
  if (rt.form === "source") {
    validateSourceForm(rt, ctx.jobName, ctx.policy.entrypoint, reasons);
  } else if (rt.form === "compiled") {
    validateCompiledForm(
      rt,
      {
        evaluatedSha: ctx.evaluatedSha,
        jobName: ctx.jobName,
        denoVersion: ctx.policy.denoVersion,
        compiled: ctx.compiled,
      },
      reasons,
    );
  } else {
    reasons.push(`runtime identity: job ${ctx.jobName} has unknown runtime form ${String(rt.form)}`);
  }
}

function validateNodeToolHost(
  rt: Record<string, unknown>,
  jobName: string,
  nodeMajor: string,
  reasons: string[],
): void {
  const nodeHost = asObject(rt.nodeHost);
  if (!nodeHost) {
    reasons.push(`runtime identity: job ${jobName} is missing nodeHost evidence`);
    return;
  }
  const version = nonEmptyText(nodeHost.version);
  if (!version) {
    reasons.push(`runtime identity: job ${jobName} is missing nodeHost.version`);
  } else if (versionMajor(version) !== nodeMajor) {
    reasons.push(`runtime identity: job ${jobName} Node tool host ${version} does not match pinned major ${nodeMajor}`);
  }
  if (nodeHost.nodeDenoGlobal !== "undefined" || nodeHost.shim === true || nodeHost.isDenoCompat === true) {
    reasons.push(`runtime identity: job ${jobName} Node tool host appears to be a deno shim, not real Node`);
  }
}

function validateLegRuntime(
  item: PairedJobReceipt,
  platform: NativePlatformId | undefined,
  policy: ExpectedDenoPolicy,
  reasons: string[],
): void {
  const jobName = item.job.name;
  const rt = asObject(item.receipt.runtimeIdentity);
  if (!rt) {
    reasons.push(`runtime identity: job ${jobName} receipt is missing runtimeIdentity`);
    return;
  }
  validateMasqueradeAndClaims(rt, jobName, reasons);
  if (rt.host !== "deno") {
    reasons.push(`runtime identity: job ${jobName} actual runtime host is ${String(rt.host)}, expected deno`);
  }
  if (rt.channel !== "stable") {
    reasons.push(`runtime identity: job ${jobName} deno channel is ${String(rt.channel)}, expected stable`);
  }
  const isCompiled = rt.form === "compiled";
  const denoVer = nonEmptyText(rt.denoVersion);
  const genericVer = nonEmptyText(rt.version);
  const observedVersion = denoVer ?? genericVer;
  if (denoVer !== undefined && genericVer !== undefined && denoVer !== genericVer) {
    reasons.push(`runtime identity: job ${jobName} denoVersion ${denoVer} disagrees with version ${genericVer}`);
  } else if (observedVersion !== policy.denoVersion) {
    reasons.push(
      `runtime identity: job ${jobName} deno version is ${String(observedVersion)}, expected ${policy.denoVersion}`,
    );
  }
  if (!isCompiled && (!nonEmptyText(rt.v8) || !nonEmptyText(rt.typescript))) {
    reasons.push(`runtime identity: job ${jobName} is missing deno V8 or bundled TypeScript version`);
  }
  let expectedBin: { binarySha256: string; compiled?: CompiledAssetPolicy } | undefined;
  if (platform) {
    const assetPlatform = toAssetPlatform(platform);
    expectedBin = policy.binaries.get(assetPlatform);
    if (!expectedBin) {
      reasons.push(`runtime identity: job ${jobName} has no pinned deno binary digest for ${assetPlatform}`);
    } else if (isCompiled) {
      if (expectedBin.compiled && rt.executableSha256 !== expectedBin.compiled.artifactSha256) {
        reasons.push(
          `runtime identity: job ${jobName} executableSha256 does not match pinned ${assetPlatform} compiled superman binary`,
        );
      }
    } else if (rt.executableSha256 !== expectedBin.binarySha256) {
      reasons.push(
        `runtime identity: job ${jobName} executableSha256 does not match pinned ${assetPlatform} deno binary`,
      );
    }
  }
  const observedDigests = asObject(rt.digests);
  for (const digest of policy.digests) {
    if (observedDigests?.[digest.name] !== digest.sha256) {
      reasons.push(`runtime identity: job ${jobName} runtime digest ${digest.name} is missing or mismatched`);
    }
  }
  validatePermissions(rt, jobName, reasons);
  validateLaunchForm(
    rt,
    { evaluatedSha: item.receipt.evaluatedSha, jobName, policy, compiled: expectedBin?.compiled },
    reasons,
  );
  validateNodeToolHost(rt, jobName, policy.nodeMajor, reasons);
}

/** Validates §5.10 actual runtime identity across every paired required CI leg. */
export function evaluateRuntimeIdentities(input: RuntimeIdentityInput): string[] {
  const reasons: string[] = [];
  const policy = parseExpectedDenoPolicy(input.bundle, reasons);
  if (!policy) return reasons;
  for (const item of input.paired) {
    validateLegRuntime(item, input.legPlatforms.get(item.job.name), policy, reasons);
  }
  return [...new Set(reasons)];
}
