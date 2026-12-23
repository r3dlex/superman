export function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
  );
}

export function sortedRecord(entries: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of Object.keys(entries).sort()) {
    result[key] = entries[key] as string;
  }
  return result;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sorted(value));
}
