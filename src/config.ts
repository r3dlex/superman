import { posix } from "node:path";
import { configPairPendingMessage, pendingConfigPairTemp } from "./configPair.ts";
import { type MutationEngineConfigEntry, validateMutationConfig } from "./gates/mutationEngine.ts";
import { loadJsonFile } from "./load.ts";
import type { WazaGateConfig } from "./policy/waza.ts";
import type { SchemaError } from "./schema.ts";
import { declaredNameError } from "./toolEnv.ts";

export type { WazaGateConfig };

const BLANKET_MARKDOWN_IGNORE_RE = /^\/?(?:\*\*\/)*\*+\.(?:md|markdown)$/iu;

export function isBlanketMarkdownIgnore(rawPattern: string): boolean {
  const normalized = posix.normalize(rawPattern.replaceAll("\\", "/"));
  return BLANKET_MARKDOWN_IGNORE_RE.test(normalized);
}

export function validateAffectedIgnore(ignore: readonly string[] | undefined): SchemaError[] {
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

function validateDeclaredEnv(names: readonly string[] | undefined): SchemaError[] {
  return (names ?? []).flatMap((name, index, all) => {
    const reason = all.indexOf(name) < index ? "is declared twice" : declaredNameError(name);
    return reason ? [{ pointer: `/gates/env/${index}`, message: `${name} ${reason}` }] : [];
  });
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

export type AffectedProviderName =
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

export type ConfiguredTypecheck = string[] | string[][];

export type TypecheckCommands = readonly [readonly string[], ...(readonly string[])[]];

export type SupermanConfig = {
  forge: { kind: "github"; repo: string; baseBranch: string; requiredChecks: unknown[] };
  identity: { approvers: string[]; reviewer?: string; agent: AgentIdentity };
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
    waza?: WazaGateConfig;
    comments?: CommentsGateConfig;
    env?: string[];
  };
  affected?: AffectedConfig;
  skills?: SkillsConfig;
};

export function typecheckArgvs(typecheck: ConfiguredTypecheck): TypecheckCommands {
  const [first, ...rest] = Array.isArray(typecheck[0]) ? (typecheck as string[][]) : [typecheck as string[]];
  return [[...first], ...rest.map((argv) => [...argv])];
}

export function asConfig(value: unknown): SupermanConfig {
  return value as SupermanConfig;
}

function validateReviewer({ approvers, reviewer }: SupermanConfig["identity"]): SchemaError[] {
  if (reviewer === undefined || approvers.includes(reviewer)) return [];
  return [{ pointer: "/identity/reviewer", message: "expected a login in identity.approvers" }];
}

export function loadConfig(cwd: string): { config?: SupermanConfig; errors: SchemaError[] } {
  const pending = pendingConfigPairTemp(cwd);
  if (pending) return { errors: [{ pointer: "", message: configPairPendingMessage(pending) }] };
  const { value, errors } = loadJsonFile<SupermanConfig>(cwd, "superman.config.json", "config");
  const semanticErrors = [
    ...validateAffectedIgnore(value?.affected?.ignore),
    ...validateMutationConfig(value?.gates.mutation),
    ...validateDeclaredEnv(value?.gates.env),
    ...(value ? validateReviewer(value.identity) : []),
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
