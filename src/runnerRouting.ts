const HOSTED_RUNNER_PREFIXES = ["github actions", "hosted agent"] as const;

export function isHostedRunnerName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return HOSTED_RUNNER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function sameLabelSet(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === rightSet.size && [...leftSet].every((label) => rightSet.has(label));
}
