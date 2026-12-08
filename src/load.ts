// One reader for the strict JSON policy inputs. A missing, unparsable or
// schema-invalid file becomes the same one-line error shape; the caller owns
// the file name it prints.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readSchema, type SchemaError, validateSchema } from "./schema.ts";

export function loadJsonFile<T>(
  cwd: string,
  name: string,
  schema: "config" | "lock" | "vault",
): { value?: T; errors: SchemaError[] } {
  let text: string;
  try {
    text = readFileSync(resolve(cwd, name), "utf8");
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
  const errors = validateSchema(value, readSchema(schema));
  if (errors.length) return { errors };
  return { value: value as T, errors: [] };
}
