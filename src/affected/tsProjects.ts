/**
 * Independent TypeScript compiler-project reference verifier (`tsconfig.json`
 * `references` + explicit `tsrs` argv). A file/test import graph alone never
 * scopes a typecheck; absent/ambiguous references, unreferenced sibling
 * tsconfigs, unsafe compiler options, single-root-project configs, unverified
 * deno compiler-entry graphs, owned/unowned cross-boundary edges, or invalid
 * `tsrs` argv fall back to the full typecheck command (spec §5.7, §5.10,
 * ADR 0010, ADR 0016).
 */
import { posix } from "node:path";
import { type SupermanConfig, typecheckArgvs } from "../config.ts";
import { asObject, text } from "../json.ts";
import { compareText, normalizeRepoPath, type PathTouch } from "./forceFull.ts";
import {
  dirOf,
  isDeclFile,
  isTsJsFile,
  joinRepo,
  joinRepoDir,
  type MergedTsConfig,
  matchesAnchored,
  type TsResolutionEnv,
} from "./tsResolve.ts";
import type { ProviderTarget } from "./types.ts";

export type VerifiedProjectsResult =
  | {
      status: "verified";
      reason: string;
      targets: ProviderTarget[];
      claimed: string[];
    }
  | {
      status: "unavailable";
      reason: string;
      targets: [];
      claimed: [];
    }
  | {
      /** No compiler-project graph exists to verify, so this provider owns no typecheck scope for the change. */
      status: "not-applicable";
      reason: string;
      targets: [];
      claimed: [];
    };

type ConcreteProject = {
  id: string;
  tsconfigPath: string;
  dir: string;
  cfg: MergedTsConfig;
  references: string[];
  files: Set<string>;
  command: string[];
};

function resolveReferenceTsconfig(
  fromTsconfig: string,
  rawRefPath: string,
  fileSet: ReadonlySet<string>,
): string | undefined {
  const target = joinRepo(dirOf(fromTsconfig), rawRefPath);
  if (!target) return undefined;
  if (target.endsWith(".json") && fileSet.has(target)) return target;
  const asDir = `${target}/tsconfig.json`;
  return fileSet.has(asDir) ? asDir : undefined;
}

function isValidTsrsArgv(argv: readonly string[], allowProjectFlag: boolean): boolean {
  if (!argv.some((token) => token === "tsrs" || token.endsWith("/tsrs"))) return false;
  if (!argv.includes("--noEmit")) return false;
  if (
    argv.some((token) => token === "--fast" || token.startsWith("--fast=") || token === "-b" || token === "--build")
  ) {
    return false;
  }
  if (
    !allowProjectFlag &&
    argv.some(
      (token) => token === "-p" || token === "--project" || token.startsWith("-p=") || token.startsWith("--project="),
    )
  ) {
    return false;
  }
  return true;
}

function extractTsrsProjectArg(argv: readonly string[]): string | undefined {
  let found: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] as string;
    let raw: string | undefined;
    if (token === "-p" || token === "--project") {
      raw = argv[i + 1];
      i += 1;
    } else if (token.startsWith("-p=")) {
      raw = token.slice(3);
    } else if (token.startsWith("--project=")) {
      raw = token.slice(10);
    } else {
      continue;
    }
    if (!raw || raw.startsWith("-") || found !== undefined) return undefined;
    found = raw;
  }
  return found;
}

function matchesTsconfigTarget(rawProjectArg: string, tsconfigPath: string): boolean {
  const normalized = joinRepoDir("", rawProjectArg);
  if (normalized === undefined) return false;
  const clean = normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
  if (clean === tsconfigPath) return true;
  const asDir = clean ? `${clean}/tsconfig.json` : "tsconfig.json";
  return asDir === tsconfigPath;
}

function resolveProjectArgv(projectId: string, tsconfigPath: string, config: SupermanConfig): string[] | undefined {
  const configured = config.affected?.typecheck.projects;
  if (configured?.length) {
    const match = configured.find((p) => p.id === projectId || normalizeRepoPath(p.root) === projectId);
    if (!match || !isValidTsrsArgv(match.command, true)) return undefined;
    const projectArg = extractTsrsProjectArg(match.command);
    if (!projectArg || !matchesTsconfigTarget(projectArg, tsconfigPath)) return undefined;
    return [...match.command];
  }
  const base = typecheckArgvs(config.gates.typecheck);
  if (base.length !== 1) return undefined;
  const argv = base[0] as readonly string[];
  if (!isValidTsrsArgv(argv, false)) return undefined;
  return [...argv, "-p", tsconfigPath];
}

