// Loads the strict JSON config and validates it against the shipped
// schema/config.v1.json. The schema is the one home of the accepted shape;
// this module only turns file and parse failures into the same one-line
// error shape as a schema violation.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readSchema, type SchemaError, validateSchema } from "./schema.ts";

export type AppIdentity = {
  appId: number;
  slug: string;
  botLogin: string;
  installationOwner: string;
  repos: string[];
};

export type AgentIdentity = { mode: "app"; app: AppIdentity } | { mode: "machine-user"; login: string };

export type SupermanConfig = {
  forge: { kind: "github"; repo: string; baseBranch: string; requiredChecks: unknown[] };
  identity: { approvers: string[]; agent: AgentIdentity };
  branches?: { spec: string; ticket: string };
  tracker?: { kind: "local"; root: string };
  paths?: Record<string, unknown>;
  gates?: Record<string, unknown>;
};

function parseConfigText(text: string): { config?: unknown; errors: SchemaError[] } {
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    return { errors: [{ pointer: "", message: "invalid JSON" }] };
  }
  return { config, errors: validateSchema(config, readSchema("config")) };
}

export function loadConfig(cwd: string): { config?: SupermanConfig; errors: SchemaError[] } {
  let text: string;
  try {
    text = readFileSync(resolve(cwd, "superman.config.json"), "utf8");
  } catch (error) {
    const code = (error as { code?: string }).code;
    return { errors: [{ pointer: "", message: code === "ENOENT" ? "not found" : "cannot read" }] };
  }
  const parsed = parseConfigText(text);
  if (parsed.errors.length) return { errors: parsed.errors };
  return { config: parsed.config as SupermanConfig, errors: [] };
}

export function formatConfigError(error: SchemaError): string {
  return error.pointer
    ? `superman.config.json: ${error.pointer}: ${error.message}`
    : `superman.config.json: ${error.message}`;
}
