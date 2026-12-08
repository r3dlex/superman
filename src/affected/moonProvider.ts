/**
 * moon monorepo affected provider (Ticket 15, ADR 0010, spec §5.4–5.7).
 * Recorded against `moon 2.4.3`:
 * - Native graph: `moon project-graph --json`
 * - Affected query: `moon query projects --affected --downstream deep` with JSON stdin `{"files":[...]}`
 * - v2 fallback: `moon query affected --downstream deep` with JSON stdin `{"files":[...]}`
 */
import { asObject, nonEmptyText } from "../json.ts";
import { normalizeRepoPath } from "./forceFull.ts";
import {
  evaluateMonorepoGraph,
  hasRepoFile,
  type MonorepoProjectNode,
  parseJsonStrict,
  runMonorepoTool,
  uniqueChangedPaths,
} from "./monorepoShared.ts";
import type { AffectedProvider, AffectedProviderInput } from "./types.ts";

const MOON_RECORDED_VERSION = "moon 2.4.3";
const MOON_CONFIG_FILES = [".moon/workspace.yml", ".moon/workspace.yaml"] as const;
const MOON_PROJECT_CONFIG_BASENAMES = new Set([
  "moon.yml",
  "moon.yaml",
  "moon.pkl",
  "moon.toml",
  "moon.json",
  "moon.jsonc",
  "moon.hcl",
]);

type ParsedMoonGraph = {
  projects: MonorepoProjectNode[];
  sourceById: Map<string, string>;
};

type ParsedMoonAffected = {
  reportedAffected: string[];
  globalTriggerReason?: string;
  toolReasons: Map<string, string[]>;
};

function parseMoonProjectGraph(raw: string): ParsedMoonGraph {
  const parsed = asObject(parseJsonStrict(raw, "moon project-graph --json"));
  if (!parsed) throw new Error("moon project-graph --json returned non-object JSON");
  const graph = asObject(parsed.graph);
  const data = asObject(parsed.data);
  if (!graph || !data || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    throw new Error("moon project-graph --json is missing required graph.nodes, graph.edges, or data");
  }
  if (graph.edge_property !== undefined && graph.edge_property !== "directed") {
    throw new Error(`moon project-graph --json reported unsupported edge_property: ${String(graph.edge_property)}`);
  }

  const indexToId = new Map<number, string>();
  const indexedKeys = new Set<string>();
  const sourceById = new Map<string, string>();
  const depsById = new Map<string, Set<string>>();

  for (const rawIndex of graph.nodes) {
    if (!Number.isInteger(rawIndex)) {
      throw new Error("moon project-graph --json contains non-integer node index");
    }
    const nodeIndex = rawIndex as number;
    if (indexToId.has(nodeIndex)) {
      throw new Error(`moon project-graph --json contains duplicate node index: ${String(nodeIndex)}`);
    }
    const nodeKey = String(nodeIndex);
    const node = asObject(data[nodeKey]);
    const id = node ? nonEmptyText(node.id) : undefined;
    const source = node ? nonEmptyText(node.source) : undefined;
    if (!id || !source) {
      throw new Error(`moon project-graph --json node ${nodeKey} is missing id or source`);
    }
    if (sourceById.has(id)) {
      throw new Error(`moon project-graph --json contains duplicate project id: ${id}`);
    }
    const nodeObj = node as Record<string, unknown>;
    indexToId.set(nodeIndex, id);
    indexedKeys.add(nodeKey);
    sourceById.set(id, normalizeRepoPath(source).replace(/\/$/u, ""));
    const deps = new Set<string>();
    if (nodeObj.dependencies !== undefined) {
      if (!Array.isArray(nodeObj.dependencies)) {
        throw new Error(`moon project-graph --json node ${id} has malformed dependencies`);
      }
      for (const depEntry of nodeObj.dependencies) {
        const depObj = asObject(depEntry);
        const depId = depObj ? nonEmptyText(depObj.id) : undefined;
        if (!depId) throw new Error(`moon project-graph --json node ${id} has dependency without id`);
        deps.add(depId);
      }
    }
    depsById.set(id, deps);
  }

  for (const dataKey of Object.keys(data)) {
    if (!indexedKeys.has(dataKey)) {
      throw new Error(`moon project-graph --json data contains unindexed node key: ${dataKey}`);
    }
  }

  for (const rawEdge of graph.edges) {
    if (!Array.isArray(rawEdge) || rawEdge.length < 2) {
      throw new Error("moon project-graph --json contains malformed edge tuple");
    }
    const fromId = indexToId.get(rawEdge[0] as number);
    const toId = indexToId.get(rawEdge[1] as number);
    if (!fromId || !toId) {
      throw new Error("moon project-graph --json edge references unknown node index");
    }
    (depsById.get(fromId) as Set<string>).add(toId);
  }

  const projects: MonorepoProjectNode[] = [...sourceById.entries()].map(([id, root]) => ({
    id,
    root,
    dependencies: [...(depsById.get(id) as Set<string>)],
  }));
  return { projects, sourceById };
}

function hasNonEmptyEnvTrigger(rawEnv: unknown): boolean {
  if (Array.isArray(rawEnv)) return rawEnv.length > 0;
  const obj = asObject(rawEnv);
  return obj !== undefined && Object.keys(obj).length > 0;
}

