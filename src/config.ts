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

export type ProtectedField = { file: string; pointers: string[] };

export type SkillsConfig = {
  pocock: string[];
  overlay: string[];
  delivery: "plugin";
  catalog: { repo: string; pocockSha: string };
  onDrift: "warn" | "fail";
};

/**
 * The validated shape the gate reads. The shipped schema owns the accepted
 * JSON; this type names only the fields this slice consumes, so the schema
 * and the consumers cannot drift into two hand-written contracts.
 */
export type SupermanConfig = {
  forge: { kind: "github"; repo: string; baseBranch: string; requiredChecks: unknown[] };
  identity: { approvers: string[]; agent: AgentIdentity };
  branches?: { spec: string; ticket: string };
  tracker?: { kind: "local"; root: string };
  paths: {
    whyAdrs: string;
    glossary: string;
    rules: string;
    tests: string[];
    testSupport: string[];
    protected: string[];
    protectedFields: ProtectedField[];
  };
  gates: {
    typecheck: string[];
    lint: string[];
    lintStaged?: string[];
    trivy?: string[];
    test: string[];
    testRelated?: string[];
    knip?: { enabled: boolean; workspaces?: string[] };
    jscpd?: { enabled: boolean; minTokens?: number };
    mutation?: { enabled: boolean; tool?: string };
    archgate?: { strict: boolean };
  };
  skills?: SkillsConfig;
};

export function asConfig(value: unknown): SupermanConfig {
  return value as SupermanConfig;
}

export function loadConfig(cwd: string): { config?: SupermanConfig; errors: SchemaError[] } {
  const { value, errors } = loadJsonFile<SupermanConfig>(cwd, "superman.config.json", "config");
  return { config: value, errors };
}

export function formatConfigError(error: SchemaError): string {
  return error.pointer
    ? `superman.config.json: ${error.pointer}: ${error.message}`
    : `superman.config.json: ${error.message}`;
}

function configErrorText(errors: SchemaError[]): string {
  return `${errors.map(formatConfigError).join("\n")}\n`;
}

export type ConfigFailure = { code: 2; stdout: ""; stderr: string };

export function loadConfigOrFail(
  cwd: string,
): { ok: true; config: SupermanConfig } | { ok: false; failure: ConfigFailure } {
  const { config, errors } = loadConfig(cwd);
  if (errors.length) return { ok: false, failure: { code: 2, stdout: "", stderr: configErrorText(errors) } };
  return { ok: true, config: config as SupermanConfig };
}
