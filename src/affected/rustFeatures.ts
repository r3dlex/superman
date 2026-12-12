/**
 * Feature equality for a narrowed Rust run (spec §5.7). `cargo test -p <crate>`
 * resolves features from that crate's dependency closure alone, while the full
 * workspace run unifies the requests of every member; cargo 1.100 has no
 * stable flag to unify a per-crate run with the workspace. So a selected crate
 * narrows only when every package in its closure gets exactly the features
 * `cargo metadata` reports for the workspace build (`resolve.nodes[].features`,
 * unified over every member, platform and dependency kind). A difference, or a
 * closure this check cannot evaluate, is a force-full trigger.
 *
 * Head-only evidence suffices: a pull request changes feature requests only by
 * changing a `Cargo.toml` or `Cargo.lock`, and either forces full on its own.
 */

import type { ProviderForceFullTrigger } from "./types.ts";

/** A dependency as its manifest declares it; `kind` is null for a normal dependency. */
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

/** A resolved package: its unified features and its resolved dependencies, named by extern crate name. */
export type FeatureNode = {
  id: string;
  features: string[];
  deps: { name: string; pkg: string; dep_kinds: { kind: string | null }[] }[];
};

/** The resolve graph's packages and nodes, by package id. */
export type ResolvedGraph = {
  packages: ReadonlyMap<string, FeaturePackage>;
  nodes: ReadonlyMap<string, FeatureNode>;
};

/**
 * A package the run builds, for the host (a build dependency and everything
 * below it) or the target, or a feature it enables on a package.
 */
type Fact = { kind: "visit"; id: string; host: boolean } | { kind: "feature"; id: string; feature: string };

function factKey(fact: Fact): string {
  return fact.kind === "visit" ? `visit\n${fact.id}\n${fact.host}` : `feature\n${fact.id}\n${fact.feature}`;
}

/** Lookups by package id: every id the resolve graph names has a package and a node. */
export function lookups(graph: ResolvedGraph): {
  pkg: (id: string) => FeaturePackage;
  node: (id: string) => FeatureNode;
} {
  return {
    pkg: (id) => graph.packages.get(id) as FeaturePackage,
    node: (id) => graph.nodes.get(id) as FeatureNode,
  };
}

/** A package's `name@version` spec, which names it in a cargo command and a reason. */
export function specOf(pkg: Pick<FeaturePackage, "name" | "version">): string {
  return `${pkg.name}@${pkg.version}`;
}

/** Whether a package's library is a proc macro, which cargo builds, with its dependencies, for the host. */
export function isProcMacro(pkg: Pick<FeaturePackage, "targets">): boolean {
  return pkg.targets.some((target) => target.kind.includes("proc-macro"));
}

function list(names: readonly string[]): string {
  return names.join(", ");
}

/** Whether the per-crate run of `root` builds an edge of `kind` out of `from`: only the root's own dev-dependencies are built. */
function built(root: string, from: string, kind: string | null): boolean {
  return kind !== "dev" || from === root;
}

/**
 * The packages the per-crate run of `root` builds, in which context, and the
 * features it enables on them, as a least fixpoint over the resolve graph.
 */
function closure(root: string, graph: ResolvedGraph): Map<string, Fact> {
  const { pkg, node } = lookups(graph);
  // A declaration reaches the resolved dependency of its extern name through an edge of its own kind.
  const requests = (from: string, dep: ManifestDependency, features: readonly string[]): Fact[] =>
    node(from)
      .deps.filter(
        (resolved) =>
          resolved.name === (dep.rename ?? dep.name).replaceAll("-", "_") &&
          resolved.dep_kinds.some((edge) => edge.kind === dep.kind),
      )
      .flatMap((resolved) => features.map((feature): Fact => ({ kind: "feature", id: resolved.pkg, feature })));
  const derive = (fact: Fact): Fact[] => {
    if (fact.kind === "feature") {
      return (pkg(fact.id).features[fact.feature] ?? []).flatMap((entry): Fact[] => {
        const [name, feature] = entry.split("/");
        if (feature === undefined) return [{ kind: "feature", id: fact.id, feature: entry }];
        return pkg(fact.id)
          .dependencies.filter((dep) => (dep.rename ?? dep.name) === name && built(root, fact.id, dep.kind))
          .flatMap((dep) => requests(fact.id, dep, [feature]));
      });
    }
    const edges = node(fact.id).deps.flatMap((resolved) =>
      resolved.dep_kinds
        .filter((edge) => built(root, fact.id, edge.kind))
        .map((edge): Fact => ({ kind: "visit", id: resolved.pkg, host: fact.host || edge.kind === "build" })),
    );
    const requested = pkg(fact.id)
      .dependencies.filter((dep) => built(root, fact.id, dep.kind))
      .flatMap((dep) =>
        requests(fact.id, dep, dep.uses_default_features ? ["default", ...dep.features] : dep.features),
      );
    return [...edges, ...requested];
  };
  const facts = new Map<string, Fact>();
  const add = (fact: Fact) => facts.set(factKey(fact), fact);
  add({ kind: "visit", id: root, host: false });
  add({ kind: "feature", id: root, feature: "default" });
  // A Map's iteration reaches the entries added while it runs, and re-adding a key is a no-op: a least fixpoint.
  for (const [, fact] of facts) derive(fact).forEach(add);
  return facts;
}

/**
 * The force-full triggers for the per-crate run of the member `root`: every
 * package in its closure whose narrowed features differ from the workspace
 * build's, or that this check cannot evaluate. `cargo metadata` unifies host
 * and target features, so equality is evidence only for a package built in one
 * context: one reached for both, a proc macro (cargo builds its dependencies
 * for the host) or one building an optional or target-specific dependency,
 * whose activation this check does not model, forces full.
 */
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
    if (pkg(id).dependencies.some((dep) => built(root, id, dep.kind) && (dep.optional || dep.target !== null))) {
      triggers.push({
        reason: `${run} reaches ${reached}, whose optional or target-specific dependencies this check cannot evaluate`,
      });
    }
    // Equal as sets: neither list's order is part of cargo's contract.
    if ([...narrowed, ...workspace].some((feature) => narrowed.includes(feature) !== workspace.includes(feature))) {
      triggers.push({
        reason: `${run} builds ${reached} with features [${list(narrowed)}], the workspace build with [${list(workspace)}]`,
      });
    }
    return triggers;
  });
}
