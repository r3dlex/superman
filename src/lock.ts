// The reviewed lock is the pin source for doctor's tool checks. It is a
// protected policy input; this reader only turns a missing, unparsable or
// schema-invalid file into the same one-line error shape as the config.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readSchema, type SchemaError, validateSchema } from "./schema.ts";

export type Lock = {
  version: 1;
  pocock: { repo: string; sha: string; files: Record<string, string> };
  overlay: { repo: string; version: string; files: Record<string, string> };
  tools: Record<string, string>;
};

export function loadLock(cwd: string): { lock?: Lock; errors: SchemaError[] } {
  let text: string;
  try {
    text = readFileSync(resolve(cwd, "superman.lock.json"), "utf8");
  } catch (error) {
    const code = (error as { code?: string }).code;
    return { errors: [{ pointer: "", message: code === "ENOENT" ? "not found" : "cannot read" }] };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { errors: [{ pointer: "", message: "invalid JSON" }] };
  }
  const errors = validateSchema(value, readSchema("lock"));
  if (errors.length) return { errors };
  return { lock: value as Lock, errors: [] };
}

export function formatLockError(error: SchemaError): string {
  return error.pointer
    ? `superman.lock.json: ${error.pointer}: ${error.message}`
    : `superman.lock.json: ${error.message}`;
}