function hasPathEscape(pattern: string): boolean {
  const cleaned = pattern.replaceAll("\\", "/");
  return cleaned.startsWith("/") || cleaned === ".." || cleaned.startsWith("../") || cleaned.includes("/../");
}

function expandTsconfigPattern(dir: string, pattern: string): string[] {
  const noLead = pattern.startsWith("./") ? pattern.slice(2) : pattern;
  const clean = noLead.endsWith("/") ? noLead.slice(0, -1) : noLead;
  const prefixed = dir ? (clean && clean !== "." ? `${dir}/${clean}` : dir) : clean === "." ? "" : clean;
  if (!prefixed) return ["**"];
  if (prefixed.includes("*") || prefixed.includes("?")) return [prefixed];
  return [prefixed, `${prefixed}/**`];
}

function collectProjectFiles(
  cfg: MergedTsConfig,
  allFiles: readonly string[],
): { ok: true; files: Set<string> } | { ok: false; reason: string } {
  const filesSpec = cfg.filesSpec;
  const includeSpec = cfg.includeSpec;
  const excludeSpec = cfg.excludeSpec;
  for (const p of [...(filesSpec?.entries ?? []), ...(includeSpec?.entries ?? []), ...(excludeSpec?.entries ?? [])]) {
    if (hasPathEscape(p)) {
      return { ok: false, reason: `compiler project ${cfg.path} uses out-of-project path pattern "${p}"` };
    }
  }
  const owned = new Set<string>([cfg.path, ...cfg.extendsChain]);
  const excludePatterns = excludeSpec
    ? excludeSpec.entries.flatMap((p) => expandTsconfigPattern(excludeSpec.dir, p))
    : [];
  const includePatterns = includeSpec
    ? includeSpec.entries.flatMap((p) => expandTsconfigPattern(includeSpec.dir, p))
    : filesSpec
      ? []
      : [cfg.dir ? `${cfg.dir}/**` : "**"];

  if (filesSpec) {
    for (const explicit of filesSpec.entries) {
      const resolved = joinRepo(filesSpec.dir, explicit);
      if (resolved) owned.add(resolved);
    }
  }
  for (const file of allFiles) {
    if (!isTsJsFile(file)) continue;
    if (!matchesAnchored(includePatterns, file)) continue;
    if (matchesAnchored(excludePatterns, file)) continue;
    owned.add(file);
  }
  return { ok: true, files: owned };
}

function validateCompilerOptions(cfg: MergedTsConfig): string | undefined {
  const opts = cfg.compilerOptions;
  if (opts.composite !== true) {
    return `referenced compiler project ${cfg.path} is missing compilerOptions.composite: true`;
  }
  if (opts.noEmit === true) {
    return `referenced compiler project ${cfg.path} sets incompatible compilerOptions.noEmit: true`;
  }
  if (opts.disableSourceOfProjectReferenceRedirect === true) {
    return `referenced compiler project ${cfg.path} sets incompatible compilerOptions.disableSourceOfProjectReferenceRedirect: true`;
  }
  if (opts.typeRoots !== undefined) {
    return `compiler project ${cfg.path} uses unmodeled compilerOptions.typeRoots`;
  }
  if (opts.rootDirs !== undefined) {
    return `compiler project ${cfg.path} uses unmodeled compilerOptions.rootDirs`;
  }
  return undefined;
}

function extractRawReferences(cfg: MergedTsConfig): string[] | undefined {
  const refs = cfg.raw.references;
  if (refs === undefined) return [];
  if (!Array.isArray(refs)) return undefined;
  const paths: string[] = [];
  for (const entry of refs) {
    const refPath = text(asObject(entry)?.path);
    if (!refPath) return undefined;
    paths.push(refPath);
  }
  return paths;
}

function isSolutionOnlyConfig(cfg: MergedTsConfig): boolean {
  return (
    Array.isArray(cfg.raw.references) &&
    cfg.raw.references.length > 0 &&
    cfg.filesSpec !== undefined &&
    cfg.filesSpec.entries.length === 0 &&
    cfg.includeSpec === undefined
  );
}

