import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { compareText } from "../affected/forceFull.ts";
import { canonicalJson } from "../canonicalJson.ts";
import { nonEmptyText } from "../core/json.ts";
import { hashCheckerBinaryImplementation } from "./checker.ts";
import type {
  CheckerIdentity,
  ComparisonInputs,
  ExecutionIdentityInput,
  GateCacheFileInputs,
  GateCacheKeyInput,
  RuntimeCacheIdentity,
} from "./types.ts";

export const CACHE_KEY_SCHEMA = "superman.gate-cache-key/1";

export const DEFAULT_ENV_ALLOWLIST: readonly string[] = [
  "CI",
  "FORCE_COLOR",
  "LANG",
  "LC_ALL",
  "NODE_ENV",
  "NO_COLOR",
  "SUPERMAN_CACHE_PROFILE",
  "TZ",
];

export function isSha256Digest(value: unknown): value is string {
  return typeof value === "string" && /^sha256-[a-f0-9]{64}$/u.test(value);
}

export function normalizeSha256Digest(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.startsWith("sha256-")
    ? raw
    : raw.startsWith("sha256:")
      ? `sha256-${raw.slice(7)}`
      : `sha256-${raw}`;
  return isSha256Digest(normalized) ? normalized : undefined;
}

export function isHexSha(value: unknown): value is string {
  return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value);
}

export function hashBytes(data: Buffer | string): string {
  return `sha256-${createHash("sha256").update(data).digest("hex")}`;
}

export function hashFileBytes(filePath: string): string | undefined {
  let bytes: Buffer | undefined;
  try {
    bytes = readFileSync(realpathSync(filePath));
  } catch {}
  return bytes ? hashBytes(bytes) : undefined;
}

function hashConfinedRepoFile(realRoot: string, rel: string): string | undefined {
  if (!nonEmptyText(rel) || isAbsolute(rel) || rel.split(/[/\\]/u).includes("..")) return undefined;
  let bytes: Buffer | undefined;
  try {
    const realFile = realpathSync(resolve(realRoot, rel));
    if (realFile.startsWith(`${realRoot}${sep}`)) bytes = readFileSync(realFile);
  } catch {}
  return bytes ? hashBytes(bytes) : undefined;
}

export function hashRepoFiles(
  root: string,
  paths: readonly string[],
): { ok: true; hashes: Record<string, string> } | { ok: false; missing: string[] } {
  const unique = [...new Set(paths)].sort(compareText);
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return { ok: false, missing: unique };
  }
  const hashes: Record<string, string> = {};
  const missing: string[] = [];
  for (const rel of unique) {
    const digest = hashConfinedRepoFile(realRoot, rel);
    if (!digest) missing.push(rel);
    else hashes[rel] = digest;
  }
  return missing.length > 0 ? { ok: false, missing } : { ok: true, hashes };
}

function hashExplicitPackageFiles(
  paths: readonly string[],
  root?: string,
): { ok: true; hashes: Record<string, string> } | { ok: false; missing: string[] } {
  if (root !== undefined) return hashRepoFiles(root, paths);
  const hashes: Record<string, string> = {};
  const missing: string[] = [];
  for (const file of new Set(paths)) {
    const digest = hashFileBytes(file);
    if (!digest) missing.push(file);
    else hashes[file] = digest;
  }
  return missing.length > 0 ? { ok: false, missing } : { ok: true, hashes };
}

