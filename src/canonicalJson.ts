import { sorted } from "./receipt.ts";

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sorted(value));
}