function projectIdForTsconfig(tsconfigPath: string): string {
  const dir = dirOf(tsconfigPath);
  const base = posix.basename(tsconfigPath);
  if (base === "tsconfig.json") return dir || "root";
  const stem = base.slice(0, -".json".length);
  return dir ? `${dir}/${stem}` : stem;
}

function findCycleError(refsMap: ReadonlyMap<string, readonly string[]>): string | undefined {
  const reverse = new Map<string, string[]>();
  const outDeg = new Map<string, number>();
  for (const [node, deps] of refsMap.entries()) {
    outDeg.set(node, deps.length);
    for (const dep of deps) {
      const list = reverse.get(dep) ?? [];
      list.push(node);
      reverse.set(dep, list);
    }
  }
  const ready = [...outDeg.keys()].filter((n) => outDeg.get(n) === 0);
  let resolved = 0;
  for (const _ of new Uint8Array(outDeg.size)) {
    if (ready.length === 0) break;
    const cur = ready.pop() as string;
    resolved += 1;
    for (const parent of reverse.get(cur) ?? []) {
      const next = (outDeg.get(parent) as number) - 1;
      outDeg.set(parent, next);
      if (next === 0) ready.push(parent);
    }
  }
  return resolved === outDeg.size ? undefined : "cyclic tsconfig project references detected";
}

