import { createHash } from "node:crypto";
import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { canonicalJson } from "../canonicalJson.ts";
import { asObject, nonEmptyText } from "../core/json.ts";

const MAX_SHIM_BYTES = 65_536;
const DEFAULT_MAX_PACKAGE_FILES = 3000;
const DEFAULT_MAX_WALK_STEPS = 10_000;
const HOMEBREW_DENO_BIN = "/opt/homebrew/bin/deno";

function sha256Of(data: Buffer | string): string {
  return `sha256-${createHash("sha256").update(data).digest("hex")}`;
}

function readRegularFileDigest(filePath: string): string | undefined {
  let bytes: Buffer | undefined;
  try {
    bytes = readFileSync(realpathSync(filePath));
  } catch {}
  return bytes ? sha256Of(bytes) : undefined;
}

export function resolveExecutableOnPath(toolName: string, env: Record<string, string | undefined>): string | undefined {
  const rawPath = nonEmptyText(env.PATH);
  if (!rawPath) return undefined;
  for (const dir of rawPath.split(delimiter)) {
    const cleanDir = dir.trim();
    if (!cleanDir) continue;
    const candidate = join(cleanDir, toolName);
    try {
      const real = realpathSync(candidate);
      if (statSync(real).isFile()) return real;
    } catch {}
  }
  return undefined;
}

export function resolveCheckerBinaryPath(options: {
  toolName: string;
  scanRoot: string;
  env: Record<string, string | undefined>;
  explicitPath?: string;
  homebrewDenoBin?: string;
  viaPnpmExec?: boolean;
}): string | undefined {
  if (options.explicitPath !== undefined) return options.explicitPath;
  if (options.toolName === "deno" && !options.viaPnpmExec) {
    const configured = nonEmptyText(options.env.SUPERMAN_DENO_BIN);
    if (configured) return configured;
    const brewBin = options.homebrewDenoBin ?? HOMEBREW_DENO_BIN;
    if (existsSync(brewBin)) return brewBin;
    return resolveExecutableOnPath("deno", options.env);
  }
  const localBin = join(options.scanRoot, "node_modules", ".bin", options.toolName);
  if (existsSync(localBin)) return localBin;
  return resolveExecutableOnPath(options.toolName, options.env);
}

function extractShimTargetPath(shimDir: string, scriptText: string): { isShim: boolean; target?: string } {
  const relMatch = /\$basedir(?:_abs)?\/(\.\.\/[^"'\s]+)/u.exec(scriptText);
  if (relMatch?.[1]) {
    return { isShim: true, target: resolve(shimDir, relMatch[1]) };
  }
  const commentMatch = /^#\s*cmd-shim-target=([^\n]+)/mu.exec(scriptText);
  if (commentMatch?.[1]) {
    return { isShim: true, target: resolve(shimDir, commentMatch[1].trim()) };
  }
  if (scriptText.includes("cmd-shim-target=") || scriptText.includes("$basedir_abs/")) {
    return { isShim: true };
  }
  return { isShim: false };
}

function resolveShimEntrypoint(
  binaryPath: string,
): { ok: true; entryPath: string; entryDigest: string; shimDigest?: string } | { ok: false; reason: string } {
  let realBin: string;
  let raw: Buffer;
  try {
    realBin = realpathSync(binaryPath);
    raw = readFileSync(realBin);
  } catch {
    return { ok: false, reason: `checker executable is missing or unreadable: ${binaryPath}` };
  }
  const binDigest = sha256Of(raw);
  if (raw.length <= MAX_SHIM_BYTES && raw.subarray(0, 2).equals(Buffer.from("#!"))) {
    const parsed = extractShimTargetPath(dirname(realBin), raw.subarray(0, MAX_SHIM_BYTES).toString("utf8"));
    if (parsed.isShim) {
      if (!parsed.target) {
        return { ok: false, reason: `checker cmd-shim target could not be parsed: ${binaryPath}` };
      }
      let realTarget: string;
      let targetBytes: Buffer;
      try {
        realTarget = realpathSync(parsed.target);
        targetBytes = readFileSync(realTarget);
      } catch {
        return { ok: false, reason: `checker cmd-shim target is missing or unreadable: ${parsed.target}` };
      }
      return {
        ok: true,
        entryPath: realTarget,
        entryDigest: sha256Of(targetBytes),
        ...(realTarget !== realBin ? { shimDigest: binDigest } : {}),
      };
    }
  }
  return { ok: true, entryPath: realBin, entryDigest: binDigest };
}

function findOwningPackage(realEntryPath: string): { pkgDir: string; pkgJson: Record<string, unknown> } | undefined {
  let cur = dirname(realEntryPath);
  for (let depth = 0; depth < 6; depth += 1) {
    if (basename(cur) === ".bin" || !cur.includes(`${sep}node_modules${sep}`)) return undefined;
    const pkgPath = join(cur, "package.json");
    if (lstatSync(pkgPath, { throwIfNoEntry: false })?.isFile()) {
      try {
        const parsed = asObject(JSON.parse(readFileSync(pkgPath, "utf8")));
        if (parsed && nonEmptyText(parsed.name)) {
          return { pkgDir: cur, pkgJson: parsed };
        }
      } catch {}
    }
    cur = dirname(cur);
  }
  return undefined;
}

export function hashDirectoryTreeBounded(
  rootDir: string,
  limits: { maxFiles?: number; maxWalkSteps?: number } = {},
): { ok: true; digest: string } | { ok: false; reason: string } {
  const maxFiles = limits.maxFiles ?? DEFAULT_MAX_PACKAGE_FILES;
  const maxWalkSteps = limits.maxWalkSteps ?? DEFAULT_MAX_WALK_STEPS;
  let realRoot: string;
  try {
    realRoot = realpathSync(rootDir);
  } catch {
    return { ok: false, reason: `checker package directory is unreadable: ${rootDir}` };
  }
  const hashes: Record<string, string> = {};
  let fileCount = 0;
  const queue: string[] = [realRoot];
  for (let i = 0; i < queue.length; i += 1) {
    if (i >= maxWalkSteps) {
      return { ok: false, reason: `checker package exceeds bounded directory walk (${maxWalkSteps})` };
    }
    const cur = queue[i] as string;
    let entries: Dirent[];
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return { ok: false, reason: `checker package directory is unreadable: ${cur}` };
    }
    for (const ent of entries) {
      if (ent.name === "node_modules") continue;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        queue.push(full);
        continue;
      }
      let realTarget: string;
      try {
        realTarget = realpathSync(full);
      } catch {
        return { ok: false, reason: `checker package contains unreadable entry: ${full}` };
      }
      if (!realTarget.startsWith(`${realRoot}${sep}`)) {
        return { ok: false, reason: `checker package symlink escapes package root: ${full}` };
      }
      if (statSync(realTarget).isFile()) {
        fileCount += 1;
        if (fileCount > maxFiles) {
          return { ok: false, reason: `checker package exceeds maximum file count (${maxFiles})` };
        }
        try {
          hashes[relative(realRoot, full)] = sha256Of(readFileSync(realTarget));
        } catch {
          return { ok: false, reason: `checker package file is unreadable: ${realTarget}` };
        }
      }
    }
  }
  return { ok: true, digest: sha256Of(canonicalJson(hashes)) };
}

