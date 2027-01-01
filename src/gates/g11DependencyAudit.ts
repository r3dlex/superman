import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { asObject, nonEmptyText } from "../core/json.ts";

const TRIVY_SUPPORTED_LOCKFILES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "go.mod",
  "go.sum",
  "mix.lock",
  "rebar.lock",
  "poetry.lock",
  "Pipfile.lock",
  "uv.lock",
  "composer.lock",
  "Gemfile.lock",
  "gems.locked",
  "gradle.lockfile",
  "packages.lock.json",
  "Package.resolved",
  "pubspec.lock",
  "conan.lock",
  "stack.yaml.lock",
  "cabal.project.freeze",
  "pom.xml",
]);

const NON_DENO_DEPENDENCY_MANIFESTS = new Set([
  "Cargo.toml",
  "package.json",
  "pyproject.toml",
  "Pipfile",
  "Gemfile",
  "composer.json",
  "mix.exs",
  "build.gradle",
  "build.gradle.kts",
  "Package.swift",
  "pubspec.yaml",
  "conanfile.txt",
  "conanfile.py",
  "stack.yaml",
  "cabal.project",
]);

const DENO_DEPENDENCY_FILES = new Set(["deno.lock", "deno.json", "deno.jsonc", "import_map.json", "import-map.json"]);

export type G11DependencyClassification =
  | { mode: "trivy-full" }
  | { mode: "unbacked-manifest"; file: string }
  | { mode: "deno-fallback" }
  | { mode: "absence-only" };

type ScanAccumulator = {
  trivyLock: boolean;
  unbackedManifest: string | undefined;
  denoEvidence: boolean;
};

function isTrivySupportedLockfileName(name: string): boolean {
  return TRIVY_SUPPORTED_LOCKFILES.has(name) || /^requirements(?:[-_.].*)?\.txt$/u.test(name);
}

function isNonDenoManifestName(name: string): boolean {
  return NON_DENO_DEPENDENCY_MANIFESTS.has(name) || /\.(?:cs|fs)proj$/u.test(name);
}

function walkDependencyFiles(dir: string, relPrefix: string, acc: ScanAccumulator): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      walkDependencyFiles(join(dir, entry.name), rel, acc);
      continue;
    }
    if (entry.isFile() && isTrivySupportedLockfileName(entry.name)) {
      acc.trivyLock = true;
      return;
    }
    if ((entry.isFile() || entry.isSymbolicLink()) && isNonDenoManifestName(entry.name) && !acc.unbackedManifest) {
      acc.unbackedManifest = rel;
    }
    if ((entry.isFile() || entry.isSymbolicLink()) && DENO_DEPENDENCY_FILES.has(entry.name)) {
      acc.denoEvidence = true;
    }
  }
}

export function classifyG11DependencyEvidence(scanRoot: string): G11DependencyClassification {
  const acc: ScanAccumulator = { trivyLock: false, unbackedManifest: undefined, denoEvidence: false };
  walkDependencyFiles(scanRoot, "", acc);
  if (acc.trivyLock) return { mode: "trivy-full" };
  if (acc.unbackedManifest) return { mode: "unbacked-manifest", file: acc.unbackedManifest };
  if (acc.denoEvidence) return { mode: "deno-fallback" };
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

function validateDenoManifestFreshness(
  scanRoot: string,
  lockSpecifiers: Record<string, unknown>,
): { ok: true } | { ok: false; reason: string } {
  for (const mapName of ["import_map.json", "import-map.json"]) {
    if (existsSync(join(scanRoot, mapName))) {
      return { ok: false, reason: `G11: unsupported deno import map ${mapName} cannot be audited by deno audit` };
    }
  }
  for (const name of ["deno.json", "deno.jsonc"]) {
    const manifestPath = join(scanRoot, name);
    if (!existsSync(manifestPath)) continue;
    const stat = lstatSync(manifestPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { ok: false, reason: `G11: ${name} must be a regular file` };
    }
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = asObject(JSON.parse(stripJsonc(readFileSync(manifestPath, "utf8"))));
    } catch {
      return { ok: false, reason: `G11: ${name} is not valid JSON` };
    }
    if (!parsed) return { ok: false, reason: `G11: ${name} must be a JSON object` };
    if (parsed.importMap !== undefined) {
      return { ok: false, reason: `G11: ${name} importMap cannot be audited by deno audit` };
    }
    const targets: string[] = [];
    collectManifestTargets(parsed, targets);
    for (const target of targets) {
      if (!target.startsWith("npm:")) {
        return { ok: false, reason: `G11: ${name} contains unsupported non-npm dependency ${target}` };
      }
      if (!(target in lockSpecifiers)) {
        return { ok: false, reason: `G11: deno.lock is out of date with ${name} (missing specifier ${target})` };
      }
    }
  }
  return { ok: true };
}

function unsupportedLockSection(
  parsed: Record<string, unknown>,
  specifiers: Record<string, unknown>,
): string | undefined {
  const packages = asObject(parsed.packages);
  for (const [label, candidate] of [
    ["jsr", asObject(parsed.jsr) ?? asObject(packages?.jsr)],
    ["remote", asObject(parsed.remote)],
    ["redirects", asObject(parsed.redirects)],
  ] as const) {
    if (candidate && Object.keys(candidate).length > 0) return label;
  }
  for (const key of Object.keys(specifiers)) {
    if (!key.startsWith("npm:")) return `specifier ${key}`;
  }
  return undefined;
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
  const specifiers = asObject(parsed.specifiers) ?? asObject(packages?.specifiers) ?? {};
  const unsupported = unsupportedLockSection(parsed, specifiers);
  if (unsupported) {
    return { ok: false, reason: `G11: deno.lock contains unsupported non-npm dependencies (${unsupported})` };
  }
  const npmSection = asObject(parsed.npm) ?? asObject(packages?.npm) ?? {};
  const auditedPackages = Object.keys(npmSection).length;
  if (auditedPackages === 0) {
    return { ok: false, reason: "G11: deno.lock contains zero audited npm packages" };
  }
  const manifestCheck = validateDenoManifestFreshness(scanRoot, specifiers);
  if (!manifestCheck.ok) return manifestCheck;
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
  if (/\b0\s+(?:dependencies|packages)\s+audited\b/iu.test(trimmed)) {
    return { ok: false, reason: "G11: deno audit reported zero audited packages" };
  }
  return { ok: true, auditedPackages: expectedPackages };
}