function collectMoonAffectedMeta(
  affectedMap: Record<string, unknown>,
  affectedIds: Set<string>,
  toolReasons: Map<string, string[]>,
): string | undefined {
  let globalTriggerReason: string | undefined;
  for (const [projId, rawMeta] of Object.entries(affectedMap)) {
    const meta = asObject(rawMeta);
    if (!meta) throw new Error(`moon affected metadata for project ${projId} is malformed`);
    affectedIds.add(projId);
    if (globalTriggerReason === undefined) {
      if (meta.other === true) {
        globalTriggerReason = `moon reported non-file affected trigger (other=true) for project ${projId}`;
      } else if (hasNonEmptyEnvTrigger(meta.env)) {
        globalTriggerReason = `moon reported env-var affected trigger (env) for project ${projId}`;
      }
    }
    const reasons: string[] = [];
    if (Array.isArray(meta.upstream)) {
      for (const up of meta.upstream) {
        if (typeof up === "string" && up) reasons.push(`moon:${up} → moon:${projId} (moon-upstream)`);
      }
    }
    toolReasons.set(projId, reasons);
  }
  return globalTriggerReason;
}

function parseMoonAffected(raw: string, sourceById: ReadonlyMap<string, string>): ParsedMoonAffected {
  const parsed = asObject(parseJsonStrict(raw, "moon query affected"));
  if (!parsed) throw new Error("moon query affected returned non-object JSON");
  const affectedIds = new Set<string>();
  const toolReasons = new Map<string, string[]>();
  let globalTriggerReason: string | undefined;

  if (Array.isArray(parsed.projects)) {
    for (const rawProject of parsed.projects) {
      const proj = asObject(rawProject);
      const id = proj ? nonEmptyText(proj.id) : undefined;
      if (!id) throw new Error("moon query projects --affected entry is missing id");
      affectedIds.add(id);
      const source = nonEmptyText((proj as Record<string, unknown>).source);
      const expectedSource = sourceById.get(id);
      if (source && expectedSource && normalizeRepoPath(source).replace(/\/$/u, "") !== expectedSource) {
        throw new Error(`moon affected project ${id} source ${source} disagrees with project-graph ${expectedSource}`);
      }
    }
    const optionsObj = asObject(parsed.options);
    const affectedObj = optionsObj ? asObject(optionsObj.affected) : undefined;
    const affectedProjects = affectedObj ? asObject(affectedObj.projects) : undefined;
    if (affectedProjects) {
      globalTriggerReason = collectMoonAffectedMeta(affectedProjects, affectedIds, toolReasons);
    }
    return { reportedAffected: [...affectedIds], globalTriggerReason, toolReasons };
  }

  const v2Projects = asObject(parsed.projects);
  if (v2Projects) {
    globalTriggerReason = collectMoonAffectedMeta(v2Projects, affectedIds, toolReasons);
    return { reportedAffected: [...affectedIds], globalTriggerReason, toolReasons };
  }

  throw new Error("moon query affected returned unrecognized JSON schema");
}

function findMoonProjectConfigChange(changedPaths: readonly string[]): string | undefined {
  for (const path of changedPaths) {
    const base = (path.split("/").at(-1) as string).toLowerCase();
    if (MOON_PROJECT_CONFIG_BASENAMES.has(base)) {
      return `moon project config changed: ${path}`;
    }
  }
  return undefined;
}

/** Creates the built-in `moon` monorepo provider (recorded against moon 2.4.3). */
export function createMoonProvider(): AffectedProvider {
  return {
    id: "moon",
    version: MOON_RECORDED_VERSION,
    async detect(repo) {
      return hasRepoFile(repo.candidateFiles, MOON_CONFIG_FILES);
    },
    async affected(input: AffectedProviderInput) {
      const graphOut = await runMonorepoTool({
        providerId: "moon",
        argv: ["moon", "project-graph", "--json"],
        cwd: input.repo.root,
        env: input.repo.env,
        host: input.repo.host,
      });
      const { projects, sourceById } = parseMoonProjectGraph(graphOut.stdout);
      const changedPaths = uniqueChangedPaths(input.changed);
      const projectConfigTrigger = findMoonProjectConfigChange(changedPaths);

      let parsedAffected: ParsedMoonAffected = { reportedAffected: [], toolReasons: new Map() };
      if (changedPaths.length > 0) {
        const stdinPayload = `${JSON.stringify({ files: changedPaths })}\n`;
        const primary = await runMonorepoTool({
          providerId: "moon",
          argv: ["moon", "query", "projects", "--affected", "--downstream", "deep"],
          cwd: input.repo.root,
          env: input.repo.env,
          input: stdinPayload,
          host: input.repo.host,
          allowNonZero: true,
        });
        const affectedStdout =
          primary.status === 0
            ? primary.stdout
            : (
                await runMonorepoTool({
                  providerId: "moon",
                  argv: ["moon", "query", "affected", "--downstream", "deep"],
                  cwd: input.repo.root,
                  env: input.repo.env,
                  input: stdinPayload,
                  host: input.repo.host,
                })
              ).stdout;
        parsedAffected = parseMoonAffected(affectedStdout, sourceById);
      }

      return evaluateMonorepoGraph(
        {
          providerId: "moon",
          precision: "project",
          projects,
          reportedAffected: parsedAffected.reportedAffected,
          globalTriggerReason: projectConfigTrigger ?? parsedAffected.globalTriggerReason,
          compilerGraphVerified: true,
          compilerGraphReason: "verified moon native project graph and explicit complete-project typecheck argv",
          toolReasons: parsedAffected.toolReasons,
        },
        input,
      );
    },
  };
}
