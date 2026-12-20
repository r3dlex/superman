import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { runOwned } from "../../ci/raw-fixture.ts";

export type RunDiagnosticResult = {
  status: number | null;
  signal: string | null;
  errorCode: string | null;
  output: string;
};

export type SpawnDiagnosticResult = {
  status: number | null;
  signal: string | null;
  error?: unknown;
  stdout?: string | null;
  stderr?: string | null;
};

export function formatRunDiagnostic(res: RunDiagnosticResult, label?: string): string {
  const header = `status=${String(res.status)} signal=${String(res.signal)} error.code=${String(res.errorCode)}`;
  const body = res.output.trim() ? `\n${res.output}` : " output=<empty>";
  return label ? `${label}: ${header}${body}` : `${header}${body}`;
}

export function formatSpawnDiagnostic(res: SpawnDiagnosticResult, label?: string): string {
  return formatRunDiagnostic(
    {
      status: res.status,
      signal: res.signal,
      errorCode: (res.error as { code?: string } | undefined)?.code ?? null,
      output: `${res.stdout ?? ""}${res.stderr ?? ""}`,
    },
    label,
  );
}

export function explicitDeno(): string {
  const binary = process.env.SUPERMAN_DENO_BIN;
  if (!binary) throw new Error("explicit Deno path is required");
  if (binary === process.execPath) throw new Error("Node is not a Deno launch fallback");
  return binary;
}

export function childEnvWithTools(
  root: string,
  branch: string,
  isolated: Record<string, string | undefined>,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    ...isolated,
    PATH: `${join(root, ".tools")}${delimiter}${isolated.PATH}`,
    HEAD_REF: branch,
    NODE_TEST_CONTEXT: undefined,
    ...extra,
  };
}

export function runGit(root: string, env: Record<string, string | undefined>, ...args: string[]): string {
  const res = runOwned("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    env,
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  assert.equal(res.status, 0, formatSpawnDiagnostic(res, `git ${args.join(" ")}`));
  return res.stdout;
}

export function writeQualityFixtureConfig(
  repo: { root: string; write: (path: string, content: string) => void },
  repository: string,
  options: { mutationPolicy?: Record<string, unknown>; extraPolicies?: Record<string, string> } = {},
): void {
  for (const file of [".jscpd.json", "stryker.config.json", "vitest.config.stryker.ts", "pnpm-lock.yaml", ".npmrc"])
    repo.write(file, readFileSync(join(repository, file), "utf8"));
  const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
  config.policyInputs.push(
    ".jscpd.json",
    "stryker.config.json",
    "vitest.config.stryker.ts",
    ...Object.keys(options.extraPolicies ?? {}),
  );
  config.quality = {
    duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
    mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], ...(options.mutationPolicy ?? {}) },
  };
  repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  for (const [file, content] of Object.entries(options.extraPolicies ?? {})) repo.write(file, content);
  const pkg = JSON.parse(readFileSync(join(repository, "package.json"), "utf8"));
  repo.write(
    "package.json",
    JSON.stringify({
      name: "quality-parity-fixture",
      type: "module",
      packageManager: pkg.packageManager,
      engines: pkg.engines,
      devDependencies: pkg.devDependencies,
    }),
  );
  repo.write(".gitignore", "node_modules\n.tools/\n.superman-ci/\n.stryker-tmp/\nstryker-setup-*.js\n");
  rmSync(join(repo.root, "src/value.ts"));
}

export function withDenoBinary<T>(binary: string, action: () => T): T {
  const previous = process.env.SUPERMAN_DENO_BIN;
  process.env.SUPERMAN_DENO_BIN = binary;
  try {
    return action();
  } finally {
    if (previous === undefined) delete process.env.SUPERMAN_DENO_BIN;
    else process.env.SUPERMAN_DENO_BIN = previous;
  }
}

export function assertRunnerFailureFields(
  invoke: (binary: string) => RunDiagnosticResult,
  signalBinary: string,
  missingBinary: string,
): void {
  const signaled = invoke(signalBinary);
  assert.equal(signaled.status, null, formatRunDiagnostic(signaled));
  assert.equal(signaled.signal, "SIGKILL", formatRunDiagnostic(signaled));
  assert.equal(signaled.errorCode, null, formatRunDiagnostic(signaled));
  assert.match(formatRunDiagnostic(signaled), /signal=SIGKILL/u, formatRunDiagnostic(signaled));

  const missing = invoke(missingBinary);
  assert.equal(missing.status, null, formatRunDiagnostic(missing));
  assert.equal(missing.signal, null, formatRunDiagnostic(missing));
  assert.equal(missing.errorCode, "ENOENT", formatRunDiagnostic(missing));
  assert.match(formatRunDiagnostic(missing), /error\.code=ENOENT/u, formatRunDiagnostic(missing));
}
