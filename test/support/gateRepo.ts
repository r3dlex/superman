import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../../src/cli.ts";
import type { SupermanConfig } from "../../src/config.ts";
import { runStageGate } from "../../src/gates/gateRunner.ts";
import { cleanAffectedEnv, gitIn } from "./affectedEnv.ts";
import { nodeHost } from "./execHost.ts";

export const VITEST_PASS = JSON.stringify({
  success: true,
  numTotalTests: 1,
  numPassedTests: 1,
  numFailedTests: 0,
  numPendingTests: 0,
  numTodoTests: 0,
});

export type GateRepo = { cwd: string; baseSha: string; dispose: () => void };

function writeRepoFiles(cwd: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(cwd, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

export function createGateRepo(
  config: SupermanConfig,
  files: Record<string, string>,
  extraTools: Record<string, string> = {},
): GateRepo {
  const cwd = mkdtempSync(join(tmpdir(), "superman-change-aware-"));
  gitIn(cwd, "init", "-b", "main");
  writeRepoFiles(cwd, {
    "superman.config.json": `${JSON.stringify(config, null, 2)}\n`,
    ".gitignore": "node_modules/\n.superman-ci/\n",
    ...files,
  });
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "base");
  const baseSha = gitIn(cwd, "rev-parse", "HEAD");
  gitIn(cwd, "checkout", "-b", "ticket/demo-13");
  const pnpm = [
    "#!/bin/sh",
    'case " $* " in',
    `  *" vitest "*) printf '%s\\n' '${VITEST_PASS}' ;;`,
    '  *" jscpd --version "*) echo "jscpd 5.4.3" ;;',
    '  *" jscpd "*) out=""; prev=""',
    '    for arg in "$@"; do if [ "$prev" = "--output" ]; then out="$arg"; fi; prev="$arg"; done',
    '    sed "s|@ROOT@|$PWD|g" "$(dirname "$0")/jscpd-report.json" > "$out/jscpd-report.json" ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n");
  const bin = join(cwd, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  for (const [name, script] of Object.entries({ pnpm, ...extraTools })) {
    writeFileSync(join(bin, name), script, { mode: 0o755 });
  }
  return { cwd, baseSha, dispose: () => rmSync(cwd, { recursive: true, force: true }) };
}

export function commitChange(cwd: string, files: Record<string, string>, removed: readonly string[] = []): void {
  writeRepoFiles(cwd, files);
  for (const rel of removed) gitIn(cwd, "rm", "-q", rel);
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "change");
}

export type GateRun = {
  code: number;
  stdout: string;
  stderr: string;
  receipt: Record<string, unknown> & { results: Record<string, unknown>[] };
  recorded: string[];
};

function readReceiptOrEmpty(cwd: string): GateRun["receipt"] {
  const path = join(cwd, ".superman-ci/receipt.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { results: [] };
}

export async function runGate(
  repo: GateRepo,
  args: readonly string[],
  env: Record<string, string | undefined> = {},
): Promise<GateRun> {
  const recorded: string[] = [];
  const res = await run(["gate", ...args, "--base", repo.baseSha, "--receipt", ".superman-ci/receipt.json"], {
    cwd: repo.cwd,
    host: nodeHost(recorded),
    env: cleanAffectedEnv(env),
  });
  return { code: res.code, stdout: res.stdout, stderr: res.stderr, receipt: readReceiptOrEmpty(repo.cwd), recorded };
}

export async function runAffectedEntry(
  repo: GateRepo,
  gate: string | undefined,
  extra: Record<string, unknown>,
): Promise<GateRun> {
  const recorded: string[] = [];
  const options = {
    cwd: repo.cwd,
    stage: "pre-pr" as const,
    base: repo.baseSha,
    affected: true,
    receipt: ".superman-ci/receipt.json",
    host: nodeHost(recorded),
    env: cleanAffectedEnv(),
    ...(gate ? { gate } : {}),
    ...extra,
  };
  const res = await runStageGate(options);
  return { code: res.code, stdout: res.stdout, stderr: res.stderr, receipt: readReceiptOrEmpty(repo.cwd), recorded };
}

export function scopeOf(run: GateRun, gate: string): unknown {
  const result = run.receipt.results.find((entry) => entry.gate === gate);
  return (result?.evidence as { scope?: unknown } | undefined)?.scope;
}
