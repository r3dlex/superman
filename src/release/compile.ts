// Strict compile driver for all three documented release targets
// (darwin-arm64, linux-x64, linux-arm64). Verifies exact compiler and target
// denort digests before spawning via src/exec.ts, neutralizes compile startup
// controls with env -i, forbids compile-time downloads, and rejects embedded
// dev packages or uncontrolled overrides.
import { mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { type ExecHost, runOwned } from "../exec.ts";
import { SCHEMA_NAMES } from "../schema.ts";
import { inspectDirectoryRoot, inspectOptionalRegularFile, sortedRecord } from "../skills-policy.ts";
import { isAllowlistedBundlePath } from "./assemble.ts";
import { failPolicy, hasControlChars, sha256Hex } from "./common.ts";
import { auditCompileImportGraph } from "./import-audit.ts";
import {
  assertNoForbiddenFlags,
  buildEnvILaunchArgv,
  buildNeutralizedEnv,
  type LoadedReleasePolicy,
  type ReleasePlatform,
} from "./manifest.ts";

export { auditCompileImportGraph } from "./import-audit.ts";

const DEFAULT_COMPILE_TIMEOUT_MS = 180_000;
const ANSI_SGR = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "gu");
const FORBIDDEN_SCHEME_PATTERN = /\b(?:npm:|jsr:|https?:\/\/|data:|blob:)/iu;
const FORBIDDEN_DEV_TOOLS = ["vitest", "stryker", "biome", "tsrs", "knip", "jscpd"] as const;
const BANNER_PREFIXES = ["Check ", "Compile ", "Emit ", "Files:", "Size:", "Metadata:", "Remote modules:"] as const;
const SIZE_SUFFIX = /\s*\([0-9.]+\s*[KMGT]?B\)$/iu;
const TREE_LINE = /^((?:│ | {2})*)[├└]─+(┬)? (.+)/u;
const ROOT_TREE_BRANCH = /^[├└]/u;