function computeTransitiveRefs(start: string, refsMap: ReadonlyMap<string, readonly string[]>): Set<string> {
  const visited = new Set<string>();
  const queue = [start];
  for (const _ of new Uint8Array(refsMap.size)) {
    for (const next of refsMap.get(queue.shift() as string) ?? []) {
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return visited;
}

function failUnavailable(reason: string): VerifiedProjectsResult {
  return { status: "unavailable", reason, targets: [], claimed: [] };
}

function discoverReferencedProjects(
  env: TsResolutionEnv,
): { ok: true; refs: Map<string, string[]>; concrete: string[] } | { ok: false; reason: string; noProjects?: boolean } {
  const roots = [...env.tsconfigs.values()].filter(
    (cfg) => Array.isArray(cfg.raw.references) && cfg.raw.references.length > 0,
  );
  if (roots.length === 0) {
    const malformed = [...env.tsconfigs.values()].find(
      (cfg) => cfg.raw.references !== undefined && !Array.isArray(cfg.raw.references),
    );
    if (malformed) return { ok: false, reason: `malformed references array in ${malformed.path}` };
    return {
      ok: false,
      noProjects: true,
      reason: "single-root-project or no tsconfig project references; falling back to full typecheck",
    };
  }
  // Every config's direct references are resolved once, so a cycle or a shared target is never re-entered: there is
  // no traversal state to lose, and a reference graph that points back at itself cannot recurse.
  type ReferenceResolution = { targets: string[]; reason?: string };
  const resolvedRefs = new Map<string, ReferenceResolution>();
  for (const cfg of env.tsconfigs.values()) {
    const rawRefs = extractRawReferences(cfg);
    if (rawRefs === undefined) {
      resolvedRefs.set(cfg.path, { targets: [], reason: `malformed references array in ${cfg.path}` });
      continue;
    }
    const targets: string[] = [];
    let reason: string | undefined;
    for (const rawRef of rawRefs) {
      const target = resolveReferenceTsconfig(cfg.path, rawRef, env.fileSet);
      if (!target) {
        reason = `compiler project ${cfg.path} references missing tsconfig "${rawRef}"`;
        break;
      }
      targets.push(target);
    }
    resolvedRefs.set(cfg.path, { targets, reason });
  }

  // Reachability is a monotone closure over at most one entry per config, so a fixed sweep count reaches it and no
  // already-seen guard is needed. Iterating the growing set is safe: a sweep only ever adds entries it then visits.
  const reachable = new Set<string>(roots.map((root) => root.path));
  for (const _ of new Uint8Array(env.tsconfigs.size)) {
    for (const cfgPath of reachable) {
      for (const target of resolvedRefs.get(cfgPath)?.targets ?? []) reachable.add(target);
    }
  }

  const refs = new Map<string, string[]>();
  const concreteSet = new Set<string>();
  const extendedPaths = new Set<string>();
  for (const cfgPath of reachable) {
    const cfg = env.tsconfigs.get(cfgPath);
    if (!cfg) return { ok: false, reason: `referenced compiler project ${cfgPath} is not loaded in tsconfig set` };
    const resolution = resolvedRefs.get(cfgPath) as ReferenceResolution;
    if (resolution.reason !== undefined) return { ok: false, reason: resolution.reason };
    for (const ext of cfg.extendsChain) extendedPaths.add(ext);
    if (!isSolutionOnlyConfig(cfg)) concreteSet.add(cfgPath);
    refs.set(cfgPath, [...new Set(resolution.targets)]);
  }

  const cycleErr = findCycleError(refs);
  if (cycleErr) return { ok: false, reason: cycleErr };

  for (const cfg of env.tsconfigs.values()) {
    if (!reachable.has(cfg.path) && !extendedPaths.has(cfg.path)) {
      return { ok: false, reason: `unreferenced tsconfig ${cfg.path} is outside verified project references` };
    }
  }

  for (const cfgPath of concreteSet) {
    for (const ref of refs.get(cfgPath) as string[]) {
      if (!concreteSet.has(ref)) {
        return { ok: false, reason: `compiler project ${cfgPath} references solution-only tsconfig ${ref}` };
      }
    }
  }

  const concrete = [...concreteSet];
  if (concrete.length < 2) {
    return {
      ok: false,
      reason: "fewer than two concrete compiler projects in tsconfig references; falling back to full typecheck",
    };
  }
  return { ok: true, refs, concrete };
}

function buildConcreteProjects(params: {
  concretePaths: readonly string[];
  refsMap: ReadonlyMap<string, readonly string[]>;
  env: TsResolutionEnv;
  allFiles: readonly string[];
  config: SupermanConfig;
}):
  | { ok: true; byPath: Map<string, ConcreteProject>; ownerByFile: Map<string, string> }
  | { ok: false; reason: string } {
  const { concretePaths, refsMap, env, allFiles, config } = params;
  const byPath = new Map<string, ConcreteProject>();
  const ownerByFile = new Map<string, string>();

  for (const cfgPath of concretePaths) {
    const cfg = env.tsconfigs.get(cfgPath) as MergedTsConfig;
    const optErr = validateCompilerOptions(cfg);
    if (optErr) return { ok: false, reason: optErr };
    const id = projectIdForTsconfig(cfgPath);
    const command = resolveProjectArgv(id, cfgPath, config);
    if (!command) return { ok: false, reason: `missing or incompatible explicit tsrs typecheck argv for ${cfgPath}` };
    const collected = collectProjectFiles(cfg, allFiles);
    if (!collected.ok) return collected;
    for (const file of collected.files) {
      if (!isTsJsFile(file)) continue;
      const existing = ownerByFile.get(file);
      if (existing) {
        return { ok: false, reason: `ambiguous overlapping compiler project ownership for ${file}` };
      }
      ownerByFile.set(file, cfgPath);
    }
    byPath.set(cfgPath, {
      id,
      tsconfigPath: cfgPath,
      dir: cfg.dir,
      cfg,
      references: [...(refsMap.get(cfgPath) ?? [])],
      files: collected.files,
      command,
    });
  }
  return { ok: true, byPath, ownerByFile };
}

function verifyCrossProjectEdges(
  forwardEdges: ReadonlyMap<string, ReadonlySet<string>>,
  ownerByFile: ReadonlyMap<string, string>,
  refsMap: ReadonlyMap<string, readonly string[]>,
): string | undefined {
  for (const [fromFile, targets] of forwardEdges.entries()) {
    const fromProj = ownerByFile.get(fromFile);
    for (const toFile of targets) {
      if (!isTsJsFile(toFile)) continue;
      const toProj = ownerByFile.get(toFile);
      if (!fromProj && !toProj) continue;
      if (!toProj) {
        return `owned file ${fromFile} imports unowned file ${toFile}`;
      }
      if (!fromProj) {
        return `unowned file ${fromFile} imports owned file ${toFile}`;
      }
      if (fromProj !== toProj && !computeTransitiveRefs(fromProj, refsMap).has(toProj)) {
        return `cross-project import ${fromFile} → ${toFile} is missing a verified tsconfig project reference from ${fromProj} to ${toProj}`;
      }
    }
  }
  return undefined;
}

function selectAffectedProjects(params: {
  touches: readonly PathTouch[];
  byPath: ReadonlyMap<string, ConcreteProject>;
  ownerByFile: ReadonlyMap<string, string>;
}): { targets: ProviderTarget[]; claimed: string[] } {
  const { touches, byPath, ownerByFile } = params;
  const reverse = new Map<string, Set<string>>();
  for (const proj of byPath.values()) reverse.set(proj.tsconfigPath, new Set());
  for (const proj of byPath.values()) {
    for (const ref of proj.references) (reverse.get(ref) as Set<string>).add(proj.tsconfigPath);
  }

  const selected = new Map<string, Set<string>>();
  const claimed = new Set<string>();

  for (const touch of touches) {
    const owner = ownerByFile.get(touch.path) ?? (byPath.has(touch.path) ? touch.path : undefined);
    if (!owner) continue;
    claimed.add(touch.path);
    const suffix = touch.tag === "changed" ? "" : `, ${touch.tag}`;
    const directReasons = selected.get(owner) ?? new Set<string>();
    directReasons.add(`${touch.path} → ${owner} (compiler-project${suffix})`);
    selected.set(owner, directReasons);

    const visited = new Set<string>([owner]);
    const queue: { cfgPath: string; chain: string }[] = [{ cfgPath: owner, chain: owner }];
    for (const _ of new Uint8Array(byPath.size)) {
      if (queue.length === 0) break;
      const cur = queue.shift() as { cfgPath: string; chain: string };
      // Every reverse-map source is a root config, and roots iterate in path order, so this walk is already stable.
      for (const dep of reverse.get(cur.cfgPath) ?? []) {
        if (visited.has(dep)) continue;
        visited.add(dep);
        const nextChain = `${cur.chain} → ${dep}`;
        const depReasons = selected.get(dep) ?? new Set<string>();
        depReasons.add(`${touch.path} → ${nextChain} (project-reference${suffix})`);
        selected.set(dep, depReasons);
        queue.push({ cfgPath: dep, chain: nextChain });
      }
    }
  }

  const targets: ProviderTarget[] = [...selected.entries()]
    .map(([cfgPath, reasons]) => {
      const proj = byPath.get(cfgPath) as ConcreteProject;
      return {
        id: `ts:project:${proj.id}`,
        kind: "ordinary" as const,
        files: [...proj.files].sort(compareText),
        commands: { typecheck: [...proj.command] },
        reasons: [...reasons].sort(compareText),
      };
    })
    .sort((a, b) => compareText(a.id, b.id));

  return { targets, claimed: [...claimed].sort(compareText) };
}

/** Independently verifies tsconfig project references, compiler options, cross-project imports, and explicit tsrs argv. */
export function evaluateTsCompilerProjects(params: {
  env: TsResolutionEnv;
  allFiles: readonly string[];
  forwardEdges: ReadonlyMap<string, ReadonlySet<string>>;
  touches: readonly PathTouch[];
  config: SupermanConfig;
}): VerifiedProjectsResult {
  const { env, allFiles, forwardEdges, touches, config } = params;
  if (env.denoConfigs.length > 0 || env.denoIssues.length > 0) {
    return failUnavailable("supplemental deno configuration requires full typecheck verification");
  }
  if (env.configIssues.length > 0) {
    return failUnavailable(`invalid TypeScript configuration: ${env.configIssues[0]}`);
  }
  const discovered = discoverReferencedProjects(env);
  if (!discovered.ok) {
    return discovered.noProjects
      ? { status: "not-applicable", reason: discovered.reason, targets: [], claimed: [] }
      : failUnavailable(discovered.reason);
  }

  const built = buildConcreteProjects({
    concretePaths: discovered.concrete,
    refsMap: discovered.refs,
    env,
    allFiles,
    config,
  });
  if (!built.ok) return failUnavailable(built.reason);

  const edgeErr = verifyCrossProjectEdges(forwardEdges, built.ownerByFile, discovered.refs);
  if (edgeErr) return failUnavailable(edgeErr);

  for (const touch of touches) {
    if (isDeclFile(touch.path) && !built.ownerByFile.has(touch.path)) {
      return failUnavailable(`ambient declaration ${touch.path} is outside verified compiler projects`);
    }
  }

  const { targets, claimed } = selectAffectedProjects({
    touches,
    byPath: built.byPath,
    ownerByFile: built.ownerByFile,
  });
  return {
    status: "verified",
    reason: "verified tsconfig project references and explicit tsrs argv",
    targets,
    claimed,
  };
}
