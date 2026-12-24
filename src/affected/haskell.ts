import { type SupermanConfig, typecheckArgvs } from "../config.ts";
import { matchesAny } from "../glob.ts";
import { RELEASE_VERSION } from "../version.ts";
import { compareText, expandChangedPaths, normalizeRepoPath, type PathTouch } from "./forceFull.ts";
import {
  isTrivialDefaultSetup,
  parseCabalFile,
  parseCabalProject,
  parseHaskellPragmas,
  parseStackYaml,
} from "./haskellParsers.ts";
import type { AffectedProvider, AffectedProviderInput, ProviderOutput, ProviderTarget, RepoContext } from "./types.ts";

const PROVIDER_VERSION = `superman ${RELEASE_VERSION}`;
const SAFE_CABAL_BUILD_FLAGS = new Set(["all", "--enable-tests", "--enable-benchmarks"]);
const SAFE_STACK_BUILD_FLAGS = new Set(["--test", "--no-run-tests", "--bench", "--no-run-benchmarks"]);
const HASKELL_SOURCE_EXTS = [".hs", ".lhs", ".hs-boot", ".lhs-boot", ".hsig", ".lhsig"];
const PREPROCESSOR_SOURCE_EXTS = [".hsc", ".chs", ".x", ".y", ".ly", ".cpphs"];

type HaskellBuildTool = "cabal" | "stack";

type HaskellPackage = {
  name: string;
  dir: string;
  cabalPath: string;
  hasTestSuite: boolean;
  buildDepends: string[];
  sourcePaths: string[];
  unresolvedReasons: string[];
};

type HaskellWorkspace = {
  buildTool: HaskellBuildTool;
  manifests: string[];
  workspaceUnresolvedReasons: string[];
  byName: Map<string, HaskellPackage>;
  packagesByPrefix: HaskellPackage[];
  reverseDeps: Map<string, Set<string>>;
};

type WorkspaceRootInfo = { buildTool: HaskellBuildTool; manifest: string } | { buildTool: "cabal"; rootCabal: string };

type DiscoveredPaths = {
  cabalPaths: string[];
  manifests: string[];
  workspaceUnresolvedReasons: string[];
};

function caseFold(value: string): string {
  return value.toLowerCase();
}

function dirOfRepoPath(file: string): string {
  const slash = file.lastIndexOf("/");
  return slash === -1 ? "" : file.slice(0, slash);
}

function isCabalFile(file: string): boolean {
  return file.toLowerCase().endsWith(".cabal");
}

function directCabalFilesInDir(files: readonly string[], dir: string): string[] {
  return files.filter((file) => isCabalFile(file) && dirOfRepoPath(file) === dir);
}

function findUniqueFileInsensitive(files: readonly string[], targetLower: string): string | undefined {
  const hits = files.filter((file) => file.toLowerCase() === targetLower);
  if (hits.length > 1) throw new Error(`case-colliding Haskell manifest: ${targetLower}`);
  return hits[0];
}

function hasHaskellRoot(rawFiles: readonly string[]): boolean {
  const files = rawFiles.map(normalizeRepoPath);
  return (
    files.some((file) => {
      const lower = file.toLowerCase();
      return lower === "cabal.project" || lower === "stack.yaml";
    }) || directCabalFilesInDir(files, "").length === 1
  );
}

function readSnapshotBlob(repo: RepoContext, revision: string, path: string): Promise<string | undefined> {
  return repo.readBlob(revision === "STAGED" ? "" : revision, path);
}

function resolveWorkspaceRoot(files: readonly string[], config: SupermanConfig): WorkspaceRootInfo | null {
  const cabalManifest = findUniqueFileInsensitive(files, "cabal.project");
  const stackManifest = findUniqueFileInsensitive(files, "stack.yaml");
  if (cabalManifest && stackManifest) {
    const testTool = config.gates.test[0];
    if (testTool === "stack") return { buildTool: "stack", manifest: stackManifest };
    if (testTool === "cabal") return { buildTool: "cabal", manifest: cabalManifest };
    throw new Error("ambiguous Haskell workspace: both cabal.project and stack.yaml exist");
  }
  if (cabalManifest) return { buildTool: "cabal", manifest: cabalManifest };
  if (stackManifest) return { buildTool: "stack", manifest: stackManifest };
  const rootCabals = directCabalFilesInDir(files, "");
  if (rootCabals.length === 0) return null;
  if (rootCabals.length > 1) throw new Error("multiple root .cabal files without cabal.project or stack.yaml");
  return { buildTool: "cabal", rootCabal: rootCabals[0] as string };
}