function hashInstalledOptionalPackages(
  pkgDir: string,
  pkgJson: Record<string, unknown>,
  limits?: { maxFiles?: number; maxWalkSteps?: number },
): { ok: true; digests: Record<string, string> } | { ok: false; reason: string } {
  const optDeps = asObject(pkgJson.optionalDependencies);
  if (!optDeps) return { ok: true, digests: {} };
  const digests: Record<string, string> = {};
  for (const depName of Object.keys(optDeps)) {
    const candidates = [
      join(pkgDir, "node_modules", depName),
      resolve(pkgDir, "..", depName),
      resolve(pkgDir, "..", "..", depName),
    ];
    let foundDir: string | undefined;
    for (const cand of candidates) {
      try {
        const pjStat = lstatSync(join(cand, "package.json"), { throwIfNoEntry: false });
        if (pjStat?.isFile()) {
          foundDir = realpathSync(cand);
          break;
        }
      } catch {
        return { ok: false, reason: `checker optional package is unreadable: ${cand}` };
      }
    }
    if (!foundDir) continue;
    const hashed = hashDirectoryTreeBounded(foundDir, limits);
    if (!hashed.ok) return hashed;
    digests[depName] = hashed.digest;
  }
  return { ok: true, digests };
}

export function hashCheckerBinaryImplementation(options: {
  name: string;
  binaryPath: string;
  env?: Record<string, string | undefined>;
  limits?: { maxFiles?: number; maxWalkSteps?: number };
}): { ok: true; contentDigest: string } | { ok: false; reason: string } {
  const resolved = resolveShimEntrypoint(options.binaryPath);
  if (!resolved.ok) return resolved;
  let envBinaryDigest: string | undefined;
  if (options.name === "biome") {
    const biomeOverride = nonEmptyText(options.env?.BIOME_BINARY);
    if (biomeOverride) {
      envBinaryDigest = readRegularFileDigest(biomeOverride);
      if (!envBinaryDigest) {
        return { ok: false, reason: `BIOME_BINARY override is unreadable: ${biomeOverride}` };
      }
    }
  }
  const pkg = findOwningPackage(resolved.entryPath);
  if (!pkg && !resolved.shimDigest && !envBinaryDigest) {
    return { ok: true, contentDigest: resolved.entryDigest };
  }
  let packageDigest: string | undefined;
  let optionalPackages: Record<string, string> | undefined;
  if (pkg) {
    const pkgHashed = hashDirectoryTreeBounded(pkg.pkgDir, options.limits);
    if (!pkgHashed.ok) return pkgHashed;
    packageDigest = pkgHashed.digest;
    const optHashed = hashInstalledOptionalPackages(pkg.pkgDir, pkg.pkgJson, options.limits);
    if (!optHashed.ok) return optHashed;
    optionalPackages = optHashed.digests;
  }
  const combined = sha256Of(
    canonicalJson({
      ...(resolved.shimDigest ? { shimDigest: resolved.shimDigest } : {}),
      entryDigest: resolved.entryDigest,
      ...(packageDigest ? { packageDigest } : {}),
      ...(optionalPackages ? { optionalPackages } : {}),
      ...(envBinaryDigest ? { envBinaryDigest } : {}),
    }),
  );
  return { ok: true, contentDigest: combined };
}
