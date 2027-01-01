import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { asObject, nonEmptyText } from "../core/json.ts";

const TRIVY_LOCK_ECOSYSTEMS = new Map<string, string>([
  ["pnpm-lock.yaml", "npm"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
  ["yarn.lock", "npm"],
  ["bun.lock", "npm"],
  ["bun.lockb", "npm"],
  ["Cargo.lock", "rust"],
  ["go.mod", "go"],
  ["go.sum", "go"],
  ["mix.lock", "elixir"],
  ["rebar.lock", "erlang"],
  ["poetry.lock", "python"],
  ["Pipfile.lock", "python"],
  ["uv.lock", "python"],
  ["composer.lock", "php"],
  ["Gemfile.lock", "ruby"],
  ["gems.locked", "ruby"],
  ["gradle.lockfile", "gradle"],
  ["pom.xml", "maven"],
  ["packages.lock.json", "dotnet"],
  ["Package.resolved", "swift"],
  ["pubspec.lock", "dart"],
  ["conan.lock", "cpp"],
  ["stack.yaml.lock", "haskell-stack"],
  ["cabal.project.freeze", "haskell-cabal"],
]);

const MANIFEST_ECOSYSTEMS = new Map<string, string>([
  ["package.json", "npm"],
  ["Cargo.toml", "rust"],
  ["pyproject.toml", "python"],
  ["Pipfile", "python"],
  ["setup.py", "python"],
  ["setup.cfg", "python"],
  ["tox.ini", "python"],
  ["Gemfile", "ruby"],
  ["gems.rb", "ruby"],
  ["composer.json", "php"],
  ["mix.exs", "elixir"],
  ["rebar.config", "erlang"],
  ["build.gradle", "gradle"],
  ["build.gradle.kts", "gradle"],
  ["Package.swift", "swift"],
  ["pubspec.yaml", "dart"],
  ["conanfile.txt", "cpp"],
  ["conanfile.py", "cpp"],
  ["vcpkg.json", "vcpkg"],
  ["stack.yaml", "haskell-stack"],
  ["cabal.project", "haskell-cabal"],
  ["Podfile", "cocoapods"],
  ["deps.edn", "clojure"],
  ["project.clj", "clojure"],
  ["Project.toml", "julia"],
  ["flake.nix", "nix"],
  ["DESCRIPTION", "r"],
  ["packages.config", "dotnet"],
  ["paket.dependencies", "dotnet-paket"],
]);

const UNSUPPORTED_LOCKFILES = new Set(["Podfile.lock", "Manifest.toml", "flake.lock", "paket.lock"]);

const DENO_DEPENDENCY_FILES = new Set(["deno.lock", "deno.json", "deno.jsonc", "import_map.json", "import-map.json"]);

export type G11DependencyClassification =
  | { mode: "trivy-full" }
  | { mode: "unbacked-manifest"; file: string }
  | { mode: "unsupported-lockfile"; file: string }
  | { mode: "deno-fallback" }
  | { mode: "absence-only" };

type DependencyScan = {
  locks: Array<{ rel: string; dir: string; ecosystem: string }>;
  manifests: Array<{ rel: string; dir: string; ecosystem: string }>;
  unsupportedLocks: Array<{ rel: string }>;
  denoFiles: Array<{ rel: string; name: string }>;
};

function trivyLockEcosystem(name: string): string | undefined {
  const ecosystem = TRIVY_LOCK_ECOSYSTEMS.get(name);
  if (ecosystem) return ecosystem;
  return /^requirements(?:[-_.].*)?\.txt$/u.test(name) ? "python" : undefined;
}

function manifestEcosystem(name: string): string | undefined {
  const ecosystem = MANIFEST_ECOSYSTEMS.get(name);
  if (ecosystem) return ecosystem;
  if (/\.(?:cs|fs|vb)proj$/u.test(name)) return "dotnet";
  if (/\.cabal$/u.test(name)) return "haskell-cabal";
  if (/\.rockspec$/u.test(name)) return "lua";
  return undefined;
}

function walkDependencyFiles(dir: string, relPrefix: string, scan: DependencyScan): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (DENO_DEPENDENCY_FILES.has(entry.name)) scan.denoFiles.push({ rel, name: entry.name });
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      walkDependencyFiles(join(dir, entry.name), rel, scan);
      continue;
    }
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const lockEcosystem = trivyLockEcosystem(entry.name);
    if (lockEcosystem) {
      scan.locks.push({ rel, dir: relPrefix, ecosystem: lockEcosystem });
      continue;
    }
    if (UNSUPPORTED_LOCKFILES.has(entry.name)) {
      scan.unsupportedLocks.push({ rel });
      continue;
    }
    const ecosystem = manifestEcosystem(entry.name);
    if (ecosystem) {
      scan.manifests.push({ rel, dir: relPrefix, ecosystem });
      continue;
    }
    if (DENO_DEPENDENCY_FILES.has(entry.name)) scan.denoFiles.push({ rel, name: entry.name });
  }
}