function checkNoHpack(files: readonly string[], dir: string): void {
  const hpackLower = (dir ? `${dir}/package.yaml` : "package.yaml").toLowerCase();
  if (files.some((file) => file.toLowerCase() === hpackLower)) {
    throw new Error(`package.yaml (hpack) in ${dir || "."} has no verified .cabal sync`);
  }
}

function checkCabalEntryHpack(entry: string, files: readonly string[]): void {
  const dirPattern = isCabalFile(entry) ? dirOfRepoPath(entry) : entry;
  if (!dirPattern) {
    checkNoHpack(files, "");
    return;
  }
  const hpackPattern = `${dirPattern}/package.yaml`;
  const hit = files.find((file) => matchesAny([hpackPattern], file, { caseInsensitive: true }));
  if (hit) {
    throw new Error(`package.yaml (hpack) in ${dirOfRepoPath(hit) || "."} has no verified .cabal sync`);
  }
}

function matchCabalProjectEntry(entry: string, files: readonly string[]): string[] {
  if (!entry) return directCabalFilesInDir(files, "");
  if (isCabalFile(entry)) {
    const pool = entry.includes("/") ? files : directCabalFilesInDir(files, "");
    return pool.filter((file) => matchesAny([entry], file, { caseInsensitive: true }));
  }
  const pattern = `${entry}/*.cabal`;
  return files.filter((file) => isCabalFile(file) && matchesAny([pattern], file, { caseInsensitive: true }));
}

function collectCabalEntries(entries: readonly string[], files: readonly string[], matched: Set<string>): void {
  for (const entry of entries) {
    checkCabalEntryHpack(entry, files);
    const found = matchCabalProjectEntry(entry, files);
    if (found.length === 0) throw new Error(`cabal.project entry matches no local .cabal file: ${entry || "."}`);
    for (const file of found) matched.add(file);
  }
}

async function mergeCabalProjectLocal(params: {
  repo: RepoContext;
  revision: string;
  files: readonly string[];
  matched: Set<string>;
  manifests: string[];
  unresolved: string[];
}): Promise<void> {
  const { repo, revision, files, matched, manifests, unresolved } = params;
  const localManifest = findUniqueFileInsensitive(files, "cabal.project.local");
  if (!localManifest) return;
  const rawLocal = await readSnapshotBlob(repo, revision, localManifest);
  if (rawLocal === undefined) throw new Error(`unreadable ${localManifest}`);
  manifests.push(localManifest);
  const localParsed = parseCabalProject(rawLocal, { allowEmptyPackages: true });
  collectCabalEntries([...localParsed.packageEntries, ...localParsed.optionalEntries], files, matched);
  unresolved.push(...localParsed.unresolvedReasons);
}

function discoverFromStackYaml(rawManifest: string, manifestPath: string, files: readonly string[]): DiscoveredPaths {
  const parsed = parseStackYaml(rawManifest);
  const matched = new Set<string>();
  for (const dir of parsed.packageDirs) {
    checkNoHpack(files, dir);
    const dirLower = dir.toLowerCase();
    const found = files.filter((file) => isCabalFile(file) && dirOfRepoPath(file).toLowerCase() === dirLower);
    if (found.length === 0) throw new Error(`stack.yaml package directory has no .cabal file: ${dir || "."}`);
    for (const file of found) matched.add(file);
  }
  return {
    cabalPaths: [...matched],
    manifests: [manifestPath],
    workspaceUnresolvedReasons: parsed.unresolvedReasons,
  };
}

