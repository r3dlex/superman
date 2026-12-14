import { compareText } from "./forceFull.ts";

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
