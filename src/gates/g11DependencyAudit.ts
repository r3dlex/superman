import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { scan as scanMsbuildXml } from "../affected/csharpMsbuild.ts";
import { parseTsSource } from "../affected/tsParser.ts";
import { isTsJsFile, matchesAnchored } from "../affected/tsResolve.ts";
import { parseStrictSemver, type StrictSemver, validateRootApmLockfile } from "../apmManifest.ts";
import { canonicalJson } from "../canonicalJson.ts";
import { configPairPendingMessage, pendingConfigPairTemp } from "../configPair.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import { parseJsoncObject, stripJsoncComments } from "../core/syntax/jsonc.ts";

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
  ["Cartfile", "carthage"],
  ["deps.edn", "clojure"],
  ["project.clj", "clojure"],
  ["Project.toml", "julia"],
  ["flake.nix", "nix"],
  ["DESCRIPTION", "r"],
  ["packages.config", "dotnet"],
  ["Directory.Packages.props", "dotnet"],
  ["paket.dependencies", "dotnet-paket"],
  ["environment.yml", "conda"],
  ["environment.yaml", "conda"],
  ["conda.yml", "conda"],
  ["conda.yaml", "conda"],
  ["pixi.toml", "conda"],
  ["build.sbt", "sbt"],
  ["MODULE.bazel", "bazel"],
  ["WORKSPACE", "bazel"],
  ["WORKSPACE.bazel", "bazel"],
  ["shard.yml", "crystal"],
  ["dub.json", "dlang"],
  ["dub.sdl", "dlang"],
  ["elm.json", "elm"],
  ["gleam.toml", "gleam"],
  ["Chart.yaml", "helm"],
  ["Gopkg.toml", "go-dep"],
  ["glide.yaml", "go-glide"],
  ["Berksfile", "chef"],
  ["Puppetfile", "puppet"],
  ["bower.json", "bower"],
]);

const UNSUPPORTED_LOCKFILES = new Set([
  "Podfile.lock",
  "Manifest.toml",
  "manifest.toml",
  "flake.lock",
  "paket.lock",
  "renv.lock",
  "pdm.lock",
  "pixi.lock",
  "Cartfile.resolved",
  "dub.selections.json",
  ".terraform.lock.hcl",
  "Chart.lock",
  "Gopkg.lock",
  "glide.lock",
  "Berksfile.lock",
  "Puppetfile.lock",
  "spago.lock",
  "shard.lock",
  "nimble.lock",
  "packrat.lock",
  "opam.locked",
  "conda-lock.yml",
  "conda-lock.yaml",
  "MODULE.bazel.lock",
]);

const DENO_DEPENDENCY_FILES = new Set(["deno.lock", "deno.json", "deno.jsonc", "import_map.json", "import-map.json"]);

const KNOWN_NON_DEP_BASENAMES = new Set([
  "LICENSE",
  "LICENCE",
  "NOTICE",
  "COPYING",
  "PATENTS",
  "CODEOWNERS",
  ".gitignore",
  ".gitattributes",
  ".gitkeep",
  ".editorconfig",
  ".npmrc",
]);

const KNOWN_NON_DEP_EXTENSIONS = new Set([
  ".md",
  ".mdx",
  ".markdown",
  ".rst",
  ".adoc",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".webp",
  ".ico",
  ".pdf",
  ".csv",
  ".mmd",
  ".mermaid",
]);

const GOVERNANCE_JSON_PATHS = new Set([
  "superman.config.json",
  ".superman/runtime.json",
  ".superman/comment-baselines.json",
  ".superman/vault/vault.json",
  ".archgate/config.json",
  "plugin.json",
  ".claude-plugin/plugin.json",
  ".claude-plugin/marketplace.json",
  ".codex-plugin/plugin.json",
  ".agents/plugins/marketplace.json",
  ".github/plugin/marketplace.json",
  ".claude/settings.json",
  "biome.json",
  ".jscpd.json",
]);

const GOVERNANCE_JSONC_PATHS = new Set(["biome.jsonc", "tsconfig.json"]);

const JSON_DEP_KEYS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "imports",
  "scopes",
  "importMap",
  "workspace",
  "workspaces",
  "packages",
  "specifiers",
  "npm",
  "jsr",
  "remote",
  "redirects",
];

const DENO_CONFIG_ACTIVE_KEYS = [...JSON_DEP_KEYS, "lock", "links", "patch", "vendor"];
const DENO_SPECIFIER_PREFIXES = ["npm:", "jsr:", "http://", "https://", "data:", "blob:"];

const DOTNET_DIR_IMPORTS = ["Directory.Packages.props", "Directory.Build.props", "Directory.Build.targets"];
const DOTNET_DEP_ELEMENTS = new Set([
  "packagereference",
  "globalpackagereference",
  "packagedownload",
  "packageversion",
  "dotnetclitoolreference",
  "import",
  "sdk",
]);

export type G11DependencyClassification =
  | { mode: "trivy-full" }
  | { mode: "trivy-and-deno" }
  | { mode: "unbacked-manifest"; file: string }
  | { mode: "unsupported-lockfile"; file: string }
  | { mode: "unrecognized-dependency-file"; file: string }
  | { mode: "deno-fallback" }
  | { mode: "absence-only" };

type DependencyScan = {
  locks: Array<{ rel: string; dir: string; ecosystem: string }>;
  manifests: Array<{ rel: string; dir: string; ecosystem: string }>;
  unsupportedLocks: Array<{ rel: string }>;
  denoFiles: Array<{ rel: string; name: string }>;
  jsTsFiles: Array<{ rel: string }>;
  unrecognizedFiles: Array<{ rel: string }>;
};

type WalkEntry = { fullPath: string; rel: string; relDir: string; name: string };

function readRegularText(fullPath: string): string | undefined {
  if (!existsSync(fullPath)) return undefined;
  const stat = lstatSync(fullPath);
  return stat.isFile() ? readFileSync(fullPath, "utf8") : undefined;
}

function readRegularJsonObject(fullPath: string): Record<string, unknown> | undefined {
  const raw = readRegularText(fullPath) ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {}
  return asObject(parsed);
}

