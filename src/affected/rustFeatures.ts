import type { ProviderForceFullTrigger } from "./types.ts";

type ManifestDependency = {
  name: string;
  rename: string | null;
  kind: string | null;
  optional: boolean;
  uses_default_features: boolean;
  features: string[];
  target: string | null;
};

export type FeaturePackage = {
  id: string;
  name: string;
  version: string;
  targets: { kind: string[] }[];
  features: Record<string, string[]>;
  dependencies: ManifestDependency[];
};

export type FeatureNode = {
  id: string;
  features: string[];
  deps: { name: string; pkg: string; dep_kinds: { kind: string | null }[] }[];
};

export type ResolvedGraph = {
  packages: ReadonlyMap<string, FeaturePackage>;
  nodes: ReadonlyMap<string, FeatureNode>;
};

type Fact = { kind: "visit"; id: string; host: boolean } | { kind: "feature"; id: string; feature: string };

function factKey(fact: Fact): string {
  return fact.kind === "visit" ? `visit\n${fact.id}\n${fact.host}` : `feature\n${fact.id}\n${fact.feature}`;
}

export function lookups(graph: ResolvedGraph): {
  pkg: (id: string) => FeaturePackage;
  node: (id: string) => FeatureNode;
} {
  return {
    pkg: (id) => graph.packages.get(id) as FeaturePackage,
    node: (id) => graph.nodes.get(id) as FeatureNode,
  };
}

export function specOf(pkg: Pick<FeaturePackage, "name" | "version">): string {
  return `${pkg.name}@${pkg.version}`;
}

export function isProcMacro(pkg: Pick<FeaturePackage, "targets">): boolean {
  return pkg.targets.some((target) => target.kind.includes("proc-macro"));
}

function list(names: readonly string[]): string {
  return names.join(", ");
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.every((entry) => right.includes(entry)) && right.every((entry) => left.includes(entry));
}

function dependencyName(dep: ManifestDependency): string {
  return dep.rename ?? dep.name;
}

function builtInRootRun(root: string, from: string, kind: string | null): boolean {
  return kind !== "dev" || from === root;
}

function closure(root: string, graph: ResolvedGraph): Map<string, Fact> {
  const { pkg, node } = lookups(graph);
  const requests = (from: string, dep: ManifestDependency, features: readonly string[]): Fact[] =>
    node(from)
      .deps.filter(
        (resolved) =>
          resolved.name === dependencyName(dep).replaceAll("-", "_") &&
          resolved.dep_kinds.some((edge) => edge.kind === dep.kind),
      )
      .flatMap((resolved) => features.map((feature): Fact => ({ kind: "feature", id: resolved.pkg, feature })));
  const derive = (fact: Fact): Fact[] => {
    if (fact.kind === "feature") {
      return (pkg(fact.id).features[fact.feature] ?? []).flatMap((entry): Fact[] => {
        const [name, feature] = entry.split("/");
        if (feature === undefined) return [{ kind: "feature", id: fact.id, feature: entry }];
        return pkg(fact.id)
          .dependencies.filter((dep) => dependencyName(dep) === name && builtInRootRun(root, fact.id, dep.kind))
          .flatMap((dep) => requests(fact.id, dep, [feature]));
      });
    }
    const edges = node(fact.id).deps.flatMap((resolved) =>
      resolved.dep_kinds
        .filter((edge) => builtInRootRun(root, fact.id, edge.kind))
        .map((edge): Fact => ({ kind: "visit", id: resolved.pkg, host: fact.host || edge.kind === "build" })),
    );
    const requested = pkg(fact.id)
      .dependencies.filter((dep) => builtInRootRun(root, fact.id, dep.kind))
      .flatMap((dep) =>
        requests(fact.id, dep, dep.uses_default_features ? ["default", ...dep.features] : dep.features),
      );
    return [...edges, ...requested];
  };
  const facts = new Map<string, Fact>();
  const add = (fact: Fact) => facts.set(factKey(fact), fact);
  add({ kind: "visit", id: root, host: false });
  add({ kind: "feature", id: root, feature: "default" });
  for (const [, fact] of facts) derive(fact).forEach(add);
  return facts;
}

export function featureTriggers(root: string, graph: ResolvedGraph): ProviderForceFullTrigger[] {
  const { pkg, node } = lookups(graph);
  const facts = closure(root, graph);
  const visits = [...facts.values()].filter((fact) => fact.kind === "visit");
  const run = `the per-crate run of ${specOf(pkg(root))}`;
  return [...new Set(visits.map((fact) => fact.id))].flatMap((id) => {
    const reached = specOf(pkg(id));
    const narrowed = Object.keys(pkg(id).features).filter((feature) =>
      facts.has(factKey({ kind: "feature", id, feature })),
    );
    const workspace = node(id).features;
    const triggers: ProviderForceFullTrigger[] = [];
    if (isProcMacro(pkg(id))) {
      triggers.push({
        reason: `${run} reaches the proc macro ${reached}, whose host build this check cannot evaluate`,
      });
    }
    if (visits.filter((fact) => fact.id === id).length > 1) {
      triggers.push({
        reason: `${run} builds ${reached} for both the host and the target, which this check cannot evaluate`,
      });
    }
    if (
      pkg(id).dependencies.some((dep) => builtInRootRun(root, id, dep.kind) && (dep.optional || dep.target !== null))
    ) {
      triggers.push({
        reason: `${run} reaches ${reached}, whose optional or target-specific dependencies this check cannot evaluate`,
      });
    }
    if (!sameSet(narrowed, workspace)) {
      triggers.push({
        reason: `${run} builds ${reached} with features [${list(narrowed)}], the workspace build with [${list(workspace)}]`,
      });
    }
    return triggers;
  });
}
