// Loads the strict JSON config and validates it against the shipped
// schema/config.v1.json. The schema is the one home of the accepted shape;
// this module only names the file in the one-line error shape.
import { posix } from "node:path";
import { type MutationEngineConfigEntry, validateMutationEnginesConfig } from "./gates/mutationEngine.ts";
import { loadJsonFile } from "./load.ts";
import type { SchemaError } from "./schema.ts";

const BLANKET_MARKDOWN_IGNORE_RE = /^\/?(?:\*\*\/)*\*+\.(?:md|markdown)$/iu;

/** Returns true when an `affected.ignore` pattern is a forbidden blanket Markdown ignore. */
export function isBlanketMarkdownIgnore(rawPattern: string): boolean {
  const normalized = posix.normalize(rawPattern.replaceAll("\\", "/"));
  return BLANKET_MARKDOWN_IGNORE_RE.test(normalized);
}

function validateAffectedIgnore(ignore: readonly string[] | undefined): SchemaError[] {
  const errors: SchemaError[] = [];
  for (const [index, pattern] of (ignore ?? []).entries()) {
    if (isBlanketMarkdownIgnore(pattern)) {
      errors.push({
        pointer: `/affected/ignore/${index}`,
        message: `blanket Markdown ignore "${pattern}" is not allowed; scope ignores to explicit documentation directories`,
      });
    }
  }
  return errors;
}

export type AppIdentity = {
  appId: number;
  slug: string;
  botLogin: string;
  installationOwner: string;
  repos: string[];
};

export type AgentIdentity = { mode: "app"; app: AppIdentity } | { mode: "machine-user"; login: string };

export type ProtectedField = { file: string; pointers: string[] };

type AffectedProviderName =
  "moon" | "nx" | "turbo" | "ts" | "elixir" | "rust" | "csharp" | "python" | "haskell" | "glob";

export type AffectedTargetKind = "ordinary" | "cli-process" | "bootstrap-process";

export type AffectedGlobRule = {
  match: string;
  target: string;
  test?: string[];
  typecheck?: string[];
  kind?: AffectedTargetKind;
  runtimeAssets?: string[];
  nonImportInputs?: string[];
  sourceDependencies?: string[];
};

export type AffectedTargetConfig = {
  test?: string[];
  typecheck?: string[];
  kind?: AffectedTargetKind;
  runtimeAssets?: string[];
  nonImportInputs?: string[];
  sourceDependencies?: string[];
};

type AffectedLink = {
  from: string;
  to: string[];
};

export type AffectedTypecheckProject = {
  id: string;
  root: string;
  match: string[];
  references?: string[];
  inputs?: string[];
  command: string[];
};

type AffectedConfig = {
  enabled: boolean;
  providers: "auto" | AffectedProviderName[];
  typecheck: {
    mode: "verified-projects";
    projects?: AffectedTypecheckProject[];
  };
  global?: string[];
  links?: AffectedLink[];
  globs?: AffectedGlobRule[];
  targets?: Record<string, AffectedTargetConfig>;
  ignore?: string[];
  forceFull?: string[];
  missWindowPrs?: number;
  missResetAt?: string | null;
  safetyLedgerMaxAgeHours?: number;
  cache?: {
    local: boolean;
    actions: boolean;
    resetAt: string | null;
    remote: { url: string | null; bucketPrefix: string; publicKey: string | null };
  };
  deploy?: Record<string, never>;
};

export type CommentCanaryComment = { line: number; column: number; text: string };

export type CommentSourceCanary = {
  path: string;
  content: string;
  comments: CommentCanaryComment[];
};

export type CommentSourceConfig =
  | { kind: "builtin" }
  | { kind?: "external"; command: string[]; canary: CommentSourceCanary }
  | { status: "n/a"; reason: string };

export type CommentsGateConfig = {
  enabled: boolean;
  baseline?: string;
  sources?: Record<string, CommentSourceConfig>;
};

export type SkillsConfig = {
  pocock: string[];
  overlay: string[];
  delivery: "plugin";
  catalog: { repo: string; pocockSha: string };
  onDrift: "warn" | "fail";
};

/**
 * `gates.typecheck` as configured: one argv, or a list of argvs that together are the full typecheck (one per
 * compiler project). Only the config and the receipt hold this shape: whoever reads one converts it with
 * {@link typecheckArgvs}, and everything that runs the typecheck takes {@link TypecheckCommands}.
 */
export type ConfiguredTypecheck = string[] | string[][];

/** The full typecheck as the commands that run it, one argv each; the schema makes the list non-empty. */
export type TypecheckCommands = readonly [readonly string[], ...(readonly string[])[]];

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
    typecheck: ConfiguredTypecheck;
    lint: string[];
    lintStaged?: string[];
    trivy?: string[];
    test: string[];
    testRelated?: string[];
    knip?: { enabled: boolean; workspaces?: string[] };
    jscpd?: { enabled: boolean; minTokens?: number };
    mutation?: { enabled: boolean; tool?: string; engines?: MutationEngineConfigEntry[] };
    archgate?: { strict: boolean };
    wiki?: { enabled: boolean };
    comments?: CommentsGateConfig;
  };
  affected?: AffectedConfig;
  skills?: SkillsConfig;
};

/** The configured typecheck as its commands: a single argv is a list of one. */
export function typecheckArgvs(typecheck: ConfiguredTypecheck): TypecheckCommands {
  const [first, ...rest] = Array.isArray(typecheck[0]) ? (typecheck as string[][]) : [typecheck as string[]];
  return [[...first], ...rest.map((argv) => [...argv])];
}

export function asConfig(value: unknown): SupermanConfig {
  return value as SupermanConfig;
}

export function loadConfig(cwd: string): { config?: SupermanConfig; errors: SchemaError[] } {
  const { value, errors } = loadJsonFile<SupermanConfig>(cwd, "superman.config.json", "config");
  const semanticErrors = [
    ...validateAffectedIgnore(value?.affected?.ignore),
    ...validateMutationEnginesConfig(value?.gates.mutation?.engines),
  ];
  if (semanticErrors.length) return { errors: semanticErrors };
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