async function discoverCabalPaths(params: {
  rootInfo: WorkspaceRootInfo;
  repo: RepoContext;
  revision: string;
  files: readonly string[];
}): Promise<DiscoveredPaths> {
  const { rootInfo, repo, revision, files } = params;
  if ("rootCabal" in rootInfo) {
    const matched = new Set<string>([rootInfo.rootCabal]);
    const manifests: string[] = [];
    const unresolved: string[] = [];
    await mergeCabalProjectLocal({ repo, revision, files, matched, manifests, unresolved });
    return { cabalPaths: [...matched], manifests, workspaceUnresolvedReasons: unresolved };
  }
  const rawManifest = await readSnapshotBlob(repo, revision, rootInfo.manifest);
  if (rawManifest === undefined) throw new Error(`unreadable ${rootInfo.manifest}`);
  if (rootInfo.buildTool === "stack") return discoverFromStackYaml(rawManifest, rootInfo.manifest, files);
  const parsed = parseCabalProject(rawManifest);
  const matched = new Set<string>();
  const manifests = [rootInfo.manifest];
  const unresolved = [...parsed.unresolvedReasons];
  collectCabalEntries([...parsed.packageEntries, ...parsed.optionalEntries], files, matched);
  await mergeCabalProjectLocal({ repo, revision, files, matched, manifests, unresolved });
  return { cabalPaths: [...matched], manifests, workspaceUnresolvedReasons: unresolved };
}

async function assertNoCustomSetupFiles(params: {
  repo: RepoContext;
  revision: string;
  files: readonly string[];
  dir: string;
  pkgName: string;
}): Promise<void> {
  const { repo, revision, files, dir, pkgName } = params;
  const dirLower = dir.toLowerCase();
  const setupFiles = files.filter((file) => {
    if (dirOfRepoPath(file).toLowerCase() !== dirLower) return false;
    const base = (dir ? file.slice(dir.length + 1) : file).toLowerCase();
    return base === "setup.hs" || base === "setup.lhs";
  });
  for (const setupPath of setupFiles) {
    const content = await readSnapshotBlob(repo, revision, setupPath);
    if (content === undefined || !isTrivialDefaultSetup(content)) {
      const setupName = dir ? setupPath.slice(dir.length + 1) : setupPath;
      throw new Error(`package ${pkgName} has custom ${setupName} with unmodeled build inputs`);
    }
  }
}

async function loadPackage(params: {
  repo: RepoContext;
  revision: string;
  files: readonly string[];
  cabalPath: string;
}): Promise<HaskellPackage> {
  const { repo, revision, files, cabalPath } = params;
  const dir = dirOfRepoPath(cabalPath);
  checkNoHpack(files, dir);
  if (directCabalFilesInDir(files, dir).length > 1) {
    throw new Error(`multiple .cabal files in package directory: ${dir || "."}`);
  }
  const rawCabal = await readSnapshotBlob(repo, revision, cabalPath);
  if (rawCabal === undefined) throw new Error(`unreadable .cabal file: ${cabalPath}`);
  const parsed = parseCabalFile(rawCabal, cabalPath);
  await assertNoCustomSetupFiles({ repo, revision, files, dir, pkgName: parsed.name });
  return {
    name: parsed.name,
    dir,
    cabalPath,
    hasTestSuite: parsed.hasTestSuite,
    buildDepends: parsed.buildDepends,
    sourcePaths: parsed.sourcePaths,
    unresolvedReasons: parsed.unresolvedReasons.map((reason) => `package ${parsed.name} ${reason}`),
  };
}

function findPackageOwner(filePath: string, packagesByPrefix: readonly HaskellPackage[]): HaskellPackage | undefined {
  const lowerPath = filePath.toLowerCase();
  for (const pkg of packagesByPrefix) {
    const lowerDir = caseFold(pkg.dir);
    if (lowerDir === "" || lowerPath === lowerDir || lowerPath.startsWith(`${lowerDir}/`)) return pkg;
  }
  return undefined;
}

function globOverlapsDir(resolvedPattern: string, childDir: string): boolean {
  const patSegs = resolvedPattern.split("/");
  const childSegs = childDir.split("/");
  for (const [i, childSeg] of childSegs.entries()) {
    const patSeg = patSegs[i];
    if (patSeg === undefined) return false;
    if (patSeg === "**") return true;
    if (!matchesAny([patSeg], childSeg, { caseInsensitive: true })) return false;
  }
  return true;
}