function isCleanGovernanceJsonText(
  raw: string,
  allowJsonc = false,
  disallowedKeys: readonly string[] = JSON_DEP_KEYS,
): boolean {
  let parsed: unknown;
  if (allowJsonc) {
    parsed = parseJsoncObject(raw);
  } else {
    try {
      parsed = JSON.parse(raw);
    } catch {}
  }
  const obj = asObject(parsed);
  return obj !== undefined && !disallowedKeys.some((key) => key in obj);
}

function isZeroDepSupermanDenoConfig(fullPath: string): boolean {
  const obj = readRegularJsonObject(fullPath);
  if (obj?.lock !== false || obj.importMap !== undefined) return false;
  if (obj.scopes !== undefined || obj.workspace !== undefined || obj.dependencies !== undefined) return false;
  if (obj.imports === undefined) return true;
  const imports = asObject(obj.imports);
  return imports !== undefined && Object.keys(imports).length === 0;
}

function hasDotnetPropsInDir(dir: string): boolean {
  return DOTNET_DIR_IMPORTS.some((file) => existsSync(join(dir, file)));
}

function hasAncestorDotnetProps(scanRoot: string, relDir: string): boolean {
  let current = scanRoot;
  if (hasDotnetPropsInDir(current)) return true;
  for (const part of relDir.split("/")) {
    current = join(current, part);
    if (hasDotnetPropsInDir(current)) return true;
  }
  return false;
}

function isZeroDepDotnetProject(scanRoot: string, fullPath: string, relDir: string): boolean {
  if (hasAncestorDotnetProps(scanRoot, relDir)) return false;
  const raw = readRegularText(fullPath);
  if (raw === undefined) return false;
  const parsed = scanMsbuildXml(raw);
  if (!parsed.ok || parsed.elements[0]?.name !== "project" || !parsed.elements[0].attributes.has("sdk")) {
    return false;
  }
  const hasTarget = parsed.elements.some((el) => el.name === "targetframework" || el.name === "targetframeworks");
  return hasTarget && !parsed.elements.some((el) => DOTNET_DEP_ELEMENTS.has(el.name));
}

function trivyLockEcosystem(name: string): string | undefined {
  const ecosystem = TRIVY_LOCK_ECOSYSTEMS.get(name);
  if (ecosystem) return ecosystem;
  return /^requirements(?:[-_.].*)?\.txt$/u.test(name) ? "python" : undefined;
}

function isMetadataOnlyApmManifest(raw: string): boolean {
  const lines = raw.split(/\r?\n/u).filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));
  if (lines.length === 0) return false;
  return lines.every((line) => /^(?:name|version|description|author|license)\s*:\s*\S/u.test(line));
}

function manifestEcosystem(scanRoot: string, item: WalkEntry): string | undefined {
  const ecosystem = MANIFEST_ECOSYSTEMS.get(item.name);
  if (ecosystem) return ecosystem;
  if (/\.(?:cs|fs|vb)proj$/u.test(item.name)) {
    return isZeroDepDotnetProject(scanRoot, item.fullPath, item.relDir) ? undefined : "dotnet";
  }
  if (/\.cabal$/u.test(item.name)) return "haskell-cabal";
  if (/\.rockspec$/u.test(item.name)) return "lua";
  return undefined;
}

function isPipRequirementLine(line: string): boolean {
  if (/^-(?:[rcefi]\s|-(?:requirement|constraint|editable|index-url|extra-index-url|find-links)\b)/u.test(line)) {
    return true;
  }
  if (/^(?:git|hg|svn|bzr)\+/iu.test(line)) return true;
  return /^[A-Za-z0-9][\w.-]*(?:\[[\w,-]+\])?\s*(?:===|==|~=|!=|<=|>=|<|>|@)\s*\S/u.test(line);
}

function hasPipRequirementLine(raw: string): boolean {
  return raw.split(/\r?\n/u).some((rawLine) => isPipRequirementLine(rawLine.trim()));
}

function hasTopLevelYamlDepKey(raw: string): boolean {
  return /^(?:dependencies|channels)\s*:/mu.test(raw);
}

const ZERO_DEP_CODE_GLOBS = ["src/**", "test/**", "tests/**", "scripts/**"];

function isInternalJsTsSpecifier(specifier: string): boolean {
  return specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("node:");
}

function isJsxSourcePath(rel: string): boolean {
  const ext = extname(rel).toLowerCase();
  return ext === ".tsx" || ext === ".jsx";
}