function isBannerLine(trimmed: string): boolean {
  return BANNER_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function isPermittedEmbeddedDir(
  dirPath: string,
  policy: LoadedReleasePolicy,
  overlaySkills: readonly string[],
  allowSkillsRoot: boolean,
): boolean {
  const lower = dirPath.toLowerCase();
  if (FORBIDDEN_DEV_TOOLS.some((tool) => lower.includes(tool))) return false;
  if (dirPath === "schema" || dirPath === "src") return true;
  if (dirPath.startsWith("src/")) return isAllowlistedBundlePath(`${dirPath}/_.ts`, "source", policy, overlaySkills);
  if (dirPath === "skills") return allowSkillsRoot;
  return isAllowlistedBundlePath(`${dirPath}/_.md`, "source", policy, overlaySkills);
}

function isPermittedEmbeddedEntry(
  assetPath: string,
  policy: LoadedReleasePolicy,
  overlaySkills: readonly string[],
): boolean {
  if (assetPath === "schema") return true;
  if (assetPath.endsWith("/*")) {
    return isPermittedEmbeddedDir(assetPath.slice(0, -2), policy, overlaySkills, false);
  }
  return isAllowlistedBundlePath(assetPath, "source", policy, overlaySkills);
}

export type CompileTargetInput = {
  policy: LoadedReleasePolicy;
  platform: ReleasePlatform;
  sourceRoot: string;
  outputBinaryPath: string;
  denoBin: string;
  denortBin: string;
  denoZipPath?: string;
  denortZipPath?: string;
  denoDir: string;
  callerEnv?: Record<string, string | undefined>;
  host?: ExecHost;
  timeoutMs?: number;
  extraFlags?: readonly string[];
};

export type CompileInvocationPlan = {
  platform: ReleasePlatform;
  denoTarget: string;
  sourceRoot: string;
  outputBinaryPath: string;
  compilerDenoSha256: string;
  denortZipSha256: string | null;
  denortZipVerified: boolean;
  denortBinarySha256: string;
  neutralizedEnv: Record<string, string>;
  compileArgv: string[];
  launchArgv: string[];
  capabilityProfile: string;
  embeddedSchemaDigests: Record<string, string>;
  auditedModules: string[];
};

export type CompiledBinaryRecord = {
  platform: ReleasePlatform;
  denoTarget: string;
  binaryPath: string;
  binarySha256: string;
  binaryBytes: number;
  compilerDenoSha256: string;
  denortZipSha256: string | null;
  denortZipVerified: boolean;
  denortBinarySha256: string;
  compileArgv: string[];
  capabilityProfile: string;
  embeddedSchemaDigests: Record<string, string>;
  auditedModules: string[];
  embeddedFilesReport: string[];
  byteReproducibilityClaimed: false;
};

function readVerifiedBinaryDigest(
  filePath: string,
  expectedSha256: string,
  label: string,
): { path: string; sha256: string } {
  let resolvedPath: string;
  try {
    resolvedPath = realpathSync(filePath);
    if (!statSync(resolvedPath).isFile()) failPolicy(`${label} is not a regular file: ${filePath}`);
  } catch (error) {
    if (error instanceof Error && error.name === "ReleasePolicyError") throw error;
    failPolicy(`${label} is missing or unreadable: ${filePath}`, 2);
  }
  const actual = sha256Hex(readFileSync(resolvedPath));
  if (actual !== expectedSha256) {
    failPolicy(`${label} sha256 mismatch: got ${actual}, expected ${expectedSha256}`);
  }
  return { path: resolvedPath, sha256: actual };
}

function readSourceSchemaDigests(sourceRoot: string): Record<string, string> {
  const digests: Record<string, string> = {};
  for (const name of SCHEMA_NAMES) {
    const rel = `schema/${name}.v1.json`;
    const full = join(sourceRoot, rel);
    const state = inspectOptionalRegularFile(full, rel);
    if (state.state !== "file") {
      failPolicy(state.state === "invalid" ? state.issue : `compile source is missing required schema: ${rel}`);
    }
    digests[rel] = sha256Hex(readFileSync(full));
  }
  return sortedRecord(digests);
}

export function validateCompileFlags(
  flags: readonly string[],
  policy: LoadedReleasePolicy,
  expectedDenoTarget?: string,
): void {
  const recipe = policy.manifest.compileRecipe;
  assertNoForbiddenFlags(flags, recipe.capabilities.forbiddenFlags);
  const bin = flags[0];
  if (!bin || bin.startsWith("-") || hasControlChars(bin)) {
    failPolicy(`invalid compile binary path: ${String(bin)}`);
  }
  if (flags[1] !== "compile") {
    failPolicy(`compile argv must invoke exact "compile" subcommand, got ${String(flags[1])}`);
  }
  const lastIndex = flags.length - 1;
  if (flags[lastIndex] !== recipe.entrypoint) {
    failPolicy(`compile argv entrypoint must be ${recipe.entrypoint}, got ${String(flags[lastIndex])}`);
  }
  const allowedFlagTokens = new Set([
    ...recipe.isolationFlags,
    ...recipe.capabilities.permissionFlags,
    "--cached-only",
    "--include",
    recipe.targetFlag,
    "--output",
  ]);
  for (const required of recipe.isolationFlags) {
    if (!flags.includes(required)) failPolicy(`compile argv is missing required isolation flag: ${required}`);
  }
  for (const perm of recipe.capabilities.permissionFlags) {
    if (!flags.includes(perm)) failPolicy(`compile argv is missing required capability flag: ${perm}`);
  }
  if (!flags.includes("--cached-only")) {
    failPolicy("compile argv must include --cached-only to prevent compile-time downloads");
  }
  const includes: string[] = [];
  const targets: string[] = [];
  const outputs: string[] = [];
  const seenSingletonFlags = new Set<string>();
  const valueIndices = new Set<number>();
  for (const [index, token] of flags.entries()) {
    if (index < 2 || index === lastIndex || valueIndices.has(index)) continue;
    if (!token.startsWith("-")) {
      failPolicy(`unexpected positional argument in compile argv: ${token}`);
    }
    if (!allowedFlagTokens.has(token)) {
      failPolicy(`unapproved compile flag rejected by release policy: ${token}`);
    }
    if (token === "--include") {
      const value = index + 1 < lastIndex ? flags[index + 1] : undefined;
      if (!recipe.include.includes(value ?? "")) {
        failPolicy(`compile argv has unapproved --include value: ${String(value)}`);
      }
      const included = value as string;
      if (includes.includes(included)) failPolicy(`duplicate --include value in compile argv: ${included}`);
      includes.push(included);
      valueIndices.add(index + 1);
    } else if (token === recipe.targetFlag) {
      const value = index + 1 < lastIndex ? flags[index + 1] : undefined;
      if (!value || value.startsWith("-")) failPolicy(`compile argv is missing value for ${recipe.targetFlag}`);
      targets.push(value);
      valueIndices.add(index + 1);
    } else if (token === "--output") {
      const value = index + 1 < lastIndex ? flags[index + 1] : undefined;
      if (!value || value.startsWith("-")) failPolicy("compile argv is missing value for --output");
      if (hasControlChars(value)) failPolicy(`unsafe --output path in compile argv: ${value}`);
      outputs.push(value);
      valueIndices.add(index + 1);
    } else {
      if (seenSingletonFlags.has(token)) failPolicy(`duplicate compile flag rejected: ${token}`);
      seenSingletonFlags.add(token);
    }
  }
  for (const reqInclude of recipe.include) {
    if (!includes.includes(reqInclude)) failPolicy(`compile argv must include --include ${reqInclude}`);
  }
  if (outputs.length !== 1) failPolicy("compile argv must pass exact --output <path>");
  if (expectedDenoTarget) {
    if (targets.length !== 1 || targets[0] !== expectedDenoTarget) {
      failPolicy(`compile argv must pass exact ${recipe.targetFlag} ${expectedDenoTarget}`);
    }
  } else {
    if (targets.length !== 1) failPolicy(`compile argv must pass exact ${recipe.targetFlag} <target>`);
    const validTargets = new Set(policy.manifest.targets.map((t) => t.denoTarget));
    if (!validTargets.has(targets[0] as string)) {
      failPolicy(`unapproved ${recipe.targetFlag} value in compile argv: ${String(targets[0])}`);
    }
  }
}

export function inspectEmbeddedCompileReport(
  output: string,
  policy: LoadedReleasePolicy,
  overlaySkills: readonly string[] = policy.manifest.allowlist.overlaySkills.currentNames,
): { ok: boolean; lines: string[]; violations: string[] } {
  const cleanLines = output
    .split(/\r?\n/u)
    .map((line) => line.replace(ANSI_SGR, "").trimEnd())
    .filter((line) => line.length > 0);
  const lines = cleanLines.map((line) => line.trim());
  const violations: string[] = [];
  let expectTreeRoot = false;
  const dirStack: string[] = [];

  for (const [idx, clean] of cleanLines.entries()) {
    const trimmed = clean.trim();
    if (FORBIDDEN_SCHEME_PATTERN.test(trimmed)) {
      violations.push(`forbidden remote or package reference in compile output: ${trimmed}`);
      continue;
    }
    if (trimmed === "Embedded Files") {
      expectTreeRoot = true;
      dirStack.length = 0;
      continue;
    }
    if (isBannerLine(trimmed)) {
      expectTreeRoot = false;
      dirStack.length = 0;
      continue;
    }
    const treeMatch = TREE_LINE.exec(clean);
    if (treeMatch) {
      expectTreeRoot = false;
      const depth = (treeMatch[1] as string).length / 2;
      const isDirNode = treeMatch[2] === "┬";
      const entryName = (treeMatch[3] as string).replace(SIZE_SUFFIX, "");
      dirStack.length = Math.min(dirStack.length, depth);
      const fullPath = dirStack.length > 0 ? `${dirStack.join("/")}/${entryName}` : entryName;
      if (isDirNode) {
        dirStack.push(entryName);
        if (!isPermittedEmbeddedDir(fullPath, policy, overlaySkills, true)) {
          violations.push(`forbidden embedded directory in compile output: ${fullPath}`);
        }
      } else if (!isPermittedEmbeddedEntry(fullPath, policy, overlaySkills)) {
        violations.push(`forbidden embedded module or dev package in compile output: ${fullPath}`);
      }
      continue;
    }
    if (
      expectTreeRoot &&
      !trimmed.includes("/") &&
      !SIZE_SUFFIX.test(trimmed) &&
      ROOT_TREE_BRANCH.test(cleanLines[idx + 1] ?? "")
    ) {
      expectTreeRoot = false;
      continue;
    }
    const assetPath = trimmed.replace(SIZE_SUFFIX, "");
    if (!isPermittedEmbeddedEntry(assetPath, policy, overlaySkills)) {
      violations.push(`forbidden embedded module or dev package in compile output: ${trimmed}`);
    }
  }
  return { ok: violations.length === 0, lines, violations };
}

export function buildCompileInvocationPlan(input: CompileTargetInput): CompileInvocationPlan {
  const target = input.policy.targetsByPlatform[input.platform];
  if (!target) failPolicy(`unsupported compile target platform: ${String(input.platform)}`);
  if (input.extraFlags && input.extraFlags.length > 0) {
    assertNoForbiddenFlags(input.extraFlags, input.policy.manifest.compileRecipe.capabilities.forbiddenFlags);
    failPolicy(`uncontrolled compile flag override is forbidden: ${input.extraFlags.join(" ")}`);
  }

  const sourceRoot = resolve(input.sourceRoot);
  const recipe = input.policy.manifest.compileRecipe;
  const entryState = inspectOptionalRegularFile(join(sourceRoot, recipe.entrypoint), recipe.entrypoint);
  if (entryState.state !== "file") {
    failPolicy(entryState.state === "invalid" ? entryState.issue : `compile entrypoint missing: ${recipe.entrypoint}`);
  }
  const auditedModules = auditCompileImportGraph(sourceRoot, recipe.entrypoint);
  const embeddedSchemaDigests = readSourceSchemaDigests(sourceRoot);

  const verifiedDeno = readVerifiedBinaryDigest(
    input.denoBin,
    target.deno.binarySha256,
    `compiler deno (${input.platform})`,
  );
  if (input.denoZipPath) {
    readVerifiedBinaryDigest(input.denoZipPath, target.deno.sha256, `compiler deno zip (${input.platform})`);
  }
  const verifiedDenort = readVerifiedBinaryDigest(
    input.denortBin,
    target.denort.binarySha256,
    `target denort (${input.platform})`,
  );
  const verifiedDenortZip = input.denortZipPath
    ? readVerifiedBinaryDigest(input.denortZipPath, target.denort.sha256, `target denort zip (${input.platform})`)
    : undefined;

  if (hasControlChars(input.outputBinaryPath) || hasControlChars(input.denoDir)) {
    failPolicy("outputBinaryPath and denoDir must not contain control characters");
  }
  const outputBinaryPath = resolve(input.outputBinaryPath);
  const relTop = relative(sourceRoot, outputBinaryPath).replaceAll("\\", "/").split("/")[0];
  if (relTop === "src" || relTop === "schema" || relTop === "skills") {
    failPolicy(`outputBinaryPath must not write inside source tree: ${outputBinaryPath}`);
  }
  const preOutState = inspectOptionalRegularFile(outputBinaryPath, outputBinaryPath);
  if (preOutState.state === "invalid") failPolicy(preOutState.issue);
  const denoDir = resolve(input.denoDir);
  const denoDirState = inspectDirectoryRoot(denoDir, "denoDir");
  if (denoDirState.state === "invalid") failPolicy(denoDirState.issue);
  const neutralizedEnv = buildNeutralizedEnv(recipe.startupNeutralization, input.callerEnv ?? process.env, {
    DENO_DIR: denoDir,
    [recipe.denortEnvVar]: verifiedDenort.path,
  });

  const includeArgs = recipe.include.flatMap((item) => ["--include", item]);
  const compileArgv = [
    verifiedDeno.path,
    "compile",
    ...recipe.isolationFlags,
    "--cached-only",
    recipe.targetFlag,
    target.denoTarget,
    ...includeArgs,
    ...recipe.capabilities.permissionFlags,
    "--output",
    outputBinaryPath,
    recipe.entrypoint,
  ];
  validateCompileFlags(compileArgv, input.policy, target.denoTarget);
  const launchArgv = buildEnvILaunchArgv(recipe.startupNeutralization, neutralizedEnv, compileArgv);

  return {
    platform: input.platform,
    denoTarget: target.denoTarget,
    sourceRoot,
    outputBinaryPath,
    compilerDenoSha256: verifiedDeno.sha256,
    denortZipSha256: verifiedDenortZip ? verifiedDenortZip.sha256 : null,
    denortZipVerified: Boolean(verifiedDenortZip),
    denortBinarySha256: verifiedDenort.sha256,
    neutralizedEnv,
    compileArgv,
    launchArgv,
    capabilityProfile: recipe.capabilities.profileRef,
    embeddedSchemaDigests,
    auditedModules,
  };
}

export async function compileReleaseBinary(input: CompileTargetInput): Promise<CompiledBinaryRecord> {
  const plan = buildCompileInvocationPlan(input);
  const { timeoutMs = DEFAULT_COMPILE_TIMEOUT_MS } = input;
  const versionArgv = buildEnvILaunchArgv(
    input.policy.manifest.compileRecipe.startupNeutralization,
    plan.neutralizedEnv,
    [plan.compileArgv[0] as string, "--version"],
  );
  const versionProbe = await runOwned(
    versionArgv,
    { cwd: plan.sourceRoot, env: plan.neutralizedEnv, timeoutMs },
    input.host,
  );
  if (versionProbe.error || versionProbe.status !== 0) {
    failPolicy(`compiler version probe failed: ${versionProbe.error?.message ?? versionProbe.stderr.trim()}`, 2);
  }
  const observedVersion = /^deno\s+(\S+)/mu.exec(versionProbe.stdout)?.[1];
  if (observedVersion !== input.policy.manifest.toolchain.deno.version) {
    failPolicy(
      `compiler version mismatch: got ${String(observedVersion)}, expected ${input.policy.manifest.toolchain.deno.version}`,
    );
  }

  mkdirSync(dirname(plan.outputBinaryPath), { recursive: true });
  const compiled = await runOwned(
    plan.launchArgv,
    { cwd: plan.sourceRoot, env: plan.neutralizedEnv, timeoutMs },
    input.host,
  );
  if (compiled.error || compiled.status !== 0) {
    failPolicy(`compile failed for ${plan.platform}: ${compiled.error?.message ?? compiled.stderr.trim()}`, 2);
  }

  const report = inspectEmbeddedCompileReport(`${compiled.stdout}\n${compiled.stderr}`, input.policy);
  if (!report.ok) failPolicy(report.violations.join("\n"));
  if (!report.lines.includes("Embedded Files") || !report.lines.some((line) => /\bschema\b/u.test(line))) {
    failPolicy("compile output is missing Embedded Files / schema embedding report");
  }

  const outState = inspectOptionalRegularFile(plan.outputBinaryPath, plan.outputBinaryPath);
  if (outState.state !== "file") {
    failPolicy(
      outState.state === "invalid" ? outState.issue : `compiled binary missing after compile: ${plan.outputBinaryPath}`,
    );
  }
  const binaryBytes = readFileSync(plan.outputBinaryPath);
  if (!binaryBytes.length) failPolicy(`compiled binary is empty: ${plan.outputBinaryPath}`);

  return {
    platform: plan.platform,
    denoTarget: plan.denoTarget,
    binaryPath: plan.outputBinaryPath,
    binarySha256: sha256Hex(binaryBytes),
    binaryBytes: binaryBytes.length,
    compilerDenoSha256: plan.compilerDenoSha256,
    denortZipSha256: plan.denortZipSha256,
    denortZipVerified: plan.denortZipVerified,
    denortBinarySha256: plan.denortBinarySha256,
    compileArgv: plan.compileArgv,
    capabilityProfile: plan.capabilityProfile,
    embeddedSchemaDigests: plan.embeddedSchemaDigests,
    auditedModules: plan.auditedModules,
    embeddedFilesReport: report.lines,
    byteReproducibilityClaimed: false,
  };
}