function checkPackageSourcePath(
  pkg: HaskellPackage,
  relPath: string,
  children: readonly HaskellPackage[],
  packagesByPrefix: readonly HaskellPackage[],
): void {
  if (children.length > 0 && relPath === "") {
    throw new Error(
      `package ${pkg.name} references root path . overlapping nested package ${(children[0] as HaskellPackage).name}`,
    );
  }
  const resolved = normalizeRepoPath(pkg.dir ? `${pkg.dir}/${relPath}` : relPath);
  if (relPath.includes("*") || relPath.includes("?")) {
    for (const child of children) {
      if (globOverlapsDir(resolved, child.dir)) {
        throw new Error(
          `package ${pkg.name} references wildcard path ${relPath} overlapping nested package ${child.name}`,
        );
      }
    }
    return;
  }
  const resolvedLower = resolved.toLowerCase();
  const ancestorChild = children.find((child) => child.dir.toLowerCase().startsWith(`${resolvedLower}/`));
  if (ancestorChild) {
    throw new Error(`package ${pkg.name} references path ${relPath} containing nested package ${ancestorChild.name}`);
  }
  const owner = findPackageOwner(resolved, packagesByPrefix) as HaskellPackage;
  if (owner.name !== pkg.name) {
    throw new Error(`package ${pkg.name} references path ${relPath} inside nested package ${owner.name}`);
  }
}

function validateNoNestedSourceOverlap(packagesByPrefix: readonly HaskellPackage[]): void {
  for (const pkg of packagesByPrefix) {
    const lowerDir = caseFold(pkg.dir);
    const children = packagesByPrefix.filter(
      (other) => other.name !== pkg.name && (lowerDir === "" || other.dir.toLowerCase().startsWith(`${lowerDir}/`)),
    );
    for (const relPath of pkg.sourcePaths) {
      checkPackageSourcePath(pkg, relPath, children, packagesByPrefix);
    }
  }
}

async function scanPackageSourcePragmas(
  repo: RepoContext,
  revision: string,
  files: readonly string[],
  packagesByPrefix: readonly HaskellPackage[],
): Promise<void> {
  const hsFiles: string[] = [];
  for (const file of files) {
    const owner = findPackageOwner(file, packagesByPrefix);
    if (!owner) continue;
    const lower = file.toLowerCase();
    if (PREPROCESSOR_SOURCE_EXTS.some((ext) => lower.endsWith(ext))) {
      throw new Error(`package ${owner.name} contains unmodeled preprocessor source: ${file}`);
    }
    if (HASKELL_SOURCE_EXTS.some((ext) => lower.endsWith(ext))) hsFiles.push(file);
  }
  await Promise.all(
    hsFiles.map(async (file) => {
      const owner = findPackageOwner(file, packagesByPrefix) as HaskellPackage;
      const content = await readSnapshotBlob(repo, revision, file);
      if (content === undefined) throw new Error(`unreadable Haskell source file: ${file}`);
      const pragmaReasons = parseHaskellPragmas(content, file);
      for (const reason of pragmaReasons) {
        owner.unresolvedReasons.push(`package ${owner.name} ${reason}`);
      }
    }),
  );
}

function buildDependencyMaps(packages: readonly HaskellPackage[]): {
  byName: Map<string, HaskellPackage>;
  reverseDeps: Map<string, Set<string>>;
} {
  const byName = new Map<string, HaskellPackage>();
  const lowerNames = new Set<string>();
  const lowerDirs = new Set<string>();
  const reverseDeps = new Map<string, Set<string>>();
  for (const pkg of packages) {
    const lowerDir = caseFold(pkg.dir);
    if (lowerDirs.has(lowerDir)) throw new Error(`case-colliding Haskell package directory: ${pkg.dir}`);
    lowerDirs.add(lowerDir);
    const lower = pkg.name.toLowerCase();
    if (lowerNames.has(lower)) throw new Error(`duplicate Haskell package name: ${lower}`);
    lowerNames.add(lower);
    byName.set(pkg.name, pkg);
    reverseDeps.set(pkg.name, new Set<string>());
  }
  for (const pkg of packages) {
    for (const dep of pkg.buildDepends) {
      if (!byName.has(dep)) continue;
      (reverseDeps.get(dep) as Set<string>).add(pkg.name);
    }
  }
  return { byName, reverseDeps };
}