function collectDependencyFiles(scanRoot: string): DependencyScan {
  const scan: DependencyScan = { locks: [], manifests: [], unsupportedLocks: [], denoFiles: [] };
  walkDependencyFiles(scanRoot, "", scan);
  return scan;
}

function isSameOrAncestorDir(ancestor: string, dir: string): boolean {
  return ancestor === "" || dir === ancestor || dir.startsWith(`${ancestor}/`);
}

function isStrictAncestorDir(ancestor: string, dir: string): boolean {
  return ancestor !== dir && isSameOrAncestorDir(ancestor, dir);
}

export function classifyG11DependencyEvidence(scanRoot: string): G11DependencyClassification {
  const scan = collectDependencyFiles(scanRoot);
  const unbacked = scan.manifests
    .slice()
    .sort((a, b) => a.rel.localeCompare(b.rel))
    .find((manifest) => {
      const backed = scan.locks.some(
        (lock) => lock.ecosystem === manifest.ecosystem && isSameOrAncestorDir(lock.dir, manifest.dir),
      );
      if (backed) return false;
      const underLockedWorkspaceRoot = scan.locks.some((lock) => isStrictAncestorDir(lock.dir, manifest.dir));
      return (
        scan.locks.length === 0 ||
        manifest.dir === "" ||
        scan.locks.some((lock) => lock.dir === manifest.dir) ||
        !underLockedWorkspaceRoot
      );
    });
  if (unbacked) return { mode: "unbacked-manifest", file: unbacked.rel };
  if (scan.locks.length > 0) return { mode: "trivy-full" };
  const unsupportedLock = scan.unsupportedLocks[0];
  if (unsupportedLock) return { mode: "unsupported-lockfile", file: unsupportedLock.rel };
  if (scan.denoFiles.length > 0) return { mode: "deno-fallback" };
  return { mode: "absence-only" };
}

function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;
  let previous = "";
  for (const ch of text) {
    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += ch;
      }
      previous = "";
      continue;
    }
    if (inBlockComment) {
      if (previous === "*" && ch === "/") {
        inBlockComment = false;
        previous = "";
        continue;
      }
      previous = ch;
      continue;
    }
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      previous = "";
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      previous = "";
      continue;
    }
    if (previous === "/" && ch === "/") {
      inLineComment = true;
      out = out.slice(0, -1);
      previous = "";
      continue;
    }
    if (previous === "/" && ch === "*") {
      inBlockComment = true;
      out = out.slice(0, -1);
      previous = "";
      continue;
    }
    out += ch;
    previous = ch;
  }
  return out.replace(/,\s*([}\]])/gu, "$1");
}

function collectManifestTargets(obj: Record<string, unknown>, out: string[]): void {
  const imports = asObject(obj.imports);
  if (imports) {
    for (const value of Object.values(imports)) {
      const target = nonEmptyText(value);
      if (target) out.push(target);
    }
  }
  const scopes = asObject(obj.scopes);
  if (scopes) {
    for (const scopeVal of Object.values(scopes)) {
      const map = asObject(scopeVal);
      if (!map) continue;
      for (const value of Object.values(map)) {
        const target = nonEmptyText(value);
        if (target) out.push(target);
      }
    }
  }
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!sameJson(a[index], b[index])) return false;
    }
    return true;
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord).sort();
  const bKeys = Object.keys(bRecord).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let index = 0; index < aKeys.length; index += 1) {
    const key = aKeys[index] as string;
    if (key !== bKeys[index]) return false;
    if (!sameJson(aRecord[key], bRecord[key])) return false;
  }
  return true;
}