export function resolveCheckerIdentity(options: {
  name: string;
  version: string;
  binaryPath?: string;
  packageFiles?: readonly string[];
  root?: string;
  explicitDigest?: string;
  integrity?: string;
  env?: Record<string, string | undefined>;
}): { ok: true; identity: CheckerIdentity } | { ok: false; reason: string } {
  const name = nonEmptyText(options.name);
  const version = nonEmptyText(options.version);
  if (!name || !version) {
    return { ok: false, reason: "checker identity requires non-empty name and version" };
  }
  if (options.explicitDigest !== undefined) {
    if (!isSha256Digest(options.explicitDigest)) {
      return { ok: false, reason: `checker ${name} explicit contentDigest is invalid` };
    }
    return {
      ok: true,
      identity: {
        name,
        version,
        contentDigest: options.explicitDigest,
        ...(options.integrity ? { integrity: options.integrity } : {}),
      },
    };
  }
  if (!options.binaryPath) {
    return { ok: false, reason: `checker ${name} executable path is unknown` };
  }
  const binaryRes = hashCheckerBinaryImplementation({
    name,
    binaryPath: options.binaryPath,
    env: options.env,
  });
  if (!binaryRes.ok) {
    return { ok: false, reason: `checker ${name}: ${binaryRes.reason}` };
  }
  let contentDigest = binaryRes.contentDigest;
  if (options.packageFiles?.length) {
    const pkg = hashExplicitPackageFiles(options.packageFiles, options.root);
    if (!pkg.ok) {
      return { ok: false, reason: `checker ${name} package files unreadable: ${pkg.missing.join(", ")}` };
    }
    contentDigest = hashBytes(canonicalJson({ binary: binaryRes.contentDigest, packageFiles: pkg.hashes }));
  }
  return {
    ok: true,
    identity: {
      name,
      version,
      contentDigest,
      ...(options.integrity ? { integrity: options.integrity } : {}),
    },
  };
}