async function discoverWorkspace(
  repo: RepoContext,
  revision: string,
  rawFiles: readonly string[],
): Promise<HaskellWorkspace | null> {
  const files = [...new Set(rawFiles.map(normalizeRepoPath))];
  const rootInfo = resolveWorkspaceRoot(files, repo.config);
  if (!rootInfo) return null;
  const discovered = await discoverCabalPaths({ rootInfo, repo, revision, files });
  const packages = await Promise.all(
    discovered.cabalPaths.map((cabalPath) => loadPackage({ repo, revision, files, cabalPath })),
  );
  const { byName, reverseDeps } = buildDependencyMaps(packages);
  const packagesByPrefix = [...packages].sort(
    (left, right) => right.dir.length - left.dir.length || compareText(left.dir, right.dir),
  );
  validateNoNestedSourceOverlap(packagesByPrefix);
  await scanPackageSourcePragmas(repo, revision, files, packagesByPrefix);
  return {
    buildTool: rootInfo.buildTool,
    manifests: discovered.manifests,
    workspaceUnresolvedReasons: discovered.workspaceUnresolvedReasons,
    byName,
    packagesByPrefix,
    reverseDeps,
  };
}

function mergeReverseDeps(candidate: HaskellWorkspace, base: HaskellWorkspace | null): Map<string, Set<string>> {
  const merged = new Map<string, Set<string>>();
  for (const [pkg, deps] of candidate.reverseDeps) merged.set(pkg, new Set<string>(deps));
  if (!base) return merged;
  for (const [pkg, deps] of base.reverseDeps) {
    const bucket = merged.get(pkg);
    if (!bucket) continue;
    for (const dep of deps) {
      if (candidate.byName.has(dep)) bucket.add(dep);
    }
  }
  return merged;
}

function addReason(selected: Map<string, Set<string>>, pkgName: string, reason: string): void {
  const bucket = selected.get(pkgName) ?? new Set<string>();
  bucket.add(reason);
  selected.set(pkgName, bucket);
}

function propagateReverseDeps(params: {
  startPkg: string;
  originPath: string;
  suffix: string;
  workspace: HaskellWorkspace;
  reverse: ReadonlyMap<string, ReadonlySet<string>>;
  selected: Map<string, Set<string>>;
}): void {
  const { startPkg, originPath, suffix, workspace, reverse, selected } = params;
  const visited = new Set<string>([startPkg]);
  let frontier = new Map<string, string>([[startPkg, `haskell:${startPkg}`]]);
  workspace.byName.forEach(() => {
    const nextFrontier = new Map<string, string>();
    for (const [currentPkg, chain] of frontier) {
      for (const depPkg of [...(reverse.get(currentPkg) as ReadonlySet<string>)].sort(compareText)) {
        if (visited.has(depPkg)) continue;
        visited.add(depPkg);
        const nextChain = `${chain} → haskell:${depPkg}`;
        addReason(selected, depPkg, `${originPath} → ${nextChain} (build-depends${suffix})`);
        nextFrontier.set(depPkg, nextChain);
      }
    }
    frontier = nextFrontier;
  });
}

function includeWorkspaceHazards(
  workspace: HaskellWorkspace,
  reverse: ReadonlyMap<string, ReadonlySet<string>>,
  selected: Map<string, Set<string>>,
): void {
  if (selected.size === 0) return;
  if (workspace.workspaceUnresolvedReasons.length > 0) {
    for (const pkgName of workspace.byName.keys()) {
      addReason(selected, pkgName, `haskell:${pkgName} (workspace compile-time/preprocessor hazard)`);
    }
    return;
  }
  for (const pkg of workspace.byName.values()) {
    if (pkg.unresolvedReasons.length === 0) continue;
    addReason(selected, pkg.name, `haskell:${pkg.name} (compile-time/preprocessor hazard)`);
    propagateReverseDeps({
      startPkg: pkg.name,
      originPath: pkg.cabalPath,
      suffix: ", hazard",
      workspace,
      reverse,
      selected,
    });
  }
}