function parseJsTsSource(raw: string, rel: string): ReturnType<typeof parseTsSource> {
  return parseTsSource(raw.replace(/^#![^\r\n]*/u, ""), isJsxSourcePath(rel));
}

function isDenoSchemeSpecifier(specifier: string): boolean {
  const lower = specifier.toLowerCase();
  return DENO_SPECIFIER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function isZeroExternalDepJsTs(raw: string, rel: string): boolean {
  const parsed = parseJsTsSource(raw, rel);
  return parsed.issues.length === 0 && parsed.specifiers.every((entry) => isInternalJsTsSpecifier(entry.specifier));
}

function isZeroDepJsTsPath(rel: string): boolean {
  if (rel === ".superman/hooks/pre-commit" || /^\.archgate\/adrs\/[A-Za-z0-9._-]+\.rules\.ts$/u.test(rel)) {
    return true;
  }
  return isTsJsFile(rel) && matchesAnchored(ZERO_DEP_CODE_GLOBS, rel);
}

function isKnownGovernanceFile(raw: string, rel: string): boolean {
  if (GOVERNANCE_JSONC_PATHS.has(rel)) {
    return isCleanGovernanceJsonText(raw, true);
  }
  if (GOVERNANCE_JSON_PATHS.has(rel) || /^(?:\.superman\/ci|schema)\/[A-Za-z0-9._-]+\.json$/u.test(rel)) {
    return isCleanGovernanceJsonText(raw);
  }
  if (rel === "lefthook.yml") {
    return !hasTopLevelYamlDepKey(raw);
  }
  if (/^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/u.test(rel)) {
    return /^on\s*:/mu.test(raw) && /^jobs\s*:/mu.test(raw) && !hasTopLevelYamlDepKey(raw);
  }
  if (isZeroDepJsTsPath(rel)) {
    return isZeroExternalDepJsTs(raw, rel);
  }
  return false;
}

function isKnownNonDependencyFile(fullPath: string, rel: string, name: string): boolean {
  const raw = readRegularText(fullPath);
  if (raw === undefined) return false;
  if (isKnownGovernanceFile(raw, rel)) return true;
  if (KNOWN_NON_DEP_BASENAMES.has(name)) return true;
  const ext = extname(name).toLowerCase();
  if (KNOWN_NON_DEP_EXTENSIONS.has(ext)) return true;
  if (ext === ".txt") {
    const stem = name.slice(0, -4).toLowerCase();
    if (stem === "cmakelists" || stem.startsWith("constraints")) return false;
    return !hasPipRequirementLine(raw);
  }
  return false;
}

function classifySpecialGovernanceEntry(fullPath: string, rel: string, scan: DependencyScan): boolean {
  if (rel === ".superman/deno.json") {
    if (!isZeroDepSupermanDenoConfig(fullPath)) scan.denoFiles.push({ rel, name: "deno.json" });
    return true;
  }
  if (rel === "superman.lock.json") {
    const raw = readRegularText(fullPath);
    if (!isCleanGovernanceJsonText(raw ?? "")) scan.unsupportedLocks.push({ rel });
    return true;
  }
  if (rel === "apm.lock.yaml") {
    const raw = readRegularText(fullPath);
    if (raw === undefined || !validateRootApmLockfile(raw).ok) scan.unsupportedLocks.push({ rel });
    return true;
  }
  if (rel === "apm.yml") {
    const raw = readRegularText(fullPath);
    if (raw === undefined || !isMetadataOnlyApmManifest(raw)) {
      scan.manifests.push({ rel, dir: "", ecosystem: "apm" });
    }
    return true;
  }
  return false;
}

function classifyRegularOrSymlinkEntry(scanRoot: string, item: WalkEntry, scan: DependencyScan): void {
  if (classifySpecialGovernanceEntry(item.fullPath, item.rel, scan)) return;
  const lockEcosystem = trivyLockEcosystem(item.name);
  if (lockEcosystem) {
    scan.locks.push({ rel: item.rel, dir: item.relDir, ecosystem: lockEcosystem });
    return;
  }
  if (DENO_DEPENDENCY_FILES.has(item.name)) {
    scan.denoFiles.push({ rel: item.rel, name: item.name });
    return;
  }
  if (UNSUPPORTED_LOCKFILES.has(item.name)) {
    scan.unsupportedLocks.push({ rel: item.rel });
    return;
  }
  const ecosystem = manifestEcosystem(scanRoot, item);
  if (ecosystem) {
    scan.manifests.push({ rel: item.rel, dir: item.relDir, ecosystem });
    return;
  }
  if (isTsJsFile(item.rel)) scan.jsTsFiles.push({ rel: item.rel });
  if (!isKnownNonDependencyFile(item.fullPath, item.rel, item.name)) {
    scan.unrecognizedFiles.push({ rel: item.rel });
  }
}

function walkDirectoryEntry(scanRoot: string, item: WalkEntry, scan: DependencyScan): void {
  if (DENO_DEPENDENCY_FILES.has(item.name)) scan.denoFiles.push({ rel: item.rel, name: item.name });
  if (item.name === ".git" || item.name === "node_modules") return;
  walkDependencyFiles(scanRoot, item.fullPath, item.rel, scan);
}

function walkDependencyFiles(scanRoot: string, dir: string, relPrefix: string, scan: DependencyScan): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const item: WalkEntry = { fullPath: join(dir, entry.name), rel, relDir: relPrefix, name: entry.name };
    if (entry.isDirectory()) {
      walkDirectoryEntry(scanRoot, item, scan);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      classifyRegularOrSymlinkEntry(scanRoot, item, scan);
    } else {
      scan.unrecognizedFiles.push({ rel });
    }
  }
}

function collectDependencyFiles(scanRoot: string): DependencyScan {
  const scan: DependencyScan = {
    locks: [],
    manifests: [],
    unsupportedLocks: [],
    denoFiles: [],
    jsTsFiles: [],
    unrecognizedFiles: [],
  };
  walkDependencyFiles(scanRoot, scanRoot, "", scan);
  return scan;
}

type WorkspaceGlobs = { include: string[]; exclude: string[] };

function pushWorkspaceGlob(raw: string, out: WorkspaceGlobs): void {
  const trimmed = raw.trim();
  const negated = trimmed.startsWith("!");
  const cleaned = (negated ? trimmed.slice(1) : trimmed)
    .trim()
    .replace(/^\.\//u, "")
    .replace(/\/\*\.cabal$/u, "")
    .replace(/\/+$/u, "");
  if (negated) out.exclude.push(cleaned);
  else out.include.push(cleaned);
}

function parseInlineYamlPackages(rest: string, out: WorkspaceGlobs): void {
  if (!rest.startsWith("[") || !rest.endsWith("]")) return;
  for (const item of rest.slice(1, -1).split(",")) {
    pushWorkspaceGlob(item.replaceAll("'", "").replaceAll('"', ""), out);
  }
}

function stripLineComment(rawLine: string, marker: string): string {
  const idx = rawLine.indexOf(marker);
  return (idx === -1 ? rawLine : rawLine.slice(0, idx)).trimEnd();
}

function parseYamlPackagesGlobs(raw: string, out: WorkspaceGlobs): void {
  let inPackages = false;
  for (const rawLine of raw.split(/\r?\n/u)) {
    const stripped = stripLineComment(rawLine, "#");
    const trimmed = stripped.trimStart();
    if (!trimmed) continue;
    const indented = trimmed.length < stripped.length;
    if (!indented && trimmed.startsWith("packages:")) {
      const rest = trimmed.slice("packages:".length).trim();
      parseInlineYamlPackages(rest, out);
      inPackages = rest === "";
    } else if (!indented) {
      inPackages = false;
    } else if (inPackages && trimmed.startsWith("-")) {
      pushWorkspaceGlob(trimmed.slice(1).replaceAll("'", "").replaceAll('"', ""), out);
    }
  }
}

function stripTomlComment(line: string): string {
  return line.replace(/("(?:\\.|[^"\\])*"|'[^']*')|#.*/gu, (_match, quoted: string | undefined) => quoted ?? "");
}

function parseTomlSectionGlobs(raw: string, section: string, out: WorkspaceGlobs): void {
  const lines: string[] = [];
  let active = false;
  for (const rawLine of raw.split(/\r?\n/u)) {
    const line = stripTomlComment(rawLine).trim();
    if (line.startsWith("[") && line.endsWith("]")) {
      active = line.slice(1, -1).trim() === section;
      continue;
    }
    if (active) lines.push(line);
  }
  const body = lines.join("\n");
  for (const [key, prefix] of [
    ["members", ""],
    ["exclude", "!"],
  ] as const) {
    const match = new RegExp(`(?:^|\\n)\\s*${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, "u").exec(body);
    if (!match) continue;
    for (const item of (match[1] as string).matchAll(/"([^"]*)"|'([^']*)'/gu)) {
      pushWorkspaceGlob(`${prefix}${(item[1] ?? item[2]) as string}`, out);
    }
  }
}

function pushSplitWorkspaceTokens(text: string, out: WorkspaceGlobs): void {
  for (const token of text.split(/[\s,]/u)) pushWorkspaceGlob(token, out);
}

function parseCabalProjectGlobs(raw: string, out: WorkspaceGlobs): void {
  let inPackages = false;
  for (const rawLine of raw.split(/\r?\n/u)) {
    const stripped = stripLineComment(rawLine, "--");
    const trimmed = stripped.trimStart();
    if (!trimmed) continue;
    const indented = trimmed.length < stripped.length;
    if (!indented && /^packages\s*:/iu.test(trimmed)) {
      pushSplitWorkspaceTokens(trimmed.slice(trimmed.indexOf(":") + 1), out);
      inPackages = true;
    } else if (!indented) {
      inPackages = false;
    } else if (inPackages) {
      pushSplitWorkspaceTokens(trimmed, out);
    }
  }
}

function readNpmWorkspaceGlobs(baseDir: string, out: WorkspaceGlobs): void {
  const pkg = readRegularJsonObject(join(baseDir, "package.json"));
  const ws = pkg?.workspaces;
  const list = Array.isArray(ws) ? ws : asObject(ws)?.packages;
  if (Array.isArray(list)) {
    for (const item of list) {
      if (typeof item === "string") pushWorkspaceGlob(item, out);
    }
  }
  const pnpmWs = readRegularText(join(baseDir, "pnpm-workspace.yaml"));
  if (pnpmWs !== undefined) parseYamlPackagesGlobs(pnpmWs, out);
}

function readDeclaredWorkspaceGlobs(baseDir: string, ecosystem: string): WorkspaceGlobs {
  const out: WorkspaceGlobs = { include: [], exclude: [] };
  if (ecosystem === "npm") {
    readNpmWorkspaceGlobs(baseDir, out);
    return out;
  }
  const tomlSpec =
    ecosystem === "rust"
      ? { file: "Cargo.toml", section: "workspace" }
      : ecosystem === "python"
        ? { file: "pyproject.toml", section: "tool.uv.workspace" }
        : undefined;
  if (tomlSpec) {
    const raw = readRegularText(join(baseDir, tomlSpec.file));
    if (raw !== undefined) parseTomlSectionGlobs(raw, tomlSpec.section, out);
    return out;
  }
  if (ecosystem === "haskell-stack") {
    const raw = readRegularText(join(baseDir, "stack.yaml"));
    if (raw !== undefined) parseYamlPackagesGlobs(raw, out);
  } else if (ecosystem === "haskell-cabal") {
    const raw = readRegularText(join(baseDir, "cabal.project"));
    if (raw !== undefined) parseCabalProjectGlobs(raw, out);
  }
  return out;
}

function lockEcosystemCoversManifest(lockEcosystem: string, manifest: { rel: string; ecosystem: string }): boolean {
  if (lockEcosystem === manifest.ecosystem) return true;
  return lockEcosystem === "haskell-stack" && manifest.rel.endsWith(".cabal");
}

function isManifestBacked(
  scanRoot: string,
  manifest: { rel: string; dir: string; ecosystem: string },
  locks: ReadonlyArray<{ dir: string; ecosystem: string }>,
): boolean {
  if (locks.some((lock) => lockEcosystemCoversManifest(lock.ecosystem, manifest) && lock.dir === manifest.dir)) {
    return true;
  }
  for (const lock of locks) {
    if (!lockEcosystemCoversManifest(lock.ecosystem, manifest)) continue;
    if (lock.dir !== "" && !manifest.dir.startsWith(`${lock.dir}/`)) continue;
    const relMemberDir = lock.dir === "" ? manifest.dir : manifest.dir.slice(lock.dir.length + 1);
    const globs = readDeclaredWorkspaceGlobs(join(scanRoot, lock.dir), lock.ecosystem);
    if (matchesAnchored(globs.include, relMemberDir) && !matchesAnchored(globs.exclude, relMemberDir)) {
      return true;
    }
  }
  return false;
}

function isEmptyDenoConfigOrLock(scanRoot: string, entry: { rel: string; name: string }): boolean {
  if (entry.rel === ".superman/deno.json") return false;
  if (entry.name === "import_map.json" || entry.name === "import-map.json") return false;
  const raw = readRegularText(join(scanRoot, entry.rel));
  return raw !== undefined && isCleanGovernanceJsonText(raw, entry.name === "deno.jsonc", DENO_CONFIG_ACTIVE_KEYS);
}

function hasActiveDenoJsTsSource(scanRoot: string, rel: string): boolean {
  const raw = readRegularText(join(scanRoot, rel));
  if (raw === undefined) return true;
  const parsed = parseJsTsSource(raw, rel);
  return parsed.issues.length > 0 || parsed.specifiers.some((entry) => isDenoSchemeSpecifier(entry.specifier));
}

function hasActiveDenoEvidence(scanRoot: string, scan: Pick<DependencyScan, "denoFiles" | "jsTsFiles">): boolean {
  if (scan.denoFiles.length === 0) return false;
  if (scan.denoFiles.some((entry) => !isEmptyDenoConfigOrLock(scanRoot, entry))) return true;
  return scan.jsTsFiles.some((entry) => hasActiveDenoJsTsSource(scanRoot, entry.rel));
}

export function classifyG11DependencyEvidence(scanRoot: string): G11DependencyClassification {
  const scan = collectDependencyFiles(scanRoot);
  const unbacked = scan.manifests
    .filter((manifest) => !isManifestBacked(scanRoot, manifest, scan.locks))
    .map((manifest) => manifest.rel)
    .toSorted();
  if (unbacked.length > 0) return { mode: "unbacked-manifest", file: unbacked[0] as string };
  const unsupportedLocks = scan.unsupportedLocks.map((entry) => entry.rel).toSorted();
  if (unsupportedLocks.length > 0) return { mode: "unsupported-lockfile", file: unsupportedLocks[0] as string };
  if (scan.locks.length > 0 && hasActiveDenoEvidence(scanRoot, scan)) return { mode: "trivy-and-deno" };
  if (scan.locks.length > 0) return { mode: "trivy-full" };
  if (scan.denoFiles.length > 0) return { mode: "deno-fallback" };
  const unrecognized = scan.unrecognizedFiles.map((entry) => entry.rel).toSorted();
  if (unrecognized.length > 0) return { mode: "unrecognized-dependency-file", file: unrecognized[0] as string };
  return { mode: "absence-only" };
}

function pushObjectStringValues(map: Record<string, unknown> | undefined, out: string[]): void {
  if (!map) return;
  for (const value of Object.values(map)) {
    const target = nonEmptyText(value);
    if (target) out.push(target);
  }
}

function collectManifestTargets(obj: Record<string, unknown>, out: string[]): string | undefined {
  if (obj.imports !== undefined && !asObject(obj.imports)) {
    return "imports section must be a JSON object";
  }
  pushObjectStringValues(asObject(obj.imports), out);
  if (obj.scopes === undefined) return undefined;
  const scopes = asObject(obj.scopes);
  if (!scopes) return "scopes section must be a JSON object";
  for (const scopeVal of Object.values(scopes)) {
    const scopeObj = asObject(scopeVal);
    if (!scopeObj) return "scopes entries must be JSON objects";
    pushObjectStringValues(scopeObj, out);
  }
  return undefined;
}

function sameJson(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

type LockSection =
  { kind: "malformed" } | { kind: "conflict" } | { kind: "value"; value: Record<string, unknown> | undefined };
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
  const top = asObject(topRaw);
  const nested = asObject(nestedRaw);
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
  if (malformed) return { kind: "malformed" };
  if (top && nested) {
    return sameJson(top, nested) ? { kind: "value", value: top } : { kind: "conflict" };
  }
  return { kind: "value", value: top ?? nested };
}

function firstNonNpmSpecifier(section: Record<string, unknown> | undefined): string | undefined {
  if (!section) return undefined;
  return Object.keys(section).find((specifier) => !specifier.startsWith("npm:"));
}

function unsupportedLockSection(
  parsed: Record<string, unknown>,
  packages: Record<string, unknown> | undefined,
): string | undefined {
  for (const key of ["jsr", "remote", "redirects"] as const) {
    const { top, nested, malformed } = lockSectionEvidence(parsed, packages, key);
    if (malformed) return key;
    if ((top && Object.keys(top).length > 0) || (nested && Object.keys(nested).length > 0)) return key;
  }
  const bad = firstNonNpmSpecifier(asObject(parsed.specifiers)) ?? firstNonNpmSpecifier(asObject(packages?.specifiers));
  return bad === undefined ? undefined : `specifier ${bad}`;
}

type ParsedNpmSpecifier = { pkgName: string; versionReq: string | undefined; lockKey: string };

function parseNpmSpecifier(raw: string, allowSubpath: boolean): ParsedNpmSpecifier | undefined {
  const match = /^npm:(@[^/@\s]+\/[^/@\s]+|[^@/\s]+)(?:@([^/]+))?(?:\/(.+))?$/u.exec(raw);
  if (!match || (!allowSubpath && match[3] !== undefined)) return undefined;
  const pkgName = match[1] as string;
  const versionReq = match[2]?.trim();
  if (match[2] !== undefined && !versionReq) return undefined;
  const lockKey = versionReq === undefined ? `npm:${pkgName}` : `npm:${pkgName}@${versionReq}`;
  return { pkgName, versionReq, lockKey };
}

function comparePrereleasePart(left: string, right: string): number {
  const leftNum = /^\d+$/u.test(left);
  const rightNum = /^\d+$/u.test(right);
  if (leftNum && rightNum) return Number(left) - Number(right);
  if (leftNum !== rightNum) return leftNum ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

function comparePrerelease(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  const aParts = a.split(".");
  const bParts = b.split(".");
  for (const [idx, left] of aParts.entries()) {
    const right = bParts[idx];
    if (right === undefined) return 1;
    const cmp = comparePrereleasePart(left, right);
    if (cmp !== 0) return cmp;
  }
  return aParts.length - bParts.length;
}

function compareSemver(a: StrictSemver, b: StrictSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  return comparePrerelease(a.prerelease, b.prerelease);
}

type SemverComparator = { op: ">=" | ">" | "<=" | "<" | "="; ver: StrictSemver };

function parsePartialNumbers(token: string): [number, number | undefined] | undefined {
  const match = /^(0|[1-9]\d*)(?:\.(?:([xX*])|(0|[1-9]\d*)(?:\.[xX*])?))?$/u.exec(token);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = match[2] || match[3] === undefined ? undefined : Number(match[3]);
  return [major, minor];
}

function caretUpperBound(ver: StrictSemver): StrictSemver {
  if (ver.major > 0) return { major: ver.major + 1, minor: 0, patch: 0 };
  if (ver.minor > 0) return { major: 0, minor: ver.minor + 1, patch: 0 };
  return { major: 0, minor: 0, patch: ver.patch + 1 };
}

function partialUpperBound(prefix: "^" | "~", major: number, minor: number | undefined): StrictSemver {
  if (minor !== undefined && (prefix === "~" || major === 0)) {
    return { major, minor: minor + 1, patch: 0 };
  }
  return { major: major + 1, minor: 0, patch: 0 };
}

function expandPartialRange(prefix: "^" | "~", body: string): SemverComparator[] | undefined {
  const partial = parsePartialNumbers(body);
  if (!partial) return undefined;
  const [major, minor] = partial;
  return [
    { op: ">=", ver: { major, minor: minor ?? 0, patch: 0 } },
    { op: "<", ver: partialUpperBound(prefix, major, minor) },
  ];
}

function expandCaretOrTilde(prefix: "^" | "~", body: string): SemverComparator[] | undefined {
  const full = parseStrictSemver(body);
  if (full) {
    const upper = prefix === "~" ? { major: full.major, minor: full.minor + 1, patch: 0 } : caretUpperBound(full);
    return [
      { op: ">=", ver: full },
      { op: "<", ver: upper },
    ];
  }
  return expandPartialRange(prefix, body);
}

const COMP_OPS: ReadonlyArray<SemverComparator["op"]> = [">=", "<=", ">", "<", "="];

function expandComparatorToken(token: string): SemverComparator[] | undefined {
  if (token === "*" || token === "x" || token === "X") return [];
  if (token.startsWith("^") || token.startsWith("~")) {
    return expandCaretOrTilde(token[0] as "^" | "~", token.slice(1));
  }
  const op = COMP_OPS.find((candidate) => token.startsWith(candidate));
  if (op) {
    const ver = parseStrictSemver(token.slice(op.length));
    return ver ? [{ op, ver }] : undefined;
  }
  const exact = parseStrictSemver(token);
  if (exact) return [{ op: "=", ver: exact }];
  return expandPartialRange("~", token);
}

function matchesComparator(resolved: StrictSemver, comp: SemverComparator): boolean {
  const diff = compareSemver(resolved, comp.ver);
  if (comp.op === "=") return diff === 0;
  if (comp.op === ">=") return diff >= 0;
  if (comp.op === ">") return diff > 0;
  if (comp.op === "<=") return diff <= 0;
  return diff < 0;
}

function allowsResolvedPrerelease(resolved: StrictSemver, comparators: readonly SemverComparator[]): boolean {
  return comparators.some(
    (comp) =>
      comp.ver.prerelease !== undefined &&
      comp.ver.major === resolved.major &&
      comp.ver.minor === resolved.minor &&
      comp.ver.patch === resolved.patch,
  );
}

function parseRangeBranch(rawBranch: string): SemverComparator[] | undefined {
  const normalized = rawBranch.trim().replace(/(\S+)\s+-\s+(\S)/gu, ">=$1 <=$2");
  const comparators: SemverComparator[] = [];
  for (const token of normalized.split(/\s+/u)) {
    const expanded = expandComparatorToken(token);
    if (!expanded) return undefined;
    comparators.push(...expanded);
  }
  return comparators;
}

function matchesParsedBranch(resolved: StrictSemver, comparators: readonly SemverComparator[]): boolean {
  if (resolved.prerelease !== undefined && !allowsResolvedPrerelease(resolved, comparators)) return false;
  return comparators.every((comp) => matchesComparator(resolved, comp));
}

function satisfiesNpmVersionReq(resolved: StrictSemver, versionReq: string | undefined): boolean {
  if (versionReq === undefined) return resolved.prerelease === undefined;
  const parsedBranches: SemverComparator[][] = [];
  for (const rawBranch of versionReq.split("||")) {
    const parsed = parseRangeBranch(rawBranch);
    if (!parsed) return false;
    parsedBranches.push(parsed);
  }
  return parsedBranches.some((comparators) => matchesParsedBranch(resolved, comparators));
}

function isValidNpmPackageKey(npmKey: string): boolean {
  const match = /^(?:@[^/@\s]+\/[^/@\s]+|[^@/\s]+)@([^_\s]+)(?:_.+)?$/u.exec(npmKey);
  return match !== null && parseStrictSemver(match[1]) !== undefined;
}

function validateSingleLockSpecifier(
  specKey: string,
  rawVal: unknown,
  npmMap: Record<string, unknown>,
): string | undefined {
  const spec = parseNpmSpecifier(specKey, false);
  if (!spec) return `G11: deno.lock contains invalid npm specifier ${specKey}`;
  const rawRes = nonEmptyText(rawVal);
  if (!rawRes) return `G11: deno.lock specifier ${specKey} must map to a non-empty resolution`;
  const stripped = rawRes.startsWith("npm:") ? rawRes.slice(4) : rawRes;
  const npmKey = stripped.startsWith(`${spec.pkgName}@`) ? stripped : `${spec.pkgName}@${rawRes}`;
  if (!Object.hasOwn(npmMap, npmKey)) {
    return `G11: deno.lock specifier ${specKey} resolves to missing npm package ${npmKey}`;
  }
  const versionText = npmKey.slice(spec.pkgName.length + 1).split("_")[0] as string;
  const semver = parseStrictSemver(versionText) as StrictSemver;
  if (!satisfiesNpmVersionReq(semver, spec.versionReq)) {
    return `G11: deno.lock specifier ${specKey} resolution ${versionText} does not satisfy ${String(spec.versionReq)}`;
  }
  return undefined;
}

function validateLockResolutions(
  specifiers: Record<string, unknown>,
  npmMap: Record<string, unknown>,
): string | undefined {
  for (const [npmKey, npmVal] of Object.entries(npmMap)) {
    if (!asObject(npmVal) || !isValidNpmPackageKey(npmKey)) {
      return `G11: deno.lock contains invalid npm package entry ${npmKey}`;
    }
  }
  const entries = Object.entries(specifiers);
  if (entries.length === 0) return "G11: deno.lock contains no specifiers for audited npm packages";
  for (const [specKey, rawVal] of entries) {
    const issue = validateSingleLockSpecifier(specKey, rawVal, npmMap);
    if (issue) return issue;
  }
  return undefined;
}

function isRootDenoLockPath(lockPath: unknown, isRootManifest: boolean): boolean {
  return isRootManifest && (lockPath === "deno.lock" || lockPath === "./deno.lock");
}

function isAllowedDenoManifestLock(lockVal: unknown, rel: string): boolean {
  if (lockVal === undefined || lockVal === true) return true;
  const isRoot = !rel.includes("/");
  if (typeof lockVal === "string") return isRootDenoLockPath(lockVal, isRoot);
  const lockObj = asObject(lockVal);
  if (!lockObj) return false;
  if (!Object.keys(lockObj).every((key) => key === "path" || key === "frozen")) return false;
  if (lockObj.frozen !== undefined && typeof lockObj.frozen !== "boolean") return false;
  return lockObj.path === undefined || isRootDenoLockPath(lockObj.path, isRoot);
}

function validateDenoTarget(
  rel: string,
  target: string,
  lockSpecifiers: Record<string, unknown>,
  declaredSpecifiers: Set<string>,
): string | undefined {
  if (!target.startsWith("npm:")) {
    return `G11: ${rel} contains unsupported non-npm dependency ${target}`;
  }
  const parsedTarget = parseNpmSpecifier(target, true);
  if (!parsedTarget) return `G11: ${rel} contains invalid npm dependency ${target}`;
  if (!Object.hasOwn(lockSpecifiers, parsedTarget.lockKey)) {
    return `G11: deno.lock is out of date with ${rel} (missing specifier ${target})`;
  }
  declaredSpecifiers.add(parsedTarget.lockKey);
  return undefined;
}

function validateDenoManifest(
  manifestPath: string,
  rel: string,
  lockSpecifiers: Record<string, unknown>,
  manifestSpecifiers: Set<string>,
): { ok: true } | { ok: false; reason: string } {
  const raw = readRegularText(manifestPath);
  if (raw === undefined) {
    return { ok: false, reason: `G11: ${rel} must be a regular file` };
  }
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asObject(JSON.parse(stripJsoncComments(raw)));
  } catch {
    return { ok: false, reason: `G11: ${rel} is not valid JSON` };
  }
  if (!parsed) return { ok: false, reason: `G11: ${rel} must be a JSON object` };
  if (parsed.importMap !== undefined) {
    return { ok: false, reason: `G11: ${rel} importMap cannot be audited by deno audit` };
  }
  if (parsed.lock === false) {
    return { ok: false, reason: `G11: ${rel} disables deno.lock` };
  }
  if (!isAllowedDenoManifestLock(parsed.lock, rel)) {
    return { ok: false, reason: `G11: ${rel} custom lock configuration cannot be audited by deno audit` };
  }
  const targets: string[] = [];
  const shapeErr = collectManifestTargets(parsed, targets);
  if (shapeErr) return { ok: false, reason: `G11: ${rel} ${shapeErr}` };
  for (const target of targets) {
    const issue = validateDenoTarget(rel, target, lockSpecifiers, manifestSpecifiers);
    if (issue) return { ok: false, reason: issue };
  }
  return { ok: true };
}

function validateDenoJsTsSource(
  scanRoot: string,
  rel: string,
  lockSpecifiers: Record<string, unknown>,
  declaredSpecifiers: Set<string>,
): { ok: true } | { ok: false; reason: string } {
  const raw = readRegularText(join(scanRoot, rel));
  if (raw === undefined) return { ok: false, reason: `G11: ${rel} must be a regular file` };
  const parsed = parseJsTsSource(raw, rel);
  if (parsed.issues.length > 0) {
    return { ok: false, reason: `G11: ${rel} contains unresolvable or dynamic import` };
  }
  for (const entry of parsed.specifiers) {
    if (!isDenoSchemeSpecifier(entry.specifier)) continue;
    const issue = validateDenoTarget(rel, entry.specifier, lockSpecifiers, declaredSpecifiers);
    if (issue) return { ok: false, reason: issue };
  }
  return { ok: true };
}

function validateDiscoveredDenoFiles(
  scanRoot: string,
  scan: Pick<DependencyScan, "denoFiles" | "jsTsFiles">,
  specifiers: Record<string, unknown>,
): { ok: true } | { ok: false; reason: string } {
  const importMap = scan.denoFiles.find((file) => file.name === "import_map.json" || file.name === "import-map.json");
  if (importMap) {
    return { ok: false, reason: `G11: unsupported deno import map ${importMap.rel} cannot be audited by deno audit` };
  }
  const nestedLock = scan.denoFiles.find((file) => file.name === "deno.lock" && file.rel !== "deno.lock");
  if (nestedLock) {
    return {
      ok: false,
      reason: `G11: nested deno.lock ${nestedLock.rel} cannot be audited by deno audit --lock deno.lock`,
    };
  }
  const manifests = scan.denoFiles.filter((file) => file.name === "deno.json" || file.name === "deno.jsonc");
  const declaredSpecifiers = new Set<string>();
  for (const file of manifests) {
    const manifest = validateDenoManifest(join(scanRoot, file.rel), file.rel, specifiers, declaredSpecifiers);
    if (!manifest.ok) return manifest;
  }
  for (const file of scan.jsTsFiles) {
    const sourceRes = validateDenoJsTsSource(scanRoot, file.rel, specifiers, declaredSpecifiers);
    if (!sourceRes.ok) return sourceRes;
  }
  if (manifests.length === 0 && declaredSpecifiers.size === 0) return { ok: true };
  const stale = Object.keys(specifiers)
    .filter((key) => !declaredSpecifiers.has(key))
    .toSorted();
  if (stale.length > 0) {
    return {
      ok: false,
      reason: `G11: deno.lock is out of date (stale specifier ${stale[0] as string} not declared in deno manifests)`,
    };
  }
  return { ok: true };
}

function readDenoLockObject(
  scanRoot: string,
): { ok: true; parsed: Record<string, unknown> } | { ok: false; reason: string } {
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
  return parsed ? { ok: true, parsed } : { ok: false, reason: "G11: deno.lock must be a JSON object" };
}

export function preflightDenoAudit(
  scanRoot: string,
): { ok: true; auditedPackages: number } | { ok: false; reason: string } {
  const lockRes = readDenoLockObject(scanRoot);
  if (!lockRes.ok) return lockRes;
  const { parsed } = lockRes;
  const packages = asObject(parsed.packages);
  if (parsed.packages !== undefined && !packages) {
    return { ok: false, reason: "G11: deno.lock packages section must be an object" };
  }
  const unsupported = unsupportedLockSection(parsed, packages);
  if (unsupported) {
    return { ok: false, reason: `G11: deno.lock contains unsupported non-npm dependencies (${unsupported})` };
  }
  const specifiersSection = resolveLockSection(parsed, packages, "specifiers");
  if (specifiersSection.kind === "malformed") {
    return { ok: false, reason: "G11: deno.lock specifiers section must be an object" };
  }
  if (specifiersSection.kind === "conflict") {
    return { ok: false, reason: "G11: deno.lock has conflicting top-level and packages.specifiers sections" };
  }
  const specifiers = specifiersSection.value ?? {};
  const npmSection = resolveLockSection(parsed, packages, "npm");
  if (npmSection.kind === "malformed") {
    return { ok: false, reason: "G11: deno.lock npm section must be an object" };
  }
  if (npmSection.kind === "conflict") {
    return { ok: false, reason: "G11: deno.lock has conflicting top-level and packages.npm sections" };
  }
  const npmMap = npmSection.value ?? {};
  const auditedPackages = Object.keys(npmMap).length;
  if (auditedPackages === 0) {
    return { ok: false, reason: "G11: deno.lock contains zero audited npm packages" };
  }
  const resolutionError = validateLockResolutions(specifiers, npmMap);
  if (resolutionError) return { ok: false, reason: resolutionError };
  const scan = collectDependencyFiles(scanRoot);
  const manifestsResult = validateDiscoveredDenoFiles(scanRoot, scan, specifiers);
  if (!manifestsResult.ok) return manifestsResult;
  return { ok: true, auditedPackages };
}

function readRegularPolicyJson(
  scanRoot: string,
  rel: string,
): { ok: true; value: Record<string, unknown> | undefined } | { ok: false; reason: string } {
  const fullPath = join(scanRoot, rel);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(fullPath);
  } catch {
    return { ok: true, value: undefined };
  }
  if (!stat.isFile()) {
    return { ok: false, reason: `G11: ${rel} must be a regular file` };
  }
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asObject(JSON.parse(readFileSync(fullPath, "utf8")));
  } catch {
    return { ok: false, reason: `G11: ${rel} is not valid JSON` };
  }
  return parsed ? { ok: true, value: parsed } : { ok: false, reason: `G11: ${rel} must be a JSON object` };
}

function extractOptionalNestedPin(
  doc: Record<string, unknown> | undefined,
  rel: string,
  sectionKey: string,
  pinKey: string,
): { ok: true; pin: string | undefined } | { ok: false; reason: string } {
  if (!doc || doc[sectionKey] === undefined) return { ok: true, pin: undefined };
  const section = asObject(doc[sectionKey]);
  if (!section) return { ok: false, reason: `G11: ${rel} ${sectionKey} must be a JSON object` };
  if (section[pinKey] === undefined) return { ok: true, pin: undefined };
  const pin = nonEmptyText(section[pinKey]);
  return pin
    ? { ok: true, pin }
    : { ok: false, reason: `G11: ${rel} ${sectionKey}.${pinKey} must be a non-empty string` };
}

export function resolveG11DenoPin(
  scanRoot: string,
  bootstrapDeno: unknown,
): { ok: true; pin: string } | { ok: false; reason: string } {
  const pending = pendingConfigPairTemp(scanRoot);
  if (pending) return { ok: false, reason: `G11: ${configPairPendingMessage(pending)}` };
  let bootstrapPin: string | undefined;
  if (bootstrapDeno !== undefined) {
    bootstrapPin = nonEmptyText(bootstrapDeno);
    if (!bootstrapPin) return { ok: false, reason: "G11: bootstrap tools.deno pin must be a non-empty string" };
  }
  const assetsDoc = readRegularPolicyJson(scanRoot, ".superman/ci/tool-assets.json");
  if (!assetsDoc.ok) return assetsDoc;
  const assetsPin = extractOptionalNestedPin(assetsDoc.value, ".superman/ci/tool-assets.json", "deno", "version");
  if (!assetsPin.ok) return assetsPin;
  const lockDoc = readRegularPolicyJson(scanRoot, "superman.lock.json");
  if (!lockDoc.ok) return lockDoc;
  const lockPin = extractOptionalNestedPin(lockDoc.value, "superman.lock.json", "tools", "deno");
  if (!lockPin.ok) return lockPin;
  const pins = [bootstrapPin, assetsPin.pin, lockPin.pin].filter((pin): pin is string => pin !== undefined);
  if (pins.length === 0) return { ok: false, reason: "G11: deno fallback audit requires a pinned deno version" };
  if (new Set(pins).size > 1) {
    return {
      ok: false,
      reason: "G11: conflicting deno pins across bootstrap, tool-assets.json, and superman.lock.json",
    };
  }
  return { ok: true, pin: pins[0] as string };
}

function isCleanDenoAuditWithoutCount(trimmed: string): boolean {
  const lower = trimmed.toLowerCase();
  return lower === "no known vulnerabilities found" || lower === "no known vulnerabilities found.";
}

function isDenoAuditFindingLine(rawLine: string): boolean {
  const line = rawLine.trim().toLowerCase();
  return (
    line.startsWith("severity:") ||
    line.startsWith("vulnerable:") ||
    (line.startsWith("found ") && line.includes("vulnerabilit"))
  );
}

function hasDenoAuditFindingText(trimmed: string): boolean {
  return trimmed.split("\n").some(isDenoAuditFindingLine);
}

function collectReportedAuditCounts(trimmed: string): number[] {
  const reported: number[] = [];
  for (const pattern of [
    /(\d+)\s+(?:packages?|dependencies)\s+audited/giu,
    /audited\s+(\d+)\s+(?:packages?|dependencies)/giu,
  ]) {
    for (const match of trimmed.matchAll(pattern)) {
      reported.push(Number(match[1] as string));
    }
  }
  return reported;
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
  if (hasDenoAuditFindingText(trimmed)) {
    return { ok: false, reason: "G11: deno audit output reported vulnerability findings" };
  }
  const reported = collectReportedAuditCounts(trimmed);
  if (reported.length === 0) {
    if (!isCleanDenoAuditWithoutCount(trimmed)) {
      return { ok: false, reason: "G11: deno audit output does not confirm a clean audit" };
    }
    if (expectedPackages <= 0) {
      return { ok: false, reason: "G11: deno audit reported zero audited packages" };
    }
    return { ok: true, auditedPackages: expectedPackages };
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
