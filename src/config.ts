// Loads the strict JSON config and validates it against the shipped
// schema/config.v1.json. The schema is the one home of the accepted shape;
// this module only turns file and parse failures into the same one-line
// error shape as a schema violation.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readSchema, type SchemaError, validateSchema } from "./schema.ts";

function validateConfigText(text: string): SchemaError[] {
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    return [{ pointer: "", message: "invalid JSON" }];
  }
  return validateSchema(config, readSchema("config"));
}

export function loadConfig(cwd: string): { config?: unknown; errors: SchemaError[] } {
  let text: string;
  try {
    text = readFileSync(resolve(cwd, "superman.config.json"), "utf8");
  } catch (error) {
    const code = (error as { code?: string }).code;
    return { errors: [{ pointer: "", message: code === "ENOENT" ? "not found" : "cannot read" }] };
  }
  const errors = validateConfigText(text);
  if (errors.length) return { errors };
  return { config: JSON.parse(text), errors };
}

export function formatConfigError(error: SchemaError): string {
  return error.pointer
    ? `superman.config.json: ${error.pointer}: ${error.message}`
    : `superman.config.json: ${error.message}`;
}