type LockSection = { value: Record<string, unknown> | undefined; conflict: boolean; malformed: boolean };
type LockSectionEvidence = {
  top: Record<string, unknown> | undefined;
  nested: Record<string, unknown> | undefined;
  malformed: boolean;
};

function lockSectionEvidence(
  parsed: Record<string, unknown>,
  packages: Record<string, unknown> | undefined,
  key: string,
): LockSectionEvidence {
  const topRaw = parsed[key];
  const nestedRaw = packages?.[key];
  const top = topRaw === undefined ? undefined : asObject(topRaw);
  const nested = nestedRaw === undefined ? undefined : asObject(nestedRaw);
  return {
    top,
    nested,
    malformed: (topRaw !== undefined && top === undefined) || (nestedRaw !== undefined && nested === undefined),
  };
}

function resolveLockSection(
  parsed: Record<string, unknown>,
  packages: Record<string, unknown> | undefined,
  key: string,
): LockSection {
  const { top, nested, malformed } = lockSectionEvidence(parsed, packages, key);
  if (malformed) return { value: undefined, conflict: false, malformed: true };
  if (top && nested) {
    return sameJson(top, nested)
      ? { value: top, conflict: false, malformed: false }
      : { value: undefined, conflict: true, malformed: false };
  }
  return { value: top ?? nested, conflict: false, malformed: false };
}

function unsupportedLockSection(
  parsed: Record<string, unknown>,
  packages: Record<string, unknown> | undefined,
): string | undefined {
  for (const key of ["jsr", "remote", "redirects"] as const) {
    const { top, nested, malformed } = lockSectionEvidence(parsed, packages, key);
    if (malformed) return key;
    if (top && Object.keys(top).length > 0) return key;
    if (nested && Object.keys(nested).length > 0) return key;
  }
  for (const section of [asObject(parsed.specifiers), asObject(packages?.specifiers)]) {
    if (!section) continue;
    for (const specifier of Object.keys(section)) {
      if (!specifier.startsWith("npm:")) return `specifier ${specifier}`;
    }
  }
  return undefined;
}

function validateDenoManifest(
  manifestPath: string,
  rel: string,
  lockSpecifiers: Record<string, unknown>,
): { ok: true } | { ok: false; reason: string } {
  if (!existsSync(manifestPath)) return { ok: false, reason: `G11: ${rel} must be a regular file` };
  const stat = lstatSync(manifestPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { ok: false, reason: `G11: ${rel} must be a regular file` };
  }
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asObject(JSON.parse(stripJsonc(readFileSync(manifestPath, "utf8"))));
  } catch {
    return { ok: false, reason: `G11: ${rel} is not valid JSON` };
  }
  if (!parsed) return { ok: false, reason: `G11: ${rel} must be a JSON object` };
  if (parsed.importMap !== undefined) {
    return { ok: false, reason: `G11: ${rel} importMap cannot be audited by deno audit` };
  }
  const targets: string[] = [];
  collectManifestTargets(parsed, targets);
  for (const target of targets) {
    if (!target.startsWith("npm:")) {
      return { ok: false, reason: `G11: ${rel} contains unsupported non-npm dependency ${target}` };
    }
    if (!(target in lockSpecifiers)) {
      return { ok: false, reason: `G11: deno.lock is out of date with ${rel} (missing specifier ${target})` };
    }
  }
  return { ok: true };
}

