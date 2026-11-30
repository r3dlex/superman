// The reviewed lock is the pin source for doctor's tool checks. It is a
// protected policy input; this reader names it in the one-line error shape.
import { loadJsonFile } from "./load.ts";
import type { SchemaError } from "./schema.ts";

export type Lock = {
  version: 1;
  pocock: { repo: string; sha: string; files: Record<string, string> };
  overlay: { repo: string; version: string; files: Record<string, string> };
  tools: Record<string, string>;
};

export function loadLock(cwd: string): { lock?: Lock; errors: SchemaError[] } {
  const { value, errors } = loadJsonFile<Lock>(cwd, "superman.lock.json", "lock");
  return { lock: value, errors };
}

export function formatLockError(error: SchemaError): string {
  return error.pointer
    ? `superman.lock.json: ${error.pointer}: ${error.message}`
    : `superman.lock.json: ${error.message}`;
}
