/**
 * Nx monorepo affected provider (Ticket 15, ADR 0010, spec §5.4–5.7).
 * Recorded against `nx 24.1.1`:
 * - Native graph: `nx graph --file=<tmp.json>` (cleaned up in `finally`)
 * - Affected query: `nx show projects --affected --base=<base> --head=<head> --json`
 * - Non-interactive env: `CI=true NX_DAEMON=false NX_INTERACTIVE=false`
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchesAny } from "../glob.ts";
import { asObject, nonEmptyText } from "../json.ts";
import {
  assertSupportedGlobPattern,
  evaluateMonorepoGraph,
  findRepoFiles,
  hasRepoFile,
  isSafeGitRevision,
  type MonorepoProjectNode,
  normalizeRelativeRepoInput,
  parseJsonStrict,
  runMonorepoTool,
  uniqueChangedPaths,
} from "./monorepoShared.ts";
import type { AffectedProvider, AffectedProviderInput } from "./types.ts";

const NX_RECORDED_VERSION = "nx 24.1.1";
const NX_ENV: Record<string, string> = {
  CI: "true",
  NX_DAEMON: "false",
  NX_INTERACTIVE: "false",
};
const WORKSPACE_ROOT_PREFIX = "{workspaceRoot}/";

type ParsedNxNode = {
  id: string;
  root: string;
  dependencies: string[];
  extraInputPatterns: string[];
};

function extractWorkspaceRootPatternsFromList(rawList: unknown, label: string): string[] {
  if (!Array.isArray(rawList)) return [];
  const patterns: string[] = [];
  for (const item of rawList) {
    const fileset = typeof item === "string" ? item : nonEmptyText(asObject(item)?.fileset);
    if (!fileset) continue;
    if (fileset.startsWith(`!${WORKSPACE_ROOT_PREFIX}`)) {
      throw new Error(`${label} uses unsupported negated workspaceRoot pattern: ${fileset}`);
    }
    if (fileset.includes("{workspaceRoot}") && !fileset.startsWith(WORKSPACE_ROOT_PREFIX)) {
      throw new Error(`${label} uses unsupported workspaceRoot pattern: ${fileset}`);
    }
    if (fileset.includes("{projectRoot}") && fileset.split(/[\\/]/u).includes("..")) {
      throw new Error(`${label} uses unsupported parent-traversal projectRoot pattern: ${fileset}`);
    }
    if (!fileset.startsWith(WORKSPACE_ROOT_PREFIX)) continue;
    const rawPattern = fileset.slice(WORKSPACE_ROOT_PREFIX.length);
    assertSupportedGlobPattern(rawPattern, label);
    patterns.push(normalizeRelativeRepoInput(rawPattern, `${label} has invalid workspaceRoot pattern`));
  }
  return patterns;
}

function collectNamedInputPatterns(rawNamedInputs: unknown, label: string): string[] {
  const obj = asObject(rawNamedInputs);
  if (!obj) return [];
  const patterns: string[] = [];
  for (const rawList of Object.values(obj)) {
    patterns.push(...extractWorkspaceRootPatternsFromList(rawList, label));
  }
  return patterns;
}

function collectTargetInputPatterns(rawTargets: unknown, label: string): string[] {
  const obj = asObject(rawTargets);
  if (!obj) return [];
  const patterns: string[] = [];
  for (const rawTarget of Object.values(obj)) {
    const targetObj = asObject(rawTarget);
    if (!targetObj) continue;
    patterns.push(...extractWorkspaceRootPatternsFromList(targetObj.inputs, label));
  }
  return patterns;
}

function parseNxDependencies(
  nodeId: string,
  rawEdges: unknown,
  nodes: Record<string, unknown>,
  externalNodes: Record<string, unknown> | undefined,
): Set<string> {
  if (!Array.isArray(rawEdges)) {
    throw new Error(`nx graph is missing dependency list for project ${nodeId}`);
  }
  const deps = new Set<string>();
  for (const rawEdge of rawEdges) {
    const edge = asObject(rawEdge);
    const source = edge ? nonEmptyText(edge.source) : undefined;
    const target = edge ? nonEmptyText(edge.target) : undefined;
    if (source !== nodeId || !target) {
      throw new Error(`nx graph contains malformed dependency edge for project ${nodeId}`);
    }
    if (Object.hasOwn(nodes, target)) {
      deps.add(target);
      continue;
    }
    if (externalNodes && Object.hasOwn(externalNodes, target)) continue;
    throw new Error(`nx graph dependency for ${nodeId} references unknown target: ${target}`);
  }
  return deps;
}

function parseNxGraph(raw: string): ParsedNxNode[] {
  const parsed = asObject(parseJsonStrict(raw, "nx graph --file"));
  const graph = parsed ? asObject(parsed.graph) : undefined;
  const nodes = graph ? asObject(graph.nodes) : undefined;
  const dependencies = graph ? asObject(graph.dependencies) : undefined;
  if (!nodes || !dependencies) {
    throw new Error("nx graph JSON is missing required graph.nodes or graph.dependencies");
  }
  const externalNodes = asObject((graph as Record<string, unknown>).externalNodes);
  const projects: ParsedNxNode[] = [];

  for (const [nodeId, rawNode] of Object.entries(nodes)) {
    const node = asObject(rawNode);
    const data = node ? asObject(node.data) : undefined;
    const root = data ? nonEmptyText(data.root) : undefined;
    if (!root) {
      throw new Error(`nx graph node ${nodeId} is missing data.root`);
    }
    const dataObj = data as Record<string, unknown>;
    const deps = parseNxDependencies(nodeId, dependencies[nodeId], nodes, externalNodes);
    if (dataObj.implicitDependencies !== undefined) {
      if (!Array.isArray(dataObj.implicitDependencies)) {
        throw new Error(`nx graph node ${nodeId} has malformed implicitDependencies`);
      }
      for (const rawDep of dataObj.implicitDependencies) {
        const dep = nonEmptyText(rawDep);
        if (!dep || dep.startsWith("!") || dep.includes("*")) {
          throw new Error(`nx project ${nodeId} uses non-static implicitDependency: ${String(rawDep)}`);
        }
        if (!Object.hasOwn(nodes, dep)) {
          throw new Error(`nx project ${nodeId} references unknown implicitDependency: ${dep}`);
        }
        deps.add(dep);
      }
    }
    const extraInputPatterns = [
      ...collectNamedInputPatterns(dataObj.namedInputs, `nx project ${nodeId} namedInputs`),
      ...collectTargetInputPatterns(dataObj.targets, `nx project ${nodeId} targets`),
    ];
    projects.push({ id: nodeId, root, dependencies: [...deps], extraInputPatterns });
  }
  return projects;
}

function parseNxAffectedList(raw: string): string[] {
  const parsed = parseJsonStrict(raw, "nx show projects --affected --json");
  if (!Array.isArray(parsed)) {
    throw new Error("nx show projects --affected --json did not return a JSON array");
  }
  const result: string[] = [];
  for (const entry of parsed) {
    const id = nonEmptyText(entry);
    if (!id) throw new Error("nx show projects --affected --json contains a non-string or empty project id");
    result.push(id);
  }
  return result;
}

function parseNxJsonInputs(
  nxJsonRaw: string | undefined,
  projectIds: ReadonlySet<string>,
): { globalPatterns: string[]; projectExtraPatterns: Map<string, string[]> } {
  const projectExtraPatterns = new Map<string, string[]>();
  if (nxJsonRaw === undefined) return { globalPatterns: [], projectExtraPatterns };
  const root = asObject(parseJsonStrict(nxJsonRaw, "nx.json"));
  if (!root) throw new Error("nx.json returned non-object JSON");
  if (root.extends !== undefined) {
    throw new Error("nx.json extends is unsupported; inherited workspace inputs force full mode");
  }
  const globalPatterns = [
    ...collectNamedInputPatterns(root.namedInputs, "nx.json namedInputs"),
    ...collectTargetInputPatterns(root.targetDefaults, "nx.json targetDefaults"),
  ];
  const implicitDeps = asObject(root.implicitDependencies);
  if (implicitDeps) {
    for (const [rawPattern, targetSpec] of Object.entries(implicitDeps)) {
      if (rawPattern.startsWith("!")) {
        throw new Error(`nx.json implicitDependencies uses unsupported negated pattern: ${rawPattern}`);
      }
      assertSupportedGlobPattern(rawPattern, "nx.json implicitDependencies");
      const pattern = normalizeRelativeRepoInput(rawPattern, "nx.json implicitDependencies has invalid path");
      if (targetSpec === "*") {
        globalPatterns.push(pattern);
        continue;
      }
      if (!Array.isArray(targetSpec)) {
        throw new Error(`nx.json implicitDependencies entry ${rawPattern} has unsupported target specification`);
      }
      for (const rawTarget of targetSpec) {
        const targetId = nonEmptyText(rawTarget);
        if (!targetId || !projectIds.has(targetId)) {
          throw new Error(`nx.json implicitDependencies references unknown project: ${String(rawTarget)}`);
        }
        const bucket = projectExtraPatterns.get(targetId) ?? [];
        bucket.push(pattern);
        projectExtraPatterns.set(targetId, bucket);
      }
    }
  }
  return { globalPatterns, projectExtraPatterns };
}

function findNxGlobalTrigger(changedPaths: readonly string[], globalPatterns: readonly string[]): string | undefined {
  for (const path of changedPaths) {
    const base = (path.split("/").at(-1) as string).toLowerCase();
    if (base === "project.json") return `nx project config changed: ${path}`;
  }
  for (const path of changedPaths) {
    if (matchesAny(globalPatterns, path)) {
      return `nx workspace global input changed: ${path}`;
    }
  }
  return undefined;
}

async function readNxNativeGraph(input: AffectedProviderInput): Promise<ParsedNxNode[]> {
  const tempDir = mkdtempSync(join(tmpdir(), "superman-nx-graph-"));
  const graphFile = join(tempDir, "graph.json");
  try {
    await runMonorepoTool({
      providerId: "nx",
      argv: ["nx", "graph", `--file=${graphFile}`],
      cwd: input.repo.root,
      env: input.repo.env,
      extraEnv: NX_ENV,
      host: input.repo.host,
    });
    let graphRaw: string;
    try {
      graphRaw = readFileSync(graphFile, "utf8");
    } catch {
      throw new Error("nx graph --file succeeded without writing graph JSON");
    }
    return parseNxGraph(graphRaw);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** Creates the built-in `nx` monorepo provider (recorded against nx 24.1.1). */