export function preflightDenoAudit(
  scanRoot: string,
): { ok: true; auditedPackages: number } | { ok: false; reason: string } {
  const lockPath = join(scanRoot, "deno.lock");
  if (!existsSync(lockPath)) {
    return { ok: false, reason: "G11: deno fallback dependency audit requires a regular non-empty deno.lock" };
  }
  const stat = lstatSync(lockPath);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
    return { ok: false, reason: "G11: deno.lock must be a regular non-empty file" };
  }
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asObject(JSON.parse(readFileSync(lockPath, "utf8")));
  } catch {
    return { ok: false, reason: "G11: deno.lock is not valid JSON" };
  }
  if (!parsed) return { ok: false, reason: "G11: deno.lock must be a JSON object" };
  const packages = asObject(parsed.packages);
  const unsupported = unsupportedLockSection(parsed, packages);
  if (unsupported) {
    return { ok: false, reason: `G11: deno.lock contains unsupported non-npm dependencies (${unsupported})` };
  }
  const specifiersSection = resolveLockSection(parsed, packages, "specifiers");
  if (specifiersSection.malformed) {
    return { ok: false, reason: "G11: deno.lock specifiers section must be an object" };
  }
  if (specifiersSection.conflict) {
    return { ok: false, reason: "G11: deno.lock has conflicting top-level and packages.specifiers sections" };
  }
  const specifiers = specifiersSection.value ?? {};
  const npmSection = resolveLockSection(parsed, packages, "npm");
  if (npmSection.malformed) {
    return { ok: false, reason: "G11: deno.lock npm section must be an object" };
  }
  if (npmSection.conflict) {
    return { ok: false, reason: "G11: deno.lock has conflicting top-level and packages.npm sections" };
  }
  const auditedPackages = Object.keys(npmSection.value ?? {}).length;
  if (auditedPackages === 0) {
    return { ok: false, reason: "G11: deno.lock contains zero audited npm packages" };
  }
  const scan = collectDependencyFiles(scanRoot);
  for (const file of scan.denoFiles) {
    if (file.name === "import_map.json" || file.name === "import-map.json") {
      return { ok: false, reason: `G11: unsupported deno import map ${file.rel} cannot be audited by deno audit` };
    }
  }
  for (const file of scan.denoFiles) {
    if (file.name === "deno.lock" && file.rel !== "deno.lock") {
      return {
        ok: false,
        reason: `G11: nested deno.lock ${file.rel} cannot be audited by deno audit --lock deno.lock`,
      };
    }
  }
  for (const file of scan.denoFiles) {
    if (file.name !== "deno.json" && file.name !== "deno.jsonc") continue;
    const manifest = validateDenoManifest(join(scanRoot, file.rel), file.rel, specifiers);
    if (!manifest.ok) return manifest;
  }
  return { ok: true, auditedPackages };
}

export function evaluateDenoAuditOutput(
  combinedOutput: string,
  exitStatus: number | null,
  expectedPackages: number,
): { ok: true; auditedPackages: number } | { ok: false; reason: string } {
  const trimmed = combinedOutput.trim();
  if (exitStatus !== 0) {
    if (!trimmed) {
      return { ok: false, reason: `G11: deno audit exited ${String(exitStatus)}: nonzero exit` };
    }
    const firstLine = trimmed.split(/\r?\n/u)[0] as string;
    return { ok: false, reason: `G11: deno audit exited ${String(exitStatus)}: ${firstLine}` };
  }
  if (!trimmed) {
    return { ok: false, reason: "G11: deno audit produced no audit evidence" };
  }
  const reported: number[] = [];
  for (const pattern of [
    /(\d+)\s+(?:packages?|dependencies)\s+audited/giu,
    /audited\s+(\d+)\s+(?:packages?|dependencies)/giu,
  ]) {
    for (const match of trimmed.matchAll(pattern)) {
      reported.push(Number(match[1] as string));
    }
  }
  if (reported.length === 0) {
    return { ok: false, reason: "G11: deno audit output does not report an audited package count" };
  }
  const distinct = [...new Set(reported)];
  if (distinct.length > 1) {
    return { ok: false, reason: "G11: deno audit output reports conflicting audited package counts" };
  }
  const auditedPackages = distinct[0] as number;
  if (auditedPackages === 0) {
    return { ok: false, reason: "G11: deno audit reported zero audited packages" };
  }
  if (auditedPackages !== expectedPackages) {
    return {
      ok: false,
      reason: `G11: deno audit reported ${auditedPackages} audited packages but preflight verified ${expectedPackages}`,
    };
  }
  return { ok: true, auditedPackages };
}
