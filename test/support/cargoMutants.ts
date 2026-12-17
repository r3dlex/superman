import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExecHost } from "../../src/exec.ts";
import type { MutationEngineAdapter, MutationEngineConfigEntry } from "../../src/gates/mutationEngine.ts";
import type { MutationEngineSeamContext } from "../../src/gates/mutationEngineRunner.ts";
import { CARGO_MUTANTS_FIXTURES, CARGO_MUTANTS_RECORDED_VERSION } from "../fixtures/cargo-mutants-27.1.0/index.ts";
import { type Call, type Reply, type Row, responderHost } from "./execHost.ts";

const CARGO_MUTANTS_TOOL = "cargo-mutants";

export const SHA_BASE = "1".repeat(40);
export const SHA_EVAL = "2".repeat(40);

export function createTempTracker(): {
  makeDir: (prefix?: string) => string;
  track: (dir: string) => string;
  cleanup: () => void;
} {
  const dirs: string[] = [];
  return {
    makeDir(prefix = "superman-cm-") {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    track(dir: string) {
      dirs.push(dir);
      return dir;
    },
    cleanup() {
      while (dirs.length > 0) {
        rmSync(dirs.pop() as string, { recursive: true, force: true });
      }
    },
  };
}

export function writeFixtureFile(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function writeSingleCrate(root: string, pkgName: string, libSource: string): void {
  writeFixtureFile(root, "Cargo.toml", `[package]\nname = "${pkgName}"\nversion = "0.1.0"\nedition = "2021"\n`);
  writeFixtureFile(root, "src/lib.rs", libSource);
}

export function extractArgValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx === -1 ? undefined : args[idx + 1];
}

export function writeCargoMutantsOutput(outputDir: string, outcomesJson: string, mutantsJson?: string): void {
  const outDir = join(outputDir, "mutants.out");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "outcomes.json"), outcomesJson, "utf8");
  if (mutantsJson !== undefined) {
    writeFileSync(join(outDir, "mutants.json"), mutantsJson, "utf8");
  }
}

export function makeCargoMutantsHost(options: {
  versionReply?: Reply;
  mergeBaseReply?: Reply;
  diffReply?: Reply | ((call: Call) => Reply);
  listReply?: Reply | ((call: Call) => Reply);
  measureReply?: Reply | ((call: Call) => Reply);
}): { host: ExecHost; calls: Call[] } {
  const rows: Row[] = [
    [
      ({ program, args }) => program === "cargo" && args[0] === "mutants" && args.includes("--version"),
      options.versionReply ?? { status: 0, stdout: CARGO_MUTANTS_FIXTURES.versionText },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "merge-base",
      options.mergeBaseReply ?? { status: 0, stdout: `${SHA_BASE}\n` },
    ],
    [
      ({ program, args }) => program === "git" && args.includes("diff"),
      options.diffReply ?? { status: 0, stdout: CARGO_MUTANTS_FIXTURES.inDiffFnBody.diffPatch },
    ],
    [
      ({ program, args }) => program === "cargo" && args[0] === "mutants" && args.includes("--list"),
      options.listReply ?? { status: 0, stdout: CARGO_MUTANTS_FIXTURES.threeMutant.listJson },
    ],
    [
      ({ program, args }) => program === "cargo" && args[0] === "mutants" && args.includes("--output"),
      options.measureReply ??
        ((call) => {
          const outDir = extractArgValue(call.args, "--output") as string;
          writeCargoMutantsOutput(
            outDir,
            CARGO_MUTANTS_FIXTURES.threeMutant.outcomesJson,
            CARGO_MUTANTS_FIXTURES.threeMutant.mutantsJson,
          );
          return { status: CARGO_MUTANTS_FIXTURES.threeMutant.exitCode };
        }),
    ],
  ];
  return responderHost(rows);
}

export function makeRustEngineEntry(overrides: Record<string, unknown> = {}): MutationEngineConfigEntry {
  return {
    language: "rust",
    tool: CARGO_MUTANTS_TOOL,
    scope: ["src/**/*.rs"],
    options: [],
    leg: "linux-arm64",
    normalLane: { budget: 20, p95TargetSeconds: 20, hardSeconds: 60 },
    ...overrides,
  } as MutationEngineConfigEntry;
}

export function makeSeamContext(
  root: string,
  host: ExecHost,
  adapters: readonly MutationEngineAdapter[],
  overrides: Record<string, unknown> = {},
): MutationEngineSeamContext {
  return {
    root,
    scanRoot: root,
    stage: "ci",
    leg: "linux-arm64",
    branch: "ticket/sample-01",
    baseSha: SHA_BASE,
    evaluatedSha: SHA_EVAL,
    lane: "normal",
    mutationEngines: [makeRustEngineEntry()],
    adapters,
    baseFiles: ["Cargo.toml", "src/lib.rs"],
    candidateFiles: ["Cargo.toml", "src/lib.rs"],
    changedFiles: ["src/lib.rs"],
    lockTools: { [CARGO_MUTANTS_TOOL]: CARGO_MUTANTS_RECORDED_VERSION },
    policyTools: {},
    gateDeclarations: [
      { gate: "G6", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "declared empty selection" },
    ],
    dispositions: [],
    readGitBlob: async () => undefined,
    host,
    env: {},
    now: () => new Date("2026-12-17T00:00:00Z"),
    ...overrides,
  } as unknown as MutationEngineSeamContext;
}
