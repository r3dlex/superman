import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect } from "vitest";
import { evaluateChangeModel } from "../../src/affected/model.ts";
import type { AffectedReceiptBlock, ChangedFile } from "../../src/affected/types.ts";
import { run } from "../../src/cli.ts";
import type { SupermanConfig } from "../../src/config.ts";
import { RELEASE_VERSION } from "../../src/version.ts";
import * as recorded from "../fixtures/dotnet-11.0.101.ts";
import { cleanAffectedEnv, gitIn, inMemoryDiff } from "./affectedEnv.ts";
import { nodeHost, responderHost } from "./execHost.ts";
import { VALID_CONFIG } from "./forgeFixture.ts";
import { commitChange } from "./gateRepo.ts";

const roots: string[] = [];
let gitTemplate: string | undefined;

function emptyGitDir(): string {
  if (gitTemplate !== undefined) return gitTemplate;
  const dir = mkdtempSync(join(tmpdir(), "superman-csharp-git-"));
  roots.push(dir);
  gitIn(dir, "init", "-b", "ticket/demo-18");
  gitIn(dir, "config", "core.fsync", "none");
  gitIn(dir, "config", "gc.auto", "0");
  gitTemplate = join(dir, ".git");
  return gitTemplate;
}

export function disposeCsharpFixtures(): void {
  gitTemplate = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

export const CONFIG = JSON.parse(VALID_CONFIG);
CONFIG.affected = { enabled: true, providers: "auto", typecheck: { mode: "verified-projects" } };
CONFIG.gates.test = ["dotnet", "test"];
CONFIG.gates.typecheck = ["dotnet", "build", "App.slnx"];

export function withTypecheck(typecheck: unknown): Record<string, string> {
  return {
    "superman.config.json": `${JSON.stringify({ ...CONFIG, gates: { ...CONFIG.gates, typecheck } }, null, 2)}\n`,
  };
}

export function withTestGate(testCommand: unknown): Record<string, string> {
  return {
    "superman.config.json": `${JSON.stringify({ ...CONFIG, gates: { ...CONFIG.gates, test: testCommand } }, null, 2)}\n`,
  };
}

export const RECORDED_PROJECTS: Record<string, string> = {
  "src/Core/Core.csproj": recorded.CORE_CSPROJ,
  "src/Core/Class1.cs": recorded.CORE_CLASS,
  "src/Api/Api.csproj": recorded.API_CSPROJ,
  "src/Api/Class1.cs": recorded.API_CLASS,
  "tests/Api.Tests/Api.Tests.csproj": recorded.API_TESTS_CSPROJ,
  "tests/Core.Tests/Core.Tests.csproj": recorded.CORE_TESTS_CSPROJ,
};

export const RECORDED_SOLUTION = { "App.slnx": recorded.APP_SLNX, ...RECORDED_PROJECTS };

export type DotnetReply = { stdout?: string; stderr?: string; status?: number };

export const CORE_CHANGE = { "src/Core/Class1.cs": "namespace Core;\n\npublic class Class1 { }\n" };
export const API_CHANGE = { "src/Api/Class1.cs": "namespace Api;\n\npublic class Class1 { }\n" };

export const BOTH_TEST_PROJECTS = [
  ["dotnet", "test", "tests/Api.Tests/Api.Tests.csproj"],
  ["dotnet", "test", "tests/Core.Tests/Core.Tests.csproj"],
];
export const BOTH_TEST_PROJECTS_MTP = [
  ["dotnet", "test", "--project", "tests/Api.Tests/Api.Tests.csproj"],
  ["dotnet", "test", "--project", "tests/Core.Tests/Core.Tests.csproj"],
];
export const API_TESTS = [["dotnet", "test", "tests/Api.Tests/Api.Tests.csproj"]];
export const API_TYPECHECKS = [
  ["dotnet", "build", "src/Api/Api.csproj"],
  ["dotnet", "build", "tests/Api.Tests/Api.Tests.csproj"],
];

export type Fixture = { cwd: string; base: string; env: Record<string, string | undefined> };

export const CSHARP_RAN = [
  { id: "csharp", version: "dotnet 11.0.101", precision: "project", confidence: "exact", status: "ok" },
];

function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function fakeDotnet(replies: Record<string, DotnetReply>): string {
  const cases = Object.entries(replies).map(([key, reply]) => {
    const steps: string[] = [];
    if (reply.stdout) steps.push(`printf '%s' ${shellQuote(reply.stdout)}`);
    if (reply.stderr) steps.push(`printf '%s' ${shellQuote(reply.stderr)} >&2`);
    steps.push(`exit ${reply.status ?? 0}`);
    return `  ${shellQuote(key)}) ${steps.join("; ")} ;;`;
  });
  return [
    "#!/bin/sh",
    'case "$*" in',
    ...cases,
    '  *) printf "fake dotnet: nothing recorded for %s\\n" "$*" >&2; exit 1 ;;',
    "esac",
    "",
  ].join("\n");
}

export function fixture(files: Record<string, string>, dotnet: Record<string, DotnetReply> = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "superman-csharp-"));
  roots.push(root);
  const cwd = join(root, "repo");
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const replies = {
    "--version": { stdout: recorded.DOTNET_VERSION },
    "sln App.slnx list": { stdout: recorded.SLN_LIST },
    ...dotnet,
  };
  writeFileSync(join(bin, "dotnet"), fakeDotnet(replies), { mode: 0o755 });
  mkdirSync(cwd);
  cpSync(emptyGitDir(), join(cwd, ".git"), { recursive: true });
  commitChange(cwd, { "superman.config.json": `${JSON.stringify(CONFIG, null, 2)}\n`, ...files });
  const base = gitIn(cwd, "rev-parse", "HEAD");
  return { cwd, base, env: cleanAffectedEnv({ PATH: `${bin}:${process.env.PATH ?? ""}`, DENO_DIR: undefined }) };
}