function resolveExplicitTypecheckArgv(
  pkg: HaskellPackage,
  buildTool: HaskellBuildTool,
  config: SupermanConfig,
): string[] | undefined {
  const configured = config.affected?.typecheck.projects?.find(
    (project) =>
      project.command[0] === buildTool &&
      (project.id === `haskell:${pkg.name}` || matchesAny(project.match, pkg.cabalPath)),
  );
  if (configured) return [...configured.command];
  const gateCmd = typecheckArgvs(config.gates.typecheck).find((argv) => argv[0] === buildTool);
  if (!gateCmd) return undefined;
  if (buildTool === "cabal") {
    if (
      (gateCmd[1] === "build" || gateCmd[1] === "v2-build") &&
      gateCmd.slice(2).every((flag) => SAFE_CABAL_BUILD_FLAGS.has(flag))
    ) {
      return ["cabal", "build", pkg.name, "--enable-tests", "--enable-benchmarks"];
    }
    return undefined;
  }
  if (gateCmd[1] === "build" && gateCmd.slice(2).every((flag) => SAFE_STACK_BUILD_FLAGS.has(flag))) {
    return gateCmd.includes("--bench")
      ? ["stack", "build", pkg.name, "--test", "--no-run-tests", "--bench", "--no-run-benchmarks"]
      : ["stack", "build", pkg.name, "--test", "--no-run-tests"];
  }
  return undefined;
}

function evaluateTypecheckVerification(
  selectedNames: readonly string[],
  workspace: HaskellWorkspace,
  config: SupermanConfig,
): {
  status: "verified" | "unavailable";
  reason: string;
  argvByPkg: Map<string, string[]>;
} {
  const unresolved: string[] = [...workspace.workspaceUnresolvedReasons];
  for (const pkg of workspace.byName.values()) {
    unresolved.push(...pkg.unresolvedReasons);
  }
  if (unresolved.length > 0 && selectedNames.length > 0) {
    return {
      status: "unavailable",
      reason: [...new Set(unresolved)].sort(compareText).join("; "),
      argvByPkg: new Map(),
    };
  }
  const argvByPkg = new Map<string, string[]>();
  for (const pkgName of selectedNames) {
    const pkg = workspace.byName.get(pkgName) as HaskellPackage;
    const argv = resolveExplicitTypecheckArgv(pkg, workspace.buildTool, config);
    if (!argv) {
      return {
        status: "unavailable",
        reason: `missing verified explicit Haskell typecheck argv for package ${pkgName}`,
        argvByPkg: new Map(),
      };
    }
    argvByPkg.set(pkgName, argv);
  }
  return {
    status: "verified",
    reason: "verified Cabal/Stack package graph, compiler inputs, and explicit argv",
    argvByPkg,
  };
}

function collectTransitiveDeps(pkgName: string, workspace: HaskellWorkspace): Set<string> {
  const closure = new Set<string>([pkgName]);
  for (const current of closure) {
    const pkg = workspace.byName.get(current) as HaskellPackage;
    for (const dep of pkg.buildDepends) {
      if (workspace.byName.has(dep)) closure.add(dep);
    }
  }
  return closure;
}

function collectPackageFiles(
  pkgNames: ReadonlySet<string>,
  allFiles: readonly string[],
  candidate: HaskellWorkspace,
  base: HaskellWorkspace | null,
): string[] {
  const owned: string[] = [];
  for (const file of allFiles) {
    const candOwner = findPackageOwner(file, candidate.packagesByPrefix);
    const baseOwner = base ? findPackageOwner(file, base.packagesByPrefix) : undefined;
    if ((candOwner && pkgNames.has(candOwner.name)) || (baseOwner && pkgNames.has(baseOwner.name))) {
      owned.push(file);
    }
  }
  return owned;
}

