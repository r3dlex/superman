export function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function hasDangerousKeys(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasDangerousKeys);
  const obj = asObject(value);
  if (!obj) return false;
  for (const key of Object.keys(obj)) {
    if (DANGEROUS_KEYS.has(key) || hasDangerousKeys(obj[key])) return true;
  }
  return false;
}

export function nonEmptyText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {}
  return asObject(parsed);
}