export function coreTestsWith(line: string): string {
  return recorded.CORE_TESTS_CSPROJ.replace(
    '<PackageReference Include="xunit"',
    `${line}\n    <PackageReference Include="xunit"`,
  );
}

export function withLineBeforeReferences(csproj: string, line: string): string {
  return csproj.replace("  <ItemGroup>\n    <ProjectReference", `  ${line}\n\n  <ItemGroup>\n    <ProjectReference`);
}

export async function affectedAfter(
  fx: Fixture,
  changes: Record<string, string | null>,
): Promise<AffectedReceiptBlock> {
  const removed = Object.keys(changes).filter((path) => changes[path] === null);
  const written = Object.fromEntries(
    Object.entries(changes).filter((entry): entry is [string, string] => entry[1] !== null),
  );
  commitChange(fx.cwd, written, removed);
  const result = await run(["affected", "--base", fx.base, "--json"], { cwd: fx.cwd, host: nodeHost(), env: fx.env });
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as AffectedReceiptBlock;
}

export type MemoryFixture = {
  cwd: string;
  baseFiles: Record<string, string>;
  files: Record<string, string>;
  replies: Record<string, DotnetReply>;
};

export function writeDiskFiles(cwd: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(cwd, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

export function memoryFixture(files: Record<string, string>, dotnet: Record<string, DotnetReply> = {}): MemoryFixture {
  const cwd = mkdtempSync(join(tmpdir(), "superman-csharp-mem-"));
  roots.push(cwd);
  const allFiles: Record<string, string> = {
    "superman.config.json": `${JSON.stringify(CONFIG, null, 2)}\n`,
    ...files,
  };
  writeDiskFiles(cwd, allFiles);
  return {
    cwd,
    baseFiles: { ...allFiles },
    files: { ...allFiles },
    replies: {
      "--version": { stdout: recorded.DOTNET_VERSION },
      "sln App.slnx list": { stdout: recorded.SLN_LIST },
      ...dotnet,
    },
  };
}

export function memoryWithSolution(solution: string, text: string, files: Record<string, string> = {}): MemoryFixture {
  return memoryFixture(
    { ...RECORDED_PROJECTS, [solution]: text, ...files },
    { [`sln ${solution} list`]: { stdout: recorded.SLN_LIST } },
  );
}

export function memoryWithCoreTests(csproj: string, files: Record<string, string> = {}): MemoryFixture {
  return memoryFixture({ ...RECORDED_SOLUTION, "tests/Core.Tests/Core.Tests.csproj": csproj, ...files });
}

export function memoryWithSymlink(link: string, target: string, files: Record<string, string> = {}): MemoryFixture {
  const fx = memoryFixture({ ...RECORDED_SOLUTION, ...files });
  symlinkSync(target, join(fx.cwd, link));
  fx.baseFiles[link] = target;
  fx.files[link] = target;
  return fx;
}

export async function memoryAffectedAfter(
  fx: MemoryFixture,
  changes: Record<string, string | null>,
): Promise<AffectedReceiptBlock> {
  for (const [rel, content] of Object.entries(changes)) {
    if (content === null) {
      delete fx.files[rel];
      unlinkSync(join(fx.cwd, rel));
    } else {
      fx.files[rel] = content;
      writeDiskFiles(fx.cwd, { [rel]: content });
    }
  }
  const paths = new Set([...Object.keys(fx.baseFiles), ...Object.keys(fx.files)]);
  const changedFiles: ChangedFile[] = [];
  for (const path of [...paths].sort()) {
    const before = fx.baseFiles[path];
    const after = fx.files[path];
    if (before === undefined && after !== undefined) changedFiles.push({ status: "A", path });
    else if (before !== undefined && after === undefined) changedFiles.push({ status: "D", path });
    else if (before !== after) changedFiles.push({ status: "M", path });
  }
  const baseList = Object.keys(fx.baseFiles).sort();
  const candList = Object.keys(fx.files).sort();
  const diff = {
    ...inMemoryDiff(changedFiles, candList),
    baseFiles: baseList,
    readBlob: async (revision: string, path: string) =>
      revision === "1".repeat(40) ? fx.baseFiles[path] : fx.files[path],
  };
  const { host } = responderHost(
    [
      [
        ({ program }) => program === "dotnet",
        ({ args }) => {
          const key = args.join(" ");
          return fx.replies[key] ?? { stderr: `fake dotnet: nothing recorded for ${key}\n`, status: 1 };
        },
      ],
    ],
    fx.cwd,
  );
  const config = JSON.parse(fx.files["superman.config.json"]) as SupermanConfig;
  return evaluateChangeModel({ root: fx.cwd, config, diff, host, env: cleanAffectedEnv() });
}

export function argvs(model: AffectedReceiptBlock, command: "test" | "typecheck"): string[][] {
  return model.targets.flatMap((target) => {
    const argv = target.commands[command];
    return argv ? [argv] : [];
  });
}

export function expectNarrowedTo(model: AffectedReceiptBlock, tests: string[][]): void {
  expect(model.mode).toBe("affected");
  expect(argvs(model, "test")).toEqual(tests);
}

export function expectProviderForceFull(model: AffectedReceiptBlock, reason: string, file?: string): void {
  expect(model.mode).toBe("full");
  expect(model.providers).toEqual(CSHARP_RAN);
  expect(model.forceFull?.triggers[0]).toEqual({
    group: "unknown-ownership",
    provider: "csharp",
    reason,
    ...(file === undefined ? {} : { file }),
  });
  expect(model.typecheckFallback).toEqual({ reason, command: CONFIG.gates.typecheck });
}

const FIXTURE_GIT_SETTINGS_NOT_PASSED_ON =
  "\n2 variable(s) of the caller were not passed on; declare a needed name in gates.env of superman.config.json";

export function expectProviderFailure(model: AffectedReceiptBlock, dotnetReason: string): void {
  const reason = `${dotnetReason}${FIXTURE_GIT_SETTINGS_NOT_PASSED_ON}`;
  const full = `provider csharp failed: ${reason}`;
  expect(model.mode).toBe("full");
  expect(model.providers).toEqual([
    {
      id: "csharp",
      version: `superman ${RELEASE_VERSION}`,
      precision: "project",
      confidence: "heuristic",
      status: "error",
      error: reason,
    },
  ]);
  expect(model.forceFull).toMatchObject({ group: "provider-error", provider: "csharp", reason: full });
  expect(model.typecheckFallback).toEqual({ reason: full, command: CONFIG.gates.typecheck });
}
