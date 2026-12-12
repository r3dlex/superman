/**
 * The dependents walk the affected providers share (spec §5.7): breadth-first from a changed project along its
 * dependent edges, neighbours in compareText order, each project reached once and keeping the first chain that
 * reached it, so a diamond reports its shortest, lexically first chain.
 */
import { compareText } from "./forceFull.ts";

/** Every node reachable from `start`, itself first, mapped to its chain `label(start) → … → label(node)`. */
export function walkDependents(
  start: string,
  edges: ReadonlyMap<string, Iterable<string>>,
  label: (id: string) => string,
): Map<string, string> {
  const chains = new Map([[start, label(start)]]);
  for (const [current, chain] of chains) {
    for (const next of [...(edges.get(current) ?? [])].sort(compareText)) {
      if (!chains.has(next)) chains.set(next, `${chain} → ${label(next)}`);
    }
  }
  return chains;
}
