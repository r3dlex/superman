// Loads the strict JSON config and validates it against the shipped
// schema/config.v1.json. The schema is the one home of the accepted shape;
// this module only names the file in the one-line error shape.
import { loadJsonFile } from "./load.ts";
import type { SchemaError } from "./schema.ts";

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

export function loadConfig(cwd: string): { config?: SupermanConfig; errors: SchemaError[] } {
  const { value, errors } = loadJsonFile<SupermanConfig>(cwd, "superman.config.json", "config");
  return { config: value, errors };
}

export function formatConfigError(error: SchemaError): string {
  return error.pointer
    ? `superman.config.json: ${error.pointer}: ${error.message}`
    : `superman.config.json: ${error.message}`;
}

export function configErrorText(errors: SchemaError[]): string {
  return `${errors.map(formatConfigError).join("\n")}\n`;
}

export type ConfigFailure = { code: 2; stdout: ""; stderr: string };

export function loadConfigOrFail(
  cwd: string,
): { ok: true; config: SupermanConfig } | { ok: false; failure: ConfigFailure } {
  const { config, errors } = loadConfig(cwd);
  if (errors.length || !config) return { ok: false, failure: { code: 2, stdout: "", stderr: configErrorText(errors) } };
  return { ok: true, config };
}