function selectAffectedPackages(params: {
  touches: readonly PathTouch[];
  candidate: HaskellWorkspace;
  base: HaskellWorkspace | null;
  reverse: ReadonlyMap<string, ReadonlySet<string>>;
}): { claimed: string[]; selected: Map<string, Set<string>> } {
  const { touches, candidate, base, reverse } = params;
  const claimed = new Set<string>();
  const selected = new Map<string, Set<string>>();
  for (const touch of touches) {
    const candOwner = findPackageOwner(touch.path, candidate.packagesByPrefix);
    const baseOwner = base ? findPackageOwner(touch.path, base.packagesByPrefix) : undefined;
    if (baseOwner && !candidate.byName.has(baseOwner.name)) {
      throw new Error(`Haskell package ${baseOwner.name} owning ${touch.path} was removed; full run required`);
    }
    const owners = [...new Set([candOwner?.name, baseOwner?.name].filter((name): name is string => Boolean(name)))];
    if (owners.length === 0) continue;
    claimed.add(touch.path);
    const suffix = touch.tag === "changed" ? "" : `, ${touch.tag}`;
    for (const ownerName of owners) {
      addReason(selected, ownerName, `${touch.path} → haskell:${ownerName} (package-file${suffix})`);
      propagateReverseDeps({
        startPkg: ownerName,
        originPath: touch.path,
        suffix,
        workspace: candidate,
        reverse,
        selected,
      });
    }
  }
  includeWorkspaceHazards(candidate, reverse, selected);
  return { claimed: [...claimed].sort(compareText), selected };
}

async function evaluateHaskellProvider(input: AffectedProviderInput): Promise<ProviderOutput> {
  const [candidate, base] = await Promise.all([
    discoverWorkspace(input.repo, input.head, input.repo.candidateFiles),
    hasHaskellRoot(input.repo.baseFiles)
      ? discoverWorkspace(input.repo, input.base, input.repo.baseFiles)
      : Promise.resolve(null),
  ]);
  if (!candidate) throw new Error("Haskell workspace manifest removed; full run required");

  const touches = expandChangedPaths(input.changed);
  const allFiles = [
    ...new Set(
      [...input.repo.baseFiles, ...input.repo.candidateFiles, ...touches.map((t) => t.path)].map(normalizeRepoPath),
    ),
  ].sort(compareText);
  const { claimed, selected } = selectAffectedPackages({
    touches,
    candidate,
    base,
    reverse: mergeReverseDeps(candidate, base),
  });
  const selectedNames = [...selected.keys()].sort(compareText);
  const tc = evaluateTypecheckVerification(selectedNames, candidate, input.repo.config);
  const targets: ProviderTarget[] = [];
  for (const pkgName of selectedNames) {
    const pkg = candidate.byName.get(pkgName) as HaskellPackage;
    const tcArgv = tc.argvByPkg.get(pkgName);
    if (!pkg.hasTestSuite && !tcArgv) continue;
    targets.push({
      id: `haskell:${pkgName}`,
      kind: "ordinary",
      files: collectPackageFiles(collectTransitiveDeps(pkgName, candidate), allFiles, candidate, base),
      reasons: [...(selected.get(pkgName) as Set<string>)].sort(compareText),
      commands: {
        ...(pkg.hasTestSuite ? { test: [candidate.buildTool, "test", pkgName] } : {}),
        ...(tcArgv ? { typecheck: tcArgv } : {}),
      },
      ...(candidate.manifests.length > 0 ? { nonImportInputs: candidate.manifests } : {}),
    });
  }
  return {
    targets,
    claimed,
    precision: "package",
    confidence: "exact",
    typecheckGraph: { status: tc.status, reason: tc.reason },
  };
}

export function createHaskellProvider(): AffectedProvider {
  return {
    id: "haskell",
    version: PROVIDER_VERSION,
    async detect(repo) {
      return hasHaskellRoot(repo.candidateFiles) || hasHaskellRoot(repo.baseFiles);
    },
    async affected(input) {
      return evaluateHaskellProvider(input);
    },
  };
}
