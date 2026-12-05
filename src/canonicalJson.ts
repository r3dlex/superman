import { sorted } from "./receipt.ts";

/**
 * A stable JSON string with recursively sorted object keys. Used where two
 * documents are compared for meaning rather than for byte order.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sorted(value));
}