export function createNxProvider(): AffectedProvider {
  return {
    id: "nx",
    version: NX_RECORDED_VERSION,
    async detect(repo) {
      return hasRepoFile(repo.candidateFiles, ["nx.json"]);
    },
    async affected(input: AffectedProviderInput) {
      if (input.repo.staged || !isSafeGitRevision(input.base) || !isSafeGitRevision(input.head)) {
        throw new Error("nx affected requires committed git base/head revisions; staged index diffs force full mode");
      }
      const parsedNodes = await readNxNativeGraph(input);
      const changedPaths = uniqueChangedPaths(input.changed);
      const projectIds = new Set(parsedNodes.map((node) => node.id));
      const nxConfigFiles = findRepoFiles(input.repo.candidateFiles, ["nx.json"]);
      if (nxConfigFiles.length > 1) {
        throw new Error(`nx workspace has conflicting config files: ${nxConfigFiles.join(", ")}`);
      }
      let nxJsonRaw: string | undefined;
      if (nxConfigFiles.length === 1) {
        const configPath = nxConfigFiles[0] as string;
        nxJsonRaw = await input.repo.readBlob(input.head, configPath);
        if (nxJsonRaw === undefined) {
          throw new Error(`nx workspace is missing readable ${configPath}`);
        }
      } else {
        nxJsonRaw = await input.repo.readBlob(input.head, "nx.json");
      }
      const { globalPatterns, projectExtraPatterns } = parseNxJsonInputs(nxJsonRaw, projectIds);
      const globalTriggerReason = findNxGlobalTrigger(changedPaths, globalPatterns);
      const allKnownFiles = [...new Set([...input.repo.baseFiles, ...input.repo.candidateFiles, ...changedPaths])];
      const projects: MonorepoProjectNode[] = parsedNodes.map((node) => {
        const patterns = [...node.extraInputPatterns, ...(projectExtraPatterns.get(node.id) ?? [])];
        const extraInputs = allKnownFiles.filter((file) => matchesAny(patterns, file));
        return {
          id: node.id,
          root: node.root,
          dependencies: node.dependencies,
          extraInputs,
        };
      });

      let reportedAffected: string[] = [];
      if (changedPaths.length > 0) {
        const affectedOut = await runMonorepoTool({
          providerId: "nx",
          argv: ["nx", "show", "projects", "--affected", `--base=${input.base}`, `--head=${input.head}`, "--json"],
          cwd: input.repo.root,
          env: input.repo.env,
          extraEnv: NX_ENV,
          host: input.repo.host,
        });
        reportedAffected = parseNxAffectedList(affectedOut.stdout);
      }

      return evaluateMonorepoGraph(
        {
          providerId: "nx",
          precision: "project",
          projects,
          reportedAffected,
          globalTriggerReason,
          compilerGraphVerified: true,
          compilerGraphReason: "verified nx native project graph and explicit complete-project typecheck argv",
        },
        input,
      );
    },
  };
}