export function filterAllowlistedEnv(
  env: Record<string, string | undefined>,
  extraAllowlist?: readonly string[],
): Record<string, string> {
  const allowed = [...new Set([...DEFAULT_ENV_ALLOWLIST, ...(extraAllowlist ?? [])])].sort(compareText);
  const out: Record<string, string> = {};
  for (const key of allowed) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function validateCheckerEntry(label: string, checker: CheckerIdentity | undefined, reasons: string[]): void {
  if (!checker || !nonEmptyText(checker.name) || !nonEmptyText(checker.version)) {
    reasons.push(`${label} missing name or version`);
    return;
  }
  if (!isSha256Digest(checker.contentDigest)) {
    reasons.push(`${label} missing valid sha256 contentDigest`);
  }
}

function validateExecutionIdentity(execId: ExecutionIdentityInput, os: string, arch: string, reasons: string[]): void {
  if (!nonEmptyText(execId.os) || !nonEmptyText(execId.arch)) {
    reasons.push("executionIdentity missing os or arch");
  } else if (execId.os !== os || execId.arch !== arch) {
    reasons.push("executionIdentity os/arch disagrees with top-level os/arch");
  }
  if (!nonEmptyText(execId.platform)) reasons.push("executionIdentity missing platform");
  if (!nonEmptyText(execId.provider)) reasons.push("executionIdentity missing provider");
  if (!nonEmptyText(execId.profilePolicyHash)) reasons.push("executionIdentity missing profilePolicyHash");
  if (!nonEmptyText(execId.runnerSoftware)) reasons.push("executionIdentity missing runnerSoftware");
  if (execId.imageIdentity !== undefined) {
    if (!nonEmptyText(execId.imageIdentity.digest)) {
      reasons.push("executionIdentity.imageIdentity missing digest");
    }
    if (execId.imageIdentity.version !== undefined && !nonEmptyText(execId.imageIdentity.version)) {
      reasons.push("executionIdentity.imageIdentity version cannot be empty");
    }
  }
  const host = execId.hostCharacteristics;
  if (!nonEmptyText(host.kernel) || !nonEmptyText(host.cpu) || !nonEmptyText(host.virtualization)) {
    reasons.push("executionIdentity.hostCharacteristics missing kernel, cpu, or virtualization");
  }
  if (host.libc !== undefined && !nonEmptyText(host.libc)) {
    reasons.push("executionIdentity.hostCharacteristics.libc cannot be empty");
  } else if (execId.os === "linux" && !nonEmptyText(host.libc)) {
    reasons.push("executionIdentity.hostCharacteristics.libc is required on linux");
  }
  if (host.nativeToolInventoryHash !== undefined && !nonEmptyText(host.nativeToolInventoryHash)) {
    reasons.push("executionIdentity.hostCharacteristics.nativeToolInventoryHash cannot be empty");
  }
}

function validateRuntimeIdentity(rt: RuntimeCacheIdentity, reasons: string[]): void {
  if (rt.engine !== "deno" && rt.engine !== "node") reasons.push("runtimeIdentity invalid engine");
  if (!nonEmptyText(rt.version) || !nonEmptyText(rt.channel)) reasons.push("runtimeIdentity missing version/channel");
  if (rt.launchForm !== "source" && rt.launchForm !== "compiled") reasons.push("runtimeIdentity invalid launchForm");
  if (!isSha256Digest(rt.hostExecutableDigest)) reasons.push("runtimeIdentity missing valid hostExecutableDigest");
  if (!nonEmptyText(rt.v8Version)) reasons.push("runtimeIdentity missing v8Version");
  if (!nonEmptyText(rt.bundledCheckerVersion)) reasons.push("runtimeIdentity missing bundledCheckerVersion");
  for (const field of [
    "declarationsDigest",
    "effectiveConfigDigest",
    "capabilityPolicyDigest",
    "envPolicyDigest",
    "assetsDigest",
  ] as const) {
    if (!isSha256Digest(rt[field])) reasons.push(`runtimeIdentity missing valid ${field}`);
  }
  if ((rt.engine === "deno" || rt.nodeToolHostDigest !== undefined) && !isSha256Digest(rt.nodeToolHostDigest)) {
    reasons.push("runtimeIdentity has invalid nodeToolHostDigest");
  }
  if (rt.realNodeHostVerified === false) {
    reasons.push("runtimeIdentity cannot treat a deno shim as a real Node host");
  } else if (rt.engine === "deno" && rt.realNodeHostVerified !== true) {
    reasons.push("deno runtimeIdentity requires realNodeHostVerified=true for Node tool host");
  }
  if (rt.launchForm === "compiled") {
    const compiled = rt.compiledIdentity;
    if (
      !compiled ||
      !isSha256Digest(compiled.denortDigest) ||
      !isSha256Digest(compiled.compilerDigest) ||
      !isSha256Digest(compiled.buildInputsDigest) ||
      !isSha256Digest(compiled.artifactDigest)
    ) {
      reasons.push("compiled runtimeIdentity requires valid denort, compiler, buildInputs, and artifact digests");
    }
  }
}

export function validateStageIdentities(execId: ExecutionIdentityInput, rt: RuntimeCacheIdentity): string | undefined {
  const reasons: string[] = [];
  validateExecutionIdentity(execId, execId.os, execId.arch, reasons);
  validateRuntimeIdentity(rt, reasons);
  return reasons.length > 0 ? `${reasons.join("; ")}; forcing uncached full checks` : undefined;
}

function validateFileInputs(inputs: GateCacheFileInputs, reasons: string[]): void {
  if (!inputs.complete) {
    reasons.push(inputs.incompleteReason ?? "target file inputs are marked incomplete");
    return;
  }
  const maps: readonly [string, Record<string, string>][] = [
    ["sources", inputs.sources],
    ["tests", inputs.tests],
    ["fixtures", inputs.fixtures],
    ["dependencies", inputs.dependencies],
    ["configFiles", inputs.configFiles],
    ["runtimeAssets", inputs.runtimeAssets],
  ];
  for (const [label, map] of maps) {
    for (const [path, digest] of Object.entries(map)) {
      if (!nonEmptyText(path) || !isSha256Digest(digest)) {
        reasons.push(`inputs.${label} contains missing or invalid digest for ${path || "<empty>"}`);
      }
    }
  }
}

function validateComparisonInputs(gate: string, cmp: ComparisonInputs, reasons: string[]): void {
  if (cmp.baseSha !== undefined && !nonEmptyText(cmp.baseSha)) {
    reasons.push("comparisonInputs.baseSha cannot be empty");
  }
  if (cmp.baselinePct !== undefined && !Number.isFinite(cmp.baselinePct)) {
    reasons.push("comparisonInputs.baselinePct must be finite");
  }
  if (cmp.proposedPct !== undefined && !Number.isFinite(cmp.proposedPct)) {
    reasons.push("comparisonInputs.proposedPct must be finite");
  }
  if (gate === "G5") {
    if (cmp.corpusScope !== "full-corpus") {
      reasons.push(`G5 requires full-corpus comparisonScope, got ${cmp.corpusScope}`);
    }
    if (!isSha256Digest(cmp.corpusFilesDigest)) {
      reasons.push("G5 requires valid full-corpus corpusFilesDigest");
    }
    if (!nonEmptyText(cmp.baselineDigest)) {
      reasons.push("G5 requires explicit baselineDigest (or 'none' when uninitialized)");
    }
    if (!nonEmptyText(cmp.baseSha)) {
      reasons.push("G5 requires comparisonInputs.baseSha");
    }
  }
}

export function validateKeyCompleteness(
  input: GateCacheKeyInput,
): { ok: true } | { ok: false; incomplete: true; reasons: string[] } {
  const reasons: string[] = [];
  if (!nonEmptyText(input.gate)) reasons.push("missing gate id");
  if (!nonEmptyText(input.target)) reasons.push("missing target id");
  if (input.argv.length === 0 || input.argv.some((arg) => !nonEmptyText(arg))) {
    reasons.push("argv must be a non-empty array of non-empty strings");
  }
  if (!nonEmptyText(input.os) || !nonEmptyText(input.arch)) reasons.push("missing os or arch");
  if (!isSha256Digest(input.policyHash)) reasons.push("missing valid policyHash");
  validateCheckerEntry("checkerIdentity", input.checkerIdentity, reasons);
  for (const [name, tool] of Object.entries(input.tools)) {
    validateCheckerEntry(`tools.${name}`, tool, reasons);
  }
  validateExecutionIdentity(input.executionIdentity, input.os, input.arch, reasons);
  validateRuntimeIdentity(input.runtimeIdentity, reasons);
  validateFileInputs(input.inputs, reasons);
  validateComparisonInputs(input.gate, input.comparisonInputs, reasons);
  return reasons.length === 0 ? { ok: true } : { ok: false, incomplete: true, reasons };
}

export function serializeCanonicalCacheKey(input: GateCacheKeyInput): string {
  const { profileApproved: _ignoredApproval, ...runtimePayload } = input.runtimeIdentity;
  const { complete: _ignoredComplete, incompleteReason: _ignoredReason, ...fileInputsPayload } = input.inputs;
  return canonicalJson({
    schema: CACHE_KEY_SCHEMA,
    gate: input.gate,
    target: input.target,
    argv: [...input.argv],
    checkerIdentity: input.checkerIdentity,
    tools: input.tools,
    policyHash: input.policyHash,
    executionIdentity: input.executionIdentity,
    runtimeIdentity: runtimePayload,
    os: input.os,
    arch: input.arch,
    env: filterAllowlistedEnv(input.env, input.envAllowlist),
    inputs: fileInputsPayload,
    comparisonInputs: input.comparisonInputs,
  });
}

export function computeGateCacheKey(
  input: GateCacheKeyInput,
): { ok: true; key: string; canonicalJson: string } | { ok: false; incomplete: true; reasons: string[] } {
  const completeness = validateKeyCompleteness(input);
  if (!completeness.ok) return completeness;
  const serialized = serializeCanonicalCacheKey(input);
  return { ok: true, key: hashBytes(serialized), canonicalJson: serialized };
}
